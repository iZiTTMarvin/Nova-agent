import { randomUUID } from 'crypto'
import type { SteeringQueueItem, UserMessageSubmission } from '../../../shared/ipc/types'

/**
 * 同会话连发消息的排队队列（steering queue）。
 *
 * 并发模型下同一会话同时只允许一个 active turn。当该会话的 turn 正在跑时，
 * 用户再次发送的消息不直接拒绝，而是按发送顺序进入该会话的队列；当前 turn
 * 到达终态后，由 AgentTurnService 取出队首消息发起新 turn。
 *
 * 设计要点：
 * - 纯运行时内存结构，不持久化。进程重启后队列丢失（可接受：未处理的消息未落盘为 user 消息）。
 * - 按会话分桶，不同会话的队列互不影响。
 * - FIFO 顺序保证用户感知的发送顺序。
 */

/** 队列项：与 SEND_MESSAGE 入参对齐，但不依赖 AgentTurnService 类型，避免循环导入。 */
export interface SteeringMessage {
  sessionId: string
  content: string
  userMessageId?: string
  images?: UserMessageSubmission['images']
  /** 学习交接身份。缺省表示普通用户消息；出队后必须原样恢复，不能降成公开 send。content 为展示短句。 */
  learningHandoff?: {
    readonly kind: 'delivery'
    readonly commandId: string
    readonly modelInput: string
    readonly snapshotHash: string | null
  }
}

interface QueuedMessage extends SteeringMessage {
  id: string
  sending: boolean
  error?: string
}

const queuesBySession = new Map<string, QueuedMessage[]>()
let notify: ((sessionId: string, items: SteeringQueueItem[]) => void) | undefined

export function observeSteeringQueue(listener: typeof notify): void {
  notify = listener
}

export function listSteeringQueue(sessionId: string): SteeringQueueItem[] {
  return (queuesBySession.get(sessionId) ?? []).filter(item => !item.learningHandoff).map(item => ({
    id: item.id,
    content: item.content,
    imageNames: item.images?.map(image => image.fileName) ?? [],
    sending: item.sending,
    error: item.error
  }))
}

function publishQueue(sessionId: string): void {
  notify?.(sessionId, listSteeringQueue(sessionId))
}

export function enqueueSteeringMessage(sessionId: string, message: SteeringMessage): void {
  const queue = queuesBySession.get(sessionId) ?? []
  if (message.userMessageId && queue.some(item => item.userMessageId === message.userMessageId)) return
  if (!message.learningHandoff && queue.filter(item => !item.learningHandoff).length >= 20) {
    throw new Error('排队消息已满，请先发送或移除一条消息')
  }
  const id = message.userMessageId ?? `msg_${randomUUID()}_user`
  queue.push({ ...message, sessionId, userMessageId: id, id, sending: false })
  queuesBySession.set(sessionId, queue)
  publishQueue(sessionId)
}

export function startSteeringHead(sessionId: string, explicit: boolean): QueuedMessage | undefined {
  const head = queuesBySession.get(sessionId)?.[0]
  if (!head || head.sending || (head.error && !explicit)) return
  head.sending = true
  delete head.error
  publishQueue(sessionId)
  return head
}

export function rejectSteeringHead(sessionId: string, id: string, error: string): void {
  const head = queuesBySession.get(sessionId)?.[0]
  if (!head || head.id !== id) return
  head.sending = false
  head.error = error
  publishQueue(sessionId)
}

export function removeSteeringMessage(sessionId: string, id: string): void {
  const queue = queuesBySession.get(sessionId)
  if (!queue) return
  const index = queue.findIndex(item => item.id === id)
  if (index === -1) return
  queue.splice(index, 1)
  if (queue.length === 0) queuesBySession.delete(sessionId)
  publishQueue(sessionId)
}

export function editSteeringMessage(
  sessionId: string, id: string, content: string | undefined, validate: (item: SteeringMessage) => void
): void {
  const item = queuesBySession.get(sessionId)?.find(message => message.id === id && !message.learningHandoff)
  if (!item || item.sending) throw new Error('这条消息已开始发送或已移除')
  if (content === undefined) {
    removeSteeringMessage(sessionId, id)
    return
  }
  validate({ ...item, content })
  item.content = content
  delete item.error
  publishQueue(sessionId)
}

export function dequeueSteeringMessage(sessionId: string): SteeringMessage | undefined {
  const head = queuesBySession.get(sessionId)?.[0]
  if (!head) return
  removeSteeringMessage(sessionId, head.id)
  return head
}

export function hasSteeringMessage(sessionId: string): boolean {
  return (queuesBySession.get(sessionId)?.length ?? 0) > 0
}

export function clearSteeringQueue(sessionId: string): void {
  if (queuesBySession.delete(sessionId)) publishQueue(sessionId)
}

export function cancelInternalSteeringMessages(sessionId: string): void {
  const queue = queuesBySession.get(sessionId)
  if (!queue) return
  const remaining = queue.filter(item => !item.learningHandoff)
  if (remaining.length === 0) queuesBySession.delete(sessionId)
  else queuesBySession.set(sessionId, remaining)
  publishQueue(sessionId)
}

export function resetSteeringQueueForTests(): void {
  queuesBySession.clear()
}
