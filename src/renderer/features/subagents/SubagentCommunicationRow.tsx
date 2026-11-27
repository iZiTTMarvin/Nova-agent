import React from 'react'
import type { SubagentNotificationInput } from '../../../shared/session/types'
import { ChevronIcon } from '../../components/Icons'
import { useLayoutStore, type SubagentTarget } from '../../stores/useLayoutStore'
import type { RendererToolBlock } from '../../stores/types'
import {
  selectLatestSubagentByChildSessionId,
  selectSubagentByParentToolCallId,
  useSubagentProjectionStore
} from './projection'
import { SubagentNameChip } from './SubagentNameChip'
import './SubagentCommunicationRow.css'

function CommunicationRow({
  direction,
  nickname,
  text,
  target
}: {
  direction: 'to' | 'from'
  nickname: string
  text: string
  target: SubagentTarget
}) {
  const openSubagent = useLayoutStore((state) => state.openSubagent)
  const handleOpen = () => openSubagent(target)
  const label = direction === 'to' ? `主代理 → ${nickname}，${text}` : `${nickname} → 主代理，${text}`

  return (
    <div className="subagent-communication-row">
      <button
        type="button"
        className="subagent-communication-row__overlay"
        onClick={handleOpen}
        aria-label={label}
        title={text}
      />
      <span className="subagent-communication-row__dir" aria-hidden="true">
        {direction === 'to' ? '↪' : '↩'}
      </span>
      {direction === 'to' ? (
        <>
          <span className="subagent-communication-row__actor">主代理</span>
          <span className="subagent-communication-row__dir" aria-hidden="true">
            →
          </span>
          <SubagentNameChip
            nickname={nickname}
            onClick={handleOpen}
            className="subagent-communication-row__chip"
          />
        </>
      ) : (
        <>
          <SubagentNameChip
            nickname={nickname}
            onClick={handleOpen}
            className="subagent-communication-row__chip"
          />
          <span className="subagent-communication-row__dir" aria-hidden="true">
            →
          </span>
          <span className="subagent-communication-row__actor">主代理</span>
        </>
      )}
      <span className="subagent-communication-row__text" title={text}>
        {text}
      </span>
      <ChevronIcon size={12} direction="right" className="subagent-communication-row__chevron" />
    </div>
  )
}

const USER_STEER_HINT_MAX_CODE_POINTS = 40

function clampUserSteerHint(raw: string | undefined): string {
  const collapsed = (raw ?? '').replace(/\s+/g, ' ').trim()
  if (!collapsed) return '…'
  const chars = Array.from(collapsed)
  if (chars.length <= USER_STEER_HINT_MAX_CODE_POINTS) return collapsed
  return `${chars.slice(0, USER_STEER_HINT_MAX_CODE_POINTS - 1).join('').trimEnd()}…`
}

function SubagentUserSteerHint({
  block,
  sessionId
}: {
  block: SubagentNotificationInput
  sessionId: string
}) {
  const openSubagent = useLayoutStore((state) => state.openSubagent)
  const projection = useSubagentProjectionStore(
    (state) =>
      state.byChildRunId[block.sourceRunId] ??
      (block.childSessionId
        ? selectLatestSubagentByChildSessionId(state, block.childSessionId)
        : undefined)
  )
  const childSessionId = block.childSessionId ?? projection?.childSessionId
  const nickname = block.nickname?.trim() || projection?.nickname || '子代理'
  const clamped = clampUserSteerHint(block.userMessage)
  const fullMessage = block.userMessage?.trim()

  return (
    <div
      className="subagent-steer-hint"
      role="status"
      data-subject="user_steer"
      title={fullMessage || undefined}
    >
      <span className="subagent-steer-hint__lead">你向</span>
      <SubagentNameChip
        nickname={nickname}
        onClick={
          childSessionId
            ? () => openSubagent({ parentSessionId: sessionId, childSessionId })
            : undefined
        }
      />
      <span className="subagent-steer-hint__text">{`补充了一句:「${clamped}」`}</span>
    </div>
  )
}

function SubagentCompletionReportRow({
  block,
  sessionId
}: {
  block: SubagentNotificationInput
  sessionId: string
}) {
  const projection = useSubagentProjectionStore((state) => state.byChildRunId[block.sourceRunId])
  if (!projection) {
    return (
      <div className="subagent-communication-row" role="status">
        子代理结果已同步
      </div>
    )
  }
  const text = projection.failure?.message ?? projection.summary ?? '结果已同步'
  return (
    <CommunicationRow
      direction="from"
      nickname={projection.nickname}
      text={text}
      target={{
        parentSessionId: sessionId,
        childSessionId: projection.childSessionId,
        focusMessageId: projection.resultMessageId
      }}
    />
  )
}

export function SubagentReportRow({
  block,
  sessionId
}: {
  block: SubagentNotificationInput
  sessionId: string
}) {
  if (block.subject === 'user_steer') {
    return <SubagentUserSteerHint block={block} sessionId={sessionId} />
  }
  return <SubagentCompletionReportRow block={block} sessionId={sessionId} />
}

function readSteeringId(result: string | undefined): string | undefined {
  if (!result) return
  try {
    const value: unknown = JSON.parse(result)
    if (
      value &&
      typeof value === 'object' &&
      'status' in value &&
      value.status === 'steered' &&
      'submissionId' in value &&
      typeof value.submissionId === 'string'
    ) {
      return value.submissionId
    }
  } catch {
    return undefined
  }
}

export function SubagentInstructionRow({
  block,
  sessionId,
  fallback
}: {
  block: RendererToolBlock
  sessionId: string
  fallback: React.ReactNode
}) {
  const childId = block.arguments.child_session_id
  const followup = block.toolName === 'task_followup'
  const projection = useSubagentProjectionStore((state) =>
    followup
      ? selectSubagentByParentToolCallId(state, block.toolCallId)
      : typeof childId === 'string'
        ? selectLatestSubagentByChildSessionId(state, childId)
        : undefined
  )
  const text = followup ? block.arguments.task : block.arguments.instruction
  const focusMessageId = followup ? projection?.instructionMessageId : readSteeringId(block.result)
  if (!projection || typeof text !== 'string' || (!followup && !focusMessageId) || block.status === 'error') {
    return fallback
  }
  return (
    <CommunicationRow
      direction="to"
      nickname={projection.nickname}
      text={text}
      target={{
        parentSessionId: sessionId,
        childSessionId: projection.childSessionId,
        focusMessageId
      }}
    />
  )
}
