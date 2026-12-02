import { useEffect, useMemo } from 'react'
import { shallow } from 'zustand/shallow'
import { useChatStore } from '../../stores/useChatStore'
import { buildStatusDiffTurns } from './statusModel'

/** 拉取会话内各轮 diff 缓存并派生轮次列表；入口行净改动数字由 useSessionNetChanges 负责。 */
export function useSessionChanges(sessionId: string) {
  const messages = useChatStore(state => state.messages)
  const caches = useChatStore(state => state.messageDiffs)
  const placeholders = useChatStore(state => state.loadingDiffPlaceholders)
  const messageIds = useChatStore(state => state.messages
    .filter(message => message.sessionId === sessionId && message.role === 'assistant' && message.id !== state.currentGeneratingMessageId)
    .map(message => message.id), shallow)

  useEffect(() => {
    let active = true
    void (async () => {
      const reversedIds = [...messageIds].reverse()
      // 同一轮仍走 diffSlice 的缓存与 generation fence；并发拉取本页消息 diff，避免逐条串行 IPC 阻塞会话打开后响应。
      await Promise.all(
        reversedIds.map(async (messageId) => {
          if (!active || useChatStore.getState().currentSessionId !== sessionId) return
          await useChatStore.getState().loadMessageDiffs(sessionId, messageId)
        })
      )
    })()
    return () => { active = false }
  }, [messageIds, sessionId])

  const turns = useMemo(() => buildStatusDiffTurns(messages, sessionId, caches, placeholders), [messages, sessionId, caches, placeholders])
  return { turns }
}
