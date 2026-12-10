import { useEffect, useMemo, useRef, useState } from 'react'
import { useChatStore } from '../../stores/useChatStore'
import { countEntryChanges } from '../../../shared/diff/compute'
import { buildStatusDiffTurns, type StatusDiffTurn } from './statusModel'

export interface SessionNetChangesView {
  status: 'idle' | 'loading' | 'ready' | 'error'
  fileCount: number
  added: number
  removed: number
  skippedCount: number
  /** 点击入口要打开的轮次；null 表示整个会话没有改动 */
  anchorMessageId: string | null
}

interface NetSnapshot {
  status: 'idle' | 'loading' | 'ready' | 'error'
  fileCount: number
  added: number
  removed: number
  skippedCount: number
  /** messageIdByFile 的最后一个值；没有轮次可定位时的兜底锚点 */
  lastByFile: string | null
}

const EMPTY: NetSnapshot = {
  status: 'idle',
  fileCount: 0,
  added: 0,
  removed: 0,
  skippedCount: 0,
  lastByFile: null
}

const DEBOUNCE_MS = 300

/**
 * 会话净改动计数：只在总览展开时请求 get-session-diffs（主进程同步读文件，不能收起时反复触发）。
 * 防抖 + 单在途 + 递增序号丢弃过期响应；轮次签名变化或重新展开时刷新。
 */
export function useSessionNetChanges(
  sessionId: string,
  active: boolean,
  precomputedTurns?: readonly StatusDiffTurn[]
): SessionNetChangesView {
  const messages = useChatStore(state => precomputedTurns ? null : state.messages)
  const caches = useChatStore(state => precomputedTurns ? null : state.messageDiffs)
  const placeholders = useChatStore(state => precomputedTurns ? null : state.loadingDiffPlaceholders)
  const turns = useMemo(
    () => precomputedTurns ?? buildStatusDiffTurns(messages ?? [], sessionId, caches ?? {}, placeholders ?? {}),
    [precomputedTurns, messages, sessionId, caches, placeholders]
  )
  const signature = useMemo(
    () => turns.map(turn => `${turn.messageId}:${turn.files.length}:${turn.added}:${turn.removed}`).join('|'),
    [turns]
  )

  const [snapshot, setSnapshot] = useState<NetSnapshot>(EMPTY)
  const seqRef = useRef(0)
  const inFlightRef = useRef(false)
  const dirtyRef = useRef(false)
  const activeRef = useRef(active)
  activeRef.current = active

  useEffect(() => {
    seqRef.current += 1
    inFlightRef.current = false
    dirtyRef.current = false
    setSnapshot(EMPTY)
  }, [sessionId])

  useEffect(() => {
    if (!active) {
      dirtyRef.current = false
      return
    }

    const fire = () => {
      if (!activeRef.current) return
      if (inFlightRef.current) {
        dirtyRef.current = true
        return
      }
      inFlightRef.current = true
      const seq = ++seqRef.current
      setSnapshot(current => current.status === 'ready' ? current : { ...EMPTY, status: 'loading' })
      void window.api.invoke('get-session-diffs', { sessionId }).then(state => {
        if (seq !== seqRef.current) return
        let added = 0
        let removed = 0
        for (const entry of state.diffs) {
          const counts = countEntryChanges(entry)
          added += counts.additions
          removed += counts.deletions
        }
        setSnapshot({
          status: 'ready',
          fileCount: state.diffs.length,
          added,
          removed,
          skippedCount: state.skippedFiles.length,
          lastByFile: Object.values(state.messageIdByFile).at(-1) ?? null
        })
      }).catch(() => {
        if (seq !== seqRef.current) return
        setSnapshot(current => ({ ...current, status: 'error' }))
      }).finally(() => {
        if (seq !== seqRef.current) return
        inFlightRef.current = false
        if (dirtyRef.current && activeRef.current) {
          dirtyRef.current = false
          fire()
        } else {
          dirtyRef.current = false
        }
      })
    }

    const timer = window.setTimeout(fire, DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [active, signature, sessionId])

  return {
    status: snapshot.status,
    fileCount: snapshot.fileCount,
    added: snapshot.added,
    removed: snapshot.removed,
    skippedCount: snapshot.skippedCount,
    anchorMessageId: turns[0]?.messageId ?? snapshot.lastByFile ?? null
  }
}