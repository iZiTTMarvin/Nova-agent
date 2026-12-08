/**
 * RunCoordinator — 权威运行状态机
 *
 * 核心规则：
 * 1. Renderer 永远不是运行状态事实源
 * 2. terminal 状态只能由本类提交一次
 * 3. 事件带递增 sequence，丢事件后用 snapshot 自愈
 * 4. terminal hook 用 runId + terminalTransitionId + hookName 去重（exactly-once）
 */
import { randomUUID } from 'crypto'
import { InteractionInbox } from './InteractionInbox'
import { RunSnapshotWriteError, RunStore } from './RunStore'
import {
  RunTreeBudgetLedger,
  type BudgetReserveResult,
  type BudgetSettleInput,
  type RunTreeBudgetLimit,
  type RunTreeBudgetSnapshot
} from './RunTreeBudgetLedger'
import {
  isHardTerminalRunStatus,
  isTerminalRunStatus,
  RUN_STATUS_TRANSITIONS,
  type CommitTerminalParams,
  type InteractionCommandAck,
  type PendingInteraction,
  type RunAttemptInfo,
  type RunEventRecord,
  type RunKind,
  type RunProgress,
  type RunSnapshot,
  type RunStatus,
  type StartRunParams,
  type SubagentDeliveryBinding,
  type TerminalOutboxEntry,
  type ToolCommitPhase,
  type ToolCommitRecord
} from '../../shared/run/types'

export type RunSnapshotListener = (snapshot: RunSnapshot, event: RunEventRecord) => void

export type TerminalHookName = 'onCancel' | 'onComplete' | 'onFail' | 'onInterrupt'

export interface TerminalHookContext {
  runId: string
  terminalTransitionId: string
  hookName: TerminalHookName
  snapshot: RunSnapshot
}

export type TerminalHookHandler = (ctx: TerminalHookContext) => void | Promise<void>

interface PendingRunEvent {
  type: string
  sequence: number
  payload?: Record<string, unknown>
  at: number
}

export interface RunCoordinatorOptions {
  store: RunStore
  /** 可选：状态变更时回调（主进程据此推 IPC） */
  onSnapshot?: RunSnapshotListener
}

export class RunCoordinator {
  private readonly store: RunStore
  private readonly onSnapshot?: RunSnapshotListener
  /** 内存热索引：runId → snapshot */
  private readonly runs = new Map<string, RunSnapshot>()
  /** sessionId → 活跃 runId 集合 */
  private readonly sessionIndex = new Map<string, Set<string>>()
  /** terminal hook 去重：`${runId}|${transitionId}|${hookName}` */
  private readonly firedTerminalHooks = new Set<string>()
  private readonly terminalHookHandlers = new Map<TerminalHookName, Set<TerminalHookHandler>>()
  /** 通用 snapshot 订阅：每次成功落盘后向监听器发布 clone。 */
  private readonly snapshotListeners = new Set<RunSnapshotListener>()
  readonly inbox: InteractionInbox
  /** 任务树级预算账本：按顶层根 run 归集主任务与全部后代子任务用量。 */
  readonly budgets = new RunTreeBudgetLedger()
  /** 嵌套 batch 合并到外层；depth=0 时才落盘。 */
  private readonly batchDepthByRun = new Map<string, number>()
  private readonly pendingBatchEvents = new Map<string, PendingRunEvent[]>()
  /** 快照因短暂文件占用延后写回时的有界后台重试句柄（unref，不阻塞进程退出）。 */
  private readonly pendingSnapshotFlushTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(opts: RunCoordinatorOptions) {
    this.store = opts.store
    this.onSnapshot = opts.onSnapshot
    this.inbox = new InteractionInbox(this)
  }

  /** 通用状态订阅：成功落盘后发布 clone；监听器异常隔离，unsubscribe 幂等。 */
  subscribe(listener: RunSnapshotListener): () => void {
    this.snapshotListeners.add(listener)
    return () => {
      this.snapshotListeners.delete(listener)
    }
  }

  // ── 启动 / 查询 ──────────────────────────────────────────

  /** 解析 run 所属的顶层根 runId（带环路保护），主 run 返回自身，子代理上溯至顶层父 run。 */
  resolveTreeRootRunId(runId: string): string {
    const visited = new Set<string>([runId])
    let current = runId
    for (;;) {
      const snap = this.runs.get(current) ?? this.store.loadSnapshot(current)
      const parentRunId = snap?.dispatch?.parentRunId
      if (!parentRunId || visited.has(parentRunId)) return current
      visited.add(parentRunId)
      current = parentRunId
    }
  }

  /** 为 run 所属的整棵任务树配置共享预算上限。 */
  configureRunTreeBudget(runId: string, limit: RunTreeBudgetLimit): RunTreeBudgetSnapshot {
    return this.budgets.configure(this.resolveTreeRootRunId(runId), limit)
  }

  /** 为主/子 run 发起一次模型请求前原子预留预算额度。 */
  reserveRunBudget(
    runId: string,
    input: { requestId: string; estimatedTokens?: number; steps?: number }
  ): BudgetReserveResult {
    const rootRunId = this.resolveTreeRootRunId(runId)
    return this.budgets.reserve(rootRunId, {
      runId,
      requestId: input.requestId,
      estimatedTokens: input.estimatedTokens,
      steps: input.steps
    })
  }

  /** 按实测 token / steps 结算一次在途请求（按 requestId 幂等）。 */
  settleRunBudget(
    runId: string,
    requestId: string,
    input: BudgetSettleInput
  ): RunTreeBudgetSnapshot | null {
    return this.budgets.settle(this.resolveTreeRootRunId(runId), requestId, input)
  }

  /** 取消或未派发时退还在途预留。 */
  releaseRunBudget(runId: string, requestId: string): RunTreeBudgetSnapshot | null {
    return this.budgets.release(this.resolveTreeRootRunId(runId), requestId)
  }

  /** 读取 run 所属任务树的预算账本快照。 */
  getRunTreeBudget(runId: string): RunTreeBudgetSnapshot | null {
    return this.budgets.getSnapshot(this.resolveTreeRootRunId(runId))
  }

  /** 注册新 run（queued → 立刻可切 running） */
  startRun(params: StartRunParams): RunSnapshot {
    const now = Date.now()
    const runId = params.runId ?? randomUUID()
    const existing = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    if (existing && !isTerminalRunStatus(existing.status)) {
      // 幂等：同一 runId 未终态则返回现有（dispatch 不覆盖；重试内容必然相同）
      this.runs.set(runId, existing)
      this.indexSession(existing.sessionId, runId)
      return existing
    }

    const snapshot: RunSnapshot = {
      runId,
      kind: params.kind,
      workspaceId: params.workspaceId,
      sessionId: params.sessionId,
      messageId: params.messageId ?? '',
      status: 'queued',
      sequence: 0,
      pendingInteractions: [],
      currentAttempt: null,
      progress: null,
      lastHeartbeatAt: now,
      createdAt: now,
      updatedAt: now,
      toolCommits: [],
      turnDraft: null,
      commandAcks: [],
      terminalOutbox: [],
      ...(params.dispatch ? { dispatch: params.dispatch } : {}),
      ...(params.relayTrigger ? { relayTrigger: params.relayTrigger } : {})
    }
    this.commit(snapshot, 'run_started', { kind: params.kind })
    return cloneSnapshot(snapshot)
  }

