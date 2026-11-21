import { useEffect, useRef, useState } from 'react'
import type { Message } from '../../../shared/session'
import type { RunSnapshot } from '../../../shared/run/types'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import { useRunStore } from '../../stores/useRunStore'
import { useAgentStore } from '../../stores/useAgentStore'
import { InlinePermissionBar } from '../permissions/InlinePermissionBar'
import { MarkdownRenderer } from '../chat/MarkdownRenderer'
import { ToolTraceRow } from '../chat/ToolTraceRow'
import { SubagentDiffCard } from '../subagents/SubagentDiffCard'
import { SubagentReportRow } from '../subagents/SubagentCommunicationRow'
import { isSubagentActive } from '../subagents/projection'

function Instruction({ id, text, timestamp, actor, target, images }: {
  id: string
  text: string
  timestamp: number
  actor: 'user' | 'parent_agent'
  target?: string
  images?: readonly { dataUrl: string; fileName: string }[]
}) {
  return (
    <div className="subagent-inspector__instruction" data-message-id={id} data-focused={id === target}>
      <div className="subagent-inspector__bubble">
        {text && <MarkdownRenderer content={text} />}
        {images?.map(image => <img key={image.dataUrl} src={image.dataUrl} alt={image.fileName} />)}
      </div>
      <time title={actor === 'parent_agent' ? '来自主代理' : '你的引导'}>{new Date(timestamp).toLocaleTimeString([], {
        hour: '2-digit', minute: '2-digit'
      })}</time>
    </div>
  )
}

export function SubagentInspectorTimeline({ projection, runs, focusMessageId }: {
  projection: SubagentActivityProjection
  runs: SubagentActivityProjection[]
  focusMessageId?: string
}) {
  const { childSessionId, childRunId } = projection
  const terminal = !isSubagentActive(projection.status)
  const [history, setHistory] = useState<Message[]>()
  const [loadError, setLoadError] = useState(false)
  const [initial, setInitial] = useState<RunSnapshot | null>(null)
  const live = useRunStore(state => state.snapshotsByRunId[childRunId])
  const permission = useAgentStore(state =>
    state.pendingPermissionRequest?.sessionId === childSessionId ? state.pendingPermissionRequest : null)
  const scroller = useRef<HTMLDivElement>(null)
  const lastLocated = useRef<HTMLElement | null>(null)

  useEffect(() => {
    let current = true
    setLoadError(false)
    void (async () => {
      try {
        const result = await window.api.invoke('run:get-snapshot', { sessionId: childSessionId, runId: childRunId })
        if (!current) return
        setInitial(result?.snapshot ?? null)
        const messages: Message[] = []
        let beforeId: string | undefined
        for (;;) {
          const page = await window.api.invoke('load-session-messages', { sessionId: childSessionId, limit: 400, beforeId })
          if (!current) return
          messages.unshift(...page.messages)
          if (!page.hasMore || !page.messages.length) break
          beforeId = page.messages[0].id
        }
        setHistory(messages)
      } catch {
        if (current) setLoadError(true)
      }
    })()
    return () => { current = false }
  }, [childSessionId, childRunId, terminal])

  const snapshot = live && live.sequence >= (initial?.runId === childRunId ? initial.sequence : 0)
    ? live : initial?.runId === childRunId ? initial : undefined
  const draft = snapshot?.turnDraft
  const messages = draft
    ? [...(history ?? []).filter(message => message.id !== draft.messageId), {
        id: draft.messageId, role: 'assistant' as const, sessionId: childSessionId, content: '', blocks: draft.blocks, timestamp: draft.updatedAt
      }]
    : history ?? []

  useEffect(() => { lastLocated.current = null }, [focusMessageId])
  useEffect(() => {
    if (!focusMessageId || !scroller.current) return
    const target = scroller.current.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(focusMessageId)}"]`)
    if (target && target !== lastLocated.current) {
      lastLocated.current = target
      target.scrollIntoView({ block: 'nearest' })
    }
  }, [focusMessageId, history, draft])

  return (
    <div className="subagent-inspector__timeline" ref={scroller}>
      {loadError ? <p role="alert">无法读取子任务历史，请重新打开。</p> : !history && <p role="status">正在读取历史…</p>}
      {messages.map(message => {
        if (message.role === 'user' && !message.internalSource) {
          const actor = runs.find(run => run.instructionMessageId === message.id)?.instructionActor ?? 'parent_agent'
          return <Instruction key={message.id} id={message.id} text={message.content}
            timestamp={message.timestamp} actor={actor} target={focusMessageId}
            images={message.blocks?.filter(block => block.type === 'image')} />
        }
        return (
          <div key={message.id} className="subagent-inspector__message" data-message-id={message.id} data-focused={message.id === focusMessageId}>
            {message.blocks?.length ? message.blocks.map((block, index) => {
              switch (block.type) {
                case 'text': return <MarkdownRenderer key={index} content={block.content} />
                case 'thinking': return <details key={index}><summary>思考</summary><MarkdownRenderer content={block.content} /></details>
                case 'tool': return block.toolName === 'load_tools' ? null : (
                  <ToolTraceRow key={block.toolCallId} toolCallId={block.toolCallId} name={block.toolName}
                    args={block.arguments} status={block.status} result={block.result} permissionHandledByGroup />
                )
                case 'runtime_input':
                  if (block.inputKind === 'user_steering') {
                    return <Instruction key={block.submissionId} id={block.submissionId} text={block.content}
                      timestamp={message.timestamp} actor={block.actor} target={focusMessageId} images={block.imageRefs} />
                  }
                  if (block.inputKind === 'subagent_notification') {
                    return <SubagentReportRow key={block.notificationId} block={block} sessionId={childSessionId} />
                  }
                  return null
                case 'image': return <img key={index} src={block.dataUrl} alt={block.fileName} />
              }
            }) : <MarkdownRenderer content={message.content} />}
          </div>
        )
      })}
      {permission && <InlinePermissionBar request={permission} />}
      <SubagentDiffCard projection={projection} />
    </div>
  )
}
