import { useEffect, useMemo, useState } from 'react'
import type { Message } from '../../../shared/session'
import type { RunSnapshot } from '../../../shared/run/types'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import type { ExtendedMessage } from '../../stores/types'
import { useRunStore } from '../../stores/useRunStore'
import { isSubagentActive } from '../subagents/projection'

export type SubagentTranscriptLoadState = 'loading' | 'ready' | 'error'

export interface SubagentTranscriptState {
  messages: ExtendedMessage[]
  liveMessageId: string | null
  loadState: SubagentTranscriptLoadState
}

function toExtendedMessage(message: Message): ExtendedMessage {
  return {
    id: message.id,
    sessionId: message.sessionId,
    role: message.role,
    content: message.content,
    ...(message.internalSource ? { internalSource: message.internalSource } : {}),
    ...(message.toolCalls
      ? {
          toolCalls: message.toolCalls.map(toolCall => ({
            ...toolCall,
            status: 'success' as const
          }))
        }
      : {}),
    timestamp: message.timestamp,
    ...(message.blocks ? { blocks: message.blocks } : {}),
    ...(message.interrupted ? { interrupted: message.interrupted } : {}),
    ...(message.branch ? { branch: message.branch } : {}),
    ...(message.turnStartedAt !== undefined ? { turnStartedAt: message.turnStartedAt } : {}),
    ...(message.turnEndedAt !== undefined ? { turnEndedAt: message.turnEndedAt } : {})
  }
}

/**
 * 加载子代理持久化分页历史，并将活跃 run 的实时 turnDraft 投影合并为统一的
 * ExtendedMessage 列表；同一 messageId 的实时草稿替换持久化快照。
 */
export function useSubagentTranscript(
  projection: SubagentActivityProjection
): SubagentTranscriptState {
  const { childSessionId, childRunId } = projection
  const active = isSubagentActive(projection.status)
  const terminal = !active
  const [history, setHistory] = useState<ExtendedMessage[]>()
  const [loadError, setLoadError] = useState(false)
  const [initial, setInitial] = useState<RunSnapshot | null>(null)
  const live = useRunStore(state => state.snapshotsByRunId[childRunId])

  useEffect(() => {
    let current = true
    setLoadError(false)
    void (async () => {
      try {
        const result = await window.api.invoke('run:get-snapshot', {
          sessionId: childSessionId,
          runId: childRunId
        })
        if (!current) return
        setInitial(result?.snapshot ?? null)
        const collected: Message[] = []
        let beforeId: string | undefined
        for (;;) {
          const page = await window.api.invoke('load-session-messages', {
            sessionId: childSessionId,
            limit: 400,
            beforeId
          })
          if (!current) return
          collected.unshift(...page.messages)
          if (!page.hasMore || !page.messages.length) break
          beforeId = page.messages[0].id
        }
        setHistory(collected.map(toExtendedMessage))
      } catch {
        if (current) setLoadError(true)
      }
    })()
    return () => {
      current = false
    }
  }, [childSessionId, childRunId, terminal])

  const snapshot =
    live && live.sequence >= (initial?.runId === childRunId ? initial.sequence : 0)
      ? live
      : initial?.runId === childRunId
        ? initial
        : undefined
  const draft = snapshot?.turnDraft

  const messages = useMemo<ExtendedMessage[]>(() => {
    const base = history ?? []
    if (!draft) return base

    const existingIndex = base.findIndex(message => message.id === draft.messageId)
    const existing = existingIndex >= 0 ? base[existingIndex] : undefined
    // 终态草稿已落盘且历史已含该消息时，保留持久化记录上的完整时长与中断标记。
    if (!active && draft.finalized && existing) {
      return base
    }

    const turnStartedAt = snapshot?.turnStartedAt ?? existing?.turnStartedAt
    const draftMessage: ExtendedMessage = {
      id: draft.messageId,
      sessionId: childSessionId,
      role: 'assistant',
      content: '',
      blocks: draft.blocks,
      timestamp: draft.updatedAt,
      ...(turnStartedAt !== undefined ? { turnStartedAt } : {})
    }

    if (existingIndex >= 0) {
      const next = base.slice()
      next[existingIndex] = draftMessage
      return next
    }
    return [...base, draftMessage]
  }, [active, childSessionId, draft, history, snapshot?.turnStartedAt])

  const liveMessageId = active && draft ? draft.messageId : null
  const loadState: SubagentTranscriptLoadState = loadError
    ? 'error'
    : history === undefined
      ? 'loading'
      : 'ready'

  return { messages, liveMessageId, loadState }
}