  /** queued → running，并原子记录 turn_started */
  markRunning(runId: string, messageId?: string): RunSnapshot | null {
    const snap = this.requireMutable(runId)
    if (!snap) return null
    if (messageId) snap.messageId = messageId
    if (!snap.turnStartedAt) {
      snap.turnStartedAt = Date.now()
    }
    return this.transition(runId, 'running', 'turn_started', {
      messageId: snap.messageId,
      turnStartedAt: snap.turnStartedAt
    })
  }

  getSnapshot(runId: string): RunSnapshot | null {
    const snapshot = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    return snapshot ? cloneSnapshot(snapshot) : null
  }

  /** 从同一会话已排序快照集合中选取主展示快照：正在运行/等待等活跃非终态优先于 queued，其次最新终态。 */
  selectPrimarySnapshot(snapshots: readonly RunSnapshot[]): RunSnapshot | null {
    if (snapshots.length === 0) return null
    let activeNonQueued: RunSnapshot | null = null
    let queued: RunSnapshot | null = null
    for (const snap of snapshots) {
      if (isTerminalRunStatus(snap.status)) continue
      if (snap.status === 'queued') {
        if (!queued || snap.updatedAt >= queued.updatedAt) queued = snap
      } else if (!activeNonQueued || snap.updatedAt >= activeNonQueued.updatedAt) {
        activeNonQueued = snap
      }
    }
    return activeNonQueued ?? queued ?? snapshots[snapshots.length - 1]!
  }

  /** 按会话取最新 snapshot（含终态）；优先非终态，内存权威状态覆盖磁盘旧快照 */
  getSnapshotForSession(sessionId: string): RunSnapshot | null {
    const activeIds = this.sessionIndex.get(sessionId)
    if (activeIds) {
      const memActive: RunSnapshot[] = []
      for (const runId of activeIds) {
        const snap = this.runs.get(runId)
        if (snap && !isTerminalRunStatus(snap.status)) memActive.push(snap)
      }
      const chosen = this.selectPrimarySnapshot(memActive)
      if (chosen) return cloneSnapshot(chosen)
    }
    const snapshots = this.listSnapshotsForSession(sessionId)
    // 草稿恢复和终态 hook 会更新旧 run，不能据此把旧轮当成最新一轮；listSnapshotsForSession 已按 createdAt 升序。
    return this.selectPrimarySnapshot(snapshots)
  }

  /** 按会话列举全部 run 快照（内存优先覆盖磁盘，按 createdAt 升序、同刻按 runId 稳定排序）。 */
  listSnapshotsForSession(sessionId: string): RunSnapshot[] {
    return this.listSnapshotsForSessions(new Set([sessionId]))
  }

  /** 批量查询复用同一次磁盘读取；返回独立快照，内存权威状态仍优先。 */
  listSnapshotsForSessions(sessionIds: ReadonlySet<string>): RunSnapshot[] {
    if (sessionIds.size === 0) return []
    const byRunId = new Map<string, RunSnapshot>()
    for (const snap of this.store.findSnapshotsBySessions(sessionIds)) {
      byRunId.set(snap.runId, snap)
    }
    for (const snap of this.runs.values()) {
      if (sessionIds.has(snap.sessionId)) byRunId.set(snap.runId, snap)
    }
    return [...byRunId.values()]
      .sort((left, right) => left.createdAt - right.createdAt || left.runId.localeCompare(right.runId))
      .map(cloneSnapshot)
  }

  /** 会话下所有仍有 pending 交互的 snapshot（侧边栏徽标） */
  listWaitingSessions(): Array<{ sessionId: string; runId: string; pendingCount: number }> {
    const result: Array<{ sessionId: string; runId: string; pendingCount: number }> = []
    for (const snap of this.runs.values()) {
      const pending = snap.pendingInteractions.filter(
        i => i.status === 'pending' || i.status === 'submitting'
      )
      if (pending.length > 0 || snap.status === 'waiting_user') {
        result.push({
          sessionId: snap.sessionId,
          runId: snap.runId,
          pendingCount: Math.max(pending.length, snap.status === 'waiting_user' ? 1 : 0)
        })
      }
    }
    return result
  }

  /** 列出内存中所有非终态 run */
  listActiveRuns(): RunSnapshot[] {
    return [...this.runs.values()]
      .filter(s => !isTerminalRunStatus(s.status))
      .map(cloneSnapshot)
  }

  /**
   * 权威活跃 run 聚合统计（不受快照缓存上限截断），供任务栏进度与待审批提示消费。
   * 仅统计非终态 run；存在待用户处理交互或处于 waiting_user 时归入 waitingUserCount。
   */
  getActiveRunSummary(): { runningCount: number; waitingUserCount: number } {
    let runningCount = 0
    let waitingUserCount = 0
    for (const snap of this.runs.values()) {
      if (isTerminalRunStatus(snap.status)) continue
      const hasPending = snap.pendingInteractions.some(
        i => i.status === 'pending' || i.status === 'submitting'
      )
      if (hasPending || snap.status === 'waiting_user') {
        waitingUserCount += 1
      } else {
        runningCount += 1
      }
    }
    return { runningCount, waitingUserCount }
  }

  /**
   * 枚举所有终态且 turnDraft 存在且未 finalized 的 run 快照。
   * 纯读、不写。快照可能落后 turn_draft_cleared 事件（届时 finalized=true，被过滤）。
   * 腐坏记录隔离跳过，不瘫痪无关恢复。
   */
  listRecoverableTurnDraftRuns(): RunSnapshot[] {
    const result: RunSnapshot[] = []
    for (const runId of this.store.listRunIds()) {
      try {
        const snap = this.runs.get(runId)
        if (snap) {
          if (isTerminalRunStatus(snap.status) && snap.turnDraft && !snap.turnDraft.finalized) {
            result.push(cloneSnapshot(snap))
          }
        } else {
          const disk = this.store.loadSnapshot(runId)
          if (disk && isTerminalRunStatus(disk.status) && disk.turnDraft && !disk.turnDraft.finalized) {
            result.push(cloneSnapshot(disk))
          }
        }
      } catch (err) {
        console.error(`[RunCoordinator] 跳过腐坏 run 记录 runId=${runId}:`, err)
      }
    }
    return result
  }

  /**
   * 枚举带派遣关联的快照（内存优先于磁盘；腐坏记录隔离跳过）：
   * 供按 per-run 派遣关联做范围查询。
   */
  listDispatchSnapshots(): RunSnapshot[] {
    const result: RunSnapshot[] = []
    for (const runId of this.store.listRunIds()) {
      try {
        const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
        if (snap?.dispatch) result.push(cloneSnapshot(snap))
      } catch (err) {
        console.error(`[RunCoordinator] 跳过腐坏 run 记录 runId=${runId}:`, err)
      }
    }
    return result
  }

  /** 枚举带接力预约的快照（内存优先于磁盘；腐坏记录隔离跳过）：供接力接管与启动对账。 */
  listRelayTriggerSnapshots(): RunSnapshot[] {
    const result: RunSnapshot[] = []
    for (const runId of this.store.listRunIds()) {
      try {
        const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
        if (snap?.relayTrigger) result.push(cloneSnapshot(snap))
      } catch (err) {
        console.error(`[RunCoordinator] 跳过腐坏 run 记录 runId=${runId}:`, err)
      }
    }
    return result
  }

