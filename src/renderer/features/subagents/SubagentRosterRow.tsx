import React from 'react'
import type { RunSnapshot } from '../../../shared/run/types'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { useRunStore } from '../../stores/useRunStore'
import { describeSubagentCurrentAction } from './currentAction'
import { formatElapsed } from './elapsed'
import { isSubagentActive } from './projection'
import { presentSubagentStatus } from './statusPresentation'
import { SubagentNameChip } from './SubagentNameChip'
import { SubagentStatusGlyph } from './SubagentStatusGlyph'
import './SubagentRosterRow.css'

export interface SubagentRosterProjectionRowProps {
  placeholder?: false
  projection: SubagentActivityProjection
  /** 由父组或总览分区统一维护的当前时间，避免每行各自创建计时器。 */
  nowMs: number
  /** 可选显式快照；缺省时按 childRunId 订阅 useRunStore。 */
  snapshot?: RunSnapshot | null
  /** 整行点击回调；缺省时在右栏打开对应子代理详情。 */
  onClick?: () => void
}

export interface SubagentRosterPlaceholderRowProps {
  placeholder: true
  title: string
  action?: string
}

export type SubagentRosterRowProps =
  | SubagentRosterProjectionRowProps
  | SubagentRosterPlaceholderRowProps

function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (!text) return undefined
  for (const line of text.split(/\r?\n|\r/)) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return undefined
}

const SubagentRosterPlaceholderRow: React.FC<SubagentRosterPlaceholderRowProps> = ({
  title,
  action = '准备中'
}) => (
  <div className="subagent-roster-row-container">
    <button
      type="button"
      className="subagent-roster-row subagent-roster-row--placeholder"
      disabled
      title={`${title} · ${action}`}
      aria-label={`${title}，${action}`}
    >
      <SubagentStatusGlyph status="placeholder" className="subagent-roster-row__glyph" />
      <span className="subagent-roster-row__body">
        <span className="subagent-roster-row__title">{title}</span>
        {action && <span className="subagent-roster-row__action">{action}</span>}
      </span>
    </button>
  </div>
)

const SubagentRosterProjectionRow: React.FC<SubagentRosterProjectionRowProps> = ({
  projection,
  nowMs,
  snapshot: snapshotProp,
  onClick
}) => {
  const openSubagent = useLayoutStore((state) => state.openSubagent)
  const storeSnapshot = useRunStore((state) => state.snapshotsByRunId[projection.childRunId])
  const snapshot = snapshotProp !== undefined ? snapshotProp : storeSnapshot

  const active = isSubagentActive(projection.status)
  const status = presentSubagentStatus(projection.status)
  const modelId = projection.model?.modelId
  const actionText = active
    ? describeSubagentCurrentAction(projection, snapshot)
    : firstNonEmptyLine(projection.failure?.message ?? projection.summary)

  const changes = projection.fileChanges ?? []
  const added = changes.reduce((sum, change) => sum + change.addedLines, 0)
  const removed = changes.reduce((sum, change) => sum + change.removedLines, 0)
  const elapsed = formatElapsed(
    projection.startedAt,
    active ? nowMs : (projection.completedAt ?? nowMs)
  )

  const tooltip = [
    projection.nickname,
    projection.profile.name,
    modelId,
    status.label,
    projection.title,
    actionText
  ]
    .filter(Boolean)
    .join(' · ')

  const handleClick = () => {
    if (onClick) {
      onClick()
      return
    }
    openSubagent({
      parentSessionId: projection.parentSessionId,
      childSessionId: projection.childSessionId
    })
  }

  return (
    <div className="subagent-roster-row-container">
      <button
        type="button"
        className="subagent-roster-row"
        onClick={handleClick}
        title={tooltip}
        aria-label={`${projection.nickname}，${status.label}，${projection.title}`}
      >
        <SubagentStatusGlyph status={projection.status} className="subagent-roster-row__glyph" />
        <SubagentNameChip nickname={projection.nickname} className="subagent-roster-row__name" />
        {modelId && <span className="subagent-roster-row__model">{modelId}</span>}
        <span className="subagent-roster-row__body">
          <span className="subagent-roster-row__title">{projection.title}</span>
          {actionText && (
            <span
              className={
                projection.status === 'failed'
                  ? 'subagent-roster-row__action subagent-roster-row__action--error'
                  : 'subagent-roster-row__action'
              }
            >
              {actionText}
            </span>
          )}
        </span>
        {changes.length > 0 && (
          <span className="subagent-roster-row__diff">
            +{added} −{removed}
          </span>
        )}
        {elapsed && <span className="subagent-roster-row__elapsed">{elapsed}</span>}
      </button>
    </div>
  )
}

/** 聊天汇总组与会话总览共用的子代理单行入口（支持批次未水合时的占位行形态）。 */
export const SubagentRosterRow: React.FC<SubagentRosterRowProps> = React.memo((props) =>
  props.placeholder ? (
    <SubagentRosterPlaceholderRow {...props} />
  ) : (
    <SubagentRosterProjectionRow {...props} />
  )
)
