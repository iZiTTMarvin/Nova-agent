import { selectSessionIsRunning, useRunStore } from '../../useRunStore'
import type { MessageBlock } from '../../../../shared/session/types'
import { assertSessionDetail } from '../../../../shared/session/loadError'
import type { ExtendedMessage } from '../types'
import { commitMessageList } from '../internal'
import { slashRejectionText } from '../../../../shared/commands/slashRejection'
import type { IpcCommands } from '../../../../shared/ipc/types'
import type { ChatSliceCreator, ChatState, SendMessageResult, SendSliceState } from '../types'

function getSendBlockReason(state: ChatState): string | null {
  if (state.sessionHydration.sessionId === state.currentSessionId && state.sessionHydration.status === 'error') {
    return '请先重新读取当前会话'
  }
  if (state.branchForkInProgress) return '正在切换对话分支，请稍后再试'
  if (state.sendInFlight || selectSessionIsRunning(useRunStore.getState(), state.currentSessionId)) {
    return '会话正在运行，请稍后再试'
  }
  return null
}

export function initialSendState(): Pick<SendSliceState, 'sendInFlight' | 'sendRequestId'> {
  return { sendInFlight: false, sendRequestId: null }
}

/**
 * 切会话时清除当前发送请求的投影。
 */
export function resetSendOnSessionSwitch(): Pick<SendSliceState, 'sendInFlight' | 'sendRequestId'> {
  return initialSendState()
}

export const createSendSlice: ChatSliceCreator<SendSliceState> = (set, get) => ({
  ...initialSendState(),

  sendMessage: async (content, images, options): Promise<SendMessageResult> => {
    const { currentSessionId } = get()
    const blocked = getSendBlockReason(get())
    if (blocked) return { status: 'rejected', reason: blocked }

    // project 路径统一从 workspace store 读取（单一事实源）
    const { useWorkspaceStore } = await import('../../useWorkspaceStore')
    const currentProject = useWorkspaceStore.getState().currentProjectPath
    if (!currentProject) return { status: 'rejected', reason: '请先选择工作区' }
    const latest = get()
    const reason = latest.currentSessionId !== currentSessionId ? '会话已切换' : getSendBlockReason(latest)
    if (reason) return { status: 'rejected', reason }

    const activeSessionId = currentSessionId || 'session_default'
    const requestId = crypto.randomUUID()
    const isCurrentRequest = () => get().sendRequestId === requestId && get().currentSessionId === currentSessionId

    // 构建用户消息 blocks（含图片 ImageBlock）
    const blocks: MessageBlock[] = []
    if (content.trim()) {
      blocks.push({ type: 'text', content })
    }
    if (images && images.length > 0) {
      for (const img of images) {
        blocks.push({
          type: 'image',
          fileName: img.fileName,
          dataUrl: img.dataUrl,
          mimeType: img.mimeType
        })
      }
    }

    // 1. 创建并追加用户消息
    const userMsg: ExtendedMessage = {
      id: 'msg_' + Date.now() + '_user',
      sessionId: activeSessionId,
      role: 'user',
      content,
      blocks: blocks.length > 0 ? blocks : undefined,
      timestamp: Date.now(),
      _revision: 0
    }

    set(state => {
      const nextMessages = [...state.messages, userMsg]
      return {
        ...commitMessageList(state, {
          nextMessages,
          nextIndex: { ...state.messageIndexById, [userMsg.id]: nextMessages.length - 1 }
        }),
        sendInFlight: true,
        sendRequestId: requestId,
        activeAgentSessionId: activeSessionId
      }
    })

    options?.onAccepted?.()
    const removeOptimisticMessage = (clearAgent: boolean) => set(state => ({
      ...commitMessageList(state, {
        nextMessages: state.messages.filter(message => message.id !== userMsg.id),
        skipWindowTrim: true
      }),
      sendInFlight: false,
      ...(clearAgent ? { activeAgentSessionId: null } : {})
    }))
    const reject = async (reason: string): Promise<SendMessageResult> => {
      if (isCurrentRequest()) {
        removeOptimisticMessage(true)
        options?.onRejected?.(content)
        await get().handleError('msg_err_' + Date.now(), reason, { skipReconcile: true })
      }
      return { status: 'rejected', reason }
    }
    const submit = () => window.api.invoke('send-message', {
      sessionId: activeSessionId,
      content,
      userMessageId: userMsg.id,
      ...(options?.mode ? { mode: options.mode } : {}),
      images: images?.map(img => ({
        fileName: img.fileName,
        data: img.dataUrl,
        mimeType: img.mimeType
      }))
    })
    try {
      let result: IpcCommands['send-message']['result']
      try {
        result = await submit()
      } catch (error) {
        if (!isCurrentRequest()) return { status: 'unknown' }
        const reason = error instanceof Error ? error.message : String(error)
        const selected = get().sessions.find(session => session.id === activeSessionId)
        if (selected?.kind === 'primary' && selected.isDraft) {
          try {
            const detail = assertSessionDetail(await window.api.invoke('load-session', { sessionId: activeSessionId }))
            // 主进程仍持有草稿时，首条消息未落盘。
            if (detail.kind === 'primary' && detail.isDraft) return await reject(reason)
          } catch (reloadError) {
            console.error('[sendMessage] 首发提交状态读取失败:', reloadError)
          }
        }
        if (isCurrentRequest()) {
          set({ sendInFlight: false, activeAgentSessionId: null })
          await get().handleError('msg_err_' + Date.now(), reason)
        }
        return { status: 'unknown' }
      }
      if (!result.accepted) {
        return await reject('queueError' in result ? result.queueError : slashRejectionText(result.rejection))
      }
      if (result.queued) {
        if (isCurrentRequest()) removeOptimisticMessage(false)
        return { status: 'queued' }
      }
      if (isCurrentRequest()) {
        set({ sendInFlight: false, ...(result.completion ? { activeAgentSessionId: null } : {}) })
      }
      return { status: 'sent' }
    } finally {
      if (isCurrentRequest()) set({ sendRequestId: null })
    }
  }
})