  /**
   * 指定会话是否存在「占用 turn」的非终态 run。
   *
   * 占用 turn 的状态：模型正在推理 / 重试 / 恢复 / 取消中 / 等待用户输入。
   * 只要该会话下存在任意一个这样的 run，就认为该会话的 turn 尚未结束，
   * 入口锁据此拒绝同会话的新 turn（让新消息进 steering queue）。
   * waiting_user 也算占用：用户尚未回应，该会话仍处于一轮未闭合状态。
   * excludeRunId 指定的 run 不计入占用：其收敛/恢复由调用方自己的执行身份处理
   * （如 followup 幂等重试要经共享段把崩溃残留收敛为 interrupted 再恢复）。
   */
  hasActiveRunForSession(
    sessionId: string,
    options?: { readonly excludeRunId?: string }
  ): boolean {
    const runIds = this.sessionIndex.get(sessionId)
    if (!runIds) return false
    for (const runId of runIds) {
      if (runId === options?.excludeRunId) continue
      const snap = this.runs.get(runId)
      if (!snap) continue
      if (
        snap.status === 'running' ||
        snap.status === 'retrying' ||
        snap.status === 'resuming' ||
        snap.status === 'cancelling' ||
        snap.status === 'waiting_user'
      ) {
        return true
      }
    }
    return false
  }

  // ── 状态转换 ─────────────────────────────────────────────

  /**
   * 会话删除前的 durable run 门禁：任何非终态都必须 fail closed。
   * 腐坏记录不隔离：删除是破坏性操作，无法证明终态就必须失败关闭。
   */
  assertNoNonTerminalRunsForSessions(sessionIds: ReadonlySet<string>): void {
    for (const runId of this.store.listRunIds()) {
      const snapshot = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
      if (
        snapshot &&
        sessionIds.has(snapshot.sessionId) &&
        !isTerminalRunStatus(snapshot.status)
      ) {
        throw new Error(`会话 ${snapshot.sessionId} 的 run ${runId} 尚未终态`)
      }
    }
  }

  /**
   * 删除会话子树后，由 Run Owner 回收对应终态快照与内存索引。
   * 删除循环对腐坏记录隔离跳过（终态门禁已先行失败关闭）。
   */
  deleteRunsForSessions(sessionIds: ReadonlySet<string>): number {
    this.assertNoNonTerminalRunsForSessions(sessionIds)
    let deleted = 0
    for (const runId of this.store.listRunIds()) {
      const knownSessionId = this.runs.get(runId)?.sessionId ?? this.store.getIndexedSessionId(runId)
      if (knownSessionId !== undefined && !sessionIds.has(knownSessionId)) continue
      let snapshot: RunSnapshot | null
      try {
        snapshot = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
      } catch (err) {
        console.error(`[RunCoordinator] 跳过腐坏 run 记录 runId=${runId}:`, err)
        continue
      }
      if (!snapshot || !sessionIds.has(snapshot.sessionId)) continue
      this.store.deleteRun(runId)
      this.runs.delete(runId)
      this.budgets.delete(runId)
      this.sessionIndex.get(snapshot.sessionId)?.delete(runId)
      for (const key of [...this.firedTerminalHooks]) {
        if (key.startsWith(`${runId}|`)) this.firedTerminalHooks.delete(key)
      }
      deleted++
    }
    for (const sessionId of sessionIds) {
      if (this.sessionIndex.get(sessionId)?.size === 0) this.sessionIndex.delete(sessionId)
    }
    return deleted
  }

  transition(
    runId: string,
    to: RunStatus,
    eventType: string,
    payload?: Record<string, unknown>
  ): RunSnapshot | null {
    const snap = this.requireMutable(runId)
    if (!snap) return null

    if (isHardTerminalRunStatus(snap.status)) {
      // 硬终态：禁止再转
      return cloneSnapshot(snap)
    }

    if (isHardTerminalRunStatus(to) || to === 'interrupted') {
      // 终态必须走 commitTerminal
      return this.commitTerminal({
        runId,
        status: to as CommitTerminalParams['status'],
        reason: typeof payload?.reason === 'string' ? payload.reason : undefined,
        terminalTransitionId:
          typeof payload?.terminalTransitionId === 'string'
            ? payload.terminalTransitionId
            : undefined
      })
    }

    // interrupted → resuming 等非硬终态转换
    if (isTerminalRunStatus(snap.status) && snap.status !== 'interrupted') {
      return cloneSnapshot(snap)
    }

    const allowed = RUN_STATUS_TRANSITIONS[snap.status]
    if (!allowed.includes(to)) {
      console.warn(
        `[RunCoordinator] 非法转换 ${snap.status} → ${to} (runId=${runId})，忽略`
      )
      return cloneSnapshot(snap)
    }

    snap.status = to
    snap.updatedAt = Date.now()
    snap.lastHeartbeatAt = snap.updatedAt
    this.commit(snap, eventType, payload)
    return cloneSnapshot(snap)
  }

  /** 进入 waiting_user */
  markWaitingUser(runId: string, progressLabel?: string): RunSnapshot | null {
    const snap = this.requireMutable(runId)
    if (!snap) return null
    if (snap.status === 'waiting_user') {
      if (progressLabel) {
        snap.progress = { ...(snap.progress ?? {}), label: progressLabel }
        snap.updatedAt = Date.now()
        this.commit(snap, 'waiting_user_progress', { label: progressLabel })
      }
      return cloneSnapshot(snap)
    }
    if (progressLabel) {
      snap.progress = { ...(snap.progress ?? {}), label: progressLabel }
    }
    return this.transition(runId, 'waiting_user', 'waiting_user', {
      label: progressLabel
    })
  }

  markRetrying(runId: string, attempt?: RunAttemptInfo): RunSnapshot | null {
    if (attempt) this.setCurrentAttempt(runId, attempt)
    return this.transition(runId, 'retrying', 'retrying', attempt as unknown as Record<string, unknown>)
  }

  /** 取消：立即 cancelling；真正终态由 commitTerminal('cancelled') 确认 */
  beginCancel(runId: string): RunSnapshot | null {
    const snap = this.requireMutable(runId)
    if (!snap) return null
    if (snap.status === 'cancelling') return cloneSnapshot(snap)
    return this.transition(runId, 'cancelling', 'cancelling')
  }

