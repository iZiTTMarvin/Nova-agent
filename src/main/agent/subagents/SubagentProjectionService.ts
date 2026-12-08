import { deriveFollowupUserMessageId, isDetachedSubagentDispatch, isRecoverableChildRun } from '../../../runtime/subagents'
import type { UndeliveredSubagentResult } from '../../../shared/subagents/recovery'
import type { RunCoordinator } from '../../../runtime/run'
import type { SessionStore } from '../../../runtime/sessions'
import type { InternalSessionSummary } from '../../../runtime/sessions/types'
import {
  createFollowupSpawnIdentity,
  projectSubagentExecutionResult
} from '../../../runtime/subagents'
import { describeLegacyNickname, parseFollowupArguments } from '../../../shared/subagents'
import { resolveReasoningSelection } from '../../../shared/config'
import { buildSessionDiffState } from '../../../runtime/checkpoints/sessionDiffState'
import { countEntryChanges } from '../../../shared/diff/compute'
import { isTerminalRunStatus, type RunSnapshot } from '../../../shared/run/types'
import type {
  SubagentActivityProjection,
  SubagentFileChange,
  SubagentModelSnapshot
} from '../../../shared/subagents'

export interface SubagentProjectionServiceDeps {
  readonly sessionStore: SessionStore
  readonly runCoordinator: RunCoordinator
  readonly listUndeliveredResults?: (sessionId: string) => ReadonlyMap<string, UndeliveredSubagentResult>
}

type SubagentSummary = Extract<InternalSessionSummary, { kind: 'subagent' }>

/** followup run 的父调用归属：由父会话正向重算 spawnRunId 后对齐得到。 */
interface FollowupAttribution {
  readonly parentToolCallId: string
  readonly childSessionId: string
}

/** 一次同步投影请求的只读输入与派生归属，请求结束即丢弃。 */
interface ProjectionReadContext {
  readonly summaries: readonly InternalSessionSummary[]
  readonly runsBySession: ReadonlyMap<string, readonly RunSnapshot[]>
  readonly undeliveredByParent: ReadonlyMap<string, ReadonlyMap<string, UndeliveredSubagentResult>>
  readonly followupIndexes: Map<string, Map<string, FollowupAttribution>>
  legacyOrdinals?: ReadonlyMap<string, number>
}

const UNTITLED_SUBAGENT_FALLBACK = '未命名子任务'

function resolveSummaryRootSessionId(
  summary: SubagentSummary,
  byId: ReadonlyMap<string, InternalSessionSummary>,
  maxDepth = 20
): string {
  let currentId = summary.subagent.lineage.parentSessionId
  const visited = new Set<string>([summary.id])
  let depth = 0
  while (depth < maxDepth && currentId && !visited.has(currentId)) {
    visited.add(currentId)
    const parent = byId.get(currentId)
    if (!parent || parent.kind === 'primary') return currentId
    const nextParentId = parent.subagent.lineage.parentSessionId
    if (!nextParentId) return currentId
    currentId = nextParentId
    depth += 1
  }
  return currentId
}

/**
 * 为缺少冻结展示身份的历史子会话按「同根会话树 + 同角色」计算稳定的 1 起序号。
 * 仅消费已加载的会话摘要，不触发额外磁盘读；待历史会话完成一次性迁移回填后可删除。
 */
function buildLegacyOrdinalMap(
  summaries: readonly InternalSessionSummary[]
): ReadonlyMap<string, number> {
  const byId = new Map<string, InternalSessionSummary>()
  for (const summary of summaries) {
    byId.set(summary.id, summary)
  }

  const grouped = new Map<string, SubagentSummary[]>()
  for (const summary of summaries) {
    if (summary.kind !== 'subagent' || summary.subagent.presentation) continue
    const rootId = resolveSummaryRootSessionId(summary, byId)
    const key = `${rootId}\0${summary.subagent.profile.profileId}`
    const bucket = grouped.get(key)
    if (bucket) bucket.push(summary)
    else grouped.set(key, [summary])
  }

  const ordinals = new Map<string, number>()
  for (const bucket of grouped.values()) {
    bucket.sort((left, right) =>
      left.createdAt !== right.createdAt
        ? left.createdAt - right.createdAt
        : left.id.localeCompare(right.id)
    )
    bucket.forEach((session, index) => {
      ordinals.set(session.id, index + 1)
    })
  }
  return ordinals
}

interface CachedTerminalDetails {
  readonly startedAt: number
  readonly completedAt: number
  readonly summary: string
  readonly artifactCount: number
  readonly failure?: SubagentActivityProjection['failure']
}

