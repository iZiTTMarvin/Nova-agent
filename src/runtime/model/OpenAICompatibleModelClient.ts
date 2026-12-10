import { normalizeOpenAIBaseUrl, resolveContextWindow } from '../../shared/config/types'
import { measureRequestBudget, type RequestBudgetMeasurement } from './requestBudget'
/**
 * OpenAI-compatible 模型客户端
 * 通过 fetch 调用兼容 OpenAI Chat Completions API 的模型服务
 * 支持 SSE 流式响应，纯 Node.js 实现，不依赖 Electron
 */
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import type {
  ChatMessage,
  ChatEvent,
  ToolDefinition,
  ModelClientConfig,
  ModelClientTransport,
  DowngradeCapability,
  TransportFetchImpl
} from './types'
import { resolveRouteIdentity } from './routeIdentity'
import { deriveTransportDurations, toTransportAttemptMetric } from './transportObservation'
import { metricTransportAttempt, metricUsageReport, recordMetric } from '../../shared/diagnostics/metrics'
import { toUsageReportMetric } from './usage'
import type { ModelClient, ChatOptions } from './ModelClient'
import type { ModelFailure, ModelFailureKind } from './failureTypes'
import { ThinkTagParser } from './ThinkTagParser'
import { normalizeUsage } from './usage'
import { applyCacheMarkers, applyToolCacheMarker, projectTerminalErrorNotices, sanitizeToolMessages } from './messageFormat'
import { buildReasoningParams, resolveRequestReasoningEffort } from './reasoningDialect'
import { isReasoningSourceCompatible } from './reasoningSource'
import { projectMessagesForVision } from './visionProjection'
import { resolveCacheProfile, type CacheMarker, type CacheProfile } from './cacheProfile'
import {
  observeReasoningField,
  type ObservedReasoningField
} from './reasoningObservation'
import type { CacheStrategy, ReasoningEffort } from '../../shared/config/types'
import { resolveSupportsVision } from '../../shared/config/types'
import { isContextOverflowError } from '../agent/recovery/contextOverflow'
import { computeWireSnapshot, resetRequestSerializationMemo, type RequestSerializationMemo } from './requestFingerprint'
import {
  transportFetch,
  TransportBodyReader,
  transportErrorToChatEvent,
  httpStatusToFailure,
  formatTransportError,
  readErrorResponseBody
} from './ModelTransport'

/** 会话级可禁用的请求能力（内存态，loop 重建后重新探测） */

/**
 * 诊断开关：NOVA_WIRE_DUMP_DIR 指向目录时，把每次出站请求体原样落盘。
 * 仅用于线下取证（含完整 prompt，不含 Authorization）；未设置时零开销。
 */