  /**
   * 提交终态（只能成功一次）。
   * 触发 terminal hook 时用 runId+terminalTransitionId+hookName 去重。
   */
  commitTerminal(params: CommitTerminalParams): RunSnapshot | null {
    const snap = this.requireMutable(params.runId)
    if (!snap) {
      // 可能已从磁盘加载为终态
      const existing = this.getSnapshot(params.runId)
      return existing ? cloneSnapshot(existing) : null
    }

    if (isHardTerminalRunStatus(snap.status) || snap.status === 'interrupted') {
      return cloneSnapshot(snap)
    }

    // cancelling → cancelled；其它路径允许直接 completed/failed/interrupted
    if (params.status === 'cancelled' && snap.status !== 'cancelling') {
      const allowed = RUN_STATUS_TRANSITIONS[snap.status]
      if (allowed.includes('cancelling')) {
        snap.status = 'cancelling'
        snap.updatedAt = Date.now()
      }
    } else if (params.status !== 'cancelled') {
      const viaCancelling = snap.status === 'cancelling'
      if (!viaCancelling) {
        const allowed = RUN_STATUS_TRANSITIONS[snap.status]
        // interrupted 可从多数非终态进入
        if (params.status === 'interrupted') {
          // 放行
        } else if (!allowed.includes(params.status) && !allowed.includes('cancelling')) {
          console.warn(
            `[RunCoordinator] 无法提交终态 ${params.status} from ${snap.status}`
          )
          return cloneSnapshot(snap)
        }
      }
    }

    const transitionId = params.terminalTransitionId ?? randomUUID()
    snap.status = params.status
    snap.terminalReason = params.reason
    // 只有 completed 才携带截断原因；取消 / 失败 / 中断强制清空（取消优先于截断）
    snap.incompleteReason = params.status === 'completed' ? params.incompleteReason : undefined
    snap.terminalTransitionId = transitionId
    snap.updatedAt = Date.now()
    snap.lastHeartbeatAt = snap.updatedAt

    // interrupted 需要在重启后恢复待处理交互；硬终态才取消 resolver 对应的 durable entry。
    if (params.status !== 'interrupted') {
      for (const inter of snap.pendingInteractions) {
        if (inter.status === 'pending' || inter.status === 'submitting') {
          inter.status = 'cancelled'
          inter.version += 1
        }
      }
    }

    const terminalPayload: Record<string, unknown> = {
      status: params.status,
      reason: params.reason,
      terminalTransitionId: transitionId,
      ...(snap.incompleteReason ? { incompleteReason: snap.incompleteReason } : {})
    }
    try {
      this.commit(snap, 'terminal', terminalPayload)
    } catch (error) {
      if (error instanceof RunSnapshotWriteError) {
        // WAL（events.jsonl）已持久化终态事件，仅 snapshot.json 因短暂占用未替换：
        // 保留内存终态并广播以解除界面运行态，同时后台补写快照。
        const event: RunEventRecord = {
          sequence: snap.sequence,
          runId: snap.runId,
          type: 'terminal',
          at: snap.updatedAt,
          payload: terminalPayload
        }
        this.runs.set(snap.runId, snap)
        this.indexSession(snap.sessionId, snap.runId)
        this.publishSnapshot(snap, event)
        this.scheduleSnapshotFlush(snap.runId)
      } else {
        // 磁盘完全不可写时仍发布内存终态，避免运行已退出但界面长期卡在运行中
        const event: RunEventRecord = {
          sequence: snap.sequence,
          runId: snap.runId,
          type: 'terminal',
          at: snap.updatedAt,
          payload: terminalPayload
        }
        this.runs.set(snap.runId, snap)
        this.indexSession(snap.sessionId, snap.runId)
        this.publishSnapshot(snap, event)
        throw error
      }
    }

    // exactly-once terminal hooks
    const hookName = mapTerminalToHook(params.status)
    if (hookName) {
      void this.fireTerminalHook(params.runId, transitionId, hookName, snap).catch(err => {
        console.error(`[RunCoordinator] fireTerminalHook ${hookName} 失败 runId=${params.runId}:`, err)
      })
    }

    return cloneSnapshot(snap)
  }

  heartbeat(runId: string, progress?: RunProgress): void {
    const snap = this.requireMutable(runId)
    if (!snap) return
    snap.lastHeartbeatAt = Date.now()
    snap.updatedAt = snap.lastHeartbeatAt
    if (progress) snap.progress = progress
    this.commit(snap, 'heartbeat', progress as unknown as Record<string, unknown>)
  }

  /**
   * 轻量刷新 lastHeartbeatAt（不落盘、不广播）。
   * 供事件流 / stall detector 使用，避免每个 text_delta 触发完整 commit。
   */
  touchHeartbeat(runId: string): void {
    const snap = this.runs.get(runId)
    if (!snap || isHardTerminalRunStatus(snap.status)) return
    const now = Date.now()
    snap.lastHeartbeatAt = now
    snap.updatedAt = now
  }

  /**
   * stall detector 用：返回 run 是否处于「应有心跳的活跃执行」及最近心跳时间。
   * waiting_user / retrying / cancelling / 终态 不算 stall 候选。
   */
  getStallLiveness(runId: string): {
    status: RunStatus
    lastHeartbeatAt: number
    /** true = 处于 running，超时未心跳才应告警 */
    expectHeartbeat: boolean
  } | null {
    const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    if (!snap) return null
    return {
      status: snap.status,
      lastHeartbeatAt: snap.lastHeartbeatAt,
      expectHeartbeat: snap.status === 'running'
    }
  }

  setCurrentAttempt(runId: string, attempt: RunAttemptInfo | null): void {
    const snap = this.requireMutable(runId)
    if (!snap) return
    snap.currentAttempt = attempt
    snap.updatedAt = Date.now()
    this.commit(snap, 'attempt_update', attempt as unknown as Record<string, unknown>)
  }

  setMessageId(runId: string, messageId: string): void {
    const snap = this.requireMutable(runId)
    if (!snap) return
    snap.messageId = messageId
    snap.updatedAt = Date.now()
    this.commit(snap, 'message_bound', { messageId })
  }

  // ── Interaction ──────────────────────────────────────────

  addInteraction(interaction: PendingInteraction): void {
    const snap = this.requireMutable(interaction.runId)
    if (!snap) return
    const idx = snap.pendingInteractions.findIndex(
      i => i.interactionId === interaction.interactionId
    )
    if (idx >= 0) {
      snap.pendingInteractions[idx] = interaction
    } else {
      snap.pendingInteractions.push(interaction)
    }
    snap.updatedAt = Date.now()
    if (snap.status === 'running' || snap.status === 'retrying') {
      snap.status = 'waiting_user'
    }
    this.commit(snap, 'interaction_enqueued', {
      interactionId: interaction.interactionId,
      type: interaction.type
    })
  }

  updateInteraction(
    runId: string,
    interactionId: string,
    patch: Partial<PendingInteraction>
  ): PendingInteraction | null {
    const snap = this.requireMutable(runId)
    if (!snap) return null
    const idx = snap.pendingInteractions.findIndex(i => i.interactionId === interactionId)
    if (idx < 0) return null
    const next = { ...snap.pendingInteractions[idx], ...patch }
    snap.pendingInteractions[idx] = next
    snap.updatedAt = Date.now()
    this.commit(snap, 'interaction_updated', {
      interactionId,
      status: next.status,
      version: next.version
    })
    return { ...next }
  }

  findInteraction(interactionId: string): PendingInteraction | null {
    for (const snap of this.runs.values()) {
      const found = snap.pendingInteractions.find(i => i.interactionId === interactionId)
      if (found) return { ...found }
    }
    // 磁盘兜底
    for (const runId of this.store.listRunIds()) {
      const snap = this.store.loadSnapshot(runId)
      if (!snap) continue
      const found = snap.pendingInteractions.find(i => i.interactionId === interactionId)
      if (found) {
        this.runs.set(runId, snap)
        this.indexSession(snap.sessionId, runId)
        return { ...found }
      }
    }
    return null
  }

  listPendingInteractionsForSession(sessionId: string): PendingInteraction[] {
    const result: PendingInteraction[] = []
    const seen = new Set<string>()
    for (const snap of this.runs.values()) {
      if (snap.sessionId !== sessionId) continue
      for (const i of snap.pendingInteractions) {
        if (i.status === 'pending' || i.status === 'submitting') {
          if (!seen.has(i.interactionId)) {
            seen.add(i.interactionId)
            result.push({ ...i })
          }
        }
      }
    }
    return result
  }

