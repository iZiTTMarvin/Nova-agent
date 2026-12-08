import { useEffect, useMemo } from 'react'
import { useChatStore } from '../../stores/useChatStore'
import type { ExtendedMessage } from '../../stores/types'
import { buildStatusDiffTurns } from './statusModel'

const READ_ONLY_TOOLS = new Set<string>([
  'read', 'grep', 'glob', 'code_context', 'web_search', 'web_fetch',
  'memory_search', 'memory_read', 'memory_manage', 'history_read', 'archive_read',
  'subagent_read', 'task_wait', 'agent_list', 'model_list', 'load_tools',
  'learning_context', 'learning_assess', 'learning_checkpoint', 'present_evidence',
  'todo_write', 'switch_mode',
  'browser_open', 'browser_observe', 'browser_act', 'browser_capture', 'browser_close'
])

/** 预拉上限与 diffState 缓存容量一致，避免超出容量把最新轮次反向挤出 */
const MAX_PREFETCH_MESSAGE_DIFFS = 64

/** 纯文本或仅含只读工具的助手消息不会产生文件 checkpoint，跳过无效的 get-message-diffs IPC。 */
function mayHaveFileChanges(message: ExtendedMessage): boolean {
  const blocks = message.blocks
  const toolCalls = message.toolCalls
  if ((!blocks || blocks.length === 0) && (!toolCalls || toolCalls.length === 0)) {
    return false
  }
  if (blocks && blocks.length > 0) {
    let sawTool = false
    for (const block of blocks) {
      if (block.type !== 'tool') continue
      sawTool = true
      if (!READ_ONLY_TOOLS.has(block.toolName)) return true
    }
    if (sawTool) return false
  }
  if (toolCalls && toolCalls.length > 0) {
    for (const tc of toolCalls) {
      if (!READ_ONLY_TOOLS.has(tc.name)) return true
    }
    return false
  }
  return false
}

/** 拉取会话内各轮 diff 缓存并派生轮次列表；入口行净改动数字由 useSessionNetChanges 负责。 */
export function useSessionChanges(sessionId: string) {
  const messages = useChatStore(state => state.messages)
  const caches = useChatStore(state => state.messageDiffs)
  const placeholders = useChatStore(state => state.loadingDiffPlaceholders)
  const currentGeneratingMessageId = useChatStore(state => state.currentGeneratingMessageId)

  const messageIdsKey = useMemo(() => {
    const ids: string[] = []
    for (const message of messages) {
      if (
        message.sessionId === sessionId &&
        message.role === 'assistant' &&
        message.id !== currentGeneratingMessageId &&
        mayHaveFileChanges(message)
      ) {
        ids.push(message.id)
      }
    }
    return ids.join('\0')
  }, [messages, sessionId, currentGeneratingMessageId])

  useEffect(() => {
    if (!messageIdsKey) return
    const { messageDiffs, loadingDiffs, loadMessageDiffs } = useChatStore.getState()
    const allIds = messageIdsKey.split('\0')
    const ids = allIds.length > MAX_PREFETCH_MESSAGE_DIFFS
      ? allIds.slice(-MAX_PREFETCH_MESSAGE_DIFFS)
      : allIds
    // 由旧到新写入 LRU，保证最新轮次落在尾部不被较早轮次反挤出
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!
      if (!messageDiffs[id] && !loadingDiffs.has(id)) {
        void loadMessageDiffs(sessionId, id)
      }
    }
  }, [messageIdsKey, sessionId])

  const turns = useMemo(() => buildStatusDiffTurns(messages, sessionId, caches, placeholders), [messages, sessionId, caches, placeholders])
  return { turns, messages }
}