const TERMINAL_DETAIL_CACHE_MAX = 256

/** 只读 join 服务：Child Session 与 RunSnapshot 仍由各自 Owner 持久化。 */
export class SubagentProjectionService {
  private readonly terminalDetailCache = new Map<string, CachedTerminalDetails>()

  constructor(private readonly deps: SubagentProjectionServiceDeps) {}

  listByParentSessionId(parentSessionId: string): SubagentActivityProjection[] {
    return this.listFromSummaries(
      this.deps.sessionStore.listInternal(),
      new Set([parentSessionId]),
      true
    )
  }

  /** Renderer 首次水合只取轻投影：一次 metadata 扫描，不逐 child 读 transcript。 */
  listLightweightByParentSessionIds(
    parentSessionIds: readonly string[]
  ): SubagentActivityProjection[] {
    return this.listFromSummaries(
      this.deps.sessionStore.listInternal(),
      new Set(parentSessionIds),
      false
    )
  }

  private listFromSummaries(
    summaries: readonly InternalSessionSummary[],
    parentSessionIds: ReadonlySet<string>,
    includeTerminalDetails: boolean
  ): SubagentActivityProjection[] {
    const children = summaries
      .filter(
        (session): session is SubagentSummary =>
          session.kind === 'subagent' &&
          parentSessionIds.has(session.subagent.lineage.parentSessionId)
      )
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
    if (children.length === 0) return []

    const sessionIds = new Set(children.flatMap(child => [child.id, child.subagent.lineage.parentSessionId]))
    const runsBySession = new Map<string, RunSnapshot[]>()
    for (const snapshot of this.deps.runCoordinator.listSnapshotsForSessions(sessionIds)) {
      const runs = runsBySession.get(snapshot.sessionId) ?? []
      runs.push(snapshot)
      runsBySession.set(snapshot.sessionId, runs)
    }
    const undeliveredByParent = new Map<string, ReadonlyMap<string, UndeliveredSubagentResult>>()
    for (const parentId of parentSessionIds) {
      const results = this.deps.listUndeliveredResults?.(parentId)
      if (results?.size) undeliveredByParent.set(parentId, results)
    }
    const reads: ProjectionReadContext = {
      summaries,
      runsBySession,
      undeliveredByParent,
      followupIndexes: new Map()
    }
    return children.flatMap(session => this.projectRuns(session, includeTerminalDetails, reads))
  }

  getByParentToolCallId(
    parentSessionId: string,
    parentToolCallId: string
  ): SubagentActivityProjection | null {
    const summaries = this.deps.sessionStore.listInternal()
    // 出生 run 的父调用身份由 lineage.origin 直接持久化，无需重算
    const birth = summaries.find(
      (candidate): candidate is SubagentSummary =>
        candidate.kind === 'subagent' &&
        candidate.subagent.lineage.parentSessionId === parentSessionId &&
        candidate.subagent.lineage.origin.kind === 'task_tool' &&
        candidate.subagent.lineage.origin.parentToolCallId === parentToolCallId
    )
    if (birth) {
      return (
        this.projectRuns(birth, true, undefined, summaries).find(
          (projection) => projection.childRunId === birth.subagent.lineage.spawnRunId
        ) ?? null
      )
    }
    for (const [spawnRunId, attribution] of this.buildFollowupIndex(parentSessionId)) {
      if (attribution.parentToolCallId !== parentToolCallId) continue
      const session = summaries.find(
        (candidate): candidate is SubagentSummary =>
          candidate.kind === 'subagent' && candidate.id === attribution.childSessionId
      )
      if (!session) return null
      return (
        this.projectRuns(session, true, undefined, summaries).find(
          (projection) => projection.childRunId === spawnRunId
        ) ?? null
      )
    }
    return null
  }

  getByChildSessionId(childSessionId: string): SubagentActivityProjection | null {
    const summaries = this.deps.sessionStore.listInternal()
    const session = summaries.find((candidate) => candidate.id === childSessionId)
    if (session?.kind !== 'subagent') return null
    const projections = this.projectRuns(session, true, undefined, summaries)
    return projections[projections.length - 1] ?? null
  }

