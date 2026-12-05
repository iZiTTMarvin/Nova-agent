import { measureRequestBudget, REQUEST_ESTIMATOR_VERSION, type RequestBudgetAnchor, type RequestBudgetMeasurement } from '../../model/requestBudget'
import type { ToolDefinition } from '../../model/types'
import type { ContextBreakdown } from '../../../shared/agent/contextBreakdown'
import type { ModelClient, ChatOptions } from '../../model/ModelClient'
import { randomUUID } from 'crypto'
import type { ChatRequestPurpose, UsageSource } from '../../../shared/model/types'
import { getTotalInputTokens } from '../../../shared/model/types'
import type { RunRequestBudgetGuard } from '../stream/streamTypes'
import { createModelRequestBudget } from '../stream/modelRequestBudget'
import { recordMetric, metricUsageAdoption } from '../../../shared/diagnostics/metrics'
import type { ChatMessage, MessageOrigin } from '../../model/types'
import { extractTextFromContent } from '../../model/types'
import type { CacheDiagnostics } from '../../model/cacheDiagnostics'
import type { CacheProfile } from '../../model/cacheProfile'
import type { ReasoningEffort } from '../../../shared/config/llmRegistry'
import type { ContextBudgetManager } from '../ContextBudgetManager'
import { ContextBudgetExceededError, ContextRecoveryFailedError, resolveProductionBudgetLimits } from '../ContextBudgetManager'
import { getEffectiveToolDefinitions, type AgentContext } from '../core/AgentContext'
import { renderXmlToolContracts } from '../promptBuilder/toolPromptRenderer'
import { listGroupToolNames } from '../../tools/catalog'
import {
  buildFallbackEntryStub,
  collectRequiredFacts,
  completeHandoff,
  extractEntryStubFromCandidate
} from './handoffValidation'
import { formatPointerStub } from '../core/renderHandoffPacket'
import type { SummaryProjection } from '../../request-projection'
import type { CompactionMeta } from '../types'
import {
  CONTEXT_SNAPSHOT_VERSION,
  type CompactionLedger,
  type LedgerEntry,
  type LedgerTrigger,
  type StateDoc,
  type StructuredHandoff,
  renderStructuredHandoff,
  projectHandoffFactSources,
  isCurrentCompactionDraft,
  type ActiveTurnDraft,
  type ReadActiveTurnDraft,
  type SessionMessage,
  type TouchedFilesSnapshot
} from '../../sessions'
import type { BuildConversationContextOptions } from '../../sessions'
import { estimateContextTokens, estimateTokens } from '../tokenEstimator'
import { IdleCompressionTimer } from './IdleCompressionTimer'
import {
  MAX_STUB_ESTIMATED_TOKENS,
  LEDGER_RENDER_WINDOW_RATIO,
  boundSummaryText,
  buildCompactionRequestTail,
  buildRealityLine,
  buildStateInstruction,
  foldLedgerEntriesToBudget,
  getAggressiveTailTokenBudget,
  getStateTokenBudget,
  getTailTokenBudget,
  rebuildWithCompression,
  shouldScheduleIdleCompaction,
  splitForCompactionByTokens,
  alignToToolGroupBoundary,
} from './compaction'

type OverflowMode = 'standard' | 'aggressive'

export type ManualCompactionStatus = 'compacted' | 'nothing_to_compact' | 'no_reduction'

export interface ManualCompactionResult {
  status: ManualCompactionStatus
  summary: string
}

export interface CompactionLifecycleEvent {
  compactionId: string
  phase: 'started' | 'completed' | 'aborted'
  trigger: import('../../../shared/session/types').CompactionDividerTrigger
  beforePercent?: number
  afterPercent?: number
  beforeTokens?: number
  afterTokens?: number
  contextWindow?: number
  createdAt: number
}

interface CompactionRunResult {
  adopted: boolean
  reason?: 'cancelled' | 'nothing-to-compact' | 'no-reduction'
  failure?: ContextRecoveryFailedError | ContextBudgetExceededError
}

export interface CompactionServiceOptions {
  context: AgentContext
  modelClient: Pick<ModelClient, 'chat'>
  contextBudgetManager: Pick<ContextBudgetManager, 'enforceInline'>
  cacheDiagnostics: Pick<CacheDiagnostics, 'bumpEpoch' | 'recordWireSnapshot'>
  contextWindow: number
  measureRequest?: (messages: ChatMessage[], tools?: ToolDefinition[], options?: ChatOptions) => RequestBudgetMeasurement
  canWrite?: () => boolean
  getSystemPrompt?: (entryCount: number) => string
  onCompaction?: (context: ChatMessage[], meta: CompactionMeta) => void
  /** 交互式压缩生命周期事件（manual / threshold / overflow）；idle 后台压缩静默不触发。 */
  onCompactionLifecycle?: (event: CompactionLifecycleEvent) => void
  /** 当前空闲周期不再持有计时器、摘要请求或重调度时触发。 */
  onIdleSettled?: () => void
  getIdleCacheProfile: () => Pick<CacheProfile, 'idlePolicy'> | null
  /**
   * 空闲压缩的摘要投影：独立缓存投影（取舍见 SummaryProjection 契约——
   * 内容寻址 ID 保证占位符逐字节一致，代价是幂等重写一次 artifact）。
   */
  idleProjection: SummaryProjection
  /**
   * 会话缓存路由 key：会话亲和档案（kimi/openai）上摘要调用与主对话
   * 落在同一路由槽位，前缀对齐才能命中；非亲和档案由客户端白名单忽略。
   */
  promptCacheKey?: string
  /** 会话级思考强度；reasoningEffort 参与路由身份，摘要请求须与主请求一致 */
  getReasoningEffort?: () => ReasoningEffort | undefined
  /** 按被折叠 messageId 聚合 checkpoint 文件清单；缺省视为无变更 */
  collectTouchedFiles?: (messageIds: readonly string[]) => TouchedFilesSnapshot
  /** 提交瞬间的工作区 / activePlan 路径 */
  getRealityAnchors?: () => { workspacePath: string | null; activePlanPath: string | null }
  /** 可选的任务树预算守卫：压缩摘要请求同样受同一预算账本约束 */
  getRequestBudgetGuard?: () => RunRequestBudgetGuard | null
}

interface CompactionParts {
  oldMessages: ChatMessage[]
  recentMessages: ChatMessage[]
  cutAt: MessageOrigin | null
  activeDraft?: ActiveTurnDraft | null
  authority?: { revision: number; routeId: string; envelopeHash: string; messages: string }
}

type CompactionApplyResult =
  | { adopted: true; beforeTokens: number; afterTokens: number; contextWindow: number }
  | { adopted: false; reason: 'stale-context' | 'no-reduction' | 'commit-rejected' }