function dumpWireBody(body: string): void {
  const dir = process.env.NOVA_WIRE_DUMP_DIR
  if (!dir) return
  try {
    mkdirSync(dir, { recursive: true })
    const name = `wire-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
    writeFileSync(join(dir, name), body, 'utf8')
  } catch {
    /* 诊断落盘失败不影响请求 */
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toolCallProtocolError(detail: string): ChatEvent {
  const message = `模型工具调用响应格式错误：${detail}`
  return { type: 'error', error: message, failure: { kind: 'provider_protocol', retryable: false, message } }
}

type InlineErrorClassification =
  | { kind: 'context_overflow'; rawError: string }
  | { kind: 'error'; error: string; failure: ModelFailure }

type InlineErrorSource = 'openai_error' | 'minimax_base_resp'

function inlineFailure(
  kind: ModelFailureKind,
  retryable: boolean,
  message: string
): InlineErrorClassification {
  return { kind: 'error', error: message, failure: { kind, retryable, message } }
}

/** MiniMax base_resp 使用独立业务码表；不能与 Z.AI 等 chunk.error 数字码混用。 */
const MINIMAX_AUTH_CODES = new Set([1004, 2049, 2057])
const MINIMAX_BILLING_CODES = new Set([1008, 2053, 2067])
const MINIMAX_RATE_LIMIT_CODES = new Set([1002, 1041, 1045, 2045, 2046, 2047, 2056, 2062])
const MINIMAX_TIMEOUT_CODES = new Set([1001, 2066])
const MINIMAX_TRANSIENT_CODES = new Set([1000, 1013, 1024, 1033, 2064, 2160])
const MINIMAX_FATAL_REQUEST_CODES = new Set([1026, 1027, 1042, 1046, 2013, 2014, 2022, 2061, 2068, 2069])

function classifyMiniMaxBaseResp(numericCode: number | undefined, errMsg: string): InlineErrorClassification | null {
  if (numericCode === undefined) return null
  if (MINIMAX_AUTH_CODES.has(numericCode)) return inlineFailure('auth', false, errMsg)
  if (MINIMAX_BILLING_CODES.has(numericCode)) return inlineFailure('provider_billing', false, errMsg)
  if (MINIMAX_RATE_LIMIT_CODES.has(numericCode)) return inlineFailure('rate_limit', true, errMsg)
  if (MINIMAX_TIMEOUT_CODES.has(numericCode)) return inlineFailure('timeout', true, errMsg)
  if (MINIMAX_TRANSIENT_CODES.has(numericCode)) return inlineFailure('provider_unavailable', true, errMsg)
  if (MINIMAX_FATAL_REQUEST_CODES.has(numericCode)) return inlineFailure('unknown', false, errMsg)
  // 1039 在 MiniMax 不同接口文档中同时覆盖 token/TPM 限制，缺少进一步信号时不强行归类。
  return null
}

/**
 * 归一化 HTTP 200 体内嵌错误。MiniMax base_resp 与 OpenAI/Z.AI chunk.error 的
 * 数字码属于不同厂商码表，必须先按错误载体分流，再精确匹配，避免 1002 这类撞码。
 */
function classifyInlineBodyError(rawError: unknown, source: InlineErrorSource): InlineErrorClassification {
  const rec = isRecord(rawError) ? rawError : null
  const errMsg =
    typeof rawError === 'string'
      ? rawError
      : String(rec?.message ?? rec?.status_msg ?? JSON.stringify(rawError))
  const rawCode = rec?.code ?? rec?.status_code ?? rec?.status
  const numericCode = typeof rawCode === 'number'
    ? rawCode
    : typeof rawCode === 'string' && /^\d+$/.test(rawCode.trim())
      ? Number(rawCode.trim())
      : undefined
  const typeText = typeof rec?.type === 'string' ? rec.type : ''
  const codeText = rawCode !== undefined && rawCode !== null ? String(rawCode) : ''
  const signal = `${typeText} ${codeText} ${errMsg}`

  // 内嵌业务码不是 HTTP 状态码；context overflow 只按错误文本识别，不能把业务码当 HTTP 状态门控。
  if (isContextOverflowError(400, errMsg)) {
    return { kind: 'context_overflow', rawError: errMsg }
  }

  if (source === 'minimax_base_resp') {
    const minimax = classifyMiniMaxBaseResp(numericCode, errMsg)
    if (minimax) return minimax
  }

  if (
    numericCode === 401 ||
    numericCode === 403 ||
    /authentication_error|invalid_api_key|unauthorized|permission_error|forbidden/i.test(signal)
  ) {
    return inlineFailure('auth', false, errMsg)
  }
  if (
    numericCode === 402 ||
    numericCode === 1113 ||
    /insufficient_balance|insufficient_quota|billing|payment_required|balance.*not enough/i.test(signal)
  ) {
    return inlineFailure('provider_billing', false, errMsg)
  }
  if (
    numericCode === 429 ||
    numericCode === 1302 ||
    /rate_limit|too_many_requests|throttl/i.test(signal)
  ) {
    return inlineFailure('rate_limit', true, errMsg)
  }
  if (
    numericCode === 400 ||
    numericCode === 404 ||
    numericCode === 422 ||
    numericCode === 1214 ||
    /invalid_request|invalid_params|bad_request|invalid_argument|model_not_found|not_found_error|unprocessable/i.test(signal)
  ) {
    return inlineFailure('unknown', false, errMsg)
  }
  return inlineFailure('provider_unavailable', true, errMsg)
}

/** 尝试从 HTTP 200 非 SSE JSON 响应体中提取业务错误对象（兼容 OpenAI error 与 MiniMax base_resp）。 */
function extractNonSseJsonError(rawText: string): { error: unknown; source: InlineErrorSource } | null {
  const trimmed = rawText.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isRecord(parsed)) return null
    if (parsed.error) return { error: parsed.error, source: 'openai_error' }
    if (isRecord(parsed.base_resp) && typeof parsed.base_resp.status_code === 'number' && parsed.base_resp.status_code !== 0) {
      return { error: parsed.base_resp, source: 'minimax_base_resp' }
    }
  } catch {
    return null
  }
  return null
}

export class OpenAICompatibleModelClient implements ModelClient {
  private config: ModelClientConfig
  /**
   * 当前有效缓存档案（含 reasoningReplay / promptCacheKey / marker）。
   * 在构造 / updateConfig / setCacheStrategy 时解析并缓存，请求路径不重算。
   */
  private cacheProfile: CacheProfile
  /** 网关不兼容后禁用的能力；仅内存态，不跨进程持久化 */
  private disabledCapabilities = new Set<DowngradeCapability>()
  /**
   * 观测到的 reasoning 字段名（仅 cacheProfile.reasoningWireObservable=true 时生效）。
   * 初始取 reasoningWire；每次响应观测到实际字段后覆盖（后写覆盖先写）。
   * 不写回静态 cacheProfile 表。
   */
  private observedReasoningField: ObservedReasoningField | undefined
  /** 进程级传输实现；构造时固定，切换模型配置不影响出网路径 */
  private readonly fetchImpl: TransportFetchImpl | undefined

  constructor(config: ModelClientConfig, transport?: ModelClientTransport) {
    this.config = config
    this.fetchImpl = transport?.fetchImpl
    this.cacheProfile = this.resolveProfile(config)
    this.initObservedReasoningField()
  }

  updateConfig(config: ModelClientConfig): void {
    const targetChanged =
      normalizeOpenAIBaseUrl(config.baseUrl) !== normalizeOpenAIBaseUrl(this.config.baseUrl) ||
      config.modelId.trim() !== this.config.modelId.trim()
    this.config = config
    this.cacheProfile = this.resolveProfile(config)
    this.initObservedReasoningField()
    if (targetChanged) {
      // 切换服务商或模型后不复用旧目标的能力降级结论；在途请求持有的旧引用不受影响。
      this.disabledCapabilities = new Set<DowngradeCapability>()
    }
  }

  /**
   * 兼容旧 API：显式覆盖 marker，并同步完整 profile。
   * - 'anthropic' → anthropic 档案
   * - 'auto' → 按 URL/modelId 自然归属（不是钉死 generic）；若自然归属带 cache_control 则压成 none
   */
  setCacheStrategy(strategy: CacheStrategy): void {
    this.cacheProfile = resolveCacheProfile(this.config.baseUrl, this.config.modelId, {
      cacheProfile: this.config.cacheProfile,
      cacheStrategy: strategy
    })
  }

  /** 当前 marker（供 applyCacheMarkers）；与 cacheProfile 同步 */
  private get cacheMarker(): CacheMarker {
    return this.cacheProfile.marker
  }
  /** 按当前配置解析完整 CacheProfile（判定集中在 cacheProfile.ts） */
  private resolveProfile(config: ModelClientConfig): CacheProfile {
    return resolveCacheProfile(config.baseUrl, config.modelId, {
      cacheProfile: config.cacheProfile,
      cacheStrategy: config.cacheStrategy
    })
  }

  /** 请求参数与 route identity 必须使用同一份有效强度，避免无效档位制造假路由差异。 */
  private effectiveReasoningEffort(options?: ChatOptions): ReasoningEffort {
    return resolveRequestReasoningEffort(
      this.config.modelId,
      this.config.reasoningEffort,
      options?.reasoningEffort,
      this.config.baseUrl
    )
  }

  /**
   * 初始化观测字段：仅当档案标记 reasoningWireObservable 时启用观测，
   * 初始值取静态 reasoningWire（限定为 reasoning_content / reasoning 两类载体）。
   */
  private initObservedReasoningField(): void {
    if (!this.cacheProfile.reasoningWireObservable) {
      this.observedReasoningField = undefined
      return
    }
    this.observedReasoningField =
      this.cacheProfile.reasoningWire === 'reasoning' ? 'reasoning' : 'reasoning_content'
  }

  /**
   * 回放历史 reasoning 时实际写入的字段名。
   * 可观测档案：用观测值（响应决定），覆盖静态初始；
   * 不可观测档案：用静态 reasoningWire。
   * think-tag 载体不走本方法（直接注回 content）。
   */
  private effectiveReasoningWireField(): 'reasoning_content' | 'reasoning' {
    return this.observedReasoningField ?? 'reasoning_content'
  }

  /** 测试/诊断：当前已禁用的能力集合 */
  getDisabledCapabilities(): ReadonlySet<DowngradeCapability> {
    return this.disabledCapabilities
  }

  private buildRequestBody(messages: ChatMessage[], tools?: ToolDefinition[], options?: ChatOptions): Record<string, unknown> {
    const requestDisabled = this.disabledCapabilities
    // 默认过滤 internal 消息，避免把运行时临时提示暴露给普通对话；
    // 只有像 compaction 这样的受控内部调用，才会显式放行 internal 正文。
    const selectedMessages = options?.includeInternalMessages
      ? messages
      : messages.filter(m => !m.internal)
    // 发送前强制工具调用配对不变量：丢弃孤立 tool、剥离缺响应的 tool_calls。
    // OpenAI 严格后端（DeepSeek 等）要求每个 tool 消息都有前置配对的 assistant.tool_calls，
    // 否则报 400。共享历史可能因 abort 残留、压缩边界、跨 provider 切换产生孤立消息，
    // 这里统一规整以覆盖所有来源。详见 sanitizeToolMessages 注释。
    const pairedMessages = sanitizeToolMessages(projectTerminalErrorNotices(selectedMessages))
    // 按当前模型视觉能力投影：非视觉剥离 image_url；MiMo 等把 tool 多模态提升为后续 user。
    // 只改 API 字节流，不碰 SessionStore——换视觉模型后历史图可恢复。
    const supportsVision = resolveSupportsVision(this.config.modelId, this.config.supportsVision)
    const projectedMessages = projectMessagesForVision(pairedMessages, {
      supportsVision,
      modelId: this.config.modelId,
      baseUrl: this.config.baseUrl
    })
    const requestTools = tools?.length ? tools : undefined
    const reasoningEffort = this.effectiveReasoningEffort(options)
    let replay = this.cacheProfile.reasoningReplay
    if (replay === 'all-history-with-tools') {
      replay = requestTools && reasoningEffort !== 'none' ? 'all-history' : 'none'
    }
    const apiMessages = projectedMessages.map(m => this.toApiMessage(m, requestDisabled, replay))
    const markedMessages = applyCacheMarkers(apiMessages, this.cacheMarker)
      .map(msg => this.stripInternalMarker(msg))

    const body: Record<string, unknown> = {
      model: this.config.modelId,
      messages: markedMessages,
      stream: true,
      stream_options: { include_usage: true }
    }
    if (options?.maxOutputTokens !== undefined) {
      if (!Number.isSafeInteger(options.maxOutputTokens) || options.maxOutputTokens <= 0) throw new Error('Invalid maxOutputTokens')
      body.max_tokens = options.maxOutputTokens
    }

    // 思考参数：GLM 在 auto 时也注入保留式思考；能力降级后再剥离 clear_thinking。
    // 请求级覆盖（会话思考强度覆盖）优先于 client config 的模型默认值。
    const reasoningParams = buildReasoningParams(
      this.config.modelId,
      this.config.baseUrl,
      reasoningEffort
    )
    if (reasoningParams) {
      Object.assign(body, this.applyThinkingCapabilityFilter({ ...reasoningParams }, requestDisabled))
    }

    if (requestTools) {
      const rawTools = requestTools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters
        }
      }))
      const anchorIndex = requestTools.findIndex(tool => tool.cacheAnchor === true)
      body.tools = applyToolCacheMarker(
        rawTools,
        this.cacheMarker,
        anchorIndex >= 0 ? anchorIndex : undefined
      )
    }

    // 白名单：仅 kimi/openai（promptCacheKey==='session'）且 options 有 key、且未禁用时注入
    const canInjectPromptCacheKey =
      this.cacheProfile.promptCacheKey === 'session' &&
      !!options?.promptCacheKey &&
      !requestDisabled.has('prompt_cache_key')
    if (canInjectPromptCacheKey) {
      body.prompt_cache_key = options!.promptCacheKey
    }

    return body
  }

  private resolveActualRoute(options: ChatOptions | undefined, body: Record<string, unknown>) {
    const requestedEffort = this.effectiveReasoningEffort(options)
    const downgradedToAuto =
      requestedEffort !== 'auto' &&
      !('reasoning_effort' in body) &&
      !('thinking' in body) &&
      (this.disabledCapabilities.has('reasoning_effort') || this.disabledCapabilities.has('thinking'))
    return resolveRouteIdentity({
      ...this.config,
      reasoningEffort: downgradedToAuto ? 'auto' : requestedEffort,
      cacheProfile: this.cacheProfile.id
    })
  }

  measureRequest(messages: ChatMessage[], tools?: ToolDefinition[], options?: ChatOptions): RequestBudgetMeasurement {
    const body = this.buildRequestBody(messages, tools, options)
    const route = this.resolveActualRoute(options, body)
    return measureRequestBudget(body, route.routeId, resolveContextWindow(this.config.modelId, this.config.contextWindow), undefined, this.cacheProfile)
  }

  async *chat(
    messages: ChatMessage[],
    tools?: ToolDefinition[],
    options?: ChatOptions
  ): AsyncIterable<ChatEvent> {
    // baseUrl 规范化为 API 根地址（自动剥离误粘贴的 /chat/completions 或 /models）
    const url = `${normalizeOpenAIBaseUrl(this.config.baseUrl)}/chat/completions`

    // 网关级禁用能力（直接读实例态）：同一网关对所有请求行为一致，
    // 并发 turn 共享同一底层 client 时共享同一份降级记忆是正确语义。
    const requestDisabled = this.disabledCapabilities

    const body = this.buildRequestBody(messages, tools, options)

    // 同一请求内 wire 字符串与逐消息 JSON 只算一次，指纹 / 度量 / 发送线共用；
    // body 被能力剥离或 reasoning 字段切换改写后必须整体废弃（见各变异点）。
    const serializationMemo: RequestSerializationMemo = {}
    const invalidateSerialization = (): void => {
      resetRequestSerializationMemo(serializationMemo)
    }

    // 最终 body 就绪后计算语义快照（降级重试若剥离字段会在成功/失败出口再算）
    const currentRoute = () => {
      const requestedEffort = this.effectiveReasoningEffort(options)
      const downgradedToAuto =
        requestedEffort !== 'auto' &&
        !('reasoning_effort' in body) &&
        !('thinking' in body) &&
        (requestDisabled.has('reasoning_effort') || requestDisabled.has('thinking'))
      return resolveRouteIdentity({
        ...this.config,
        reasoningEffort: downgradedToAuto ? 'auto' : requestedEffort,
        cacheProfile: this.cacheProfile.id
      })
    }
    const snapshotEvent = (): ChatEvent => ({
      type: 'wire_snapshot',
      snapshot: computeWireSnapshot(
        body,
        this.cacheProfile,
        serializationMemo.bodyJson ?? JSON.stringify(body),
        serializationMemo
      ),
      source: { logicalRequestId, physicalAttemptId, routeId: currentRoute().routeId, purpose }
    })

    const logicalRequestId = options?.observation?.logicalRequestId ?? randomUUID()
    const purpose = options?.purpose ?? 'main'
    let dispatchIndexWithinCall = 0
    let physicalAttemptId = ''
    let observedAttempt: Awaited<ReturnType<typeof transportFetch>>['attempt'] | undefined
    let observedSnapshot: ReturnType<typeof computeWireSnapshot> | undefined
    let observedResponse: Response | undefined
    let rawUsage: Record<string, unknown> | null = null
    let downgrade: DowngradeCapability | null = null
    let dispatchDenied: string | undefined
    const transportErrorEvent = (err: unknown): ChatEvent =>
      dispatchDenied
        ? { type: 'error', error: dispatchDenied, failure: { kind: 'unknown', message: dispatchDenied, retryable: false } }
        : transportErrorToChatEvent(err, {
            headersReceived: (observedAttempt?.getTiming().headersAt ?? null) !== null
          })
    const reportAttempt = (): void => {
      if (!observedAttempt || !observedSnapshot) return
      const timing = observedAttempt.getTiming()
      const activeRoute = currentRoute()
      const source = { logicalRequestId, physicalAttemptId, routeId: activeRoute.routeId, purpose }
      const usage = normalizeUsage(rawUsage)
      metricTransportAttempt({
        ...toTransportAttemptMetric({
          physicalAttemptId, dispatchIndexWithinCall, purpose, route: activeRoute,
          outcome: observedAttempt.getOutcome() ?? 'abandoned',
          timing, durations: deriveTransportDurations(timing),
          wireBodyHash: observedSnapshot.rawBodyHash,
          wireBodyBytes: observedSnapshot.rawBodyBytes,
          canonicalBodyHash: observedSnapshot.exactBodyHash,
          downgrade,
          providerRequestId: observedResponse?.headers.get('x-request-id') ?? null,
          usageReport: usage ? 'reported' : 'missing'
        }, { logicalRequestId }),
        runId: options?.observation?.runId ?? undefined,
        sessionId: options?.observation?.sessionId ?? undefined
      })
      metricUsageReport({ ...toUsageReportMetric(usage, source), physicalAttemptId })
      observedAttempt = undefined
    }

    let response: Response
    let attempt: Awaited<ReturnType<typeof transportFetch>>['attempt']
    const doFetch = async (): Promise<{
      response: Response
      attempt: Awaited<ReturnType<typeof transportFetch>>['attempt']
    }> => {
      if (options?.abortSignal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      dispatchDenied = options?.beforeDispatch?.()
      if (dispatchDenied) throw new Error(dispatchDenied)
      reportAttempt()
      dispatchIndexWithinCall++
      physicalAttemptId = randomUUID()
      rawUsage = null
      observedResponse = undefined
      const activeRoute = currentRoute()
      const wireBody = serializationMemo.bodyJson ?? JSON.stringify(body)
      if (serializationMemo.bodyJson === undefined) serializationMemo.bodyJson = wireBody
      observedSnapshot = computeWireSnapshot(body, this.cacheProfile, wireBody, serializationMemo)
      recordMetric('transport.dispatch', { dispatchIndexWithinCall, wireBodyBytes: observedSnapshot.rawBodyBytes }, {
        id: logicalRequestId,
        tags: { physicalAttemptId, routeId: activeRoute.routeId, purpose,
          runId: options?.observation?.runId ?? 'unavailable', sessionId: options?.observation?.sessionId ?? 'unavailable',
          wireBodyHash: observedSnapshot.rawBodyHash, canonicalBodyHash: observedSnapshot.exactBodyHash }
      })
      dumpWireBody(wireBody)
      const result = await transportFetch({
        url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.config.apiKey}`
        },
        body: wireBody,
        userSignal: options?.abortSignal,
        timeouts: options?.transportTimeouts,
        fetchImpl: this.fetchImpl,
        onAttempt: value => { observedAttempt = value }
      })
      observedResponse = result.response
      return result
    }

    try {
    try {
      const result = await doFetch()
      response = result.response
      attempt = result.attempt
    } catch (err) {
      if (!dispatchDenied) yield snapshotEvent()
      yield transportErrorEvent(err)
      return
    }

    if (!response.ok) {
      const text = await readErrorResponseBody(response, attempt, options?.transportTimeouts)
      const downgradeCap =
        response.status === 400 ? detectDowngradeCapability(text, body) : null

      if (downgradeCap && !requestDisabled.has(downgradeCap)) {
        reportAttempt()
        downgrade = downgradeCap
        // 可观测档案的 reasoning_content 400：先尝试切换到另一个字段变体，仍失败才降级剥离。
        // 切换而非直接剥离，避免在 provider 其实支持 reasoning（仅字段名不同）时丢失思考链回放。
        const triedFieldSwitch =
          downgradeCap === 'reasoning_content' &&
          this.cacheProfile.reasoningWireObservable &&
          this.trySwitchReasoningField(body, text)
        if (triedFieldSwitch) {
          // body 已改写：序列化缓存作废，重试时重算
          invalidateSerialization()
          // 已把 body 中的 reasoning_content 换成 reasoning（或反向），重新请求
          try {
            const retry = await doFetch()
            response = retry.response
            attempt = retry.attempt
          } catch (err) {
            if (!dispatchDenied) yield snapshotEvent()
            yield transportErrorEvent(err)
            return
          }
          if (response.ok) {
            // 切换成功：response/attempt 已就绪，落入下方公共成功路径（snapshot + message_start）
          } else {
            const retryText = await readErrorResponseBody(
              response,
              attempt,
              options?.transportTimeouts
            )
            // 切换后仍失败 → 降级剥离 reasoning 作为最后手段（计划：仍失败才降级剥离）。
            // 记录到网关级记忆后剥离并重试一次；若剥离重试仍失败则终态 error。
            requestDisabled.add('reasoning_content')
            yield { type: 'capability_downgrade', capability: 'reasoning_content', detail: retryText }
            applyCapabilityStripToBody(body, 'reasoning_content')
            invalidateSerialization()
            try {
              const stripRetry = await doFetch()
              response = stripRetry.response
              attempt = stripRetry.attempt
            } catch (err) {
              if (!dispatchDenied) yield snapshotEvent()
              yield transportErrorEvent(err)
              return
            }
            if (!response.ok) {
              const stripText = await readErrorResponseBody(
                response,
                attempt,
                options?.transportTimeouts
              )
              yield snapshotEvent()
              const failure = httpStatusToFailure(response.status, stripText, response.headers)
              yield { type: 'error', error: failure.message, failure }
              return
            }
            // 剥离重试成功：落入下方公共成功路径
          }
        } else {
          // 记录到网关级记忆：后续所有请求不再发送该参数，避免重复 400。
          // 同一底层 client 的并发 turn 共享此记忆（同一网关行为一致）。
          requestDisabled.add(downgradeCap)
          yield {
            type: 'capability_downgrade',
            capability: downgradeCap,
            detail: text
          }
          applyCapabilityStripToBody(body, downgradeCap)
          invalidateSerialization()
          try {
            const retry = await doFetch()
            response = retry.response
            attempt = retry.attempt
          } catch (err) {
            if (!dispatchDenied) yield snapshotEvent()
            yield transportErrorEvent(err)
            return
          }
          if (!response.ok) {
            const retryText = await readErrorResponseBody(
              response,
              attempt,
              options?.transportTimeouts
            )
            yield snapshotEvent()
            if (response.status === 400 && isContextOverflowError(400, retryText)) {
              yield { type: 'context_overflow', rawError: retryText }
            } else {
              const failure = httpStatusToFailure(response.status, retryText, response.headers)
              yield { type: 'error', error: failure.message, failure }
            }
            return
          }
          // 降级重试成功：继续走下方流式解析
        }
      } else if (response.status === 400 && isContextOverflowError(400, text)) {
        yield snapshotEvent()
        yield { type: 'context_overflow', rawError: text }
        return
      } else {
        yield snapshotEvent()
        const failure = httpStatusToFailure(response.status, text, response.headers)
        yield { type: 'error', error: failure.message, failure }
        return
      }
    }

    // 成功路径：在流开始前上报最终 body 指纹
    yield snapshotEvent()
    yield { type: 'message_start' }

    // 流式 think 标签解析状态机（处理 content 中的 <think>...</think> 标签）
    const thinkTagParser = new ThinkTagParser()

    // 累积 tool_calls，SSE 每个 chunk 可能只包含部分信息
    const pendingToolCalls = new Map<number, { id: string; name: string; arguments: string }>()
    let finishReason = ''
    let sawDone = false
    /** 末尾 usage chunk 的原始数据（stream_options.include_usage=true 时由服务端发送） */

    const bodyStream = response.body
    if (!bodyStream) {
      yield { type: 'error', error: formatTransportError('http_fatal', '响应体为空') }
      attempt.dispose()
      return
    }

    // TransportBodyReader：仅语义事件续期，SSE keepalive 不能掩盖模型卡死。
    const bodyReader = new TransportBodyReader(bodyStream, {
      userSignal: options?.abortSignal,
      timeouts: options?.transportTimeouts,
      attempt
    })
    const decoder = new TextDecoder()
    const responseContentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
    const isSseContentType = responseContentType === '' || responseContentType === 'text/event-stream'
    let buffer = ''
    let sawAnySseData = false
    let nonSsePreview = ''
    const MAX_NON_SSE_PREVIEW_CHARS = 4096

    try {
      let eof = false
      while (!eof) {
        if (options?.abortSignal?.aborted) {
          break
        }

        let readResult: { done: boolean; value?: Uint8Array }
        try {
          readResult = await bodyReader.read()
        } catch (err) {
          yield transportErrorEvent(err)
          return
        }
        let lines: string[]
        if (readResult.done) {
          eof = true
          buffer += decoder.decode()
          lines = buffer.length > 0 ? buffer.split('\n') : []
          buffer = ''
        } else {
          const value = readResult.value
          if (!value) continue
          buffer += decoder.decode(value, { stream: true })
          lines = buffer.split('\n')
          // 保留最后一行（可能不完整）
          buffer = lines.pop() ?? ''
        }

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed) continue
          const sseData = parseSseDataPayload(line)
          if (sseData === null) {
            // text/event-stream 下的注释/心跳/控制行（: keepalive、event: 等）属于合法 SSE 帧，不得误判为非 SSE 响应
            if (
              !sawAnySseData &&
              !(isSseContentType && isSseFramingLine(trimmed)) &&
              nonSsePreview.length < MAX_NON_SSE_PREVIEW_CHARS
            ) {
              nonSsePreview += `${trimmed}\n`
            }
            continue
          }
          sawAnySseData = true
          if (sseData.trim() === '[DONE]') {
            sawDone = true
            bodyReader.markSemanticEvent()
            continue
          }

          try {
            const chunk = JSON.parse(sseData)
            const choice = chunk.choices?.[0]
            const delta = choice?.delta
            const contentDelta = extractDeltaTextContent(delta?.content)
            const hasBaseRespError =
              isRecord(chunk.base_resp) &&
              typeof chunk.base_resp.status_code === 'number' &&
              chunk.base_resp.status_code !== 0
            // 只允许模型可观察的实际进展续期；usage/role/ping 等元数据不算。
            if (
              chunk.error ||
              hasBaseRespError ||
              choice?.finish_reason ||
              contentDelta ||
              delta?.reasoning_content ||
              delta?.reasoning ||
              (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0)
            ) {
              bodyReader.markSemanticEvent()
            }

            // SSE 内嵌错误（OpenAI error / MiniMax base_resp）：按真实错误语义分类，
            // 明确的参数/鉴权/计费错误立即终止，不再按瞬态错误重试 10 次。
            if ((chunk.error || hasBaseRespError) && !choice) {
              const classified = hasBaseRespError
                ? classifyInlineBodyError(chunk.base_resp, 'minimax_base_resp')
                : classifyInlineBodyError(chunk.error, 'openai_error')
              if (classified.kind === 'context_overflow') {
                yield { type: 'context_overflow', rawError: classified.rawError }
                return
              }
              yield { type: 'error', error: classified.error, failure: classified.failure }
              // 体内嵌业务错误已经是本次 attempt 的终态；继续读到 EOF 只会再制造一次断流错误。
              return
            }

            // 末尾 usage chunk：无 choices 但有 usage 字段
            if (chunk.usage) {
              rawUsage = normalizeRawUsageDetails(chunk.usage as Record<string, unknown>)
            }

            if (!choice) continue

            // 协议观测：记录本轮响应实际使用的 reasoning 字段名（覆盖式，后写覆盖先写）
            if (this.cacheProfile.reasoningWireObservable) {
              const observed = observeReasoningField(delta) ?? observeReasoningField(choice?.message)
              if (observed) this.observedReasoningField = observed
            }

            finishReason = choice.finish_reason ?? finishReason

            // 思考/推理内容增量。reasoning 字段名由观测决定（reasoning_content / reasoning 变体）。
            const reasoningDelta =
              typeof delta?.reasoning_content === 'string'
                ? delta.reasoning_content
                : typeof delta?.reasoning === 'string'
                  ? delta.reasoning
                  : undefined
            if (reasoningDelta) {
              yield { type: 'thinking_delta', delta: reasoningDelta }
            }

            // 文本增量（支持字符串与分段数组，经过 think 标签状态机处理）
            if (contentDelta) {
              for (const seg of thinkTagParser.feed(contentDelta)) {
                yield {
                  type: seg.type === 'thinking' ? 'thinking_delta' : 'text_delta',
                  delta: seg.content
                }
              }
            }

            // 工具调用增量
            const toolCallDeltas: unknown = delta?.tool_calls
            if (toolCallDeltas != null) {
              if (!Array.isArray(toolCallDeltas)) {
                yield toolCallProtocolError('tool_calls 必须是数组')
                return
              }
              for (const rawToolCall of toolCallDeltas) {
                const tc: unknown = rawToolCall
                if (!isRecord(tc) || (tc.function != null && !isRecord(tc.function))) {
                  yield toolCallProtocolError('工具分片及 function 必须是对象')
                  return
                }
                const idx = tc.index ?? 0
                const fn = isRecord(tc.function) ? tc.function : {}
                if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 ||
                    (tc.id != null && typeof tc.id !== 'string') ||
                    (fn.name != null && typeof fn.name !== 'string') ||
                    (fn.arguments != null && typeof fn.arguments !== 'string')) {
                  yield toolCallProtocolError('工具分片的 index、id、name 或 arguments 类型无效')
                  return
                }
                const id = typeof tc.id === 'string' ? tc.id : ''
                const name = typeof fn.name === 'string' ? fn.name : ''
                const args = typeof fn.arguments === 'string' ? fn.arguments : ''
                let pending = pendingToolCalls.get(idx)
                if (!pending) {
                  pending = { id: '', name: '', arguments: '' }
                  pendingToolCalls.set(idx, pending)
                }
                if (id && pending.id && id !== pending.id) {
                  yield toolCallProtocolError(`index=${idx} 的工具调用 id 在流中发生冲突`)
                  return
                }
                const started = Boolean(pending.id)
                if (id) pending.id = id
                // 仅把已声明工具的重复完整名称当元数据；同文名称片段仍按增量拼接。
                const repeatedName = name === pending.name && tools?.some(tool => tool.name === name)
                if (name && !repeatedName) pending.name += name
                pending.arguments += args

                if (!started && pending.id) {
                  yield {
                    type: 'tool_call_start',
                    toolCallId: pending.id,
                    toolName: pending.name,
                    index: idx
                  }
                  if (pending.arguments) {
                    yield {
                      type: 'tool_call_delta',
                      toolCallId: pending.id,
                      argumentsDelta: pending.arguments
                    }
                  }
                } else if (started && args) {
                  yield {
                    type: 'tool_call_delta',
                    toolCallId: pending.id,
                    argumentsDelta: args
                  }
                }
              }
            }
          } catch {
            // 解析失败的 chunk 静默跳过
          }
        }
      }
    } finally {
      bodyReader.release()
    }

    // 如果因为 abort 而退出流读取，发射取消事件而非正常结束
    if (options?.abortSignal?.aborted) {
      yield { type: 'cancelled' }
      return
    }
    if (!sawAnySseData) {
      const trailing = nonSsePreview.trim()
      const inlineError = extractNonSseJsonError(trailing)
      if (inlineError) {
        const classified = classifyInlineBodyError(inlineError.error, inlineError.source)
        if (classified.kind === 'context_overflow') {
          yield { type: 'context_overflow', rawError: classified.rawError }
        } else {
          yield { type: 'error', error: classified.error, failure: classified.failure }
        }
        return
      }
      if (trailing.length > 0 || (responseContentType && responseContentType !== 'text/event-stream')) {
        const summary = summarizeNonSseBody(trailing)
        const typeLabel = responseContentType || 'unknown'
        const detail = summary
          ? `服务端返回非 SSE 响应（${typeLabel}）：${summary}`
          : `服务端返回非 SSE 响应（${typeLabel}）`
        const message = formatTransportError('http_fatal', detail)
        yield {
          type: 'error',
          error: message,
          failure: { kind: 'unknown', retryable: false, message }
        }
        return
      }
    }
    if ((!finishReason && !sawDone) || (pendingToolCalls.size > 0 && !finishReason)) {
      yield transportErrorEvent(new Error('network_reset: SSE ended before model completion'))
      return
    }

    // 冲刷 think 标签状态机残留内容
    for (const seg of thinkTagParser.flush()) {
      yield {
        type: seg.type === 'thinking' ? 'thinking_delta' : 'text_delta',
        delta: seg.content
      }
    }

    // 整批身份校验完成后才交付可执行调用，避免残缺响应被回灌给模型反复空转。
    const toolCallIds = new Set<string>()
    for (const [idx, tc] of pendingToolCalls) {
      if (!tc.id.trim() || !tc.name.trim() || toolCallIds.has(tc.id)) {
        yield toolCallProtocolError(`index=${idx} 的工具调用缺少 id/名称，或 id 重复`)
        return
      }
      toolCallIds.add(tc.id)
    }

    // 发射完整的 tool_call 事件
    for (const [, tc] of pendingToolCalls) {
      yield {
        type: 'tool_call',
        toolCall: {
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments
        }
      }
    }

    // 发射归一化的 token 用量（在 message_end 之前，确保下游能关联到本轮）
    if (rawUsage) {
      const usage = normalizeUsage(rawUsage)
      if (usage) {
        const activeRoute = currentRoute()
        yield { type: 'usage', usage, requestBudget: measureRequestBudget(body, activeRoute.routeId, resolveContextWindow(this.config.modelId, this.config.contextWindow), serializationMemo, this.cacheProfile), source: { logicalRequestId, physicalAttemptId, routeId: activeRoute.routeId, purpose } }
      }
    }

    yield { type: 'message_end', finishReason: finishReason || 'stop' }
    } catch (error) {
      yield transportErrorEvent(error)
    } finally {
      if (observedAttempt && !observedAttempt.getOutcome()) {
        observedAttempt.abort()
        void observedResponse?.body?.cancel().catch(() => {})
        observedAttempt.settle(options?.abortSignal?.aborted ? 'cancelled' : 'abandoned')
        observedAttempt.dispose()
      }
      reportAttempt()
    }
  }

  /**
   * 将内部消息格式转为 API 请求格式。
   *
   * internal 元数据供本地缓存标记使用，发送前统一剥离。
   *
   * reasoning 回放按 cacheProfile.reasoningReplay 白名单输出，并做来源门控：
   * - tool-call-history：仅含 tool_calls 的 assistant
   * - all-history（kimi / glm / minimax）：全部有 reasoningContent 的 assistant
   * - none：绝不输出（即使 ChatMessage 上有值）
   * - 跨档案：不输出
   *
   * 回放载体由 cacheProfile.reasoningWire 决定：
   * - 'reasoning_content'：独立字段（已被网关禁用时不输出）
   * - 'think-tag'：注回 content 开头的 <think>…</think>，还原模型原始输出格式
   */
  private toApiMessage(
    msg: ChatMessage,
    disabled: Set<DowngradeCapability>,
    replay: Exclude<CacheProfile['reasoningReplay'], 'all-history-with-tools'>
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {
      role: msg.role,
      content: msg.content
    }

    if (msg.internal === true) {
      result.internal = true
    }
    if (msg.skipCacheMarker === true) {
      result.skipCacheMarker = true
    }

    if (msg.toolCalls && msg.toolCalls.length > 0) {
      result.tool_calls = msg.toolCalls.map(tc => ({
        id: tc.id,
        type: 'function',
        function: {
          name: tc.name,
          arguments: tc.arguments
        }
      }))
    }

    if (msg.toolCallId) {
      result.tool_call_id = msg.toolCallId
    }

    // 仅 assistant 消息可回放 reasoning；按 profile 白名单 + 来源门控决定是否输出
    if (
      msg.role === 'assistant' &&
      msg.reasoningContent !== undefined &&
      isReasoningSourceCompatible(msg.reasoningProviderId, this.cacheProfile.id)
    ) {
      const shouldReplay =
        replay === 'all-history' ||
        (replay === 'tool-call-history' && !!msg.toolCalls && msg.toolCalls.length > 0)
      // reasoningReplay === 'none'：剥离，不写任何载体
      if (shouldReplay) {
        if (this.cacheProfile.reasoningWire === 'think-tag') {
          // ThinkTagParser 流式解析时剥离了标签，这里逆向还原为模型原始 content 格式
          if (typeof result.content === 'string') {
            result.content = `<think>${msg.reasoningContent}</think>${result.content}`
          }
        } else if (!disabled.has('reasoning_content')) {
          // 载体字段名：可观测档案用观测值（响应决定），否则用静态 reasoningWire。
          // 空串 reasoning 直接写入：JSON.stringify 天然保留空字符串字段，
          // 无需哨兵占位（Nova 的出站序列化路径不会丢弃空串）。
          result[this.effectiveReasoningWireField()] = msg.reasoningContent
        }
      }
    }

    return result
  }

  /** 在真正发请求前剥离 internal / skipCacheMarker / origin 等本地标记，避免污染 API 消息字节。 */
  private stripInternalMarker(msg: Record<string, unknown>): Record<string, unknown> {
    const { internal: _internal, skipCacheMarker: _skip, origin: _origin, ...rest } = msg
    if (!('internal' in msg) && !('skipCacheMarker' in msg) && !('origin' in msg)) {
      return msg
    }
    return rest
  }

  /**
   * 可观测档案的 reasoning 400 降级前置：把 body 中所有消息的 reasoning_content 键
   * 换成 reasoning 变体，并把观测态切到 reasoning。
   * 仅当 body 确实含 reasoning_content 键时返回 true（表示已就地改写，调用方应重新请求）。
   * 失败（body 无该键 / 非数组）返回 false，调用方回退到剥离降级。
   */
  private trySwitchReasoningField(body: Record<string, unknown>, _errorText: string): boolean {
    const messages = body.messages
    if (!Array.isArray(messages)) return false
    const hasKey = messages.some(
      m => m && typeof m === 'object' && 'reasoning_content' in (m as Record<string, unknown>)
    )
    if (!hasKey) return false
    body.messages = messages.map(m => {
      if (!m || typeof m !== 'object') return m
      const { reasoning_content: rc, ...rest } = m as Record<string, unknown>
      if (rc === undefined) return m
      return { ...rest, reasoning: rc }
    })
    this.observedReasoningField = 'reasoning'
    return true
  }
  /** 按本轮禁用标志过滤思考/推理注入参数 */
  private applyThinkingCapabilityFilter(
    params: Record<string, unknown>,
    disabled: Set<DowngradeCapability>
  ): Record<string, unknown> {
    const next: Record<string, unknown> = { ...params }
    if (disabled.has('reasoning_effort')) {
      delete next.reasoning_effort
    }
    if (disabled.has('thinking')) {
      delete next.thinking
    } else if (disabled.has('clear_thinking')) {
      const thinking = next.thinking
      if (thinking && typeof thinking === 'object') {
        const { clear_thinking: _c, ...restThinking } = thinking as Record<string, unknown>
        next.thinking = restThinking
      }
    }
    return next
  }
}

