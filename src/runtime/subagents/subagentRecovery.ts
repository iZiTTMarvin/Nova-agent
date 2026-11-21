import { isBackgroundSubagentExecution, type RunSnapshot, type SubagentRunDispatch } from '../../shared/run/types'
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

export function resolveSubagentRunOwnership(
  runId: string,
  getRun: (runId: string) => RunSnapshot | null
): { treeRootRunId: string; resourceOwnerRunId: string } {
  let root = runId
  let owner: string | undefined
  const visited = new Set<string>()
  while (!visited.has(root)) {
    visited.add(root)
    const dispatch = getRun(root)?.dispatch
    if (!dispatch) break
    if (isDetachedSubagentDispatch(dispatch)) owner ??= root
    root = dispatch.parentRunId
  }
  return { treeRootRunId: root, resourceOwnerRunId: owner ?? root }
}

export function isDetachedSubagentDispatch(dispatch: SubagentRunDispatch | undefined): boolean {
  return isBackgroundSubagentExecution(dispatch?.execution) || dispatch?.callKind === 'direct_resume'
}
