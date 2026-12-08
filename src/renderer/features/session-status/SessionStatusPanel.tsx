import { registerChatEscape } from '../../lib/chatEscape'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { shallow } from 'zustand/shallow'
import type { ActivePlanDocument } from '../../../shared/workspace/types'
import { useChatStore } from '../../stores/useChatStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { selectSessionIsRunning, selectSessionSnapshot, useRunStore } from '../../stores/useRunStore'
import { selectSessionTodoState, useTodoStore } from '../todo/useTodoStore'
import { useSubagentProjectionStore, isSubagentActive, selectLatestSubagentsForParent } from '../subagents/projection'
import { StatusSprite } from './StatusSprite'
import { findStatusPlan, STATUS_WIDE_MIN_WIDTH } from './statusModel'
import { useSessionChanges } from './useSessionChanges'
import { useSessionNetChanges } from './useSessionNetChanges'
import { OverviewEntries } from './OverviewEntries'
import { ProgressSection } from './ProgressSection'
import { SubagentSection } from './SubagentSection'
import { PlanSection } from './PlanSection'
import { ProcessSection } from '../background-tasks/ProcessSection'
import { useBackgroundTaskStore } from '../background-tasks/useBackgroundTaskStore'
import './SessionStatusPanel.css'

/** 对角内收图标：表达将悬浮卡片收回到顶栏入口，而非关闭删除。 */
function CollapseCardIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 2v4h4M14 2l-4 4M6 14v-4H2M2 14l4-4" />
    </svg>
  )
}

export interface SessionStatusPanelProps {
  sessionId: string
  surface?: 'rail' | 'inspector'
  headerSlot?: HTMLElement | null
  statusMotion?: boolean
  onExpandedChange?: (sessionId: string, expanded: boolean) => void
}

