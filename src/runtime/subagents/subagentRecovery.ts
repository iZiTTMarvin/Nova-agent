import type { RunSnapshot, SubagentRunDispatch } from '../../shared/run/types'
import type { UncertainSubagentTool } from '../../shared/subagents/recovery'
import type { SessionData } from '../sessions/types'

export function isRecoverableChildRun(run: RunSnapshot): boolean {
  return run.status === 'interrupted' ||
    (run.status === 'cancelled' && Boolean(run.deliveryBinding?.invalidatedReason?.startsWith('control_intent:stop:')))
}

export function listUncertainSubagentTools(
  run: RunSnapshot,
  session: SessionData,
  inFlightOnly = false
): UncertainSubagentTool[] {
  const runMessage = session.messages.find(message => message.id === run.messageId)
  const blocks = run.turnDraft?.blocks ?? runMessage?.blocks ?? []
  return (run.toolCommits ?? []).flatMap(commit => {
    if (commit.idempotent || commit.phase === 'committed' ||
        (inFlightOnly && commit.phase !== 'prepared' && commit.phase !== 'executing')) return []
    const tool = blocks.find(block => block.type === 'tool' && block.toolCallId === commit.toolCallId)
    const call = runMessage?.toolCalls?.find(call => call.id === commit.toolCallId)
    const input = tool?.type === 'tool' ? tool.arguments : call?.arguments
    const target = typeof input === 'string' ? input : JSON.stringify(input)
    return [{ toolName: commit.toolName, target: target?.slice(0, 200) || commit.checkpointRef || commit.toolCallId }]
  })
}

export function isDetachedSubagentDispatch(dispatch: SubagentRunDispatch | undefined): boolean {
  return dispatch?.execution === 'background_read_only' || dispatch?.callKind === 'direct_resume'
}
