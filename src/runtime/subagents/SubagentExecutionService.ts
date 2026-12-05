import { randomUUID } from 'crypto'
import { encodeLocalPersistenceError } from '../../shared/session/terminalErrorBlocks'
import type { SubagentInteractCommand, SubagentSteerCommand, TaskSteerOutcome } from '../../shared/subagents/interaction'
import { hasPendingRunInteraction } from '../../shared/run/canResume'
import type { ResumeSubagentCommand, ResumeSubagentResult } from '../../shared/subagents/recovery'
import {
  isDetachedSubagentDispatch,
  isRecoverableChildRun,
  isSubagentOnActiveBranch,
  listUncertainSubagentTools,
  resolveSubagentRunOwnership
} from './subagentRecovery'
import * as path from 'path'
import { containsWritePath, resolveWriteScope, writerLeaseRegistry, workspaceConflictResult } from '../workspace'
import { isReasoningEffort, normalizeReasoningEffort } from '../../shared/config'
import { isDeepStrictEqual } from 'util'
import type { AgentEvent, AgentLoop, EventBus } from '../agent'
import {
  AgentTurnExecutor,
  agentRoute,
  applyAgentEventToRun,
  type AgentTurnRunRefs
} from '../agent/turn'
import type { RunCoordinator } from '../run/RunCoordinator'
import {
  deriveChildSessionId,
  recoverSessionTurnDrafts,
  extractTextFromSerializableContent,
  getSessionActiveMessages,
  type SessionData,
  type SessionStore,
  type SubagentSessionData
} from '../sessions'
import {
  createFollowupSpawnIdentity,
  createSpawnIdentity,
  deriveFollowupUserMessageId
} from './identity'
import { settleSubagentToolCall } from './toolSettlement'
import {
  normalizeSubagentTitle,
  type FollowupSubagentCommand,
  type SpawnSubagentCommand,
  type SubagentExecutionResult,
  type SubagentFailureCode,
  type SubagentLineage,
  type SubagentOrigin,
  type SubagentPresentation,
  type SubagentProfileSnapshot,
  type SubagentSessionHeader,
  type SubagentSessionMetadata
} from '../../shared/subagents'
import {
  isHardTerminalRunStatus,
  isTerminalRunStatus,
  type RunSnapshot,
  type SubagentRunDispatch,
  type SubagentRunDispatchCallKind,
  type ToolCommitRecord
} from '../../shared/run/types'
import type { ToolInvocationRef } from '../tools/types'
import type { SessionControlIntent } from '../sessions/types'
import type { Mode, PersistedQueueImageRef } from '../../shared/session/types'
import type { SpawnSubagentContext, SpawnSubagentPort } from './ports'
import {
  applyHostArchiveCapabilities,
  resolveSubagentProfileSnapshot
} from './profileResolver'
import {
  projectSubagentAcceptanceResult,
  projectSubagentExecutionResult
} from './resultProjection'
import {
  SubagentScheduleRejectedError,
  type SubagentScheduler
} from './SubagentScheduler'
import { SubagentNicknameAllocator } from './SubagentNicknameAllocator'
import type { RuntimeInputSteerPort } from '../agent/turn/RuntimeInputSteerPort'

export interface PrepareSubagentTurnInput {
  readonly profile: SubagentProfileSnapshot
  readonly task: string
  readonly workingDirectory: string
  readonly isolation: SpawnSubagentCommand['isolation']
  readonly invocationRef?: ToolInvocationRef
  readonly childSession: SubagentSessionData
  readonly parentRunId: string
  readonly rootRunId: string
  readonly runRefs: Readonly<AgentTurnRunRefs>
  readonly userMessageId?: string
  readonly continuation?: SubagentEventContext['continuation']
}

/**
 * 所有子代理派遣共用的壁钟兜底：并发容量与用户可感知时长的护栏，
 * 不是任务规模预算；轮数预算由 profileResolver 按 permissionCeiling 分档。
 */
export const SUBAGENT_WALL_CLOCK_TIMEOUT_MS = 15 * 60 * 1000

export interface PreparedSubagentTurn {
  readonly agentLoop: AgentLoop
  readonly eventBus: EventBus
}

export interface SubagentEventContext extends AgentTurnRunRefs {
  readonly parentRunId: string
  /** 直接父会话归属；renderer 据此把权限请求等关键事件路由到父会话视图 */
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly mode: Mode
  readonly workspaceRoot: string
  readonly agentLoop: AgentLoop
  readonly continuation?: {
    readonly parentMessageId: string
    readonly source: RunSnapshot
    readonly content: string
    readonly note?: string
  }
}

export interface SubagentExecutionLifecycleContext extends SubagentEventContext {}

export interface SubagentExecutionServiceDeps {
  readonly sessionStore: SessionStore
  readonly runCoordinator: RunCoordinator
  readonly turnExecutor: AgentTurnExecutor
  readonly loadProfile: (profileId: string) => unknown
  readonly prepareTurn: (input: PrepareSubagentTurnInput) => PreparedSubagentTurn
  readonly steerRuntimeInput?: RuntimeInputSteerPort
  /** 派生前校验 registry 并为新 child 解析、冻结 header；不得返回凭据。 */
  readonly resolveExecutionTarget: (
    input:
      | {
          readonly profile: SubagentProfileSnapshot
          readonly modelOverride?: { readonly providerId: string; readonly modelEntryId: string }
          readonly reasoningEffort?: SubagentSessionHeader['reasoningEffort']
        }
      | { readonly header: SubagentSessionHeader }
  ) => SubagentSessionHeader
  readonly adaptEvent?: (event: AgentEvent, context: SubagentEventContext) => AgentEvent
  readonly onEvent?: (event: AgentEvent, context: SubagentEventContext) => void
  readonly onExecutionStarted?: (context: SubagentExecutionLifecycleContext) => void
  readonly onExecutionSettled?: (context: SubagentExecutionLifecycleContext) => void
  readonly onExecutionFinished?: (runId: string) => void
  /** Child relation 已持久化后的失效通知；不得成为第二份状态。 */
  readonly onLinked?: (input: {
    readonly childSession: SubagentSessionData
    readonly created: boolean
  }) => void
  readonly maxDepth?: number
  readonly allowRecursion?: boolean
  readonly scheduler: SubagentScheduler
  /** 进程内唯一名字分配器；未注入时默认绑定当前 sessionStore。 */
  readonly nicknameAllocator?: SubagentNicknameAllocator
  readonly isRunExecutionActive?: (runId: string) => boolean
  /** 按会话查进程内执行句柄，主进程由 registry 组合实现。 */
  readonly hasSessionExecutionHandle?: (sessionId: string) => boolean
  /** 宿主是否具备 archive_read；用于子 Agent 能力继承与投影门控。 */
  readonly hostHasArchiveRead?: () => boolean
  /** 应用进入退出阶段后关闭新的后台接纳。 */
  readonly isShuttingDown?: () => boolean
}

export interface SpawnIdentity {
  readonly spawnKey: string
  readonly spawnRunId: string
}

interface ActiveSubagentExecution {
  readonly command: SpawnSubagentCommand | FollowupSubagentCommand
  readonly promise: Promise<SubagentExecutionResult>
  readonly acceptance?: Promise<SubagentExecutionResult>
}

export interface SubagentFollowupImage extends PersistedQueueImageRef {
  readonly modelUrl: string
}

type FollowupPlanCommand = Omit<FollowupSubagentCommand, 'parentToolCallId'> & { parentToolCallId?: string }

interface StartedSubagentExecution {
  readonly result: Promise<SubagentExecutionResult>
  readonly completion: Promise<SubagentExecutionResult>
}

/** 已完成身份与归属校验的一次子代理执行的输入；spawn 与 followup 共用执行段。 */
interface ResolvedExecutionPlan {
  readonly task: string
  readonly userMessageId?: string
  readonly workingDirectory: string
  readonly isolation: SpawnSubagentCommand['isolation']
  readonly timeoutMs?: number
  readonly parentSessionId: string
  readonly parentRunId: string
  readonly dispatch?: SubagentRunDispatch
  readonly recoveryNote?: string
  readonly writePaths?: readonly string[]
  readonly images?: readonly SubagentFollowupImage[]
}

/**
 * Child Session spawn 的唯一应用服务：校验 lineage、冻结 profile、幂等建会话并执行普通 turn。
 * Run 状态和消息正文仍分别由 RunCoordinator 与 SessionStore 拥有。
 */
export class SubagentExecutionService implements SpawnSubagentPort {
  private readonly activeExecutions = new Map<string, ActiveSubagentExecution>()
  private readonly maxDepth: number
  private readonly allowRecursion: boolean
  private readonly nicknameAllocator: SubagentNicknameAllocator

  constructor(private readonly deps: SubagentExecutionServiceDeps) {
    this.maxDepth = Math.min(deps.maxDepth ?? 2, 2)
    this.allowRecursion = deps.allowRecursion === true
    this.nicknameAllocator =
      deps.nicknameAllocator ??
      new SubagentNicknameAllocator({
        listSessions: () => deps.sessionStore.listInternal()
      })
  }

