import { useEffect, useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { IconButton } from '@astryxdesign/core/IconButton'
import { INPUT_QUEUE_CHANGED, INPUT_QUEUE_COMMAND } from '../../../shared/ipc/channels'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import type { InputQueueCommand } from '../../../shared/ipc/types'
import type { InputQueueItemView, InputQueuePauseReason, SessionInputQueueView } from '../../../shared/session/inputQueue'

const PAUSE_LABELS: Record<InputQueuePauseReason, string> = {
  user_stopped: '本轮已停止，待发送消息已暂停',
  run_interrupted: '上次运行中断，待发送消息已暂停',
  run_failed: '本轮失败，待发送消息已暂停',
  branch_changed: '对话分支已切换，待发送消息已暂停'
}

type QueueAction<C = InputQueueCommand> = C extends InputQueueCommand ? Omit<C, 'sessionId'> : never

export function InputQueuePanel({ sessionId, running, blocked, waitingFor, onEdit }: {
  sessionId: string
  running: boolean
  blocked: boolean
  waitingFor?: SubagentActivityProjection
  onEdit: (item: InputQueueItemView) => void
}) {
  const [view, setView] = useState<SessionInputQueueView | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let current = true
    let receivedUpdate = false
    const unsubscribe = window.api.on(INPUT_QUEUE_CHANGED, update => {
      if (update.sessionId !== sessionId) return
      receivedUpdate = true
      setView(update)
      if (!update.items.some(item => item.mode === 'steer')) setExpanded(false)
    })
    void window.api.invoke(INPUT_QUEUE_COMMAND, { action: 'list', sessionId }).then(result => {
      if (current && !receivedUpdate && result.kind === 'view') setView(result.view)
    }).catch(reason => {
      if (current) setError(reason instanceof Error ? reason.message : String(reason))
    })
    return () => { current = false; unsubscribe() }
  }, [sessionId])

  const apply = async (command: QueueAction) => {
    setError(null)
    try {
      const result = await window.api.invoke(INPUT_QUEUE_COMMAND, { sessionId, ...command })
      if (result.kind === 'edit') onEdit(result.item)
      if (result.kind === 'rejected') setError('这条消息已被接纳，无法取回编辑')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const [transferring, setTransferring] = useState(false)
  const transfer = async (queueItemId: string) => {
    if (!waitingFor || transferring) return
    setTransferring(true)
    setError(null)
    try {
      const result = await window.api.invoke('subagent:interact', {
        kind: 'steer', parentSessionId: sessionId, childSessionId: waitingFor.childSessionId,
        expectedRunId: waitingFor.childRunId, queueItemId, content: ''
      })
      if (result.kind === 'rejected') setError(result.message)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setTransferring(false)
    }
  }

  const steering = view?.items.filter(item => item.mode === 'steer') ?? []
  const queued = view?.items.filter(item => item.mode === 'queue') ?? []
  const head = steering[0]
  const paused = view?.paused
  const itemText = (item: InputQueueItemView) =>
    [item.content, ...(item.imageRefs?.map(image => image.fileName) ?? [])].filter(Boolean).join(' · ')
  const itemRow = (item: InputQueueItemView, index?: number) => {
    const text = itemText(item)
    const steer = item.mode === 'steer'
    const disabled = item.status === 'sending'
    return (
      <div key={item.id} className="input-queue__entry">
        <div className="input-queue__row">
          {item === head && steering.length > 1 ? (
            <button type="button" className="input-queue__expand" aria-expanded={expanded}
              aria-label={expanded ? '收起引导' : '展开引导'} title={text} onClick={() => setExpanded(!expanded)}>
              <span className="input-queue__text">{text}</span>
              <span className="input-queue__count">+{steering.length - 1}</span>
            </button>
          ) : <span className="input-queue__text" title={text}>{text}</span>}
          <div className="input-queue__actions">
            {steer && waitingFor && !paused && (
              <Button variant="ghost" size="sm" label={`发给 ${waitingFor.profile.name}`} isDisabled={disabled || blocked || transferring}
                onClick={() => void transfer(item.id)} />
            )}
            {index !== undefined && queued.length > 1 && (
              <>
                <IconButton label="上移" icon={<span aria-hidden="true">↑</span>} variant="ghost" size="sm"
                  isDisabled={disabled || index === 0 || queued[index - 1].status === 'sending'}
                  onClick={() => void apply({ action: 'reorder', id: item.id, beforeId: queued[index - 1].id })} />
                <IconButton label="下移" icon={<span aria-hidden="true">↓</span>} variant="ghost" size="sm"
                  isDisabled={disabled || index === queued.length - 1}
                  onClick={() => void apply({ action: 'reorder', id: item.id, beforeId: queued[index + 2]?.id ?? null })} />
              </>
            )}
            <Button variant="ghost" size="sm" label={steer ? '转排队' : '立即引导'} isDisabled={disabled || blocked}
              onClick={() => void apply({ action: 'set_mode', id: item.id, mode: steer ? 'queue' : 'steer' })} />
            <Button variant="ghost" size="sm" label="编辑" isDisabled={disabled || blocked}
              onClick={() => void apply({ action: 'take_for_edit', id: item.id })} />
            <IconButton variant="ghost" size="sm" label="移除待发送消息" tooltip="移除" isDisabled={disabled}
              icon={<span aria-hidden="true">×</span>} onClick={() => void apply({ action: 'remove', id: item.id })} />
          </div>
        </div>
        {item.error && <p role="alert" className="input-queue__note">{item.error}</p>}
      </div>
    )
  }

  if (!head && !queued.length && !error) return null
  return (
    <div className="input-queue" aria-label="待发送消息">
      {(paused || (!running && (head || queued.length > 0))) && (
        <div className="input-queue__row input-queue__status">
          <span className="input-queue__text" title={paused ? PAUSE_LABELS[paused.reason] : '待发送消息'}>
            {paused ? PAUSE_LABELS[paused.reason] : '待发送消息'}
          </span>
          <div className="input-queue__actions">
            <Button variant="secondary" size="sm" label="继续发送" isDisabled={blocked}
              onClick={() => void apply({ action: 'resume_paused' })} />
            {paused && <Button variant="ghost" size="sm" label="清空" onClick={() => void apply({ action: 'clear' })} />}
          </div>
        </div>
      )}
      {head && (
        <div className="input-queue__steering" data-testid="input-queue-steering" aria-label="待引导">
          {(expanded ? steering : [head]).map(item => itemRow(item))}
        </div>
      )}
      {queued.length > 0 && (
        <div className="input-queue__queued" data-testid="input-queue-queued" aria-label="排队消息">
          <div className="input-queue__note">已排队 {queued.length} 条</div>
          {queued.map(itemRow)}
        </div>
      )}
      {error && <p role="alert" className="input-queue__note">{error}</p>}
    </div>
  )
}
