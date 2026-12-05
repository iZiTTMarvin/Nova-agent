/**
 * RunTreeBudgetLedger — 按顶层根 run 隔离的主任务 + 全后代子任务共享预算账本。
 *
 * 设计不变量：
 * 1. 所有扣减按 treeRootRunId 归集，不同任务树完全隔离；
 * 2. 请求数/步数在发起前通过 reserve 原子占位（零越界），token 在发起前预留估算量、
 *    结算时按实测用量回写（在途并发越界量严格受 maxConcurrentInflight 约束）；
 * 3. settle / release 按 requestId 幂等，避免重试或取消路径重复记账；
 * 4. 预算耗尽只发出只读触发信号，不越权修改 RunCoordinator 状态机，现有取消/重启/交接契约不变。
 */

export interface RunTreeBudgetLimit {
  /** 整棵任务树累计 token 上限（输入 + 输出） */
  readonly maxTotalTokens?: number
  /** 整棵任务树累计模型请求次数上限 */
  readonly maxRequests?: number
  /** 整棵任务树累计工具/回合步数上限 */
  readonly maxSteps?: number
  /** 同一任务树同时允许在途的请求并发上限（用于上界约束在途 token 越界量） */
  readonly maxConcurrentInflight?: number
}

export type BudgetExhaustedReason =
  | 'tokens_exceeded'
  | 'requests_exceeded'
  | 'steps_exceeded'
  | 'inflight_limit'

export interface RunBudgetUsage {
  readonly runId: string
  readonly tokens: number
  readonly requests: number
  readonly steps: number
}

export interface RunTreeBudgetSnapshot {
  readonly treeRootRunId: string
  readonly limit: RunTreeBudgetLimit
  readonly usedTokens: number
  readonly reservedTokens: number
  readonly usedRequests: number
  readonly inflightRequests: number
  readonly usedSteps: number
  readonly exhausted: boolean
  readonly exhaustedReason: BudgetExhaustedReason | null
  readonly byRunId: Readonly<Record<string, RunBudgetUsage>>
}

export interface BudgetReserveInput {
  readonly runId: string
  readonly requestId: string
  /** 预估本次请求消耗 token（用于在途并发占位，默认 0） */
  readonly estimatedTokens?: number
  /** 本次预约计入的步数（默认 0） */
  readonly steps?: number
}

export type BudgetReserveResult =
  | { readonly allowed: true; readonly snapshot: RunTreeBudgetSnapshot }
  | { readonly allowed: false; readonly reason: BudgetExhaustedReason; readonly snapshot: RunTreeBudgetSnapshot }

export interface BudgetSettleInput {
  readonly actualTokens: number
  readonly steps?: number
}

export type BudgetExhaustedListener = (snapshot: RunTreeBudgetSnapshot) => void

interface InflightReservation {
  readonly runId: string
  readonly estimatedTokens: number
  readonly reservedSteps: number
}

interface TreeBudgetState {
  readonly treeRootRunId: string
  limit: RunTreeBudgetLimit
  usedTokens: number
  reservedTokens: number
  usedRequests: number
  usedSteps: number
  exhausted: boolean
  exhaustedReason: BudgetExhaustedReason | null
  readonly inflight: Map<string, InflightReservation>
  readonly settledRequestIds: Set<string>
  readonly byRunId: Map<string, { tokens: number; requests: number; steps: number }>
  readonly listeners: Set<BudgetExhaustedListener>
}

function normalizePositiveLimit(value: number | undefined, field: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`预算上限 ${field} 必须为正有限数`)
  }
  return Math.floor(value)
}

function normalizeLimit(limit: RunTreeBudgetLimit): RunTreeBudgetLimit {
  return {
    ...(limit.maxTotalTokens !== undefined
      ? { maxTotalTokens: normalizePositiveLimit(limit.maxTotalTokens, 'maxTotalTokens') }
      : {}),
    ...(limit.maxRequests !== undefined
      ? { maxRequests: normalizePositiveLimit(limit.maxRequests, 'maxRequests') }
      : {}),
    ...(limit.maxSteps !== undefined
      ? { maxSteps: normalizePositiveLimit(limit.maxSteps, 'maxSteps') }
      : {}),
    ...(limit.maxConcurrentInflight !== undefined
      ? { maxConcurrentInflight: normalizePositiveLimit(limit.maxConcurrentInflight, 'maxConcurrentInflight') }
      : {})
  }
}

