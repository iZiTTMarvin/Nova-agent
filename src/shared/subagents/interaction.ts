import type { InputQueueImage } from '../session/inputQueue'
import type { ResumeSubagentCommand, ResumeSubagentResult } from './recovery'

interface ChildTarget {
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly expectedRunId?: string
}

export interface SubagentSteerCommand extends ChildTarget {
  readonly content: string
  readonly images?: readonly InputQueueImage[]
  readonly imageSourceSessionId?: string
  readonly actor: 'user' | 'parent_agent'
  readonly submissionId?: string
}

export type TaskSteerOutcome =
  | { readonly status: 'steered'; readonly childSessionId: string; readonly childRunId: string; readonly submissionId: string }
  | { readonly status: 'already_finished'; readonly childSessionId: string; readonly lastRunId: string; readonly lastStatus: 'completed' | 'failed' | 'cancelled' | 'interrupted'; readonly hint: string }
  | { readonly status: 'not_steerable'; readonly childSessionId: string; readonly reason: string }

export type SubagentInteractCommand =
  | ResumeSubagentCommand
  | (ChildTarget & { readonly kind: 'steer'; readonly content: string; readonly queueItemId?: string; readonly images?: readonly InputQueueImage[] })
  | (ChildTarget & { readonly kind: 'followup'; readonly content: string; readonly images?: readonly InputQueueImage[] })

export type SubagentInteractResult = ResumeSubagentResult | { kind: 'steering'; outcome: TaskSteerOutcome }