  spawn(
    command: SpawnSubagentCommand,
    context: SpawnSubagentContext = {}
  ): Promise<SubagentExecutionResult> {
    let identity: SpawnIdentity
    try {
      assertInvocationIdentity(command, context)
      identity = createSpawnIdentity(command)
    } catch (error) {
      return Promise.reject(error)
    }
    return this.runDeduplicated(identity.spawnKey, command, () =>
      this.spawnOnce(command, context, identity)
    )
  }

  followup(
    command: FollowupSubagentCommand,
    context: SpawnSubagentContext = {}
  ): Promise<SubagentExecutionResult> {
    let identity: SpawnIdentity
    try {
      assertFollowupInvocationIdentity(command, context)
      identity = createFollowupSpawnIdentity(command)
    } catch (error) {
      return Promise.reject(error)
    }
    return this.runDeduplicated(identity.spawnKey, command, () =>
      this.followupOnce(command, context, identity)
    )
  }

  steerActiveChild(command: SubagentSteerCommand): TaskSteerOutcome {
    const { parentSessionId, childSessionId, expectedRunId, content, actor } = command
    const reject = (reason: string): TaskSteerOutcome => ({ status: 'not_steerable', childSessionId, reason })
    const { sessionStore, runCoordinator, steerRuntimeInput } = this.deps
    const parent = sessionStore.load(parentSessionId)
    const child = sessionStore.load(childSessionId)
    const run = runCoordinator.getSnapshotForSession(childSessionId)
    if (!parent || parent.mode === 'learn' || child?.kind !== 'subagent' ||
        child.subagent.lineage.parentSessionId !== parentSessionId || run?.dispatch?.parentSessionId !== parentSessionId ||
        !this.isChildOnActiveBranch(parent, run.dispatch, run.deliveryBinding?.invalidatedReason)) return reject('当前分支没有该子任务')
    if (expectedRunId && run.runId !== expectedRunId) return reject('子任务轮次已变化，请刷新后重试')
    if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'interrupted') {
      return { status: 'already_finished', childSessionId, lastRunId: run.runId, lastStatus: run.status,
        hint: '子任务已结束，可用 task_followup 在原会话继续。' }
    }
    if (!steerRuntimeInput || run.executionGeneration === undefined || run.status === 'cancelling' ||
        this.deps.isShuttingDown?.() || sessionStore.getControlIntent(parentSessionId) ||
        sessionStore.getControlIntent(run.dispatch.topParentSessionId)) return reject('子任务当前无法接收引导')
    const submissionId = command.submissionId ?? randomUUID()
    try {
      steerRuntimeInput({ sessionId: childSessionId, runId: run.runId, executionGeneration: run.executionGeneration,
        submissionId, actor, content, images: command.images, imageSourceSessionId: command.imageSourceSessionId })
      return { status: 'steered', childSessionId, childRunId: run.runId, submissionId }
    } catch (error) {
      return reject(error instanceof Error ? error.message : String(error))
    }
  }

  async followupDirect(command: Extract<SubagentInteractCommand, { kind: 'followup' }>, images: readonly SubagentFollowupImage[] = []): Promise<ResumeSubagentResult> {
    const { parentSessionId, childSessionId, expectedRunId, content } = command
    const parent = this.deps.sessionStore.load(parentSessionId)
    const latest = this.deps.runCoordinator.getSnapshotForSession(childSessionId)
    const source = latest?.dispatch
    if (!parent || parent.mode === 'learn' || !latest || source?.parentSessionId !== parentSessionId ||
        !this.isChildOnActiveBranch(parent, source, latest.deliveryBinding?.invalidatedReason)) {
      return { kind: 'rejected', code: 'not_found', message: '当前分支没有该子任务' }
    }
    if (!isTerminalRunStatus(latest.status) || this.deps.isShuttingDown?.() ||
        this.deps.sessionStore.getControlIntent(source.topParentSessionId)) {
      return { kind: 'rejected', code: 'busy', message: '子任务正在执行或停止' }
    }
    if ((expectedRunId && expectedRunId !== latest.runId) || isRecoverableChildRun(latest)) {
      return { kind: 'rejected', code: 'stale_run', message: '子任务轮次已变化或需要原地续跑' }
    }
    const runId = randomUUID()
    const inheritedWriteScope = source.writeScope
    const started = await this.followupOnce({
      parentSessionId, parentRunId: source.parentRunId, parentMessageId: source.parentMessageId,
      previousChildSessionId: childSessionId, task: content, background: true,
      ...(inheritedWriteScope ? { writeScope: inheritedWriteScope } : {})
    }, {}, { spawnKey: runId, spawnRunId: runId }, images)
    void started.completion.catch(error => console.error('[SubagentExecutionService] 追问失败:', error))
    return { kind: 'accepted', runId }
  }

  private isChildOnActiveBranch(
    parent: SessionData,
    dispatch: Pick<SubagentRunDispatch, 'parentSessionId' | 'parentRunId' | 'parentMessageId' | 'originUserMessageId'>,
    invalidatedReason?: string
  ): boolean {
    return isSubagentOnActiveBranch(
      parent,
      dispatch,
      invalidatedReason,
      this.deps.runCoordinator.getSnapshot(dispatch.parentRunId)
    )
  }

  async resumeDirect(command: ResumeSubagentCommand): Promise<ResumeSubagentResult> {
    const { parentSessionId, childSessionId, resumeRunId, note, acknowledgeUncertainTools } = command
    const { runCoordinator, sessionStore } = this.deps
    const reject = (code: Extract<ResumeSubagentResult, { kind: 'rejected' }>['code'], message: string) =>
      ({ kind: 'rejected' as const, code, message })
    const parent = sessionStore.load(parentSessionId)
    const child = sessionStore.load(childSessionId)
    const source = runCoordinator.getSnapshot(resumeRunId)
    if (!parent || child?.kind !== 'subagent' ||
        child.subagent.lineage.parentSessionId !== parentSessionId ||
        source?.sessionId !== childSessionId || source.dispatch?.parentSessionId !== parentSessionId) {
      return reject('not_found', '找不到该父会话下的子任务')
    }
    const latest = runCoordinator.listSnapshotsForSession(childSessionId).at(-1)
    if (this.deps.isShuttingDown?.() || (latest && !isTerminalRunStatus(latest.status)) ||
        this.deps.hasSessionExecutionHandle?.(childSessionId) || this.deps.isRunExecutionActive?.(resumeRunId) ||
        sessionStore.getControlIntent(parentSessionId) || sessionStore.getControlIntent(childSessionId)) {
      return reject('busy', '子任务正在执行或停止，请稍后再试')
    }
    if (latest?.runId !== resumeRunId || !isRecoverableChildRun(source)) {
      return reject('stale_run', '子任务轮次已变化，请刷新后再试')
    }
    if (hasPendingRunInteraction(source)) return reject('pending_interaction', '请先处理子任务待确认的交互')
    const dispatch = source.dispatch
    if (!this.isChildOnActiveBranch(parent, dispatch, source.deliveryBinding?.invalidatedReason)) {
      return reject('stale_run', '子任务所属消息已离开当前分支')
    }
    try {
      if (!child.subagent.header) throw new Error('历史子会话缺少冻结的模型配置')
      this.deps.resolveExecutionTarget({ header: child.subagent.header })
    } catch (error) {
      return reject('model_unavailable', error instanceof Error ? error.message : String(error))
    }
    const uncertainTools = listUncertainSubagentTools(source, child)
    if (uncertainTools.length && !acknowledgeUncertainTools) {
      return { kind: 'needs_confirmation', uncertainTools }
    }

    const taskMessage = getSessionActiveMessages(child).find(message => message.role === 'user')
    if (!taskMessage) return reject('stale_run', '子任务的原始指令已不可用')
    const task = extractTextFromSerializableContent(taskMessage.content)
    const runId = randomUUID()
    const profile = child.subagent.profile
    const identity = { spawnKey: runId, spawnRunId: runId }
    const started = await this.withWriteReservation({
      execution: dispatch.execution, writeScope: dispatch.writeScope, identity, existingRun: null,
      rootRunId: child.subagent.lineage.rootRunId, workspaceRoot: child.workspaceRoot, ownerName: profile.name
    }, writePaths => this.runResolvedExecution({
      writePaths,
      task,
      workingDirectory: child.workspaceRoot,
      isolation: parent.mode === 'plan' || profile.permissionCeiling === 'read_only' || dispatch.execution === 'background_read_only'
        ? 'readonly' : 'shared',
      timeoutMs: SUBAGENT_WALL_CLOCK_TIMEOUT_MS,
      parentSessionId,
      parentRunId: dispatch.parentRunId,
      dispatch: { ...dispatch, callKind: 'direct_resume', sourceChildRunId: resumeRunId },
      ...(note?.trim() ? { recoveryNote: note.trim() } : {})
    }, {}, identity, child, profile, null, child.subagent.lineage.rootRunId, source))
    void started.completion.catch(error => {
      console.error('[SubagentExecutionService] 子任务恢复执行失败:', error)
    })
    return { kind: 'accepted', runId }
  }

  private requireWithinParentScope(root: string, parent: readonly string[] | undefined, scope: readonly string[] | undefined, readOnly: boolean): void {
    if (!parent || readOnly) return
    const allowed = resolveWriteScope(root, parent)
    const requested = resolveWriteScope(root, scope)
    if (requested.some(target => !allowed.some(path => containsWritePath(path, target)))) {
      throw new Error(workspaceConflictResult('out_of_scope', '子任务写集必须在父任务写集内').output)
    }
  }

  private async withWriteReservation(input: {
    execution: SubagentRunDispatch['execution']
    callKind?: SubagentRunDispatch['callKind']
    writeScope?: readonly string[]
    workspaceRoot: string
    rootRunId: string
    ownerName: string
    identity: SpawnIdentity
    existingRun: RunSnapshot | null
  }, start: (paths?: readonly string[]) => Promise<StartedSubagentExecution>): Promise<StartedSubagentExecution> {
    if (input.existingRun && isHardTerminalRunStatus(input.existingRun.status)) return start()
    const ownerRunId = input.identity.spawnRunId
    if (isDetachedSubagentDispatch(input.existingRun?.dispatch) && this.deps.scheduler.hasRequest(ownerRunId)) {
      throw new Error(`child run ${ownerRunId} 已持有或正在等待执行名额`)
    }
    const requiresScope = input.execution === 'background_write' && input.callKind !== 'direct_followup'
    const paths = requiresScope || input.writeScope
      ? resolveWriteScope(input.workspaceRoot, input.writeScope) : undefined
    if (input.execution === 'background_write' && paths) {
      const overlaps = writerLeaseRegistry.reserve({
        workspaceRoot: input.workspaceRoot, ownerRunId, treeRootRunId: input.rootRunId,
        ownerName: input.ownerName, paths
      })
      if (overlaps.length) throw new Error(workspaceConflictResult('scope_reserved', overlaps.join('\n')).output)
    }
    try {
      const { result, completion } = await start(paths)
      return { result, completion: completion.finally(() => {
        writerLeaseRegistry.release(ownerRunId)
        writerLeaseRegistry.releaseReservation(ownerRunId)
        this.deps.onExecutionFinished?.(ownerRunId)
      }) }
    } catch (error) {
      writerLeaseRegistry.releaseReservation(ownerRunId)
      throw error
    }
  }

  private runDeduplicated(
    spawnKey: string,
    command: SpawnSubagentCommand | FollowupSubagentCommand,
    start: () => Promise<StartedSubagentExecution>
  ): Promise<SubagentExecutionResult> {
    const active = this.activeExecutions.get(spawnKey)
    if (active) {
      if (!isDeepStrictEqual(active.command, command)) {
        return Promise.reject(
          new Error(`spawnKey ${spawnKey} 的并发命令 metadata 冲突`)
        )
      }
      return active.acceptance ?? active.promise
    }

    const started = start()
    void started.catch(() => undefined)
    const execution = started.then(({ result }) => result)
    void execution.catch(() => undefined)
    const completion = started.then(({ completion: settled }) => settled)
    this.activeExecutions.set(spawnKey, {
      command,
      promise: completion,
      ...(command.background === true ? { acceptance: execution } : {})
    })
    void completion.finally(() => {
      if (this.activeExecutions.get(spawnKey)?.promise === completion) {
        this.activeExecutions.delete(spawnKey)
      }
    }).catch(() => undefined)
    return command.background === true ? execution : completion
  }

  private async spawnOnce(
    command: SpawnSubagentCommand,
    context: SpawnSubagentContext,
    identity: SpawnIdentity
  ): Promise<StartedSubagentExecution> {
    const parentSession = this.deps.sessionStore.load(command.parentSessionId)
    if (!parentSession) {
      throw new Error(`父会话 ${command.parentSessionId} 不存在`)
    }
    const childSessionId = deriveChildSessionId(identity.spawnKey)
    const existingRun = this.deps.runCoordinator.getSnapshot(identity.spawnRunId)
    // 后台接纳之后，父 run 的正常收尾不能阻止 child 继续；没有既有 queued
    // 记录时仍必须在接纳边界校验父 run。
    if (command.background !== true || !existingRun) {
      this.requireParentRun(command)
    }
    const lineageBase = this.resolveLineageBase(parentSession, command.parentRunId)
    if (lineageBase.depth > this.maxDepth) {
      throw new Error(`子代理深度 ${lineageBase.depth} 超过上限 ${this.maxDepth}`)
    }
    validateWorkingDirectory(command, parentSession.workspaceRoot)
    validateSpawnModelOverride(command)

    const existingChild = this.deps.sessionStore.load(childSessionId)
    let profile: SubagentProfileSnapshot
    let header: SubagentSessionHeader | undefined
    if (existingChild) {
      if (existingChild.kind !== 'subagent') {
        throw new Error(`spawnKey ${identity.spawnKey} 已绑定非 Child Session`)
      }
      if (existingChild.subagent.profile.profileId !== command.profileId) {
        throw new Error(`spawnKey ${identity.spawnKey} 的 profile identity 冲突`)
      }
      if (!isSameModelOverride(existingChild.subagent.header, command)) {
        throw new Error(`spawnKey ${identity.spawnKey} 的模型覆盖冲突`)
      }
      profile = existingChild.subagent.profile
      header = existingChild.subagent.header
      if (context.profile !== undefined) {
        const supplied = resolveSubagentProfileSnapshot(context.profile, command.profileId, {
          allowRecursion: this.allowRecursion
        })
        if (supplied.configHash !== profile.configHash) {
          throw new Error(`spawnKey ${identity.spawnKey} 的 profile config 冲突`)
        }
      }
    } else {
      const rawProfile = context.profile ?? this.deps.loadProfile(command.profileId)
      if (rawProfile === undefined || rawProfile === null) {
        throw new Error(`未知子代理类型: ${command.profileId}`)
      }
      profile = resolveSubagentProfileSnapshot(rawProfile, command.profileId, {
        allowRecursion: this.allowRecursion
      })
    }
    if (
      parentSession.kind === 'subagent' &&
      parentSession.subagent.profile.permissionCeiling === 'read_only' &&
      profile.permissionCeiling === 'workspace_write'
    ) {
      throw new Error('read_only 父子代理不能派生 workspace_write 子代理')
    }
    validateSkillRoots(command, profile)
    const callKind = resolveCallKind(command)
    if (command.background && (callKind === 'skill_fork' || this.deps.isShuttingDown?.())) {
      throw new Error('当前无法接纳后台子任务')
    }
    const frozenDispatch = existingRun?.dispatch
    const readOnly = parentSession.mode === 'plan' || command.isolation === 'readonly' ||
      profile.permissionCeiling === 'read_only' || frozenDispatch?.execution === 'background_read_only'
    const execution = frozenDispatch?.execution ?? (command.background ? (readOnly ? 'background_read_only' : 'background_write') : 'sync')
    const parentDispatch = this.deps.runCoordinator.getSnapshot(command.parentRunId)?.dispatch
    const inheritedScope = parentDispatch?.writeScope
    const writeScope = frozenDispatch?.writeScope ?? (readOnly ? undefined : execution === 'background_write' ? command.writeScope : inheritedScope)
    if (frozenDispatch?.writeScope && command.writeScope && !isDeepStrictEqual(frozenDispatch.writeScope, command.writeScope)) {
      throw new Error(`spawnKey ${identity.spawnKey} 的 write_scope 与已有派遣冲突`)
    }
    this.requireWithinParentScope(command.workingDirectory, inheritedScope, writeScope, readOnly)
    if (command.background === true) {
      // 剩余控制意图冻结该树接纳：覆盖本派遣的停止/分支/删除意图存在时，
      // 后台接纳在持久化 child 前拒绝，不给停止窗口塞进新的排队目标
      const intent = findCoveringControlIntent(this.deps.sessionStore, {
        topParentSessionId: resolveTopParentSessionId(
          this.deps.sessionStore,
          command.parentSessionId
        ),
        parentSessionId: command.parentSessionId,
        coverRunIds: new Set([identity.spawnRunId, command.parentRunId]),
        coverSessionIds: new Set([childSessionId, command.parentSessionId])
      })
      if (intent) {
        throw new Error(`后台接纳被控制意图冻结：control_intent:${intent.operationId}`)
      }
    }
    const lineage: SubagentLineage = {
      parentSessionId: command.parentSessionId,
      parentRunId: command.parentRunId,
      rootRunId: lineageBase.rootRunId,
      depth: lineageBase.depth,
      spawnKey: identity.spawnKey,
      spawnRunId: identity.spawnRunId,
      origin: command.invocation
    }
    if (!existingChild) {
      header = this.deps.resolveExecutionTarget({
        profile,
        ...(command.modelOverride ? { modelOverride: command.modelOverride } : {}),
        ...(command.reasoningEffort !== undefined ? { reasoningEffort: command.reasoningEffort } : {})
      })
    } else if (!existingRun || !isHardTerminalRunStatus(existingRun.status)) {
      if (!header) {
        throw new Error('历史 Child Session 缺少模型 header，无法恢复；请重新派遣子代理')
      }
      this.deps.resolveExecutionTarget({ header })
    }
    const existingPresentation = existingChild?.subagent.presentation
    return this.withWriteReservation({
      execution, writeScope, existingRun, identity, rootRunId: lineageBase.rootRunId,
      workspaceRoot: command.workingDirectory, ownerName: profile.name
    }, async writePaths => {
      const topParentSessionId = resolveTopParentSessionId(
        this.deps.sessionStore,
        command.parentSessionId
      )
      // 同步段内完成名字分配与子会话持久化，避免并行批次抢名；持久化前失败必须回滚占用
      let presentation: SubagentPresentation | undefined = existingPresentation
      let allocatedNickname: string | undefined
      if (!existingChild) {
        allocatedNickname = this.nicknameAllocator.allocate(topParentSessionId)
        presentation = {
          nickname: allocatedNickname,
          title: normalizeSubagentTitle(command.title, command.task)
        }
      }
      const subagent: SubagentSessionMetadata = {
        lineage,
        profile,
        ...(header ? { header } : {}),
        ...(presentation ? { presentation } : {})
      }

      let childResult: ReturnType<SessionStore['createChildIfAbsent']>
      try {
        childResult = this.deps.sessionStore.createChildIfAbsent({
          childSessionId,
          workspaceRoot: command.workingDirectory,
          mode: 'default',
          permissionMode: parentSession.permissionMode,
          task: command.task,
          codeIndexEnabled: parentSession.codeIndexEnabled === true,
          subagent
        })
      } catch (error) {
        if (allocatedNickname !== undefined) {
          this.nicknameAllocator.release(topParentSessionId, allocatedNickname)
        }
        throw error
      }
      if (
        allocatedNickname !== undefined &&
        !childResult.created &&
        childResult.session.subagent.presentation?.nickname !== allocatedNickname
      ) {
        this.nicknameAllocator.release(topParentSessionId, allocatedNickname)
      }

      const childSession = childResult.session
      this.deps.onLinked?.({ childSession, created: childResult.created })

      const originUserMessageId = this.resolveOriginUserMessageId(
        command.parentRunId,
        command.parentSessionId,
        command.invocation.parentMessageId
      )
      const dispatch = frozenDispatch ?? buildDispatch({
        callKind,
        parentSessionId: command.parentSessionId,
        parentRunId: command.parentRunId,
        parentMessageId: command.invocation.parentMessageId,
        parentToolCallId: command.invocation.parentToolCallId,
        topParentSessionId,
        execution,
        ...(writeScope ? { writeScope: [...writeScope] } : {}),
        ...(originUserMessageId ? { originUserMessageId } : {})
      })

      return this.runResolvedExecution(
        {
          task: command.task,
          userMessageId: childResult.userMessageId,
          workingDirectory: command.workingDirectory,
          isolation: readOnly ? 'readonly' : 'shared',
          writePaths,
          ...(command.background === true
            ? { timeoutMs: command.timeoutMs ?? SUBAGENT_WALL_CLOCK_TIMEOUT_MS }
            : command.timeoutMs !== undefined
              ? { timeoutMs: command.timeoutMs }
              : {}),
          parentSessionId: command.parentSessionId,
          parentRunId: command.parentRunId,
          dispatch
        },
        context,
        identity,
        childSession,
        profile,
        existingRun,
        lineageBase.rootRunId
      )
    })
  }

  private async followupOnce(
    command: FollowupPlanCommand,
    context: SpawnSubagentContext,
    identity: SpawnIdentity,
    directImages?: readonly SubagentFollowupImage[]
  ): Promise<StartedSubagentExecution> {
    const direct = directImages !== undefined
    const parentSession = this.deps.sessionStore.load(command.parentSessionId)
    if (!parentSession) {
      throw new Error(`父会话 ${command.parentSessionId} 不存在`)
    }
    if (!direct) this.requireParentRunAlive(command.parentSessionId, command.parentRunId)

    const targetChild = this.deps.sessionStore.load(command.previousChildSessionId)
    if (!targetChild) {
      throw new Error(`目标子会话 ${command.previousChildSessionId} 不存在`)
    }
    if (targetChild.kind !== 'subagent') {
      throw new Error(`目标会话 ${command.previousChildSessionId} 不是子代理会话`)
    }
    if (targetChild.subagent.lineage.parentSessionId !== command.parentSessionId) {
      throw new Error(
        `目标子会话 ${command.previousChildSessionId} 不属于父会话 ${command.parentSessionId}`
      )
    }
    // 排除自己的 spawnRunId：同一 followup 调用崩溃后重试需经共享段收敛 interrupted 再恢复，不能按忙拒绝
    const childRuns = this.deps.runCoordinator.listSnapshotsForSession(command.previousChildSessionId)
    if (childRuns.some(run => run.runId !== identity.spawnRunId && !isTerminalRunStatus(run.status))) {
      throw new Error(`子会话 ${command.previousChildSessionId} 正在执行中，请稍后重试`)
    }
    if (this.deps.hasSessionExecutionHandle?.(command.previousChildSessionId)) {
      throw new Error(`子会话 ${command.previousChildSessionId} 的执行尚未收敛，请稍后重试`)
    }
    // 与 spawnOnce 恢复路径的 unresolved 检查同理：挂着没人回答的授权时继续执行会让交互状态错乱
    const latest = childRuns.at(-1)
    if (
      latest?.status === 'interrupted' &&
      latest.pendingInteractions.some(
        (interaction) => interaction.status === 'pending' || interaction.status === 'submitting'
      )
    ) {
      throw new Error(
        `子会话 ${command.previousChildSessionId} 有待处理的授权请求，请先回答或忽略后再继续`
      )
    }
    const profile = targetChild.subagent.profile
    const header = targetChild.subagent.header
    if (!header) {
      throw new Error('历史子会话缺少模型 header，无法 followup；请重新派遣子代理')
    }

    const existingRun = this.deps.runCoordinator.getSnapshot(identity.spawnRunId)
    // 新恢复只能接替尚未有后继的子轮次；同一调用的幂等重放保留。
    let resumeSource: RunSnapshot | undefined
    if (command.resumeRunId) {
      const resumeTarget = this.deps.runCoordinator.getSnapshot(command.resumeRunId)
      if (!resumeTarget) {
        throw new Error(`指定的恢复 run ${command.resumeRunId} 不存在`)
      }
      if (resumeTarget.sessionId !== command.previousChildSessionId) {
        throw new Error(
          `指定的恢复 run ${command.resumeRunId} 不属于该子会话 ${command.previousChildSessionId}`
        )
      }
      if (!isRecoverableChildRun(resumeTarget)) {
        throw new Error(
          `只能恢复中断或因停止被取消的子 run（当前 ${resumeTarget.status}）`
        )
      }
      if (this.deps.isRunExecutionActive?.(command.resumeRunId)) {
        throw new Error(`指定的恢复 run ${command.resumeRunId} 仍有活跃执行句柄`)
      }
      if (
        resumeTarget.pendingInteractions.some(
          (i) => i.status === 'pending' || i.status === 'submitting'
        )
      ) {
        throw new Error(
          `指定的恢复 run ${command.resumeRunId} 有待处理交互，需先回答或忽略`
        )
      }
      if (!existingRun && latest?.runId !== command.resumeRunId) {
        throw new Error('指定的恢复轮次已被接替')
      }
      resumeSource = resumeTarget
    }

    const sourceRun = resumeSource ?? existingRun ?? latest
    const { lineage } = targetChild.subagent
    const source = sourceRun?.dispatch ?? {
      parentSessionId: lineage.parentSessionId, parentRunId: lineage.parentRunId, parentMessageId: lineage.origin.parentMessageId
    }
    if (!this.isChildOnActiveBranch(parentSession, source, sourceRun?.deliveryBinding?.invalidatedReason)) {
      throw new Error('当前分支没有该子任务')
    }

    if (!existingRun || !isHardTerminalRunStatus(existingRun.status)) {
      this.deps.resolveExecutionTarget({ header })
    }
    const lineageBase = this.resolveLineageBase(parentSession, command.parentRunId)

    const previousDispatch = (resumeSource ?? latest)?.dispatch
    if (command.background && (this.deps.isShuttingDown?.() ||
        this.deps.sessionStore.getControlIntent(command.parentSessionId) ||
        this.deps.sessionStore.getControlIntent(targetChild.id))) throw new Error('子任务正在停止，无法追问')
    const readOnly = parentSession.mode === 'plan' || profile.permissionCeiling === 'read_only' || previousDispatch?.execution === 'background_read_only'
    const inheritedScope = direct ? undefined : this.deps.runCoordinator.getSnapshot(command.parentRunId)?.dispatch?.writeScope
    const writeScope = readOnly ? undefined : previousDispatch?.writeScope ?? command.writeScope ?? inheritedScope
    this.requireWithinParentScope(targetChild.workspaceRoot, inheritedScope, writeScope, readOnly)
    const execution = command.background ? (readOnly ? 'background_read_only' : 'background_write') : 'sync'

    // 构造 dispatch
    const topParentSessionId = resolveTopParentSessionId(
      this.deps.sessionStore,
      command.parentSessionId
    )
    const originUserMessageId = this.resolveOriginUserMessageId(
      command.parentRunId,
      command.parentSessionId,
      command.parentMessageId
    )
    const dispatch = buildDispatch({
      callKind: direct ? 'direct_followup' : 'task_followup',
      parentSessionId: command.parentSessionId,
      parentRunId: command.parentRunId,
      parentMessageId: command.parentMessageId,
      parentToolCallId: command.parentToolCallId,
      topParentSessionId,
      execution,
      ...(writeScope ? { writeScope: [...writeScope] } : {}),
      ...(originUserMessageId ? { originUserMessageId } : {}),
      ...(resumeSource ? { sourceChildRunId: resumeSource.runId } : {})
    })

    // 指令先落子会话历史再执行：后续 followup 恢复上下文与详情弹窗都要看到
    // 当初的追加指令。硬终态重放路径不写——重放的是旧执行，不引入新指令。
    return this.withWriteReservation({
      execution, callKind: dispatch.callKind, writeScope, existingRun, identity, rootRunId: lineageBase.rootRunId,
      workspaceRoot: targetChild.workspaceRoot, ownerName: profile.name
    }, async writePaths => {
      const userMessageId = deriveFollowupUserMessageId(identity.spawnKey)
      let childSession = targetChild
      if (!existingRun || !isHardTerminalRunStatus(existingRun.status)) {
        childSession = this.persistFollowupInstruction(command, userMessageId, directImages)
      }

      // 不走 createChildIfAbsent：既有子会话没有可创建的关系，而创建路径会用
      // 命令 task 与首条消息深比较，followup 的 task 是新指令，语义上不该经过它；
      // 存在性与归属已在上面校验。
      return this.runResolvedExecution(
        {
          task: command.task,
          userMessageId,
          workingDirectory: childSession.workspaceRoot,
          isolation: readOnly ? 'readonly' : 'shared',
          writePaths,
          images: directImages,
          timeoutMs: SUBAGENT_WALL_CLOCK_TIMEOUT_MS,
          parentSessionId: command.parentSessionId,
          parentRunId: command.parentRunId,
          dispatch
        },
        context,
        identity,
        childSession,
        profile,
        existingRun,
        lineageBase.rootRunId,
        resumeSource
      )
    })
  }

  /**
   * 把追加指令持久化为子会话的 user 消息。消息 id 由 spawnKey 确定，
   * 崩溃后重试命中 already_exists 不重复写入；同 id 不同文本属 durable
   * 身份冲突，fail closed。
   */
  private persistFollowupInstruction(
    command: FollowupPlanCommand,
    messageId: string,
    images?: readonly SubagentFollowupImage[]
  ): SubagentSessionData {
    const settle = (input: Parameters<typeof settleSubagentToolCall>[1]) =>
      settleSubagentToolCall(
        { sessionStore: this.deps.sessionStore, runCoordinator: this.deps.runCoordinator },
        input
      )
    recoverSessionTurnDrafts(command.previousChildSessionId, this.deps.sessionStore, this.deps.runCoordinator, settle)
    const append = this.deps.sessionStore.appendMessageFast(command.previousChildSessionId, {
      id: messageId,
      role: 'user',
      content: command.task,
      ...(images?.length ? { blocks: [
        { type: 'text' as const, content: command.task },
        ...images.map(({ dataUrl, fileName, mimeType }) => ({ type: 'image' as const, dataUrl, fileName, mimeType }))
      ] } : {}),
      timestamp: Date.now()
    })
    if (!append.ok) {
      throw new Error(
        `追加 followup 指令到子会话 ${command.previousChildSessionId} 失败: ${append.error}`
      )
    }
    const reloaded = this.deps.sessionStore.load(command.previousChildSessionId)
    if (reloaded?.kind !== 'subagent') {
      throw new Error(`子会话 ${command.previousChildSessionId} 的 followup 指令持久化后不可见`)
    }
    const persisted = reloaded.messages.find((message) => message.id === messageId)
    if (!persisted || persisted.role !== 'user') {
      throw new Error(`子会话 ${command.previousChildSessionId} 的 followup 指令持久化后不可见`)
    }
    if (extractTextFromSerializableContent(persisted.content) !== command.task) {
      throw new Error(`消息 ${messageId} 的 followup 指令文本与既有持久化记录冲突`)
    }
    return reloaded
  }

  /** spawn 与 followup 的共用执行段：run 收敛、root 栅栏、排队、调度与最终 turn。 */
  private async runResolvedExecution(
    plan: ResolvedExecutionPlan,
    context: SpawnSubagentContext,
    identity: SpawnIdentity,
    childSession: SubagentSessionData,
    profile: SubagentProfileSnapshot,
    existingRun: RunSnapshot | null,
    rootRunId: string,
    resumeSource?: RunSnapshot
  ): Promise<StartedSubagentExecution> {
    const isBackground = isDetachedSubagentDispatch(plan.dispatch)
    let recoverySnapshot: RunSnapshot | null = null
    if (existingRun) {
      try {
        assertChildRunIdentity(existingRun, childSession, identity.spawnRunId)
      } catch (error) {
        this.deps.runCoordinator.recordDiagnostic(
          existingRun.runId,
          'subagent_identity_conflict',
          error instanceof Error ? error.message : String(error)
        )
        throw error
      }
      if (existingRun.status === 'completed' || existingRun.status === 'failed' || existingRun.status === 'cancelled') {
        const result = Promise.resolve(this.projectResult(childSession, identity.spawnRunId))
        return { result, completion: result }
      }
      if (isBackground && existingRun.status === 'cancelling') {
        this.deps.runCoordinator.commitTerminal({
          runId: existingRun.runId,
          status: 'cancelled',
          reason: '后台 child 已取消'
        })
        const result = Promise.resolve(this.projectResult(childSession, identity.spawnRunId))
        return { result, completion: result }
      }
      const unstartedBackgroundRun = isBackground && existingRun.status === 'queued'
      if (!unstartedBackgroundRun && this.deps.isRunExecutionActive?.(existingRun.runId)) {
        throw new Error(`child run ${existingRun.runId} 已有活跃执行句柄`)
      }
      if (!unstartedBackgroundRun && existingRun.status !== 'interrupted') {
        this.deps.runCoordinator.commitTerminal({
          runId: existingRun.runId,
          status: 'interrupted',
          reason: 'child run 缺少当前进程执行句柄'
        })
      }
      let interrupted = unstartedBackgroundRun
        ? null
        : this.deps.runCoordinator.getSnapshot(existingRun.runId)
      if (!unstartedBackgroundRun) {
        for (const record of interrupted?.toolCommits ?? []) {
          if (
            !record.idempotent &&
            (record.phase === 'prepared' || record.phase === 'executing')
          ) {
            this.deps.runCoordinator.recordToolPhase(
              existingRun.runId,
              record.toolCallId,
              record.toolName,
              'failed',
              { idempotent: false }
            )
          }
        }
        interrupted = this.deps.runCoordinator.getSnapshot(existingRun.runId)
      }
      const unresolved = interrupted?.pendingInteractions.some(
        (interaction) => interaction.status === 'pending' || interaction.status === 'submitting'
      )
      if (unresolved) {
        throw new Error(`child run ${existingRun.runId} 仍有待处理交互，恢复前必须先回答或拒绝`)
      }
      recoverySnapshot = interrupted ?? null
    }

    const ancestor = resolveSubagentRunOwnership(plan.parentRunId, id => this.deps.runCoordinator.getSnapshot(id))
    const ownerRunId = ancestor.resourceOwnerRunId === plan.parentRunId &&
      !this.deps.runCoordinator.getSnapshot(plan.parentRunId)?.dispatch && ancestor.treeRootRunId !== rootRunId
      ? rootRunId : ancestor.resourceOwnerRunId
    const ownerRun = this.deps.runCoordinator.getSnapshot(ownerRunId)
    if (!isBackground && (
      !ownerRun ||
      ownerRun.executionGeneration === undefined ||
      !this.deps.runCoordinator.isExecutionCurrent(
        ownerRunId,
        ownerRun.executionGeneration
      )
    )) {
      throw new Error(`root run ${rootRunId} 的 execution generation 不可用`)
    }

    if (!existingRun && (isBackground || context.waitForCapacity === true)) {
      const queued = this.deps.runCoordinator.startRun({
        kind: 'agent',
        runId: identity.spawnRunId,
        workspaceId: childSession.workspaceRoot,
        sessionId: childSession.id,
        ...(plan.dispatch ? { dispatch: plan.dispatch } : {})
      })
      assertChildRunIdentity(queued, childSession, identity.spawnRunId)
    }

    if (!isBackground && context.abortSignal?.aborted) {
      this.commitWithoutExecution(
        childSession,
        identity.spawnRunId,
        'cancelled',
        '父执行已取消',
        plan.dispatch
      )
      const result = Promise.resolve(this.projectResult(childSession, identity.spawnRunId))
      return { result, completion: result }
    }

    const capacityKey =
      plan.dispatch?.topParentSessionId ??
      resolveTopParentSessionId(this.deps.sessionStore, plan.parentSessionId)
    const permitPromise = this.deps.scheduler.acquire({
      runId: identity.spawnRunId,
      capacityKey,
      requestKey: identity.spawnKey,
      wait: isBackground || context.waitForCapacity === true,
      ...(!isBackground && context.abortSignal
        ? { abortSignal: context.abortSignal }
        : {})
    })
    const completion = this.executeAfterPermit({
      permitPromise,
      plan,
      context,
      identity,
      childSession,
      profile,
      rootRunId,
      resourceOwnerRunId: isBackground ? identity.spawnRunId : ownerRunId,
      resourceOwnerGeneration: ownerRun?.executionGeneration,
      recoverySnapshot,
      resumeSource
    })
    if (!isBackground) return { result: completion, completion }

    const acceptedSnapshot = this.deps.runCoordinator.getSnapshot(identity.spawnRunId)
    if (!acceptedSnapshot) {
      throw new Error(`后台 child run ${identity.spawnRunId} 接纳后不可见`)
    }
    const accepted = Promise.resolve(projectSubagentAcceptanceResult({
      childSession,
      runSnapshot: acceptedSnapshot
    }))
    const settled = completion.catch((error) => {
      this.settleBackgroundFailure(childSession, identity.spawnRunId, plan.dispatch, error)
      return this.projectResult(childSession, identity.spawnRunId, 'host')
    })
    return { result: accepted, completion: settled }
  }

  private async executeAfterPermit(input: {
    readonly permitPromise: ReturnType<SubagentScheduler['acquire']>
    readonly plan: ResolvedExecutionPlan
    readonly context: SpawnSubagentContext
    readonly identity: SpawnIdentity
    readonly childSession: SubagentSessionData
    readonly profile: SubagentProfileSnapshot
    readonly rootRunId: string
    readonly resourceOwnerRunId: string
    readonly resourceOwnerGeneration?: number
    readonly recoverySnapshot: RunSnapshot | null
    readonly resumeSource?: RunSnapshot
  }): Promise<SubagentExecutionResult> {
    const {
      permitPromise,
      plan,
      context,
      identity,
      childSession,
      profile,
      rootRunId,
      resourceOwnerRunId,
      resourceOwnerGeneration,
      recoverySnapshot,
      resumeSource
    } = input
    const isBackground = isDetachedSubagentDispatch(plan.dispatch)
    const permitResult = await permitPromise
    if (!permitResult.ok) {
      const current = this.deps.runCoordinator.getSnapshot(identity.spawnRunId)
      if (
        current &&
        (
          isHardTerminalRunStatus(current.status) ||
          (isBackground && isTerminalRunStatus(current.status))
        )
      ) {
        return this.projectResult(childSession, identity.spawnRunId)
      }
      if (recoverySnapshot || permitResult.code === 'run_active') {
        throw new SubagentScheduleRejectedError(permitResult)
      }
      this.commitWithoutExecution(
        childSession,
        identity.spawnRunId,
        permitResult.code === 'aborted' ? 'cancelled' : 'failed',
        `scheduler:${permitResult.code}:${permitResult.message}`,
        plan.dispatch
      )
      return this.projectResult(
        childSession,
        identity.spawnRunId,
        permitResult.code === 'aborted' ? undefined : 'scheduler'
      )
    }

    try {
      const current = this.deps.runCoordinator.getSnapshot(identity.spawnRunId)
      if (
        current &&
        (
          isHardTerminalRunStatus(current.status) ||
          (isBackground && isTerminalRunStatus(current.status))
        )
      ) {
        return this.projectResult(childSession, identity.spawnRunId)
      }
      if (recoverySnapshot) {
        const resuming = this.deps.runCoordinator.transition(
          recoverySnapshot.runId,
          'resuming',
          'subagent_resuming'
        )
        if (!resuming || resuming.status !== 'resuming') {
          throw new Error(`child run ${recoverySnapshot.runId} 无法进入 resuming`)
        }
      }
      if (isBackground) {
        const rejection = this.validateBackgroundAfterPermit(
          plan,
          identity.spawnRunId,
          childSession.id
        )
        if (rejection) {
          this.commitWithoutExecution(
            childSession,
            identity.spawnRunId,
            rejection.status,
            rejection.reason,
            plan.dispatch
          )
          return this.projectResult(childSession, identity.spawnRunId)
        }
      }
      return await this.executePrepared(
        plan,
        context,
        identity,
        childSession,
        profile,
        rootRunId,
        resourceOwnerRunId,
        resourceOwnerGeneration,
        recoverySnapshot,
        resumeSource
      )
    } finally {
      permitResult.permit.release()
    }
  }

  private async executePrepared(
    plan: ResolvedExecutionPlan,
    context: SpawnSubagentContext,
    identity: SpawnIdentity,
    childSession: SubagentSessionData,
    profile: SubagentProfileSnapshot,
    rootRunId: string,
    resourceOwnerRunId: string,
    resourceOwnerGeneration: number | undefined,
    recoverySnapshot: RunSnapshot | null,
    resumeSource?: RunSnapshot
  ): Promise<SubagentExecutionResult> {
    const isBackground = isDetachedSubagentDispatch(plan.dispatch)
    const abortSignal = isBackground ? undefined : context.abortSignal
    const runRefs: AgentTurnRunRefs = {
      runId: identity.spawnRunId,
      resourceOwnerRunId,
      executionGeneration: 0
    }

    const recoverySnapshots = [resumeSource, recoverySnapshot].filter((run): run is RunSnapshot => !!run)
    const recoveryTask = recoverySnapshots.length ? buildRecoveryTask(plan.task, recoverySnapshots) : plan.task
    const executionTask = plan.dispatch?.execution === 'background_write'
      ? `${recoveryTask}\n写入范围：${plan.dispatch.writeScope?.join(', ')}。在最终总结中列出实际修改的文件路径。`
      : recoveryTask
    const continuation = plan.dispatch?.callKind === 'direct_resume' && resumeSource && childSession.currentLeafId
      ? { parentMessageId: childSession.currentLeafId, source: resumeSource, content: executionTask, note: plan.recoveryNote }
      : undefined

    let prepared: PreparedSubagentTurn
    try {
      if (!continuation && !getSessionActiveMessages(childSession).some(message =>
        message.role === 'user' && message.id === plan.userMessageId)) {
        throw new Error(`子代理执行任务缺少持久化用户消息: ${childSession.id}`)
      }
      const hostHasArchiveRead = this.deps.hostHasArchiveRead?.()
      const toolNames = applyHostArchiveCapabilities(
        profile.toolNames,
        hostHasArchiveRead
      )
      const executionProfile: SubagentProfileSnapshot = Object.freeze({
        ...profile,
        toolNames: Object.freeze(toolNames)
      })
      prepared = this.deps.prepareTurn({
        profile: executionProfile,
        task: plan.task,
        workingDirectory: plan.workingDirectory,
        isolation: plan.isolation,
        ...(context.invocationRef ? { invocationRef: context.invocationRef } : {}),
        childSession,
        parentRunId: plan.parentRunId,
        rootRunId,
        runRefs,
        userMessageId: plan.userMessageId,
        continuation
      })
    } catch (error) {
      this.commitWithoutExecution(
        childSession,
        identity.spawnRunId,
        'failed',
        error instanceof Error ? error.message : String(error),
        plan.dispatch
      )
      return this.projectResult(childSession, identity.spawnRunId, 'host')
    }

    const eventContext = (): SubagentEventContext => ({
      ...runRefs,
      parentRunId: plan.parentRunId,
      parentSessionId: plan.parentSessionId,
      childSessionId: childSession.id,
      mode: childSession.mode,
      workspaceRoot: childSession.workspaceRoot,
      agentLoop: prepared.agentLoop,
      ...(continuation ? { continuation } : {})
    })
    let persistenceFailure: unknown = null
    const unsubscribe = prepared.eventBus.on((event) => {
      if (persistenceFailure) return
      const currentContext = eventContext()
      const adapted = this.deps.adaptEvent?.(event, currentContext) ?? event
      try {
        applyAgentEventToRun(
          {
            runCoordinator: this.deps.runCoordinator,
            runId: currentContext.runId,
            resourceOwnerRunId: currentContext.resourceOwnerRunId,
            sessionId: currentContext.childSessionId
          },
          adapted,
          () => {
            this.deps.runCoordinator.touchHeartbeat(currentContext.runId)
            this.deps.onEvent?.(adapted, currentContext)
          }
        )
      } catch (error) {
        persistenceFailure = error
        console.error(
          `[SubagentExecutionService] 子代理运行状态持久化失败，中止执行 run=${currentContext.runId}:`,
          error
        )
        prepared.agentLoop.cancel()
      }
    })
    let timedOut = false
    let parentCancelled = false
    const cancelChild = (): void => {
      parentCancelled = true
      prepared.agentLoop.cancel()
    }
    abortSignal?.addEventListener('abort', cancelChild, { once: true })
    const timeoutHandle =
      plan.timeoutMs !== undefined && plan.timeoutMs > 0
        ? setTimeout(() => {
            if (parentCancelled) return
            timedOut = true
            prepared.agentLoop.cancel()
          }, plan.timeoutMs)
        : null

    // 订阅和 loop 须在执行句柄注销前释放，通知接收方才可读取最终结果。
    let cleanedUp = false
    const cleanupOnce = (): void => {
      if (cleanedUp) return
      cleanedUp = true
      if (timeoutHandle !== null) clearTimeout(timeoutHandle)
      abortSignal?.removeEventListener('abort', cancelChild)
      unsubscribe()
      prepared.agentLoop.dispose()
    }
    try {
      await this.deps.turnExecutor.execute({
        agentLoop: prepared.agentLoop,
        task: continuation ? '' : plan.images?.length ? [
          { type: 'text', text: executionTask },
          ...plan.images.map(image => ({ type: 'image_url' as const, image_url: { url: image.modelUrl } }))
        ] : executionTask,
        route: agentRoute(),
        sessionId: childSession.id,
        workingDirectory: plan.workingDirectory,
        isolation: plan.isolation,
        ...(context.invocationRef ? { invocationRef: context.invocationRef } : {}),
        profile,
        runId: identity.spawnRunId,
        resourceOwnerRunId,
        treeRootRunId: rootRunId,
        writeScope: plan.writePaths,
        ...(!isBackground && resourceOwnerGeneration !== undefined
          ? { resourceOwnerGeneration }
          : {}),
        runRefs,
        ...(continuation ? { continueFromHistory: true } : { userMessageId: plan.userMessageId, recordDeliveredInput: true }),
        ...(plan.dispatch ? { dispatch: plan.dispatch } : {}),
        onStarted: () => this.deps.onExecutionStarted?.(eventContext()),
        resolveOutcome: (outcome) => {
          if (!persistenceFailure) return outcome
          return { status: 'interrupted', reason: encodeLocalPersistenceError(persistenceFailure) }
        },
        afterOutcome: () => {
          if (!timedOut) return
          const snapshot = this.deps.runCoordinator.getSnapshot(identity.spawnRunId)
          if (snapshot && !isTerminalRunStatus(snapshot.status)) {
            this.deps.runCoordinator.commitTerminal({
              runId: identity.spawnRunId,
              status: 'failed',
              reason: `子代理执行超时（${plan.timeoutMs}ms）`
            })
          }
        },
        onCleanup: () => {
          cleanupOnce()
          return this.deps.onExecutionSettled?.(eventContext())
        }
      })
    } catch {
      cleanupOnce()
      return this.projectResult(
        childSession,
        identity.spawnRunId,
        timedOut ? 'timeout' : 'host'
      )
    }

    return this.projectResult(
      childSession,
      identity.spawnRunId,
      timedOut ? 'timeout' : undefined
    )
  }

  private resolveLineageBase(parent: SessionData, parentRunId: string): { rootRunId: string; depth: number } {
    if (parent.kind === 'primary') return { rootRunId: parentRunId, depth: 1 }
    const rootRunId = this.deps.runCoordinator.getSnapshot(parentRunId)?.dispatch
      ? resolveSubagentRunOwnership(parentRunId, id => this.deps.runCoordinator.getSnapshot(id)).treeRootRunId
      : parent.subagent.lineage.rootRunId
    return { rootRunId, depth: parent.subagent.lineage.depth + 1 }
  }

  private requireParentRunAlive(parentSessionId: string, parentRunId: string): RunSnapshot {
    const parentRun = this.deps.runCoordinator.getSnapshot(parentRunId)
    if (!parentRun || parentRun.sessionId !== parentSessionId) {
      throw new Error('parent session/run identity 不匹配')
    }
    if (isTerminalRunStatus(parentRun.status)) {
      throw new Error(`parent run ${parentRunId} 已终止`)
    }
    return parentRun
  }

  private requireParentRun(command: SpawnSubagentCommand): void {
    const parentRun = this.requireParentRunAlive(
      command.parentSessionId,
      command.parentRunId
    )
    if (
      command.invocation.kind === 'skill_fork' &&
      command.invocation.parentToolCallId === undefined &&
      parentRun.messageId !== command.invocation.parentMessageId
    ) {
      throw new Error('skill fork 消息身份与 parent run 不匹配')
    }
  }

  /** 活跃轮的发起用户消息在 turnDraft 投递事实中；已归档轮回退消息树沿 parentId 上溯。接力消息不算用户来源，继续上溯。 */
  private resolveOriginUserMessageId(
    parentRunId: string,
    parentSessionId: string,
    parentMessageId: string
  ): string | undefined {
    const fromDraft =
      this.deps.runCoordinator.getSnapshot(parentRunId)?.turnDraft?.userDelivery?.userMessageId
    const session = this.deps.sessionStore.load(parentSessionId)
    if (session) {
      const byId = new Map(session.messages.map(m => [m.id, m]))
      const seen = new Set<string>()
      let current = byId.get(fromDraft ?? parentMessageId)
      // 有界上溯，seen 防环；跳过接力消息（internalSource），归一到真实用户消息
      for (let hop = 0; current && hop < 64; hop++) {
        if (seen.has(current.id)) break
        seen.add(current.id)
        if (current.role === 'user' && current.internalSource === undefined) return current.id
        current = current.parentId ? byId.get(current.parentId) : undefined
      }
    }
    return fromDraft
  }

  private commitWithoutExecution(
    childSession: SubagentSessionData,
    runId: string,
    status: 'failed' | 'cancelled' | 'interrupted',
    reason: string,
    dispatch?: SubagentRunDispatch
  ): void {
    const snapshot = this.deps.runCoordinator.startRun({
      kind: 'agent',
      runId,
      workspaceId: childSession.workspaceRoot,
      sessionId: childSession.id,
      ...(dispatch ? { dispatch } : {})
    })
    assertChildRunIdentity(snapshot, childSession, runId)
    if (!isTerminalRunStatus(snapshot.status)) {
      if (snapshot.status !== 'running') this.deps.runCoordinator.markRunning(runId)
      this.deps.runCoordinator.commitTerminal({ runId, status, reason })
    }
  }

  private validateBackgroundAfterPermit(
    plan: ResolvedExecutionPlan,
    childRunId: string,
    childSessionId: string
  ): { status: 'cancelled' | 'failed' | 'interrupted'; reason: string } | null {
    if (this.deps.isShuttingDown?.()) {
      return { status: 'interrupted', reason: 'process_exit' }
    }
    const childRun = this.deps.runCoordinator.getSnapshot(childRunId)
    if (!childRun) {
      return { status: 'failed', reason: '后台 child run 不存在' }
    }
    if (childRun.status === 'cancelling') {
      return { status: 'cancelled', reason: '后台 child run 已取消' }
    }
    // 分支失效化的持久证据记在源 run（child）自己的投递控制上；迟到 permit 不得执行已失效派遣。
    if (childRun.deliveryBinding?.invalidatedReason) {
      return {
        status: 'cancelled',
        reason: `后台派遣已失效：${childRun.deliveryBinding.invalidatedReason}`
      }
    }
    const parentSession = this.deps.sessionStore.load(plan.parentSessionId)
    if (!parentSession) {
      return { status: 'failed', reason: `父会话 ${plan.parentSessionId} 不存在` }
    }
    if (!childRun.dispatch || !this.isChildOnActiveBranch(parentSession, childRun.dispatch, childRun.deliveryBinding?.invalidatedReason)) {
      return { status: 'cancelled', reason: '当前分支没有该子任务' }
    }
    const parentRun = this.deps.runCoordinator.getSnapshot(plan.parentRunId)
    if (parentRun && parentRun.sessionId !== plan.parentSessionId) {
      return { status: 'failed', reason: '后台派遣的 parent session/run identity 不匹配' }
    }
    const topParentSessionId =
      plan.dispatch?.topParentSessionId ??
      resolveTopParentSessionId(this.deps.sessionStore, plan.parentSessionId)
    const intent = findCoveringControlIntent(this.deps.sessionStore, {
      topParentSessionId,
      parentSessionId: plan.parentSessionId,
      coverRunIds: new Set([childRunId, plan.parentRunId]),
      coverSessionIds: new Set([childSessionId, plan.parentSessionId])
    })
    if (intent) {
      return {
        status: 'cancelled',
        reason: `control_intent:${intent.operationId}`
      }
    }
    return null
  }

  private settleBackgroundFailure(
    childSession: SubagentSessionData,
    runId: string,
    dispatch: SubagentRunDispatch | undefined,
    error: unknown
  ): void {
    const snapshot = this.deps.runCoordinator.getSnapshot(runId)
    if (!snapshot) {
      this.commitWithoutExecution(
        childSession,
        runId,
        'failed',
        error instanceof Error ? error.message : String(error),
        dispatch
      )
      return
    }
    if (isTerminalRunStatus(snapshot.status)) return
    this.deps.runCoordinator.commitTerminal({
      runId,
      status: snapshot.status === 'cancelling' ? 'cancelled' : 'failed',
      reason: error instanceof Error ? error.message : String(error)
    })
  }

  private projectResult(
    childSession: SubagentSessionData,
    runId: string,
    failureCode?: SubagentFailureCode
  ): SubagentExecutionResult {
    const snapshot = this.deps.runCoordinator.getSnapshot(runId)
    if (!snapshot) throw new Error(`child run ${runId} 不存在`)
    const reloaded = this.deps.sessionStore.load(childSession.id) ?? childSession
    return projectSubagentExecutionResult({
      childSession: reloaded,
      runSnapshot: snapshot,
      ...(failureCode ? { failureCode } : {})
    })
  }
}

