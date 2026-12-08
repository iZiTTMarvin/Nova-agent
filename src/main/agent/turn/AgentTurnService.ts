import { isSessionImageUrl } from '../../../runtime/storage/ImageStore'
import { randomUUID } from 'node:crypto'
import { canResumeSession, hasPendingRunInteraction, selectLatestEffectiveRunOnActiveBranch } from '../../../shared/run/canResume'
import { getSubagentLifecycleCoordinator } from '../../services/SubagentLifecycleHost'
import { attachTurnInputReceiver, buildRecoveryInputs } from './turnRecoveryInputs'
import { slashRejectionText } from '../../../shared/commands/slashRejection'
/**
 * Agent turn 生命周期：SEND_MESSAGE 主链（preflight → persist → start/resume → execute → cleanup）
 */
import { BrowserWindow, app } from 'electron'
import { releaseCheckpointSlot } from '../../../runtime/learning/progress/checkpointBatchGate'
import { recoverSessionTurnDrafts } from '../../../runtime/sessions'
import { createActiveTurnDraftReader } from '../runtime/activeTurnDraft'
import { settleSubagentToolCall } from '../../../runtime/subagents/toolSettlement'
import {
  AgentLoop,
  getSubAgentSpec,
  type AgentEvent
} from '../../../runtime/agent'
import { writerLeaseRegistry } from '../../../runtime/workspace'
import { prepareWorkspaceMcpTools } from '../../services/McpServiceHost'
import {
  AgentTurnExecutor,
  agentRoute,
  applyAgentEventToRun,
  resolveAgentTurnRoute
} from '../../../runtime/agent/turn'
import { resolveRunTreeBudgetLimit } from '../../../runtime/run'
import {
  type SpawnSubagentPort,
  type SubagentEventContext
} from '../../../runtime/subagents'
import { loadModelConfig } from '../../../runtime/model/config'
import { loadLlmRegistry } from '../../../runtime/model/config'
import { resolveSupportsVision } from '../../../shared/config/types'
import type { ModelClient } from '../../../runtime/model/ModelClient'
import type {
  SessionData,
  SessionMessageAppend,
  SerializableContentBlock
} from '../../../runtime/sessions/types'
import type { SkillRegistry } from '../../../runtime/skills/SkillRegistry'
import type { IpcCommands, InputQueueCommand, InputQueueCommandResult, InputQueueSubmission, InputQueueSubmitResult, UserMessageSubmission } from '../../../shared/ipc/types'
import type { SkillSlashRejection } from '../../../shared/skills/types'
import {
  parseNativeCommand,
  type NativeCommandRejection
} from '../../../shared/commands'
import { executePlanCommand } from '../commands/executePlanCommand'
import type { MessageBlock, Mode, PermissionMode, RuntimeInputBlock } from '../../../shared/session/types'
import { isDevelopmentMode } from '../../../shared/session/mode'
import { resolveLearningDeliveryOutcome } from '../../learning/LearningDelivery'
import { extractTextFromSerializableContent, generateSessionTitleFromText } from '../../../runtime/sessions/types'
import { isTerminalRunStatus, type SubagentRelayTrigger } from '../../../shared/run/types'
import type { SubagentRelayAdmission } from '../../../runtime/subagents'
import { getSessionActiveMessages } from '../../../runtime/sessions/tree'
import type { ImageStore } from '../../../runtime/storage/ImageStore'
import { createEventStallDetector } from '../../../shared/diagnostics/stallDetector'
import type { ContentBlock } from '../../../runtime/model/types'
import { loadNovaSettings } from '../../../runtime/settings/novaSettings'
import { refreshRuntimeTavilyApiKey } from '../../services/tavilyCredentialStore'
import { subscribeObservationCapture } from '../../../runtime/memory/MemoryObservationBridge'
import { buildFileReferencePrefix, extractFileReferences } from '../../../shared/chat/fileReferences'
import { getSessionStore } from '../../services/SessionStoreHost'
import { resolveSessionModelConfig } from '../../services/sessionModelConfig'
import { createModelClient } from '../../services/createModelClient'
import { ensureSkillRegistryForWorkspace } from '../../services/SkillServiceHost'
import { getWorkspaceService } from '../../services/WorkspaceService'
import { ensureObservationCaptureForSession } from '../../services/MemoryConsolidationHost'
import { onUserTurnCompleteForExtract, onMemoryExtractTurnStarted } from '../../services/MemoryExtractHost'
import { isMemoryExcludedSessionState } from '../../../runtime/memory/MemorySessionExclusion'
import { prepareSessionMemorySnapshot } from '../../services/SessionMemorySnapshot'
import { captureMemorySnapshot } from '../../services/MemoryServiceHost'
import {
  getRunCoordinator,
  getRunExecutionRegistry
} from '../../services/RunCoordinatorHost'
import { existsSync } from 'node:fs'
import { getManifestPath } from '../../../runtime/checkpoints/manifest'
import {
  deleteReadStateForSession,
  getReadStateForSession,
  isSessionTurnInProgress
} from '../state'
import {
  accumulateStreamEvent,
  disposeTurnStreams,
  forwardEventToRenderer,
  persistLocalFailureNotice
} from '../events'
import { encodeLocalPersistenceError } from '../../../shared/session/terminalErrorBlocks'
import {
  prepareAgentRuntime,
  prepareSubagentRuntime,
  resolveToDataUrl
} from '../runtime'
import {
  createAskQuestionHandler,
  pendingAskQuestions,
  dismissPendingAskQuestionsForSession,
  dismissPendingAskQuestionsForRun
} from '../interaction/askQuestionWaiters'
import { planReviewWaiters } from '../interaction/planReviewWaiters'
import { enqueueLearningHandoff, takeLearningHandoff } from './LearningHandoffQueue'
import { getSessionInputQueue, pauseSessionInputQueue, readSessionInputFacts } from '../../services/SessionInputQueueHost'
import type { RuntimeInputSteerPort } from '../../../runtime/agent/turn/RuntimeInputSteerPort'
import { projectInputQueueItem } from '../../../runtime/agent/turn/SessionInputQueueStore'
import { parseSlashCommand } from '../../../runtime/skills/parseSlashCommand'
import type { PersistedQueueImageRef } from '../../../shared/session/types'
import type { RunSnapshot } from '../../../shared/run/types'
import { SubagentExecutionHost } from '../subagents'
import {
  resolveChildModelFromHeader,
  resolveChildModelFromProfile
} from '../subagents/childModelRouting'
import { getSubagentScheduler } from '../../services/SubagentSchedulerHost'
import { isSubagentsShuttingDown } from '../../services/SubagentLifecycleHost'
import {
  getSubagentDeliveryCoordinator,
  setIdleRelayCallback
} from '../../services/SubagentDeliveryCoordinatorHost'
import {
  ensureCodeGraphForWorkspace,
  getCodeContextQueryPort
} from '../../services/CodeGraphHost'

/**
 * 按 runId 注册的 AgentLoop：供 RunCoordinator terminal hook 触发 onCancel（exactly-once）。
 * 多并发 run 时按 snapshot.runId 精确查找，避免打到「最新一个」错误 loop。
 *
 * 每个 turn 装配独立的 AgentLoop（per-run 隔离），turn 终态后从该索引移出，转入 idle 托管。
 * 不再保留全局单例 loop：并发 turn 各自独立，互不覆盖。
 */
const agentLoopsByRunId = new Map<string, AgentLoop>()

/**
 * 按会话托管的 idle 期 AgentLoop。
 *
 * turn 结束后 AgentLoop 不立即销毁：它会启动 idle 压缩计时器（266s），在用户空闲期间
 * 自动压缩对话历史以维持缓存前缀稳定。该托管表让 loop 在「执行期索引」之外继续存活，
 * 直到空闲压缩结算，或被下一 turn / 会话取消 / 会话删除提前终止。
 *
 * 每个会话同时最多托管一个 idle loop：新 turn 装配时旧 loop 立即 dispose（接替语义），
 * 与旧「全局单例靠下一 turn 覆盖」的行为一致，但精确到会话维度。
 */
const idleLoopsBySession = new Map<string, AgentLoop>()
let terminalHooksRegistered = false

/** 旧实例的异步结算不能删除或销毁已经接替它的新实例。 */
function retireIdleLoopIfMatch(sessionId: string, targetLoop: AgentLoop): void {
  if (idleLoopsBySession.get(sessionId) !== targetLoop) return
  idleLoopsBySession.delete(sessionId)
  targetLoop.dispose()
}

/**
 * 把一个会话的 idle 期 loop 销毁（若存在）。
 *
 * 调用时机：会话被删除 / 被取消 / 不再需要 idle 压缩窗口。
 * 内部幂等：无可托管 loop 时直接返回。
 */
export function disposeIdleLoopForSession(sessionId: string): void {
  const loop = idleLoopsBySession.get(sessionId)
  if (loop) retireIdleLoopIfMatch(sessionId, loop)
}

export function getAgentLoopForRun(runId: string): AgentLoop | undefined {
  return agentLoopsByRunId.get(runId)
}

export function ensureTerminalHooksRegistered(): void {
  if (terminalHooksRegistered) return
  terminalHooksRegistered = true
  try {
    const coord = getRunCoordinator()
    coord.onTerminalHook('onCancel', async (ctx) => {
      const loop = agentLoopsByRunId.get(ctx.snapshot.runId)
      const messageId = ctx.snapshot.messageId
      if (!loop || !messageId) return
      await loop.getHookManager().trigger({
        event: 'onCancel',
        messageId,
        interrupted: true
      })
    })
    // 注册空闲接力回调
    setIdleRelayCallback((sessionId) => { if (idleRelayDeps) dispatchNextTurn(sessionId, idleRelayDeps) })
  } catch {
    // RunCoordinator 尚未初始化时跳过；registerHandlers 会先 init
  }
}

export interface SendAgentMessageUserParams extends UserMessageSubmission {
  internalRelay?: never
  internalResume?: never
}