function isUnsupportedParameterError(errorText: string): boolean {
  return /(?:unknown|unsupported|unrecognized|invalid|unexpected|extra|disallowed|forbidden|not\s+(?:supported|allowed|permitted|recognized)|does\s+not\s+support|cannot\s+be\s+used|additional\s+properties|未支持|不支持|非法参数|无效参数)/i.test(
    errorText
  )
}

/** 从 400 错误文案识别应禁用的能力（仅当响应明确拒绝且请求体确实携带对应字段时） */
function detectDowngradeCapability(
  errorText: string,
  body: Record<string, unknown>
): DowngradeCapability | null {
  if (isContextOverflowError(400, errorText)) {
    return null
  }
  if (/prompt_cache_key/i.test(errorText) && 'prompt_cache_key' in body) {
    return 'prompt_cache_key'
  }
  if (/clear_thinking/i.test(errorText) && bodyHasClearThinking(body)) {
    return 'clear_thinking'
  }
  if (/reasoning_content/i.test(errorText) && bodyHasReasoningContent(body)) {
    return 'reasoning_content'
  }
  if (
    'reasoning_effort' in body &&
    /\breasoning_effort\b/i.test(errorText) &&
    isUnsupportedParameterError(errorText)
  ) {
    return 'reasoning_effort'
  }
  if (
    'thinking' in body &&
    /\bthinking\b/i.test(errorText) &&
    !/clear_thinking/i.test(errorText) &&
    isUnsupportedParameterError(errorText)
  ) {
    return 'thinking'
  }
  return null
}

