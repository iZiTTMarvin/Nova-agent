/**
 * StreamProcessor — 模型/流边界
 *
 * 消费一次 modelPool.chat 的完整流，返回确定的 TurnStreamResult。
 * 内部封装：
 * - dialect 策略选择（XML / native）
 * - scanner 生命周期 + processScanEvent
 * - 三层兜底解析（parseXmlToolCalls / parseTextToolCalls / repairEmptyArgsFromContent）
 * - RecoveryStateMachine 重试
 * - FallbackDecider 降级
 * - context_overflow 溢出压缩（调 deps.runOverflowCompaction）
 *
 * 所有流式事件（text_delta / thinking_delta / tool_call* / usage / recovery_* /
 * model_switched / cache_diagnostic / context_breakdown）由内部经 deps.emit 发射，
 * 时机与 payload 与现状 §4.2 逐项一致。
 *
 * 关键约定：
 * - 返回 retry  → 等价现状 shouldRetryChat=true; continue（调用方重跑本轮）
 * - 返回 error  → 等价现状流内 return 的终态（调用方 state=error 并结束，不启动 idleTimer）
 * - 返回 cancelled → 调用方应 cancelled=true 并走 finishMessageRound
 * - 返回 assistant → 调用方接管兜底解析之后的工具执行


 */
import { randomUUID } from 'crypto'
import type { UsageSource } from '../../../shared/model/types'
import { metricUsageAdoption } from '../../../shared/diagnostics/metrics'
import { encodeModelFailureError } from '../../../shared/model/failureKinds'
import type { ChatEvent, ChatMessage, ChatToolCall, ContentBlock } from '../../model/types'
import { resolveCacheProfile } from '../../model/cacheProfile'
import {
  classifyThrownError,
  flattenThrownError,
  formatTransportError,
  thrownToFailure
} from '../../model/ModelTransport'
import { recordMetric } from '../../../shared/diagnostics/metrics'
import { getTotalInputTokens } from '../../../shared/model/types'
import { XmlToolScanner, stripMinimaxArtifacts, parseXmlToolCalls, type XmlScanEvent } from './xmlToolScanner'
import { parseTextToolCalls, stripTextToolCalls } from '../../../shared/tool-call-text-fallback'
import { resolveNativeArguments, repairEmptyArgsFromContent } from './nativeArgsRepair'
import { AttemptController } from '../recovery/AttemptController'
import type { RecoveryState, RecoveryStateMachine } from '../recovery/RecoveryStateMachine'
import type { ModelClientPool } from '../../model/ModelClientPool'
import type { CacheDiagnostics } from '../../model/cacheDiagnostics'
import type { HookManager } from '../core/HookManager'
import type { AgentEvent } from '../types'
import type { AgentContext } from '../core/AgentContext'
import type {
  RunRequestBudgetGuard,
  StreamProcessorDeps,
  StreamRunParams,
  TurnStreamResult
} from './streamTypes'
import type { ReasoningEffort } from '../../../shared/config/llmRegistry'
import { estimateContextTokens } from '../tokenEstimator'
import { createModelRequestBudget } from './modelRequestBudget'
import {
  metricAttemptStart,
  metricAttemptTtft,
  metricAttemptEnd
} from '../../../shared/diagnostics/metrics'

/**
 * StreamProcessor 依赖（除 StreamProcessorDeps 外的运行时依赖）。
 * emit / emitContextBreakdown / runOverflowCompaction 来自 deps；
 * hookManager / modelPool / recovery / cacheDiagnostics 作为构造注入。
 */
export interface StreamProcessorOptions extends StreamProcessorDeps {
  hookManager: HookManager
  /**
   * fallback 切换后同步 dialect 到 AgentContext。
   * 由 AgentLoop 注入，保证按 active provider 重算，不沿用主模型。
   */
  syncToolDialect?: (context: AgentContext) => void
  /**
   * 会话级 promptCacheKey；透传到每次 modelPool.chat。
   * 主对话 / 子代理轮次请求是会话缓存路由 key 的唯一消费者。
   */
  promptCacheKey?: string
  /**
   * 会话思考强度覆盖；仅主对话 modelPool.chat 注入 ChatOptions，
   * 压缩等内部调用不经过此路径。
   */
  reasoningEffort?: ReasoningEffort
  /** 可选的任务树请求预算守卫，发起实际模型请求前预留、结束后结算/释放。 */
  requestBudgetGuard?: RunRequestBudgetGuard | null
}

