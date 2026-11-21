import React, { useEffect, useState } from 'react'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import { ToolTraceRow, type ToolTraceRowProps } from '../chat/ToolTraceRow'
import { InlinePermissionBar } from '../permissions/InlinePermissionBar'
import { useAgentStore } from '../../stores/useAgentStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { ChevronIcon } from '../../components/Icons'
import { isSubagentActive, selectSubagentByParentToolCallId, useSubagentProjectionStore } from './projection'
import { formatSubagentModelParts } from './modelLine'
import { presentSubagentStatus } from './statusPresentation'
import './SubagentActivityRow.css'

function formatElapsed(startedAt: number | undefined, endedAt: number): string | null {
  if (!startedAt) return null
  const seconds = Math.max(0, Math.floor((endedAt - startedAt) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`
}

export interface SubagentActivityRowProps {
  projection: SubagentActivityProjection
  fallbackResult?: string
}

export function SubagentActivityRow({ projection, fallbackResult }: SubagentActivityRowProps) {
  const active = isSubagentActive(projection.status)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active || !projection.startedAt) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active, projection.startedAt])

  const openSubagent = useLayoutStore(state => state.openSubagent)
  const permission = useAgentStore(state =>
    state.pendingPermissionRequest?.sessionId === projection.childSessionId ? state.pendingPermissionRequest : null)
  const status = presentSubagentStatus(projection.status)
  const elapsed = formatElapsed(projection.startedAt, active ? now : projection.completedAt ?? now)
  const modelParts = formatSubagentModelParts(projection)
  const changes = projection.fileChanges ?? []
  const added = changes.reduce((sum, change) => sum + change.addedLines, 0)
  const removed = changes.reduce((sum, change) => sum + change.removedLines, 0)
  const summary = active ? projection.latestActivity : projection.failure?.message ?? projection.summary ?? fallbackResult
  const line = (summary ?? status.label).split('\n').find(text => text.trim()) ?? status.label

  return (
    <section className={`subagent-activity-row subagent-activity-row--${status.tone}`}>
      <button type="button" className="subagent-activity-row__trigger"
        onClick={() => openSubagent({ parentSessionId: projection.parentSessionId, childSessionId: projection.childSessionId })}
        aria-label={`子代理 ${projection.profile.name}，${status.label}`}>
        <span className="subagent-activity-row__dot" aria-hidden="true" />
        <span className="subagent-activity-row__agent">{projection.profile.name}</span>
        {modelParts.length > 0 && <span className="subagent-activity-row__model">
          {modelParts.map((part, index) => <span className="subagent-model-part" key={index}>{part}</span>)}
        </span>}
        <span className="subagent-activity-row__activity" title={line}>{line}</span>
        {changes.length > 0 && <span className="subagent-activity-row__elapsed">+{added} −{removed}</span>}
        {elapsed && <span className="subagent-activity-row__elapsed">{elapsed}</span>}
        <ChevronIcon size={12} direction="right" />
      </button>
      {permission && <div className="subagent-activity-row__permission"><InlinePermissionBar request={permission} /></div>}
    </section>
  )
}

export interface SubagentToolRowProps extends ToolTraceRowProps {
  toolCallId: string
}

/** 新 task 有结构化 lineage 时渲染 Activity Row；旧历史保持普通工具行。 */
export const SubagentToolRow: React.FC<SubagentToolRowProps> = (props) => {
  const projection = useSubagentProjectionStore((state) =>
    selectSubagentByParentToolCallId(state, props.toolCallId)
  )
  if (!projection) return <ToolTraceRow {...props} />
  return <SubagentActivityRow projection={projection} fallbackResult={props.result} />
}