  /**
   * 一个子会话的每个 run 各产出一条投影（出生 run 在前、followup run 按 createdAt 升序）。
   * runs 为空时退回 lineage.spawnRunId 单条投影（可能 record_missing）。
   */
  private projectRuns(
    session: SubagentSummary,
    includeTerminalDetails: boolean,
    reads?: ProjectionReadContext,
    summaries?: readonly InternalSessionSummary[]
  ): SubagentActivityProjection[] {
    const { lineage } = session.subagent
    const legacyOrdinal = this.resolveLegacyOrdinal(session, reads, summaries)
    const runs = reads
      ? reads.runsBySession.get(session.id) ?? []
      : this.deps.runCoordinator.listSnapshotsForSession(session.id)
    if (runs.length === 0) {
      const snapshot = this.deps.runCoordinator.getSnapshot(lineage.spawnRunId)
      return [
        this.projectRun(session, snapshot, {
          isBirth: true,
          legacyOrdinal,
          includeTerminalDetails,
          withFileChanges:
            includeTerminalDetails && snapshot !== null && isTerminalRunStatus(snapshot.status)
        })
      ]
    }
    // 只有存在出生之外的 run 才需要正向归属；单 run 子会话不触发父会话扫描
    const followupIndex = runs.every((run) => run.runId === lineage.spawnRunId)
      ? undefined
      : this.getFollowupIndex(lineage.parentSessionId, reads)
    const lastRunId = runs[runs.length - 1]!.runId
    return runs.map((snapshot) => {
      const isBirth = snapshot.runId === lineage.spawnRunId
      const attribution = !isBirth ? followupIndex?.get(snapshot.runId) : undefined
      return this.projectRun(session, snapshot, {
        isBirth,
        legacyOrdinal,
        ...(attribution ? { parentToolCallId: attribution.parentToolCallId } : {}),
        includeTerminalDetails,
        isLatest: snapshot.runId === lastRunId,
        ...(reads ? { reads } : {}),
        // 会话级 diff 是聚合值，只挂最后一个终态 run，避免多行重复展示同一份改动
        withFileChanges:
          includeTerminalDetails &&
          snapshot.runId === lastRunId &&
          isTerminalRunStatus(snapshot.status)
      })
    })
  }

  private resolveLegacyOrdinal(
    session: SubagentSummary,
    reads?: ProjectionReadContext,
    summaries?: readonly InternalSessionSummary[]
  ): number {
    if (session.subagent.presentation) return 1
    if (reads) {
      reads.legacyOrdinals ??= buildLegacyOrdinalMap(reads.summaries)
      return reads.legacyOrdinals.get(session.id) ?? 1
    }
    if (summaries) {
      return buildLegacyOrdinalMap(summaries).get(session.id) ?? 1
    }
    return 1
  }

