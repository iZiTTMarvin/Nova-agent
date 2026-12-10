import type { IpcCommands } from '../../shared/ipc/types'
import { create } from 'zustand'
import type { PermissionDecision } from '../../shared/permissions/types'
import type { PendingPermissionRequest } from './types'
import type { AskQuestionRequest, AskQuestionAnswer } from '../../shared/askQuestion/types'

export interface AgentState {
  pendingPermissionRequest: PendingPermissionRequest | null
  /** 当前会话树内所有并存的待审批权限请求（父优先，后代按创建顺序） */
  pendingPermissionRequests: PendingPermissionRequest[]
  isSubmittingPermission: boolean
  permissionError: string | null
  submittingPermissionIds: Record<string, boolean>
  permissionErrorById: Record<string, string>
  pendingAskQuestion: AskQuestionRequest | null
  isSubmittingAskQuestion: boolean
  askQuestionError: string | null
  resumeTurn: (command: IpcCommands['resume-turn']['params']) => Promise<IpcCommands['resume-turn']['result']>
  cancelExecution: (runId?: string) => Promise<void>
  handlePermissionRequest: (request: PendingPermissionRequest) => void
  syncPermissionRequests: (requests: PendingPermissionRequest[]) => void
  setPermissionError: (requestOrId: PendingPermissionRequest | string, message: string | null) => void
  respondPermissionRequest: (decision: PermissionDecision, targetRequest?: PendingPermissionRequest) => Promise<void>
  handleAskQuestionRequest: (request: AskQuestionRequest) => void
  respondAskQuestion: (answers: AskQuestionAnswer[]) => Promise<void>
  dismissAskQuestion: () => Promise<void>
  resetAgentRuntime: () => void
}