export class RunTreeBudgetLedger {
  private readonly trees = new Map<string, TreeBudgetState>()

  /** 为指定顶层任务树配置预算上限；未配置的任务树不施加限制。 */
  configure(treeRootRunId: string, limit: RunTreeBudgetLimit): RunTreeBudgetSnapshot {
    const normalized = normalizeLimit(limit)
    const existing = this.trees.get(treeRootRunId)
    if (existing) {
      existing.limit = normalized
      this.evaluateExhausted(existing)
      return this.snapshotOf(existing)
    }
    const state: TreeBudgetState = {
      treeRootRunId,
      limit: normalized,
      usedTokens: 0,
      reservedTokens: 0,
      usedRequests: 0,
      usedSteps: 0,
      exhausted: false,
      exhaustedReason: null,
      inflight: new Map(),
      settledRequestIds: new Set(),
      byRunId: new Map(),
      listeners: new Set()
    }
    this.trees.set(treeRootRunId, state)
    return this.snapshotOf(state)
  }

  /** 订阅某棵任务树的预算耗尽事件；若已耗尽则立即触发一次。 */
  onExhausted(treeRootRunId: string, listener: BudgetExhaustedListener): () => void {
    const state = this.trees.get(treeRootRunId)
    if (!state) return () => undefined
    state.listeners.add(listener)
    if (state.exhausted) {
      this.safeNotify(listener, this.snapshotOf(state))
    }
    return () => {
      state.listeners.delete(listener)
    }
  }

  /** 原子预留一次在途请求额度；未配置预算的任务树直接放行。 */
  reserve(treeRootRunId: string, input: BudgetReserveInput): BudgetReserveResult {
    const state = this.trees.get(treeRootRunId)
    if (!state) {
      return {
        allowed: true,
        snapshot: {
          treeRootRunId,
          limit: {},
          usedTokens: 0,
          reservedTokens: 0,
          usedRequests: 0,
          inflightRequests: 0,
          usedSteps: 0,
          exhausted: false,
          exhaustedReason: null,
          byRunId: {}
        }
      }
    }

    if (state.inflight.has(input.requestId)) {
      return { allowed: true, snapshot: this.snapshotOf(state) }
    }

    if (state.exhausted && state.exhaustedReason) {
      return { allowed: false, reason: state.exhaustedReason, snapshot: this.snapshotOf(state) }
    }

    const estimatedTokens = Math.max(0, Math.floor(input.estimatedTokens ?? 0))
    const steps = Math.max(0, Math.floor(input.steps ?? 0))

    if (
      state.limit.maxConcurrentInflight !== undefined
      && state.inflight.size >= state.limit.maxConcurrentInflight
    ) {
      return { allowed: false, reason: 'inflight_limit', snapshot: this.snapshotOf(state) }
    }

    if (
      state.limit.maxRequests !== undefined
      && state.usedRequests + state.inflight.size + 1 > state.limit.maxRequests
    ) {
      this.markExhausted(state, 'requests_exceeded')
      return { allowed: false, reason: 'requests_exceeded', snapshot: this.snapshotOf(state) }
    }

    if (
      state.limit.maxSteps !== undefined
      && state.usedSteps + this.totalReservedSteps(state) + steps > state.limit.maxSteps
    ) {
      this.markExhausted(state, 'steps_exceeded')
      return { allowed: false, reason: 'steps_exceeded', snapshot: this.snapshotOf(state) }
    }

    if (
      state.limit.maxTotalTokens !== undefined
      && (state.usedTokens + state.reservedTokens >= state.limit.maxTotalTokens
        || (estimatedTokens > 0 && state.usedTokens + state.reservedTokens + estimatedTokens > state.limit.maxTotalTokens))
    ) {
      this.markExhausted(state, 'tokens_exceeded')
      return { allowed: false, reason: 'tokens_exceeded', snapshot: this.snapshotOf(state) }
    }

    state.inflight.set(input.requestId, {
      runId: input.runId,
      estimatedTokens,
      reservedSteps: steps
    })
    state.reservedTokens += estimatedTokens
    return { allowed: true, snapshot: this.snapshotOf(state) }
  }