/** 内部接力入场：接管已持久化的 queued 接力预约；不是用户新授权。 */
export interface SendAgentMessageRelayParams {
  sessionId: string
  internalRelay: { readonly relayRunId: string }
  internalResume?: never
  content?: never
  userMessageId?: never
  images?: never
  branch?: never
  trustedLearningDelivery?: never
}

/** 学习 outbox 固定身份交接；Renderer 不可伪造。displayText 落盘显示，modelInput 只发给模型。 */
export interface SendAgentMessageLearningDeliveryParams {
  sessionId: string
  trustedLearningDelivery: {
    readonly userMessageId: string
    readonly commandId: string
    readonly displayText: string
    readonly modelInput: string
    readonly snapshotHash: string | null
  }
  content?: never
  userMessageId?: never
  images?: never
  branch?: never
  internalRelay?: never
  internalResume?: never
}

interface SendAgentMessageResumeParams {
  sessionId: string
  internalResume: { readonly fromRunId: string }
  internalRelay?: never
  content?: never
  userMessageId?: never
  images?: never
  branch?: never
  trustedLearningDelivery?: never
}

export type SendAgentMessageParams =
  | SendAgentMessageResumeParams
  | SendAgentMessageUserParams
  | SendAgentMessageRelayParams
  | SendAgentMessageLearningDeliveryParams

function isPublicUserMessageParams(
  params: SendAgentMessageParams
): params is SendAgentMessageUserParams {
  return 'content' in params
}

export interface SendAgentMessageDeps {
  getMainWindow: () => BrowserWindow | null
  getModelClient: () => ModelClient | null
  getImageStore: () => ImageStore
}

function createTurnSubagentHost(
  session: SessionData,
  getParentTools: () => Pick<ReturnType<typeof prepareAgentRuntime>, 'toolRegistry' | 'toolAuthorizationPolicy'>,
  deps: SendAgentMessageDeps
): SubagentExecutionHost {
  const { getMainWindow, getImageStore } = deps
  const sessionStore = getSessionStore()
  const runCoordinator = getRunCoordinator()
  const executionRegistry = getRunExecutionRegistry()
  const projectPath = session.workspaceRoot
  const capturedSessionsDir = sessionStore.getSessionsDir()
  const deliveryCoordinator = getSubagentDeliveryCoordinator()
  const capturedPermissionMode = session.permissionMode
  return new SubagentExecutionHost({
    sessionStore,
    runCoordinator,
    turnExecutor: new AgentTurnExecutor(runCoordinator, executionRegistry),
    scheduler: getSubagentScheduler(),
    isShuttingDown: isSubagentsShuttingDown,
    isRunExecutionActive: (runId) => executionRegistry.get(runId) !== null,
    hasSessionExecutionHandle: (sessionId) =>
      executionRegistry.listActiveRunIds().some(
        (runId) => runCoordinator.getSnapshot(runId)?.sessionId === sessionId
      ),
    hostHasArchiveRead: () => getParentTools().toolRegistry.getTool('archive_read') !== undefined,
    loadProfile: (profileId) => getSubAgentSpec(profileId, projectPath),
    resolveExecutionTarget: (input) => {
      const registry = loadLlmRegistry(app.getPath('userData'))
      if (!registry) throw new Error('子代理模型不可用：尚未配置模型注册表')
      if ('header' in input) {
        return resolveChildModelFromHeader(registry, input.header).header
      }
      return resolveChildModelFromProfile(registry, input.profile, {
        ...(input.modelOverride ? { modelOverride: input.modelOverride } : {}),
        ...(input.reasoningEffort !== undefined ? { reasoningEffortOverride: input.reasoningEffort } : {})
      }).header
    },
    steerRuntimeInput: input => submitSubagentSteering(input, deps),
    prepareTurn: (input) => {
      const recovery = input.continuation
      const inputs: RuntimeInputBlock[] = recovery ? buildRecoveryInputs(
        recovery.source,
        getSubagentLifecycleCoordinator().listRecoverableChildrenForParent(input.childSession.id, recovery.source.runId),
        true
      ).map(block => block.inputKind === 'turn_aborted'
        ? { ...block, content: `<turn_aborted>\n${recovery.content}\n</turn_aborted>` }
        : block) : []
      if (recovery?.note) inputs.push({
        type: 'runtime_input', version: 2, inputKind: 'user_steering', actor: 'user',
        submissionId: `resume_${input.runRefs.runId}`, content: recovery.note,
        afterStep: -1, order: inputs.length
      })
      const childPromptCacheKey =
        sessionStore.ensureCacheRoutingKey(input.childSession.id) ?? undefined
      const registry = loadLlmRegistry(app.getPath('userData'))
      if (!registry) throw new Error('子代理模型不可用：尚未配置模型注册表')
      const { toolAuthorizationPolicy, toolRegistry } = getParentTools()
      return prepareSubagentRuntime({
        ...input,
        registry,
        // 工具授权 overlay 随父会话继承，子代理能力只能收窄
        toolAuthorizationPolicy,
        resolveTool: (name) => toolRegistry.getTool(name),
        sessionStore,
        sessionsDir: capturedSessionsDir,
        runtimeInputs: { getMainWindow, getRunRefs: () => input.runRefs, inputs },
        readActiveTurnDraft: createActiveTurnDraftReader(runCoordinator, input.childSession.id, () => input.runRefs),
        readState: getReadStateForSession(input.childSession.id),
        resolveImageUrl: (url) => resolveToDataUrl(getImageStore(), url),
        ...(childPromptCacheKey ? { promptCacheKey: childPromptCacheKey } : {})
      })
    },
    onEvent: (event, context) => {
      forwardAgentEvent(event, {
        runId: context.runId,
        executionGeneration: context.executionGeneration,
        sessionId: context.childSessionId,
        parentSessionId: context.parentSessionId,
        mode: context.mode,
        permissionMode: capturedPermissionMode,
        workspaceRoot: context.workspaceRoot,
        sessionsDir: capturedSessionsDir,
        eventBus: context.agentLoop.getEventBus(),
        getMainWindow,
        continuationParentId: context.continuation?.parentMessageId
      })
    },
    onExecutionStarted: (context) => {
      const kind = runCoordinator.getSnapshot(context.runId)?.dispatch?.callKind
      if (kind === 'direct_resume' || kind === 'direct_followup' || kind === 'task_followup') {
        getSessionInputQueue().resumePaused(context.childSessionId)
      }
      agentLoopsByRunId.set(context.runId, context.agentLoop)
      // 仅在用户直接聚焦该子会话进行交互时才挂载问答回调；后台/自动派生子任务没有可见问答 UI，
      // 保持无回调让循环检测与提问边界确定性收敛并把阻塞原因回报给父会话。
      const hasVisibleChildQuestionUi =
        (kind === 'direct_resume' || kind === 'direct_followup') &&
        getWorkspaceService().getState().currentSessionId === context.childSessionId
      if (hasVisibleChildQuestionUi) {
        context.agentLoop.setAskQuestionHandler(createAskQuestionHandler({
          sessionId: context.childSessionId,
          getRunRefs: () => context,
          runCoordinator,
          pending: pendingAskQuestions,
          eventBus: context.agentLoop.getEventBus()
        }))
      }
    },
    onExecutionSettled: (context) => {
      const status = runCoordinator.getSnapshot(context.runId)?.status
      if (status === 'failed') pauseSessionInputQueue(context.childSessionId, 'run_failed')
      agentLoopsByRunId.delete(context.runId)
      dismissPendingAskQuestionsForRun(context.runId)
      deleteReadStateForSession(context.childSessionId)
      disposeTurnStreams(context.runId, context.executionGeneration)
      if (context.resourceOwnerRunId === context.runId) writerLeaseRegistry.release(context.runId)
    },
    onExecutionFinished: runId => deliveryCoordinator.noteExecutionSettled(runId),
    getMainWindow,
    refreshAvailableSessions: () => {
      getWorkspaceService().refreshAvailableSessions()
    }
  })
}

