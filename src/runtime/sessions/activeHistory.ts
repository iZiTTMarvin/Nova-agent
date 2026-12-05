import { isTerminalRunStatus, type RunSnapshot } from '../../shared/run/types'
import type { MessageBlock } from '../../shared/session/types'
import type { SessionData, SessionMessage } from './types'

export interface ActiveTurnIdentity {
  readonly runId: string
  readonly executionGeneration: number
}

export interface ActiveTurnDraft extends ActiveTurnIdentity {
  readonly sessionId: string
  readonly draft: NonNullable<RunSnapshot['turnDraft']>
}

export type ReadActiveTurnDraft = () => ActiveTurnDraft | null

export function selectActiveTurnDraft(
  snapshot: RunSnapshot | null | undefined,
  sessionId: string,
  expected: ActiveTurnIdentity
): ActiveTurnDraft | null {
  const draft = snapshot?.turnDraft
  if (!snapshot || !draft || draft.finalized || draft.messageId !== snapshot.messageId ||
      snapshot.sessionId !== sessionId || snapshot.runId !== expected.runId ||
      snapshot.executionGeneration !== expected.executionGeneration ||
      isTerminalRunStatus(snapshot.status) || snapshot.status === 'cancelling') return null
  return { ...expected, sessionId, draft }
}

function settledStepCount(blocks: readonly MessageBlock[]): number {
  const complete = new Set<number>()
  const running = new Set<number>()
  for (const block of blocks) {
    if (
      block.type === 'image' ||
      block.type === 'runtime_input' ||
      block.type === 'compaction' ||
      block.responseStep === undefined
    ) continue
    if (block.type === 'text') complete.add(block.responseStep)
    if (block.type === 'tool' && block.status === 'running') running.add(block.responseStep)
  }
  let count = 0
  while (complete.has(count) && !running.has(count)) count++
  return count
}

export function isCurrentCompactionDraft(candidate: ActiveTurnDraft, current: ActiveTurnDraft | null): current is ActiveTurnDraft {
  return !!current && current.runId === candidate.runId && current.executionGeneration === candidate.executionGeneration &&
    current.sessionId === candidate.sessionId && current.draft.messageId === candidate.draft.messageId &&
    settledStepCount(current.draft.blocks) >= settledStepCount(candidate.draft.blocks)
}

/** 读取活动路径上已提交的完整步骤，保持与正式归档相同的消息坐标。 */
export function buildActiveHistory(session: SessionData, active?: ActiveTurnDraft | null): SessionData {
  if (!active || active.sessionId !== session.id || active.draft.finalized) return session
  const { draft } = active
  if (session.messages.some(message => message.id === draft.messageId)) return session
  const leaf = session.messages.find(message => message.id === session.currentLeafId)
  const parentId = draft.continuationParentId ?? draft.userDelivery?.userMessageId ?? (leaf?.role === 'user' ? leaf.id : undefined)
  if (!parentId || leaf?.id !== parentId) return session

  const steps = settledStepCount(draft.blocks)
  const blocks = draft.blocks.filter(block => {
    if (block.type === 'runtime_input') return block.afterStep < steps
    if (block.type === 'image' || block.type === 'compaction') return false
    return block.responseStep !== undefined && block.responseStep < steps
  })
  const message: SessionMessage = { id: draft.messageId, parentId, role: 'assistant', content: '', blocks,
    userDelivery: draft.userDelivery, timestamp: draft.updatedAt }
  return { ...session, messages: [...session.messages, message], currentLeafId: message.id }
}
