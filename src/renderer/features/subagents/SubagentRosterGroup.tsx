import React, { useEffect, useMemo, useRef, useState } from 'react'
import { shallow } from 'zustand/shallow'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import { batchItemToolCallIdPrefix } from '../../../shared/subagents/batch'
import { normalizeSubagentTitle } from '../../../shared/subagents/presentation'
import { ChevronIcon } from '../../components/Icons'
import { useAgentStore } from '../../stores/useAgentStore'
import type { RendererToolBlock } from '../../stores/types'
import { groupOpenKey } from '../chat/ToolCallGroup'
import { ToolTraceRow } from '../chat/ToolTraceRow'
import { TurnProcessCollapsible } from '../chat/TurnProcessCollapsible'
import { InlinePermissionBar } from '../permissions/InlinePermissionBar'
import {
  isSubagentActive,
  selectSubagentByParentToolCallId,
  selectSubagentsByBatchToolCallId,
  useSubagentProjectionStore,
  type SubagentProjectionState
} from './projection'
import { buildSubagentSummarySegments } from './statusPresentation'
import { SubagentRosterRow } from './SubagentRosterRow'
import './SubagentRosterGroup.css'

export interface SubagentRosterGroupProps {
  groupId: string
  blocks: readonly RendererToolBlock[]
  isGenerating?: boolean
  traceOpen?: Readonly<Record<string, boolean>>
  onTraceOpenChange?: (key: string, open: boolean) => void
}

type RosterEntry =
  | { readonly kind: 'projection'; readonly key: string; readonly projection: SubagentActivityProjection }
  | { readonly kind: 'placeholder'; readonly key: string; readonly title: string }

function extractBatchItemId(
  batchToolCallId: string,
  parentToolCallId: string | undefined
): string | null {
  if (!parentToolCallId) return null
  const prefix = batchItemToolCallIdPrefix(batchToolCallId)
  if (!parentToolCallId.startsWith(prefix)) return null
  const rest = parentToolCallId.slice(prefix.length)
  const separator = rest.indexOf(':')
  return separator >= 0 ? rest.slice(separator + 1) : null
}

function buildRosterEntries(
  blocks: readonly RendererToolBlock[],
  projectionState: Pick<SubagentProjectionState, 'byChildRunId' | 'childRunIdByParentToolCallId'>
): { entries: RosterEntry[]; projectionCount: number } {
  const fullState: SubagentProjectionState = {
    byChildRunId: projectionState.byChildRunId,
    childRunIdsByParentSessionId: {},
    childRunIdByParentToolCallId: projectionState.childRunIdByParentToolCallId
  }
  const entries: RosterEntry[] = []
  let projectionCount = 0

  for (const block of blocks) {
    if (block.toolName === 'batch_task') {
      const batchProjections = selectSubagentsByBatchToolCallId(fullState, block.toolCallId)
      const byItemId = new Map<string, SubagentActivityProjection>()
      for (const itemProjection of batchProjections) {
        const itemId = extractBatchItemId(block.toolCallId, itemProjection.parentToolCallId)
        if (itemId) byItemId.set(itemId, itemProjection)
      }

      const rawItems = Array.isArray(block.arguments.items) ? block.arguments.items : []
      if (rawItems.length > 0) {
        const matchedRunIds = new Set<string>()
        rawItems.forEach((rawItem, index) => {
          const item = rawItem && typeof rawItem === 'object'
            ? (rawItem as Record<string, unknown>)
            : {}
          const itemId = typeof item.itemId === 'string' ? item.itemId : undefined
          const found = itemId ? byItemId.get(itemId) : undefined
          if (found) {
            matchedRunIds.add(found.childRunId)
            projectionCount += 1
            entries.push({ kind: 'projection', key: found.childRunId, projection: found })
            return
          }
          const taskText = typeof item.task === 'string' ? item.task : ''
          const title = normalizeSubagentTitle(item.description, taskText)
          entries.push({
            kind: 'placeholder',
            key: `${block.toolCallId}:placeholder:${itemId ?? index}`,
            title
          })
        })
        for (const extra of batchProjections) {
          if (!matchedRunIds.has(extra.childRunId)) {
            projectionCount += 1
            entries.push({ kind: 'projection', key: extra.childRunId, projection: extra })
          }
        }
      } else {
        for (const itemProjection of batchProjections) {
          projectionCount += 1
          entries.push({
            kind: 'projection',
            key: itemProjection.childRunId,
            projection: itemProjection
          })
        }
      }
      continue
    }

    const projection = selectSubagentByParentToolCallId(fullState, block.toolCallId)
    if (projection) {
      projectionCount += 1
      entries.push({ kind: 'projection', key: projection.childRunId, projection })
    } else {
      const taskText = typeof block.arguments.task === 'string' ? block.arguments.task : ''
      entries.push({
        kind: 'placeholder',
        key: `${block.toolCallId}:placeholder`,
        title: normalizeSubagentTitle(block.arguments.description, taskText)
      })
    }
  }

  return { entries, projectionCount }
}

