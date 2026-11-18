import { useEffect, useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { IconButton } from '@astryxdesign/core/IconButton'
import { TextArea } from '@astryxdesign/core/TextArea'
import type { SteeringQueueCommand, SteeringQueueItem } from '../../../shared/ipc/types'
import type { ImageAttachment } from '../../lib/image-attachments'

export async function enqueueFollowUp(sessionId: string, content: string, images: ImageAttachment[] = []): Promise<void> {
  await window.api.invoke('steering-queue', {
    sessionId,
    action: 'enqueue',
    content,
    images: images.map(image => ({ fileName: image.fileName, data: image.dataUrl, mimeType: image.mimeType }))
  })
}

export function SteeringQueuePanel({ sessionId, running }: { sessionId: string; running: boolean }) {
  const [items, setItems] = useState<SteeringQueueItem[]>([])
  const [editing, setEditing] = useState<{ id: string; content: string } | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let current = true
    let receivedUpdate = false
    const unsubscribe = window.api.on('steering-queue:changed', update => {
      if (update.sessionId !== sessionId) return
      receivedUpdate = true
      setItems(update.items)
      setEditing(current => current && !update.items.some(item => item.id === current.id) ? null : current)
    })
    void window.api.invoke('steering-queue', { action: 'list', sessionId }).then(items => {
      if (current && !receivedUpdate) setItems(items)
    }).catch(reason => {
      if (current) setError(reason instanceof Error ? reason.message : String(reason))
    })
    return () => {
      current = false
      unsubscribe()
    }
  }, [sessionId])

  const apply = async (command: SteeringQueueCommand) => {
    setError(null)
    try {
      await window.api.invoke('steering-queue', command)
      if (command.action === 'edit' || command.action === 'remove') {
        setEditing(current => current?.id === command.id ? null : current)
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  if (items.length === 0) return error ? <p role="alert" className="steering-queue__hint">{error}</p> : null

  return (
    <div className="w-full pointer-events-auto">
      <div className="steering-queue">
        <div className="steering-queue__header">
          <span className="steering-queue__title">已排队 {items.length} 条消息</span>
          <span className="steering-queue__hint">
            {items[0]?.error ? '等待处理' : running ? '本轮结束后发送' : '等待继续'}
          </span>
          {!running && !items[0]?.sending && !editing && (
            <Button label="发送排队消息" variant="secondary" size="sm" onClick={() => void apply({ sessionId, action: 'send' })}>
              发送排队消息
            </Button>
          )}
        </div>
        <div className="steering-queue__list">
          {items.map((item, index) => (
            <div key={item.id} className="steering-queue__entry">
              <div className="steering-queue__item">
                <span className="steering-queue__index">{index + 1}</span>
                <span className="steering-queue__text">
                  {item.content}
                  {item.imageNames.length > 0 && <span className="steering-queue__attachments"> {item.imageNames.join('、')}</span>}
                </span>
                <Button
                  label="编辑排队消息"
                  variant="ghost"
                  size="sm"
                  isDisabled={running || item.sending}
                  onClick={() => setEditing({ id: item.id, content: item.content })}
                >
                  编辑
                </Button>
                <IconButton
                  label="从队列移除"
                  icon={<span aria-hidden="true">×</span>}
                  variant="ghost"
                  size="sm"
                  isDisabled={item.sending}
                  className="steering-queue__remove"
                  onClick={() => void apply({ sessionId, action: 'remove', id: item.id })}
                />
              </div>
              {editing?.id === item.id && (
                <div className="steering-queue__editor">
                  <TextArea label="编辑排队消息" hasAutoFocus value={editing.content} onChange={content => setEditing({ id: item.id, content })} />
                  <Button label="保存排队消息" variant="secondary" size="sm" onClick={() => void apply({ sessionId, action: 'edit', id: item.id, content: editing.content })}>
                    保存
                  </Button>
                  <Button label="取消编辑排队消息" variant="ghost" size="sm" onClick={() => setEditing(null)}>取消</Button>
                </div>
              )}
              {item.error && <p role="alert" className="steering-queue__hint">{item.error}</p>}
            </div>
          ))}
        </div>
        {error && <p role="alert" className="steering-queue__hint">{error}</p>}
      </div>
    </div>
  )
}