function invocationRefMatches(
  ref: ToolInvocationRef,
  expected: {
    readonly parentSessionId: string
    readonly parentRunId: string
    readonly parentMessageId: string
    readonly parentToolCallId: string | undefined
  }
): boolean {
  return (
    ref.sessionId === expected.parentSessionId &&
    ref.runId === expected.parentRunId &&
    ref.messageId === expected.parentMessageId &&
    ref.toolCallId === expected.parentToolCallId
  )
}

function assertInvocationIdentity(
  command: SpawnSubagentCommand,
  context: SpawnSubagentContext
): void {
  if (command.invocation.kind === 'workflow') {
    throw new Error('workflow 子代理入口已移除，仅保留历史会话只读投影')
  }
  if (
    command.invocation.kind === 'skill_fork' &&
    command.invocation.parentToolCallId === undefined
  ) return
  const ref = context.invocationRef
  if (!ref) throw new Error('工具触发的子代理缺少完整 ToolInvocationRef')
  if (
    !invocationRefMatches(ref, {
      parentSessionId: command.parentSessionId,
      parentRunId: command.parentRunId,
      parentMessageId: command.invocation.parentMessageId,
      parentToolCallId: command.invocation.parentToolCallId
    })
  ) {
    throw new Error('工具触发的子代理调用身份与 SpawnSubagentCommand 不匹配')
  }
}