export async function interactWithSubagent(
  command: IpcCommands['subagent:interact']['params'],
  deps: SendAgentMessageDeps
): Promise<IpcCommands['subagent:interact']['result']> {
  const sessionStore = getSessionStore()
  const parent = sessionStore.load(command.parentSessionId)
  if (!parent) return { kind: 'rejected', code: 'not_found', message: '找不到父会话' }
  const runCoordinator = getRunCoordinator()
  const prepareParentTools = () => {
    const source = command.kind === 'resume' ? runCoordinator.getSnapshot(command.resumeRunId)
      : runCoordinator.getSnapshotForSession(command.childSessionId)
    const dispatch = source?.dispatch
    const root = dispatch && sessionStore.load(dispatch.topParentSessionId)
    const child = sessionStore.load(command.childSessionId)
    const registry = loadLlmRegistry(app.getPath('userData'))
    if (!root || !registry || child?.kind !== 'subagent' || !child.subagent.header) {
      throw new Error('子任务的父会话或冻结模型配置已不可用')
    }
    const { modelConfig } = resolveChildModelFromHeader(registry, child.subagent.header)
    const prepared = prepareAgentRuntime({
      session: root,
      sessionStore,
      sessionId: root.id,
      projectPath: root.workspaceRoot,
      sessionsDir: sessionStore.getSessionsDir(),
      novaSettings: loadNovaSettings(),
      modelClient: createModelClient(modelConfig),
      modelConfig,
      getImageStore: deps.getImageStore,
      readState: getReadStateForSession(root.id),
      pendingAskQuestions,
      runCoordinator,
      getCodeContextQueryPort: () => getCodeContextQueryPort(root.workspaceRoot)
    })
    prepared.agentLoop.dispose()
    return { toolAuthorizationPolicy: prepared.toolAuthorizationPolicy, toolRegistry: prepared.toolRegistry }
  }
  let parentTools: ReturnType<typeof prepareParentTools> | undefined
  try {
    const host = createTurnSubagentHost(parent, () => parentTools ??= prepareParentTools(), deps)
    if (command.kind === 'resume') return await host.resumeDirect(command)
    if (command.kind === 'followup') {
      const images = command.images ?? []
      if (images.length) {
        const child = sessionStore.load(command.childSessionId)
        const registry = loadLlmRegistry(app.getPath('userData'))
        if (child?.kind !== 'subagent' || child.subagent.lineage.parentSessionId !== parent.id ||
            !child.subagent.header || !registry) throw new Error('子会话或模型不可用')
        if (!resolveChildModelFromHeader(registry, child.subagent.header).supportsVision) throw new Error('子任务模型不支持图片输入')
      }
      const preparedImages = images.map(({ data, fileName, mimeType }) => {
        if (!isSessionImageUrl(data, command.childSessionId)) throw new Error('图片不属于该子会话')
        return { dataUrl: data, fileName, mimeType, modelUrl: resolveToDataUrl(deps.getImageStore(), data, mimeType) }
      })
      return await host.followupDirect(command, preparedImages)
    }
    const target = { parentSessionId: command.parentSessionId, childSessionId: command.childSessionId,
      expectedRunId: command.expectedRunId, actor: 'user' as const }
    if (!command.queueItemId) {
      const outcome = host.steerActiveChild({ ...target, content: command.content, images: command.images })
      if (outcome.status === 'steered') {
        getSubagentDeliveryCoordinator().noteUserSteerAccepted({
          parentSessionId: command.parentSessionId,
          childSessionId: outcome.childSessionId,
          childRunId: outcome.childRunId,
          submissionId: outcome.submissionId,
          content: command.content
        })
      }
      return { kind: 'steering', outcome }
    }
    const childRun = runCoordinator.getSnapshotForSession(command.childSessionId)
    const parentRun = runCoordinator.getSnapshotForSession(command.parentSessionId)
    if (!parentRun || isTerminalRunStatus(parentRun.status) || childRun?.dispatch?.execution !== 'sync' ||
        childRun.dispatch.parentRunId !== parentRun.runId) {
      return { kind: 'rejected', code: 'stale_run', message: '主代理已不在等待该子任务' }
    }
    let failure = '这条引导已被主代理接收或移除'
    let steeredContent: string | undefined
    const outcome = getSessionInputQueue().transferSteering(command.parentSessionId, command.queueItemId, command.childSessionId, item => {
      const result = host.steerActiveChild({ ...target, content: item.content,
        submissionId: item.submissionId, imageSourceSessionId: command.parentSessionId,
        images: item.imageRefs?.map(ref => ({ fileName: ref.fileName, mimeType: ref.mimeType, data: ref.dataUrl })) })
      if (result.status === 'steered') {
        steeredContent = item.content
        return result
      }
      failure = result.status === 'already_finished' ? result.hint : result.reason
    })
    if (outcome) {
      getSubagentDeliveryCoordinator().noteUserSteerAccepted({
        parentSessionId: command.parentSessionId,
        childSessionId: outcome.childSessionId,
        childRunId: outcome.childRunId,
        submissionId: outcome.submissionId,
        content: steeredContent ?? command.content
      })
    }
    return outcome ? { kind: 'steering', outcome } : { kind: 'rejected', code: 'stale_run', message: failure }
  } catch (error) {
    return { kind: 'rejected', code: 'start_failed', message: error instanceof Error ? error.message : String(error) }
  }
}

export function resumeTurn(
  command: IpcCommands['resume-turn']['params'],
  deps: SendAgentMessageDeps
): Promise<IpcCommands['resume-turn']['result']> | IpcCommands['resume-turn']['result'] {
  const { sessionId, expectedLastRunId } = command
  const store = getSessionStore()
  const session = store.load(sessionId)
  const reject = (
    code: Extract<IpcCommands['resume-turn']['result'], { kind: 'rejected' }>['code'],
    message: string
  ) => ({ kind: 'rejected' as const, code, message })
  if (!session || session.kind === 'subagent') return reject('not_found', '找不到主会话')
  if (isSubagentsShuttingDown() || store.getControlIntent(sessionId) || isSessionTurnInProgress(sessionId)) {
    return reject('busy', '会话正在运行或停止，请稍后再试')
  }
  const coordinator = getRunCoordinator()
  const runs = coordinator.listSnapshotsForSession(sessionId)
  const latest = selectLatestEffectiveRunOnActiveBranch(runs,
    new Set(getSessionActiveMessages(session).map(message => message.id)))
  if ((latest?.runId ?? null) !== expectedLastRunId) {
    return reject('stale_run', '会话分支或轮次已变化，请重试')
  }
  if (runs.some(hasPendingRunInteraction) || coordinator.listWaitingSessions().some(
    ({ runId }) => coordinator.getSnapshot(runId)?.dispatch?.topParentSessionId === sessionId
  )) {
    return reject('pending_interaction', '请先处理待确认的交互')
  }
  const delivery = getSubagentDeliveryCoordinator()
  const hasUndelivered = delivery.hasUndeliveredCompletedResults(sessionId)
  if (!canResumeSession({
    sessionMode: session.mode,
    latestEffectiveRunOnActiveBranch: latest,
    hasUndeliveredCompletedSubagents: hasUndelivered,
    hasPendingGoalConfirmation: false
  })) return reject('not_resumable', '当前分支没有可继续的工作')
  if (!resolveSessionModelConfig(session) && (session.modelOverride || !deps.getModelClient())) {
    return reject('model_unavailable', '当前会话模型不可用，请检查模型配置')
  }

  try {
    if (hasUndelivered && (!latest || (latest.status === 'completed' && !latest.incompleteReason))) {
      const admission = delivery.admitIdleRelay(sessionId, 'user')
      if (!admission) return reject('busy', '后台结果暂时无法接纳，请稍后再试')
      return takeoverRelay(sessionId, admission.relayRunId, deps).then(
        () => ({ kind: 'accepted' }),
        error => reject('start_failed', error instanceof Error ? error.message : String(error))
      )
    }
    if (!latest) return reject('not_resumable', '当前分支没有可继续的轮次')
    return sendAgentMessage({ sessionId, internalResume: { fromRunId: latest.runId } }, deps).then(
      () => ({ kind: 'accepted' }),
      error => reject('start_failed', error instanceof Error ? error.message : String(error))
    )
  } catch (error) {
    return reject('start_failed', error instanceof Error ? error.message : String(error))
  }
}