  /** 无 pending 时从 waiting_user 回到 running */
  resumeFromWaitingIfClear(runId: string): void {
    const snap = this.requireMutable(runId)
    if (!snap) return
    if (snap.status !== 'waiting_user') return
    const stillPending = snap.pendingInteractions.some(
      i => i.status === 'pending' || i.status === 'submitting'
    )
    if (!stillPending) {
      this.transition(runId, 'running', 'resumed_from_waiting')
    }
  }

  // ── 工具对账 ─────────────────────────────────────

  recordToolPhase(
    runId: string,
    toolCallId: string,
    toolName: string,
    phase: ToolCommitPhase,
    opts?: { idempotent?: boolean; checkpointRef?: string }
  ): void {
    const snap = this.requireMutable(runId)
    if (!snap) return
    const commits = snap.toolCommits ?? (snap.toolCommits = [])
    const idx = commits.findIndex(c => c.toolCallId === toolCallId)
    const record: ToolCommitRecord = {
      toolCallId,
      toolName,
      phase,
      idempotent: opts?.idempotent ?? false,
      updatedAt: Date.now(),
      ...(opts?.checkpointRef ? { checkpointRef: opts.checkpointRef } : {})
    }
    if (idx >= 0) {
      commits[idx] = { ...commits[idx], ...record }
    } else {
      commits.push(record)
    }
    snap.updatedAt = Date.now()
    this.commit(snap, 'tool_phase', {
      toolCallId,
      toolName,
      phase,
      idempotent: record.idempotent
    })
  }

  /**
   * 写入/更新执行中 turnDraft（工具边界 fsync）。
   * blocks 为当前 assistant 草稿的完整快照；finalized=true 表示已写入 SessionStore。
   */
  upsertTurnDraft(
    runId: string,
    draft: {
      messageId: string
      attemptId?: string
      continuationParentId?: string
      blocks: import('../../shared/session/types').MessageBlock[]
      userDelivery?: import('../../shared/session/types').UserDeliveryFacts
      finalized?: boolean
    }
  ): RunSnapshot | null {
    const snap = this.requireMutable(runId)
    if (!snap) return null
    const now = Date.now()
    const continuationParentId = draft.continuationParentId ??
      (snap.turnDraft?.messageId === draft.messageId ? snap.turnDraft.continuationParentId : undefined)
    snap.turnDraft = {
      messageId: draft.messageId,
      ...(continuationParentId ? { continuationParentId } : {}),
      ...(draft.userDelivery ? { userDelivery: structuredClone(draft.userDelivery) } : {}),
      attemptId: draft.attemptId ?? snap.currentAttempt?.attemptId ?? 'default',
      blocks: structuredClone(draft.blocks),
      finalized: draft.finalized ?? false,
      updatedAt: now
    }
    if (draft.messageId) snap.messageId = draft.messageId
    snap.updatedAt = now
    this.commit(snap, draft.finalized ? 'turn_draft_finalized' : 'turn_draft_upsert', {
      messageId: draft.messageId,
      blockCount: draft.blocks.length,
      finalized: draft.finalized ?? false
    })
    return cloneSnapshot(snap)
  }

  /** 把无法安全归档的残留草稿留证到 run 目录（诊断用，不改运行状态）。 */
  quarantineTurnDraft(runId: string, payload: unknown): void {
    this.store.quarantineDraft(runId, payload)
  }

  /** 终态后清除草稿（仅在 SessionStore 已幂等写入后调用） */
  clearTurnDraft(runId: string): void {
    const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    if (!snap) return
    if (!snap.turnDraft) return
    snap.turnDraft = null
    // 终态后仍允许清草稿：绕过 requireMutable，但必须走统一 commit
    this.runs.set(runId, snap)
    this.commit(snap, 'turn_draft_cleared', {})
  }

  /**
   * 更新源 run 的投递控制（绑定/暂停/失效原因）。终态后允许更新：绕过 requireMutable，
   * 但走统一 commit；只写 deliveryBinding，不动 executionGeneration，不提交业务终态。
   * 幂等：除 updatedAt 外内容一致时不重复落盘。
   * 候选快照单独提交；失败后丢弃内存，由 Store 恢复可能已落盘的事件再重试。
   */
  updateDeliveryBinding(
    runId: string,
    patch: {
      boundRunId?: string
      boundSessionId?: string
      paused?: boolean
      invalidatedReason?: string
    }
  ): RunSnapshot | null {
    const current = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    if (!current) return null
    const next: SubagentDeliveryBinding = {
      ...current.deliveryBinding,
      ...patch,
      version: 1,
      updatedAt: Date.now()
    }
    if (current.deliveryBinding && deliveryBindingContentEquals(current.deliveryBinding, next)) {
      return cloneSnapshot(current)
    }
    const candidate = cloneSnapshot(current)
    candidate.deliveryBinding = next
    try {
      this.commit(candidate, 'delivery_binding', { binding: { ...next } })
    } catch (err) {
      // 事件可能已 fsync；下一次访问必须由 Store 恢复，不能退回旧序号重写。
      this.runs.delete(runId)
      throw err
    }
    return cloneSnapshot(candidate)
  }

  /** 持久化 interaction command 回执（跨重启幂等） */
  rememberCommandAck(runId: string, ack: InteractionCommandAck): void {
    const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    if (!snap) return
    const list = snap.commandAcks ?? (snap.commandAcks = [])
    if (list.some(a => a.commandId === ack.commandId)) return
    list.push(ack)
    if (list.length > 200) list.splice(0, list.length - 200)
    this.runs.set(runId, snap)
    this.commit(snap, 'command_ack', {
      commandId: ack.commandId,
      ok: ack.ok,
      code: ack.code
    })
  }

  /** 查找已持久化的 command 回执 */
  findCommandAck(commandId: string): InteractionCommandAck | null {
    for (const snap of this.runs.values()) {
      const hit = snap.commandAcks?.find(a => a.commandId === commandId)
      if (hit) return hit
    }
    // 磁盘扫描（冷启动后内存未热加载时）；腐坏记录隔离跳过
    for (const runId of this.store.listRunIds()) {
      let snap: RunSnapshot | null
      try {
        snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
      } catch (err) {
        console.error(`[RunCoordinator] 跳过腐坏 run 记录 runId=${runId}:`, err)
        continue
      }
      if (!snap) continue
      this.runs.set(runId, snap)
      const hit = snap.commandAcks?.find(a => a.commandId === commandId)
      if (hit) return hit
    }
    return null
  }

  // ── 启动扫描 / 中断对账 ──────────────────────────────────

  /**
   * 启动专用：先于会话控制意图重放，把尾部事件领先快照的 run 收敛进内存。
   * 不标记任何状态、不写新事件；对账（interrupted 标记）仍由 reconcileOnStartup 负责。
   * 意图重放的绑定更新若基于旧快照提交，会以旧序号覆盖事件日志、掩埋已落盘的
   * 绑定事实并产生重复 sequence，必须先在这里收敛读取基线。
   */
  convergeProtocolTailsOnStartup(): void {
    // 终态新协议记录的尾部投递事件先收敛；普通历史终态不读事件日志
    for (const snap of this.store.recoverTerminalProtocolTails()) {
      this.runs.set(snap.runId, snap)
      this.indexSession(snap.sessionId, snap.runId)
    }
    // 非终态 run 按事件尾部收敛入内存（含重放），意图重放可能取消或失效化它们
    for (const snap of this.store.listNonTerminalSnapshots()) {
      this.runs.set(snap.runId, snap)
      this.indexSession(snap.sessionId, snap.runId)
    }
  }

