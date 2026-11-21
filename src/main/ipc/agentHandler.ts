import type { InputQueueCommand, InputQueueSubmission, UserMessageSubmission } from '../../shared/ipc/types'
import { isInputQueueMode } from '../../shared/session/inputQueue'
import { getSessionInputQueue, readSessionInputFacts } from '../services/SessionInputQueueHost'
/**
 * Agent IPC Handler
 * 纯 IPC 适配层：将 renderer 命令转发到 turn / interaction 服务
 */
import { BrowserWindow } from 'electron'
import { handle } from './secureIpc'
import {
  SEND_MESSAGE,
  INPUT_QUEUE_SUBMIT,
  INPUT_QUEUE_COMMAND,
  INPUT_QUEUE_CHANGED,
  RESUME_TURN,
  SUBAGENT_INTERACT,
  CANCEL_EXECUTION,
  RESPOND_PERMISSION,
  RESPOND_PLAN_REVIEW,
  RESPOND_ASK_QUESTION
} from '../../shared/ipc/channels'
import { parsePlanReviewCommand } from '../../shared/planReview'
import type { ModelClient } from '../../runtime/model/ModelClient'
import { ImageStore } from '../../runtime/storage/ImageStore'
import {
  sendAgentMessage,
  handleInputQueueCommand,
  submitInputQueue,
  ensureTerminalHooksRegistered,
  configureIdleRelay,
  resumeSubagent,
  resumeTurn
} from '../agent/turn'
import { getSubagentDeliveryCoordinator } from '../services/SubagentDeliveryCoordinatorHost'
import { ensureProcessCleanupWired } from '../services/ProcessCleanupHost'
import {
  cancelExecution,
  respondPermission,
  respondPlanReview,
  respondAskQuestion
} from '../agent/interaction'

function isMessageImage(value: unknown): value is NonNullable<UserMessageSubmission['images']>[number] {
  return !!value && typeof value === 'object'
    && 'fileName' in value && typeof value.fileName === 'string'
    && 'data' in value && typeof value.data === 'string'
    && 'mimeType' in value && typeof value.mimeType === 'string'
}

function isQueueRequest(value: unknown): value is Record<string, unknown> & { sessionId: string } {
  return !!value && typeof value === 'object' &&
    'sessionId' in value && typeof value.sessionId === 'string' && /^[A-Za-z0-9_-]+$/.test(value.sessionId)
}

function parseInputQueueSubmission(value: unknown): InputQueueSubmission {
  if (!isQueueRequest(value)) throw new Error('输入队列请求不合法')
  const { sessionId, content, submissionId, mode, images, expectedRunId, expectedGeneration } = value
  if (typeof content !== 'string' || typeof submissionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(submissionId) ||
      !isInputQueueMode(mode) || (images !== undefined && (!Array.isArray(images) || !images.every(isMessageImage))) ||
      (expectedRunId !== undefined && (typeof expectedRunId !== 'string' || !expectedRunId)) ||
      (expectedGeneration !== undefined && (typeof expectedGeneration !== 'number' ||
        !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0)) ||
      ((expectedRunId === undefined) !== (expectedGeneration === undefined))) {
    throw new Error('输入队列请求不合法')
  }
  return { sessionId, content, submissionId, mode, images, expectedRunId, expectedGeneration }
}

function parseInputQueueCommand(value: unknown): InputQueueCommand {
  if (isQueueRequest(value)) {
    const { sessionId, action, id, mode, beforeId } = value
    if (action === 'list' || action === 'resume_paused' || action === 'clear') return { sessionId, action }
    if (typeof id === 'string' && id) {
      if (action === 'remove' || action === 'take_for_edit') return { sessionId, action, id }
      if (action === 'set_mode' && isInputQueueMode(mode)) return { sessionId, action, id, mode }
      if (action === 'reorder' && (beforeId === null || typeof beforeId === 'string')) return { sessionId, action, id, beforeId }
    }
  }
  throw new Error('输入队列请求不合法')
}

/**
 * 注册 agent 相关的 IPC handler
 * @param getMainWindow 获取当前活跃的 Electron 主窗口
 * @param getModelClient 获取当前配置的 ModelClient 实例
 */