function assertFollowupInvocationIdentity(
  command: FollowupSubagentCommand,
  context: SpawnSubagentContext
): void {
  const ref = context.invocationRef
  if (!ref) throw new Error('followup 缺少完整 ToolInvocationRef')
  if (!invocationRefMatches(ref, command)) {
    throw new Error('followup 调用身份与 FollowupSubagentCommand 不匹配')
  }
}

function validateSkillRoots(
  command: SpawnSubagentCommand,
  profile: SubagentProfileSnapshot
): void {
  const roots = profile.skillRoots ?? []
  if (roots.length === 0) return
  if (command.invocation.kind !== 'skill_fork') {
    throw new Error('只有 skill_fork 子代理可以声明 skillRoots')
  }
  if (roots.some((root) => !path.isAbsolute(root))) {
    throw new Error('skillRoots 必须全部是绝对路径')
  }
}

function resolveCallKind(command: SpawnSubagentCommand): SubagentRunDispatchCallKind {
  if (command.invocation.kind === 'task_tool') {
    return command.invocation.parentToolCallId.includes(':batch:')
      ? 'batch_task'
      : 'task'
  }
  if (command.invocation.kind === 'skill_fork') return 'skill_fork'
  return 'task'
}

function validateSpawnModelOverride(command: SpawnSubagentCommand): void {
  if (command.modelOverride) {
    const providerId = command.modelOverride.providerId?.trim()
    const modelEntryId = command.modelOverride.modelEntryId?.trim()
    if (!providerId || !modelEntryId) {
      throw new Error('modelOverride 必须是包含 providerId 与 modelEntryId 的非空对象')
    }
  }
  if (command.reasoningEffort !== undefined) {
    if (!isReasoningEffort(command.reasoningEffort)) {
      throw new Error('reasoningEffort 不是有效的思考控制选项')
    }
  }
}

