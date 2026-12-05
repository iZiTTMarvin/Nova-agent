import React, { useMemo, useState } from 'react'
import { CheckIcon, ChevronIcon } from '../../components/Icons'
import type { TodoArchiveReason } from '../../../shared/todo/types'
import type { TodoSessionState } from '../todo/useTodoStore'
import { OverviewSection } from './OverviewSection'

const ARCHIVE_REASON_LABELS: Record<TodoArchiveReason, string> = {
  interrupted: '上一轮未完成（已中断）',
  cancelled: '上一轮未完成（已取消）',
  failed: '上一轮未完成（已停止）'
}

/**
 * 任务清单分区：展示主代理自己用 todo_write 维护的待办（与子代理、后台任务无关），标题带已完成/总数。
 * live=false 表示本会话已没有归属此清单的活跃回合，此时「进行中」条目不再转圈，避免跨轮误示进行中。
 */
export function ProgressSection({ todoState, live }: { todoState: TodoSessionState; live: boolean }) {
  const [allTasks, setAllTasks] = useState(false)
  const { total, completed, archivedReason } = todoState
  const hasOpenTasks = todoState.todos.some(item => item.status === 'in_progress' || item.status === 'pending')
  const archivedLabel = !live && archivedReason && hasOpenTasks ? ARCHIVE_REASON_LABELS[archivedReason] : null

  const { foldedDoneCount, visibleTasks, indexOffset } = useMemo(() => {
    const list = todoState.todos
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
      visibleTasks: todoState.view.todos ?? list.slice(0, 6),
      indexOffset: todoState.view.hiddenBefore ?? 0
    }
  }, [todoState, allTasks])

  return (
    <OverviewSection title="任务清单" count={`${completed}/${total}`} ariaLabel="任务清单">
      {archivedLabel && (
        <div className="session-status__archived-note" data-testid="todo-archived-note">
          {archivedLabel}
        </div>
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
      <ul className="session-status__tasks" data-live={live}>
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
                      ? (live ? '进行中' : '未完成')
                      : '待处理'
              }
            >
              {todo.status === 'completed' ? <CheckIcon size={11} /> : todo.status === 'cancelled' ? '−' : null}
            </span>
            <span className="session-status__task-text" title={todo.content}>{todo.content}</span>
          </li>
        ))}
      </ul>
      {foldedDoneCount === 0 && total > 6 && (
        <button type="button" className="session-status__more" onClick={() => setAllTasks(value => !value)}>
          {allTasks ? '只看当前任务' : `查看全部 ${total} 项任务`}
        </button>
      )}
    </OverviewSection>
  )
}