export function registerAgentHandler(
  getMainWindow: () => BrowserWindow | null,
  getModelClient: () => ModelClient | null,
  getImageStore: () => ImageStore
): void {
  const deps = { getMainWindow, getModelClient, getImageStore }
  const queue = getSessionInputQueue()
  queue.subscribe(view => {
    const window = getMainWindow()
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(INPUT_QUEUE_CHANGED, view)
  })
  handle(INPUT_QUEUE_SUBMIT, (_event, params: unknown) => submitInputQueue(parseInputQueueSubmission(params), deps))
  handle(INPUT_QUEUE_COMMAND, (_event, params: unknown) => handleInputQueueCommand(parseInputQueueCommand(params), deps))
  ensureTerminalHooksRegistered()
  configureIdleRelay({ getMainWindow, getModelClient, getImageStore })
  ensureProcessCleanupWired()
  // 启动时 RunCoordinator 对账与草稿恢复已在 registerIpcHandlers 完成；
  // 预约只补齐持久事实，用户继续后才接管。
  try {
    getSubagentDeliveryCoordinator().reconcileDeliveryOnStartup()
  } catch (error) {
    console.error('[agentHandler] 接力投递启动对账失败:', error)
  }
  queue.reconcileOnStartup(readSessionInputFacts)
  handle(RESUME_TURN, (_event, params: unknown) => {
    if (!params || typeof params !== 'object' ||
        !('sessionId' in params) || typeof params.sessionId !== 'string' || !params.sessionId ||
        !('expectedLastRunId' in params) ||
        (params.expectedLastRunId !== null && (typeof params.expectedLastRunId !== 'string' || !params.expectedLastRunId))) {
      return { kind: 'rejected', code: 'invalid_request', message: '继续请求不合法' }
    }
    return resumeTurn({ sessionId: params.sessionId, expectedLastRunId: params.expectedLastRunId }, deps)
  })

  handle(SUBAGENT_INTERACT, (_event, params: unknown) => {
    if (!params || typeof params !== 'object' || !('kind' in params) || params.kind !== 'resume' ||
        !('parentSessionId' in params) || typeof params.parentSessionId !== 'string' || !params.parentSessionId ||
        !('childSessionId' in params) || typeof params.childSessionId !== 'string' || !params.childSessionId ||
        !('resumeRunId' in params) || typeof params.resumeRunId !== 'string' || !params.resumeRunId ||
        ('note' in params && params.note !== undefined && typeof params.note !== 'string') ||
        ('acknowledgeUncertainTools' in params && params.acknowledgeUncertainTools !== undefined &&
          typeof params.acknowledgeUncertainTools !== 'boolean')) {
      return { kind: 'rejected', code: 'invalid_request', message: '子任务恢复请求不合法' }
    }
    return resumeSubagent({
      kind: 'resume',
      parentSessionId: params.parentSessionId,
      childSessionId: params.childSessionId,
      resumeRunId: params.resumeRunId,
      ...('note' in params && typeof params.note === 'string' ? { note: params.note } : {}),
      ...('acknowledgeUncertainTools' in params && typeof params.acknowledgeUncertainTools === 'boolean'
        ? { acknowledgeUncertainTools: params.acknowledgeUncertainTools } : {})
    }, deps)
  })

  handle(SEND_MESSAGE, async (_event, params: UserMessageSubmission) => {
    const branch: unknown = params.branch
    if (branch !== undefined && (
      !branch || typeof branch !== 'object'
      || !('kind' in branch) || (branch.kind !== 'edit' && branch.kind !== 'regenerate')
      || !('messageId' in branch) || typeof branch.messageId !== 'string' || !branch.messageId
    )) {
      throw new Error('分支操作请求不合法')
    }
    if (params.mode !== undefined && !isInputQueueMode(params.mode)) throw new Error('发送模式不合法')
    // 显式挑选用户字段：renderer 不能伪造内部接力入场
    return sendAgentMessage(
      {
        sessionId: params.sessionId,
        content: params.content,
        ...(params.userMessageId !== undefined ? { userMessageId: params.userMessageId } : {}),
        ...(params.images !== undefined ? { images: params.images } : {}),
        ...(params.mode !== undefined ? { mode: params.mode } : {}),
        ...(params.branch !== undefined ? { branch: params.branch } : {})
      },
      deps
    )
  })

  handle(CANCEL_EXECUTION, async (_event, params) => cancelExecution(params))

  handle(RESPOND_PERMISSION, async (_event, params) => respondPermission(params))

  handle(RESPOND_PLAN_REVIEW, async (_event, params: unknown) => {
    const parsed = parsePlanReviewCommand(params)
    if (!parsed.ok) {
      return {
        ok: false as const,
        code: 'identity_mismatch' as const,
        message: parsed.message,
        firstApplied: false
      }
    }
    return respondPlanReview(parsed.command)
  })

  handle(RESPOND_ASK_QUESTION, async (_event, params) => respondAskQuestion(params))
}