function newCommandId(): string {
  return `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

export function permissionInteractionKey(request: PendingPermissionRequest): string {
  return request.interactionId ?? request.requestId
}

function sameInteraction(
  a: PendingPermissionRequest | AskQuestionRequest | null,
  b: PendingPermissionRequest | AskQuestionRequest
): boolean {
  return a?.requestId === b.requestId && a.runId === b.runId && a.interactionId === b.interactionId
}

function samePermissionRequest(
  a: PendingPermissionRequest | null,
  b: PendingPermissionRequest | null
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.requestId === b.requestId &&
    a.runId === b.runId &&
    a.interactionId === b.interactionId &&
    a.version === b.version &&
    a.sessionId === b.sessionId &&
    a.messageId === b.messageId &&
    a.toolName === b.toolName &&
    a.riskLevel === b.riskLevel &&
    a.reason === b.reason &&
    a.pathAccess === b.pathAccess
  )
}

async function refreshRequestSnapshot(sessionId: string | undefined): Promise<void> {
  if (!sessionId) return
  const { useRunStore } = await import('./useRunStore')
  await useRunStore.getState().pullSnapshot(sessionId)
}

async function submitAskQuestionResponse(
  get: () => AgentState,
  set: (partial: Partial<AgentState>) => void,
  answers: AskQuestionAnswer[]
): Promise<void> {
  const pending = get().pendingAskQuestion
  if (!pending || get().isSubmittingAskQuestion) return
  const fallback = answers.length === 0 ? '跳过提问失败' : '提交答案失败'
  set({ isSubmittingAskQuestion: true, askQuestionError: null })
  try {
    const result = await window.api.invoke('respond-ask-question', {
      requestId: pending.requestId,
      answers,
      commandId: newCommandId(),
      expectedVersion: pending.version,
      interactionId: pending.interactionId ?? pending.requestId
    })
    if (sameInteraction(get().pendingAskQuestion, pending)) {
      set({
        isSubmittingAskQuestion: false,
        askQuestionError: result && !result.ok ? result.message || fallback : null
      })
    }
    await refreshRequestSnapshot(pending.sessionId)
  } catch (err) {
    if (sameInteraction(get().pendingAskQuestion, pending)) {
      set({ isSubmittingAskQuestion: false, askQuestionError: err instanceof Error ? err.message : fallback })
    }
  }
}

export const useAgentStore = create<AgentState>((set, get) => ({
  pendingPermissionRequest: null,
  pendingPermissionRequests: [],
  isSubmittingPermission: false,
  permissionError: null,
  submittingPermissionIds: {},
  permissionErrorById: {},
  pendingAskQuestion: null,
  isSubmittingAskQuestion: false,
  askQuestionError: null,

  resumeTurn: command => window.api.invoke('resume-turn', command),

  cancelExecution: async targetRunId => {
    const { useRunStore, selectSessionSnapshot } = await import('./useRunStore')
    let requested = false
    try {
      const sessionId = useRunStore.getState().selectedSessionId
      let runId = targetRunId ?? selectSessionSnapshot(useRunStore.getState(), sessionId)?.runId
      if (!runId && sessionId) {
        await useRunStore.getState().pullSnapshot(sessionId)
        runId = selectSessionSnapshot(useRunStore.getState(), sessionId)?.runId
      }
      if (!runId) throw new Error('当前会话没有可识别的运行')
      useRunStore.getState().beginLocalCancel(runId)
      requested = true
      await window.api.invoke('cancel-execution', { runId })
      // 卡片和运行态只在权威快照确认后清除。
    } catch (err) {
      console.error('取消执行失败:', err)
      // 请求没送达时运行仍在继续：撤回「正在停止」并把原因交给界面，让用户可以重试
      const reason = err instanceof Error ? err.message : String(err)
      useRunStore.getState().failLocalCancel(requested ? `停止失败：${reason}` : `无法停止：${reason}`)
    }
  },

  handlePermissionRequest: request => {
    get().syncPermissionRequests([request])
  },

  syncPermissionRequests: requests => {
    const state = get()
    const nextPrimary = requests[0] ?? null
    if (
      requests.length === state.pendingPermissionRequests.length &&
      samePermissionRequest(state.pendingPermissionRequest, nextPrimary) &&
      requests.every((req, idx) => samePermissionRequest(state.pendingPermissionRequests[idx] ?? null, req))
    ) {
      return
    }
    const activeIds = new Set(requests.map(permissionInteractionKey))
    const nextSubmitting: Record<string, boolean> = {}
    for (const [id, active] of Object.entries(state.submittingPermissionIds)) {
      if (active && activeIds.has(id)) nextSubmitting[id] = true
    }
    const nextErrors: Record<string, string> = {}
    for (const [id, msg] of Object.entries(state.permissionErrorById)) {
      if (activeIds.has(id)) nextErrors[id] = msg
    }
    const primary = requests[0] ?? null
    const samePrimary = primary !== null && sameInteraction(state.pendingPermissionRequest, primary)
    const primaryKey = primary ? permissionInteractionKey(primary) : null
    const primarySubmitting = primaryKey
      ? Boolean(nextSubmitting[primaryKey] || (samePrimary && state.isSubmittingPermission))
      : false
    const primaryError = primaryKey
      ? (nextErrors[primaryKey] ?? (samePrimary ? state.permissionError : null))
      : null
    set({
      pendingPermissionRequest: primary,
      pendingPermissionRequests: requests,
      submittingPermissionIds: nextSubmitting,
      permissionErrorById: nextErrors,
      isSubmittingPermission: primarySubmitting,
      permissionError: primaryError
    })
  },

  setPermissionError: (requestOrId, message) => {
    const id = typeof requestOrId === 'string' ? requestOrId : permissionInteractionKey(requestOrId)
    set(state => {
      const nextErrors = { ...state.permissionErrorById }
      if (message) nextErrors[id] = message
      else delete nextErrors[id]
      const primaryKey = state.pendingPermissionRequest ? permissionInteractionKey(state.pendingPermissionRequest) : null
      return {
        permissionErrorById: nextErrors,
        ...(primaryKey === id ? { permissionError: message } : {})
      }
    })
  },

  respondPermissionRequest: async (decision, targetRequest) => {
    const pending = targetRequest ?? get().pendingPermissionRequest
    if (!pending) return
    const key = permissionInteractionKey(pending)
    const stateBefore = get()
    const isPrimary = sameInteraction(stateBefore.pendingPermissionRequest, pending)
    if (stateBefore.submittingPermissionIds[key] || (isPrimary && stateBefore.isSubmittingPermission)) return

    set(state => {
      const nextErrors = { ...state.permissionErrorById }
      delete nextErrors[key]
      const primaryMatch = sameInteraction(state.pendingPermissionRequest, pending)
      return {
        submittingPermissionIds: { ...state.submittingPermissionIds, [key]: true },
        permissionErrorById: nextErrors,
        ...(primaryMatch ? { isSubmittingPermission: true, permissionError: null } : {})
      }
    })

    try {
      const result = await window.api.invoke('respond-permission', {
        requestId: pending.requestId,
        decision,
        commandId: newCommandId(),
        expectedVersion: pending.version,
        interactionId: pending.interactionId ?? pending.requestId
      })
      const errMsg = result && !result.ok ? result.message || '提交权限决策失败' : null
      set(state => {
        const nextSubmitting = { ...state.submittingPermissionIds }
        delete nextSubmitting[key]
        const nextErrors = { ...state.permissionErrorById }
        const stillPresent = state.pendingPermissionRequests.some(r => permissionInteractionKey(r) === key)
        if (errMsg && stillPresent) nextErrors[key] = errMsg
        else delete nextErrors[key]
        const primaryMatch = sameInteraction(state.pendingPermissionRequest, pending)
        return {
          submittingPermissionIds: nextSubmitting,
          permissionErrorById: nextErrors,
          ...(primaryMatch ? { isSubmittingPermission: false, permissionError: errMsg } : {})
        }
      })
      await refreshRequestSnapshot(pending.sessionId)
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '提交权限决策失败'
      set(state => {
        const nextSubmitting = { ...state.submittingPermissionIds }
        delete nextSubmitting[key]
        const nextErrors = { ...state.permissionErrorById }
        const stillPresent = state.pendingPermissionRequests.some(r => permissionInteractionKey(r) === key)
        if (stillPresent) nextErrors[key] = errMsg
        const primaryMatch = sameInteraction(state.pendingPermissionRequest, pending)
        return {
          submittingPermissionIds: nextSubmitting,
          permissionErrorById: nextErrors,
          ...(primaryMatch ? { isSubmittingPermission: false, permissionError: errMsg } : {})
        }
      })
    }
  },

  handleAskQuestionRequest: request => {
    const same = sameInteraction(get().pendingAskQuestion, request)
    set({ pendingAskQuestion: request, ...(same ? {} : { isSubmittingAskQuestion: false, askQuestionError: null }) })
  },
  respondAskQuestion: answers => submitAskQuestionResponse(get, set, answers),
  dismissAskQuestion: () => submitAskQuestionResponse(get, set, []),
  resetAgentRuntime: () => {
    set({
      pendingPermissionRequest: null,
      pendingPermissionRequests: [],
      isSubmittingPermission: false,
      permissionError: null,
      submittingPermissionIds: {},
      permissionErrorById: {},
      pendingAskQuestion: null,
      isSubmittingAskQuestion: false,
      askQuestionError: null
    })
  }
}))

export function resetAgentStoreForTests(): void {
  useAgentStore.getState().resetAgentRuntime()
}
