import type { Session, SessionDetail } from '../../../../shared/session/types'
import { assertSessionDetail } from '../../../../shared/session/loadError'
import { mergeFocusedSessionMessages } from '../../../lib/focusedSessionRecovery'
import { foldLiveTurnIntoMessages } from './liveTurn'
import { commitMessageList } from './commitMessages'
import { restoreSessionMessages } from './restoreMessages'
import { getHydrationEpoch, isHydrationEpochCurrent } from './hydrationEpoch'
import type { ChatStoreApi } from './storeApi'

function upsertSessionSummary(sessions: Session[], detail: SessionDetail): Session[] {
  const current = sessions.find(session => session.id === detail.id)
  const title = detail.title ?? current?.title
  const pinned = current ? current.pinned : detail.pinned
  const base = {
    id: detail.id,
    workspaceRoot: detail.workspaceRoot,
    mode: detail.mode,
    permissionMode: detail.permissionMode,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    messageCount: detail.messageCount,
    ...(title !== undefined ? { title } : {}),
    ...(pinned ? { pinned: true as const } : {}),
    memoryOptOut: current?.memoryOptOut ?? detail.memoryOptOut,
    memorySnapshot: current?.memorySnapshot ?? detail.memorySnapshot
  }
  const nextSummary: Session = detail.kind === 'subagent'
    ? { ...base, kind: 'subagent', subagent: detail.subagent }
    : { ...base, kind: 'primary', ...(detail.isDraft ? { isDraft: true as const } : {}) }
  return [nextSummary, ...sessions.filter(session => session.id !== detail.id)]
}

/**
 * 轮次终态回 SessionStore 按 id 对账焦点会话消息：
 * 已持久化消息优先，正在生成的实时消息仍被保留。
 *
 * 对账前先把活跃回合（liveTurn）的未封存内容 fold 进对应消息，否则 merge 只能看到
 * messages 里的空壳，迟到的 load-session 会用旧持久化内容覆盖实时流式文本。
 */
export async function reconcileFocusedSession(api: ChatStoreApi, sessionId: string): Promise<void> {
  const epoch = getHydrationEpoch()
  const messageIdsAtRequest = new Set(api.getState().messages.map(message => message.id))
  const detail: SessionDetail = assertSessionDetail(await window.api.invoke('load-session', { sessionId }))
  if (api.getState().currentSessionId !== sessionId || !isHydrationEpochCurrent(epoch)) return

  const restored = restoreSessionMessages(detail.messages)
  api.setState(state => {
    if (state.currentSessionId !== sessionId || !isHydrationEpochCurrent(epoch)) return state
    // 乐观分支截断或历史窗口变化后，不用旧查询重新填回已移除的路径。
    if ([...messageIdsAtRequest].some(id => state.messageIndexById[id] === undefined)) return state
    const { messages: messagesForMerge, hasLive } = foldLiveTurnIntoMessages(
      state.messages,
      state.liveTurn
    )
    const messages = mergeFocusedSessionMessages(
      restored,
      messagesForMerge,
      state.currentGeneratingMessageId,
      null,
      new Set(messagesForMerge.filter(message => !messageIdsAtRequest.has(message.id)).map(message => message.id))
    )
    return {
      ...commitMessageList(state, { nextMessages: messages, skipWindowTrim: true }),
      sessions: upsertSessionSummary(state.sessions, detail),
      ...(hasLive ? { liveTurn: {} } : {})
    }
  })
}
