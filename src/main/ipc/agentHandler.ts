import type { SteeringQueueCommand, UserMessageSubmission } from '../../shared/ipc/types'
import { observeSteeringQueue } from '../agent/turn/SteeringQueue'
/**
 * Agent IPC Handler
 * 纯 IPC 适配层：将 renderer 命令转发到 turn / interaction 服务
 */
import { BrowserWindow } from 'electron'
import { handle } from './secureIpc'
import {
  SEND_MESSAGE,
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
  handleSteeringQueueCommand,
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

function parseSteeringQueueCommand(value: unknown): SteeringQueueCommand {
  if (value && typeof value === 'object' && 'sessionId' in value && typeof value.sessionId === 'string' && 'action' in value) {
    const { sessionId, action } = value
    if (action === 'list' || action === 'send') return { sessionId, action }
    if (action === 'remove' && 'id' in value && typeof value.id === 'string') return { sessionId, action, id: value.id }
    if ('content' in value && typeof value.content === 'string') {
      if (action === 'edit' && 'id' in value && typeof value.id === 'string') {
        return { sessionId, action, id: value.id, content: value.content }
      }
      if (action === 'enqueue') {
        const images = 'images' in value ? value.images : undefined
        if (images === undefined || (Array.isArray(images) && images.every(isMessageImage))) {
          return { sessionId, action, content: value.content, images }
        }
      }
    }
  }
  throw new Error('排队消息请求不合法')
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
  observeSteeringQueue((sessionId, items) => {
    const window = getMainWindow()
    if (window && !window.isDestroyed()) window.webContents.send('steering-queue:changed', { sessionId, items })
  })
  handle('steering-queue', (_event, params: unknown) =>
    handleSteeringQueueCommand(parseSteeringQueueCommand(params), deps)
  )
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
    // 显式挑选用户字段：renderer 不能伪造内部接力入场
    return sendAgentMessage(
      {
        sessionId: params.sessionId,
        content: params.content,
        ...(params.userMessageId !== undefined ? { userMessageId: params.userMessageId } : {}),
        ...(params.images !== undefined ? { images: params.images } : {}),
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
