import { useEffect, useId, useState } from 'react'
import { shallow } from 'zustand/shallow'
import { Button } from '@astryxdesign/core/Button'
import { useDevComposerDraft } from '../chat/devComposerDraft'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { useWorkspaceStore } from '../../stores/useWorkspaceStore'
import { isSubagentActive, selectLatestSubagentByChildSessionId, selectLatestSubagentsForParent, useSubagentProjectionStore } from '../subagents/projection'
import { presentSubagentStatus } from '../subagents/statusPresentation'
import { SubagentInspectorComposer } from './SubagentInspectorComposer'
import { SubagentInspectorTimeline } from './SubagentInspectorTimeline'
import './SubagentInspectorView.css'

export function SubagentInspectorView() {
  const target = useLayoutStore(state => state.subagentTarget)
  const open = useLayoutStore(state => state.openSubagent)
  const close = useLayoutStore(state => state.closeInspector)
  const sessionId = useWorkspaceStore(state => state.currentSessionId)
  const children = useSubagentProjectionStore(state => selectLatestSubagentsForParent(state, target?.parentSessionId ?? null), shallow)
  const projection = useSubagentProjectionStore(state => target
    ? selectLatestSubagentByChildSessionId(state, target.childSessionId) : undefined)
  const runs = useSubagentProjectionStore(state => Object.values(state.byChildRunId)
    .filter(run => run.childSessionId === target?.childSessionId), shallow)
  const formId = useId()
  const [draft, setDraft] = useDevComposerDraft(target?.childSessionId ?? null)
  const [stopError, setStopError] = useState<{ runId: string; message: string }>()
  const [stopping, setStopping] = useState<string>()

  useEffect(() => {
    if (target && target.parentSessionId !== sessionId) close()
  }, [target, sessionId, close])

  if (!target || target.parentSessionId !== sessionId) return null
  if (!projection) return <div className="inspector-empty">子任务已不可用<button type="button" onClick={close}>返回</button></div>

  const stop = async (runId: string) => {
    setStopping(runId)
    setStopError(undefined)
    try {
      await window.api.invoke('cancel-execution', { runId })
    } catch (error) {
      setStopError({ runId, message: error instanceof Error ? error.message : String(error) })
    } finally {
      setStopping(current => current === runId ? undefined : current)
    }
  }

  return (
    <section className="subagent-inspector" aria-label="子代理详情">
      <header className="subagent-inspector__header">
        <nav aria-label="切换子代理">
          {children.map(child => {
            const status = presentSubagentStatus(child.status)
            return (
              <button key={child.childSessionId} type="button" className={`subagent-activity-row--${status.tone}`}
                title={status.label} aria-pressed={child.childSessionId === target.childSessionId}
                onClick={() => open({ parentSessionId: target.parentSessionId, childSessionId: child.childSessionId })}>
                <span className="subagent-activity-row__dot" aria-hidden="true" />{child.profile.name}
              </button>
            )
          })}
        </nav>
        {isSubagentActive(projection.status) && <Button type="button" size="sm" variant="ghost" label="停止"
          isDisabled={projection.status === 'cancelling'} isLoading={stopping === projection.childRunId}
          onClick={() => void stop(projection.childRunId)} />}
        {projection.canResume && <Button type="submit" form={formId} size="sm" variant="ghost" label="原地续跑" />}
        {projection.pendingRelayRunId && <Button type="button" size="sm" variant="ghost" label="停止接力"
          isLoading={stopping === projection.pendingRelayRunId} onClick={() => void stop(projection.pendingRelayRunId!)} />}
        <Button type="button" size="sm" variant="ghost" label="关闭详情" onClick={close} />
      </header>
      {stopError && (stopError.runId === projection.childRunId || stopError.runId === projection.pendingRelayRunId) &&
        <p role="alert">{stopError.message}</p>}
      <SubagentInspectorTimeline key={target.childSessionId} projection={projection} runs={runs} focusMessageId={target.focusMessageId} />
      <SubagentInspectorComposer key={projection.childRunId} formId={formId} projection={projection} draft={draft}
        setDraft={(value, expected) => setDraft(current => expected !== undefined && current !== expected ? current : value)} />
    </section>
  )
}
