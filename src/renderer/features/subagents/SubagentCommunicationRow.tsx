import type { SubagentNotificationInput } from '../../../shared/session/types'
import { ChevronIcon } from '../../components/Icons'
import { useLayoutStore, type SubagentTarget } from '../../stores/useLayoutStore'
import type { RendererToolBlock } from '../../stores/types'
import { selectLatestSubagentByChildSessionId, selectSubagentByParentToolCallId, useSubagentProjectionStore } from './projection'
import './SubagentActivityRow.css'

function CommunicationRow({ direction, name, text, target }: {
  direction: 'to' | 'from'
  name: string
  text: string
  target: SubagentTarget
}) {
  const openSubagent = useLayoutStore(state => state.openSubagent)
  return (
    <button type="button" className="subagent-communication-row" onClick={() => openSubagent(target)}>
      <span aria-hidden="true">{direction === 'to' ? '↪' : '↩'}</span>
      <span className="subagent-activity-row__agent">{direction === 'to' ? `主代理 → ${name}` : `${name} → 主代理`}</span>
      <span className="subagent-activity-row__activity" title={text}>{text}</span>
      <ChevronIcon size={12} direction="right" />
    </button>
  )
}

export function SubagentReportRow({ block, sessionId }: { block: SubagentNotificationInput; sessionId: string }) {
  const projection = useSubagentProjectionStore(state => state.byChildRunId[block.sourceRunId])
  if (!projection) return <div className="subagent-communication-row" role="status">子任务结果已同步</div>
  const text = projection.failure?.message ?? projection.summary ?? '结果已同步'
  return <CommunicationRow direction="from" name={projection.profile.name} text={text} target={{
    parentSessionId: sessionId, childSessionId: projection.childSessionId, focusMessageId: projection.resultMessageId
  }} />
}

function readSteeringId(result: string | undefined): string | undefined {
  if (!result) return
  try {
    const value: unknown = JSON.parse(result)
    if (value && typeof value === 'object' && 'status' in value && value.status === 'steered' &&
        'submissionId' in value && typeof value.submissionId === 'string') return value.submissionId
  } catch {
    return undefined
  }
}

export function SubagentInstructionRow({ block, sessionId, fallback }: {
  block: RendererToolBlock
  sessionId: string
  fallback: React.ReactNode
}) {
  const childId = block.arguments.child_session_id
  const followup = block.toolName === 'task_followup'
  const projection = useSubagentProjectionStore(state =>
    followup ? selectSubagentByParentToolCallId(state, block.toolCallId) :
      typeof childId === 'string' ? selectLatestSubagentByChildSessionId(state, childId) : undefined)
  const text = followup ? block.arguments.task : block.arguments.instruction
  const focusMessageId = followup ? projection?.instructionMessageId : readSteeringId(block.result)
  if (!projection || typeof text !== 'string' || (!followup && !focusMessageId) || block.status === 'error') return fallback
  return <CommunicationRow direction="to" name={projection.profile.name} text={text} target={{
    parentSessionId: sessionId, childSessionId: projection.childSessionId, focusMessageId
  }} />
}
