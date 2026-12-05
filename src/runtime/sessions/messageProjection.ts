import { runtimeInputId } from '../../shared/session/types'
import { serializeToolArguments } from '../request-projection'
/**
 * 消息 block 单一事实源 — projection 与兼容序列化
 *
 * 新版本（SessionData.schemaVersion >= 8）消息以有序 blocks 为唯一事实源；
 * content / toolCalls 仅作为加载时 projection 或兼容序列化字段，不在内存双向可写。
 *
 * 旧会话：加载时 normalizeMessageToBlocksSource 按需构造 blocks，不强制启动全量重写。
 * 迁移器骨架：migrations.migrateV7ToV8 + 本模块；保留至少一个发布周期。
 */
import { decodeRuntimeInputBlock, type MessageBlock, type ToolCall } from '../../shared/session'
import type { SessionMessage, SessionToolCall, SerializableContentBlock } from './types'
import { extractTextFromSerializableContent } from './types'
import { isToolFailureText } from '../../shared/toolResultStatus'
import { isEvidenceReference } from '../../shared/evidence'
import { isToolProcessOutcome } from '../../shared/tools/processOutcome'

/** 消息 schema 子版本：嵌在 SessionMessage.messageSchemaVersion */
export const MESSAGE_SCHEMA_VERSION_BLOCKS_SOURCE = 6

/**
 * 从 blocks 投影出 content 文本（仅 text 块拼接）。
 * 无 blocks 时回退已有 content。
 */
export function projectContentFromBlocks(
  blocks: MessageBlock[] | undefined,
  fallback: string | SerializableContentBlock[] = ''
): string {
  if (!blocks || blocks.length === 0) {
    return typeof fallback === 'string' ? fallback : extractTextFromSerializableContent(fallback)
  }
  return blocks
    .filter((b): b is Extract<MessageBlock, { type: 'text' }> => b.type === 'text')
    .map(b => b.content)
    .join('')
}

function projectMessageContent(message: SessionMessage, blocks: MessageBlock[]): SessionMessage['content'] {
  if (message.role !== 'user' || !blocks.some(block => block.type === 'image')) {
    return projectContentFromBlocks(blocks, message.content)
  }
  return blocks.flatMap<SerializableContentBlock>(block => {
    if (block.type === 'text') return [{ type: 'text', text: block.content }]
    if (block.type === 'image') return [{ type: 'image_url', image_url: { url: block.dataUrl } }]
    return []
  })
}

/**
 * 从 blocks 投影出 toolCalls（兼容 SessionToolCall / shared ToolCall）。
 * 无 tool 块时回退已有 toolCalls。
 * 旧消息的 artifact 元数据可来自 fallback；新消息由 tool block 拥有。
 */
export function projectToolCallsFromBlocks(
  blocks: MessageBlock[] | undefined,
  fallback?: SessionToolCall[]
): SessionToolCall[] | undefined {
  if (!blocks || blocks.length === 0) {
    return fallback
  }
  const fallbackById = new Map((fallback ?? []).map(tc => [tc.id, tc]))
  const fromBlocks: SessionToolCall[] = []
  for (const b of blocks) {
    if (b.type !== 'tool') continue
    const prev = fallbackById.get(b.toolCallId)
    fromBlocks.push({
      id: b.toolCallId,
      name: b.toolName,
      arguments: serializeToolArguments(b.arguments ?? {}, b.toolName),
      ...(b.result !== undefined ? { result: b.result } : {}),
      ...((b.artifactId ?? prev?.artifactId) ? { artifactId: b.artifactId ?? prev?.artifactId } : {}),
      ...((b.truncationMeta ?? prev?.truncationMeta) ? { truncationMeta: b.truncationMeta ?? prev?.truncationMeta } : {})
    })
  }
  return fromBlocks.length > 0 ? fromBlocks : fallback
}

