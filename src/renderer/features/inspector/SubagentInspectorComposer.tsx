import { useLayoutEffect, useRef, useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import type { SubagentInteractCommand } from '../../../shared/subagents/interaction'
import type { UncertainSubagentTool } from '../../../shared/subagents/recovery'
import { SendIcon, SpinnerIcon } from '../../components/Icons'
import { useImeEnterGuard } from '../chat/imeEnterGuard'
import { isSubagentActive, useSubagentProjectionStore } from '../subagents/projection'

const MAX_COMPOSER_ROWS = 3

export function SubagentInspectorComposer({
  projection,
  draft,
  setDraft,
  formId
}: {
  formId?: string
  projection: SubagentActivityProjection
  draft: string
  setDraft: (value: string, expected?: string) => void
}) {
  const [error, setError] = useState<string>()
  const [submitting, setSubmitting] = useState(false)
  const [uncertain, setUncertain] = useState<readonly UncertainSubagentTool[]>()
  const pending = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const guard = useImeEnterGuard()

  const active = isSubagentActive(projection.status)
  const canSteer = active && projection.status !== 'cancelling' && projection.status !== 'queued'
  const resume = projection.canResume === true
  const canFollowup =
    !active && !resume && projection.status !== 'record_missing' && projection.status !== 'interrupted'
  const canSend = canSteer || resume || canFollowup

  const placeholder = resume
    ? '补充续跑要求(可选)'
    : canSteer
      ? '补充一句…'
      : canFollowup
        ? '继续追问…'
        : '该子代理已不能继续'
  const sendAriaLabel = resume ? '续跑' : active ? '发送补充' : '追问'

  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const computed = window.getComputedStyle(el)
    const lineHeight = Number.parseFloat(computed.lineHeight) || 20
    const paddingY =
      (Number.parseFloat(computed.paddingTop) || 0) +
      (Number.parseFloat(computed.paddingBottom) || 0)
    const maxHeight = Math.ceil(lineHeight * MAX_COMPOSER_ROWS + paddingY)
    const next = Math.min(maxHeight, el.scrollHeight)
    if (next > 0) el.style.height = `${next}px`
  }, [draft])

  const submit = async (confirmed = false) => {
    if (pending.current || !canSend || (!resume && !draft.trim())) return
    const text = draft.trim()
    const target = {
      parentSessionId: projection.parentSessionId,
      childSessionId: projection.childSessionId
    }
    const command: SubagentInteractCommand = resume
      ? {
          ...target,
          kind: 'resume',
          resumeRunId: projection.childRunId,
          note: text || undefined,
          acknowledgeUncertainTools: confirmed
        }
      : {
          ...target,
          kind: canSteer ? 'steer' : 'followup',
          content: text,
          expectedRunId: projection.childRunId
        }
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
        setError(
          result.outcome.status === 'already_finished'
            ? '子代理已结束，可以追问。'
            : result.outcome.reason
        )
        return
      }
      setDraft('', draft)
      setUncertain(undefined)
      if (result.kind === 'accepted') {
        await useSubagentProjectionStore.getState().refreshParent(target.parentSessionId)
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      pending.current = false
      setSubmitting(false)
    }
  }

  const sendDisabled = !canSend || submitting || Boolean(uncertain) || (!resume && !draft.trim())

  return (
    <form
      id={formId}
      className="subagent-inspector__composer"
      onSubmit={event => {
        event.preventDefault()
        if (!uncertain) void submit()
      }}
    >
      {uncertain && (
        <div className="subagent-inspector__confirmation" role="alert">
          <p className="subagent-inspector__confirmation-title">继续前请核对这些工具留下的改动。</p>
          <ul className="subagent-inspector__confirmation-list">
            {uncertain.map((tool, index) => (
              <li key={index}>
                {tool.toolName} {tool.target}
              </li>
            ))}
          </ul>
          <div className="subagent-inspector__confirmation-actions">
            <Button
              type="button"
              size="sm"
              label="确认并继续"
              isLoading={submitting}
              onClick={() => void submit(true)}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              label="取消"
              isDisabled={submitting}
              onClick={() => setUncertain(undefined)}
            />
          </div>
        </div>
      )}
      <div
        className={`subagent-inspector__input${!canSend ? ' subagent-inspector__input--disabled' : ''}`}
      >
        <textarea
          ref={textareaRef}
          aria-label="子代理输入"
          rows={1}
          placeholder={placeholder}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          disabled={!canSend}
          onCompositionEnd={guard.handleCompositionEnd}
          onKeyUp={guard.handleKeyUp}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.metaKey) return
            event.stopPropagation()
            if (guard.interceptKeyDown(event)) return
            event.preventDefault()
            if (!uncertain) void submit()
          }}
        />
        <button
          type="submit"
          className="subagent-inspector__send"
          aria-label={sendAriaLabel}
          title={sendAriaLabel}
          disabled={sendDisabled}
        >
          {submitting ? <SpinnerIcon size={14} /> : <SendIcon size={15} />}
        </button>
      </div>
      {error && (
        <p className="subagent-inspector__composer-error" role="alert">
          {error}
        </p>
      )}
    </form>
  )
}
