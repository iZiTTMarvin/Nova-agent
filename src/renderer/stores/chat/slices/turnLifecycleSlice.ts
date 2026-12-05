import {
  appendTerminalErrorToBlocks,
  formatTerminalErrorMessage
} from '../../../../shared/session/terminalErrorBlocks'
import { USER_CANCELLED_TOOL_RESULT } from '../../../../shared/session/toolCancellation'
import { markThinkingEndedForMessage } from '../../../lib/thinkingTimingMemory'
import type { ChatState, ExtendedMessage, RendererToolBlock } from '../types'
import {
  appendLiveBlock,
  bumpRevision,
  commitMessageList,
  emptyStreamTransientState,
  getHydrationEpoch,
  isHydrationEpochCurrent,
  omitRecoveryFieldsForMessage,
  reconcileFocusedSession,
  removeLiveTurnEntry
} from '../internal'
import type { ChatSliceCreator, TurnLifecycleSliceState } from '../types'

/** resume/steering 会复用 messageId，终态封存只能看当前是否仍在生成。 */
function isActiveTurn(
  state: Pick<ChatState, 'currentGeneratingMessageId' | 'liveTurn'>,
  messageId: string
): boolean {
  return state.currentGeneratingMessageId === messageId || state.liveTurn[messageId] !== undefined
}

function cancelToolBlock(block: RendererToolBlock): RendererToolBlock {
  const nestedActivities = block.nestedActivities?.map(activity =>
    activity.status === 'running'
      ? { ...activity, status: 'error' as const }
      : activity
  )
  const nestedChanged = nestedActivities?.some((activity, index) =>
    activity !== block.nestedActivities?.[index]
  ) === true
  if (block.status !== 'running' && !nestedChanged) return block

  const { argumentsRaw: _drop, ...restBlock } = block
  return {
    ...restBlock,
    ...(block.status === 'running'
      ? { status: 'error' as const, result: USER_CANCELLED_TOOL_RESULT }
      : {}),
    ...(nestedActivities ? { nestedActivities } : {})
  }
}

export function initialTurnLifecycleState(): Pick<
  TurnLifecycleSliceState,
  'currentGeneratingMessageId' | 'activeAgentSessionId'
> {
  return {
    currentGeneratingMessageId: null,
    activeAgentSessionId: null
  }
}

/**
 * 切会话时清零轮次运行态。目标会话是否运行中由 snapshot-first 水合重新判定，
 * 禁止沿用旧会话的运行态投影。
 */
export function resetTurnLifecycleOnSessionSwitch(): Pick<
  TurnLifecycleSliceState,
  'currentGeneratingMessageId' | 'activeAgentSessionId'
> {
  return initialTurnLifecycleState()
}

