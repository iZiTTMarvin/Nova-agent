import type { ExtendedMessage, MessageDiffCache } from '../../stores/types'
import type { DiffEntry } from '../../../shared/diff/types'
import type { PlanTarget } from '../../stores/useLayoutStore'
import { countEntryChanges } from '../../../shared/diff/compute'

export interface StatusDiffTurn {
  messageId: string
  label: string
  cache: MessageDiffCache | undefined
  files: Array<Pick<DiffEntry, 'filePath' | 'status'>>
  added: number
  removed: number
}

export const STATUS_WIDE_MIN_WIDTH = 680

export function findStatusPlan(messages: readonly ExtendedMessage[], sessionId: string): (PlanTarget & { title: string }) | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.sessionId !== sessionId) continue
    const blocks = message.blocks ?? []
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j]
      if (block.type !== 'tool' || block.toolName !== 'save_plan' || block.status !== 'success') continue
      return {
        sessionId, messageId: message.id, toolCallId: block.toolCallId,
        title: typeof block.arguments.title === 'string' ? block.arguments.title : '实施计划'
      }
    }
  }
  return null
}

const entryChangesCache = new WeakMap<DiffEntry, { additions: number; deletions: number }>()
const timeFormatter = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' })
const formattedMinuteCache = new Map<number, string>()
const MAX_FORMATTED_MINUTE_CACHE = 256

function getCachedEntryChanges(diff: DiffEntry): { additions: number; deletions: number } {
  const cached = entryChangesCache.get(diff)
  if (cached) return cached
  const computed = countEntryChanges(diff)
  entryChangesCache.set(diff, computed)
  return computed
}

function formatMinuteTime(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return ''
  const minuteBucket = Math.floor(timestamp / 60_000)
  const cached = formattedMinuteCache.get(minuteBucket)
  if (cached !== undefined) return cached
  const formatted = timeFormatter.format(new Date(minuteBucket * 60_000))
  if (formattedMinuteCache.size >= MAX_FORMATTED_MINUTE_CACHE) {
    const oldest = formattedMinuteCache.keys().next().value
    if (oldest !== undefined) formattedMinuteCache.delete(oldest)
  }
  formattedMinuteCache.set(minuteBucket, formatted)
  return formatted
}

export function buildStatusDiffTurns(
  messages: readonly ExtendedMessage[],
  sessionId: string,
  caches: Record<string, MessageDiffCache>,
  placeholders: Record<
    string,
    Array<Pick<DiffEntry, 'filePath' | 'status'> & { added?: number; removed?: number }>
  >
): StatusDiffTurn[] {
  const turns: StatusDiffTurn[] = []
  for (const message of messages) {
    if (message.sessionId !== sessionId || message.role !== 'assistant') continue
    const cache = caches[message.id]
    const liveFiles = placeholders[message.id] ?? []
    const files = cache?.diffs ?? liveFiles
    if (files.length === 0 && !cache?.skippedFiles?.length) continue
    let added = 0
    let removed = 0
    if (cache?.diffs) {
      for (const diff of cache.diffs) {
        const counts = getCachedEntryChanges(diff)
        added += counts.additions
        removed += counts.deletions
      }
    } else {
      for (const item of liveFiles) {
        added += item.added ?? 0
        removed += item.removed ?? 0
      }
    }
    const time = formatMinuteTime(message.timestamp)
    turns.push({ messageId: message.id, label: `${time}，${files.length} 个文件`, cache, files, added, removed })
  }
  return turns.reverse()
}
