import React, { useEffect, useMemo, useState } from 'react'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { isSubagentActive } from '../subagents/projection'
import { buildSubagentSummarySegments } from '../subagents/statusPresentation'
import { SubagentDiffCard } from '../subagents/SubagentDiffCard'
import { SubagentNameChip } from '../subagents/SubagentNameChip'
import { SubagentRosterRow } from '../subagents/SubagentRosterRow'
import { OverviewSection } from './OverviewSection'
import './SubagentSection.css'

const COLLAPSED_LIMIT = 4

export interface SubagentSectionProps {
  sessionId: string
  subagents: readonly SubagentActivityProjection[]
}

function statusSortRank(status: SubagentActivityProjection['status']): number {
  if (status === 'waiting_user') return 0
  if (isSubagentActive(status)) return 1
  return 2
}

function recencyKey(projection: SubagentActivityProjection): number {
  return projection.completedAt ?? projection.startedAt ?? 0
}

/** 会话总览的子代理分区：复用列表行与汇总片段，按阻塞优先排序并支持原地展开与批量停止。 */
export function SubagentSection({ sessionId, subagents }: SubagentSectionProps) {
  const openSubagent = useLayoutStore((state) => state.openSubagent)
  const [expanded, setExpanded] = useState(false)
  const [showSubagentDiff, setShowSubagentDiff] = useState(false)
  const [confirmStop, setConfirmStop] = useState(false)
  const [stoppingSubagents, setStoppingSubagents] = useState(false)
  const [stopError, setStopError] = useState<string>()

  useEffect(() => {
    setExpanded(false)
    setShowSubagentDiff(false)
    setConfirmStop(false)
    setStopError(undefined)
  }, [sessionId])

  useEffect(() => {
    if (!confirmStop) return
    const timer = window.setTimeout(() => setConfirmStop(false), 2000)
    return () => window.clearTimeout(timer)
  }, [confirmStop])

  const visibleSubagents = useMemo(
    () =>
      subagents
        .filter(
          (agent) =>
            isSubagentActive(agent.status) || agent.canResume || agent.status === 'interrupted'
        )
        .sort((left, right) => {
          const rankDiff = statusSortRank(left.status) - statusSortRank(right.status)
          if (rankDiff !== 0) return rankDiff
          const timeDiff = recencyKey(right) - recencyKey(left)
          if (timeDiff !== 0) return timeDiff
          return left.childRunId.localeCompare(right.childRunId)
        }),
    [subagents]
  )
  const withChanges = useMemo(
    () => subagents.filter((agent) => agent.fileChanges?.length),
    [subagents]
  )
  const activeStoppable = useMemo(
    () =>
      visibleSubagents.filter(
        (agent) => isSubagentActive(agent.status) && agent.status !== 'cancelling'
      ),
    [visibleSubagents]
  )

  const hasActive = visibleSubagents.some((agent) => isSubagentActive(agent.status))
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

  if (visibleSubagents.length === 0 && withChanges.length === 0) return null

  const segments = buildSubagentSummarySegments(visibleSubagents.map((agent) => agent.status))
  const displayed = expanded ? visibleSubagents : visibleSubagents.slice(0, COLLAPSED_LIMIT)

  const stopSubagents = async () => {
    setStopError(undefined)
    setStoppingSubagents(true)
    try {
      const result = await window.api.invoke('subagent:stop-all', {
        parentSessionId: sessionId,
        confirmedWrites: confirmStop
      })
      setConfirmStop(result.requiresConfirmation)
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error))
    } finally {
      setStoppingSubagents(false)
    }
  }

  return (
    <OverviewSection
      title="子代理"
      count={
        <>
          {visibleSubagents.length}
          {segments
            .filter((segment) => segment.emphasis !== 'muted')
            .map((segment) => (
              <span
                key={segment.bucket}
                className={`subagent-section__segment subagent-section__segment--${segment.emphasis}`}
              >
                {segment.text}
              </span>
            ))}
        </>
      }
      trailing={
        (withChanges.length > 0 || activeStoppable.length > 0) && (
          <span className="subagent-section__actions">
            {withChanges.length > 0 && (
              <button
                type="button"
                className="subagent-section__action"
                aria-expanded={showSubagentDiff}
                onClick={() => setShowSubagentDiff((value) => !value)}
              >
                汇总 Diff
              </button>
            )}
            {activeStoppable.length > 0 && (
              <button
                type="button"
                className={`subagent-section__action${confirmStop ? ' subagent-section__action--confirm' : ''}`}
                disabled={stoppingSubagents}
                onClick={() => void stopSubagents()}
              >
                {confirmStop ? '确认全部停止' : '全部停止'}
              </button>
            )}
          </span>
        )
      }
    >
      {stopError && (
        <p className="session-status__error" role="alert">
          {stopError}
        </p>
      )}

      {displayed.length > 0 && (
        <div className="subagent-section__list">
          {displayed.map((agent) => (
            <SubagentRosterRow key={agent.childRunId} projection={agent} nowMs={nowMs} />
          ))}
        </div>
      )}

      {!expanded && visibleSubagents.length > COLLAPSED_LIMIT && (
        <button
          type="button"
          className="subagent-section__more"
          onClick={() => setExpanded(true)}
        >
          查看全部 {visibleSubagents.length} 个
        </button>
      )}

      {showSubagentDiff && withChanges.length > 0 && (
        <div className="subagent-section__diffs">
          {withChanges.map((agent) => (
            <div key={agent.childSessionId} className="subagent-section__diff-item">
              <div className="subagent-section__diff-header">
                <SubagentNameChip
                  nickname={agent.nickname}
                  onClick={() =>
                    openSubagent({
                      parentSessionId: sessionId,
                      childSessionId: agent.childSessionId
                    })
                  }
                />
              </div>
              <SubagentDiffCard projection={agent} />
            </div>
          ))}
        </div>
      )}
    </OverviewSection>
  )
}