export class StreamProcessor {
  private modelPool: ModelClientPool
  private recovery: RecoveryStateMachine
  private cacheDiagnostics: CacheDiagnostics
  private emit: (event: AgentEvent) => void
  private emitContextBreakdown: (messageId: string, promptTokens: number) => void
  private runOverflowCompaction: StreamProcessorDeps['runOverflowCompaction']
  private hookManager: HookManager
  /** 统一 retry/fallback attempt 所有权 */
  private attemptController: AttemptController
  private syncToolDialect: StreamProcessorOptions['syncToolDialect']
  /** 会话路由 key，注入 ChatOptions；由客户端按档案决定是否写入请求体 */
  private promptCacheKey: string | undefined
  /** 会话思考强度覆盖，注入主对话 ChatOptions */
  private reasoningEffort: ReasoningEffort | undefined
  private requestBudgetGuard: RunRequestBudgetGuard | null

  /** 单轮溢出重试次数守卫（与 AttemptController 正交）。 */
  private contextOverflowRetryCount = 0
  /** 上一 attempt 已向 UI 发出 retrying；下次 run 开始时收回横幅 */
  private resumeAfterRetry = false
  private logicalRequestId: string | undefined

  private static readonly MAX_CONTEXT_OVERFLOW_RETRIES = 3

  constructor(opts: StreamProcessorOptions) {
    this.modelPool = opts.modelPool
    this.recovery = opts.recovery
    this.cacheDiagnostics = opts.cacheDiagnostics
    this.emit = opts.emit
    this.emitContextBreakdown = opts.emitContextBreakdown
    this.runOverflowCompaction = opts.runOverflowCompaction
    this.hookManager = opts.hookManager
    this.syncToolDialect = opts.syncToolDialect
    this.promptCacheKey = opts.promptCacheKey
    this.reasoningEffort = opts.reasoningEffort
    this.requestBudgetGuard = opts.requestBudgetGuard ?? null
    this.attemptController = new AttemptController({
      recovery: opts.recovery,
      modelPool: opts.modelPool
    })
  }

  /** 动态绑定或解绑任务树预算守卫（由宿主在 run 启动时挂载）。 */
  setRequestBudgetGuard(guard: RunRequestBudgetGuard | null): void {
    this.requestBudgetGuard = guard
  }

  /**
   * 重置单轮重试态。由 Facade 在每条新消息开始时调用一次。
   * retry 重跑本轮时不调用——AttemptController 跨 retry 累积计数。
   */
  resetRetryState(): void {
    this.logicalRequestId = undefined
    this.attemptController.reset()
    this.contextOverflowRetryCount = 0
    this.resumeAfterRetry = false
  }

