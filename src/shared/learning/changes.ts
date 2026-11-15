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
}
