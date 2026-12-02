import { parseModelFailureError, type ModelFailureKind } from '../model/failureKinds'
import type { Mode } from '../session/types'
import type { RunSnapshot } from './types'

export const RETRYABLE_MODEL_FAILURE_KINDS: ReadonlySet<ModelFailureKind> = new Set([
  'network', 'rate_limit', 'timeout', 'provider_unavailable'
])

export function isRetryableRunFailure(run: Pick<RunSnapshot, 'status' | 'terminalReason'>): boolean {
  if (run.status !== 'failed' || !run.terminalReason) return false
  const failure = parseModelFailureError(run.terminalReason)
  return failure !== null && RETRYABLE_MODEL_FAILURE_KINDS.has(failure.kind)
}

export function hasPendingRunInteraction(run: Pick<RunSnapshot, 'pendingInteractions'>): boolean {
  return run.pendingInteractions.some(i => i.status === 'pending' || i.status === 'submitting')
}

export function canResumeSession(input: {
  sessionMode: Mode
  latestEffectiveRunOnActiveBranch: Pick<RunSnapshot, 'status' | 'terminalReason' | 'incompleteReason' | 'pendingInteractions'> | null
  hasUndeliveredCompletedSubagents: boolean
  hasPendingGoalConfirmation: boolean
}): boolean {
  const run = input.latestEffectiveRunOnActiveBranch
  if (input.sessionMode === 'learn' || input.hasPendingGoalConfirmation || (run && hasPendingRunInteraction(run))) {
    return false
  }
  return input.hasUndeliveredCompletedSubagents ||
    (run !== null && (
      run.status === 'interrupted' || run.status === 'cancelled' ||
      (run.status === 'completed' && run.incompleteReason !== undefined) ||
      isRetryableRunFailure(run)
    ))
}

export function isUnstartedRelayReservation(run: RunSnapshot): boolean {
  return !!run.relayTrigger && run.turnStartedAt === undefined && run.status === 'queued'
}

export function selectLatestEffectiveRunOnActiveBranch(
  runs: Iterable<RunSnapshot>,
  activeMessageIds: ReadonlySet<string>
): RunSnapshot | null {
  let latest: RunSnapshot | null = null
  for (const run of runs) {
    if (!activeMessageIds.has(run.messageId)) continue
    if (run.relayTrigger && run.turnStartedAt === undefined) continue
    if (!latest || run.createdAt > latest.createdAt ||
        (run.createdAt === latest.createdAt && run.runId.localeCompare(latest.runId) > 0)) {
      latest = run
    }
  }
  return latest
}