  /** 请求结束结算实测用量（按 requestId 幂等，重复结算不复扣）。 */
  settle(treeRootRunId: string, requestId: string, input: BudgetSettleInput): RunTreeBudgetSnapshot | null {
    const state = this.trees.get(treeRootRunId)
    if (!state) return null
    if (state.settledRequestIds.has(requestId)) {
      return this.snapshotOf(state)
    }
    const inflight = state.inflight.get(requestId)
    if (!inflight) return this.snapshotOf(state)

    state.inflight.delete(requestId)
    state.settledRequestIds.add(requestId)
    state.reservedTokens = Math.max(0, state.reservedTokens - inflight.estimatedTokens)

    const actualTokens = Math.max(0, Math.floor(input.actualTokens))
    const actualSteps = input.steps !== undefined
      ? Math.max(0, Math.floor(input.steps))
      : inflight.reservedSteps

    state.usedTokens += actualTokens
    state.usedRequests += 1
    state.usedSteps += actualSteps

    const perRun = state.byRunId.get(inflight.runId) ?? { tokens: 0, requests: 0, steps: 0 }
    perRun.tokens += actualTokens
    perRun.requests += 1
    perRun.steps += actualSteps
    state.byRunId.set(inflight.runId, perRun)

    this.evaluateExhausted(state)
    return this.snapshotOf(state)
  }

  /** 请求取消或未发送即中止：退还预留额度，不计入已消耗请求数。 */
  release(treeRootRunId: string, requestId: string): RunTreeBudgetSnapshot | null {
    const state = this.trees.get(treeRootRunId)
    if (!state) return null
    const inflight = state.inflight.get(requestId)
    if (!inflight) return this.snapshotOf(state)
    state.inflight.delete(requestId)
    state.reservedTokens = Math.max(0, state.reservedTokens - inflight.estimatedTokens)
    return this.snapshotOf(state)
  }

  /** 独立记录工具执行步数（不绑定模型请求时使用）。 */
  recordStep(treeRootRunId: string, runId: string, steps = 1): BudgetReserveResult {
    const state = this.trees.get(treeRootRunId)
    if (!state) {
      return {
        allowed: true,
        snapshot: {
          treeRootRunId,
          limit: {},
          usedTokens: 0,
          reservedTokens: 0,
          usedRequests: 0,
          inflightRequests: 0,
          usedSteps: 0,
          exhausted: false,
          exhaustedReason: null,
          byRunId: {}
        }
      }
    }
    const delta = Math.max(0, Math.floor(steps))
    if (state.exhausted && state.exhaustedReason) {
      return { allowed: false, reason: state.exhaustedReason, snapshot: this.snapshotOf(state) }
    }
    if (state.limit.maxSteps !== undefined && state.usedSteps + delta > state.limit.maxSteps) {
      this.markExhausted(state, 'steps_exceeded')
      return { allowed: false, reason: 'steps_exceeded', snapshot: this.snapshotOf(state) }
    }
    state.usedSteps += delta
    const perRun = state.byRunId.get(runId) ?? { tokens: 0, requests: 0, steps: 0 }
    perRun.steps += delta
    state.byRunId.set(runId, perRun)
    this.evaluateExhausted(state)
    return { allowed: true, snapshot: this.snapshotOf(state) }
  }

  getSnapshot(treeRootRunId: string): RunTreeBudgetSnapshot | null {
    const state = this.trees.get(treeRootRunId)
    return state ? this.snapshotOf(state) : null
  }

  delete(treeRootRunId: string): void {
    this.trees.delete(treeRootRunId)
  }

  private totalReservedSteps(state: TreeBudgetState): number {
    let total = 0
    for (const item of state.inflight.values()) total += item.reservedSteps
    return total
  }

  private evaluateExhausted(state: TreeBudgetState): void {
    if (state.limit.maxTotalTokens !== undefined && state.usedTokens >= state.limit.maxTotalTokens) {
      this.markExhausted(state, 'tokens_exceeded')
      return
    }
    if (state.limit.maxRequests !== undefined && state.usedRequests >= state.limit.maxRequests) {
      this.markExhausted(state, 'requests_exceeded')
      return
    }
    if (state.limit.maxSteps !== undefined && state.usedSteps >= state.limit.maxSteps) {
      this.markExhausted(state, 'steps_exceeded')
    }
  }