  /**
   * 启动时扫描未终态 run：标记 interrupted，不自动重放非幂等工具。
   * 返回被标记的 snapshot 列表，供 UI 提供「继续分析 / 回滚本轮 / 查看已执行步骤」。
   */
  reconcileOnStartup(): RunSnapshot[] {
    // 终态新协议记录的尾部投递事件在启动收敛；普通历史不扫描事件日志。
    for (const snap of this.store.recoverTerminalProtocolTails()) {
      this.runs.set(snap.runId, snap)
      this.indexSession(snap.sessionId, snap.runId)
    }

    const interrupted: RunSnapshot[] = []
    for (const snap of this.store.listNonTerminalSnapshots()) {
      // 载入内存（listNonTerminal 已做事件尾部重放）
      this.runs.set(snap.runId, snap)
      this.indexSession(snap.sessionId, snap.runId)

      if (isTerminalRunStatus(snap.status)) continue

      // 唯一例外：有效内部接力预约（queued 且从未进入执行）保留原 runId，
      // 由启动接管流程执行或带原因结算；普通 queued run 一律按中断收敛。
      if (snap.relayTrigger && snap.status === 'queued' && !snap.turnStartedAt) continue

      const commits = snap.toolCommits ?? []
      for (const c of commits) {
        if ((c.phase === 'prepared' || c.phase === 'executing') && !c.idempotent) {
          c.phase = 'failed'
          c.updatedAt = Date.now()
        }
      }

      const transitionId = randomUUID()
      snap.status = 'interrupted'
      snap.terminalReason = 'process_exit'
      snap.terminalTransitionId = transitionId
      snap.executionGeneration = 0
      // 进程已退出，挂起交互不再有回答方：收敛为终态（version 递增），
      // 防止「等待你处理」徽标与子代理恢复门禁被残留 pending 永久卡住。
      // 该收敛只在启动对账发生：will-quit 时间受限且对账幂等，两处并存属于重复路径。
      for (const inter of snap.pendingInteractions) {
        if (inter.status === 'pending' || inter.status === 'submitting') {
          inter.status = 'cancelled'
          inter.version += 1
        }
      }
      this.runs.set(snap.runId, snap)
      this.commit(snap, 'reconcile_interrupted', { reason: 'process_exit' })
      interrupted.push(cloneSnapshot(snap))
    }

    // 扫描终态 run 的未完成 outbox，供 handler 注册后 drain
    this.pendingOutboxOnStartup = this.collectPendingOutboxKeys()
    this.cancelLegacyStageReviewInteractions()
    return interrupted
  }

  /**
   * 旧 XForge 计划审阅已无执行方：把仍挂起的 stage_transition 交互一次性收敛为 cancelled，
   * 避免历史会话出现永远等待的批准卡。只处理该类交互，普通 plan 的 switch_mode(default) 审批不受影响。
   * 已中断 run 的交互在上一轮启动对账里已统一收敛，这里只补齐旧版本留下的终态记录。
   */
  private cancelLegacyStageReviewInteractions(): void {
    for (const runId of this.store.listRunIds()) {
      let peek: RunSnapshot | null
      try {
        peek = this.store.loadSnapshot(runId)
      } catch (err) {
        console.error(`[RunCoordinator] 跳过腐坏 run 记录 runId=${runId}:`, err)
        continue
      }
      if (!peek || !hasPendingLegacyStageReview(peek)) continue
      const snap =
        isTerminalRunStatus(peek.status) && !peek.dispatch && !peek.deliveryBinding
          ? peek
          : this.store.loadSnapshotWithReplay(runId)
      if (!snap) continue
      let changed = false
      for (const inter of snap.pendingInteractions) {
        if (inter.status !== 'pending' && inter.status !== 'submitting') continue
        if (inter.type !== 'planApproval' || inter.payload.toolName !== 'stage_transition') continue
        inter.status = 'cancelled'
        inter.version += 1
        changed = true
      }
      if (!changed) continue
      this.runs.set(snap.runId, snap)
      this.indexSession(snap.sessionId, snap.runId)
      this.commit(snap, 'reconcile_legacy_plan_review', { reason: 'xforge_removed' })
    }
  }

  /** 启动时发现的 pending outbox keys，供 drainPendingOutbox 使用 */
  private pendingOutboxOnStartup: string[] = []

  private collectPendingOutboxKeys(): string[] {
    const keys: string[] = []
    for (const runId of this.store.listRunIds()) {
      let snap: RunSnapshot | null
      try {
        snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
      } catch (err) {
        console.error(`[RunCoordinator] 跳过腐坏 run 记录 runId=${runId}:`, err)
        continue
      }
      if (!snap?.terminalOutbox) continue
      this.runs.set(runId, snap)
      for (const e of snap.terminalOutbox) {
        if (e.status === 'pending' || e.status === 'failed' || e.status === 'delivering') {
          keys.push(e.key)
        }
      }
    }
    return keys
  }

  // ── Terminal hooks（exactly-once） ────────────────────────

  private async fireTerminalHook(
    runId: string,
    terminalTransitionId: string,
    hookName: TerminalHookName,
    snapshot: RunSnapshot
  ): Promise<void> {
    const key = `${runId}|${terminalTransitionId}|${hookName}`
    const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    const outbox = snap?.terminalOutbox ?? []
    const existing = outbox.find(e => e.key === key)
    if (existing?.status === 'delivered' || this.firedTerminalHooks.has(key)) {
      this.firedTerminalHooks.add(key)
      return
    }

    // 持久化 pending（无 handler 时保持 pending，不得标 delivered）
    if (snap && !existing) {
      const entry: TerminalOutboxEntry = {
        key,
        runId,
        terminalTransitionId,
        hookName,
        status: 'pending',
        at: Date.now(),
        idempotencyKey: key
      }
      const list = snap.terminalOutbox ?? (snap.terminalOutbox = [])
      list.push(entry)
      this.runs.set(runId, snap)
      this.commitTerminalOutbox(snap, 'terminal_outbox_pending', { key, hookName })
    }

    const handlers = this.terminalHookHandlers.get(hookName)
    if (!handlers || handlers.size === 0) {
      // 无 handler：保持 pending，等注册后 drain
      return
    }

    await this.deliverOutboxEntry(runId, key, snapshot)
  }

  /**
   * 投递单条 outbox：成功才 delivered；失败保留 pending/failed。
   * 采用 at-least-once + handler 侧 idempotencyKey 去重，不宣称 exactly-once。
   */
  private async deliverOutboxEntry(
    runId: string,
    key: string,
    snapshot: RunSnapshot
  ): Promise<void> {
    const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    if (!snap?.terminalOutbox) return
    const entry = snap.terminalOutbox.find(e => e.key === key)
    if (!entry || entry.status === 'delivered') return

    const hookName = entry.hookName as TerminalHookName
    const handlers = this.terminalHookHandlers.get(hookName)
    if (!handlers || handlers.size === 0) return

    entry.status = 'delivering'
    entry.at = Date.now()
    this.runs.set(runId, snap)
    this.commitTerminalOutbox(snap, 'terminal_outbox_delivering', { key })

    const ctx: TerminalHookContext = {
      runId,
      terminalTransitionId: entry.terminalTransitionId,
      hookName,
      snapshot: cloneSnapshot(snapshot)
    }

    const errors: string[] = []
    for (const handler of handlers) {
      try {
        await handler(ctx)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        errors.push(msg)
        console.error(`[RunCoordinator] terminal hook ${hookName} 失败:`, err)
      }
    }

    if (errors.length > 0) {
      entry.status = 'failed'
      entry.lastError = errors.join('; ').slice(0, 500)
      entry.at = Date.now()
      this.runs.set(runId, snap)
      this.commitTerminalOutbox(snap, 'terminal_outbox_failed', { key, error: entry.lastError })
      return
    }

    entry.status = 'delivered'
    entry.at = Date.now()
    entry.lastError = undefined
    this.firedTerminalHooks.add(key)
    if (this.firedTerminalHooks.size > 512) {
      const oldest = this.firedTerminalHooks.values().next().value
      if (oldest !== undefined) this.firedTerminalHooks.delete(oldest)
    }
    this.runs.set(runId, snap)
    this.commitTerminalOutbox(snap, 'terminal_outbox_delivered', { key })
  }

