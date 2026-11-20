import { useRef, useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import type { UncertainSubagentTool } from '../../../shared/subagents/recovery'
import { useSubagentProjectionStore } from './projection'
import './SubagentResumeAction.css'

export function SubagentResumeAction({ projection }: { projection: SubagentActivityProjection }) {
  const [submitting, setSubmitting] = useState(false)
  const [accepted, setAccepted] = useState(false)
  const [error, setError] = useState<string>()
  const [uncertainTools, setUncertainTools] = useState<readonly UncertainSubagentTool[]>()
  const inFlight = useRef(false)

  const resume = async (acknowledgeUncertainTools: boolean) => {
    if (inFlight.current || accepted) return
    inFlight.current = true
    setSubmitting(true)
    setError(undefined)
    try {
      const result = await window.api.invoke('subagent:interact', {
        kind: 'resume',
        parentSessionId: projection.parentSessionId,
        childSessionId: projection.childSessionId,
        resumeRunId: projection.childRunId,
        ...(acknowledgeUncertainTools ? { acknowledgeUncertainTools: true } : {})
      })
      if (result.kind === 'needs_confirmation') setUncertainTools(result.uncertainTools)
      else if (result.kind === 'rejected') setError(result.message)
      else {
        setAccepted(true)
        void useSubagentProjectionStore.getState().refreshParent(projection.parentSessionId)
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      inFlight.current = false
      setSubmitting(false)
    }
  }

  if (accepted) return <span role="status">子任务已接纳</span>
  return (
    <div className="subagent-resume-action" onClick={event => event.stopPropagation()}>
      {uncertainTools && (
        <>
          <p>这些工具可能已部分执行。继续前请核对实际结果。</p>
          <ul>
            {uncertainTools.map((tool, index) => (
              <li key={index}>{tool.toolName} · {tool.target}</li>
            ))}
          </ul>
        </>
      )}
      <Button
        label={uncertainTools ? '确认并继续此子任务' : '继续此子任务'}
        size="sm"
        variant={uncertainTools ? 'primary' : 'secondary'}
        isLoading={submitting}
        onClick={() => void resume(!!uncertainTools)}
      />
      {uncertainTools && (
        <Button label="取消" variant="ghost" size="sm" isDisabled={submitting}
          onClick={() => setUncertainTools(undefined)} />
      )}
      {error && <span role="status">{error}</span>}
    </div>
  )
}
