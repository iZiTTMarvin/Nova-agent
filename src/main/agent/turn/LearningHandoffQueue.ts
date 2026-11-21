import type { SendAgentMessageLearningDeliveryParams } from './AgentTurnService'

const pending = new Map<string, SendAgentMessageLearningDeliveryParams[]>()

export function enqueueLearningHandoff(message: SendAgentMessageLearningDeliveryParams): void {
  const queue = pending.get(message.sessionId) ?? []
  if (queue.some(item => item.trustedLearningDelivery.userMessageId === message.trustedLearningDelivery.userMessageId)) return
  queue.push(message)
  pending.set(message.sessionId, queue)
}

export function takeLearningHandoff(sessionId: string): SendAgentMessageLearningDeliveryParams | undefined {
  const queue = pending.get(sessionId)
  const next = queue?.shift()
  if (!queue?.length) pending.delete(sessionId)
  return next
}

export function clearLearningHandoffs(sessionId: string): void {
  pending.delete(sessionId)
}

export function resetLearningHandoffsForTests(): void {
  pending.clear()
}
