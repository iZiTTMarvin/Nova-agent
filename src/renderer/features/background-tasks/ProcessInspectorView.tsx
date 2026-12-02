import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ProcessLogView } from '../../../shared/process'
import { ArrowLeftIcon } from '../../components/Icons'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { useWorkspaceStore } from '../../stores/useWorkspaceStore'
import { formatDurationMs } from '../chat/turnSummaryDisplay'
import { commandFirstLine } from './processCommand'
import { ProcessStatusSymbol } from './ProcessStatusSymbol'
import { useBackgroundTaskStore } from './useBackgroundTaskStore'
import './ProcessSection.css'
import './ProcessInspectorView.css'

type LogState =
  | { kind: 'loading' }
  | { kind: 'ready'; view: ProcessLogView }
  | { kind: 'gone' }

const POLL_MS = 1000
const BOTTOM_SLACK_PX = 24

export function ProcessInspectorView() {
  const target = useLayoutStore(state => state.processTarget)
  const close = useLayoutStore(state => state.closeInspector)
  const currentSessionId = useWorkspaceStore(state => state.currentSessionId)
  const sessionId = target?.sessionId ?? null
  const ref = target?.ref ?? null
  const row = useBackgroundTaskStore(state => (sessionId ? state.bySession[sessionId] : undefined))
  const summary = row?.find(item => item.ref === ref)

  const [log, setLog] = useState<LogState>({ kind: 'loading' })
  const [now, setNow] = useState(() => Date.now())
  const [confirmStop, setConfirmStop] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [stopError, setStopError] = useState<string>()
  const [pinned, setPinned] = useState(true)
  const logRef = useRef<HTMLPreElement>(null)
  const seqRef = useRef(0)
  const latestRef = useRef<ProcessLogView | null>(null)

  const fetchLog = useCallback(async () => {
    if (!sessionId || !ref) return
    const seq = ++seqRef.current
    try {
      const view = await window.api.invoke('process:peek', { sessionId, ref })
      if (seq !== seqRef.current) return
      const prev = latestRef.current
      if (
        prev &&
        prev.endOffset === view.endOffset &&
        prev.state === view.state &&
        prev.released === view.released &&
        prev.stoppedByUser === view.stoppedByUser
      ) return
      latestRef.current = view
      setLog({ kind: 'ready', view })
      // 运行→退出的那次读取之后再取一次最终内容，随后轮询自然停止
      if (prev?.state === 'running' && view.state === 'exited') void fetchLog()
    } catch {
      if (seq !== seqRef.current) return
      setLog({ kind: 'gone' })
    }
  }, [sessionId, ref])

  useEffect(() => {
    setLog(previous => previous.kind === 'loading' ? previous : { kind: 'loading' })
    latestRef.current = null
    setConfirmStop(false)
    setStopError(undefined)
    setPinned(true)
    void fetchLog()
    return () => { seqRef.current += 1 }
  }, [fetchLog])

  useEffect(() => {
    if (sessionId && !summary) void useBackgroundTaskStore.getState().refresh(sessionId)
  }, [sessionId, summary])

  useEffect(() => {
    if (!sessionId) return
    const off = window.api.on('process:changed', data => {
      if (data.sessionId === sessionId) void fetchLog()
    })
    return off
  }, [sessionId, fetchLog])

  const running = log.kind === 'ready' && log.view.state === 'running'

  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => {
      setNow(Date.now())
      if (document.visibilityState === 'visible') void fetchLog()
    }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [running, fetchLog])

  useEffect(() => {
    if (!confirmStop) return
    const timer = window.setTimeout(() => setConfirmStop(false), 2000)
    return () => window.clearTimeout(timer)
  }, [confirmStop])

  useLayoutEffect(() => {
    const el = logRef.current
    if (pinned && el) el.scrollTop = el.scrollHeight
  }, [log, pinned])

  if (!target || target.sessionId !== currentSessionId || (row !== undefined && !summary) || (!summary && log.kind === 'gone')) {
    return (
      <section className="process-inspector" aria-label="后台任务详情">
        <header className="process-inspector__header">
          <button type="button" className="process-inspector__back" aria-label="返回" title="返回" onClick={close}>
            <ArrowLeftIcon size={16} />
          </button>
        </header>
        <div className="process-inspector__notice">该后台任务已不存在</div>
      </section>
    )
  }

  if (!summary) {
    return (
      <section className="process-inspector" aria-label="后台任务详情">
        <header className="process-inspector__header">
          <button type="button" className="process-inspector__back" aria-label="返回" title="返回" onClick={close}>
            <ArrowLeftIcon size={16} />
          </button>
        </header>
      </section>
    )
  }

  const firstLine = commandFirstLine(summary.command)
  const state = log.kind === 'ready' ? log.view.state : summary.state
  const exitCode = log.kind === 'ready' ? log.view.exitCode : summary.exitCode
  const stoppedByUser = log.kind === 'ready' ? log.view.stoppedByUser : summary.stoppedByUser
  const durationMs = state === 'running'
    ? now - summary.startedAt
    : (summary.endedAt ?? now) - summary.startedAt
  const subline = state === 'running'
    ? `运行中 · 已运行 ${formatDurationMs(durationMs)}`
    : stoppedByUser || exitCode === null
      ? `已停止 · 用时 ${formatDurationMs(durationMs)}`
      : `已退出,退出码 ${exitCode} · 用时 ${formatDurationMs(durationMs)}`

  const stop = async () => {
    if (summary.destructive && !confirmStop) {
      setConfirmStop(true)
      return
    }
    setStopping(true)
    setStopError(undefined)
    try {
      await window.api.invoke('process:stop', { sessionId: target.sessionId, ref: target.ref })
      setConfirmStop(false)
      void useBackgroundTaskStore.getState().refresh(target.sessionId)
      void fetchLog()
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error))
    } finally {
      setStopping(false)
    }
  }

  const onLogScroll = () => {
    const el = logRef.current
    if (!el) return
    setPinned(el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK_PX)
  }

  const jumpToBottom = () => {
    const el = logRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    setPinned(true)
  }

  const view = log.kind === 'ready' ? log.view : null
  const hint = log.kind === 'gone'
    ? null
    : view?.released && view.text === ''
      ? '该进程已退出,输出已由主代理读取,界面不再保留'
      : view && view.state === 'running' && view.text === ''
        ? '暂无输出'
        : null

  return (
    <section className="process-inspector" aria-label="后台任务详情">
      <header className="process-inspector__header">
        <button type="button" className="process-inspector__back" aria-label="返回" title="返回" onClick={close}>
          <ArrowLeftIcon size={16} />
        </button>
        <ProcessStatusSymbol state={state} exitCode={exitCode} stoppedByUser={stoppedByUser} />
        <span className="process-inspector__command" title={summary.command}>{firstLine}</span>
        <div className="inspector-panel__actions">
          {state === 'running' && (
            <button
              type="button"
              className={`process-inspector__stop${confirmStop ? ' process-inspector__stop--confirm' : ''}`}
              disabled={stopping}
              onClick={() => void stop()}
            >
              {confirmStop ? '确认停止' : '停止'}
            </button>
          )}
        </div>
      </header>
      <div className="process-inspector__subline">{subline}</div>
      {stopError && <p className="process-inspector__error" role="alert">{stopError}</p>}
      {log.kind === 'gone' ? (
        <div className="process-inspector__notice">该后台任务已不存在</div>
      ) : (
        <div className="process-inspector__log-wrap">
          {view?.droppedEarly && (
            <div className="process-inspector__hint">仅显示最近输出,更早内容已省略</div>
          )}
          {hint ? (
            <div className="process-inspector__hint">{hint}</div>
          ) : (
            <pre
              ref={logRef}
              className="process-inspector__log"
              role="log"
              onScroll={onLogScroll}
            >{view?.text ?? ''}</pre>
          )}
          {!pinned && view && view.text !== '' && (
            <button type="button" className="process-inspector__jump" onClick={jumpToBottom}>回到底部</button>
          )}
        </div>
      )}
    </section>
  )
}