function isSameModelOverride(
  header: SubagentSessionHeader | undefined,
  command: SpawnSubagentCommand
): boolean {
  const override = command.modelOverride
  const effort = command.reasoningEffort
  if (!override && effort === undefined) {
    // 调用方未提供覆盖，视为沿用已冻结路由；不触发冲突
    return true
  }
  if (!header) return false
  if (override) {
    if (header.providerId !== override.providerId || header.modelEntryId !== override.modelEntryId) {
      return false
    }
  }
  if (effort !== undefined) {
    const requested = normalizeReasoningEffort(header.modelId, effort) ?? effort
    const frozen = normalizeReasoningEffort(header.modelId, header.reasoningEffort) ?? header.reasoningEffort
    if (requested !== frozen) return false
  }
  return true
}

function validateWorkingDirectory(
  command: SpawnSubagentCommand,
  parentWorkspaceRoot: string
): void {
  if (!path.isAbsolute(command.workingDirectory)) {
    throw new Error('子代理 workingDirectory 必须是绝对路径')
  }
  if (
    path.resolve(command.workingDirectory) !== path.resolve(parentWorkspaceRoot)
  ) {
    throw new Error('shared/readonly 子代理必须使用父会话 workspaceRoot')
  }
}

function assertChildRunIdentity(
  snapshot: RunSnapshot,
  childSession: SubagentSessionData,
  expectedRunId: string
): void {
  if (
    snapshot.runId !== expectedRunId ||
    snapshot.sessionId !== childSession.id ||
    snapshot.workspaceId !== childSession.workspaceRoot
  ) {
    throw new Error(`child run ${snapshot.runId} 与 Child Session metadata 冲突`)
  }
}