  /**
   * 消费一次模型调用的完整流，返回确定结果。
   *
   * attempt 所有权在 AttemptController：每次 run 开始 beginAttempt()，
   * error 时 onError() 原子决定 retry / fallback / fail。
   */
  async run(params: StreamRunParams & {
    /** 读取取消态：返回 cancelled 时调用方据此设 cancelled。Processor 不持有 Facade 的 cancelled 字段 */
    isCancelled: () => boolean
    /** 用于 onError hook 触发 + 指数退避 sleep（注入便于测试） */
    sleep: (ms: number) => Promise<void>
  }): Promise<TurnStreamResult> {
    const { messageId, chatMessages, nativeTools, context, signal } = params

    // 每次模型尝试分配唯一 attemptId；恢复预算只由模型错误路径消耗。
    // logicalRequestId 标识一次模型步骤（retry 沿用），AttemptController 据此
    // 给每个步骤独立的「费用不确定」重放预算。
    this.logicalRequestId ??= randomUUID()
    const attemptId = this.attemptController.beginAttempt(this.logicalRequestId)
    let usageSource: UsageSource | undefined
    let requestBudget: import('../../model/requestBudget').RequestBudgetMeasurement | undefined
    const attemptStartedAt = Date.now()
    let ttftRecorded = false
    metricAttemptStart(attemptId)
    if (this.resumeAfterRetry) {
      this.resumeAfterRetry = false
      this.emit({ type: 'recovery_state', messageId, state: { kind: 'continuing' } })
    }

    const estimatedInputTokens = estimateContextTokens(chatMessages)
    const budget = this.requestBudgetGuard && createModelRequestBudget(this.requestBudgetGuard, {
      runId: context.runId,
      requestId: attemptId,
      estimatedTokens: estimatedInputTokens,
      steps: 1
    })
    let roundSawUsage = false
    let roundActualTokens = 0
    let assistantContent = ''
    let rawContent = ''
    /** 本子轮 thinking_delta 聚合缓冲；retry/fallback/cancel 时与正文同步清空 */
    let reasoningContent = ''

    const finalizeBudget = (kind: TurnStreamResult['kind']): void => {
      if (roundSawUsage) {
        budget?.finish(roundActualTokens)
      } else if (kind === 'assistant') {
        const estimatedOutput = Math.ceil((assistantContent.length + reasoningContent.length) / 4)
        budget?.finish(estimatedInputTokens + estimatedOutput)
      } else {
        budget?.finish()
      }
    }

    const finish = <T extends TurnStreamResult>(result: T): T => {
      finalizeBudget(result.kind)
      if (usageSource) metricUsageAdoption(usageSource, result.kind === 'assistant', 'main-result')
      if (result.kind !== 'retry') this.logicalRequestId = undefined
      metricAttemptEnd(attemptId, Date.now() - attemptStartedAt, result.kind)
      return result
    }

    const budgetDenied = budget?.reserve()
    if (budgetDenied) {
      await this.hookManager.trigger({ event: 'onError', messageId, error: budgetDenied })
      return finish({ kind: 'error', error: budgetDenied })
    }

    try {
      const stream = this.modelPool.chat(chatMessages, nativeTools, {
        purpose: 'main',
        observation: { logicalRequestId: this.logicalRequestId, runId: context.runId, sessionId: context.sessionId },
        ...(budget ? { beforeDispatch: budget.beforeDispatch } : {}),
        ...(signal ? { abortSignal: signal } : {}),
        ...(this.promptCacheKey ? { promptCacheKey: this.promptCacheKey } : {}),
        // 'auto' 是合法覆盖值（显式不发送参数），仅 undefined 才视为无覆盖
        ...(this.reasoningEffort !== undefined ? { reasoningEffort: this.reasoningEffort } : {})
      })

      const toolCalls: ChatToolCall[] = []
      let finishReason = ''
      let roundPromptTokens: number | undefined
      let shouldRetryChat = false
      let sawToolDelta = false

      const dialect = context.dialect
      const scanner = dialect === 'xml' ? new XmlToolScanner() : null
      const scannerIdMap = new Map<string, string>()
      const scannerToolCallIds = new Set<string>()
      const xmlJsonStates = new Map<string, { currentKey: string | null; seenKeys: Set<string> }>()

      /**
       * 处理一条 scanner 事件，转成对应的 AgentEvent 发射。
       * 流式循环内和 flush 后共用（逐字节对标 sendMessage 内联版本）。
       */
      const processScanEvent = (scanEvent: XmlScanEvent): void => {
        switch (scanEvent.type) {
          case 'text': {
            assistantContent += scanEvent.text
            this.emit({ type: 'text_delta', messageId, delta: scanEvent.text })
            break
          }
          case 'toolStart': {
            const toolCallId = `call_${randomUUID()}`
            scannerIdMap.set(scanEvent.id, toolCallId)
            scannerToolCallIds.add(toolCallId)
            xmlJsonStates.set(toolCallId, { currentKey: null, seenKeys: new Set() })
            this.emit({ type: 'tool_call_start', messageId, toolCallId, toolName: scanEvent.name })
            this.emit({ type: 'tool_call_delta', messageId, toolCallId, argumentsDelta: '{' })
            toolCalls.push({ id: toolCallId, name: scanEvent.name, arguments: '{}' })
            finishReason = 'tool_calls'
            break
          }
          case 'toolArgDelta': {
            const toolCallId = scannerIdMap.get(scanEvent.id)!
            const state = xmlJsonStates.get(toolCallId)!
            let fragment = ''
            if (!state.seenKeys.has(scanEvent.key)) {
              if (state.currentKey !== null) fragment += '"'
              const prefix = state.seenKeys.size > 0 ? ',' : ''
              fragment += `${prefix}"${scanEvent.key}":"`
              state.seenKeys.add(scanEvent.key)
              state.currentKey = scanEvent.key
            }
            const escaped = JSON.stringify(scanEvent.delta).slice(1, -1)
            fragment += escaped
            this.emit({ type: 'tool_call_delta', messageId, toolCallId, argumentsDelta: fragment })
            break
          }
          case 'toolEnd': {
            const toolCallId = scannerIdMap.get(scanEvent.id)!
            const state = xmlJsonStates.get(toolCallId)!
            let fragment = ''
            if (state.currentKey !== null) fragment += '"'
            fragment += '}'
            this.emit({ type: 'tool_call_delta', messageId, toolCallId, argumentsDelta: fragment })
            const tc = toolCalls.find(t => t.id === toolCallId)!
            tc.arguments = JSON.stringify(scanEvent.arguments)
            tc.name = scanEvent.name
            this.emit({ type: 'tool_call', messageId, toolCallId, toolName: scanEvent.name, args: scanEvent.arguments })
            xmlJsonStates.delete(toolCallId)
            scannerIdMap.delete(scanEvent.id)
            break
          }
        }
      }

      const iterator = stream[Symbol.asyncIterator]()
      let iteratorDone = false
      try {
        while (true) {
        let next: IteratorResult<ChatEvent>
        try {
          next = await iterator.next()
        } catch (streamErr) {
          iteratorDone = true
          // 仅流读取阶段抛异常（未 yield ChatEvent.error）走 transport 分类与 AttemptController
          if (params.isCancelled() || (streamErr as Error)?.name === 'AbortError') {
            return finish({ kind: 'cancelled' })
          }
          const cls = classifyThrownError(streamErr)
          if (cls === 'cancelled') {
            return finish({ kind: 'cancelled' })
          }
          const detail = flattenThrownError(streamErr).detail
          const errMsg = /^(timeout_|network_reset:|network_fatal:|http_|unknown:)/.test(detail)
            ? detail
            : formatTransportError(cls, detail)
          const failure = thrownToFailure(cls, errMsg, { headersReceived: true })
          const hasNoObservableOutput =
            !sawToolDelta &&
            toolCalls.length === 0 &&
            assistantContent.length === 0 &&
            rawContent.length === 0 &&
            reasoningContent.length === 0
          const errState = this.attemptController.classifyForEmit(errMsg, failure)
          await this.hookManager.trigger({ event: 'onError', messageId, error: errMsg })
          const decision = this.attemptController.onError(errMsg, failure, hasNoObservableOutput)
          const willRetry = decision.action === 'retry' || decision.action === 'fallback'
          if (willRetry) {
            if (decision.action === 'retry') {
              this.emit({ type: 'recovery_state', messageId, state: errState })
            }
            this.emit({ type: 'attempt_failed', messageId, attemptId, error: errMsg })
            this.resumeAfterRetry = true
            assistantContent = ''
            rawContent = ''
            reasoningContent = ''
            toolCalls.length = 0
            sawToolDelta = false
          }
          switch (decision.action) {
            case 'retry': {
              this.emit({
                type: 'recovery_hint',
                messageId,
                hint: decision.hint,
                attempt: decision.attempt
              })
              await params.sleep(decision.backoffMs)
              if (params.isCancelled() || signal?.aborted) return finish({ kind: 'cancelled' })
              return finish({ kind: 'retry' })
            }
            case 'fallback': {
              this.syncToolDialect?.(context)
              this.cacheDiagnostics.bumpEpoch('model_switch')
              this.emit({
                type: 'model_switched',
                messageId,
                modelId: decision.modelId,
                fallbackIndex: decision.fallbackIndex,
                reason: decision.reason
              })
              return finish({ kind: 'retry' })
            }
            case 'fail':
              return finish({ kind: 'error', error: encodeModelFailureError(decision.kind, decision.error) })
          }
        }
        if (next.done) {
          iteratorDone = true
          break
        }
        const event = next.value
        if (params.isCancelled()) {
          break
        }

        try {
        // 首 token（text / thinking / tool）记 TTFT
        if (
          !ttftRecorded &&
          (event.type === 'text_delta' ||
            event.type === 'thinking_delta' ||
            event.type === 'tool_call_start' ||
            event.type === 'tool_call')
        ) {
          metricAttemptTtft(attemptId, Date.now() - attemptStartedAt)
          ttftRecorded = true
        }

        switch (event.type) {
          case 'thinking_delta':
            // 累积到运行时缓冲；透传 UI，并附带当前档案 ID 供落盘来源隔离
            reasoningContent += event.delta
            this.emit({
              type: 'thinking_delta',
              messageId,
              delta: event.delta,
              providerId: this.resolveActiveProfileId()
            })
            break

          case 'text_delta':
            if (scanner) {
              rawContent += event.delta
              for (const scanEvent of scanner.feed(event.delta)) {
                processScanEvent(scanEvent)
              }
            } else {
              assistantContent += event.delta
              this.emit({ type: 'text_delta', messageId, delta: event.delta })
            }
            break

          case 'tool_call_start':
            sawToolDelta = true
            this.emit({ type: 'tool_call_start', messageId, toolCallId: event.toolCallId, toolName: event.toolName })
            break

          case 'tool_call_delta':
            sawToolDelta = true
            this.emit({ type: 'tool_call_delta', messageId, toolCallId: event.toolCallId, argumentsDelta: event.argumentsDelta })
            break

          case 'tool_call':
            finishReason = 'tool_calls'
            {
              const args = resolveNativeArguments(event.toolCall, diagnostic => {
                this.emit({
                  type: 'repair_diagnostic',
                  messageId,
                  ...diagnostic
                })
              })
              const toolCall = { ...event.toolCall, arguments: JSON.stringify(args) }
              toolCalls.push(toolCall)
              this.emit({
                type: 'tool_call',
                messageId,
                toolCallId: toolCall.id,
                toolName: toolCall.name,
                args
              })
            }
            break

          case 'prompt_cache_key_stripped':
            // 兼容旧事件：只发诊断；epoch 换代由 capability_downgrade 负责
            this.emit({
              type: 'cache_diagnostic',
              messageId,
              diagnostic: {
                cacheBreakDetected: true,
                reason: 'prompt_cache_key_unsupported',
                suggestion:
                  '当前网关不支持 prompt_cache_key。可将 cacheProfile 设为 generic，或改用官方 Kimi/OpenAI 端点。'
              }
            })
            break

          case 'capability_downgrade':
            // 会话级能力降级：请求参数形态变化，缓存前缀换代
            this.cacheDiagnostics.bumpEpoch('provider_capability_downgrade')
            this.emit({
              type: 'cache_diagnostic',
              messageId,
              diagnostic: {
                cacheBreakDetected: true,
                reason:
                  event.capability === 'prompt_cache_key'
                    ? 'prompt_cache_key_unsupported'
                    : event.capability === 'reasoning_content'
                      ? 'reasoning_content_unsupported'
                      : 'clear_thinking_unsupported',
                suggestion:
                  event.capability === 'prompt_cache_key'
                    ? '当前网关不支持 prompt_cache_key。可将 cacheProfile 设为 generic，或改用官方 Kimi/OpenAI 端点。'
                    : event.capability === 'reasoning_content'
                      ? '当前网关不支持 reasoning_content 回传；本会话后续请求将跳过该字段。'
                      : '当前网关不支持 clear_thinking；本会话后续请求将跳过该字段。'
              }
            })
            break

          case 'wire_snapshot':
            usageSource = event.source
            {
              // 语义快照写入诊断层并做分段 first-diff 比较
              const snapshotDiag = this.cacheDiagnostics.recordWireSnapshot(event.snapshot)
              recordMetric(
                'cache.first_diff',
                {
                  firstDiffIndex: snapshotDiag.firstDiffIndex ?? -1,
                  expectedReuseTokens: snapshotDiag.expectedReuseTokens ?? 0,
                  invalidatedTokens: snapshotDiag.prefixDiff?.estimatedInvalidatedTokens ?? 0,
                  break: snapshotDiag.cacheBreakDetected ? 1 : 0
                },
                {
                  id: messageId,
                  tags: {
                    part: snapshotDiag.firstDiffPart ?? 'none'
                  }
                }
              )
              // 非 break 仅在有 firstDiff 信息时推送
              if (snapshotDiag.cacheBreakDetected || snapshotDiag.prefixDiff?.firstDiffPart) {
                this.emit({ type: 'cache_diagnostic', messageId, diagnostic: snapshotDiag })
              }
            }
            break

          case 'cancelled':
            // 模型请求被取消：返回 cancelled，调用方据此设 Facade.cancelled
            return finish({ kind: 'cancelled' })

          case 'context_overflow': {
            budget?.finish(0)
            // 结构化 context_overflow 事件直接进入 recovering 态，不依赖错误文案正则
            const overflowState: RecoveryState = { kind: 'recovering', fromMessageId: '', snapshot: [] }
            this.emit({ type: 'recovery_state', messageId, state: overflowState })
            await this.hookManager.trigger({ event: 'onError', messageId, error: event.rawError })
            // hook 是异步等待点：期间用户停止则终态 cancelled，不再进入恢复链
            if (params.isCancelled() || signal?.aborted) return finish({ kind: 'cancelled' })

            if (this.contextOverflowRetryCount >= StreamProcessor.MAX_CONTEXT_OVERFLOW_RETRIES) {
              return finish({ kind: 'error', error: encodeModelFailureError('context_overflow', event.rawError) })
            }
            this.contextOverflowRetryCount++

            const hint = this.recovery.buildRecoveryHint(overflowState)
            this.emit({
              type: 'recovery_hint',
              messageId,
              hint,
              attempt: this.attemptController.getProviderAttempt()
            })

            // 恢复第一档：优先降级可省略的历史图片并重投影重试；与压缩共享同一重试额度。
            if (params.requestOverflowImageDegradation?.()) {
              shouldRetryChat = true
              break
            }

            const standardOk = await this.runOverflowCompaction('standard', params.summaryProjection)
            if (params.isCancelled() || signal?.aborted) return finish({ kind: 'cancelled' })
            if (standardOk) {
              shouldRetryChat = true
              break
            }
            const aggressiveOk = await this.runOverflowCompaction('aggressive', params.summaryProjection)
            if (params.isCancelled() || signal?.aborted) return finish({ kind: 'cancelled' })
            if (aggressiveOk) {
              shouldRetryChat = true
              break
            }
            return finish({ kind: 'error', error: encodeModelFailureError('context_overflow', event.rawError) })
          }

          case 'error': {
            // AttemptController 原子决定 retry / fallback / fail
            // 安全重试门闩：已产生可观察输出的失败不得重试。
            // hasNoObservableOutput 只看 toolCalls / 正文 / reasoning，不看 usage。
            const hasNoObservableOutput =
              !sawToolDelta &&
              toolCalls.length === 0 &&
              assistantContent.length === 0 &&
              rawContent.length === 0 &&
              reasoningContent.length === 0
            const errState = this.attemptController.classifyForEmit(event.error, event.failure)
            await this.hookManager.trigger({ event: 'onError', messageId, error: event.error })

            const decision = this.attemptController.onError(event.error, event.failure, hasNoObservableOutput)
            const willRetry = decision.action === 'retry' || decision.action === 'fallback'
            if (willRetry) {
              if (decision.action === 'retry') {
                this.emit({ type: 'recovery_state', messageId, state: errState })
              }
              // 丢弃本 attempt 临时输出，避免与下一次 attempt 文本重复
              this.emit({
                type: 'attempt_failed',
                messageId,
                attemptId,
                error: event.error
              })
              this.resumeAfterRetry = true
              assistantContent = ''
              rawContent = ''
              reasoningContent = ''
              toolCalls.length = 0
              sawToolDelta = false
              finishReason = ''
            }
            switch (decision.action) {
              case 'retry': {
                this.emit({
                  type: 'recovery_hint',
                  messageId,
                  hint: decision.hint,
                  attempt: decision.attempt
                })
                await params.sleep(decision.backoffMs)
                if (params.isCancelled() || signal?.aborted) return finish({ kind: 'cancelled' })
                shouldRetryChat = true
                break
              }
              case 'fallback': {
                // 按新 active provider 重算 dialect + cache 侧已由各 client 自带 profile
                this.syncToolDialect?.(context)
                this.cacheDiagnostics.bumpEpoch('model_switch')
                this.emit({
                  type: 'model_switched',
                  messageId,
                  modelId: decision.modelId,
                  fallbackIndex: decision.fallbackIndex,
                  reason: decision.reason
                })
                shouldRetryChat = true
                break
              }
              case 'fail':
                return finish({ kind: 'error', error: encodeModelFailureError(decision.kind, decision.error) })
            }
            break
          }

          case 'usage':
            requestBudget = event.requestBudget
            usageSource = event.source
            roundSawUsage = true
            roundPromptTokens = getTotalInputTokens(event.usage)
            roundActualTokens = roundPromptTokens + event.usage.outputTokens
            {
              // 按当前 active provider 解析档案；fallback 切换后归属新 provider，不沿用主模型
              const provider = this.modelPool.getActiveProvider()
              const profile = resolveCacheProfile(provider.baseUrl, provider.modelId, {
                cacheProfile: provider.cacheProfile,
                cacheStrategy: provider.cacheStrategy
              })
              this.emit({
                type: 'usage',
                messageId,
                usage: event.usage,
                cacheProfileId: profile.id
              })
              if (event.usage.cacheReadReport !== 'unreported') {
              const dropDiag = this.cacheDiagnostics.checkCacheReadDrop(event.usage.cachedTokens)
              if (dropDiag.cacheBreakDetected) {
                this.emit({ type: 'cache_diagnostic', messageId, diagnostic: dropDiag })
              }
              const reuseDiag = this.cacheDiagnostics.correlateUsage(event.usage.cacheReadTokens)
              recordMetric(
                'cache.reuse_vs_actual',
                {
                  expectedReuseTokens: reuseDiag.expectedReuseTokens ?? 0,
                  actualCacheReadTokens: event.usage.cacheReadTokens,
                  mismatch: reuseDiag.cacheBreakDetected ? 1 : 0
                },
                { id: messageId }
              )
              if (reuseDiag.cacheBreakDetected) {
                this.emit({ type: 'cache_diagnostic', messageId, diagnostic: reuseDiag })
              }
              }
            }
            this.emitContextBreakdown(messageId, getTotalInputTokens(event.usage))
            break

          case 'message_end':
            if (finishReason !== 'tool_calls') {
              finishReason = event.finishReason
            }
            break
        }
        } catch (localErr) {
          // 消费侧本地异常不得伪装为网络断流并重放付费请求
          console.error('[StreamProcessor] 本地事件消费异常（不重试）:', localErr)
          const localMsg = localErr instanceof Error ? localErr.message : String(localErr)
          await this.hookManager.trigger({ event: 'onError', messageId, error: localMsg })
          return finish({ kind: 'error', error: encodeModelFailureError('unknown', localMsg) })
        }
      }
      } finally {
        if (!iteratorDone) {
          await iterator.return?.().catch(() => undefined)
        }
      }

      if (params.isCancelled()) return finish({ kind: 'cancelled' })
      if (shouldRetryChat) return finish({ kind: 'retry' })

      if (scanner) {
        for (const scanEvent of scanner.flush()) {
          processScanEvent(scanEvent)
        }
      }

      // ── 三层兜底解析（逐分支对标 sendMessage L1081-1205）──
      this.applyFallbackParse({
        dialect,
        rawContent,
        assistantContentRef: { value: assistantContent },
        toolCalls,
        scannerToolCallIds,
        messageId,
        setAssistantContent: v => {
          assistantContent = v
        },
        setFinishReason: v => {
          finishReason = v
        }
      })

      return finish({
        kind: 'assistant',
        assistantContent,
        toolCalls,
        finishReason,
        sawUsage: roundSawUsage,
        ...(roundPromptTokens !== undefined ? { promptTokens: roundPromptTokens } : {}),
        ...(usageSource ? { usageSource } : {}),
        ...(requestBudget ? { requestBudget } : {}),
        // 仅在有内容时携带，避免无 thinking 的子轮多出空字段
        ...(reasoningContent
          ? {
              reasoningContent,
              reasoningProviderId: this.resolveActiveProfileId()
            }
          : {})
      })
    } finally {
      finalizeBudget('error')
    }
  }