/**
 * 聊天流里的子代理派发汇总组：
 * 单个子代理直接画列表行；2 个及以上包在默认折叠的汇总头下，任意项等待授权时强制展开。
 * 整组无任何投影（旧历史或未水合瞬态）时逐块退回 ToolTraceRow；待历史块全部带 lineage 后可移除退化路径。
 */
export const SubagentRosterGroup: React.FC<SubagentRosterGroupProps> = React.memo(
  function SubagentRosterGroup({
    groupId,
    blocks,
    isGenerating = false,
    traceOpen: controlledTraceOpen,
    onTraceOpenChange: controlledOnTraceOpenChange
  }) {
    const projectionState = useSubagentProjectionStore(
      (state) => ({
        byChildRunId: state.byChildRunId,
        childRunIdByParentToolCallId: state.childRunIdByParentToolCallId
      }),
      shallow
    )
    const pendingPermissionRequests = useAgentStore((state) => state.pendingPermissionRequests)
    const pendingPermissionFallback = useAgentStore((state) => state.pendingPermissionRequest)
    const pendingPermissionList = pendingPermissionRequests.length > 0
      ? pendingPermissionRequests
      : pendingPermissionFallback ? [pendingPermissionFallback] : []

    const { entries, projectionCount } = useMemo(
      () => buildRosterEntries(blocks, projectionState),
      [blocks, projectionState]
    )

    const hasActive = entries.some(
      (entry) => entry.kind === 'projection' && isSubagentActive(entry.projection.status)
    )
    const [nowMs, setNowMs] = useState(() => Date.now())
    useEffect(() => {
      if (!hasActive) return
      setNowMs(Date.now())
      const timer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        setNowMs(Date.now())
      }, 1000)
      return () => window.clearInterval(timer)
    }, [hasActive])

    const headerRef = useRef<HTMLButtonElement>(null)
    const openKey = groupOpenKey(groupId)
    const [localOpen, setLocalOpen] = useState(false)
    const userOpen = controlledTraceOpen ? (controlledTraceOpen[openKey] ?? false) : localOpen

    if (projectionCount === 0) {
      return (
        <>
          {blocks.map((block) => (
            <ToolTraceRow
              key={block.toolCallId}
              toolCallId={block.toolCallId}
              name={block.toolName}
              args={block.arguments}
              status={block.status}
              result={block.result}
              isLiveStreaming={isGenerating && block.status === 'running'}
              {...(controlledOnTraceOpenChange
                ? {
                    open: controlledTraceOpen?.[block.toolCallId] ?? false,
                    onOpenChange: controlledOnTraceOpenChange
                  }
                : {})}
            />
          ))}
        </>
      )
    }

    const renderEntry = (entry: RosterEntry) => {
      if (entry.kind === 'placeholder') {
        return <SubagentRosterRow key={entry.key} placeholder title={entry.title} />
      }
      const matchedPermission =
        pendingPermissionList.find(item => item.sessionId === entry.projection.childSessionId) ?? null
      return (
        <React.Fragment key={entry.key}>
          <SubagentRosterRow projection={entry.projection} nowMs={nowMs} />
          {matchedPermission && (
            <div className="subagent-roster-group__permission">
              <InlinePermissionBar request={matchedPermission} />
            </div>
          )}
        </React.Fragment>
      )
    }

    if (entries.length === 1) {
      return (
        <div className="subagent-roster-group" data-group-id={groupId}>
          {renderEntry(entries[0]!)}
        </div>
      )
    }

    const hasWaitingUser = entries.some(
      (entry) => entry.kind === 'projection' && entry.projection.status === 'waiting_user'
    )
    const isOpen = hasWaitingUser || userOpen
    const segments = buildSubagentSummarySegments(
      entries.map((entry) => (entry.kind === 'projection' ? entry.projection.status : 'queued'))
    )

    const handleToggle = () => {
      if (hasWaitingUser) return
      const next = !userOpen
      if (controlledOnTraceOpenChange) controlledOnTraceOpenChange(openKey, next)
      else setLocalOpen(next)
    }

    return (
      <div className="subagent-roster-group" data-group-id={groupId}>
        <button
          ref={headerRef}
          type="button"
          className="subagent-roster-group__header"
          onClick={handleToggle}
          aria-expanded={isOpen}
        >
          <ChevronIcon
            size={12}
            direction={isOpen ? 'down' : 'right'}
            className="subagent-roster-group__chevron"
          />
          <span className="subagent-roster-group__count">{entries.length} 个子代理</span>
          {segments.map((segment) => (
            <span
              key={segment.bucket}
              className={`subagent-roster-group__segment subagent-roster-group__segment--${segment.emphasis}`}
            >
              {segment.text}
            </span>
          ))}
        </button>
        <TurnProcessCollapsible
          open={isOpen}
          className="subagent-roster-group__collapsible"
          pinHeaderRef={headerRef}
        >
          <div className="subagent-roster-group__rows">{entries.map(renderEntry)}</div>
        </TurnProcessCollapsible>
      </div>
    )
  }
)
