import { registerChatEscape } from '../../lib/chatEscape'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { shallow } from 'zustand/shallow'
import type { ActivePlanDocument } from '../../../shared/workspace/types'
import { CheckIcon, ChevronIcon, FileIcon, PlanIcon } from '../../components/Icons'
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
  const openReview = useLayoutStore(state => state.openReview)
  const openPlan = useLayoutStore(state => state.openPlan)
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
  const { turns, failedIds, retryLoad } = useSessionChanges(sessionId)
  const hasMore = useChatStore(state => state.hasMoreMessagesAbove)
  const loadingOlder = useChatStore(state => state.isLoadingOlderMessages)
  const loadOlder = useChatStore(state => state.loadOlderMessages)

  const [plan, setPlan] = useState<ActivePlanDocument | null>(null)
  const [planLoading, setPlanLoading] = useState(true)
  const [planError, setPlanError] = useState<string | null>(null)
  const [planRetry, setPlanRetry] = useState(0)
  const [allTasks, setAllTasks] = useState(false)
  const [wantsExpanded, setWantsExpanded] = useState(true)
  const [manualEmptyOpen, setManualEmptyOpen] = useState(false)
  const [wide, setWide] = useState(true)
  const [fallbackSlot, setFallbackSlot] = useState<HTMLElement | null>(null)

  const total = todoState?.total ?? 0
  const completed = todoState?.completed ?? 0
  const complete = total > 0 && todoState!.todos.every(todo => todo.status === 'completed')
  const selectedTurn = turns[0]
  const hasContent = total > 0 || !!plan || turns.length > 0 || (visibleSubagents.length > 0 || withChanges.length > 0) || failedIds.length > 0 || !!planError
  const expanded = surface === 'inspector' || (wantsExpanded && wide && !inspectorOpen && (hasContent || manualEmptyOpen))
  const tiny = surface !== 'inspector' && (!wide || inspectorOpen)
  const visible = surface === 'inspector' || hasContent || manualEmptyOpen
  // 空会话手动收起期间保持 DOM 挂载直至动画播完，动画结束后彻底卸载。
  const renderCard = visible || (surface === 'rail' && statusMotion)
  const hasOtherSections = !!plan || !!planError || !!selectedTurn || failedIds.length > 0 || (visibleSubagents.length > 0 || withChanges.length > 0)
  const backgroundSummary = summarizeActiveSubagents(visibleSubagents.map(agent => agent.status))
  const headline = total > 0
    ? '任务进度'
    : visibleSubagents.length > 0
      ? '子代理'
      : selectedTurn
        ? '本轮改动'
        : plan
          ? '执行计划'
          : '会话状态'

  useEffect(() => {
    let active = true
    setPlanLoading(true)
    setPlanError(null)
    void window.api.invoke('workspace:read-active-plan', { sessionId }).then(document => {
      if (active) setPlan(document)
    }).catch(reason => {
      if (active) setPlanError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => { if (active) setPlanLoading(false) })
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
  const updateKey = useMemo(() => JSON.stringify([
    todoState?.todos.map(todo => [todo.content, todo.status]),
    plan?.updatedAt,
    turns[0]?.messageId,
    turns[0]?.cache ? [turns[0].added, turns[0].removed] : null,
    subagents.map(agent => [agent.childRunId, agent.status])
  ]), [todoState, plan?.updatedAt, turns, subagents])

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

  // 前置已完成项超长时自动折叠为「已完成 N 项」，仅露出末尾最近/进行中项。
  const { foldedDoneCount, visibleTasks, indexOffset } = useMemo(() => {
    const list = todoState?.todos ?? []
    if (list.length <= 4) {
      return { foldedDoneCount: 0, visibleTasks: list, indexOffset: 0 }
    }
    let leadingDone = 0
    while (
      leadingDone < list.length - 3 &&
      (list[leadingDone]?.status === 'completed' || list[leadingDone]?.status === 'cancelled')
    ) {
      leadingDone++
    }
    if (leadingDone >= 2) {
      if (allTasks) {
        return { foldedDoneCount: leadingDone, visibleTasks: list, indexOffset: 0 }
      }
      return {
        foldedDoneCount: leadingDone,
        visibleTasks: list.slice(leadingDone),
        indexOffset: leadingDone
      }
    }
    if (allTasks || list.length <= 6) {
      return { foldedDoneCount: 0, visibleTasks: list, indexOffset: 0 }
    }
    return {
      foldedDoneCount: 0,
      visibleTasks: todoState?.view.todos ?? list.slice(0, 6),
      indexOffset: todoState?.view.hiddenBefore ?? 0
    }
  }, [todoState, allTasks])

  const openChanges = (filePath?: string) => {
    if (selectedTurn) openReview({ messageId: selectedTurn.messageId, ...(filePath ? { filePath } : {}) })
  }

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
  const toggleLabel = topbarActive ? '收起会话状态' : '查看会话状态'

  const cardBody = (
    <div className="session-status__body">
      {plan && (
        <section className="session-status__section" aria-label="计划文档">
          <div className="session-status__section-title">计划</div>
          <button type="button" className="session-status__link" onClick={() => openPlan(savedPlan ?? { sessionId })}>
            <PlanIcon size={15} />
            <span>{plan.title}</span>
            <ChevronIcon size={13} direction="right" />
          </button>
        </section>
      )}
      {planError && (
        <div className="session-status__error" role="alert">
          计划读取失败
          <button type="button" onClick={() => setPlanRetry(value => value + 1)}>重试</button>
        </div>
      )}
      {total > 0 && (
        <section className="session-status__section" aria-label="任务清单">
          {hasOtherSections ? (
            <div className="session-status__section-title">
              <span>进度</span>
              <span className="session-status__count" data-complete={complete}>{completed}/{total}</span>
            </div>
          ) : (
            <span className="session-status__sr-only">{completed}/{total}</span>
          )}
          {foldedDoneCount > 0 && (
            <button
              type="button"
              className="session-status__fold-toggle"
              aria-expanded={allTasks}
              onClick={() => setAllTasks(value => !value)}
            >
              <ChevronIcon size={12} direction={allTasks ? 'down' : 'right'} />
              <span>已完成 {foldedDoneCount} 项</span>
            </button>
          )}
          <ul className="session-status__tasks">
            {visibleTasks.map((todo, index) => (
              <li key={indexOffset + index} data-status={todo.status}>
                <span
                  className="session-status__task-mark"
                  aria-label={
                    todo.status === 'completed'
                      ? '已完成'
                      : todo.status === 'cancelled'
                        ? '已取消'
                        : todo.status === 'in_progress'
                          ? '进行中'
                          : '待处理'
                  }
                >
                  {todo.status === 'completed' ? <CheckIcon size={11} /> : todo.status === 'cancelled' ? '−' : null}
                </span>
                <span className="session-status__task-text">{todo.content}</span>
              </li>
            ))}
          </ul>
          {foldedDoneCount === 0 && total > 6 && (
            <button type="button" className="session-status__more" onClick={() => setAllTasks(value => !value)}>
              {allTasks ? '只看当前任务' : `查看全部 ${total} 项任务`}
            </button>
          )}
        </section>
      )}
      {selectedTurn && (
        <section className="session-status__section" aria-label="文件改动">
          <div className="session-status__section-title">
            <span>文件改动 <span>{selectedTurn.files.length}</span></span>
            {selectedTurn.cache && (
              <span className="session-status__stats">
                <span>+{selectedTurn.added}</span>
                <span>−{selectedTurn.removed}</span>
              </span>
            )}
          </div>
          {selectedTurn.files.slice(0, 3).map(file => (
            <button
              type="button"
              key={file.filePath}
              className="session-status__link"
              title={file.filePath}
              onClick={() => openChanges(file.filePath)}
            >
              <FileIcon size={14} />
              <span>{file.filePath.split(/[\\/]/).at(-1)}</span>
              <span className="session-status__file-status">
                {file.status === 'added' ? 'A' : file.status === 'deleted' ? 'D' : 'M'}
              </span>
            </button>
          ))}
          {selectedTurn.files.length > 3 && (
            <span className="session-status__hint">另有 {selectedTurn.files.length - 3} 个文件</span>
          )}
          {!!selectedTurn.cache?.skippedFiles?.length && (
            <p className="session-status__hint">{selectedTurn.cache.skippedFiles.length} 个文件未生成快照，无法回退</p>
          )}
          <button type="button" className="session-status__link session-status__review-entry" onClick={() => openChanges()}>
            <span>审阅这轮改动</span>
            <ChevronIcon size={13} direction="right" />
          </button>
        </section>
      )}
      {failedIds.length > 0 && (
        <p className="session-status__error" role="alert">
          部分轮次差异未能读取
          <button type="button" onClick={retryLoad}>重试</button>
        </p>
      )}
      {hasMore && (
        <button type="button" className="session-status__more" disabled={loadingOlder} onClick={() => void loadOlder()}>
          {loadingOlder ? '读取更早记录…' : '查看更早改动'}
        </button>
      )}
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
      {!hasContent && (
        <p className="session-status__hint">{planLoading ? '正在读取会话状态…' : '暂无任务或改动'}</p>
      )}
    </div>
  )

  if (surface === 'inspector') {
    return (
      <div className="session-status-rail session-status-rail--inspector">
        <section className="session-status" data-expanded="true" data-complete={complete} aria-label="会话状态详情">
          <div className="session-status__header">
            <StatusSprite complete={complete} />
            <span className="session-status__headline">{headline}</span>
            {total > 0 && (
              <span className="session-status__count" data-complete={complete}>{completed}/{total}</span>
            )}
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
          data-has-content={hasContent}
          data-complete={complete}
          aria-label={toggleLabel}
          aria-expanded={topbarActive}
          onClick={toggle}
          title={toggleLabel}
        >
          <StatusSprite complete={complete} />
          {hasContent && <span className="session-status__topbar-text">状态追踪</span>}
          {visibleSubagents.length > 0 && <span className="session-status__count">{visibleSubagents.length} 子代理</span>}
          {total > 0 && (
            <span className="session-status__count" data-complete={complete}>
              {completed}/{total}
            </span>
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
            data-complete={complete}
            aria-label="会话状态详情"
            aria-hidden={!expanded}
            inert={!expanded}
          >
            <div className="session-status__header">
              {resolvedSlot ? (
                <div className="session-status__title">
                  <StatusSprite complete={complete} />
                  <span className="session-status__headline">{headline}</span>
                  {total > 0 && (
                    <span className="session-status__count" data-complete={complete}>
                      {completed}/{total}
                    </span>
                  )}
                </div>
              ) : (
                <button
                  ref={triggerRef}
                  type="button"
                  className="session-status__trigger"
                  aria-label={toggleLabel}
                  aria-expanded={expanded}
                  onClick={toggle}
                  title={headline}
                >
                  <StatusSprite complete={complete} />
                  <span className="session-status__headline">{headline}</span>
                  {total > 0 && (
                    <span className="session-status__count" data-complete={complete}>
                      {completed}/{total}
                    </span>
                  )}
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