function buildRecoveryTask(originalTask: string, snapshots: readonly RunSnapshot[]): string {
  const allCommits = new Map<string, ToolCommitRecord>()
  for (const snap of snapshots) {
    for (const record of snap.toolCommits ?? []) {
      const existing = allCommits.get(record.toolCallId)
      // later snapshot wins for a given toolCallId
      if (!existing || record.phase === 'committed') {
        allCommits.set(record.toolCallId, record)
      }
    }
  }
  const committed = [...allCommits.values()]
    .filter((record) => record.phase === 'committed')
    .map((record) => `${record.toolName}:${record.toolCallId}`)
  const blockedReplay = [...allCommits.values()]
    .filter((record) => record.phase !== 'committed' && !record.idempotent)
    .map((record) => `${record.toolName}:${record.toolCallId}`)
  const allInteractions = new Map<string, { status: string }>()
  for (const snap of snapshots) {
    for (const interaction of snap.pendingInteractions) {
      // later snapshot wins
      allInteractions.set(interaction.interactionId, interaction)
    }
  }
  const interactionDecisions = [...allInteractions.values()]
    .filter((interaction) => interaction.status === 'answered' || interaction.status === 'dismissed')
    .map((interaction) => `${interaction.status}`)
  return [
    '继续此前中断或被停止的子任务。基于 Child Session 现有历史重新规划，不重新派生会话。',
    `原始任务：${originalTask}`,
    `已提交步骤：${committed.join(', ') || '无'}`,
    `禁止自动重放的未提交非幂等步骤：${blockedReplay.join(', ') || '无'}`,
    `已持久化交互决定：${interactionDecisions.join(', ') || '无'}`,
    '如果仍需等价副作用，先重新读取当前状态并选择新的、安全且可审计的操作。'
  ].join('\n')
}

