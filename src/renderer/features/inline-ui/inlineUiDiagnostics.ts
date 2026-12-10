import { INLINE_UI_COMPONENTS, type InlineUiNode } from '../../../shared/inline-ui/inlineUiLanguage'

const STORAGE_KEY = 'nova.inline-ui.usage.v1'
const MAX_TRACKED_BLOCKS = 500
const countedShown = new Set<string>()
const countedFailures = new Set<string>()
const INLINE_UI_USAGE_TYPES = new Set([
  ...INLINE_UI_COMPONENTS.map(name => name.toLowerCase()),
  'pie',
  'compare-media',
  'unknown'
])

export interface InlineUiTypeUsage {
  readonly shown: number
  readonly failed: number
}

export type InlineUiUsage = Readonly<Record<string, InlineUiTypeUsage>>

function remember(set: Set<string>, key: string): boolean {
  if (set.has(key)) return false
  set.add(key)
  if (set.size > MAX_TRACKED_BLOCKS) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  return true
}

export function readInlineUiUsage(): InlineUiUsage {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const result: Record<string, InlineUiTypeUsage> = {}
    for (const [type, value] of Object.entries(raw).slice(0, 100)) {
      if (!INLINE_UI_USAGE_TYPES.has(type) || !value || typeof value !== 'object') continue
      const row = value as Record<string, unknown>
      const shown = typeof row.shown === 'number' && Number.isSafeInteger(row.shown) && row.shown >= 0 ? row.shown : 0
      const failed = typeof row.failed === 'number' && Number.isSafeInteger(row.failed) && row.failed >= 0 ? row.failed : 0
      result[type] = { shown, failed }
    }
    return result
  } catch {
    return {}
  }
}

function updateUsage(increments: readonly { type: string; field: 'shown' | 'failed'; count: number }[]): void {
  try {
    const usage = { ...readInlineUiUsage() }
    for (const { type, field, count } of increments) {
      const previous = usage[type] ?? { shown: 0, failed: 0 }
      usage[type] = { ...previous, [field]: Math.min(1_000_000, previous[field] + count) }
    }
    if (increments.length > 0) localStorage.setItem(STORAGE_KEY, JSON.stringify(usage))
  } catch {
    // 诊断统计不能影响组件渲染。
  }
}

function collectTypes(node: InlineUiNode, counts: Map<string, number>): void {
  counts.set(node.type, (counts.get(node.type) ?? 0) + 1)
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children) collectTypes(child, counts)
  }
  if (node.type === 'tabs') {
    for (const tab of node.tabs) for (const child of tab.children) collectTypes(child, counts)
  }
}

export function recordInlineUiShown(blockKey: string, tree: InlineUiNode): void {
  if (!remember(countedShown, blockKey)) return
  const counts = new Map<string, number>()
  collectTypes(tree, counts)
  updateUsage([...counts].map(([type, count]) => ({ type, field: 'shown' as const, count })))
}

export function recordInlineUiFailure(blockKey: string, code: string): void {
  if (!remember(countedFailures, blockKey)) return
  const requested = /(?:^|\n)\s*root\s*=\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(code)?.[1]?.toLowerCase()
  const type = requested && INLINE_UI_USAGE_TYPES.has(requested) ? requested : 'unknown'
  updateUsage([{ type, field: 'failed', count: 1 }])
}