function bodyHasClearThinking(body: Record<string, unknown>): boolean {
  const thinking = body.thinking
  return (
    !!thinking &&
    typeof thinking === 'object' &&
    'clear_thinking' in (thinking as Record<string, unknown>)
  )
}

function bodyHasReasoningContent(body: Record<string, unknown>): boolean {
  const messages = body.messages
  if (!Array.isArray(messages)) return false
  return messages.some(
    m =>
      m &&
      typeof m === 'object' &&
      'reasoning_content' in (m as Record<string, unknown>)
  )
}

/** 按能力类型就地剥离 body 中对应字段，供同请求重试 */
function applyCapabilityStripToBody(
  body: Record<string, unknown>,
  capability: DowngradeCapability
): void {
  if (capability === 'prompt_cache_key') {
    delete body.prompt_cache_key
    return
  }
  if (capability === 'clear_thinking') {
    const thinking = body.thinking
    if (thinking && typeof thinking === 'object') {
      const next = { ...(thinking as Record<string, unknown>) }
      delete next.clear_thinking
      body.thinking = next
    }
    return
  }
  if (capability === 'reasoning_effort') {
    delete body.reasoning_effort
    return
  }
  if (capability === 'thinking') {
    delete body.thinking
    return
  }
  if (capability === 'reasoning_content') {
    const messages = body.messages
    if (!Array.isArray(messages)) return
    body.messages = messages.map(m => {
      if (!m || typeof m !== 'object') return m
      const { reasoning_content: _r, ...rest } = m as Record<string, unknown>
      return rest
    })
  }
}
/**
 * 补齐 usage 的 prompt_tokens_details.cached_tokens。
 * 部分 provider（如 Kimi）在顶层返回 cached_tokens，但 prompt_tokens_details 缺失该字段，
 * 导致下游按 details 口径读取时拿不到缓存命中数。补齐后保证 NormalizedUsage 与 rawUsage 口径一致。
 * 仅在顶层有 cached_tokens 且 details 缺该字段时补齐，其余原样返回。
 */
