import React, { useEffect, useState } from 'react'
import type { ProcessSummary } from '../../../shared/process'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { formatDurationMs } from '../chat/turnSummaryDisplay'
import { OverviewSection } from '../session-status/OverviewSection'
import { commandFirstLine } from './processCommand'
import { ProcessStatusSymbol } from './ProcessStatusSymbol'
import { useBackgroundTaskStore } from './useBackgroundTaskStore'
import './ProcessSection.css'

const COLLAPSED_LIMIT = 4
const EXPANDED_LIMIT = 30

/** 后台任务分区：只读主进程快照，行点击进详情，悬停停止不引起布局位移。 */
export function ProcessSection({ sessionId }: { sessionId: string }) {
  const rows = useBackgroundTaskStore(state => state.bySession[sessionId])
  const openProcess = useLayoutStore(state => state.openProcess)
  const [expanded, setExpanded] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [confirmRef, setConfirmRef] = useState<string | null>(null)
  const [stoppingRef, setStoppingRef] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})

  useEffect(() => {
    setExpanded(false)
    setConfirmRef(null)
    setErrors({})
  }, [sessionId])

  const hasRunning = (rows ?? []).some(row => row.state === 'running')
  useEffect(() => {
    if (!hasRunning) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasRunning])

  useEffect(() => {
    if (!confirmRef) return
    const timer = window.setTimeout(() => setConfirmRef(null), 2000)
    return () => window.clearTimeout(timer)
  }, [confirmRef])

  if (!rows || rows.length === 0) return null
  const visible = expanded ? rows.slice(0, EXPANDED_LIMIT) : rows.slice(0, COLLAPSED_LIMIT)

  const stop = async (row: ProcessSummary) => {
    if (row.destructive && confirmRef !== row.ref) {
      setConfirmRef(row.ref)
      return
    }
    setStoppingRef(row.ref)
    setErrors(previous => {
      const next = { ...previous }
      delete next[row.ref]
      return next
    })
    try {
      await window.api.invoke('process:stop', { sessionId, ref: row.ref })
      setConfirmRef(null)
      void useBackgroundTaskStore.getState().refresh(sessionId)
    } catch (error) {
      setErrors(previous => ({ ...previous, [row.ref]: error instanceof Error ? error.message : String(error) }))
    } finally {
      setStoppingRef(null)
    }
  }

  return (
    <OverviewSection title="后台任务" count={String(rows.length)}>
      {visible.map(row => {
        const firstLine = commandFirstLine(row.command)
        const durationMs = row.state === 'running'
          ? now - row.startedAt
          : (row.endedAt ?? now) - row.startedAt
        return (
          <div key={row.ref}>
            <div
              className="process-row"
              data-running={row.state === 'running' || undefined}
              data-confirming={confirmRef === row.ref || undefined}
            >
              <button
                type="button"
                className="process-row__main"
                aria-label={`查看后台任务:${firstLine}`}
                onClick={() => openProcess({ sessionId, ref: row.ref })}
              >
                <ProcessStatusSymbol state={row.state} exitCode={row.exitCode} stoppedByUser={row.stoppedByUser} />
                <span className="process-row__command" title={row.command}>{firstLine}</span>
                <span className="process-row__duration">{formatDurationMs(durationMs)}</span>
              </button>
              {row.state === 'running' && (
                <button
                  type="button"
                  className={`process-row__stop${confirmRef === row.ref ? ' process-row__stop--confirm' : ''}`}
                  aria-label={`停止后台任务:${firstLine}`}
                  disabled={stoppingRef === row.ref}
                  onClick={() => void stop(row)}
                >
                  {confirmRef === row.ref ? '确认停止' : '停止'}
                </button>
              )}
            </div>
            {errors[row.ref] && <p className="process-row__error" role="alert">{errors[row.ref]}</p>}
          </div>
        )
      })}
      {!expanded && rows.length > COLLAPSED_LIMIT && (
        <button type="button" className="process-section__more" onClick={() => setExpanded(true)}>
          查看全部 {rows.length} 个
        </button>
      )}
    </OverviewSection>
  )
}