function toContextPercent(tokens: number, contextWindow: number): number | undefined {
  if (!Number.isFinite(tokens) || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined
  return Math.max(0, Math.min(100, Math.round((tokens / contextWindow) * 100)))
}

interface CompactionOutputs { stub: string | null; state: string; handoff: StructuredHandoff }


interface PreparedCompactionInput {
  prefix: ChatMessage[]
  lastRole: ChatMessage['role'] | undefined
  sourceMessages: ChatMessage[]
  required: ReturnType<typeof collectRequiredFacts>
  instruction: string
  stateContext: ChatMessage[]
  requestBudgets: CompactionRequestBudget[] | null
}

interface CompactionRequestBudget {
  units: number
  inputLimit: number
}

function requestBudgetUnits(measurement: RequestBudgetMeasurement): number {
  return measurement.budgetUnits ?? Math.ceil(measurement.serializedBytes / 4)
}

/**
 * 管理压缩候选与提交资格；持久化成功后统一发布上下文和缓存纪元。
 * 阈值压缩是留有 20% 预算余量的优化：摘要失败只记退避并放行本次请求，不终止任务；blocked 才是硬约束。
 */
export class CompactionService {
  private historyProjection: BuildConversationContextOptions = {}
  private readActiveTurnDraft: ReadActiveTurnDraft | undefined
  private readonly measureRequest: NonNullable<CompactionServiceOptions['measureRequest']>
  private readonly hasProviderMeasurement: boolean
  private readonly canWrite: () => boolean
  private budget: ContextBreakdown['budget']
  private readonly context: AgentContext
  private readonly modelClient: Pick<ModelClient, 'chat'>
  private readonly contextBudgetManager: Pick<ContextBudgetManager, 'enforceInline'>
  private readonly cacheDiagnostics: Pick<CacheDiagnostics, 'bumpEpoch' | 'recordWireSnapshot'>
  private readonly getSystemPrompt: CompactionServiceOptions['getSystemPrompt']
  private readonly fallbackContextWindow: number
  private get contextWindow(): number {
    return this.hasProviderMeasurement ? this.measureRequest([]).contextWindow : this.fallbackContextWindow
  }
  private readonly onCompaction?: (context: ChatMessage[], meta: CompactionMeta) => void
  private readonly onCompactionLifecycle?: (event: CompactionLifecycleEvent) => void
  private readonly onIdleSettled?: () => void
  private readonly getIdleCacheProfile: CompactionServiceOptions['getIdleCacheProfile']
  private readonly idleProjection: SummaryProjection
  private readonly promptCacheKey: string | undefined
  private readonly getReasoningEffort: CompactionServiceOptions['getReasoningEffort']
  private readonly collectTouchedFiles: CompactionServiceOptions['collectTouchedFiles']
  private readonly getRealityAnchors?: () => { workspacePath: string | null; activePlanPath: string | null }
  private readonly getRequestBudgetGuard?: () => RunRequestBudgetGuard | null
  private readonly idleTimer: IdleCompressionTimer
  private compressingForOverflow = false
  private idleAbortController: AbortController | null = null
  private idleCompactionInProgress = false
  private idleCompactionTask: Promise<void> | null = null
  private idleReschedulePending = false
  private idleGeneration = 0
  private lifecycleSeq = 0
  private disposed = false
  /** 最近一次阈值压缩 fail-open 时的估算 token；估算增长不足窗口 2% 前不再重试摘要 */
  private thresholdFailOpenAt: number | undefined
  constructor(options: CompactionServiceOptions) {
    this.hasProviderMeasurement = options.measureRequest !== undefined
    this.measureRequest = options.measureRequest ?? ((messages, tools) => measureRequestBudget({ messages, tools }, 'unknown', options.contextWindow))
    this.fallbackContextWindow = options.contextWindow
    this.canWrite = () => !this.disposed && (options.canWrite?.() ?? true)
    this.context = options.context
    this.modelClient = options.modelClient
    this.contextBudgetManager = options.contextBudgetManager
    this.cacheDiagnostics = options.cacheDiagnostics
    this.getSystemPrompt = options.getSystemPrompt
    this.onCompaction = options.onCompaction
    this.onCompactionLifecycle = options.onCompactionLifecycle
    this.onIdleSettled = options.onIdleSettled
    this.getIdleCacheProfile = options.getIdleCacheProfile
    this.idleProjection = options.idleProjection
    this.promptCacheKey = options.promptCacheKey
    this.getReasoningEffort = options.getReasoningEffort
    this.collectTouchedFiles = options.collectTouchedFiles
    this.getRealityAnchors = options.getRealityAnchors
    this.getRequestBudgetGuard = options.getRequestBudgetGuard
    this.idleTimer = new IdleCompressionTimer(() => {
      if (this.idleCompactionInProgress) {
        this.idleReschedulePending = true
        return
      }
      const task = this.runScheduledIdleCompaction()
      this.idleCompactionTask = task
      void task.then(() => {
        if (this.idleCompactionTask === task) this.idleCompactionTask = null
      })
    })
  }

  isCompressingForOverflow(): boolean {
    return this.compressingForOverflow
  }

  updateTokenEstimate(): void {
    this.context.lastEstimatedTokens = estimateContextTokens(this.context.messages)
  }

  getBudget(): ContextBreakdown['budget'] { return this.budget ? { ...this.budget } : undefined }

  assessNextRequest(request: RequestBudgetMeasurement): NonNullable<ContextBreakdown['budget']> {
    const contextWindow = Math.min(this.contextWindow, request.contextWindow)
    const threshold = Math.floor(contextWindow * 0.8)
    const { highWaterTokens } = resolveProductionBudgetLimits({ contextWindow })
    const anchor = this.context.compactionState?.budgetAnchor
    const requestUnits = request.budgetUnits ?? Math.ceil(request.serializedBytes / 4)
    const sameEstimator = anchor?.estimatorVersion === REQUEST_ESTIMATOR_VERSION
    // 旧字节估算锚点只复用完全相同请求的 usage；追加量不能跨版本相减。
    const exactLegacy = anchor && !sameEstimator && anchor.messageCount === request.prefixHashes.length && anchor.serializedBytes === request.serializedBytes
    const anchorUnits = sameEstimator ? anchor.budgetUnits! : requestUnits
    const estimatorCompatible = sameEstimator || exactLegacy
    const compatible = anchor && estimatorCompatible && anchor.routeId === request.routeId &&
      anchor.envelopeHash === request.envelopeHash && anchor.messageCount <= request.prefixHashes.length &&
      anchor.prefixHash === request.prefixHashes[anchor.messageCount - 1] && requestUnits >= anchorUnits
    const deltaTokens = compatible ? requestUnits - anchorUnits : requestUnits
    const marginTokens = compatible && deltaTokens === 0 ? 0 : Math.max(256, Math.ceil(deltaTokens * 0.05))
    const estimatedTokens = (compatible ? anchor.inputTokens : 0) + deltaTokens + marginTokens
    const reason = compatible ? 'compatible-main-anchor' : anchor ? 'incompatible-anchor' : 'no-main-usage'
    const status = compatible && deltaTokens === 0 && estimatedTokens > highWaterTokens ? 'blocked'
      : estimatedTokens >= threshold ? 'compact' : 'within'
    this.budget = { status, estimatedTokens, contextWindow, threshold, marginTokens,
      source: compatible ? deltaTokens === 0 ? 'provider' : 'anchored-estimate' : 'conservative-estimate', reason }
    recordMetric('budget.assessment', { estimatedTokens, threshold, contextWindow, marginTokens, serializedBytes: request.serializedBytes,
      revision: this.context.compactionState?.revision ?? 0 }, { id: this.context.runId ?? undefined,
      tags: { status, reason, source: this.budget.source, routeId: request.routeId, tokenizerId: request.tokenizerId, envelopeHash: request.envelopeHash, prefixHash: request.prefixHashes.at(-1) ?? '' } })
    return { ...this.budget }
  }

  observeMainRequest(inputTokens: number, request: RequestBudgetMeasurement, source: UsageSource, expectedRevision = 0): boolean {
    if (!this.canWrite() || source.purpose !== 'main' || source.routeId !== request.routeId ||
        request.routeId !== this.measureRequest([]).routeId ||
        !Number.isSafeInteger(inputTokens) || inputTokens <= 0 || request.prefixHashes.length === 0) return false
    const previous = this.context.compactionState
    const revision = previous?.revision ?? 0
    if (expectedRevision !== revision) return false
    const anchor: RequestBudgetAnchor = { estimatorVersion: REQUEST_ESTIMATOR_VERSION, revision: revision + 1,
      routeId: request.routeId, envelopeHash: request.envelopeHash, messageCount: request.prefixHashes.length,
      prefixHash: request.prefixHashes.at(-1)!, serializedBytes: request.serializedBytes,
      budgetUnits: request.budgetUnits ?? Math.ceil(request.serializedBytes / 4), inputTokens, source }
    if (this.context.sessionStore && this.context.sessionId &&
        !this.context.sessionStore.saveBudgetAnchor(this.context.sessionId, anchor, revision)) return false
    if (!this.canWrite()) return false
    this.context.compactionState = { ...(previous ?? { version: CONTEXT_SNAPSHOT_VERSION, entries: [], state: null, tailFrom: null, updatedAt: Date.now() }), revision: anchor.revision, budgetAnchor: anchor }
    this.assessNextRequest(request)
    return true
  }

  restoreBudget(ledger: CompactionLedger): void { this.context.compactionState = ledger }

  async prepareMainRequest(
    messages: ChatMessage[],
    tools: ToolDefinition[] | undefined,
    projection: SummaryProjection,
    signal?: AbortSignal,
    options?: { suppressThresholdCompaction?: boolean }
  ): Promise<{ status: 'within' | 'compacted'; revision: number }> {
    if (!this.canWrite() || signal?.aborted) throw new ContextRecoveryFailedError('authority-expired')
    const request = this.measureRequest(messages, tools)
    const budget = this.assessNextRequest(request)
    if (budget.status === 'within') return { status: 'within', revision: this.context.compactionState?.revision ?? 0 }
    if (budget.status === 'compact' && options?.suppressThresholdCompaction) {
      // 续做验证只允许软阈值让路，硬预算与溢出保护持续生效。
      const hardBudget = this.contextBudgetManager.enforceInline(messages)
      if (hardBudget.status === 'requires_compaction') {
        throw new ContextBudgetExceededError(hardBudget.estimatedTokens, hardBudget.serializedBytes, true)
      }
      return { status: 'within', revision: this.context.compactionState?.revision ?? 0 }
    }
    // 恢复历史会使旧 usage 锚点失效；先压缩可归档前缀，再用新请求校验预算。
    if (budget.status === 'blocked' && this.splitThresholdContext().oldMessages.length === 0) {
      throw new ContextBudgetExceededError(budget.estimatedTokens, request.serializedBytes, false)
    }
    // fail-open 退避：估算增长不足窗口 2% 时不再重试摘要，避免每轮白付两次压缩调用
    if (budget.status === 'compact' && this.thresholdFailOpenAt !== undefined &&
        budget.estimatedTokens < this.thresholdFailOpenAt + Math.floor(budget.contextWindow * 0.02)) {
      const hardBudget = this.contextBudgetManager.enforceInline(messages)
      if (hardBudget.status === 'requires_compaction') {
        throw new ContextBudgetExceededError(hardBudget.estimatedTokens, hardBudget.serializedBytes, true)
      }
      return { status: 'within', revision: this.context.compactionState?.revision ?? 0 }
    }
    const result = await this.runCompaction('threshold', projection, signal, this.canWrite)
    if (!this.canWrite() || signal?.aborted) throw new ContextRecoveryFailedError('authority-expired')
    // compact 只是优化目标：摘要失败放行并记退避点；blocked 的失败仍须抛出
    if (result.failure && (budget.status !== 'compact' ||
        result.failure instanceof ContextRecoveryFailedError && result.failure.reason === 'required-facts-budget')) throw result.failure
    if (result.failure) {
      this.thresholdFailOpenAt = budget.estimatedTokens
      recordMetric('compaction.rejected', { estimatedTokens: budget.estimatedTokens }, { tags: {
        reason: 'fail-open',
        failure: result.failure instanceof ContextRecoveryFailedError ? result.failure.reason : result.failure.message
      } })
    }
    if (!result.adopted) {
      const hardBudget = this.contextBudgetManager.enforceInline(messages)
      if (hardBudget.status === 'requires_compaction') throw new ContextBudgetExceededError(hardBudget.estimatedTokens, hardBudget.serializedBytes, true)
      if (budget.status === 'blocked') throw new ContextBudgetExceededError(budget.estimatedTokens, request.serializedBytes, true)
      return { status: 'within', revision: this.context.compactionState?.revision ?? 0 }
    }
    return { status: 'compacted', revision: this.context.compactionState?.revision ?? 0 }
  }

  restoreCompactedContext(ledger: CompactionLedger, tail: ChatMessage[]): void {
    this.context.systemPrompt = this.getSystemPrompt?.(ledger.entries.length) ?? this.context.systemPrompt
    this.context.messages = rebuildWithCompression(this.context.systemPrompt, ledger, tail)
    this.context.compactionState = ledger
    this.context.compactionLevel = ledger.entries.length
    this.updateTokenEstimate()
    this.cacheDiagnostics.bumpEpoch('compaction')
  }

  /** 用户显式压缩绕过阈值，但复用同一切分、摘要、持久化和写回 fence。 */
  async runManualCompaction(
    projection: SummaryProjection,
    abortSignal?: AbortSignal,
    focus?: string
  ): Promise<ManualCompactionResult> {
    const assertActive = (): void => {
      if (abortSignal?.aborted || !this.canWrite()) {
        throw new ContextRecoveryFailedError('authority-expired')
      }
    }

    assertActive()
    const idleTask = this.idleCompactionTask
    this.cancelIdle()
    if (idleTask) await this.waitForIdleCompaction(idleTask, abortSignal)
    assertActive()

    const result = await this.runCompaction('manual', projection, abortSignal, this.canWrite, focus)
    assertActive()
    if (result.failure) throw result.failure
    if (result.adopted) {
      return { status: 'compacted', summary: '当前会话上下文已压缩。' }
    }
    if (result.reason === 'nothing-to-compact') {
      return { status: 'nothing_to_compact', summary: '当前没有可压缩的上下文。' }
    }
    if (result.reason === 'no-reduction') {
      return { status: 'no_reduction', summary: '压缩结果未能减少上下文，已保留原始内容。' }
    }
    if (result.reason === 'cancelled') throw new ContextRecoveryFailedError('authority-expired')
    throw new ContextRecoveryFailedError('commit-rejected')
  }

  private async waitForIdleCompaction(task: Promise<void>, abortSignal?: AbortSignal): Promise<void> {
    if (!abortSignal) {
      await task
      return
    }
    if (abortSignal.aborted) throw new ContextRecoveryFailedError('authority-expired')
    // 目标为 ES2022；事件等待让取消不必受无视 abort 的旧 idle 请求牵制。
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        abortSignal.removeEventListener('abort', onAbort)
        reject(new ContextRecoveryFailedError('authority-expired'))
      }
      abortSignal.addEventListener('abort', onAbort, { once: true })
      void task.then(
        () => {
          abortSignal.removeEventListener('abort', onAbort)
          resolve()
        },
        error => {
          abortSignal.removeEventListener('abort', onAbort)
          reject(error)
        }
      )
    })
  }

  hasPendingIdleWork(): boolean {
    return !this.disposed && (
      this.idleTimer.isScheduled()
      || this.idleCompactionInProgress
      || this.idleReschedulePending
    )
  }

  scheduleIdle(): boolean {
    if (this.disposed) return false
    this.idleReschedulePending = false
    this.idleTimer.start()
    return true
  }

  private settleIdleIfDrained(): void {
    if (this.disposed || this.hasPendingIdleWork()) return
    this.onIdleSettled?.()
  }

  cancelIdle(): void {
    this.idleGeneration++
    this.idleReschedulePending = false
    this.idleTimer.cancel()
    this.idleAbortController?.abort()
  }

  reset(): void {
    this.cancelIdle()
    this.budget = undefined
    this.thresholdFailOpenAt = undefined
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelIdle()
  }

  async runOverflowCompaction(
    mode: OverflowMode,
    projection: SummaryProjection,
    abortSignal?: AbortSignal
  ): Promise<boolean> {
    if (this.compressingForOverflow || abortSignal?.aborted) return false

    this.compressingForOverflow = true
    const usageSources: UsageSource[] = []
    let adopted = false
    let activeCompactionId: string | null = null
    let startedAt = 0
    try {
      const targetTailBudget =
        mode === 'aggressive'
          ? getAggressiveTailTokenBudget(this.contextWindow)
          : getTailTokenBudget(this.contextWindow)
      const parts = this.splitContextByTailBudget(targetTailBudget)
      if (parts.oldMessages.length === 0) return false

      const started = this.emitCompactionStarted('overflow')
      activeCompactionId = started.compactionId
      startedAt = started.createdAt

      const outputs = await this.requestCompactionOutputs(parts, 'overflow', projection, abortSignal, usageSources)
      if (!outputs || abortSignal?.aborted) return false

      const application = await this.applyCompactionResult(
        parts,
        outputs,
        projection,
        'overflow',
        () => !abortSignal?.aborted && !this.disposed
      )
      adopted = application.adopted
      if (!application.adopted) return false
      this.emitCompactionCompleted(activeCompactionId, 'overflow', startedAt, application)
      activeCompactionId = null
      this.notifyCompaction('overflow')
      return true
    } catch {
      return adopted
    } finally {
      if (activeCompactionId) {
        this.emitCompactionAborted(activeCompactionId, 'overflow', startedAt)
      }
      for (const source of usageSources) metricUsageAdoption(source, adopted, 'compaction-context')
      this.compressingForOverflow = false
    }
  }

  private async runCompaction(
    trigger: Extract<LedgerTrigger, 'threshold' | 'idle' | 'manual'>,
    projection: SummaryProjection,
    abortSignal?: AbortSignal,
    canApply: () => boolean = () => true,
    focus?: string
  ): Promise<CompactionRunResult> {
    if (abortSignal?.aborted) return { adopted: false, reason: 'cancelled' }

    const parts = this.splitThresholdContext()
    if (parts.oldMessages.length === 0) return { adopted: false, reason: 'nothing-to-compact' }

    const usageSources: UsageSource[] = []
    let adopted = false
    let activeCompactionId: string | null = null
    let startedAt = 0
    try {
      if (trigger !== 'idle') {
        const started = this.emitCompactionStarted(trigger)
        activeCompactionId = started.compactionId
        startedAt = started.createdAt
      }

      const outputs = await this.requestCompactionOutputs(parts, trigger, projection, abortSignal, usageSources, focus)
      if (!outputs || abortSignal?.aborted) return { adopted: false, reason: 'cancelled' }
      if (!canApply()) {
        return { adopted: false, failure: new ContextRecoveryFailedError('stale-context') }
      }

      const application = await this.applyCompactionResult(
        parts,
        outputs,
        projection,
        trigger,
        () => !abortSignal?.aborted && !this.disposed && canApply()
      )
      adopted = application.adopted
      if (!application.adopted) return application.reason === 'no-reduction'
        ? { adopted: false, reason: 'no-reduction' }
        : { adopted: false, failure: new ContextRecoveryFailedError(application.reason) }
      if (activeCompactionId && trigger !== 'idle') {
        this.emitCompactionCompleted(activeCompactionId, trigger, startedAt, application)
        activeCompactionId = null
      }
      this.notifyCompaction(trigger)
      return { adopted: true }
    } catch (error) {
      recordMetric('compaction.rejected', {}, { tags: { reason: 'candidate-or-persistence-failed', error: error instanceof Error ? error.message : String(error) } })
      if (adopted) return { adopted: true }
      if (abortSignal?.aborted) return { adopted: false, reason: 'cancelled' }
      const failure = error instanceof ContextRecoveryFailedError || error instanceof ContextBudgetExceededError
        ? error : new ContextRecoveryFailedError('commit-rejected')
      return { adopted: false, failure }
    } finally {
      if (activeCompactionId && trigger !== 'idle') {
        this.emitCompactionAborted(activeCompactionId, trigger, startedAt)
      }
      for (const source of usageSources) metricUsageAdoption(source, adopted, 'compaction-context')
    }
  }

  private async runScheduledIdleCompaction(): Promise<void> {
    try {
      await this.tryRunScheduledIdleCompaction()
    } catch {
      // 空闲压缩是后台优化；任何异常都不得逃逸为未处理的 Promise rejection。
    }
  }

  private async tryRunScheduledIdleCompaction(): Promise<void> {
    if (this.disposed) return
    if (this.idleCompactionInProgress) {
      this.idleReschedulePending = true
      return
    }

    if (!shouldScheduleIdleCompaction({
      context: this.context.messages,
      contextWindow: this.contextWindow,
      estimatedTokens: this.context.lastEstimatedTokens > 0
        ? this.context.lastEstimatedTokens
        : undefined,
      idleCompactionInProgress: this.idleCompactionInProgress,
      disposed: this.disposed,
      profile: this.getIdleCacheProfile()
    })) {
      this.settleIdleIfDrained()
      return
    }

    const controller = new AbortController()
    const generation = this.idleGeneration
    this.idleAbortController = controller
    this.idleCompactionInProgress = true

    try {
      await this.runCompaction(
        'idle',
        this.idleProjection,
        controller.signal,
        () => (
          !this.disposed
          && !controller.signal.aborted
          && this.idleAbortController === controller
          && this.idleGeneration === generation
        )
      )
    } finally {
      if (this.idleAbortController === controller) {
        this.idleAbortController = null
      }
      this.idleCompactionInProgress = false
      if (this.idleReschedulePending && !this.disposed) {
        this.idleReschedulePending = false
        // 旧请求退出后重新等待完整空闲窗口，避免后台摘要刚结束就立即再次消耗模型。
        this.idleTimer.start()
      }
      this.settleIdleIfDrained()
    }
  }

  private splitThresholdContext(): CompactionParts {
    return this.splitContextByTailBudget(getTailTokenBudget(this.contextWindow))
  }

  private splitContextByTailBudget(tailBudget: number): CompactionParts {
    const effectiveTailBudget = Math.max(1, Math.floor(tailBudget))
    let { oldMessages, recentMessages } = splitForCompactionByTokens(
      this.context.messages,
      effectiveTailBudget
    )
    const all = [...oldMessages, ...recentMessages]
    const system = this.context.messages.filter(message => message.role === 'system')
    const tools = this.context.dialect === 'xml' ? undefined : getEffectiveToolDefinitions(this.context)
    const units = (messages: ChatMessage[]): number => {
      return requestBudgetUnits(this.measureRequest(messages, tools))
    }
    const baseUnits = units(system)
    // 同一实际尾预算贯穿拆分与 provider 计量收缩，切点保持完整工具组。
    if (units([...system, ...recentMessages]) - baseUnits > effectiveTailBudget) {
      const boundaries = all.map((_, index) => index)
        .filter(index => index >= oldMessages.length && alignToToolGroupBoundary(all, index) === index)
      let low = 0
      let high = boundaries.length - 1
      while (low < high) {
        const mid = Math.floor((low + high) / 2)
        const tailUnits = units([...system, ...all.slice(boundaries[mid])]) - baseUnits
        if (tailUnits > effectiveTailBudget) low = mid + 1
        else high = mid
      }
      const cut = boundaries[low] ?? oldMessages.length
      oldMessages = all.slice(0, cut)
      recentMessages = all.slice(cut)
    }
    const activeDraft = this.readActiveTurnDraft?.()
    if (this.context.sessionStore && this.context.sessionId) {
      const frontier = this.context.sessionStore.getCompactionPrefixLength(this.context.sessionId, all, this.historyProjection, activeDraft)
      const cut = alignToToolGroupBoundary(all, Math.min(oldMessages.length, frontier))
      oldMessages = all.slice(0, cut)
      recentMessages = all.slice(cut)
    }
    return {
      oldMessages,
      recentMessages,
      cutAt: recentMessages[0]?.origin ?? null,
      activeDraft
    }
  }

  private compactionChatOptions(purpose: ChatRequestPurpose, abortSignal?: AbortSignal): ChatOptions {
    const effort = this.getReasoningEffort?.()
    return {
      abortSignal,
      includeInternalMessages: true,
      purpose,
      ...(this.promptCacheKey ? { promptCacheKey: this.promptCacheKey } : {}),
      ...(effort !== undefined ? { reasoningEffort: effort } : {})
    }
  }

  private measureCompactionRequest(messages: ChatMessage[], purpose: ChatRequestPurpose): CompactionRequestBudget | null {
    if (!this.hasProviderMeasurement) return null
    const tools = this.context.dialect === 'xml' ? undefined : getEffectiveToolDefinitions(this.context)
    const measured = this.measureRequest(messages, tools, this.compactionChatOptions(purpose))
    return {
      units: requestBudgetUnits(measured),
      inputLimit: resolveProductionBudgetLimits({ contextWindow: measured.contextWindow }).highWaterTokens
    }
  }

  private buildPreparedCompactionInput(
    parts: CompactionParts,
    projectedNonSystem: ChatMessage[],
    systemMessage: ChatMessage | undefined,
    archivedUsers: ReadonlyMap<string, Pick<SessionMessage, 'content'>>,
    priorState: string | undefined,
    previousFacts: StructuredHandoff['facts'],
    focus?: string
  ): PreparedCompactionInput {
    const projectedOld = projectedNonSystem.slice(0, parts.oldMessages.length)
    const lastRole = projectedOld[projectedOld.length - 1]?.role
    const prefix: ChatMessage[] = [
      ...(systemMessage ? [systemMessage] : []),
      ...projectedOld
    ]
    const sourceMessages = projectHandoffFactSources(parts.oldMessages, archivedUsers)
    const required = collectRequiredFacts(sourceMessages, previousFacts)
    const instruction = [
      buildStateInstruction(priorState, focus),
      '以下必需事实由程序原样保留，facts 输出 [] 即可，不需要复制。叙述部分必须尊重这些原句；额外事实只能引用原始 user 原句，owner 为该 messageId，value=quote。',
      JSON.stringify(required)
    ].join('\n')
    const stateContext = [
      ...prefix,
      ...buildCompactionRequestTail(lastRole, instruction)
    ]
    return {
      prefix,
      lastRole,
      sourceMessages,
      required,
      instruction,
      stateContext,
      requestBudgets: this.hasProviderMeasurement
        ? [this.measureCompactionRequest(stateContext, 'compaction-state')!]
        : null
    }
  }

  /**
   * 压缩请求自身也必须能进当前 provider。正常切点能装下时逐字节保持旧行为；
   * 只有摘要请求超过高水位时，才把切点向前收缩到最近一个完整消息组边界。
   * 被移出 oldMessages 的内容继续原样留在 recentMessages，因此 ledger 绝不会声称
   * 覆盖摘要模型没有看到的历史。若连最小非空前缀都装不下，则维持失败语义。
   */
  private admitCompactionInput(
    parts: CompactionParts,
    projectedNonSystem: ChatMessage[],
    systemMessage: ChatMessage | undefined,
    archivedUsers: ReadonlyMap<string, Pick<SessionMessage, 'content'>>,
    priorState: string | undefined,
    previousFacts: StructuredHandoff['facts'],
    focus?: string
  ): PreparedCompactionInput {
    const all = [...parts.oldMessages, ...parts.recentMessages]
    const initialCut = parts.oldMessages.length
    const initial = this.buildPreparedCompactionInput(
      parts,
      projectedNonSystem,
      systemMessage,
      archivedUsers,
      priorState,
      previousFacts,
      focus
    )
    if (!initial.requestBudgets) return initial
    const fits = (prepared: PreparedCompactionInput): boolean =>
      prepared.requestBudgets?.every(request => request.units <= request.inputLimit) ?? true
    if (fits(initial)) return initial

    // 前缀增长时请求体与 required facts 只会保持或增大；在完整工具组边界上二分，
    // 找最大的可发送 old prefix，从而同时让保留 tail 尽可能小，提高最终重建过预算闸门的概率。
    const boundaries = all
      .map((_, index) => index)
      .filter(cut => cut > 0 && cut < initialCut && alignToToolGroupBoundary(all, cut) === cut)
    let low = 0
    let high = boundaries.length - 1
    let admitted: { cut: number; prepared: PreparedCompactionInput } | null = null
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const cut = boundaries[mid]
      const candidate: CompactionParts = {
        oldMessages: all.slice(0, cut),
        recentMessages: all.slice(cut),
        cutAt: all[cut]?.origin ?? null
      }
      const prepared = this.buildPreparedCompactionInput(
        candidate,
        projectedNonSystem,
        systemMessage,
        archivedUsers,
        priorState,
        previousFacts,
        focus
      )
      if (fits(prepared)) {
        admitted = { cut, prepared }
        low = mid + 1
      } else {
        high = mid - 1
      }
    }

    if (!admitted) {
      const initialUnits = Math.max(...initial.requestBudgets.map(request => request.units))
      const inputLimit = Math.min(...initial.requestBudgets.map(request => request.inputLimit))
      recordMetric('compaction.input_admission', {
        inputLimit,
        initialUnits
      }, { tags: { outcome: 'no-safe-cut' } })
      return initial
    }

    parts.oldMessages = all.slice(0, admitted.cut)
    parts.recentMessages = all.slice(admitted.cut)
    parts.cutAt = all[admitted.cut]?.origin ?? null
    const initialUnits = Math.max(...initial.requestBudgets.map(request => request.units))
    const inputLimit = Math.min(...initial.requestBudgets.map(request => request.inputLimit))
    const admittedUnits = Math.max(...admitted.prepared.requestBudgets!.map(request => request.units))
    recordMetric('compaction.input_admission', {
      inputLimit,
      initialUnits,
      admittedUnits,
      movedMessages: initialCut - admitted.cut
    }, { tags: { outcome: 'adapted' } })
    return admitted.prepared
  }

  /**
   * 单次 compaction-state 请求同时生成结构化交接与可选折叠条目简报，回放主对话前缀
   * （含工具定义与思考强度）以保持服务端前缀缓存命中；缺省 entryStub 走确定性降级。
   */
  private async requestCompactionOutputs(
    parts: CompactionParts,
    trigger: LedgerTrigger,
    projection: SummaryProjection,
    abortSignal: AbortSignal | undefined,
    usageSources: UsageSource[],
    focus?: string
  ): Promise<CompactionOutputs | null> {
    if (abortSignal?.aborted) return null
    const measurement = this.measureRequest(this.context.messages, getEffectiveToolDefinitions(this.context))
    parts.authority = { revision: this.context.compactionState?.revision ?? 0, routeId: measurement.routeId,
      envelopeHash: measurement.envelopeHash, messages: JSON.stringify(this.context.messages) }

    const systemMessage = this.context.messages.find(message => message.role === 'system')
    const projectedAll = await projection.project(this.context.messages)
    const projectedNonSystem = projectedAll.filter(message => message.role !== 'system')
    const priorState = this.context.compactionState?.state?.text
    const previousFacts = this.context.compactionState?.state?.handoff?.facts ?? []
    const archive = this.context.sessionStore && this.context.sessionId ? this.context.sessionStore.load(this.context.sessionId) : null
    const archivedUsers = new Map((archive?.messages ?? []).filter(message => message.role === 'user').map(message => [message.id, message]))
    const prepared = this.admitCompactionInput(
      parts,
      projectedNonSystem,
      systemMessage,
      archivedUsers,
      priorState,
      previousFacts,
      focus
    )
    const { prefix, lastRole, sourceMessages, required, instruction, stateContext } = prepared
    const usualBudget = getStateTokenBudget(this.contextWindow)
    const minimum: StructuredHandoff = { schemaVersion: 1, goal: '·', keyContext: '·', progress: '·',
      decisions: '·', nextActions: '·', facts: required }
    const minimumState = renderStructuredHandoff(minimum)
    const minimumUnits = estimateTokens(minimumState)
    const needsExtraBudget = minimumUnits > usualBudget
    const stateBudget = needsExtraBudget ? minimumUnits + usualBudget : usualBudget
    const fitsMainRequest = (outputs: CompactionOutputs): boolean => {
      const ledger = this.buildNextLedger(parts, outputs, trigger)
      const system = this.getSystemPrompt?.(ledger.entries.length) ?? this.context.systemPrompt
      const messages = rebuildWithCompression(system, ledger, projectedNonSystem.slice(parts.oldMessages.length))
      const tools = (entryCount?: number) => this.context.dialect === 'xml' ? undefined : getEffectiveToolDefinitions(this.context, entryCount)
      const before = this.measureRequest(projectedAll, tools())
      const after = this.measureRequest(messages, tools(ledger.entries.length))
      const units = requestBudgetUnits(after)
      return units < requestBudgetUnits(before) && units <= resolveProductionBudgetLimits({ contextWindow: after.contextWindow }).highWaterTokens
    }
    if (needsExtraBudget && !fitsMainRequest({ stub: null, state: minimumState, handoff: minimum })) {
      throw new ContextRecoveryFailedError('required-facts-budget')
    }
    if (prepared.requestBudgets?.some(request => request.units > request.inputLimit)) {
      throw new ContextRecoveryFailedError('request-overflow')
    }

    const rawState = await this.streamCompactionText(stateContext, 'compaction-state', usageSources, abortSignal)
    if (abortSignal?.aborted) return null
    if (!rawState) {
      recordMetric('compaction.rejected', {}, { tags: { reason: 'missing-state-text' } })
      throw new ContextRecoveryFailedError('empty-summary')
    }

    let stubText = extractEntryStubFromCandidate(rawState)
    const fitsStateBudget = (handoff: StructuredHandoff, state: string) => estimateTokens(state) <= stateBudget &&
      (!needsExtraBudget || fitsMainRequest({ stub: stubText ?? buildFallbackEntryStub(parts.oldMessages, handoff), state, handoff }))
    let handoff = completeHandoff(rawState, sourceMessages, required, previousFacts)
    if (!handoff || !fitsStateBudget(handoff, renderStructuredHandoff(handoff))) {
      const tightened = await this.streamCompactionText(
        [
          ...prefix,
          ...buildCompactionRequestTail(
            lastRole,
            [
              instruction,
              '修正并收紧以下原始候选，保留全部必需事实和五项内容。只输出完整 JSON；不得截断字段。',
              '',
              rawState
            ].join('\n')
          )
        ],
        'compaction-tighten',
        usageSources,
        abortSignal
      )
      if (abortSignal?.aborted) return null
      if (!tightened) throw new ContextRecoveryFailedError('empty-summary')
      stubText = extractEntryStubFromCandidate(tightened) ?? stubText
      handoff = completeHandoff(tightened, sourceMessages, required, previousFacts)
    }
    if (!handoff) {
      recordMetric('compaction.rejected', { requiredFacts: required.length }, { tags: { reason: 'invalid-handoff' } })
      throw new ContextRecoveryFailedError('invalid-summary')
    }
    const resolvedStub = stubText ?? buildFallbackEntryStub(parts.oldMessages, handoff)
    const state = renderStructuredHandoff(handoff)
    if (!fitsStateBudget(handoff, state)) {
      recordMetric('compaction.rejected', { stateBudget, requiredFacts: required.length }, { tags: { reason: 'state-budget' } })
      throw new ContextRecoveryFailedError('summary-budget')
    }

    return {
      stub: resolvedStub,
      state,
      handoff
    }
  }

  private async streamCompactionText(
    messages: ChatMessage[],
    purpose: ChatRequestPurpose,
    usageSources: UsageSource[],
    abortSignal?: AbortSignal
  ): Promise<string | null> {
    // 摘要请求携带与主请求相同的工具定义以复现前缀。
    // 不发 tool_choice：实测 CommandCode/DeepSeek 把它计入缓存键，会让摘要请求从头 miss；
    // 模型若仍发 tool_call，下方只收 text_delta → 空文本 → empty-summary，由 fail-open 兜住。
    const tools = this.context.dialect === 'xml' ? undefined : getEffectiveToolDefinitions(this.context)
    const logicalRequestId = randomUUID()
    const chatOptions: ChatOptions = {
      ...this.compactionChatOptions(purpose, abortSignal),
      observation: { logicalRequestId, runId: this.context.runId, sessionId: this.context.sessionId },
    }

    const requestBudget = this.measureCompactionRequest(messages, purpose)
    if (requestBudget && requestBudget.units > requestBudget.inputLimit) {
      throw new ContextRecoveryFailedError('request-overflow')
    }

    const budgetGuard = this.getRequestBudgetGuard?.() ?? null
    const estimatedInputTokens = requestBudget?.units ?? estimateContextTokens(messages)
    const budget = budgetGuard && createModelRequestBudget(budgetGuard, {
      runId: this.context.runId,
      requestId: `compact_${logicalRequestId}`,
      estimatedTokens: estimatedInputTokens,
      steps: 0
    })
    let sawUsage = false
    let actualTokens = 0
    if (budget?.reserve()) {
      throw new ContextRecoveryFailedError('request-failed')
    }

    let text = ''
    let source: UsageSource | undefined
    let acceptedText = false
    try {
      // 摘要指令已禁止调用工具；模型仍发 tool_call 时下方只收 text_delta → 空文本 → empty-summary，由 fail-open 兜住
      const stream = this.modelClient.chat(messages, tools, {
        ...chatOptions,
        ...(budget ? { beforeDispatch: budget.beforeDispatch } : {})
      })
      for await (const event of stream) {
        if (abortSignal?.aborted) return null
        if (event.type === 'text_delta') {
          text += event.delta
        } else if (event.type === 'wire_snapshot') {
          source = event.source
          this.cacheDiagnostics.recordWireSnapshot(event.snapshot, {
            purpose
          })
        } else if (event.type === 'usage') {
          if (event.source) source = event.source
          sawUsage = true
          actualTokens = getTotalInputTokens(event.usage) + event.usage.outputTokens
        } else if (event.type === 'context_overflow') {
          budget?.finish(0)
          throw new ContextRecoveryFailedError('request-overflow')
        } else if (event.type === 'error') {
          throw new ContextRecoveryFailedError('request-failed')
        } else if (event.type === 'cancelled') {
          return null
        }
      }
      const trimmed = text.trim()
      acceptedText = trimmed.length > 0
      if (acceptedText && source) usageSources.push(source)
      return trimmed.length > 0 ? trimmed : null
    } catch (error) {
      if (abortSignal?.aborted) return null
      throw error instanceof ContextRecoveryFailedError ? error : new ContextRecoveryFailedError('request-failed')
    } finally {
      budget?.finish(sawUsage ? actualTokens : acceptedText ? estimatedInputTokens + Math.ceil(text.length / 4) : undefined)
      if (!acceptedText && source) metricUsageAdoption(source, false, 'compaction-context')
    }
  }

  /**
   * 采纳 stub/state 并重建上下文。
   * 膨胀保护：交接包 + 尾部必须严格小于压缩前投影总量，否则 fail-open。
   */
  private async applyCompactionResult(
    parts: CompactionParts,
    outputs: CompactionOutputs,
    projection: SummaryProjection,
    trigger: LedgerTrigger,
    canApply: () => boolean = () => true
  ): Promise<CompactionApplyResult> {
    const eligible = (): boolean => {
      const authority = parts.authority
      const current = this.measureRequest(this.context.messages, getEffectiveToolDefinitions(this.context))
      return !this.disposed && (trigger === 'idle' || this.canWrite()) && canApply() && Boolean(authority && authority.revision === (this.context.compactionState?.revision ?? 0) &&
        authority.routeId === current.routeId && authority.envelopeHash === current.envelopeHash && authority.messages === JSON.stringify(this.context.messages))
    }
    if (!eligible()) return { adopted: false, reason: 'stale-context' }

    const tail = parts.recentMessages
    const beforeProjected = await projection.project(this.context.messages)
    const requestUnits = (messages: ChatMessage[]): number => {
      const measured = this.measureRequest(messages, this.context.dialect === 'xml' ? undefined : getEffectiveToolDefinitions(this.context))
      return requestBudgetUnits(measured)
    }
    const beforeUnits = requestUnits(beforeProjected)

    const ledger = this.buildNextLedger(parts, outputs, trigger)
    const systemPrompt = this.getSystemPrompt?.(ledger.entries.length) ?? this.context.systemPrompt
    const rebuilt = rebuildWithCompression(systemPrompt, ledger, tail)
    const projected = await projection.project(rebuilt)
    if (!eligible()) return { adopted: false, reason: 'stale-context' }
    const afterUnits = requestUnits(projected)
    if (afterUnits >= beforeUnits) return { adopted: false, reason: 'no-reduction' }

    const budget = this.contextBudgetManager.enforceInline(projected)
    if (budget.status === 'requires_compaction') {
      throw new ContextBudgetExceededError(budget.estimatedTokens, budget.serializedBytes, true)
    }
    if (this.context.sessionStore && this.context.sessionId) {
      const activeDraft = parts.activeDraft ? this.readActiveTurnDraft?.() ?? null : null
      if (parts.activeDraft && !isCurrentCompactionDraft(parts.activeDraft, activeDraft)) {
        return { adopted: false, reason: 'stale-context' }
      }
      if (!this.context.sessionStore.commitCompaction(this.context.sessionId, ledger, parts.authority!.revision, this.context.messages, this.historyProjection, activeDraft)) {
        recordMetric('compaction.rejected', { revision: ledger.revision ?? 0 }, { tags: { reason: 'durable-frontier-or-revision' } })
        return { adopted: false, reason: 'commit-rejected' }
      }
    }
    this.context.systemPrompt = systemPrompt
    this.context.messages = rebuilt
    this.context.compactionState = ledger
    this.context.compactionLevel = ledger.entries.length
    this.updateTokenEstimate()
    this.cacheDiagnostics.bumpEpoch('compaction')
    recordMetric('compaction.committed', { revision: ledger.revision ?? 0, facts: outputs.handoff.facts.length }, { tags: {
      routeId: parts.authority!.routeId, envelopeHash: parts.authority!.envelopeHash, trigger,
      durability: this.context.sessionStore ? 'persisted' : 'ephemeral' } })
    this.thresholdFailOpenAt = undefined
    return { adopted: true, beforeTokens: beforeUnits, afterTokens: afterUnits, contextWindow: this.contextWindow }
  }

  private buildNextLedger(
    parts: CompactionParts,
    outputs: CompactionOutputs,
    trigger: LedgerTrigger
  ): CompactionLedger {
    const tail = parts.recentMessages
    const firstOld = parts.oldMessages[0]
    const lastOld = parts.oldMessages[parts.oldMessages.length - 1]
    const firstTail = tail[0]
    const prev = this.context.compactionState
    const id = `c${(prev?.entries.length ?? 0) + 1}`
    const from = firstOld?.origin ?? { messageId: '', step: 0 }
    const to = lastOld?.origin ?? { messageId: '', step: 0 }
    const pointer = formatPointerStub(id, from, to)
    const stub = outputs.stub
      ? boundSummaryText(outputs.stub, MAX_STUB_ESTIMATED_TOKENS)
      : pointer
    const messageIds = [...new Set(
      parts.oldMessages
        .map(message => message.origin?.messageId)
        .filter((value): value is string => Boolean(value))
    )]
    const entry: LedgerEntry = {
      id,
      shadows: { from, to },
      stub: stub.includes(id) ? stub : `${stub}\n${pointer}`,
      touchedFiles: this.collectTouchedFiles?.(messageIds) ?? { paths: [], omittedCount: 0 },
      trigger,
      createdAt: Date.now()
    }
    const maxStubTokens = Math.floor(this.contextWindow * LEDGER_RENDER_WINDOW_RATIO)
    const entries = foldLedgerEntriesToBudget(
      [...(prev?.entries ?? []), entry],
      maxStubTokens
    )
    const anchors = this.getRealityAnchors?.()
    const activatedToolDisclosure = this.renderActivatedToolDisclosure()
    return {
      version: CONTEXT_SNAPSHOT_VERSION,
      revision: (prev?.revision ?? 0) + 1,
      entries,
      state: {
        validation: 'verified',
        handoff: outputs.handoff,
        text: outputs.state,
        coversThrough: to,
        taskVerbatim: this.resolveTaskVerbatim(parts, prev?.state?.taskVerbatim ?? null),
        realityLine: buildRealityLine(anchors?.workspacePath, anchors?.activePlanPath),
        revision: (prev?.state?.revision ?? 0) + 1
      },
      tailFrom: parts.cutAt ?? firstTail?.origin ?? null,
      updatedAt: Date.now(),
      ...(activatedToolDisclosure ? { activatedToolDisclosure } : {})
    }
  }

  private renderActivatedToolDisclosure(): string | undefined {
    if (this.context.dialect !== 'xml') return undefined
    const availability = this.context.toolAvailability
    if (!availability || availability.getEconomyMode() !== 'on') return undefined
    const groups = availability.getActivatedGroupOrder()
    if (groups.length === 0) return undefined
    const wanted = new Set(groups.flatMap(group => [...listGroupToolNames(group)]))
    const defs = getEffectiveToolDefinitions(this.context).filter(def => wanted.has(def.name))
    const contract = renderXmlToolContracts(defs)
    return contract.trim() ? contract : undefined
  }

  private resolveTaskVerbatim(
    parts: CompactionParts,
    previous: StateDoc['taskVerbatim']
  ): StateDoc['taskVerbatim'] {
    const current = [...this.context.messages]
      .reverse()
      .find(message => message.role === 'user' && !message.internal && !message.contextInstruction)
    if (!current) return previous
    const folded = parts.oldMessages.some(message =>
      message === current
      || (
        Boolean(message.origin)
        && Boolean(current.origin)
        && message.origin!.messageId === current.origin!.messageId
        && message.origin!.step === current.origin!.step
      )
    )
    if (!folded || !current.origin) return null
    const text = extractTextFromContent(current.content)
    const maxChars = 1_200
    return {
      text: text.length > maxChars ? `${text.slice(0, maxChars)}…` : text,
      origin: current.origin
    }
  }

  private emitCompactionStarted(
    trigger: import('../../../shared/session/types').CompactionDividerTrigger
  ): { compactionId: string; createdAt: number } {
    const compactionId = `compact-${Date.now()}-${++this.lifecycleSeq}`
    const createdAt = Date.now()
    const contextWindow = this.contextWindow
    const tools = this.context.dialect === 'xml' ? undefined : getEffectiveToolDefinitions(this.context)
    const beforeTokens = this.context.lastEstimatedTokens > 0
      ? this.context.lastEstimatedTokens
      : requestBudgetUnits(this.measureRequest(this.context.messages, tools))
    const beforePercent = toContextPercent(beforeTokens, contextWindow)
    this.onCompactionLifecycle?.({
      compactionId,
      phase: 'started',
      trigger,
      beforeTokens,
      ...(beforePercent !== undefined ? { beforePercent } : {}),
      contextWindow,
      createdAt
    })
    return { compactionId, createdAt }
  }

  private emitCompactionCompleted(
    compactionId: string,
    trigger: import('../../../shared/session/types').CompactionDividerTrigger,
    createdAt: number,
    stats: { beforeTokens: number; afterTokens: number; contextWindow: number }
  ): void {
    const beforePercent = toContextPercent(stats.beforeTokens, stats.contextWindow)
    const afterPercent = toContextPercent(stats.afterTokens, stats.contextWindow)
    this.onCompactionLifecycle?.({
      compactionId,
      phase: 'completed',
      trigger,
      beforeTokens: stats.beforeTokens,
      afterTokens: stats.afterTokens,
      ...(beforePercent !== undefined ? { beforePercent } : {}),
      ...(afterPercent !== undefined ? { afterPercent } : {}),
      contextWindow: stats.contextWindow,
      createdAt
    })
  }

  private emitCompactionAborted(
    compactionId: string,
    trigger: import('../../../shared/session/types').CompactionDividerTrigger,
    createdAt: number
  ): void {
    this.onCompactionLifecycle?.({
      compactionId,
      phase: 'aborted',
      trigger,
      createdAt
    })
  }

  private notifyCompaction(trigger: LedgerTrigger): void {
    const ledger = this.context.compactionState
    if (!ledger) return
    this.onCompaction?.(this.context.messages, {
      summary: ledger.state?.text ?? '',
      compactionLevel: ledger.entries.length,
      trigger,
      ledger
    })
  }

  setHistoryProjection(options: BuildConversationContextOptions, readActiveTurnDraft?: ReadActiveTurnDraft): void {
    this.historyProjection = { ...options, from: undefined }
    this.readActiveTurnDraft = readActiveTurnDraft
  }
}