export async function sendAgentMessage(
  params: SendAgentMessageParams,
  deps: SendAgentMessageDeps,
  inputLifecycle?: {
    readonly onUserMessagePersisted: () => void
    readonly onQueuedInputAccepted?: () => void
  }
): Promise<IpcCommands['send-message']['result']> {
  const { getMainWindow, getModelClient, getImageStore } = deps
  const { onUserMessagePersisted, onQueuedInputAccepted } = inputLifecycle ?? {}

  const sessionStore = getSessionStore()
  const runCoordinator = getRunCoordinator()
  const settle = (input: Parameters<typeof settleSubagentToolCall>[1]) =>
    settleSubagentToolCall({ sessionStore, runCoordinator }, input)
  recoverSessionTurnDrafts(params.sessionId, sessionStore, runCoordinator, settle)
  const session = sessionStore.load(params.sessionId)
  if (!session) {
    throw new Error(`会话 ${params.sessionId} 不存在`)
  }
  if (session.kind === 'subagent') {
    throw new Error('Child Session 由父任务的执行服务管理，不能从普通消息入口启动新 turn')
  }
  const branch = params.branch
  const retryUser = onQueuedInputAccepted && params.userMessageId
    ? session.messages.find(message => message.id === params.userMessageId && message.role === 'user')
    : undefined
  if (retryUser) {
    if (readSessionInputFacts(session.id)?.acceptedMessageIds.has(retryUser.id)) {
      onQueuedInputAccepted?.()
      return { accepted: true }
    }
    if (session.currentLeafId !== retryUser.id) {
      throw new Error('排队消息已离开会话末尾，请编辑后重新发送')
    }
  }
  const activePath = getSessionActiveMessages(session)
  const branchIndex = activePath.findIndex(message => message.id === branch?.messageId)
  const branchTarget = activePath[branchIndex]
  const isRegenerate = branch?.kind === 'regenerate'
  const regenerateUser = isRegenerate
    ? activePath.slice(0, branchIndex).reverse().find(message => message.role === 'user' && !message.internalSource)
    : undefined
  if (branch && (
    !branchTarget || branchTarget.role !== (isRegenerate ? 'assistant' : 'user')
    || (isRegenerate && !regenerateUser)
  )) {
    throw new Error('目标消息已不在当前分支')
  }
  if (branch && isSessionTurnInProgress(params.sessionId)) {
    throw new Error('生成中，请先停止当前回复')
  }
  const branchStart = regenerateUser ? activePath.indexOf(regenerateUser) + 1 : branchIndex
  const branchParent = branch ? {
    parentId: activePath[branchStart - 1]?.id ?? null,
    activeCount: branchStart
  } : undefined
  const invalidateBranch = () => getWorkspaceService().invalidateConversationBranch(
    params.sessionId,
    new Set(activePath.slice(branchStart).map(message => message.id))
  )
  const projectPath = session.workspaceRoot
  const trustedDelivery =
    'trustedLearningDelivery' in params ? params.trustedLearningDelivery : undefined
  const hasPublicContent = 'content' in params && typeof params.content === 'string'
  const nativeCommand = isPublicUserMessageParams(params)
    ? parseNativeCommand(params.content)
    : null
  if (
    session.mode === 'learn' &&
    params.internalRelay === undefined &&
    !(trustedDelivery && !hasPublicContent)
  ) {
    return {
      accepted: false,
      rejection: {
        reason: 'agent_not_allowed',
        skillName: 'learning-command',
        suggestions: []
      }
    }
  }
  if (session.mode === 'learn') {
    const { ensureLearningDatabaseReady } = await import('../../learning/LearningDbHost')
    await ensureLearningDatabaseReady()
  }
  // 接力入场（判别联合收窄）不构成用户新授权：不落盘、不建新 run，
  // 只接管协调器已持久化的 queued 预约。
  let relayRunId: string | undefined
  let relayTrigger: SubagentRelayTrigger | null = null
  if (params.internalRelay !== undefined) {
    // 退出期间不再接管接力执行；queued 预约由原状保留，下次启动对账后接管
    if (isSubagentsShuttingDown()) return { accepted: true }
    // 预约已消失/已取代/已执行/身份不符时静默 no-op，避免对同一通知重复接力或误占他人 turn
    const reservation = runCoordinator.getSnapshot(params.internalRelay.relayRunId)
    if (
      !reservation ||
      reservation.sessionId !== params.sessionId ||
      !reservation.relayTrigger ||
      reservation.status !== 'queued' ||
      reservation.turnStartedAt !== undefined
    ) {
      return { accepted: true }
    }
    relayRunId = params.internalRelay.relayRunId
    relayTrigger = reservation.relayTrigger
  }
  if (isPublicUserMessageParams(params)) {
    // 无效 slash 在入口锁之前本地拒绝：不排队、不落盘、不建 run、不调模型。
    // registry 先对齐本会话工作区，避免用错工作区的目录误拒项目技能。
    const slashRejection = preflightSlashRejection(
      params,
      session,
      ensureSkillRegistryForWorkspace(projectPath),
      regenerateUser
    )
    if (slashRejection) {
      return { accepted: false, rejection: slashRejection }
    }
  }

  try {
    if (handleEntryLock(params, deps, onUserMessagePersisted !== undefined)) {
      return isPublicUserMessageParams(params) ? { accepted: true, queued: true } : { accepted: true }
    }
  } catch (error) {
    if (!isPublicUserMessageParams(params) || params.branch || onUserMessagePersisted) throw error
    return { accepted: false, queueError: error instanceof Error ? error.message : String(error) }
  }

  if (nativeCommand?.command.execution === 'local' && isPublicUserMessageParams(params)) {
    if (branch) invalidateBranch()
    const result = executePlanCommand({
      sessionId: params.sessionId,
      content: params.content,
      branchParent,
      ...(params.userMessageId !== undefined ? { userMessageId: params.userMessageId } : {})
    })
    if (result.accepted) {
      onUserMessagePersisted?.()
      onQueuedInputAccepted?.()
    }
    if (branch) getWorkspaceService().conversationBranchChanged(params.sessionId)
    return result
  }

  // 会话有效模型：会话覆盖优先，否则跟随全局最近选择；注册表不可解析时回退全局 client
  const sessionModelConfig = resolveSessionModelConfig(session)
  const modelClient = sessionModelConfig ? createModelClient(sessionModelConfig) : getModelClient()
  if (!modelClient) {
    throw new Error('模型未配置，请先在侧边栏底部设置中配置并连接模型。')
  }

  if (isRegenerate && (regenerateUser?.blocks?.some(block => block.type === 'image') || params.images?.length)) {
    throw new Error('重新生成暂不支持含图片的消息')
  }

  const sessionsDir = sessionStore.getSessionsDir()
  const novaSettings = loadNovaSettings()


  // 在闭包中捕获本次调用的全部上下文，后续所有操作只读这些值
  const capturedSessionId = params.sessionId
  const capturedMode = session.mode
  const capturedPermissionMode = session.permissionMode
  const capturedWorkspaceRoot = projectPath
  const capturedSessionsDir = sessionsDir

  // 读取会话有效配置以获取模型上下文窗口上限，用于动态压缩阈值
  const persistedConfig = sessionModelConfig ?? loadModelConfig(app.getPath('userData'))
  const supportsVision = resolveSupportsVision(
    persistedConfig?.modelId ?? '',
    persistedConfig?.supportsVision
  )
  if (params.images && params.images.length > 0 && !supportsVision) {
    throw new Error(
      '当前模型不支持图片输入。请切换到支持视觉的模型后再发送图片，或仅发送文字。'
    )
  }
  refreshRuntimeTavilyApiKey()

  // 仅提前取得协调器；所有会抛错的装配和输入准备完成后才创建 run。
  const executionRegistry = getRunExecutionRegistry()

  // 真实用户入场取代未执行的接力预约：预约消息已在历史中（接收事实不重复投递），
  // 用户的新 turn 本身就会接管这些通知。
  if (params.internalRelay === undefined) {
    try {
      getSubagentDeliveryCoordinator().supersedeQueuedRelayReservations(params.sessionId)
    } catch (error) {
      console.error('[AgentTurnService] 取代接力预约失败:', error)
    }
  }

  // session 持久化副作用留在 TurnService：factory 只装配，不写 session
  const promptCacheKey = sessionStore.ensureCacheRoutingKey(params.sessionId) ?? undefined
  if (promptCacheKey) {
    session.cacheRoutingKey = promptCacheKey
  }

  if (session.codeIndexEnabled) {
    const workspaceState = getWorkspaceService().getState()
    // 同根会话切换不会发 root-change；只允许当前会话启动，避免旧 turn 重开已关闭工作区。
    if (
      workspaceState.currentSessionId === params.sessionId &&
      workspaceState.currentProjectPath === projectPath &&
      getCodeContextQueryPort(projectPath) === null
    ) {
      ensureCodeGraphForWorkspace(projectPath)
    }
  }

  let spawnSubagentPort: SpawnSubagentPort | undefined
  const capturedSnapshot = session.memorySnapshot === undefined
  onMemoryExtractTurnStarted(session.id)
  session.memorySnapshot = prepareSessionMemorySnapshot(session, novaSettings.memoryEnabled, Date.now(), captureMemorySnapshot)
  const mcpTools = session.mode !== 'learn'
    ? await prepareWorkspaceMcpTools({ workspaceRoot: projectPath })
    : undefined
  const prepared = prepareAgentRuntime({
    session: retryUser ? { ...session, currentLeafId: retryUser.parentId ?? null }
      : branchParent ? { ...session, currentLeafId: branchParent.parentId } : session,
    ignoreContextSnapshot: !!branch || !!retryUser,
    sessionStore,
    sessionId: params.sessionId,
    projectPath,
    sessionsDir,
    novaSettings,
    modelClient,
    ...(persistedConfig ? { modelConfig: persistedConfig } : {}),
    getImageStore,
    // readState 按会话隔离：同会话跨 turn 复用，不同会话互不污染
    readState: getReadStateForSession(params.sessionId),
    pendingAskQuestions,
    runCoordinator,
    promptCacheKey,
    onIdleSettled: () => retireIdleLoopIfMatch(params.sessionId, loopForRun),
    getSpawnSubagentPort: () => spawnSubagentPort,
    getCodeContextQueryPort: () => getCodeContextQueryPort(projectPath),
    ...(mcpTools ? { mcpTools } : {})
  })
  // 本 turn 专属 AgentLoop（局部变量，不污染模块级状态，并发 turn 各自独立）
  const loopForRun = prepared.agentLoop
  const { eventBus, modelPool, runRefs, frozenPrompt } = prepared
  const deliveryCoordinator = getSubagentDeliveryCoordinator()
  const previous = !branch && session.mode !== 'learn' && !params.internalRelay
    ? selectLatestEffectiveRunOnActiveBranch(
        runCoordinator.listSnapshotsForSession(params.sessionId),
        new Set(activePath.map(message => message.id))
      )
    : null
  if (params.internalResume && previous?.runId !== params.internalResume.fromRunId) {
    throw new Error('会话分支或轮次已变化，请重试')
  }
  const recoveryInputs = !branch && session.mode !== 'learn'
    ? buildRecoveryInputs(previous, getSubagentLifecycleCoordinator().listRecoverableChildrenForParent(
        session.id, previous?.runId ?? null
      ), params.internalResume !== undefined)
    : []
  attachTurnInputReceiver(loopForRun, recoveryInputs, deliveryCoordinator, {
    sessionId: capturedSessionId,
    mode: capturedMode,
    permissionMode: capturedPermissionMode,
    workspaceRoot: capturedWorkspaceRoot,
    sessionsDir: capturedSessionsDir,
    eventBus,
    getMainWindow,
    getRunRefs: () => runRefs
  }, url => resolveToDataUrl(getImageStore(), url))
  const turnExecutor = new AgentTurnExecutor(runCoordinator, executionRegistry)
  spawnSubagentPort = createTurnSubagentHost(session, () => prepared, deps)
  if (session.frozenSystemPrompt !== frozenPrompt || capturedSnapshot) {
    session.frozenSystemPrompt = frozenPrompt
    sessionStore.save(session)
  }

  // 构建用户消息内容（含图片时为 ContentBlock[]，否则为 string）
  // 用户原文独立落盘；当时的投递注入随 assistant 草稿保存。
  let sendContent: string | ContentBlock[]
  let persistContent: string | SerializableContentBlock[] | null = null
  let persistBlocks: MessageBlock[] = []
  let turnUserMessageId: string | undefined
  // 用户原文：content 只在用户变体上必填，接力变体没有；此处一次性收敛为 string
  let userContent = ''
  if (params.internalRelay !== undefined) {
    userContent = ''
  } else if (trustedDelivery) {
    userContent = trustedDelivery.displayText
  } else if (isPublicUserMessageParams(params)) {
    userContent = params.content
  }

  if (relayTrigger !== null) {
    // 冻结批次正文已作为 runtime_input 随接力消息落盘，turn 只需要内部指令
    turnUserMessageId = relayTrigger.receiveMessageId
    sendContent = RELAY_TASK_INSTRUCTION
  } else if (params.internalResume) {
    sendContent = ''
  } else if (isRegenerate) {
    const parentUser = regenerateUser!
    turnUserMessageId = parentUser.id
    sendContent = extractTextFromSerializableContent(parentUser.content)
  } else if (params.images && params.images.length > 0) {
    // 主进程双门闩：非视觉模型拒绝写入会话，避免 image_url 污染历史导致整段会话废掉。
    // 磁盘上已有的 nova-image 资产不在此删除；发 API 时由 visionProjection 按能力剥离。
    if (!supportsVision) {
      throw new Error(
        '当前模型不支持图片输入。请切换到支持视觉的模型后再发送图片，或仅发送文字。'
      )
    }
    // img.data 是 nova-image:// URL（渲染层上传时已落盘）。
    // 持久化只存 URL（几十字节）；发给模型时再把 URL 临时转回 base64 data URL。
    const imageReader = getImageStore()

    sendContent = [
      { type: 'text', text: params.content },
      ...params.images.map(img => ({
        type: 'image_url' as const,
        // 模型 API 仅认识 http(s) URL 或 data URL，nova-image:// 需转回 base64
        image_url: { url: resolveToDataUrl(imageReader, img.data, img.mimeType) }
      }))
    ]

    // 持久化：content 与 blocks 都只存 nova-image:// URL，不再内联 base64
    persistContent = [
      { type: 'text', text: params.content },
      ...params.images.map(img => ({
        type: 'image_url' as const,
        image_url: { url: img.data }
      })) as SerializableContentBlock[]
    ]
    persistBlocks.push({ type: 'text', content: params.content })
    persistBlocks.push(...params.images.map(img => ({
      type: 'image' as const,
      fileName: img.fileName,
      dataUrl: img.data,
      mimeType: img.mimeType
    })))
  } else if (trustedDelivery) {
    // 学习投递：用户看到的短句落盘，指令只发给模型并记入投递事实
    sendContent = trustedDelivery.modelInput
    persistContent = trustedDelivery.displayText
  } else {
    // 持久化保留用户原始输入；slash 调度由 resolveAgentTurnRoute 在 startRun 前解析
    sendContent = userContent
    persistContent = userContent
  }

  // Turn 路由：在 startRun 和用户消息落盘前确定实际执行类型
  const turnRoute = params.internalResume ? agentRoute() : resolveAgentTurnRoute({
    content: sendContent,
    mode: session.mode,
    skillRegistry: prepared.skillRegistry,
    workspacePath: projectPath,
    regenerate: isRegenerate,
    hasImages: (params.images?.length ?? 0) > 0,
    pilotSkillIds: session.mode === 'pilot' ? loadNovaSettings().pilotSkillIds : undefined
  })
  // 新发送已在入口锁前 preflight；此处兜底重发（regenerate 取叶子文本）的拒绝。
  // 拒绝不落盘、不建 run、不进执行器。
  if (turnRoute.kind === 'slash_rejected') {
    return { accepted: false, rejection: turnRoute.rejection }
  }

  // 用户消息持久化（在 route 解析和并发限制之后，startRun 之前）
  // 接力消息在接纳时已持久化，此处跳过以免重复投递。
  if (params.internalRelay === undefined && !isRegenerate && persistContent !== null) {
    // 追加前记录是否已有含文字的用户消息（用于首条文字消息自动生成标题）
    const hadTextUserMsg = session.messages.some(
      m => m.role === 'user' && extractTextFromSerializableContent(m.content).trim() !== ''
    )

    if (trustedDelivery) {
      turnUserMessageId = trustedDelivery.userMessageId
    } else if (isPublicUserMessageParams(params)) {
      turnUserMessageId = params.userMessageId ?? `msg_${Date.now()}_user`
    } else {
      turnUserMessageId = `msg_${Date.now()}_user`
    }
    const userMessage: SessionMessageAppend = {
      // 与 renderer 乐观消息共用 id，避免分叉/编辑时「目标不在激活路径」
      id: turnUserMessageId,
      role: 'user',
      content: persistContent,
      blocks: persistBlocks.length > 0 ? persistBlocks : undefined,
      timestamp: Date.now()
    }
    const wasDraft = sessionStore.isDraft(params.sessionId)
    if (branch) invalidateBranch()
    const userAppend = sessionStore.appendMessageFast(params.sessionId, userMessage, branchParent)
    if (userAppend.ok) onUserMessagePersisted?.()
    if (userAppend.ok && userAppend.status === 'already_exists') {
      // 崩溃窗口：append 返回 already_exists 但 turn 未建 run 时，
      // 按是否已绑定到既有 run 来决定是否跳过执行
      const boundRunKind = (): ReturnType<typeof resolveLearningDeliveryOutcome> | 'active' | null => {
        const boundAssistant = [...session.messages].reverse().find(m => {
          if (m.role !== 'assistant') return false
          const msg = m as { userDelivery?: { userMessageId: string } }
          return msg.userDelivery?.userMessageId === turnUserMessageId
        })
        if (boundAssistant) {
          const message = boundAssistant as { interrupted?: boolean; isError?: boolean }
          const messageOutcome = message.interrupted ? 'interrupted' : message.isError ? 'failed' : 'completed'
          const boundRun = runCoordinator.listSnapshotsForSession(params.sessionId)
            .find(snapshot => snapshot.messageId === boundAssistant.id)
          if (boundRun && !isTerminalRunStatus(boundRun.status)) return 'active'
          return boundRun ? resolveLearningDeliveryOutcome(messageOutcome, boundRun) : messageOutcome
        }
        const activeSnapshots = runCoordinator.listSnapshotsForSession(params.sessionId)
        const draftBound = activeSnapshots.some(
          snap =>
            !isTerminalRunStatus(snap.status) &&
            snap.turnDraft?.userDelivery?.userMessageId === turnUserMessageId
        )
        return draftBound ? 'active' : null
      }
      const boundKind = boundRunKind()
      if (boundKind && (!trustedDelivery || boundKind === 'completed' || boundKind === 'active')) {
        // 已完成的重复投递只补对账；在途轮次不能提前记为已学或已送达。
        if (trustedDelivery && boundKind !== 'active') {
          const progress = (await import('../../learning/LearningDbHost')).getLearningProgressOrNull()
          if (progress) {
            const { settleLearningDelivery } = await import('../../learning/LearningHost')
            await settleLearningDelivery(progress, {
              commandId: trustedDelivery.commandId,
              outcome: boundKind,
              snapshotHash: trustedDelivery.snapshotHash
            }).catch(() => undefined)
          }
        }
        console.info(`[AgentTurnService] already_exists 且已绑定，跳过重复执行: userMessageId=${turnUserMessageId}`)
        return { accepted: true }
      }
      console.info(`[AgentTurnService] already_exists 但无绑定，复用既有消息继续: userMessageId=${turnUserMessageId}`)
    } else if (!userAppend.ok) {
      throw new Error(`用户消息持久化失败: ${userAppend.error}`)
    }

    // 首条含文字的用户消息后自动生成标题，并刷新侧边栏列表
    if (!hadTextUserMsg) {
      const newText = extractTextFromSerializableContent(persistContent).trim()
      if (newText !== '') {
        const title = generateSessionTitleFromText(newText)
        if (sessionStore.updateTitle(params.sessionId, title, 'generated') && !wasDraft) {
          getWorkspaceService().refreshAvailableSessions()
        }
      }
    }
    if (branch) getWorkspaceService().conversationBranchChanged(params.sessionId)
    else if (wasDraft || capturedSnapshot) getWorkspaceService().refreshAvailableSessions()
  }
  if (!turnUserMessageId && !params.internalResume) {
    throw new Error('轮次执行缺少持久化用户消息坐标')
  }

  // 常驻黑匣子：stall 只认「RunCoordinator=running 且 heartbeat 超时」
  // 设 NOVA_STALL_DEBUG=0 可静默。详见 shared/diagnostics/stallDetector.ts
  const stallMark = createEventStallDetector({
    getRunLiveness: () => {
      try {
        return getRunCoordinator().getStallLiveness(runRefs.runId)
      } catch {
        return null
      }
    }
  })

  let persistenceFailure: { error: unknown; messageId: string } | null = null

  eventBus.on((event: AgentEvent) => {
    handleAgentEvent(event, {
      runCoordinator,
      runId: runRefs.runId,
      resourceOwnerRunId: runRefs.resourceOwnerRunId,
      executionGeneration: runRefs.executionGeneration,
      sessionId: capturedSessionId,
      mode: capturedMode,
      permissionMode: capturedPermissionMode,
      workspaceRoot: capturedWorkspaceRoot,
      sessionsDir: capturedSessionsDir,
      eventBus,
      getMainWindow,
      stallMark,
      isPersistenceFailed: () => persistenceFailure !== null,
      onPersistenceFailure: (error, failedEvent) => {
        if (persistenceFailure) return
        const messageId =
          'messageId' in failedEvent && typeof failedEvent.messageId === 'string'
            ? failedEvent.messageId
            : ''
        persistenceFailure = { error, messageId }
        console.error(
          `[AgentTurnService] 运行状态持久化失败，中止本轮 session=${capturedSessionId} run=${runRefs.runId}:`,
          error
        )
        loopForRun.cancel()
      },
      ...(params.internalResume && session.currentLeafId ? { continuationParentId: session.currentLeafId } : {})
    })
    if (
      !persistenceFailure &&
      onQueuedInputAccepted &&
      event.type === 'user_delivery' &&
      event.facts.userMessageId === turnUserMessageId &&
      runCoordinator.getSnapshot(runRefs.runId)?.turnDraft?.userDelivery?.userMessageId === turnUserMessageId
    ) {
      onQueuedInputAccepted()
    }
  })

  // 工具轨迹采集（memoryEnabled 一键统控；巩固落盘由会话生命周期 / LLM 提炼触发）
  // 学习会话不进入通用记忆体系，杜绝尝试作答与教练出题核对污染主开发记忆
  if (novaSettings.memoryEnabled && capturedWorkspaceRoot && !isMemoryExcludedSessionState(session)) {
    ensureObservationCaptureForSession(params.sessionId, capturedWorkspaceRoot)
    subscribeObservationCapture(eventBus, params.sessionId)
  }

  // Execution：startRun 起的全部出口必须汇入同一 cleanup（registry / loop 索引 / streams）。
  // 同会话的「未 settled 执行」已在入口锁 isSessionTurnInProgress 中拦截（进入 steering queue）；
  // 不同会话允许并发持有各自执行句柄，此处不再做全局互斥。

  // 执行前销毁上一轮 idle loop：否则其空闲压缩计时器会在本轮执行中提交，抢跑压缩版本号
  retireIdleLoopForSession(params.sessionId)

  let turnResult: Awaited<ReturnType<AgentTurnExecutor['execute']>>
  try {
    // @ 文件引用：模型侧任务注入提示行（用户消息落盘保持纯净）
    let modelTask: string | ContentBlock[] = sendContent
    if (typeof modelTask === 'string') {
      const refs = extractFileReferences(modelTask)
      if (refs.length > 0) modelTask = buildFileReferencePrefix(refs) + modelTask
    }

    const budgetLimit = resolveRunTreeBudgetLimit(novaSettings.runTreeBudget)
    turnResult = await turnExecutor.execute({
      agentLoop: loopForRun,
      task: modelTask,
      route: turnRoute,
      sessionId: params.sessionId,
      workingDirectory: projectPath,
      isolation: 'shared',
      runRefs,
      ...(budgetLimit ? { budgetLimit } : {}),
      // 接力 run 身份在接纳时已持久化：executor 的 startRun 按 runId 幂等复用 queued 快照，
      // 再由 markRunning 完成「先持久再执行」的 queued → running。
      ...(relayRunId ? { runId: relayRunId } : {}),
      userMessageId: turnUserMessageId,
      ...(params.internalResume ? { continueFromHistory: true } : {}),
      // 学习投递与原生命令的任务文本不同于落盘原文：记录实际输入，恢复时逐字复现。
      ...((trustedDelivery && trustedDelivery.modelInput !== trustedDelivery.displayText) ||
        (turnRoute.kind === 'agent' && turnRoute.dispatch.kind === 'command')
        ? { recordDeliveredInput: true }
        : {}),
      onStarted: (context) => {
        if (isRegenerate && branchParent) {
          invalidateBranch()
          sessionStore.setCurrentLeaf(params.sessionId, branchParent.parentId)
          getWorkspaceService().conversationBranchChanged(params.sessionId)
        }
        agentLoopsByRunId.set(context.runId, loopForRun)
      },
      resolveOutcome: (outcome, context) => {
        if (!persistenceFailure) return outcome
        const encoded = encodeLocalPersistenceError(persistenceFailure.error)
        const errorMessageId =
          persistenceFailure.messageId ||
          context.snapshot.messageId ||
          `msg_err_${Date.now()}`
        forwardEventToRenderer(getMainWindow(), {
          type: 'error',
          messageId: errorMessageId,
          error: encoded,
          sessionId: capturedSessionId
        })
        try {
          persistLocalFailureNotice(capturedSessionId, errorMessageId, encoded, {
            runId: context.runId,
            executionGeneration: context.executionGeneration
          })
        } catch (persistError) {
          console.error('[AgentTurnService] 本地失败提示落盘失败:', persistError)
        }
        return { status: 'interrupted', reason: encoded }
      },
      afterOutcome: (outcome) => {
        // incomplete 轮次同样已结束（被停止策略截断），对话内容照样值得固化
        if (outcome.status === 'completed' || outcome.status === 'incomplete') {
          onUserTurnCompleteForExtract(params.sessionId, projectPath)
        }
        if (outcome.status === 'completed' && isDevelopmentMode(capturedMode) && turnUserMessageId) {
          const userMessageId = turnUserMessageId
          const devMessageId = runRefs.runId ? runCoordinator.getSnapshot(runRefs.runId)?.messageId : undefined
          // 本轮无活跃 checkpoint manifest 时跳过动态加载 LearningSourceChangeHost 与整会话读盘。
          const hasManifest = devMessageId
            ? existsSync(getManifestPath(sessionStore.getSessionsDir(), capturedSessionId, devMessageId))
            : true
          if (hasManifest) {
            void import('../../learning/LearningSourceChangeHost')
              .then(({ recordDevelopmentTurnChanges }) => recordDevelopmentTurnChanges({
                workspaceRoot: capturedWorkspaceRoot,
                sessionId: capturedSessionId,
                userMessageId,
                ...(devMessageId ? { devMessageId } : {})
              }))
              .catch(error => console.error('[AgentTurnService] 记录学习出处改动失败:', error))
          }
        }
      },
      onCleanup: (context) => {
        agentLoopsByRunId.delete(context.runId)
        dismissPendingAskQuestionsForRun(context.runId)
        planReviewWaiters.cancelForRun(context.runId)
        disposeTurnStreams(context.runId, context.executionGeneration)
        writerLeaseRegistry.release(context.resourceOwnerRunId)
        // 学习停点门禁按 run 计数，run 结束即释放，避免进程内累积
        releaseCheckpointSlot(context.runId)
      }
    })
  } finally {
    if (loopForRun.hasPendingIdleCompaction()) {
      idleLoopsBySession.set(params.sessionId, loopForRun)
    } else {
      loopForRun.dispose()
    }
    const snapshot = runRefs.runId
      ? (() => {
          try {
            return runCoordinator.getSnapshot(runRefs.runId)
          } catch (err) {
            console.error('[AgentTurnService] 终态读取 run 快照失败:', err)
            return null
          }
        })()
      : null
    if (
      snapshot &&
      (snapshot.status === 'cancelled' || snapshot.status === 'interrupted' || snapshot.status === 'failed')
    ) {
      try {
        const archived = sessionStore.archiveTodosForRun(params.sessionId, snapshot.runId, snapshot.status)
        if (archived) {
          forwardEventToRenderer(getMainWindow(), {
            type: 'todos_updated',
            sessionId: params.sessionId,
            todos: archived.todos,
            view: {
              mode: 'full',
              todos: archived.todos.map(todo => ({ ...todo })),
              hiddenBefore: 0,
              hiddenAfter: 0,
              changed: 0
            },
            meta: archived.meta
          })
        }
      } catch (err) {
        console.error('[AgentTurnService] 封存未完成任务清单失败:', err)
      }
    }
    if (snapshot?.status === 'failed') pauseSessionInputQueue(params.sessionId, 'run_failed')
    else if (snapshot?.status === 'interrupted') pauseSessionInputQueue(params.sessionId, 'run_interrupted')
    if (snapshot?.status === 'completed') dispatchNextTurn(params.sessionId, deps)
    else if (snapshot?.status === 'failed' && session.mode === 'learn') drainLearningHandoff(params.sessionId, deps)

  }
  if (trustedDelivery) {
    const progress = (await import('../../learning/LearningDbHost')).getLearningProgressOrNull()
    if (progress) {
      const { settleLearningDelivery } = await import('../../learning/LearningHost')
      const outcome = resolveLearningDeliveryOutcome(turnResult.outcome.status, runCoordinator.getSnapshot(runRefs.runId))
      // 只有 completed 记账快照并点亮选主题进度；其他终态保留待恢复意图。
      try {
        await settleLearningDelivery(progress, {
          commandId: trustedDelivery.commandId,
          outcome,
          snapshotHash: trustedDelivery.snapshotHash
        })
      } catch (error) {
        console.error(
          `[AgentTurnService] 学习交付完成标记失败，留待 resume 续接 commandId=${trustedDelivery.commandId}:`,
          error
        )
      }
    }
  }
  return { accepted: true }
}