/**
 * 从旧 content + toolCalls 构造 blocks（迁移 / 兼容加载）。
 */
export function buildBlocksFromLegacyFields(message: {
  content: string | SerializableContentBlock[]
  toolCalls?: SessionToolCall[]
  role: SessionMessage['role']
}): MessageBlock[] {
  const blocks: MessageBlock[] = []
  const text =
    typeof message.content === 'string'
      ? message.content
      : extractTextFromSerializableContent(message.content)

  if (message.role === 'user' && Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === 'text') blocks.push({ type: 'text', content: part.text })
      else {
        const url = part.image_url.url
        const subtype = /\.(png|jpe?g|gif|webp)$/i.exec(url)?.[1]?.replace(/^jpg$/i, 'jpeg').toLowerCase()
        blocks.push({ type: 'image', dataUrl: url, fileName: 'image',
          mimeType: /^data:(image\/[^;,]+)/.exec(url)?.[1] ?? `image/${subtype ?? 'png'}` })
      }
    }
  } else if (text) {
    blocks.push({ type: 'text', content: text })
  }

  if (message.toolCalls) {
    for (const tc of message.toolCalls) {
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(tc.arguments || '{}') as Record<string, unknown>
      } catch {
        args = {}
      }
      blocks.push({
        type: 'tool',
        toolCallId: tc.id,
        toolName: tc.name,
        arguments: args,
        status: tc.result !== undefined
          ? (isToolFailureText(String(tc.result))
            ? 'error'
            : 'success')
          : 'running',
        ...(tc.result !== undefined ? { result: tc.result } : {})
      })
    }
  }

  return blocks
}

/**
 * 规范化单条消息为「blocks 为事实源」形态。
 * - 有 blocks：用 projection 覆盖 content/toolCalls（只读投影，不反向写 blocks）
 * - 无 blocks 但有 content/toolCalls：按需构造 blocks，并标记已迁移
 * 不强制写盘；调用方决定是否持久化。
 */
export function normalizeMessageToBlocksSource(message: SessionMessage): SessionMessage {
  if (message.messageSchemaVersion !== undefined && ![1, 2, 3, 4, 5, 6].includes(message.messageSchemaVersion)) {
    throw new Error('Unsupported message schema version')
  }
  if (message.userDelivery !== undefined || (message.messageSchemaVersion !== undefined && message.messageSchemaVersion >= 2)) validateMessageFacts(message)
  // 丢弃历史自动验证字段（功能已移除）
  const { verificationSummary: _drop, ...rest } = message as SessionMessage & {
    verificationSummary?: unknown
  }
  void _drop
  const cleaned = rest as SessionMessage

  if (cleaned.blocks && cleaned.blocks.length > 0) {
    const content = projectMessageContent(cleaned, cleaned.blocks)
    const toolCalls = projectToolCallsFromBlocks(cleaned.blocks, cleaned.toolCalls)
    return {
      ...cleaned,
      content,
      ...(toolCalls ? { toolCalls } : { toolCalls: undefined }),
      messageSchemaVersion: cleaned.messageSchemaVersion ?? 1
    }
  }

  // 旧消息：从 content/toolCalls 构造 blocks
  const blocks = buildBlocksFromLegacyFields(cleaned)
  if (blocks.length === 0) {
    return {
      ...cleaned,
      messageSchemaVersion: cleaned.messageSchemaVersion ?? 1
    }
  }

  return {
    ...cleaned,
    blocks,
    // content/toolCalls 保留作兼容序列化，但语义上是 projection
    content: projectMessageContent(cleaned, blocks),
    toolCalls: projectToolCallsFromBlocks(blocks, cleaned.toolCalls),
    messageSchemaVersion: cleaned.messageSchemaVersion ?? 1
  }
}

/**
 * 新写入落盘形态：blocks 为正文事实源，不双写 content。
 * artifact 元数据随 tool block 保存；旧 toolCalls 元数据在此一次性归入 blocks。
 */