  private projectRun(
    session: SubagentSummary,
    snapshot: RunSnapshot | null,
    options: {
      readonly isBirth: boolean
      readonly isLatest?: boolean
      readonly legacyOrdinal: number
      readonly parentToolCallId?: string
      readonly includeTerminalDetails: boolean
      readonly withFileChanges: boolean
      readonly reads?: ProjectionReadContext
    }
  ): SubagentActivityProjection {
    const { lineage } = session.subagent
    const { model: _profileModel, ...profileProjection } = session.subagent.profile
    const header = session.subagent.header
    const effectiveModel: SubagentModelSnapshot | undefined = header
      ? { providerId: header.providerId, modelId: header.modelId }
      : undefined
    // 出生 run 沿用 lineage.origin（含 workflow 溯源字段）；followup run 用正向重算的父调用身份
    const parentIdentity = options.isBirth
      ? lineage.origin.kind === 'workflow'
        ? {
            parentToolCallId: lineage.origin.parentToolCallId,
            workflow: {
              workflowRunId: lineage.origin.workflowRunId,
              phase: lineage.origin.phase,
              ...(lineage.origin.taskId ? { taskId: lineage.origin.taskId } : {}),
              ...(lineage.origin.batchId ? { batchId: lineage.origin.batchId } : {}),
              occurrence: lineage.origin.occurrence ?? 0
            }
          }
        : lineage.origin.parentToolCallId
          ? { parentToolCallId: lineage.origin.parentToolCallId }
          : {}
      : options.parentToolCallId
        ? { parentToolCallId: options.parentToolCallId }
        : {}
    const undeliveredResult = snapshot && (options.reads
      ? options.reads.undeliveredByParent.get(lineage.parentSessionId)?.get(snapshot.runId)
      : this.deps.listUndeliveredResults?.(lineage.parentSessionId).get(snapshot.runId))
    const dispatch = snapshot?.dispatch
    const instructionMessageId = dispatch?.callKind === 'task_followup' && dispatch.parentToolCallId
      ? deriveFollowupUserMessageId(createFollowupSpawnIdentity({
          parentRunId: dispatch.parentRunId, parentMessageId: dispatch.parentMessageId,
          parentToolCallId: dispatch.parentToolCallId, previousChildSessionId: session.id
        }).spawnKey)
      : dispatch?.callKind === 'direct_followup' && snapshot ? deriveFollowupUserMessageId(snapshot.runId)
        : snapshot?.turnDraft?.userDelivery?.userMessageId
    const presentation = session.subagent.presentation
    const nickname =
      presentation?.nickname ??
      describeLegacyNickname(profileProjection.name, options.legacyOrdinal)
    const trimmedSessionTitle = session.title?.trim()
    const title =
      presentation?.title ??
      (trimmedSessionTitle ? trimmedSessionTitle : UNTITLED_SUBAGENT_FALLBACK)
    const base = {
      ...(dispatch ? { parentRunId: dispatch.parentRunId } : {}),
      ...(snapshot?.messageId ? { resultMessageId: snapshot.messageId } : {}),
      ...(instructionMessageId ? { instructionMessageId } : {}),
      ...(dispatch ? { instructionActor: dispatch.callKind === 'direct_followup' ? 'user' as const : 'parent_agent' as const } : {}),
      ...(snapshot?.dispatch?.callKind === 'direct_resume' ? { detached: true as const } : {}),
      ...(undeliveredResult ? { undeliveredResult } : {}),
      childSessionId: session.id,
      childRunId: snapshot?.runId ?? lineage.spawnRunId,
      parentSessionId: lineage.parentSessionId,
      ...parentIdentity,
      profile: profileProjection,
      nickname,
      title,
      artifactCount: 0,
      ...(snapshot?.dispatch?.execution
        ? { execution: snapshot.dispatch.execution }
        : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(header ? { reasoningEffort: resolveReasoningSelection(header) } : {}),
      ...(snapshot?.dispatch?.sourceChildRunId
        ? { resumedFromRunId: snapshot.dispatch.sourceChildRunId }
        : {})
    }

    if (!snapshot) {
      return { ...base, status: 'record_missing' }
    }

    const hasPendingInteraction = snapshot.pendingInteractions.some(
      (interaction) => interaction.status === 'pending' || interaction.status === 'submitting'
    )
    if (hasPendingInteraction) {
      return {
        ...base,
        status: 'waiting_user',
        sequence: snapshot.sequence,
        startedAt: snapshot.turnStartedAt ?? snapshot.createdAt,
        latestActivity: '等待你的授权'
      }
    }

    if (!isTerminalRunStatus(snapshot.status)) {
      return {
        ...base,
        status: snapshot.status,
        sequence: snapshot.sequence,
        startedAt: snapshot.turnStartedAt ?? snapshot.createdAt,
        latestActivity: snapshot.progress?.label
      }
    }

    const canResume = options.isLatest && !!snapshot.dispatch && isRecoverableChildRun(snapshot)
    if (!options.includeTerminalDetails) {
      const pendingRelayRunId = this.findPendingRelayRunId(lineage.parentSessionId, snapshot, options.reads)
      return {
        ...base,
        status: snapshot.status,
        ...(canResume ? { canResume } : {}),
        sequence: snapshot.sequence,
        startedAt: snapshot.turnStartedAt ?? snapshot.createdAt,
        completedAt: snapshot.updatedAt,
        latestActivity: snapshot.progress?.label,
        ...(pendingRelayRunId ? { pendingRelayRunId } : {})
      }
    }

    const cacheKey = `${session.id}\0${snapshot.runId}\0${snapshot.sequence}\0${session.updatedAt}`
    let details = this.terminalDetailCache.get(cacheKey)
    if (details) {
      this.terminalDetailCache.delete(cacheKey)
      this.terminalDetailCache.set(cacheKey, details)
    } else {
      const childSession = this.deps.sessionStore.load(session.id)
      if (!childSession || childSession.kind !== 'subagent') {
        return {
          ...base,
          status: 'record_missing',
          sequence: snapshot.sequence,
          startedAt: snapshot.turnStartedAt ?? snapshot.createdAt,
          completedAt: snapshot.updatedAt
        }
      }
      const result = projectSubagentExecutionResult({ childSession, runSnapshot: snapshot })
      details = {
        startedAt: result.startedAt,
        completedAt: result.completedAt,
        summary: result.summary,
        artifactCount: result.artifactIds.length,
        ...(result.failure ? { failure: result.failure } : {})
      }
      if (this.terminalDetailCache.size >= TERMINAL_DETAIL_CACHE_MAX) {
        const oldest = this.terminalDetailCache.keys().next().value
        if (oldest !== undefined) this.terminalDetailCache.delete(oldest)
      }
      this.terminalDetailCache.set(cacheKey, details)
    }
    const fileChanges = options.withFileChanges ? this.buildFileChanges(session) : []
    const pendingRelayRunId = this.findPendingRelayRunId(lineage.parentSessionId, snapshot, options.reads)
    return {
      ...base,
      status: snapshot.status,
      sequence: snapshot.sequence,
      startedAt: details.startedAt,
      completedAt: details.completedAt,
      latestActivity: snapshot.progress?.label,
      summary: details.summary,
      ...(canResume ? { canResume } : {}),
      artifactCount: details.artifactCount,
      ...(details.failure ? { failure: details.failure } : {}),
      ...(pendingRelayRunId ? { pendingRelayRunId } : {}),
      ...(fileChanges.length > 0 ? { fileChanges } : {})
    }
  }

  /** 完成通知已被空闲接力预约：从父会话 queued relay run 的冻结批次反查。 */
  private findPendingRelayRunId(
    parentSessionId: string,
    snapshot: RunSnapshot,
    reads?: ProjectionReadContext
  ): string | undefined {
    if (!isDetachedSubagentDispatch(snapshot.dispatch)) return undefined
    if (!isTerminalRunStatus(snapshot.status) || snapshot.status === 'interrupted') return undefined
    if (snapshot.deliveryBinding?.paused || snapshot.deliveryBinding?.invalidatedReason) {
      return undefined
    }
    const parentRuns = reads?.runsBySession.get(parentSessionId)
      ?? this.deps.runCoordinator.listSnapshotsForSession(parentSessionId)
    for (const run of parentRuns) {
      if (run.status !== 'queued' || !run.relayTrigger) continue
      if (run.relayTrigger.items.some(item => item.sourceRunId === snapshot.runId)) {
        return run.runId
      }
    }
    return undefined
  }

  /** 终态才计算会话级聚合 diff；只读子代理无 checkpoint，天然返回空数组。 */
  private buildFileChanges(
    session: SubagentSummary
  ): SubagentFileChange[] {
    const state = buildSessionDiffState(
      this.deps.sessionStore.getSessionsDir(),
      session.workspaceRoot,
      session.id
    )
    return state.diffs
      .filter((entry) => entry.hunks.length > 0)
      .map((entry) => {
        const { additions, deletions } = countEntryChanges(entry)
        return {
          filePath: entry.filePath,
          status: entry.status,
          addedLines: additions,
          removedLines: deletions
        }
      })
  }

  /** 请求内缓存：同一父会话的多个子会话共享一次扫描。 */
  private getFollowupIndex(
    parentSessionId: string,
    reads?: ProjectionReadContext
  ): Map<string, FollowupAttribution> {
    const cached = reads?.followupIndexes.get(parentSessionId)
    if (cached) return cached
    const index = this.buildFollowupIndex(parentSessionId,
      reads ? reads.runsBySession.get(parentSessionId) ?? [] : undefined)
    reads?.followupIndexes.set(parentSessionId, index)
    return index
  }

  /**
   * followup run 的父调用身份只能正向重算：spawnRunId 由触发字段单向 hash 派生，无法反推。
   * 父 run 的 toolCommits 提供「工具调用 → run」映射（run.messageId 会被后续消息覆盖，不可用），
   * 父会话消息的 toolCalls 提供参数与消息归属；hash 复用执行层导出的同一纯函数。
   */
  private buildFollowupIndex(
    parentSessionId: string,
    runs?: readonly RunSnapshot[]
  ): Map<string, FollowupAttribution> {
    const index = new Map<string, FollowupAttribution>()
    const parentRunIdByToolCallId = new Map<string, string>()
    for (const run of runs ?? this.deps.runCoordinator.listSnapshotsForSession(parentSessionId)) {
      for (const commit of run.toolCommits ?? []) {
        if (commit.toolName === 'task_followup') {
          parentRunIdByToolCallId.set(commit.toolCallId, run.runId)
        }
      }
    }
    const parentSession = this.deps.sessionStore.load(parentSessionId)
    if (!parentSession) return index
    for (const message of parentSession.messages) {
      for (const call of message.toolCalls ?? []) {
        if (call.name !== 'task_followup') continue
        const parentRunId = parentRunIdByToolCallId.get(call.id)
        if (!parentRunId) continue
        const args = parseFollowupArguments(call.arguments)
        if (!args) continue
        const identity = createFollowupSpawnIdentity({
          parentRunId,
          parentMessageId: message.id,
          parentToolCallId: call.id,
          previousChildSessionId: args.childSessionId
        })
        index.set(identity.spawnRunId, {
          parentToolCallId: call.id,
          childSessionId: args.childSessionId
        })
      }
    }
    return index
  }
}