function normalizeRawUsageDetails(raw: Record<string, unknown>): Record<string, unknown> {
  if (typeof raw.cached_tokens !== 'number') return raw
  const details =
    typeof raw.prompt_tokens_details === 'object' && raw.prompt_tokens_details !== null
      ? (raw.prompt_tokens_details as Record<string, unknown>)
      : undefined
  if (details && typeof details.cached_tokens === 'number') return raw
  return {
    ...raw,
    prompt_tokens_details: { ...(details ?? {}), cached_tokens: raw.cached_tokens }
  }
}

/**
 * 解析单行 SSE `data:` 字段：按 WHATWG EventSource 规范允许冒号后有 0 或 1 个可选空格。
 */
function parseSseDataPayload(line: string): string | null {
  const withoutCr = line.endsWith('\r') ? line.slice(0, -1) : line
  const leadingTrimmed = withoutCr.trimStart()
  if (!leadingTrimmed.startsWith('data:')) return null
  const afterColon = leadingTrimmed.slice(5)
  return afterColon.startsWith(' ') ? afterColon.slice(1) : afterColon
}

/** SSE 注释/心跳与事件控制行（`: keepalive`、`event:`、`id:`、`retry:`），在 text/event-stream 中不算非 SSE 正文。 */
function isSseFramingLine(trimmed: string): boolean {
  return trimmed.startsWith(':') || /^(?:event|id|retry):/i.test(trimmed)
}

/**
 * 从 delta.content 提取文本增量：兼容标准字符串与分段对象数组，避免数组被强转为 [object Object]。
 */
function extractDeltaTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const part of content) {
    if (typeof part === 'string') {
      text += part
    } else if (isRecord(part)) {
      if (typeof part.text === 'string') text += part.text
      else if (typeof part.content === 'string') text += part.content
    }
  }
  return text
}

/** 从非 SSE 响应体（如代理 HTML 拦截页或纯文本报错）提取简短可读摘要。 */
function summarizeNonSseBody(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(trimmed)
  const candidate = titleMatch
    ? titleMatch[1]!.replace(/\s+/g, ' ').trim()
    : trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  if (!candidate) return ''
  return candidate.length > 160 ? `${candidate.slice(0, 160)}…` : candidate
}