export const createTurnLifecycleSlice: ChatSliceCreator<TurnLifecycleSliceState> = (set, get) => ({
  ...initialTurnLifecycleState(),

  handleRunActive: snapshot => {
    const currentGeneratingMessageId = snapshot.messageId || null
    const state = get()
    if (
      state.sendInFlight === false &&
      state.currentGeneratingMessageId === currentGeneratingMessageId &&
      state.activeAgentSessionId === snapshot.sessionId
    ) {
      return
    }
    set({ sendInFlight: false, currentGeneratingMessageId, activeAgentSessionId: snapshot.sessionId })
  },

  handleRunTerminal: async snapshot => {
    if (get().currentSessionId !== snapshot.sessionId) return
    set(state => ({
      sendInFlight: false,
      branchForkInProgress: false,
      ...(!snapshot.messageId && state.activeAgentSessionId === snapshot.sessionId
        ? { currentGeneratingMessageId: null, activeAgentSessionId: null }
        : {})
    }))
    const messageId = snapshot.messageId
    if (!messageId) return
    const isLocalPersistenceInterruption =
      snapshot.status === 'interrupted' &&
      Boolean(snapshot.terminalReason?.startsWith('LocalPersistenceError:'))
    await (snapshot.status === 'failed' || isLocalPersistenceInterruption
      ? get().handleError(messageId, snapshot.terminalReason ?? '执行失败')
      : get().handleMessageEnd(messageId, snapshot.status === 'cancelled' || snapshot.status === 'interrupted'))
  },

  handleMessageEnd: async (messageId: string, interrupted?: boolean) => {
    if (!isActiveTurn(get(), messageId)) return
    const epoch = getHydrationEpoch()
    let sealed = false
    set(state => {
      if (!isActiveTurn(state, messageId)) return state
      sealed = true
      const nextMessages = state.messages.slice()
      const idx = state.messageIndexById[messageId]
      // 轮次终态前先回收未封存的活跃文本/思考，避免内容停留在活跃回合里。
      const live = state.liveTurn[messageId]
      const endedThinkingMs =
        live?.type === 'thinking' ? markThinkingEndedForMessage(messageId) : null
      if (idx !== undefined && nextMessages[idx]) {
        let base = live ? appendLiveBlock(nextMessages[idx]!, live) : nextMessages[idx]!
        if (endedThinkingMs != null && base.blocks && base.blocks.length > 0) {
          const blocks = [...base.blocks]
          for (let i = blocks.length - 1; i >= 0; i--) {
            const block = blocks[i]
            if (block.type !== 'thinking') continue
            if (block.durationMs == null) {
              blocks[i] = { ...block, durationMs: endedThinkingMs }
              base = { ...base, blocks }
            }
            break
          }
        }
        const settledBlocks = base.blocks?.filter(
          b => !(b.type === 'compaction' && b.status !== 'completed')
        )
        if (interrupted) {
          // 取消中断结束时，把该消息的 running tool 块标记为 error
          // 并清空 argumentsRaw、附上 "用户取消执行" 结果。同时标记消息 interrupted。
          const blocks = settledBlocks?.map(b => {
            return b.type === 'tool' ? cancelToolBlock(b as RendererToolBlock) : b
          })
          const toolCalls = base.toolCalls?.map(tc => {
            if (tc.status === 'running') {
              const { argumentsRaw: _tcDrop, ...restTc } = tc
              return { ...restTc, status: 'error' as const, result: USER_CANCELLED_TOOL_RESULT }
            }
            return tc
          })
          nextMessages[idx] = bumpRevision({
            ...base,
            interrupted: true,
            blocks,
            toolCalls,
            turnStartedAt: base.turnStartedAt ?? base.timestamp,
            turnEndedAt: Date.now()
          })
        } else {
          nextMessages[idx] = bumpRevision({
            ...base,
            ...(settledBlocks !== undefined ? { blocks: settledBlocks } : {}),
            turnEndedAt: Date.now()
          })
        }
      }
      const patch: Partial<ChatState> = {
        ...commitMessageList(state, { nextMessages, nextIndex: state.messageIndexById, skipWindowTrim: true }),
        ...(state.currentGeneratingMessageId === messageId ? {
          currentGeneratingMessageId: null,
          activeAgentSessionId: null
        } : {}),
        ...omitRecoveryFieldsForMessage(state, messageId),
        // 中断时清空所有流式工具参数累积
        ...(interrupted ? emptyStreamTransientState() : {})
      }
      if (live) patch.liveTurn = removeLiveTurnEntry(state.liveTurn, messageId)
      return patch
    })
    if (!sealed) return

    // 后台启动的回复可能缺少早期流式片段；终态始终回到 SessionStore
    // 做按 id 对账。已持久化消息优先，下一轮刚产生的实时消息仍会被保留。
    const sessionIdAtEnd = get().currentSessionId
    if (sessionIdAtEnd) {
      try {
        await reconcileFocusedSession({ getState: get, setState: set }, sessionIdAtEnd)
      } catch (err) {
        console.error('[useChatStore] message_end 终态消息对账失败:', err)
      }
    }

    if (get().currentSessionId !== sessionIdAtEnd || !isHydrationEpochCurrent(epoch)) return

    // 更新当前会话的消息数属性，并自动加载 diff
    const { currentSessionId, sessions, messages } = get()
    if (currentSessionId) {
      // 终态加载是权威结果：force 绕过缓存守卫，空结果也要提交以清掉 live 占位
      get().loadMessageDiffs(currentSessionId, messageId, true)
      set({
        sessions: sessions.map(s =>
          s.id === currentSessionId ? { ...s, messageCount: messages.length, updatedAt: Date.now() } : s
        )
      })
    }
  },

  handleError: async (messageId: string, error: string, opts?: { skipReconcile?: boolean }) => {
    const epoch = getHydrationEpoch()
    const displayError = formatTerminalErrorMessage(error)
    const { currentSessionId } = get()
    const activeSessionId = currentSessionId || 'session_default'
    let applied = false

    set(state => {
      const idx = state.messageIndexById[messageId]
      if (!isActiveTurn(state, messageId) && idx !== undefined) return state
      applied = true
      const live = state.liveTurn[messageId]
      // 无条件清空与按会话判断等价：error 事件经 gateAgentEvent 只放行当前会话
      const commonFields = {
        ...(state.currentGeneratingMessageId === messageId ? {
          currentGeneratingMessageId: null,
          activeAgentSessionId: null
        } : {}),
        // error 路径不发射 message-end，此处同步清理恢复状态，避免残留
        ...omitRecoveryFieldsForMessage(state, messageId)
      }
      const livePatch: Partial<ChatState> = live
        ? { liveTurn: removeLiveTurnEntry(state.liveTurn, messageId) }
        : {}

      if (idx !== undefined && state.messages[idx]) {
        // 消息已存在：先把未封存的活跃文本/思考回收，再附加错误标记与文案。
        // 禁止清空 blocks（否则用户看到「保护把正常回复弄没了」）。
        const prev0 = state.messages[idx]!
        const prev = live ? appendLiveBlock(prev0, live) : prev0
        const settledBlocks = prev.blocks?.filter(
          block => !(block.type === 'compaction' && block.status !== 'completed')
        )
        const hasBlocks = !!(settledBlocks && settledBlocks.length > 0)
        const nextBlocks = hasBlocks
          ? appendTerminalErrorToBlocks(settledBlocks!, error)
          : settledBlocks
        const nextMessages = state.messages.slice()
        nextMessages[idx] = bumpRevision({
          ...prev,
          // 无 blocks 时用错误文案；有 blocks 时保留原 content，由 blocks 渲染
          content: hasBlocks ? prev.content || '' : displayError,
          isError: true,
          interrupted: true,
          thinking: prev.thinking,
          blocks: nextBlocks,
          toolCalls: prev.toolCalls,
          turnEndedAt: Date.now()
        })
        return {
          ...commitMessageList(state, { nextMessages, nextIndex: state.messageIndexById, skipWindowTrim: true }),
          ...commonFields,
          ...livePatch
        }
      }

      // 罕见 fallback：error 在 message_start 之前到达，此时列表里还没有这条消息，
      // 才走追加路径（保持 messageIndexById 一致性）
      const now = Date.now()
      const errorMsg: ExtendedMessage = {
        id: messageId,
        sessionId: activeSessionId,
        role: 'assistant',
        content: displayError,
        isError: true,
        timestamp: now,
        turnStartedAt: now,
        turnEndedAt: now,
        _revision: 0
      }
      const nextMessages = [...state.messages, errorMsg]
      return {
        ...commitMessageList(state, {
          nextMessages,
          nextIndex: { ...state.messageIndexById, [messageId]: nextMessages.length - 1 },
          skipWindowTrim: true
        }),
        ...commonFields,
        ...livePatch
      }
    })
    if (!applied) return

    if (currentSessionId && !opts?.skipReconcile) {
      try {
        await reconcileFocusedSession({ getState: get, setState: set }, currentSessionId)
      } catch (reloadError) {
        console.error('[useChatStore] error 终态消息对账失败:', reloadError)
      }
    }

    if (get().currentSessionId !== currentSessionId || !isHydrationEpochCurrent(epoch)) return
    if (currentSessionId) {
      get().loadMessageDiffs(currentSessionId, messageId, true)
    }
  }
})
