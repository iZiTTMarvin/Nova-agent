/**
 * TurnProcessTree — 回合工作区折叠容器
 *
 * 两层折叠：「已工作 X 分 X 秒」折叠头收起整段过程；过程内两段说话之间的思考与工具调用
 * 再收成活动组。最终结论文案不在折叠区内，始终外露。
 */
import { isBackgroundSubagentExecution } from '../../../shared/run/types'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronIcon } from '../../components/Icons'
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion'
import { TurnProcessCollapsible } from './TurnProcessCollapsible'
import { ProcessTraceList } from './ProcessTraceList'
import { formatWorkedHeader, MISSING_ANSWER_TEXT } from './turnSummaryDisplay'
import type { PendingPlanReview } from '../../../shared/planReview'
import type { TurnRenderModel, TurnTimelineSegment } from './turnProcessModel'
import type { RendererMessageBlock } from '../../stores/types'
import { useSubagentProjectionStore, isSubagentActive } from '../subagents/projection'
import './TurnProcessTree.css'

export interface TurnProcessTreeProps {
  model: TurnRenderModel
  messageId: string
  isLive: boolean
  interrupted?: boolean
  interruption?: string
  isCurrentAssistantGenerating: boolean
  onRenderPoolTick?: () => void
  isTurnActiveForThisMsg: boolean
  isPausedForInput: boolean
  blocks: RendererMessageBlock[]
  sessionId?: string | null
  pendingPlanReview?: PendingPlanReview | null
  persistedUserOpen?: boolean
  onUserOpenChange?: (open: boolean) => void
}

function groupTimeline(timeline: TurnTimelineSegment[]): Array<{
  display: TurnTimelineSegment['display']
  segments: TurnTimelineSegment[]
}> {
  const groups: Array<{
    display: TurnTimelineSegment['display']
    segments: TurnTimelineSegment[]
  }> = []
  for (const segment of timeline) {
    const current = groups.at(-1)
    if (current?.display === segment.display) current.segments.push(segment)
    else groups.push({ display: segment.display, segments: [segment] })
  }
  return groups
}

export const TurnProcessTree: React.FC<TurnProcessTreeProps> = React.memo(function TurnProcessTree({
  model,
  messageId,
  isLive,
  interrupted = false,
  interruption,
  isCurrentAssistantGenerating,
  onRenderPoolTick,
  isTurnActiveForThisMsg,
  isPausedForInput,
  blocks,
  sessionId,
  pendingPlanReview,
  persistedUserOpen,
  onUserOpenChange
}) {
  const reducedMotion = usePrefersReducedMotion()
  const headerRef = useRef<HTMLButtonElement>(null)
  const userToggledRef = useRef(persistedUserOpen !== undefined)
  const prevIsLiveRef = useRef(isLive)

  // 中断保留阅读现场；历史中断轮次也默认展示过程。
  const [userOpen, setUserOpen] = useState(persistedUserOpen ?? (isLive || interrupted))
  const open = userOpen

  // 只有正常完成才自动收起，停止不改变展开状态。
  useEffect(() => {
    const wasLive = prevIsLiveRef.current
    prevIsLiveRef.current = isLive

    if (wasLive !== isLive && !userToggledRef.current && (isLive || !interrupted)) {
      setUserOpen(isLive)
    }
  }, [isLive, interrupted])

  const toggle = useCallback(() => {
    userToggledRef.current = true
    setUserOpen(prev => {
      const next = !prev
      onUserOpenChange?.(next)
      return next
    })
  }, [onUserOpenChange])

  const subagentToolCallIds = useMemo(() => {
    const ids: string[] = []
    for (const block of blocks) {
      if (
        block.type === 'tool' &&
        (block.toolName === 'task' || block.toolName === 'batch_task' || block.toolName === 'task_followup')
      ) {
        ids.push(block.toolCallId)
      }
    }
    return ids
  }, [blocks])

  const activeSubagentsInTurn = useSubagentProjectionStore((state) => {
    if (!sessionId || subagentToolCallIds.length === 0) return 0
    let count = 0
    for (const toolCallId of subagentToolCallIds) {
      const childRunId = state.childRunIdByParentToolCallId[toolCallId]
      if (childRunId) {
        const projection = state.byChildRunId[childRunId]
        if (projection && (isBackgroundSubagentExecution(projection.execution) || projection.detached) && isSubagentActive(projection.status)) {
          count++
        }
      }
    }
    return count
  })

  const headerTitle = formatWorkedHeader({
    phase: model.phase,
    durationMs: model.durationMs
  })

  const groups = useMemo(() => groupTimeline(model.timeline), [model.timeline])
  const trace = (segments: TurnTimelineSegment[]) => (
    <ProcessTraceList
      segments={segments}
      messageId={messageId}
      blocks={blocks}
      sessionId={sessionId}
      pendingPlanReview={pendingPlanReview}
      isTurnActiveForThisMsg={isTurnActiveForThisMsg}
      isPausedForInput={isPausedForInput}
      isCurrentAssistantGenerating={isCurrentAssistantGenerating}
      keepLastActivityOpen={isLive || interrupted}
      onRenderPoolTick={onRenderPoolTick}
    />
  )

  return (
    <div className={`turn-process-tree${isLive ? ' turn-process-tree--live' : ''}`} data-testid="turn-process-tree">
      {!isLive && model.hasProcess ? (
        <button
          ref={headerRef}
          type="button"
          className="turn-process-tree__header"
          onClick={toggle}
          aria-expanded={open}
          data-testid="turn-process-header"
        >
          <span className="turn-process-tree__header-title">{headerTitle}</span>
          {activeSubagentsInTurn > 0 && (
            <span className="turn-process-tree__header-meta">
              {activeSubagentsInTurn} 个后台任务进行中
            </span>
          )}
          <ChevronIcon
            size={12}
            direction={open ? 'down' : 'right'}
            className="turn-process-tree__chevron"
          />
        </button>
      ) : null}

      {groups.map((group, index) => group.display === 'persistent' ? (
        <React.Fragment key={`persistent-${index}`}>{trace(group.segments)}</React.Fragment>
      ) : (
        <TurnProcessCollapsible
          key={`process-${index}`}
          open={isLive || open}
          reducedMotion={reducedMotion}
          className="turn-process-tree__body"
          pinHeaderRef={headerRef}
        >
          {trace(group.segments)}
        </TurnProcessCollapsible>
      ))}

      {interruption && <div className="turn-process-tree__interruption" role="status">{interruption}</div>}

      {model.missingAnswer && !interrupted && (
        <div className="turn-process-tree__no-summary" data-testid="turn-no-summary">
          {MISSING_ANSWER_TEXT}
        </div>
      )}
    </div>
  )
})
