import type { SessionDetail } from '../../../../shared/session/types'
import { assertSessionDetail } from '../../../../shared/session/loadError'
import {
  mergeFocusedSessionMessages,
  restoreTurnDraftMessage
} from '../../../lib/focusedSessionRecovery'
import { selectSessionIsRunning, selectSessionSnapshot, useRunStore } from '../../useRunStore'
import {
  commitMessageList,
  foldLiveTurnIntoMessages,
  invalidateDiffGeneration,
  isHydrationEpochCurrent,
  nextHydrationEpoch,
  restoreSessionMessages
} from '../internal'
import type { ChatSliceCreator, ChatState, SessionHydrationState, WorkspaceSyncSliceState } from '../types'

interface WorkspaceSyncDependencies {
  buildSessionChangePatch: () => Partial<ChatState>
  buildMessageSequenceResetPatch: () => Partial<ChatState>
  onSessionDetailHydrated: (detail: SessionDetail) => void
}

export function initialWorkspaceSyncState(): Pick<WorkspaceSyncSliceState, 'lastMessagesRevision' | 'sessionHydration'> {
  return { lastMessagesRevision: 0, sessionHydration: { sessionId: null, status: 'idle', error: null } }
}

export function createWorkspaceSyncSlice(
  dependencies: WorkspaceSyncDependencies
): ChatSliceCreator<WorkspaceSyncSliceState> {
  return (set, get) => {
    const hydrateSession = async (targetSessionId: string | null, sessionChanged: boolean): Promise<void> => {
      invalidateDiffGeneration()

      const hydrationEpoch = nextHydrationEpoch()
      set({
        ...dependencies.buildMessageSequenceResetPatch(),
        sessionHydration: { sessionId: targetSessionId, status: targetSessionId ? 'loading' : 'idle', error: null }
      })

      if (sessionChanged && targetSessionId) {
        void import('../../../lib/agentEventGate').then(async ({ isDescendantSessionOf }) => {
          if (!isHydrationEpochCurrent(hydrationEpoch)) return
          await Promise.all(get().sessions
            .filter(session => isDescendantSessionOf(session.id, targetSessionId))
            .map(session => useRunStore.getState().pullSnapshot(session.id)))
        }).catch(err => console.error('[useChatStore] 子任务交互恢复失败:', err))
      }
      const messageIdsAtRequest = new Set(get().messages.map(message => message.id))
      const detailPromise = targetSessionId ? (async () => {
        const result = window.api.invoke('load-session', { sessionId: targetSessionId })
        if (!result || typeof result.then !== 'function') throw new Error('load-session 返回了非预期结果')
        return assertSessionDetail(await result)
      })() : null
      const snapshotPullPromise = sessionChanged && targetSessionId
        ? useRunStore.getState().pullSnapshot(targetSessionId)
        : null
      // 历史与快照并行读取，先登记拒绝观察，避免等待快照期间出现未处理拒绝。
      void detailPromise?.catch(() => undefined)
      void snapshotPullPromise?.catch(() => undefined)
      const { useWorkspaceStore } = await import('../../useWorkspaceStore')
      if (!isHydrationEpochCurrent(hydrationEpoch)) return
      if (!targetSessionId) {
        useWorkspaceStore.getState().setSessionLoading(false)
        return
      }
      if (sessionChanged) {
        useWorkspaceStore.getState().setSessionLoading(true)
      }
      try {
        if (snapshotPullPromise) {
          await snapshotPullPromise
        }
        if (
          !isHydrationEpochCurrent(hydrationEpoch) ||
          get().currentSessionId !== targetSessionId
        ) {
          return
        }

        const snapshot = selectSessionSnapshot(useRunStore.getState(), targetSessionId)
        const targetRunning = selectSessionIsRunning(useRunStore.getState(), targetSessionId)
        const draft = targetRunning && snapshot
          ? restoreTurnDraftMessage(targetSessionId, snapshot)
          : null

        if (sessionChanged) {
          set(state => {
            if (
              !isHydrationEpochCurrent(hydrationEpoch) ||
              state.currentSessionId !== targetSessionId
            ) {
              return state
            }
            const { messages: liveFolded, hasLive } = foldLiveTurnIntoMessages(
              state.messages,
              state.liveTurn
            )
            const messages = mergeFocusedSessionMessages(
              [],
              liveFolded,
              targetRunning ? snapshot?.messageId ?? null : null,
              draft,
              new Set(liveFolded.filter(message => !messageIdsAtRequest.has(message.id)).map(message => message.id))
            )
            const nextGeneratingMessageId = targetRunning ? snapshot?.messageId || null : null
            const nextActiveAgentSessionId = targetRunning ? targetSessionId : null
            if (
              !hasLive &&
              messages.length === 0 &&
              state.messages.length === 0 &&
              state.currentGeneratingMessageId === nextGeneratingMessageId &&
              state.activeAgentSessionId === nextActiveAgentSessionId
            ) {
              return state
            }
            return {
              ...commitMessageList(state, { nextMessages: messages, skipWindowTrim: true }),
              currentGeneratingMessageId: nextGeneratingMessageId,
              activeAgentSessionId: nextActiveAgentSessionId,
              ...(hasLive ? { liveTurn: {} } : {})
            }
          })
        }

        const detail = await detailPromise
        if (!detail) return
        if (
          !isHydrationEpochCurrent(hydrationEpoch) ||
          get().currentSessionId !== targetSessionId
        ) {
          return
        }
        const restored = restoreSessionMessages(detail.messages)
        dependencies.onSessionDetailHydrated(detail)
        set(state => {
          if (
            !isHydrationEpochCurrent(hydrationEpoch) ||
            state.currentSessionId !== targetSessionId
          ) {
            return state
          }
          const { messages: liveFolded, hasLive } = foldLiveTurnIntoMessages(
            state.messages,
            state.liveTurn
          )
          const currentSnapshot = selectSessionSnapshot(useRunStore.getState(), targetSessionId)
          const currentRunning = selectSessionIsRunning(useRunStore.getState(), targetSessionId)
          const messages = mergeFocusedSessionMessages(
            restored,
            liveFolded,
            currentRunning ? currentSnapshot?.messageId ?? state.currentGeneratingMessageId : null,
            currentRunning && currentSnapshot ? restoreTurnDraftMessage(targetSessionId, currentSnapshot) : null,
            new Set(liveFolded.filter(message => !messageIdsAtRequest.has(message.id)).map(message => message.id))
          )
          const hydration: SessionHydrationState = { sessionId: targetSessionId, status: 'ready', error: null }
          return {
            ...commitMessageList(state, { nextMessages: messages, skipWindowTrim: true }),
            hasMoreMessagesAbove: detail.hasMoreMessagesAbove ?? false,
            oldestLoadedMessageId: messages[0]?.id ?? null,
            isLoadingOlderMessages: false,
            suspendHeadTrim: false,
            sessionHydration: hydration,
            ...(hasLive ? { liveTurn: {} } : {})
          }
        })

      } catch (err) {
        console.error('[useChatStore] syncFromWorkspace 加载会话消息失败:', err)
        // 过期 epoch 的失败不能改写新会话的状态
        if (isHydrationEpochCurrent(hydrationEpoch) && get().currentSessionId === targetSessionId) {
          set({
            sessionHydration: {
              sessionId: targetSessionId,
              status: 'error',
              error: err instanceof Error ? err.message : String(err)
            }
          })
        }
      } finally {
        if (isHydrationEpochCurrent(hydrationEpoch)) {
          useWorkspaceStore.getState().setSessionLoading(false)
        }
      }
    }

    return {
      ...initialWorkspaceSyncState(),

      syncFromWorkspace: (next) => {
        const prev = get()
        const sessionChanged = prev.currentSessionId !== next.currentSessionId
        // revision 是同一会话切换 active path 的权威信号，必须触发重新水合。
        const revisionChanged = next.messagesRevision !== prev.lastMessagesRevision

        const patch: Partial<ChatState> = {
          sessions: next.availableSessions,
          currentSessionId: next.currentSessionId,
          lastMessagesRevision: next.messagesRevision
        }

        // 目标会话的运行态与草稿由 snapshot-first 水合恢复，不能沿用旧会话投影。
        if (sessionChanged) {
          Object.assign(patch, dependencies.buildSessionChangePatch())
        }
        set(patch)
        useRunStore.getState().selectSession(next.currentSessionId)

        if (!sessionChanged && !revisionChanged) return

        void hydrateSession(next.currentSessionId, sessionChanged)
      },

      retrySessionHydration: async () => {
        const { currentSessionId, sessionHydration } = get()
        if (!currentSessionId || sessionHydration.sessionId !== currentSessionId || sessionHydration.status !== 'error') return
        await hydrateSession(currentSessionId, true)
      }
    }
  }
}
