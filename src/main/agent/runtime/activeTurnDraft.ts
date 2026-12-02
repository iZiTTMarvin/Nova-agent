import type { RunCoordinator } from '../../../runtime/run'
import { selectActiveTurnDraft, type ActiveTurnIdentity, type ReadActiveTurnDraft } from '../../../runtime/sessions'

export function createActiveTurnDraftReader(
  coordinator: Pick<RunCoordinator, 'getSnapshot' | 'isExecutionCurrent'>,
  sessionId: string,
  getTurn: () => ActiveTurnIdentity
): ReadActiveTurnDraft {
  return () => {
    const turn = getTurn()
    if (!coordinator.isExecutionCurrent(turn.runId, turn.executionGeneration)) return null
    return selectActiveTurnDraft(coordinator.getSnapshot(turn.runId), sessionId, turn)
  }
}