  /** 终态 outbox 写入：若 WAL 已落盘而 snapshot.json 暂被占用，保留内存终态并排程补写。 */
  private commitTerminalOutbox(
    snap: RunSnapshot,
    eventType: string,
    payload: Record<string, unknown>
  ): void {
    try {
      this.commit(snap, eventType, payload)
    } catch (error) {
      if (error instanceof RunSnapshotWriteError) {
        this.runs.set(snap.runId, snap)
        this.indexSession(snap.sessionId, snap.runId)
        this.scheduleSnapshotFlush(snap.runId)
        return
      }
      throw error
    }
  }

  /**
   * handler 注册后或启动后：重试所有 pending/failed outbox。
   * 按 runId 绑定，避免全局 AgentLoop 串线。
   */
  async drainPendingOutbox(filterRunId?: string): Promise<number> {
    let delivered = 0
    for (const runId of this.store.listRunIds()) {
      if (filterRunId && runId !== filterRunId) continue
      const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
      if (!snap?.terminalOutbox) continue
      this.runs.set(runId, snap)
      for (const entry of [...snap.terminalOutbox]) {
        if (entry.status !== 'pending' && entry.status !== 'failed') continue
        await this.deliverOutboxEntry(runId, entry.key, snap)
        const after = (this.runs.get(runId) ?? snap).terminalOutbox?.find(e => e.key === entry.key)
        if (after?.status === 'delivered') delivered += 1
      }
    }
    return delivered
  }

  onTerminalHook(hookName: TerminalHookName, handler: TerminalHookHandler): () => void {
    let set = this.terminalHookHandlers.get(hookName)
    if (!set) {
      set = new Set()
      this.terminalHookHandlers.set(hookName, set)
    }
    set.add(handler)
    // 新 handler 注册后尝试 drain pending（at-least-once）
    void this.drainPendingOutbox().catch(err => {
      console.error('[RunCoordinator] drainPendingOutbox 失败:', err)
    })
    return () => {
      set!.delete(handler)
    }
  }

  /** 供外部（AgentLoop 适配）查询某 hook 是否已对当前 terminal 触发过 */
  hasFiredTerminalHook(
    runId: string,
    terminalTransitionId: string,
    hookName: TerminalHookName
  ): boolean {
    if (this.firedTerminalHooks.has(`${runId}|${terminalTransitionId}|${hookName}`)) return true
    const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    const key = `${runId}|${terminalTransitionId}|${hookName}`
    return snap?.terminalOutbox?.some(e => e.key === key && e.status === 'delivered') ?? false
  }

  /**
   * 作用域内 commit 只 reduce 内存并收集事件，离开后一次批量落盘并广播最新快照。
   * 嵌套调用合并到外层；空作用域不写盘。
   */
  batch<T>(runId: string, fn: () => T): T {
    this.enterBatch(runId)
    try {
      return fn()
    } finally {
      this.leaveBatch(runId)
    }
  }

  // ── 内部 ─────────────────────────────────────────────────

  private requireMutable(runId: string): RunSnapshot | null {
    let snap = this.runs.get(runId)
    if (!snap) {
      const loaded = this.store.loadSnapshot(runId)
      if (!loaded) return null
      this.runs.set(runId, loaded)
      this.indexSession(loaded.sessionId, runId)
      snap = loaded
    }
    // 硬终态不可变；interrupted 允许 → resuming
    if (isHardTerminalRunStatus(snap.status)) return null
    return snap
  }

  private commit(
    snapshot: RunSnapshot,
    eventType: string,
    payload?: Record<string, unknown>
  ): void {
    snapshot.sequence += 1
    snapshot.updatedAt = Date.now()
    this.runs.set(snapshot.runId, snapshot)
    this.indexSession(snapshot.sessionId, snapshot.runId)
    if ((this.batchDepthByRun.get(snapshot.runId) ?? 0) > 0) {
      const pending = this.pendingBatchEvents.get(snapshot.runId) ?? []
      pending.push({
        type: eventType,
        sequence: snapshot.sequence,
        payload,
        at: snapshot.updatedAt
      })
      this.pendingBatchEvents.set(snapshot.runId, pending)
      return
    }
    let event: RunEventRecord
    try {
      event = this.store.commitTransaction(snapshot, eventType, payload)
    } catch (error) {
      this.runs.delete(snapshot.runId)
      throw error
    }
    this.publishSnapshot(snapshot, event)
    if (isTerminalRunStatus(snapshot.status)) {
      this.evictOldTerminalRuns(snapshot.runId)
    }
  }

  private publishSnapshot(snapshot: RunSnapshot, event: RunEventRecord): void {
    // onSnapshot 保持现有调用顺序与错误语义，不擅自改变。
    this.onSnapshot?.(cloneSnapshot(snapshot), event)
    if (this.snapshotListeners.size === 0) return
    // 每个 subscriber 各自 clone，避免一个 listener 修改后污染后续 listener 观察。
    for (const listener of this.snapshotListeners) {
      try {
        listener(cloneSnapshot(snapshot), event)
      } catch (err) {
        console.error('[RunCoordinator] snapshot listener 抛错:', err)
      }
    }
  }

  private enterBatch(runId: string): void {
    this.batchDepthByRun.set(runId, (this.batchDepthByRun.get(runId) ?? 0) + 1)
  }

  private leaveBatch(runId: string): void {
    const next = (this.batchDepthByRun.get(runId) ?? 1) - 1
    if (next > 0) {
      this.batchDepthByRun.set(runId, next)
      return
    }
    this.batchDepthByRun.delete(runId)
    const events = this.pendingBatchEvents.get(runId)
    this.pendingBatchEvents.delete(runId)
    if (!events || events.length === 0) return
    const snap = this.runs.get(runId)
    if (!snap) return
    let records: RunEventRecord[]
    try {
      records = this.store.commitTransactionBatch(snap, events)
    } catch (error) {
      this.runs.delete(runId)
      throw error
    }
    const last = records[records.length - 1]
    if (last) this.publishSnapshot(snap, last)
    if (isTerminalRunStatus(snap.status)) {
      this.evictOldTerminalRuns(snap.runId)
    }
  }

