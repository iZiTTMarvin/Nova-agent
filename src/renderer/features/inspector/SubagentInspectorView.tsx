import { useEffect, useId, useState } from 'react'
import { shallow } from 'zustand/shallow'
import { ArrowLeftIcon, SpinnerIcon, StopIcon } from '../../components/Icons'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { useWorkspaceStore } from '../../stores/useWorkspaceStore'
import { useDevComposerDraft } from '../chat/devComposerDraft'
import { formatElapsed } from '../subagents/elapsed'
import {
  isSubagentActive,
  selectLatestSubagentByChildSessionId,
  useSubagentProjectionStore
} from '../subagents/projection'
import { presentSubagentStatus } from '../subagents/statusPresentation'
import { SubagentNameChip } from '../subagents/SubagentNameChip'
import { SubagentInspectorComposer } from './SubagentInspectorComposer'
import { SubagentTranscript } from './SubagentTranscript'
import './SubagentInspectorView.css'

/** 只展示有档位含义的思考强度；auto/enabled/none 是内部开关值，对用户没有信息量。 */
const GRADED_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

export function SubagentInspectorView() {
  const target = useLayoutStore(state => state.subagentTarget)
  const close = useLayoutStore(state => state.closeInspector)
  const sessionId = useWorkspaceStore(state => state.currentSessionId)
  const projection = useSubagentProjectionStore(state =>
    target ? selectLatestSubagentByChildSessionId(state, target.childSessionId) : undefined
  )
  const runs = useSubagentProjectionStore(
    state => Object.values(state.byChildRunId).filter(run => run.childSessionId === target?.childSessionId),
    shallow
  )
  const formId = useId()
  const [draft, setDraft] = useDevComposerDraft(target?.childSessionId ?? null)
  const [stopError, setStopError] = useState<{ runId: string; message: string }>()
  const [stopping, setStopping] = useState<string>()
  const [nowMs, setNowMs] = useState(() => Date.now())

  const active = projection ? isSubagentActive(projection.status) : false

  useEffect(() => {
    if (target && target.parentSessionId !== sessionId) close()
  }, [target, sessionId, close])

  useEffect(() => {
    if (!active) return
    setNowMs(Date.now())
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])

  if (!target || target.parentSessionId !== sessionId) return null

  if (!projection) {
    return (
      <section className="subagent-inspector" aria-label="子代理详情">
        <header className="subagent-inspector__header">
          <button
            type="button"
            className="subagent-inspector__back"
            aria-label="返回"
            title="返回"
            onClick={close}
          >
            <ArrowLeftIcon size={16} />
          </button>
          <span className="subagent-inspector__title">子代理已不可用</span>
          <div className="inspector-panel__actions" />
        </header>
        <div className="subagent-inspector__empty">子代理已不可用</div>
      </section>
    )
  }

  const stop = async (runId: string) => {
    setStopping(runId)
    setStopError(undefined)
    try {
      await window.api.invoke('cancel-execution', { runId })
    } catch (error) {
      setStopError({ runId, message: error instanceof Error ? error.message : String(error) })
    } finally {
      setStopping(current => (current === runId ? undefined : current))
    }
  }

  const statusPresentation = presentSubagentStatus(projection.status)
  const elapsedEnd = active ? nowMs : projection.completedAt
  const elapsed = elapsedEnd !== undefined ? formatElapsed(projection.startedAt, elapsedEnd) : null
  const subtitleParts = [
    projection.profile.name,
    projection.model?.modelId,
    projection.reasoningEffort && GRADED_EFFORTS.has(projection.reasoningEffort)
      ? projection.reasoningEffort
      : undefined,
    statusPresentation.label,
    elapsed ?? undefined
  ].filter((segment): segment is string => Boolean(segment))

  return (
    <section className="subagent-inspector" aria-label="子代理详情">
      <header className="subagent-inspector__header">
        <button
          type="button"
          className="subagent-inspector__back"
          aria-label="返回"
          title="返回"
          onClick={close}
        >
          <ArrowLeftIcon size={16} />
        </button>
        <SubagentNameChip nickname={projection.nickname} />
        <span className="subagent-inspector__title" title={projection.title}>
          {projection.title}
        </span>
        {/* 复用右栏统一操作槽，为右上角常驻面板开关保留同一让位宽度 */}
        <div className="inspector-panel__actions subagent-inspector__actions">
          {active && (
            <button
              type="button"
              className="subagent-inspector__icon-action"
              aria-label="停止"
              title="停止"
              disabled={projection.status === 'cancelling' || stopping === projection.childRunId}
              onClick={() => void stop(projection.childRunId)}
            >
              {stopping === projection.childRunId ? <SpinnerIcon size={14} /> : <StopIcon size={14} />}
            </button>
          )}
          {projection.canResume && (
            <button type="submit" form={formId} className="subagent-inspector__text-action">
              原地续跑
            </button>
          )}
          {projection.pendingRelayRunId && (
            <button
              type="button"
              className="subagent-inspector__text-action"
              disabled={stopping === projection.pendingRelayRunId}
              onClick={() => void stop(projection.pendingRelayRunId!)}
            >
              停止接力
            </button>
          )}
        </div>
      </header>

      {subtitleParts.length > 0 && (
        <div className="subagent-inspector__subline">{subtitleParts.join(' · ')}</div>
      )}

      {stopError &&
        (stopError.runId === projection.childRunId ||
          stopError.runId === projection.pendingRelayRunId) && (
          <p className="subagent-inspector__error" role="alert">
            {stopError.message}
          </p>
        )}

      <SubagentTranscript
        key={target.childSessionId}
        projection={projection}
        runs={runs}
        focusMessageId={target.focusMessageId}
      />

      <SubagentInspectorComposer
        key={projection.childRunId}
        formId={formId}
        projection={projection}
        draft={draft}
        setDraft={(value, expected) =>
          setDraft(current => (expected !== undefined && current !== expected ? current : value))
        }
      />
    </section>
  )
}
