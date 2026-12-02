export interface UncertainSubagentTool {
  readonly toolName: string
  readonly target: string
}

export interface ResumeSubagentCommand {
  readonly kind: 'resume'
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly resumeRunId: string
  readonly note?: string
  readonly acknowledgeUncertainTools?: boolean
}

export type ResumeSubagentResult =
  | { kind: 'accepted'; runId: string }
  | { kind: 'needs_confirmation'; uncertainTools: readonly UncertainSubagentTool[] }
  | {
      kind: 'rejected'
      code: 'invalid_request' | 'not_found' | 'busy' | 'stale_run' | 'pending_interaction' | 'model_unavailable' | 'start_failed'
      message: string
    }

export type UndeliveredSubagentResult = 'restart_leftover' | 'relay_budget_exhausted'