  private scheduleSnapshotFlush(runId: string, attempt = 0): void {
    const delaysMs = [300, 700, 1500, 3000]
    if (attempt >= delaysMs.length) return
    const existing = this.pendingSnapshotFlushTimers.get(runId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.pendingSnapshotFlushTimers.delete(runId)
      const latest = this.runs.get(runId)
      if (!this.store.flushPendingSnapshot(runId, latest)) {
        this.scheduleSnapshotFlush(runId, attempt + 1)
      }
    }, delaysMs[attempt]!)
    timer.unref?.()
    this.pendingSnapshotFlushTimers.set(runId, timer)
  }

  /**
   * 绑定执行 generation（权威 fencing）。
   * 副作用入口用 isExecutionCurrent 校验。
   */
  bindExecutionGeneration(runId: string, generation: number): RunSnapshot | null {
    const snap = this.requireMutable(runId)
    if (!snap) return null
    snap.executionGeneration = generation
    this.commit(snap, 'execution_generation', { executionGeneration: generation })
    return cloneSnapshot(snap)
  }

  /**
   * 使当前 executionGeneration 失效（grace 超时 / 强制中断）。
   * 旧 continuation 不得再写文件或提交工具结果。
   */
  invalidateExecutionGeneration(runId: string): RunSnapshot | null {
    const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    if (!snap) return null
    const prev = snap.executionGeneration
    // 清零表示无有效 generation；保留 prev 在事件里便于审计
    snap.executionGeneration = 0
    snap.updatedAt = Date.now()
    this.runs.set(runId, snap)
    this.commit(snap, 'execution_generation_invalidated', {
      previousGeneration: prev ?? null
    })
    return cloneSnapshot(snap)
  }

  /** 统一 fencing 检查：run 存在且 generation 与权威 snapshot 一致且非 0 */
  isExecutionCurrent(runId: string, generation: number): boolean {
    if (!generation || generation <= 0) return false
    const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    if (!snap) return false
    return (
      !isTerminalRunStatus(snap.status) &&
      snap.executionGeneration === generation
    )
  }

  /** 将 fail-closed 身份冲突写入 run event/progress，避免只留下易丢失的控制台日志。 */
  recordDiagnostic(runId: string, code: string, message: string): RunSnapshot | null {
    const snap = this.runs.get(runId) ?? this.store.loadSnapshot(runId)
    if (!snap) return null
    snap.progress = {
      ...(snap.progress ?? {}),
      label: message,
      extras: { ...(snap.progress?.extras ?? {}), diagnosticCode: code }
    }
    snap.updatedAt = Date.now()
    this.commit(snap, 'diagnostic', { code, message })
    return cloneSnapshot(snap)
  }

  private indexSession(sessionId: string, runId: string): void {
    let set = this.sessionIndex.get(sessionId)
    if (!set) {
      set = new Set()
      this.sessionIndex.set(sessionId, set)
    }
    set.add(runId)
  }

  /**
   * 终态快照已落盘，热缓存只保留最近上限条与活跃会话最近一轮，
   * 避免长任务持续驻留大量完整 turnDraft 造成主进程堆膨胀；淘汰后按需从 RunStore 回读。
   */
  private evictOldTerminalRuns(keepRunId: string): void {
    const MAX_RETAINED_TERMINAL_RUNS = 48
    if (this.runs.size <= MAX_RETAINED_TERMINAL_RUNS) return
    const latestBySession = new Map<string, string>()
    const evictable: RunSnapshot[] = []
    for (const snap of this.runs.values()) {
      const prevLatest = latestBySession.get(snap.sessionId)
      const prevSnap = prevLatest ? this.runs.get(prevLatest) : undefined
      if (!prevSnap || snap.createdAt >= prevSnap.createdAt) {
        latestBySession.set(snap.sessionId, snap.runId)
      }
    }
    const protectedRunIds = new Set<string>(latestBySession.values())
    protectedRunIds.add(keepRunId)
    for (const snap of this.runs.values()) {
      if (protectedRunIds.has(snap.runId)) continue
      if (!isTerminalRunStatus(snap.status)) continue
      if (this.pendingSnapshotFlushTimers.has(snap.runId)) continue
      if (this.batchDepthByRun.has(snap.runId)) continue
      if (snap.terminalOutbox?.some(e => e.status === 'pending' || e.status === 'delivering' || e.status === 'failed')) {
        continue
      }
      evictable.push(snap)
    }
    const excess = this.runs.size - MAX_RETAINED_TERMINAL_RUNS
    if (evictable.length === 0 || excess <= 0) return
    evictable.sort((a, b) => a.updatedAt - b.updatedAt)
    for (const snap of evictable.slice(0, excess)) {
      this.runs.delete(snap.runId)
      const set = this.sessionIndex.get(snap.sessionId)
      if (set) {
        set.delete(snap.runId)
        if (set.size === 0) this.sessionIndex.delete(snap.sessionId)
      }
    }
  }
}

/** 深拷贝 snapshot，避免调用方反向修改权威状态。 */
function cloneSnapshot(snap: RunSnapshot): RunSnapshot {
  return {
    ...snap,
    pendingInteractions: snap.pendingInteractions.map(i => ({ ...i, payload: { ...i.payload } })),
    currentAttempt: snap.currentAttempt ? { ...snap.currentAttempt } : null,
    progress: snap.progress ? { ...snap.progress } : null,
    toolCommits: snap.toolCommits?.map(c => ({ ...c })),
    turnDraft: snap.turnDraft
      ? {
          ...snap.turnDraft,
          ...(snap.turnDraft.userDelivery ? { userDelivery: structuredClone(snap.turnDraft.userDelivery) } : {}),
          blocks: structuredClone(snap.turnDraft.blocks)
        }
      : snap.turnDraft,
    commandAcks: snap.commandAcks?.map(a => ({ ...a })),
    terminalOutbox: snap.terminalOutbox?.map(e => ({ ...e })),
    deliveryBinding: snap.deliveryBinding ? { ...snap.deliveryBinding } : snap.deliveryBinding,
    relayTrigger: snap.relayTrigger
      ? { ...snap.relayTrigger, items: snap.relayTrigger.items.map(item => ({ ...item })) }
      : snap.relayTrigger
  }
}

/** 投递绑定内容等价（忽略 updatedAt，undefined 归一化）；用于幂等落盘判断。 */
function deliveryBindingContentEquals(
  a: SubagentDeliveryBinding,
  b: SubagentDeliveryBinding
): boolean {
  return (
    (a.boundRunId ?? undefined) === (b.boundRunId ?? undefined) &&
    (a.boundSessionId ?? undefined) === (b.boundSessionId ?? undefined) &&
    (a.paused ?? undefined) === (b.paused ?? undefined) &&
    (a.invalidatedReason ?? undefined) === (b.invalidatedReason ?? undefined)
  )
}

/** 旧 XForge 计划审阅交互：只认 stage_transition 产生的 planApproval。 */
function hasPendingLegacyStageReview(snap: RunSnapshot): boolean {
  return snap.pendingInteractions.some(
    inter =>
      (inter.status === 'pending' || inter.status === 'submitting') &&
      inter.type === 'planApproval' &&
      inter.payload.toolName === 'stage_transition'
  )
}

function mapTerminalToHook(status: RunStatus): TerminalHookName | null {
  switch (status) {
    case 'cancelled':
      return 'onCancel'
    case 'completed':
      return 'onComplete'
    case 'failed':
      return 'onFail'
    case 'interrupted':
      return 'onInterrupt'
    default:
      return null
  }
}

/** 工厂：便于测试与主进程单例 */
export function createRunCoordinator(runsRoot: string, onSnapshot?: RunSnapshotListener): RunCoordinator {
  return new RunCoordinator({
    store: new RunStore({ runsRoot }),
    onSnapshot
  })
}

export type { RunKind }