  private markExhausted(state: TreeBudgetState, reason: BudgetExhaustedReason): void {
    const newlyExhausted = !state.exhausted
    state.exhausted = true
    state.exhaustedReason ??= reason
    if (newlyExhausted && state.listeners.size > 0) {
      const snap = this.snapshotOf(state)
      for (const listener of state.listeners) {
        this.safeNotify(listener, snap)
      }
    }
  }

  private safeNotify(listener: BudgetExhaustedListener, snapshot: RunTreeBudgetSnapshot): void {
    try {
      listener(snapshot)
    } catch {
      // 监听器异常不得阻断预算结算
    }
  }

  private snapshotOf(state: TreeBudgetState): RunTreeBudgetSnapshot {
    const byRunId: Record<string, RunBudgetUsage> = {}
    for (const [runId, usage] of state.byRunId.entries()) {
      byRunId[runId] = { runId, ...usage }
    }
    return {
      treeRootRunId: state.treeRootRunId,
      limit: { ...state.limit },
      usedTokens: state.usedTokens,
      reservedTokens: state.reservedTokens,
      usedRequests: state.usedRequests,
      inflightRequests: state.inflight.size,
      usedSteps: state.usedSteps,
      exhausted: state.exhausted,
      exhaustedReason: state.exhaustedReason,
      byRunId
    }
  }
}

export function formatBudgetExhaustedReason(
  reason: BudgetExhaustedReason,
  snapshot: RunTreeBudgetSnapshot
): string {
  switch (reason) {
    case 'tokens_exceeded':
      return `任务树 token 预算已耗尽（已用 ${snapshot.usedTokens} / 上限 ${snapshot.limit.maxTotalTokens}）`
    case 'requests_exceeded':
      return `任务树模型请求次数预算已耗尽（已用 ${snapshot.usedRequests} / 上限 ${snapshot.limit.maxRequests}）`
    case 'steps_exceeded':
      return `任务树步数预算已耗尽（已用 ${snapshot.usedSteps} / 上限 ${snapshot.limit.maxSteps}）`
    case 'inflight_limit':
      return `任务树并发在途请求已达上限（在途 ${snapshot.inflightRequests} / 上限 ${snapshot.limit.maxConcurrentInflight}）`
  }
}

function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const num = Number(raw.trim())
  if (!Number.isInteger(num) || num <= 0) return undefined
  return num
}

/** 合并显式覆盖、环境变量与设置中的任务树预算；无任何维度设置时返回 null。 */
export function resolveRunTreeBudgetLimit(
  settingsBudget?: RunTreeBudgetLimit | null,
  overrides?: RunTreeBudgetLimit | null,
  env: Record<string, string | undefined> = process.env
): RunTreeBudgetLimit | null {
  const maxTotalTokens =
    overrides?.maxTotalTokens
    ?? parsePositiveIntEnv(env.NOVA_RUN_BUDGET_MAX_TOKENS)
    ?? settingsBudget?.maxTotalTokens
  const maxRequests =
    overrides?.maxRequests
    ?? parsePositiveIntEnv(env.NOVA_RUN_BUDGET_MAX_REQUESTS)
    ?? settingsBudget?.maxRequests
  const maxSteps =
    overrides?.maxSteps
    ?? parsePositiveIntEnv(env.NOVA_RUN_BUDGET_MAX_STEPS)
    ?? settingsBudget?.maxSteps
  const maxConcurrentInflight =
    overrides?.maxConcurrentInflight
    ?? parsePositiveIntEnv(env.NOVA_RUN_BUDGET_MAX_INFLIGHT)
    ?? settingsBudget?.maxConcurrentInflight

  const merged: RunTreeBudgetLimit = {
    ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
    ...(maxRequests !== undefined ? { maxRequests } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(maxConcurrentInflight !== undefined ? { maxConcurrentInflight } : {})
  }
  return Object.keys(merged).length > 0 ? normalizeLimit(merged) : null
}