/**
 * slash 发送 preflight：无效输入在入口锁之前本地拒绝，不排队。
 * regenerate 取激活叶子文本判定；含图片走 ContentBlock[]（passthrough），不拒绝。
 * 叶子缺失等输入错误留给既有 preflight 抛错，这里只看 slash 本身。
 */
function preflightSlashRejection(
  params: SendAgentMessageUserParams,
  session: Pick<SessionData, 'mode' | 'workspaceRoot'>,
  skillRegistry: SkillRegistry,
  regenerateUser?: SessionData['messages'][number]
): SkillSlashRejection | NativeCommandRejection | null {
  if (params.images?.length && !parseNativeCommand(params.content)) return null
  const text = regenerateUser ? extractTextFromSerializableContent(regenerateUser.content) : params.content
  const route = resolveAgentTurnRoute({
    content: text,
    mode: session.mode,
    skillRegistry,
    workspacePath: session.workspaceRoot,
    regenerate: params.branch?.kind === 'regenerate',
    hasImages: (params.images?.length ?? 0) > 0,
    pilotSkillIds: session.mode === 'pilot' ? loadNovaSettings().pilotSkillIds : undefined
  })
  return route.kind === 'slash_rejected' ? route.rejection : null
}

function handleEntryLock(
  params: SendAgentMessageParams, deps: SendAgentMessageDeps, startingQueuedInput: boolean
): boolean {
  if (!isSessionTurnInProgress(params.sessionId, params.internalRelay
    ? { excludeRunId: params.internalRelay.relayRunId }
    : undefined)) return false
  if (params.internalRelay) return true
  if (params.internalResume || startingQueuedInput || params.branch) throw new Error('会话正在运行，请稍后再试')
  if ('trustedLearningDelivery' in params && params.trustedLearningDelivery) {
    enqueueLearningHandoff(params)
  } else if (isPublicUserMessageParams(params)) {
    const submissionId = params.userMessageId ?? randomUUID()
    queueActiveInput({ ...params, submissionId, mode: params.mode ?? 'queue' }, deps, params.userMessageId)
  }
  return true
}

