import React, { useEffect, useMemo, useState } from 'react'
import { shallow } from 'zustand/shallow'
import type { ActivePlanDocument } from '../../../shared/workspace/types'
import { CheckIcon, ChevronIcon, FileIcon, PlanIcon } from '../../components/Icons'
import { presentSubagentStatus, summarizeActiveSubagents } from '../subagents/statusPresentation'
import { useChatStore } from '../../stores/useChatStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { selectSessionTodoState, useTodoStore } from '../todo/useTodoStore'
import { useSubagentProjectionStore, selectActiveBackgroundSubagentsByParentSessionId } from '../subagents/projection'
import { StatusSprite } from './StatusSprite'
import { findStatusPlan } from './statusModel'
import { useSessionChanges } from './useSessionChanges'
import './SessionStatusPanel.css'

export function SessionStatusPanel({ sessionId }: { sessionId: string }) {
  const openReview = useLayoutStore(state => state.openReview)
  const openPlan = useLayoutStore(state => state.openPlan)
  const openSubagent = useLayoutStore(state => state.openSubagent)
  const todoState = useTodoStore(state => selectSessionTodoState(state, sessionId))
  const background = useSubagentProjectionStore(state => selectActiveBackgroundSubagentsByParentSessionId(state, sessionId), shallow)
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
  const total = todoState?.total ?? 0
  const completed = todoState?.completed ?? 0
  const complete = total > 0 && todoState!.todos.every(todo => todo.status === 'completed')
  const selectedTurn = turns[0]
  const hasContent = total > 0 || !!plan || turns.length > 0 || background.length > 0 || failedIds.length > 0 || !!planError
  const hasOtherSections = !!plan || !!planError || !!selectedTurn || failedIds.length > 0 || background.length > 0
  const backgroundSummary = summarizeActiveSubagents(background.map(agent => agent.status))
  const headline = total > 0
    ? '任务进度'
    : background.length > 0
      ? '后台任务'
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

  // 前置已完成项超长时自动折叠为「已完成 N 项」，仅露出末尾最近/进行中项（对标 ZCode 15/15 折叠体验）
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
  return (
    <section className="session-status" aria-label="会话状态详情">
      <div className="session-status__header">
        <StatusSprite complete={complete} />
        <span className="session-status__headline">{headline}</span>
        {total > 0 && (
          <span className="session-status__count" data-complete={complete}>{completed}/{total}</span>
        )}
      </div>
      <div className="session-status__viewport">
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
          {background.length > 0 && (
            <section className="session-status__section" aria-label="后台任务">
              <div className="session-status__section-title">
                <span>后台</span>
                <span>{backgroundSummary.text}</span>
              </div>
              {background.map(agent => (
                <button
                  key={agent.childRunId}
                  type="button"
                  className="session-status__link session-status__agent"
                  onClick={() => openSubagent({ parentSessionId: sessionId, childSessionId: agent.childSessionId })}
                  aria-label={`查看${agent.profile.name}子会话，${presentSubagentStatus(agent.status).label}`}
                >
                  <span
                    className={`session-status__agent-dot session-status__agent-dot--${presentSubagentStatus(agent.status).tone}`}
                  />
                  <span>
                    {agent.profile.name}
                    <small>{agent.taskLabel}</small>
                  </span>
                  <ChevronIcon size={13} direction="right" />
                </button>
              ))}
            </section>
          )}
          {!hasContent && (
            <p className="session-status__hint">{planLoading ? '正在读取会话状态…' : '暂无任务或改动'}</p>
          )}
        </div>
      </div>
    </section>
  )
}
