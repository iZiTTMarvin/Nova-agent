import type { RunSnapshot } from './types'
import { isEvidenceReference } from '../evidence'
import type { MessageBlock, ToolBlock } from '../session/types'
import { sanitizeToolInput, sanitizeToolOutput } from '../tool-input-sanitizer'
import type { ToolProcessOutcome, ToolTruncationMeta } from '../tools/types'

export type DisplayToolBlock = Pick<ToolBlock,
  'type' | 'toolCallId' | 'toolName' | 'arguments' | 'status' | 'result' |
  'responseStep' | 'evidence' | 'artifactId' | 'processOutcome' | 'truncationMeta'
>

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function decodeProcessOutcome(value: unknown): ToolProcessOutcome | undefined {
  if (!isRecord(value)) return undefined
  if (value.state === 'running' || value.state === 'unconfirmed') return { state: value.state }
  if (value.state === 'exited' &&
      (value.exitCode === null || (typeof value.exitCode === 'number' && Number.isSafeInteger(value.exitCode)))) {
    return { state: value.state, exitCode: value.exitCode }
  }
}

function decodeTruncation(value: unknown): ToolTruncationMeta | undefined {
  if (!isRecord(value) || !isCount(value.totalBytes) || !isCount(value.totalLines) ||
      typeof value.truncated !== 'boolean') return undefined
  return {
    totalBytes: value.totalBytes, totalLines: value.totalLines, truncated: value.truncated,
    ...(isCount(value.shownLines) ? { shownLines: value.shownLines } : {})
  }
}

export function decodeDisplayToolBlock(value: unknown): DisplayToolBlock | null {
  if (!isRecord(value) || value.type !== 'tool' || typeof value.toolCallId !== 'string' ||
      typeof value.toolName !== 'string' || !isRecord(value.arguments) ||
      (value.status !== 'running' && value.status !== 'success' && value.status !== 'error')) return null
  const { toolCallId, toolName, status, result } = value
  const evidence = Array.isArray(value.evidence) ? value.evidence.filter(isEvidenceReference) : []
  const processOutcome = decodeProcessOutcome(value.processOutcome)
  const truncationMeta = decodeTruncation(value.truncationMeta)
  return {
    type: 'tool', toolCallId, toolName, status,
    arguments: value.arguments,
    ...(typeof result === 'string' ? { result } : {}),
    ...(isCount(value.responseStep) ? { responseStep: value.responseStep } : {}),
    ...(evidence.length > 0 ? { evidence } : {}),
    ...(typeof value.artifactId === 'string' ? { artifactId: value.artifactId } : {}),
    ...(processOutcome ? { processOutcome } : {}),
    ...(truncationMeta ? { truncationMeta } : {})
  }
}

/** 草稿全文仅供持久化与恢复；跨 IPC 的快照使用工具预览。 */
export function toRendererRunSnapshot(snapshot: RunSnapshot | null): RunSnapshot | null {
  if (!snapshot?.turnDraft) return snapshot
  const { userDelivery: _delivery, ...draft } = snapshot.turnDraft
  return { ...snapshot, turnDraft: { ...draft, blocks: draft.blocks.flatMap<MessageBlock>(block => {
    if (block.type === 'text') {
      const { continuation: _continuation, ...displayBlock } = block
      return [displayBlock]
    }
    if (block.type !== 'tool') return [block]
    const displayBlock = decodeDisplayToolBlock(block)
    if (!displayBlock) return []
    const { toolName, status, result } = displayBlock
    const isError = status === 'error' || result?.startsWith('工具执行失败') || result?.startsWith('权限拒绝:')
    return [{
      ...displayBlock,
      arguments: sanitizeToolInput(toolName, displayBlock.arguments),
      ...(result !== undefined ? { result: sanitizeToolOutput(toolName, result, isError) } : {})
    }]
  }) } }
}
