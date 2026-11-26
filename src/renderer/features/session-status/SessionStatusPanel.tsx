import { registerChatEscape } from '../../lib/chatEscape'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { shallow } from 'zustand/shallow'
import type { ActivePlanDocument } from '../../../shared/workspace/types'
import { ChevronIcon } from '../../components/Icons'
import { useSettingsStore } from '../../stores/useSettingsStore'
import { SubagentDiffCard } from '../subagents/SubagentDiffCard'
import { presentSubagentStatus, summarizeActiveSubagents } from '../subagents/statusPresentation'
import { useChatStore } from '../../stores/useChatStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { selectSessionTodoState, useTodoStore } from '../todo/useTodoStore'
import { useSubagentProjectionStore, isSubagentActive, selectLatestSubagentsForParent } from '../subagents/projection'
import { StatusSprite } from './StatusSprite'
import { findStatusPlan, STATUS_WIDE_MIN_WIDTH } from './statusModel'
import { useSessionChanges } from './useSessionChanges'
import { useSessionNetChanges } from './useSessionNetChanges'
import { OverviewEntries } from './OverviewEntries'
import { ProgressSection } from './ProgressSection'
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
  const openSubagent = useLayoutStore(state => state.openSubagent)
  const openStatus = useLayoutStore(state => state.openStatus)
  const closeInspector = useLayoutStore(state => state.closeInspector)

  const todoState = useTodoStore(state => selectSessionTodoState(state, sessionId))
  const subagents = useSubagentProjectionStore(state => selectLatestSubagentsForParent(state, sessionId), shallow)
  const visibleSubagents = useMemo(() => subagents.filter(agent => isSubagentActive(agent.status) || agent.canResume || agent.status === 'interrupted'), [subagents])
  const withChanges = useMemo(() => subagents.filter(agent => agent.fileChanges?.length), [subagents])
  const activeSubagents = visibleSubagents.filter(agent => isSubagentActive(agent.status) && agent.status !== 'cancelling')
  const [showSubagentDiff, setShowSubagentDiff] = useState(false)
  const [confirmStop, setConfirmStop] = useState(false)
  const [stoppingSubagents, setStoppingSubagents] = useState(false)
  const [stopError, setStopError] = useState<string>()
  useEffect(() => {
    setConfirmStop(false)
    setShowSubagentDiff(false)
    setStopError(undefined)
  }, [sessionId])
  useEffect(() => {
    if (!confirmStop) return
    const timer = window.setTimeout(() => setConfirmStop(false), 2000)
    return () => window.clearTimeout(timer)
  }, [confirmStop])
  const stopSubagents = async () => {
    setStopError(undefined)
    setStoppingSubagents(true)
    try {
      const result = await window.api.invoke('subagent:stop-all', { parentSessionId: sessionId, confirmedWrites: confirmStop })
      setConfirmStop(result.requiresConfirmation)
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error))
    } finally {
      setStoppingSubagents(false)
    }
  }
  const savedPlan = useChatStore(state => findStatusPlan(state.messages, sessionId), shallow)
  const { turns } = useSessionChanges(sessionId)
  const backgroundRows = useBackgroundTaskStore(state => state.bySession[sessionId])

  const [plan, setPlan] = useState<ActivePlanDocument | null>(null)
  const [planError, setPlanError] = useState<string | null>(null)
  const [planRetry, setPlanRetry] = useState(0)
  const [wantsExpanded, setWantsExpanded] = useState(true)
  const [manualEmptyOpen, setManualEmptyOpen] = useState(false)
  const [wide, setWide] = useState(true)
  const [fallbackSlot, setFallbackSlot] = useState<HTMLElement | null>(null)

  const total = todoState?.total ?? 0
  const complete = total > 0 && todoState!.todos.every(todo => todo.status === 'completed')
  const hasContent = total > 0 || !!plan || turns.length > 0 || (visibleSubagents.length > 0 || withChanges.length > 0) || !!planError
    || (backgroundRows?.some(row => row.state === 'running') ?? false)
  const expanded = surface === 'inspector' || (wantsExpanded && wide && !inspectorOpen && (hasContent || manualEmptyOpen))
  const tiny = surface !== 'inspector' && (!wide || inspectorOpen)
  const visible = surface === 'inspector' || hasContent || manualEmptyOpen
  // 空会话手动收起期间保持 DOM 挂载直至动画播完，动画结束后彻底卸载。
  const renderCard = visible || (surface === 'rail' && statusMotion)
  const net = useSessionNetChanges(sessionId, surface === 'inspector' || expanded)
  const backgroundSummary = summarizeActiveSubagents(visibleSubagents.map(agent => agent.status))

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

  // 只有领域内容变化才自动唤醒浮层；流式正文、窗口缩放和审阅标记变化不重新弹开。
  // 子代理与后台任务只记「出现过哪些」的集合，状态变化不重新弹开。
  const updateKey = useMemo(() => JSON.stringify([
    todoState?.todos.map(todo => [todo.content, todo.status]),
    plan?.updatedAt,
    turns[0]?.messageId,
    turns[0]?.cache ? [turns[0].added, turns[0].removed] : null,
    [...new Set(subagents.map(agent => agent.childRunId))].sort(),
    [...new Set((backgroundRows ?? []).map(row => row.ref))].sort()
  ]), [todoState, plan?.updatedAt, turns, subagents, backgroundRows])

  const previousUpdate = useRef(updateKey)
  useEffect(() => {
    if (previousUpdate.current !== updateKey) {
      previousUpdate.current = updateKey
      setWantsExpanded(true)
    }
  }, [updateKey])

  useEffect(() => {
    if (!expanded || surface === 'inspector') return
    return registerChatEscape('status', () => {
      setWantsExpanded(false)
      setManualEmptyOpen(false)
      triggerRef.current?.focus()
      return true
    })
  }, [expanded, surface])

  const collapseFloating = () => {
    if (surface === 'inspector') {
      closeInspector()
    } else {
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
      setWantsExpanded(true)
      return
    }

    // 宽屏且右侧检查器关闭：直接开合右上角悬浮玻璃卡片。
    if (!hasContent) {
      setManualEmptyOpen(value => {
        const next = !value
        if (next) setWantsExpanded(true)
        return next
      })
      return
    }
    setWantsExpanded(value => !value)
  }

  const topbarActive = expanded || (inspectorOpen && inspectorSurface === 'status')
  const toggleLabel = topbarActive ? '收起会话总览' : '查看会话总览'

  const cardBody = (
    <div className="session-status__body">
      <OverviewEntries net={net} />
      {todoState && total > 0 && <ProgressSection todoState={todoState} />}
      {(visibleSubagents.length > 0 || withChanges.length > 0) && (
        <section className="session-status__section" aria-label="子代理">
          <div className="session-status__section-title">
            <span>子代理</span>
            <span>{backgroundSummary.text}</span>
            {withChanges.length > 0 && <button type="button" className="session-status__subagent-action"
              aria-expanded={showSubagentDiff} onClick={() => setShowSubagentDiff(!showSubagentDiff)}>汇总 Diff</button>}
            {activeSubagents.length > 0 && <button type="button" className="session-status__subagent-action" disabled={stoppingSubagents}
              onClick={() => void stopSubagents()}>{confirmStop ? '确认全部停止' : '全部停止'}</button>}
          </div>
          {stopError && <p className="session-status__error" role="alert">{stopError}</p>}
          {visibleSubagents.map(agent => (
            <div key={agent.childRunId} className="session-status__subagent-row">
              <button type="button" className="session-status__link session-status__agent"
                onClick={() => openSubagent({ parentSessionId: sessionId, childSessionId: agent.childSessionId })}
                aria-label={`查看${agent.profile.name}子会话，${presentSubagentStatus(agent.status).label}`}>
                <span className={`session-status__agent-dot session-status__agent-dot--${presentSubagentStatus(agent.status).tone}`} />
                <span>{agent.profile.name}<small>{agent.taskLabel}</small></span>
                <ChevronIcon size={13} direction="right" />
              </button>
              <button className="session-status__subagent-action" type="button" aria-label={`提及 ${agent.profile.name}`}
                onClick={() => useSettingsStore.getState().requestComposerPrefill(`@${agent.profile.name} `)}>@提及</button>
            </div>
          ))}
          {showSubagentDiff && withChanges.map(agent => (
            <div key={agent.childSessionId}>
              <span>{agent.profile.name}</span>
              <SubagentDiffCard projection={agent} />
            </div>
          ))}
        </section>
      )}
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
          aria-label={toggleLabel}
          aria-expanded={topbarActive}
          onClick={toggle}
          title={toggleLabel}
        >
          <StatusSprite complete={false} />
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