/**
 * 销毁该会话当前托管的 idle loop（若有）。
 *
 * 与 disposeIdleLoopForSession（供外部取消/删除调用）共享实现，区别在于语义：
 * - retire：新 turn 接替旧 loop（同会话天然串行，旧的不再有用）
 * - dispose：会话层面主动终止，idle 压缩窗口不再需要
 */
function retireIdleLoopForSession(sessionId: string): void {
  const loop = idleLoopsBySession.get(sessionId)
  if (loop) retireIdleLoopIfMatch(sessionId, loop)
}

function validateQueuedInput(input: InputQueueSubmission) {
  if (!input.content.trim() && !input.images?.length) throw new Error('请输入消息或添加图片')
  const session = getSessionStore().loadMetadata(input.sessionId)
  if (!session || session.kind !== 'primary' || session.mode === 'learn') throw new Error('当前会话无法排队发送消息')
  if (isSubagentsShuttingDown() || getSessionStore().getControlIntent(input.sessionId)) {
    throw new Error('会话正在停止或切换分支，请稍后再试')
  }
  if (input.images?.length) {
    const config = resolveSessionModelConfig(session) ?? loadModelConfig(app.getPath('userData'))
    if (!resolveSupportsVision(config?.modelId ?? '', config?.supportsVision)) {
      throw new Error('当前模型不支持图片输入')
    }
  }
  return session
}

