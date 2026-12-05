export type LearningChangeSource =
  | { readonly source: 'nova_turn'; readonly devSessionId: string; readonly devMessageId: string }
  | { readonly source: 'git_commit'; readonly sha: string }

export interface LearningChangeSummary {
  readonly source: LearningChangeSource
  readonly title: string
  readonly createdAt: number
  readonly fileCount: number
  readonly hasCompleteDiff: boolean
}

/** 有界教学上下文；内容完全由主进程从持久化记录或 Git 读取。 */
export type LearningChangeResult =
  | { readonly ok: true; readonly context: LearningChangeContext }
  | { readonly ok: false; readonly message: string }

export const LARGE_CHANGE_FILE_THRESHOLD = 15

const MAX_OVERVIEW_GROUPS = 12
const MAX_OVERVIEW_SAMPLES = 4

export interface LearningChangeRunOutput {
  readonly command: string
  readonly output: string
  readonly failed?: boolean
}

export interface LearningChangeContext {
  readonly source: LearningChangeSource
  readonly title: string
  readonly reason: string
  readonly assistantExcerpt: string
  readonly files: readonly string[]
  readonly diffText: string
  readonly hasBeforeSnapshots: boolean
  readonly omittedFileCount: number
  readonly omittedLineCount: number
  /** 大改动只提供按目录聚合的变更概览，由模型先讲主线再按需读核心文件。 */
  readonly summaryOnly?: boolean
  readonly totalFileCount?: number
  /** 开发阶段已落盘的命令运行输出摘录（只读历史记录，学习态不执行命令）。 */
  readonly runOutputs?: readonly LearningChangeRunOutput[]
}

/** 将大改动的文件列表按模块目录聚合，避免在主进程计算大体积 diff 或按字母序误裁核心文件。 */
export function summarizeChangedFilesByDirectory(files: readonly string[]): string {
  if (files.length === 0) return ''
  const groups = new Map<string, string[]>()
  for (const raw of files) {
    const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '')
    const segments = normalized.split('/').filter(Boolean)
    if (segments.length === 0) continue
    const dirDepth = Math.min(segments.length - 1, 3)
    const dir = dirDepth === 0 ? '（根目录）' : segments.slice(0, dirDepth).join('/')
    const sample = dirDepth === 0 ? segments[0]! : segments.slice(dirDepth).join('/')
    const bucket = groups.get(dir)
    if (bucket) bucket.push(sample)
    else groups.set(dir, [sample])
  }

  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
  const shown = sorted.slice(0, MAX_OVERVIEW_GROUPS)
  const lines = shown.map(([dir, items]) => {
    const samples = items.slice(0, MAX_OVERVIEW_SAMPLES).join(', ')
    const suffix = items.length > MAX_OVERVIEW_SAMPLES ? ` 等 ${items.length} 个` : ''
    return `- ${dir}（${items.length} 个文件）：${samples}${suffix}`
  })
  if (sorted.length > MAX_OVERVIEW_GROUPS) {
    const rest = sorted.slice(MAX_OVERVIEW_GROUPS)
    const restFiles = rest.reduce((sum, [, items]) => sum + items.length, 0)
    lines.push(`- 其余 ${rest.length} 个目录（共 ${restFiles} 个文件）`)
  }
  return lines.join('\n')
}
