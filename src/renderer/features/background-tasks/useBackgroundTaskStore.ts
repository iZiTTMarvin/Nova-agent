import { create } from 'zustand'
import type { ProcessSummary } from '../../../shared/process'

interface BackgroundTaskState {
  /** 主进程返回的会话后台任务快照；渲染层只读，唯一写入者是 ProcessRegistry。 */
  bySession: Record<string, readonly ProcessSummary[]>
  refresh: (sessionId: string) => Promise<void>
  pruneSessions: (deletedSessionIds: ReadonlySet<string>) => void
}

/** 每会话递增序号：丢弃过期响应（会话切换、快速连续刷新）。 */
const seqBySession = new Map<string, number>()

export const useBackgroundTaskStore = create<BackgroundTaskState>((set) => ({
  bySession: {},
  refresh: async (sessionId) => {
    const seq = (seqBySession.get(sessionId) ?? 0) + 1
    seqBySession.set(sessionId, seq)
    try {
      const rows = await window.api.invoke('process:list', { sessionId })
      if (seqBySession.get(sessionId) !== seq) return
      set(state => ({ bySession: { ...state.bySession, [sessionId]: rows } }))
    } catch (error) {
      // 失败保留旧数据，下次事件或挂载自动重试
      console.error('[background-tasks] 刷新后台任务列表失败:', error)
    }
  },
  pruneSessions: (deletedSessionIds) => {
    if (deletedSessionIds.size === 0) return
    for (const sid of deletedSessionIds) {
      seqBySession.delete(sid)
    }
    set(state => {
      let changed = false
      const next: Record<string, readonly ProcessSummary[]> = {}
      for (const [sid, rows] of Object.entries(state.bySession)) {
        if (!deletedSessionIds.has(sid)) next[sid] = rows
        else changed = true
      }
      return changed ? { bySession: next } : state
    })
  }
}))