function activeRunForQueue(sessionId: string): RunSnapshot {
  const run = getRunCoordinator().getSnapshotForSession(sessionId)
  if (!run || isTerminalRunStatus(run.status) || run.status === 'cancelling') {
    throw new Error('会话正在停止或切换分支，请稍后再试')
  }
  return run
}

function validateSteering(
  content: string, session: Pick<SessionData, 'mode' | 'workspaceRoot'>, run?: RunSnapshot | null
): void {
  if (parseNativeCommand(content) || parseSlashCommand(content, ensureSkillRegistryForWorkspace(session.workspaceRoot), session.mode).matched) {
    throw new Error('命令或技能需等待本轮结束后执行，请切换为排队发送')
  }
  if (run?.pendingInteractions.some(i =>
    i.type !== 'askQuestion' && (i.status === 'pending' || i.status === 'submitting'))) {
    throw new Error('请先处理权限或计划审批，或将消息加入排队')
  }
}

function queueActiveInput(input: InputQueueSubmission, deps: SendAgentMessageDeps, userMessageId?: string): InputQueueSubmitResult {
  const { sessionId, submissionId } = input
  const session = validateQueuedInput(input)
  const queue = getSessionInputQueue()
  const existing = queue.list(sessionId).find(item => item.submissionId === submissionId)
  if (existing) return { kind: 'queued', item: projectInputQueueItem(existing) }
  const facts = readSessionInputFacts(sessionId)
  if (facts?.steeringIds.has(submissionId) || (userMessageId && facts?.messageIds.has(userMessageId))) {
    return { kind: 'consumed' }
  }

  const run = activeRunForQueue(sessionId)
  if ((input.expectedRunId !== undefined && input.expectedRunId !== run.runId) ||
      (input.expectedGeneration !== undefined && input.expectedGeneration !== run.executionGeneration)) {
    throw new Error('运行轮次已变化，请重试')
  }
  const waiting = run.pendingInteractions.filter(i => i.status === 'pending' || i.status === 'submitting')
  const answeringQuestion = waiting.length > 0 && waiting.every(i => i.type === 'askQuestion') && !queue.view(sessionId).paused
  const mode = answeringQuestion ? 'steer' : input.mode
  if (mode === 'steer') validateSteering(input.content, session, run)
  else {
    const rejection = preflightSlashRejection(input, session, ensureSkillRegistryForWorkspace(session.workspaceRoot))
    if (rejection) throw new Error(slashRejectionText(rejection))
  }

  const imageRefs: PersistedQueueImageRef[] = []
  const images = input.images?.length ? deps.getImageStore() : undefined
  let item: ReturnType<typeof queue.submit>
  try {
    if (images) for (const image of input.images ?? []) {
      imageRefs.push({ fileName: image.fileName, mimeType: image.mimeType, dataUrl: images.copyForInputQueue(sessionId, image.data) })
    }
    item = queue.submit({
      sessionId, submissionId, userMessageId, content: input.content, mode,
      expectedRunId: run.runId, ...(imageRefs.length ? { imageRefs } : {})
    })
  } catch (error) {
    for (const ref of imageRefs) images?.discardQueuedCopy(sessionId, ref.dataUrl)
    throw error
  }
  if (answeringQuestion) {
    try { dismissPendingAskQuestionsForSession(sessionId, getRunCoordinator()) } catch (error) {
      console.error('[AgentTurnService] 引导已入队，关闭提问失败:', error)
    }
  }
  return { kind: 'queued', item: projectInputQueueItem(item) }
}

function submitSubagentSteering(input: Parameters<RuntimeInputSteerPort>[0], deps: SendAgentMessageDeps): void {
  const run = activeRunForQueue(input.sessionId)
  if (run.sessionId !== input.sessionId || run.runId !== input.runId ||
      run.executionGeneration !== input.executionGeneration ||
      !getRunCoordinator().isExecutionCurrent(input.runId, input.executionGeneration) ||
      getSessionStore().getControlIntent(input.sessionId)) {
    throw new Error('子任务轮次已变化，请重试')
  }
  if (!input.content.trim() && !input.images?.length) throw new Error('请输入引导内容')
  const child = getSessionStore().load(input.sessionId)
  if (child?.kind !== 'subagent') throw new Error('子会话不可用')
  validateSteering(input.content, child, run)
  if (readSessionInputFacts(input.sessionId)?.steeringIds.has(input.submissionId)) return
  const queue = getSessionInputQueue()
  if (queue.list(input.sessionId).some(item => item.submissionId === input.submissionId)) return
  if (queue.view(input.sessionId).paused) throw new Error('该子任务的输入队列已暂停')
  const imageRefs: PersistedQueueImageRef[] = []
  const images = input.images?.length ? deps.getImageStore() : undefined
  try {
    if (images) {
      const registry = loadLlmRegistry(app.getPath('userData'))
      const config = registry && child.subagent.header && resolveChildModelFromHeader(registry, child.subagent.header).modelConfig
      if (!config || !resolveSupportsVision(config.modelId, config.supportsVision)) throw new Error('子任务模型不支持图片输入')
      for (const { fileName, mimeType, data } of input.images ?? []) {
        imageRefs.push({ fileName, mimeType, dataUrl: images.copyForInputQueue(input.sessionId, data, input.imageSourceSessionId) })
      }
    }
    queue.submit({
      sessionId: input.sessionId, content: input.content, submissionId: input.submissionId,
      actor: input.actor, mode: 'steer', expectedRunId: input.runId, ...(imageRefs.length ? { imageRefs } : {})
    })
  } catch (error) {
    for (const ref of imageRefs) images?.discardQueuedCopy(input.sessionId, ref.dataUrl)
    throw error
  }
  if (run.pendingInteractions.some(item => item.type === 'askQuestion' && item.status === 'pending')) {
    try { dismissPendingAskQuestionsForSession(input.sessionId, getRunCoordinator()) } catch (error) {
      console.error('[AgentTurnService] 子任务引导已入队，关闭提问失败:', error)
    }
  }
}

export async function submitInputQueue(input: InputQueueSubmission, deps: SendAgentMessageDeps): Promise<InputQueueSubmitResult> {
  try {
    const userMessageId = `msg_${input.submissionId}_user`
    if (isSessionTurnInProgress(input.sessionId)) return queueActiveInput(input, deps, userMessageId)
    validateQueuedInput(input)
    const { sessionId, content, images } = input
    const existing = getSessionInputQueue().list(sessionId).find(item => item.submissionId === input.submissionId)
    if (existing) return { kind: 'queued', item: projectInputQueueItem(existing) }
    const facts = readSessionInputFacts(sessionId)
    if (facts?.steeringIds.has(input.submissionId) || facts?.messageIds.has(userMessageId)) return { kind: 'consumed' }
    return await new Promise<InputQueueSubmitResult>((resolve, reject) => {
      void sendAgentMessage({ sessionId, content, images, userMessageId }, deps, {
        onUserMessagePersisted: () => {
          resolve({ kind: 'started' })
          refreshQueuedUserMessage(sessionId)
        }
      })
        .then(result => resolve(result.accepted ? { kind: 'started' } : { kind: 'rejected', message: 'queueError' in result ? result.queueError : slashRejectionText(result.rejection) }))
        .catch(error => {
          console.error('[AgentTurnService] 排队输入启动失败:', error)
          reject(error)
        })
    })
  } catch (error) {
    return { kind: 'rejected', message: error instanceof Error ? error.message : String(error) }
  }
}

export function handleInputQueueCommand(command: InputQueueCommand, deps: SendAgentMessageDeps): InputQueueCommandResult {
  const { sessionId } = command
  const queue = getSessionInputQueue()
  const session = getSessionStore().loadMetadata(sessionId)
  if (!session || session.kind !== 'primary' || session.mode === 'learn') throw new Error('当前会话无法排队发送消息')
  if (command.action === 'list' || command.action === 'resume_paused') {
    queue.reconcileTransfers(sessionId, readSessionInputFacts)
  }
  switch (command.action) {
    case 'take_for_edit': {
      const item = queue.takeForEdit(sessionId, command.id)
      return item ? { kind: 'edit', item } : { kind: 'rejected', code: 'already_consumed' }
    }
    case 'set_mode': {
      const item = queue.list(sessionId).find(item => item.id === command.id)
      const active = command.mode === 'steer' && isSessionTurnInProgress(sessionId)
        ? activeRunForQueue(sessionId) : null
      if (command.mode === 'steer' && item) validateSteering(item.content, session, active)
      queue.setMode(sessionId, command.id, command.mode)
      if (active && !queue.view(sessionId).paused) dismissPendingAskQuestionsForSession(sessionId, getRunCoordinator())
      if (!active && command.mode === 'steer' && !queue.view(sessionId).paused) dispatchNextTurn(sessionId, deps, true)
      break
    }
    case 'remove': queue.remove(sessionId, command.id); break
    case 'reorder': queue.reorder(sessionId, command.id, command.beforeId); break
    case 'clear': queue.clear(sessionId); break
    case 'resume_paused': {
      if (getSessionStore().getControlIntent(sessionId) || isSubagentsShuttingDown()) {
        throw new Error('会话正在停止或切换分支，请稍后再试')
      }
      const run = isSessionTurnInProgress(sessionId) ? activeRunForQueue(sessionId) : null
      const facts = readSessionInputFacts(sessionId)
      if (facts) queue.reconcileAccepted(sessionId, facts)
      queue.resumePaused(sessionId)
      if (run) {
        if (hasPendingRunInteraction(run) && run.pendingInteractions
          .filter(i => i.status === 'pending' || i.status === 'submitting').every(i => i.type === 'askQuestion') &&
          queue.listPendingSteer(sessionId).length) dismissPendingAskQuestionsForSession(sessionId, getRunCoordinator())
      } else {
        dispatchNextTurn(sessionId, deps, true)
      }
      break
    }
  }
  return { kind: 'view', view: queue.view(sessionId) }
}