export function serializeMessageForDisk(message: SessionMessage): SessionMessage {
  const normalized = normalizeMessageToBlocksSource(message)
  if (!normalized.blocks || normalized.blocks.length === 0) {
    // 无 blocks 的旧形态：保留 content 以便可读
    return { ...normalized, messageSchemaVersion: MESSAGE_SCHEMA_VERSION_BLOCKS_SOURCE }
  }
  const blocks = normalized.blocks.map(block => {
    if (block.type !== 'tool') return block
    const tc = normalized.toolCalls?.find(tc => tc.id === block.toolCallId)
    return { ...block,
      ...(tc?.artifactId ? { artifactId: tc.artifactId } : {}),
      ...(tc?.truncationMeta ? { truncationMeta: tc.truncationMeta } : {}) }
  })
  const serialized: SessionMessage = {
    ...normalized,
    // 磁盘正文事实源：blocks；content 置空，加载时再投影
    content: '',
    blocks,
    toolCalls: undefined,
    messageSchemaVersion: MESSAGE_SCHEMA_VERSION_BLOCKS_SOURCE
  }
  validateMessageFacts(serialized)
  return serialized
}

function validateMessageFacts(message: SessionMessage): void {
  if (message.internalSource !== undefined && message.internalSource !== 'runtime_input') {
    throw new Error('Invalid internal message source')
  }
  if (message.internalSource === 'runtime_input' &&
      (message.role !== 'user' || !message.blocks?.length ||
        message.blocks.some(block => block.type !== 'runtime_input'))) {
    throw new Error('Invalid internal runtime input message')
  }
  const delivery = message.userDelivery
  if (delivery !== undefined && (!delivery || typeof delivery.userMessageId !== 'string' ||
      !delivery.userMessageId || typeof delivery.modeInstruction !== 'string' ||
      (delivery.sessionPrefix !== null && typeof delivery.sessionPrefix !== 'string'))) {
    throw new Error('Invalid user delivery facts')
  }
  if (delivery?.skillInput !== undefined && (!delivery.skillInput ||
      typeof delivery.skillInput.assistantPrelude !== 'string' || typeof delivery.skillInput.userContent !== 'string')) {
    throw new Error('Invalid skill input facts')
  }
  if (delivery?.deliveredInput !== undefined && typeof delivery.deliveredInput !== 'string') {
    throw new Error('Invalid delivered input facts')
  }
  if (message.blocks !== undefined && !Array.isArray(message.blocks)) throw new Error('Invalid message blocks')
  let previousStep = -1
  const notificationIds = new Set<string>()
  const runtimeInputOrders = new Map<number, number>()
  for (const block of message.blocks ?? []) {
    if (!block || typeof block !== 'object') throw new Error('Invalid message block')
    if (block.type === 'image') continue
    if (block.type === 'compaction') {
      if (
        typeof block.compactionId !== 'string' ||
        !block.compactionId ||
        (block.trigger !== 'manual' && block.trigger !== 'threshold' && block.trigger !== 'overflow') ||
        block.status !== 'completed' ||
        typeof block.createdAt !== 'number' ||
        !Number.isFinite(block.createdAt)
      ) {
        throw new Error('Invalid compaction block')
      }
      continue
    }
    if (!['thinking', 'text', 'tool', 'runtime_input'].includes(block.type)) throw new Error('Invalid message block type')
    if (block.type !== 'runtime_input' && block.responseStep !== undefined) {
      if (!Number.isInteger(block.responseStep) || block.responseStep < 0 || block.responseStep < previousStep) {
        throw new Error('Invalid response step')
      }
      previousStep = block.responseStep
    }
    if (block.type === 'runtime_input') {
      const decoded = decodeRuntimeInputBlock(block)
      if (notificationIds.has(runtimeInputId(decoded))) throw new Error('Duplicate runtime input identity')
      notificationIds.add(runtimeInputId(decoded))
      const previousOrder = runtimeInputOrders.get(decoded.afterStep)
      if (previousOrder !== undefined && decoded.order <= previousOrder) {
        throw new Error('Invalid runtime input order')
      }
      runtimeInputOrders.set(decoded.afterStep, decoded.order)
    } else if (block.type === 'tool') {
      if (block.evidence !== undefined && (!Array.isArray(block.evidence) || block.evidence.length > 8 ||
          block.evidence.some(ref => !isEvidenceReference(ref)))) throw new Error('Invalid tool evidence')
      if (block.resultImages !== undefined && (!Array.isArray(block.resultImages) || block.resultImages.some(image =>
        !image || typeof image.data !== 'string' || !image.data || typeof image.mimeType !== 'string' ||
        !/^image\/(png|jpeg|gif|webp)$/.test(image.mimeType)))) throw new Error('Invalid tool images')
      if (block.processOutcome !== undefined && !isToolProcessOutcome(block.processOutcome)) {
        throw new Error('Invalid tool process outcome')
      }
      const delivery = block.delivery
      if (delivery && (delivery.version !== 1 || !/^[a-f0-9]{64}$/.test(delivery.bodySha256) ||
          !['original', 'archive'].includes(delivery.kind) ||
          (delivery.kind === 'archive' && typeof delivery.placeholder !== 'string'))) throw new Error('Invalid tool delivery')
      if (typeof block.toolCallId !== 'string' || typeof block.toolName !== 'string' ||
          !block.arguments || typeof block.arguments !== 'object' || Array.isArray(block.arguments) ||
          !['running', 'success', 'error'].includes(block.status) ||
          (block.result !== undefined && typeof block.result !== 'string')) throw new Error('Invalid tool facts')
      // subagentNotificationIds：缺省兼容旧格式；存在时仅 task_wait success 允许携带，其他一律 fail closed。
      if (block.subagentNotificationIds !== undefined) {
        if (block.toolName !== 'task_wait' || block.status !== 'success') {
          throw new Error('subagentNotificationIds only allowed on task_wait success')
        }
        const ids = block.subagentNotificationIds
        if (!Array.isArray(ids) || ids.length === 0) throw new Error('Invalid subagent notification ids')
        const seen = new Set<string>()
        for (const id of ids) {
          if (typeof id !== 'string' || id.trim() === '') throw new Error('Invalid subagent notification id')
          if (seen.has(id)) throw new Error('Duplicate subagent notification id')
          seen.add(id)
        }
      }
    } else if (typeof block.content !== 'string') throw new Error('Invalid response content')
    if (block.type === 'text' && block.continuation !== undefined &&
        (typeof block.continuation !== 'string' || !block.continuation.trim() || block.responseStep === undefined)) {
      throw new Error('Invalid response continuation')
    }
  }
}

/**
 * 从有序 blocks 构建用于持久化的 assistant 消息字段。
 * 调用方应只维护 blocks，再由此投影 content/toolCalls。
 */
export function projectAssistantFieldsFromBlocks(blocks: MessageBlock[]): {
  content: string
  toolCalls: SessionToolCall[] | undefined
  blocks: MessageBlock[]
} {
  return {
    content: projectContentFromBlocks(blocks),
    toolCalls: projectToolCallsFromBlocks(blocks),
    blocks
  }
}

/** shared ToolCall[] 投影（渲染层用） */
export function projectSharedToolCallsFromBlocks(
  blocks: MessageBlock[] | undefined
): ToolCall[] | undefined {
  if (!blocks) return undefined
  const list: ToolCall[] = []
  for (const b of blocks) {
    if (b.type !== 'tool') continue
    list.push({
      id: b.toolCallId,
      name: b.toolName,
      arguments: b.arguments ?? {}
    })
  }
  return list.length > 0 ? list : undefined
}
