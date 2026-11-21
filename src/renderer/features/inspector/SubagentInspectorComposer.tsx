import { useState, useRef } from 'react'
import { Button } from '@astryxdesign/core/Button'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import type { SubagentInteractCommand } from '../../../shared/subagents/interaction'
import type { UncertainSubagentTool } from '../../../shared/subagents/recovery'
import { useImeEnterGuard } from '../chat/imeEnterGuard'
import { isSubagentActive, useSubagentProjectionStore } from '../subagents/projection'

export function SubagentInspectorComposer({ projection, draft, setDraft, formId }: {
  formId?: string
  projection: SubagentActivityProjection
  draft: string
  setDraft: (value: string, expected?: string) => void
}) {
  const [error, setError] = useState<string>()
  const [submitting, setSubmitting] = useState(false)
  const [uncertain, setUncertain] = useState<readonly UncertainSubagentTool[]>()
  const pending = useRef(false)
  const guard = useImeEnterGuard()
  const active = isSubagentActive(projection.status)
  const canSteer = active && projection.status !== 'cancelling' && projection.status !== 'queued'
  const resume = projection.canResume === true
  const canSend = canSteer || resume || (!active && projection.status !== 'record_missing' && projection.status !== 'interrupted')
  const label = resume ? '原地续跑' : active ? '发送引导' : '追问'

  const submit = async (confirmed = false) => {
    if (pending.current || !canSend || (!resume && !draft.trim())) return
    const text = draft.trim()
    const target = { parentSessionId: projection.parentSessionId, childSessionId: projection.childSessionId }
    const command: SubagentInteractCommand = resume
      ? { ...target, kind: 'resume', resumeRunId: projection.childRunId, note: text || undefined, acknowledgeUncertainTools: confirmed }
      : { ...target, kind: canSteer ? 'steer' : 'followup', content: text, expectedRunId: projection.childRunId }
    pending.current = true
    setSubmitting(true)
    setError(undefined)
    try {
      const result = await window.api.invoke('subagent:interact', command)
      if (result.kind === 'needs_confirmation') {
        setUncertain(result.uncertainTools)
        return
      }
      if (result.kind === 'rejected') {
        setError(result.message)
        return
      }
      if (result.kind === 'steering' && result.outcome.status !== 'steered') {
        setError(result.outcome.status === 'already_finished' ? '子任务已结束，可以追问。' : result.outcome.reason)
        return
      }
      setDraft('', draft)
      setUncertain(undefined)
      if (result.kind === 'accepted') await useSubagentProjectionStore.getState().refreshParent(target.parentSessionId)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      pending.current = false
      setSubmitting(false)
    }
  }

  return (
    <form id={formId} className="subagent-inspector__composer" onSubmit={event => {
      event.preventDefault()
      if (!uncertain) void submit()
    }}>
      {uncertain && (
        <div className="subagent-inspector__confirmation" role="alert">
          <p>继续前请核对这些工具留下的改动。</p>
          <ul>{uncertain.map((tool, index) => <li key={index}>{tool.toolName} {tool.target}</li>)}</ul>
          <Button type="button" size="sm" label="确认并继续" isLoading={submitting} onClick={() => void submit(true)} />
          <Button type="button" size="sm" variant="ghost" label="取消" isDisabled={submitting} onClick={() => setUncertain(undefined)} />
        </div>
      )}
      <div className="subagent-inspector__input">
        <textarea aria-label="子代理输入" rows={2} placeholder={resume ? '补充续跑要求' : active ? '引导子代理…' : '追问子代理…'}
          value={draft} onChange={event => setDraft(event.target.value)} disabled={!canSend}
          onCompositionEnd={guard.handleCompositionEnd} onKeyUp={guard.handleKeyUp}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.metaKey) return
            event.stopPropagation()
            if (guard.interceptKeyDown(event)) return
            event.preventDefault()
            if (!uncertain) void submit()
          }} />
        {(!resume || !formId || draft.trim()) && (
          <Button type="submit" size="sm" label={resume && formId ? '提交补充' : label} isLoading={submitting}
            isDisabled={!canSend || !!uncertain || (!resume && !draft.trim())} />
        )}
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  )
}