function drainLearningHandoff(sessionId: string, deps: SendAgentMessageDeps): boolean {
  if (isSessionTurnInProgress(sessionId)) return false
  const next = takeLearningHandoff(sessionId)
  if (!next) return false
  void sendAgentMessage(next, deps).catch(error => console.error('[AgentTurnService] 学习交接失败:', error))
  return true
}

function refreshQueuedUserMessage(sessionId: string): void {
  try {
    const workspace = getWorkspaceService()
    if (workspace.getState().currentSessionId === sessionId) workspace.bumpMessagesRevision()
  } catch (error) {
    console.error('[AgentTurnService] 刷新已接纳的用户消息失败:', error)
  }
}

function drainInputQueue(sessionId: string, deps: SendAgentMessageDeps, explicit: boolean): boolean {
  const queue = getSessionInputQueue()
  let head = queue.list(sessionId)[0]
  if (head?.transferToSessionId) {
    queue.reconcileTransfers(sessionId, readSessionInputFacts)
    head = queue.list(sessionId)[0]
  }
  if (!head || (head.error && !explicit)) return false
  const next = queue.markSending(sessionId, head.id)
  if (!next) return false
  let accepted = false
  const accept = () => {
    if (accepted) return
    accepted = true
    try {
      queue.removeConsumed(sessionId, [next.id])
    } catch (error) {
      console.error('[AgentTurnService] 更新已接纳的队列条目失败:', error)
    }
  }
  const reject = (message: string) => {
    queue.revertSending(sessionId, next.id, message)
    dispatchNextTurn(sessionId, deps)
  }
  void sendAgentMessage({
    sessionId, content: next.content, userMessageId: next.userMessageId,
    images: next.imageRefs?.map(ref => ({ fileName: ref.fileName, mimeType: ref.mimeType, data: ref.dataUrl }))
  }, deps, {
    onUserMessagePersisted: () => refreshQueuedUserMessage(sessionId),
    onQueuedInputAccepted: accept
  }).then(result => {
    if (!result.accepted) {
      reject('queueError' in result ? result.queueError : slashRejectionText(result.rejection))
    } else {
      if (accepted || readSessionInputFacts(sessionId)?.acceptedMessageIds.has(next.userMessageId)) {
        accept()
        dispatchNextTurn(sessionId, deps)
      } else {
        reject('轮次未接纳这条排队消息，请重试')
      }
    }
  }).catch(error => {
    if (!accepted) reject(error instanceof Error ? error.message : String(error))
    else console.error('[AgentTurnService] 队列轮次执行失败:', error)
  }).catch(error => console.error('[AgentTurnService] 恢复排队条目失败:', error))
  return true
}

function dispatchNextTurn(sessionId: string, deps: SendAgentMessageDeps, explicit = false): void {
  if (isSubagentsShuttingDown() || isSessionTurnInProgress(sessionId) || getSessionStore().getControlIntent(sessionId)) return
  const run = getRunCoordinator().getSnapshotForSession(sessionId)
  const latest = run?.relayTrigger && run.turnStartedAt === undefined
    ? getRunCoordinator().listSnapshotsForSession(sessionId).filter(item => !item.relayTrigger || item.turnStartedAt !== undefined).at(-1)
    : run
  const canAutoDispatch = !latest || latest.status === 'completed'
  if (!explicit && !canAutoDispatch) return
  try {
    if (drainInputQueue(sessionId, deps, explicit)) return
  } catch (error) {
    console.error('[AgentTurnService] 无法读取或发送排队消息:', error)
  }
  if (canAutoDispatch && !drainLearningHandoff(sessionId, deps)) startIdleRelay(sessionId, deps)
}

/** 接力 turn 的固定内部指令：通知正文已在接力消息的 runtime_input 块中。 */
const RELAY_TASK_INSTRUCTION =
  '[后台接力] 刚完成的后台子任务结果已作为运行时通知加入上下文。请继续推进当前工作；若有需要用户知晓的结论或需要用户决策的事项，直接说明。'

let idleRelayDeps: SendAgentMessageDeps | null = null
/** 按 relayRunId 的接管单飞：并发触发 join 同一 Promise。 */
const relayTakeovers = new Map<string, Promise<void>>()

export function configureIdleRelay(deps: SendAgentMessageDeps): void {
  idleRelayDeps = deps
}

/**
 * 空闲接力：后台子任务终态通知在父会话空闲时自动发起新 turn 处理。
 *
 * 是否接力、接力几次、批次内容由投递协调器的持久预约决定；此处只负责接管。
 */
function startIdleRelay(sessionId: string, deps: SendAgentMessageDeps): void {
  let admission: SubagentRelayAdmission | null
  try {
    admission = getSubagentDeliveryCoordinator().admitIdleRelay(sessionId)
  } catch (error) {
    console.error(`[AgentTurnService] 空闲接力接纳失败 session=${sessionId}:`, error)
    return
  }
  if (!admission) return
  void takeoverRelay(sessionId, admission.relayRunId, deps).catch(error => {
    console.error('[AgentTurnService] 空闲接力执行失败:', error)
  })
}

function takeoverRelay(sessionId: string, relayRunId: string, deps: SendAgentMessageDeps | null): Promise<void> {
  const existing = relayTakeovers.get(relayRunId)
  if (existing) return existing
  if (!deps) return Promise.resolve()
  const takeover = sendAgentMessage({ sessionId, internalRelay: { relayRunId } }, deps)
    .then(() => undefined)
    .catch(error => {
      getSubagentDeliveryCoordinator().settleRelayReservation(
        relayRunId, 'failed', error instanceof Error ? error.message : String(error)
      )
      throw error
    })
    .finally(() => relayTakeovers.delete(relayRunId))
  relayTakeovers.set(relayRunId, takeover)
  return takeover
}

/**
 * 给事件打上归属会话 id。
 *
 * 多数事件变体已声明可选 sessionId 字段；这里统一原地写入，避免每个 emit 点重复传参。
 * 事件是瞬态对象，写完后只在本次回调链路消费，不会跨会话重放，原地写安全。
 */
function stampSessionId(event: AgentEvent, sessionId: string): void {
  ;(event as { sessionId?: string }).sessionId = sessionId
}

/**
 * 子代理事件携带直接父会话归属：renderer 的会话门控据此把关键交互
 * （如权限请求）路由到父会话视图，不依赖 renderer 侧子会话列表的时序。
 */
function stampParentSessionId(event: AgentEvent, parentSessionId: string): void {
  if (event.type === 'permission_request') {
    event.parentSessionId = parentSessionId
  }
}

interface ForwardAgentEventContext {
  readonly runId: string
  readonly executionGeneration: number
  readonly sessionId: string
  /** 子代理事件携带直接父会话归属；主会话事件不设置 */
  readonly parentSessionId?: string
  readonly mode: Mode
  readonly permissionMode: PermissionMode
  readonly workspaceRoot: string
  readonly sessionsDir: string
  readonly eventBus: ReturnType<AgentLoop['getEventBus']>
  readonly getMainWindow: () => BrowserWindow | null
  readonly continuationParentId?: string
  readonly stallMark?: (eventType: string) => void
}

interface HandleAgentEventContext extends ForwardAgentEventContext {
  readonly runCoordinator: ReturnType<typeof getRunCoordinator>
  readonly resourceOwnerRunId: string
  readonly isPersistenceFailed?: () => boolean
  readonly onPersistenceFailure?: (error: unknown, event: AgentEvent) => void
}

/** 普通与 delegated turn 共用同一套 Run 投影和既有 renderer 事件顺序。 */
function handleAgentEvent(
  event: AgentEvent,
  context: HandleAgentEventContext
): void {
  if (context.isPersistenceFailed?.()) return
  if (!context.runCoordinator.isExecutionCurrent(context.runId, context.executionGeneration)) return
  try {
    applyAgentEventToRun(
      {
        runCoordinator: context.runCoordinator,
        runId: context.runId,
        resourceOwnerRunId: context.resourceOwnerRunId,
        sessionId: context.sessionId
      },
      event,
      () => {
        try {
          context.runCoordinator.touchHeartbeat(context.runId)
        } catch {
          // 事件投影不能因并发终态导致 renderer 事件丢失。
        }
        forwardAgentEvent(event, context)
      }
    )
  } catch (error) {
    if (context.onPersistenceFailure) {
      context.onPersistenceFailure(error, event)
      return
    }
    throw error
  }
}

function forwardAgentEvent(
  event: AgentEvent,
  context: ForwardAgentEventContext
): void {
  if (context.executionGeneration != null &&
      !getRunCoordinator().isExecutionCurrent(context.runId, context.executionGeneration)) return
  context.stallMark?.(event.type)
  stampSessionId(event, context.sessionId)
  if (context.parentSessionId) stampParentSessionId(event, context.parentSessionId)
  const sessionUsage = event.type === 'usage'
    ? getSessionStore().recordUsage(context.sessionId, event.usage, event.cacheProfileId)
    : undefined
  forwardEventToRenderer(context.getMainWindow(), event, sessionUsage)
  accumulateStreamEvent(context.sessionId, event, {
    mode: context.mode,
    permissionMode: context.permissionMode,
    workspaceRoot: context.workspaceRoot,
    sessionsDir: context.sessionsDir,
    eventBus: context.eventBus,
    getMainWindow: context.getMainWindow,
    runId: context.runId,
    executionGeneration: context.executionGeneration,
    continuationParentId: context.continuationParentId
  })
}