  /** 当前 active provider 解析出的缓存档案 ID */
  private resolveActiveProfileId(): string {
    const provider = this.modelPool.getActiveProvider()
    return resolveCacheProfile(provider.baseUrl, provider.modelId, {
      cacheProfile: provider.cacheProfile,
      cacheStrategy: provider.cacheStrategy
    }).id
  }

  /**
   * 三层兜底解析（对标 sendMessage L1081-1205）。
   * 抽成方法便于阅读，行为逐字节等价。
   */
  private applyFallbackParse(args: {
    dialect: AgentContext['dialect']
    rawContent: string
    assistantContentRef: { value: string }
    toolCalls: ChatToolCall[]
    scannerToolCallIds: Set<string>
    messageId: string
    setAssistantContent: (v: string) => void
    setFinishReason: (v: string) => void
  }): void {
    const { dialect, rawContent, toolCalls, messageId, setAssistantContent, setFinishReason } = args
    let assistantContent = args.assistantContentRef.value

    const emitSynthetic = (call: { id: string; name: string; arguments: string }, parsedArgs: Record<string, unknown>) => {
      this.emit({ type: 'tool_call_start', messageId, toolCallId: call.id, toolName: call.name })
      this.emit({ type: 'tool_call', messageId, toolCallId: call.id, toolName: call.name, args: parsedArgs })
    }

    if (dialect === 'xml') {
      const xmlParsed = parseXmlToolCalls(stripMinimaxArtifacts(rawContent))
      const newCalls = xmlParsed.toolCalls.filter(call => {
        const callJson = JSON.stringify(call.arguments)
        return !toolCalls.some(tc => tc.name === call.name && tc.arguments === callJson)
      })
      if (newCalls.length > 0) {
        assistantContent = xmlParsed.visibleText
        setAssistantContent(assistantContent)
        setFinishReason('tool_calls')
        for (const call of newCalls) {
          const synthetic: ChatToolCall = { id: `call_${randomUUID()}`, name: call.name, arguments: JSON.stringify(call.arguments) }
          toolCalls.push(synthetic)
          emitSynthetic(synthetic, call.arguments)
        }
      } else if (toolCalls.length === 0) {
        const fallback = parseTextToolCalls(stripMinimaxArtifacts(rawContent))
        if (fallback && fallback.toolCalls.length > 0) {
          assistantContent = fallback.visibleText
          setAssistantContent(assistantContent)
          setFinishReason('tool_calls')
          for (const parsed of fallback.toolCalls) {
            const synthetic: ChatToolCall = { id: `call_${randomUUID()}`, name: parsed.toolName, arguments: JSON.stringify(parsed.arguments) }
            toolCalls.push(synthetic)
            emitSynthetic(synthetic, parsed.arguments)
          }
        }
      }
    } else if (toolCalls.length === 0) {
      const xmlParsed = parseXmlToolCalls(stripMinimaxArtifacts(assistantContent))
      if (xmlParsed.toolCalls.length > 0) {
        assistantContent = xmlParsed.visibleText
        setAssistantContent(assistantContent)
        setFinishReason('tool_calls')
        for (const call of xmlParsed.toolCalls) {
          const synthetic: ChatToolCall = { id: `call_${randomUUID()}`, name: call.name, arguments: JSON.stringify(call.arguments) }
          toolCalls.push(synthetic)
          emitSynthetic(synthetic, call.arguments)
        }
      } else {
        const fallback = parseTextToolCalls(stripMinimaxArtifacts(assistantContent))
        if (fallback && fallback.toolCalls.length > 0) {
          assistantContent = fallback.visibleText
          setAssistantContent(assistantContent)
          setFinishReason('tool_calls')
          for (const parsed of fallback.toolCalls) {
            const synthetic: ChatToolCall = { id: `call_${randomUUID()}`, name: parsed.toolName, arguments: JSON.stringify(parsed.arguments) }
            toolCalls.push(synthetic)
            emitSynthetic(synthetic, parsed.arguments)
          }
        }
      }
    }
  }
}

/**
 * 重新导出兜底解析工具，供 AgentLoop 在拿到 assistant 结果后做

 */
export { repairEmptyArgsFromContent, stripTextToolCalls, estimateContextTokens }
