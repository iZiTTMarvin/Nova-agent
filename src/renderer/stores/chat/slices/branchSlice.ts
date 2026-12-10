import { selectSessionIsRunning, useRunStore } from '../../useRunStore'
import { slashRejectionText } from '../../../../shared/commands/slashRejection'
import type { IpcCommands } from '../../../../shared/ipc/types'
import type { ChatSliceCreator, BranchSliceState, EditResendOptions } from '../types'
import { clearRollbackErrorPatch, setRollbackErrorPatch } from '../internal'

export function resetBranchForkOnSessionSwitch(): Pick<BranchSliceState, 'branchForkInProgress'> {
  return { branchForkInProgress: false }
}

function formatUndoBeforeResendError(result: {
  restored: string[]
  failed: Array<{ filePath: string; error: string }>
}): string {
  const failedSummary = result.failed
    .map(item => (item.filePath ? `${item.filePath}（${item.error}）` : item.error))
    .join('；')
  if (result.restored.length > 0) {
    return `部分文件撤销失败，已中止重发。已撤销：${result.restored.join('、')}；失败：${failedSummary}`
  }
  return `文件撤销失败，已中止重发：${failedSummary}`
}

export const createBranchSlice: ChatSliceCreator<BranchSliceState> = (set, get) => {
  const canChange = (sessionId: string) => {
    const state = get()
    return state.currentSessionId === sessionId && !state.branchForkInProgress && !state.sendInFlight
      && !selectSessionIsRunning(useRunStore.getState(), sessionId)
  }

  const sendBranch = async (
    sessionId: string,
    branch: NonNullable<IpcCommands['send-message']['params']['branch']>,
    content: string,
    options?: EditResendOptions
  ) => {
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
      const undoMessageId = options?.undoTurnMessageId
      if (undoMessageId) {
        if (!get().messageDiffs[undoMessageId]) {
          await get().loadMessageDiffs(sessionId, undoMessageId, true)
          if (!isCurrent()) return false
        }
        const cache = get().messageDiffs[undoMessageId]
        const pendingFilePaths = cache
          ? cache.diffs
              .filter(diff => cache.reviews[diff.filePath] === undefined)
              .map(diff => diff.filePath)
          : []
        if (pendingFilePaths.length > 0) {
          const rejectResult = await get().rejectAllFiles(sessionId, undoMessageId, pendingFilePaths)
          if (!isCurrent()) return false
          if (rejectResult.failed.length > 0) {
            throw new Error(formatUndoBeforeResendError(rejectResult))
          }
        }
      }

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

    editResend: (sessionId, messageId, content, options) =>
      sendBranch(sessionId, { kind: 'edit', messageId }, content, options)
  }
}
