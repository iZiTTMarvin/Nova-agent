import React, { useMemo, useState } from 'react'
import { CheckIcon, ChevronIcon } from '../../components/Icons'
import type { TodoSessionState } from '../todo/useTodoStore'
import { OverviewSection } from './OverviewSection'

/** 进度分区：任务清单渲染（前置完成项折叠、查看全部）整体沿用原行为，标题始终带 x/y。 */
export function ProgressSection({ todoState }: { todoState: TodoSessionState }) {
  const [allTasks, setAllTasks] = useState(false)
  const { total, completed } = todoState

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
    <OverviewSection title="进度" count={`${completed}/${total}`} ariaLabel="任务清单">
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
    </OverviewSection>
  )
}