/**
 * 查询覆盖本派遣的控制意图，含父会话和单独停止时的 child 会话。
 * 无覆盖意图返回 null；损坏意图由 decoder 抛错，失败关闭。
 */
function findCoveringControlIntent(
  sessionStore: SessionStore,
  input: {
    readonly topParentSessionId: string
    readonly parentSessionId: string
    readonly coverRunIds: ReadonlySet<string>
    readonly coverSessionIds: ReadonlySet<string>
  }
): SessionControlIntent | null {
  for (const sessionId of new Set([input.topParentSessionId, input.parentSessionId, ...input.coverSessionIds])) {
    const intent = sessionStore.getControlIntent(sessionId)
    if (!intent) continue
    if (
      intent.targetRunIds.some((runId) => input.coverRunIds.has(runId)) ||
      intent.targetSessionIds.some((targetSessionId) => input.coverSessionIds.has(targetSessionId))
    ) {
      return intent
    }
  }
  return null
}

/**
 * 沿 lineage 上溯到顶层父会话（有界）。
 * 遇到 kind='primary' 或路径断裂时回落为当前 sessionId。
 */
function resolveTopParentSessionId(
  sessionStore: SessionStore,
  sessionId: string,
  maxDepth = 20
): string {
  let current = sessionId
  let depth = 0
  while (depth < maxDepth) {
    const session = sessionStore.load(current)
    if (!session || session.kind === 'primary') break
    const parentId = session.subagent?.lineage?.parentSessionId
    if (!parentId) break
    current = parentId
    depth++
  }
  return current
}

/**
 * 构造子 run 的派遣关联。
 * 发起用户消息 id 用于自动接力预算，接纳时从父轮投递事实解析。
 */
function buildDispatch(opts: {
  callKind: SubagentRunDispatchCallKind
  parentSessionId: string
  parentRunId: string
  parentMessageId: string
  parentToolCallId?: string
  topParentSessionId: string
  execution: SubagentRunDispatch['execution']
  writeScope?: readonly string[]
  originUserMessageId?: string
  sourceChildRunId?: string
}): SubagentRunDispatch {
  return {
    version: 1,
    callKind: opts.callKind,
    parentSessionId: opts.parentSessionId,
    parentRunId: opts.parentRunId,
    parentMessageId: opts.parentMessageId,
    ...(opts.parentToolCallId ? { parentToolCallId: opts.parentToolCallId } : {}),
    execution: opts.execution,
    ...(opts.writeScope ? { writeScope: opts.writeScope } : {}),
    topParentSessionId: opts.topParentSessionId,
    ...(opts.originUserMessageId ? { originUserMessageId: opts.originUserMessageId } : {}),
    ...(opts.sourceChildRunId ? { sourceChildRunId: opts.sourceChildRunId } : {})
  }
}
