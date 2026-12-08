// 待办投影按会话隔离；持久化为事实源，紧凑窗口随后端事件下发。
import { create } from 'zustand'
import type { TodoArchiveReason, TodoItem, TodoListMeta, TodoViewInfo, TodoViewItem } from '../../../shared/todo/types'

export interface TodoUpdate {
  sessionId: string
  todos: TodoItem[]
  view: TodoViewInfo
  meta?: TodoListMeta
}

interface TodoStoreState {
  /**
   * 按 sessionId 缓存的最新 todo 状态。
   * 包含：完整 todos、当前 view、进度（已完成 / 总数）、最近一次更新时间。
   */
  bySession: Record<string, TodoSessionState>
  /** 当前 store 已通过 applyUpdate 收到过的会话 ID 集合，便于上层做"是否有数据"判断 */
  seen: Record<string, true>
}

export interface TodoSessionState {
  todos: TodoItem[]
  view: TodoViewInfo
  completed: number
  total: number
  /** 最近一次更新时的 epoch ms（用于"刚刚更新"动画/排序） */
  updatedAt: number
  /** 该任务清单归属的 runId；用于判断当前轮次是否真正拥有此清单 */
  runId?: string | null
  /** 上一轮非正常终态封存标记；存在时禁止在新轮次把旧条目重新标为进行中 */
  archivedReason?: TodoArchiveReason
}

interface TodoStoreActions {
  /** 处理来自 main 进程的 todos_updated 事件 */
  applyUpdate: (update: TodoUpdate) => void
  /** 切换会话：清空当前展示的指针（不主动清缓存，缓存按 sessionId 隔离保留） */
  reset: () => void
  /** 主动设置某会话的 todo 状态（用于 selectSession 时从持久化恢复） */
  setSessionTodos: (sessionId: string, todos: TodoItem[], meta?: TodoListMeta) => void
  /** 回收已删除会话的待办缓存 */
  pruneSessions: (deletedSessionIds: ReadonlySet<string>) => void
}

function summarize(todos: TodoItem[]): { completed: number; total: number } {
  let completed = 0
  for (const t of todos) {
    if (t.status === 'completed' || t.status === 'cancelled') completed++
  }
  return { completed, total: todos.length }
}

/** 水合恢复时构造 full 视图：compact 窗口是后端针对单次增量的优化，恢复场景全量渲染即可 */
function fullView(todos: TodoItem[]): TodoViewInfo {
  return { mode: 'full', todos: todos.map(todo => ({ ...todo })), hiddenBefore: 0, hiddenAfter: 0, changed: 0 }
}

export const useTodoStore = create<TodoStoreState & TodoStoreActions>((set) => ({
  bySession: {},
  seen: {},

  applyUpdate: (update) => {
    const { sessionId, todos, view, meta } = update
    const { completed, total } = summarize(todos)
    set((state) => ({
      bySession: {
        ...state.bySession,
        [sessionId]: {
          todos,
          view,
          completed,
          total,
          updatedAt: Date.now(),
          ...(meta?.runId !== undefined ? { runId: meta.runId } : {}),
          ...(meta?.archivedReason ? { archivedReason: meta.archivedReason } : {})
        }
      },
      seen: { ...state.seen, [sessionId]: true }
    }))
  },

  setSessionTodos: (sessionId, todos, meta) => {
    const { completed, total } = summarize(todos)
    set((state) => ({
      bySession: {
        ...state.bySession,
        // 水合不携带增量窗口，必须从完整清单恢复可见条目。
        [sessionId]: {
          todos,
          view: fullView(todos),
          completed,
          total,
          updatedAt: Date.now(),
          ...(meta?.runId !== undefined ? { runId: meta.runId } : {}),
          ...(meta?.archivedReason ? { archivedReason: meta.archivedReason } : {})
        }
      },
      seen: { ...state.seen, [sessionId]: true }
    }))
  },

  pruneSessions: (deletedSessionIds) => {
    if (deletedSessionIds.size === 0) return
    set((state) => {
      let changed = false
      const nextBySession: Record<string, TodoSessionState> = {}
      for (const [sid, entry] of Object.entries(state.bySession)) {
        if (!deletedSessionIds.has(sid)) nextBySession[sid] = entry
        else changed = true
      }
      const nextSeen: Record<string, true> = {}
      for (const sid of Object.keys(state.seen)) {
        if (!deletedSessionIds.has(sid)) nextSeen[sid] = true
        else changed = true
      }
      return changed ? { bySession: nextBySession, seen: nextSeen } : state
    })
  },

  reset: () => {
    set({ bySession: {}, seen: {} })
  }
}))

/** 选中某会话的 todo 状态（不存在时返回 null，UI 据此决定是否渲染） */
export function selectSessionTodoState(
  state: TodoStoreState,
  sessionId: string | null
): TodoSessionState | null {
  if (!sessionId) return null
  return state.bySession[sessionId] ?? null
}

/** 提取 view 渲染用的 todos（compact/full 都已经过服务端计算，这里只是别名） */
export function selectVisibleTodoItems(state: TodoSessionState | null): TodoViewItem[] {
  if (!state) return []
  return state.view.todos
}
