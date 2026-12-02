import { selectSessionIsRunning, useRunStore } from '../../useRunStore'
import { slashRejectionText } from '../../../../shared/commands/slashRejection'
import type { IpcCommands } from '../../../../shared/ipc/types'
import type { ChatSliceCreator, BranchSliceState } from '../types'
import { clearRollbackErrorPatch, setRollbackErrorPatch } from '../internal'

export function resetBranchForkOnSessionSwitch(): Pick<BranchSliceState, 'branchForkInProgress'> {
  return { branchForkInProgress: false }
}

export const createBranchSlice: ChatSliceCreator<BranchSliceState> = (set, get) => {
  const canChange = (sessionId: string) => {
    const state = get()
    return state.currentSessionId === sessionId && !state.branchForkInProgress && !state.sendInFlight
      && !selectSessionIsRunning(useRunStore.getState(), sessionId)
  }

  const sendBranch = async (sessionId: string, branch: NonNullable<IpcCommands['send-message']['params']['branch']>, content: string) => {
    if (!canChange(sessionId)) return false
    const requestId = crypto.randomUUID()
    const isCurrent = () => get().currentSessionId === sessionId && get().sendRequestId === requestId
    set(state => ({
      ...clearRollbackErrorPatch(state, branch.messageId),
      branchForkInProgress: true,
      sendInFlight: true,
      sendRequestId: requestId
    }))
    try {
      const result = await window.api.invoke('send-message', { sessionId, branch, content })
      if (!result.accepted) throw new Error('queueError' in result ? result.queueError : slashRejectionText(result.rejection))
      return true
    } catch (error) {
      if (isCurrent()) set(state => setRollbackErrorPatch(state, branch.messageId, error instanceof Error ? error.message : String(error)))
      return false
    } finally {
      if (isCurrent()) set({ branchForkInProgress: false, sendInFlight: false, sendRequestId: null })
    }
  }

  return {
    ...resetBranchForkOnSessionSwitch(),

    regenerateAssistant: async (sessionId, messageId) => {
      await sendBranch(sessionId, { kind: 'regenerate', messageId }, '')
    },

    switchBranch: async (sessionId, targetMessageId) => {
      if (!canChange(sessionId)) return
      try {
        const { useWorkspaceStore } = await import('../../useWorkspaceStore')
        await useWorkspaceStore.getState().switchBranch(sessionId, targetMessageId)
        await useRunStore.getState().pullSnapshot(sessionId)
        if (get().currentSessionId === sessionId) set(state => clearRollbackErrorPatch(state, targetMessageId))
      } catch (error) {
        if (get().currentSessionId === sessionId) {
          set(state => setRollbackErrorPatch(state, targetMessageId, error instanceof Error ? error.message : String(error)))
        }
      }
    },

    editResend: (sessionId, messageId, content) => sendBranch(sessionId, { kind: 'edit', messageId }, content)
  }
}
