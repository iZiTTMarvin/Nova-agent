/**
 * 会话消息 append-only patch 事件
 *
 * 用于历史后补字段（如 interrupted），避免全量重写 messages.jsonl。
 * 加载时把 patch 叠到 base 消息上；空闲时可 compact 合并进 base。
 */
import * as fs from 'fs'
import * as path from 'path'
import { createHash } from 'crypto'
import type { MessageBlock, ToolDeliveryTarget } from '../../shared/session/types'
import type { SessionMessage } from './types'
import { normalizeMessageToBlocksSource } from './messageProjection'
import { projectAssistantWithReasoningReplay } from './conversationContext'

/** patch 事件文件名（与 messages.jsonl 并列） */
export const SESSION_MESSAGE_PATCHES_FILE = 'message-patches.jsonl'

/** 单条 patch：按 messageId 叠加字段 */
export interface MessagePatchEvent {
  type: 'message_patch'
  messageId: string
  /** 要合并进目标消息的字段（浅合并） */
  patch: Partial<Pick<SessionMessage, 'interrupted' | 'blocks' | 'content' | 'toolCalls'>>
  timestamp: number
}

export type ToolDeliveryPatchEvent = { readonly type: 'tool_delivery_patch' } & ToolDeliveryTarget
type SessionMessagePatch = MessagePatchEvent | ToolDeliveryPatchEvent

function parseToolDeliveryPatch(value: unknown): ToolDeliveryPatchEvent | null {
  if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'tool_delivery_patch' ||
      !('messageId' in value) || typeof value.messageId !== 'string' || !value.messageId ||
      !('step' in value) || typeof value.step !== 'number' || !Number.isSafeInteger(value.step) || value.step < 0 ||
      !('toolCallId' in value) || typeof value.toolCallId !== 'string' || !value.toolCallId ||
      !('delivery' in value) || !value.delivery || typeof value.delivery !== 'object') return null
  const { delivery } = value
  if (!('version' in delivery) || delivery.version !== 1 || !('kind' in delivery) || delivery.kind !== 'archive' ||
      !('bodySha256' in delivery) || typeof delivery.bodySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(delivery.bodySha256) ||
      !('placeholder' in delivery) || typeof delivery.placeholder !== 'string' || !delivery.placeholder) return null
  return { type: 'tool_delivery_patch', messageId: value.messageId, step: value.step, toolCallId: value.toolCallId,
    delivery: { version: 1, kind: 'archive', bodySha256: delivery.bodySha256, placeholder: delivery.placeholder } }
}

export function applyToolDeliveryToBlocks(blocks: MessageBlock[], target: ToolDeliveryTarget, legacy = false): MessageBlock[] | null {
  const matches = blocks.flatMap((block, index) => block.type === 'tool' && block.toolCallId === target.toolCallId &&
      (legacy ? block.responseStep === undefined : block.responseStep === target.step) &&
      block.status !== 'running' && !block.resultImages?.length && typeof block.result === 'string' &&
      createHash('sha256').update(block.result).digest('hex') === target.delivery.bodySha256 ? [{ block, index }] : [])
  if (matches.length !== 1) return null
  const { block, index } = matches[0]
  if (block.delivery?.kind === 'archive') {
    return block.delivery.bodySha256 === target.delivery.bodySha256 && block.delivery.placeholder === target.delivery.placeholder
      ? blocks : null
  }
  const updated = [...blocks]
  updated[index] = { ...block, delivery: { ...target.delivery } }
  return updated
}

export function applyToolDeliveryToMessage(message: SessionMessage, target: ToolDeliveryTarget): SessionMessage | null {
  if (message.role !== 'assistant' || message.id !== target.messageId) return null
  const normalized = normalizeMessageToBlocksSource(message)
  const blocks = normalized.blocks ?? []
  let updated = applyToolDeliveryToBlocks(blocks, target)
  if (!updated && blocks.some(block => block.type === 'tool' && block.toolCallId === target.toolCallId && block.responseStep === undefined)) {
    const projected = projectAssistantWithReasoningReplay(normalized, 'none')
    const matches = projected.filter(item => item.role === 'tool' && item.toolCallId === target.toolCallId &&
      item.origin?.step === target.step && typeof item.content === 'string' &&
      createHash('sha256').update(item.content).digest('hex') === target.delivery.bodySha256)
    if (matches.length === 1) updated = applyToolDeliveryToBlocks(blocks, target, true)
  }
  return updated ? updated === blocks ? message : { ...normalized, blocks: updated } : null
}

/** 追加一条 patch 事件（O(1)，不扫消息图） */
export function appendMessagePatch(sessionDir: string, event: SessionMessagePatch): void {
  const filePath = path.join(sessionDir, SESSION_MESSAGE_PATCHES_FILE)
  fs.appendFileSync(filePath, JSON.stringify(event) + '\n', { encoding: 'utf8', flush: event.type === 'tool_delivery_patch' })
}

/** 读取全部 patch；损坏行跳过 */
export function readMessagePatches(sessionDir: string): SessionMessagePatch[] {
  const filePath = path.join(sessionDir, SESSION_MESSAGE_PATCHES_FILE)
  if (!fs.existsSync(filePath)) return []
  try {
    const content = fs.readFileSync(filePath, 'utf8')
    if (!content.trim()) return []
    const events: SessionMessagePatch[] = []
    for (const line of content.split('\n')) {
      if (!line.trim()) continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) continue
        if (parsed.type === 'message_patch' && 'messageId' in parsed && typeof parsed.messageId === 'string') {
          events.push(parsed as MessagePatchEvent)
        } else {
          const delivery = parseToolDeliveryPatch(parsed)
          if (delivery) events.push(delivery)
        }
      } catch {
        // 损坏行跳过
      }
    }
    return events
  } catch {
    return []
  }
}

/**
 * 将 patch 叠到消息数组上（按时间顺序；同字段后写覆盖）。
 * 不 mutate 入参数组元素以外的引用——返回新数组。
 */
export function applyMessagePatches(
  messages: SessionMessage[],
  patches: SessionMessagePatch[]
): SessionMessage[] {
  if (patches.length === 0) return messages

  const byId = new Map(messages.map(m => [m.id, { ...m }]))
  for (const ev of patches) {
    if (ev.type !== 'message_patch') continue
    const target = byId.get(ev.messageId)
    if (!target) continue
    Object.assign(target, ev.patch)
  }
  for (const ev of patches) {
    if (ev.type !== 'tool_delivery_patch') continue
    const target = byId.get(ev.messageId)
    if (!target) continue
    const updated = applyToolDeliveryToMessage(target, ev)
    if (updated) byId.set(ev.messageId, updated)
  }
  return messages.map(m => byId.get(m.id) ?? m)
}

/**
 * 空闲合并：把 patch 写回 messages，清空 patch 文件。
 * 调用方负责提供已合并的完整消息列表并重写 jsonl。
 */
export function clearMessagePatches(sessionDir: string): void {
  const filePath = path.join(sessionDir, SESSION_MESSAGE_PATCHES_FILE)
  if (fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, '', 'utf8')
  }
}