export function SessionStatusPanel({
  sessionId,
  surface = 'rail',
  headerSlot,
  statusMotion = false,
  onExpandedChange
}: SessionStatusPanelProps) {
  const railRef = useRef<HTMLElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const workspaceWidthRef = useRef<number | null>(null)

  const inspectorOpen = useLayoutStore(state => state.inspectorOpen)
  const inspectorSurface = useLayoutStore(state => state.inspectorSurface)
  const openStatus = useLayoutStore(state => state.openStatus)
  const closeInspector = useLayoutStore(state => state.closeInspector)

  const todoState = useTodoStore(state => selectSessionTodoState(state, sessionId))
  const turnRunning = useRunStore(state => selectSessionIsRunning(state, sessionId))
  const { activeRunId, hasPendingUserAction } = useRunStore(state => {
    const snap = selectSessionSnapshot(state, sessionId)
    return {
      activeRunId: snap?.runId ?? null,
      hasPendingUserAction: Boolean(
        (snap?.pendingInteractions?.length ?? 0) > 0 ||
        snap?.status === 'failed'
      )
    }
  }, shallow)
  const todoLive =
    turnRunning &&
    !todoState?.archivedReason &&
    (!todoState?.runId || todoState.runId === activeRunId)
  const subagents = useSubagentProjectionStore(state => selectLatestSubagentsForParent(state, sessionId), shallow)
  const visibleSubagents = useMemo(() => subagents.filter(agent => isSubagentActive(agent.status) || agent.canResume || agent.status === 'interrupted'), [subagents])
  const withChanges = useMemo(() => subagents.filter(agent => agent.fileChanges?.length), [subagents])
  const { turns, messages } = useSessionChanges(sessionId)
  const savedPlan = useMemo(() => findStatusPlan(messages, sessionId), [messages, sessionId])
  const backgroundRows = useBackgroundTaskStore(state => state.bySession[sessionId])

  const [plan, setPlan] = useState<ActivePlanDocument | null>(null)
  const [planError, setPlanError] = useState<string | null>(null)
  const [planRetry, setPlanRetry] = useState(0)
  const [manuallyCollapsedBySession, setManuallyCollapsedBySession] = useState<Record<string, boolean>>({})
  const [unseenUpdateBySession, setUnseenUpdateBySession] = useState<Record<string, boolean>>({})
  const [wantsExpanded, setWantsExpanded] = useState(true)
  const [manualEmptyOpen, setManualEmptyOpen] = useState(false)
  const [wide, setWide] = useState(true)
  const [fallbackSlot, setFallbackSlot] = useState<HTMLElement | null>(null)

  const manuallyCollapsed = Boolean(manuallyCollapsedBySession[sessionId])
  const hasUnseenUpdate = Boolean(unseenUpdateBySession[sessionId]) && !wantsExpanded

  const total = todoState?.total ?? 0
  const complete = total > 0 && todoState!.todos.every(todo => todo.status === 'completed')
  const hasContent = total > 0 || !!plan || turns.length > 0 || (visibleSubagents.length > 0 || withChanges.length > 0) || !!planError
    || (backgroundRows?.some(row => row.state === 'running') ?? false)
  const expanded = surface === 'inspector' || (wantsExpanded && wide && !inspectorOpen && (hasContent || manualEmptyOpen))
  const tiny = surface !== 'inspector' && (!wide || inspectorOpen)
  const visible = surface === 'inspector' || hasContent || manualEmptyOpen
  // 空会话手动收起期间保持 DOM 挂载直至动画播完，动画结束后彻底卸载。
  const renderCard = visible || (surface === 'rail' && statusMotion)
  const net = useSessionNetChanges(sessionId, surface === 'inspector' || expanded, turns)

  useEffect(() => {
    void useBackgroundTaskStore.getState().refresh(sessionId)
  }, [sessionId])

  useEffect(() => {
    let active = true
    setPlanError(null)
    void window.api.invoke('workspace:read-active-plan', { sessionId }).then(document => {
      if (active) setPlan(document)
    }).catch(reason => {
      if (active) setPlanError(reason instanceof Error ? reason.message : String(reason))
    })
    return () => { active = false }
  }, [sessionId, savedPlan?.toolCallId, planRetry])

  // 优先复用父级显式传入的顶栏挂载点；未传入时回退查找槽位（兼容孤立单测）。
  useLayoutEffect(() => {
    if (surface !== 'rail' || headerSlot !== undefined) {
      setFallbackSlot(null)
      return
    }
    const target = document.querySelector<HTMLElement>('.glass-header__status-slot')
    setFallbackSlot(target)
  }, [surface, headerSlot])

  const resolvedSlot = surface === 'rail' ? (headerSlot ?? fallbackSlot) : null

  // 仅监听容器宽跨越浮层断点，拖拽窗口期间不触发逐像素 React 重渲染。
  useLayoutEffect(() => {
    if (surface !== 'rail') return
    const rail = railRef.current
    const host = rail?.parentElement
    if (!rail || !host) return

    const syncFromWidth = (width: number) => {
      if (width > 0) {
        workspaceWidthRef.current = width
        setWide(width >= STATUS_WIDE_MIN_WIDTH)
        return
      }
      // 无真实布局引擎的环境（如 jsdom）回退读取容器断点标记。
      const token = getComputedStyle(rail).getPropertyValue('--status-wide').trim()
      if (token === '0' || token === '1') {
        setWide(token === '1')
      }
    }

    syncFromWidth(host.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      syncFromWidth(entry.contentRect.width)
    })
    observer.observe(host)
    return () => observer.disconnect()
  }, [surface])

  useLayoutEffect(() => {
    if (surface === 'rail') {
      onExpandedChange?.(sessionId, expanded)
    }
  }, [surface, sessionId, expanded, onExpandedChange])

  // 只有领域内容变化才触发通知；用户主动收起后不再强行弹开，仅在顶栏入口给提示点。
  const updateKey = useMemo(() => JSON.stringify([
    todoState?.todos.map(todo => [todo.content, todo.status]),
    todoState?.archivedReason ?? null,
    plan?.updatedAt,
    turns[0]?.messageId,
    turns[0]?.cache ? [turns[0].added, turns[0].removed] : null,
    [...new Set(subagents.map(agent => agent.childRunId))].sort(),
    [...new Set((backgroundRows ?? []).map(row => row.ref))].sort()
  ]), [todoState, plan?.updatedAt, turns, subagents, backgroundRows])

  const previousSessionRef = useRef(sessionId)
  const previousUpdate = useRef(updateKey)
  useEffect(() => {
    if (previousSessionRef.current !== sessionId) {
      previousSessionRef.current = sessionId
      previousUpdate.current = updateKey
      setWantsExpanded(!manuallyCollapsedBySession[sessionId])
      return
    }
    if (previousUpdate.current !== updateKey) {
      previousUpdate.current = updateKey
      if (manuallyCollapsedBySession[sessionId]) {
        setUnseenUpdateBySession(prev => (prev[sessionId] ? prev : { ...prev, [sessionId]: true }))
      } else {
        setWantsExpanded(true)
      }
    }
  }, [sessionId, updateKey, manuallyCollapsedBySession])

  // 仅当出现需要用户处理的事件（待审批 / 待提问 / 终态失败）时，突破手动收起主动展开；切会话不误触发。
  const prevPendingActionRef = useRef(hasPendingUserAction)
  const prevPendingSessionRef = useRef(sessionId)
  useEffect(() => {
    if (prevPendingSessionRef.current !== sessionId) {
      prevPendingSessionRef.current = sessionId
      prevPendingActionRef.current = hasPendingUserAction
      return
    }
    const becameUrgent = !prevPendingActionRef.current && hasPendingUserAction
    prevPendingActionRef.current = hasPendingUserAction
    if (becameUrgent) {
      setManuallyCollapsedBySession(prev => (prev[sessionId] ? { ...prev, [sessionId]: false } : prev))
      setUnseenUpdateBySession(prev => (prev[sessionId] ? { ...prev, [sessionId]: false } : prev))
      setWantsExpanded(true)
    }
  }, [hasPendingUserAction, sessionId])

  useEffect(() => {
    if (!expanded || surface === 'inspector') return
    return registerChatEscape('status', () => {
      if (hasContent) {
        setManuallyCollapsedBySession(prev => ({ ...prev, [sessionId]: true }))
      }
      setWantsExpanded(false)
      setManualEmptyOpen(false)
      triggerRef.current?.focus()
      return true
    })
  }, [expanded, surface, sessionId, hasContent])

  const collapseFloating = () => {
    if (surface === 'inspector') {
      closeInspector()
    } else {
      if (hasContent) {
        setManuallyCollapsedBySession(prev => ({ ...prev, [sessionId]: true }))
      }
      setWantsExpanded(false)
      setManualEmptyOpen(false)
      triggerRef.current?.focus()
    }
  }

  const closeInspectorCompletely = () => {
    closeInspector()
    if (useLayoutStore.getState().inspectorOpen) {
      closeInspector()
    }
  }

  const canFloatIfInspectorClosed = (): boolean => {
    const width = workspaceWidthRef.current
    if (width !== null && width > 0) {
      const projected = inspectorOpen ? width + useLayoutStore.getState().inspectorWidth : width
      return projected >= STATUS_WIDE_MIN_WIDTH
    }
    return wide
  }

  const toggle = () => {
    const floatable = canFloatIfInspectorClosed()

    // 窄屏（关闭右栏后仍放不下浮层）：统一在右侧检查器 status 表面开合。
    if (!floatable) {
      if (inspectorOpen && inspectorSurface === 'status') {
        closeInspectorCompletely()
      } else {
        openStatus(sessionId)
      }
      return
    }

    // 宽屏且右侧检查器已打开：收起右栏并立刻展开右上角浮层，避免被困在侧边栏。
    if (inspectorOpen) {
      closeInspectorCompletely()
      if (!hasContent) setManualEmptyOpen(true)
      setManuallyCollapsedBySession(prev => ({ ...prev, [sessionId]: false }))
      setUnseenUpdateBySession(prev => ({ ...prev, [sessionId]: false }))
      setWantsExpanded(true)
      return
    }

    // 宽屏且右侧检查器关闭：直接开合右上角悬浮玻璃卡片。
    if (!hasContent) {
      setManualEmptyOpen(value => {
        const next = !value
        if (next) {
          setUnseenUpdateBySession(prev => ({ ...prev, [sessionId]: false }))
          setWantsExpanded(true)
        }
        return next
      })
      return
    }
    setWantsExpanded(value => {
      const next = !value
      setManuallyCollapsedBySession(prev => ({ ...prev, [sessionId]: !next }))
      if (next) {
        setUnseenUpdateBySession(prev => ({ ...prev, [sessionId]: false }))
      }
      return next
    })
  }

  const topbarActive = expanded || (inspectorOpen && inspectorSurface === 'status')
  const toggleLabel = topbarActive ? '收起会话总览' : '查看会话总览'

  const cardBody = (
    <div className="session-status__body">
      <OverviewEntries net={net} />
      {todoState && total > 0 && <ProgressSection todoState={todoState} live={todoLive} />}
      <SubagentSection sessionId={sessionId} subagents={subagents} />
      <ProcessSection sessionId={sessionId} />
      <PlanSection
        plan={plan}
        planError={planError}
        savedPlan={savedPlan}
        sessionId={sessionId}
        onRetry={() => setPlanRetry(value => value + 1)}
      />
    </div>
  )

  if (surface === 'inspector') {
    return (
      <div className="session-status-rail session-status-rail--inspector">
        <section className="session-status" data-expanded="true" aria-label="会话总览">
          <div className="session-status__header">
            <StatusSprite complete={complete} />
            <span className="session-status__headline">会话总览</span>
          </div>
          <div className="session-status__viewport">
            {cardBody}
          </div>
        </section>
      </div>
    )
  }

  return (
    <>
      {resolvedSlot && createPortal(
        <button
          ref={triggerRef}
          type="button"
          className="session-status__topbar-capsule"
          data-active={topbarActive}
          data-has-update={hasUnseenUpdate && !topbarActive ? 'true' : undefined}
          aria-label={toggleLabel}
          aria-expanded={topbarActive}
          onClick={toggle}
          title={hasUnseenUpdate && !topbarActive ? `${toggleLabel}（有新动态）` : toggleLabel}
        >
          <StatusSprite complete={false} />
          {hasUnseenUpdate && !topbarActive && (
            <span className="session-status__topbar-dot" aria-hidden="true" />
          )}
        </button>,
        resolvedSlot
      )}
      <aside
        ref={railRef}
        className="session-status-rail"
        data-inspector={inspectorOpen}
        data-empty={!hasContent}
        data-expanded={expanded}
        data-topbar-hosted={Boolean(resolvedSlot)}
        aria-label="对话右侧状态区"
      >
        {renderCard && (
          <section
            className="session-status"
            data-expanded={expanded}
            data-tiny={tiny}
            aria-label="会话总览"
            aria-hidden={!expanded}
            inert={!expanded}
          >
            <div className="session-status__header">
              {resolvedSlot ? (
                <div className="session-status__title">
                  <StatusSprite complete={complete} />
                  <span className="session-status__headline">会话总览</span>
                </div>
              ) : (
                <button
                  ref={triggerRef}
                  type="button"
                  className="session-status__trigger"
                  aria-label={toggleLabel}
                  aria-expanded={expanded}
                  onClick={toggle}
                  title={toggleLabel}
                >
                  <StatusSprite complete={complete} />
                  <span className="session-status__headline">会话总览</span>
                </button>
              )}
              <button
                type="button"
                className="session-status__collapse"
                aria-label="收起浮窗"
                title="收起浮窗"
                onClick={collapseFloating}
              >
                <CollapseCardIcon />
              </button>
            </div>
            <div className="session-status__viewport">
              {cardBody}
            </div>
          </section>
        )}
      </aside>
    </>
  )
}
