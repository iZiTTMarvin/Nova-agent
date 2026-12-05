import { resolveContextWindow } from '../../shared/config/types'
import { measureRequestBudget, type RequestBudgetMeasurement } from './requestBudget'
import { resolveRouteIdentity } from './routeIdentity'
import { resolveRequestReasoningEffort } from './reasoningDialect'
/**
 * ModelClientPool — 主模型 + fallback 模型的 client 集合（PRD §5.4）
 *
 * 设计：
 * - 持有主 client 与 fallback clients 数组。
 * - 实现 ModelClient 接口，chat() 委托给当前 active client。
 * - 暴露 switchToFallback(index) / getActiveProvider() / getFallbackCount() 供 AgentLoop 在
 *   重试链耗尽后由 FallbackDecider 决定切换时调用。
 *
 * 与 AgentLoop 的协作：
 * - AgentLoop 持有 ModelClientPool 实例（替代单个 ModelClient）。
 * - chat() 流的 error 事件到达时，AgentLoop 先走 RecoveryStateMachine 重试链；
 *   重试耗尽且 FallbackDecider 判定 shouldFallback 后，调用 switchToFallback()，
 *   重置 modelErrorAttempt，对新模型重新开始重试链，再继续外层循环。
 * - 不在 pool 内部自动切换：切换决策权属于 AgentLoop（保持单一职责）。
 */
import type { ChatMessage, ChatEvent, ToolDefinition } from '../model/types'
import type { ModelClient, ChatOptions } from './ModelClient'
import type { ModelConfig } from '../../shared/config'
import { resolveCacheProfile } from './cacheProfile'
import { resolveTransportTimeouts } from './transportTimeouts'
import { getReasoningDefault } from '../../shared/config/reasoning'
import type { ModelTransportTimeouts } from './ModelTransport'
import {
  buildProviderCooldownKey,
  type ProviderAttemptPermit,
  type ProviderCircuitBreaker
} from './ProviderCircuitBreaker'
import { isTransientError } from '../agent/recovery/FallbackDecider'

function buildCircuitBlockedMessage(modelId: string, permit: ProviderAttemptPermit): string {
  const retrySec = Math.max(1, Math.ceil(permit.retryAfterMs / 1000))
  if (permit.state === 'half_open') {
    return `模型服务商 (${modelId}) 正在进行恢复探活，并发请求已暂缓，请约 ${retrySec}s 后重试`
  }
  return `模型服务商 (${modelId}) 处于故障冷却期，请约 ${retrySec}s 后重试`
}

async function* createCircuitBlockedStream(
  modelId: string,
  permit: ProviderAttemptPermit
): AsyncIterable<ChatEvent> {
  const message = buildCircuitBlockedMessage(modelId, permit)
  yield {
    type: 'error',
    error: message,
    failure: {
      kind: 'provider_unavailable',
      retryable: false,
      retryAfterMs: permit.retryAfterMs,
      message
    }
  }
}

async function* createCancelledStream(): AsyncIterable<ChatEvent> {
  yield { type: 'cancelled' }
}

/** 单个 provider 槽位：config + 已创建的 client */
interface ProviderSlot {
  config: ModelConfig
  client: ModelClient
  /** 是否是主模型（index 0） */
  isPrimary: boolean
}

/** 活跃 provider 信息（供 UI 展示与方言/缓存档案判定） */
export interface ActiveProviderInfo {
  /** 当前使用的模型 ID */
  modelId: string
  /** 当前是主模型还是第 N 个 fallback（0=主，1+=第 N fallback） */
  fallbackIndex: number
  /** baseUrl，供 UI 展示来源 */
  baseUrl: string
  /** 用户配置的工具调用方言覆盖（'auto' 或未设置时走自动判定） */
  toolDialect?: ModelConfig['toolDialect']
  /** 显式缓存档案覆盖，交给 resolveCacheProfile */
  cacheProfile?: ModelConfig['cacheProfile']
  /** 旧 cacheStrategy 兼容字段 */
  cacheStrategy?: ModelConfig['cacheStrategy']
}

export interface ModelClientPoolOptions {
  /** 主模型 client（必须） */
  primary: ModelClient
  /** 主模型配置（用于 getActiveProvider） */
  primaryConfig: ModelConfig
  /** fallback 模型配置 + 对应 client 工厂结果 */
  fallbacks?: Array<{ config: ModelConfig; client: ModelClient }>
  /** 可选服务商冷却熔断器（主进程按单例共享，跨会话/子代理避免反复撞击故障主路由） */
  circuitBreaker?: ProviderCircuitBreaker
}

export class ModelClientPool implements ModelClient {
  /** 所有 provider 槽位：index 0 是主模型，1+ 是 fallback */
  private readonly slots: ProviderSlot[] = []
  /** 当前 active 的 slot 索引 */
  private activeIndex = 0
  private readonly circuitBreaker: ProviderCircuitBreaker | null
  /** 尚未开始迭代消费的探活锁释放回调集合；迭代开始或宿主 finalize/dispose 时释放 */
  private readonly unconsumedProbeCleanups = new Set<() => void>()
  /** 手动切槽覆盖的索引；自动路由、重置或配置更新时清除 */
  private manualOverrideIndex: number | null = null

  constructor(opts: ModelClientPoolOptions) {
    this.circuitBreaker = opts.circuitBreaker ?? null
    this.slots.push({ config: opts.primaryConfig, client: opts.primary, isPrimary: true })
    if (opts.fallbacks) {
      for (const fb of opts.fallbacks) {
        this.slots.push({ config: fb.config, client: fb.client, isPrimary: false })
      }
    }
  }

  measureRequest(messages: ChatMessage[], tools?: ToolDefinition[], options?: ChatOptions): RequestBudgetMeasurement {
    const slot = this.slots[this.activeIndex]
    if (slot.client.measureRequest) return slot.client.measureRequest(messages, tools, options)
    const reasoningEffort = resolveRequestReasoningEffort(
      slot.config.modelId,
      slot.config.reasoningEffort,
      options?.reasoningEffort,
      slot.config.baseUrl
    )
    const route = resolveRouteIdentity({ ...slot.config, reasoningEffort })
    return measureRequestBudget({ model: slot.config.modelId, messages, tools }, route.routeId, resolveContextWindow(slot.config.modelId, slot.config.contextWindow))
  }

  /** 超时只在这里计算：pool 是唯一同时知道服务商档案与本次思考强度的地方 */
  private resolveTransportTimeouts(options?: ChatOptions): ModelTransportTimeouts {
    const { config } = this.slots[this.activeIndex]
    const reasoningEffort = resolveRequestReasoningEffort(
      config.modelId,
      config.reasoningEffort,
      options?.reasoningEffort,
      config.baseUrl
    )
    const profile = resolveCacheProfile(config.baseUrl, config.modelId, {
      cacheProfile: config.cacheProfile,
      cacheStrategy: config.cacheStrategy
    })
    return resolveTransportTimeouts(
      reasoningEffort === 'auto' ? getReasoningDefault(config.modelId) ?? 'auto' : reasoningEffort,
      profile.id
    )
  }

  /** 实现 ModelClient.chat：单点原子占锁（保障选槽与占锁解耦），捕获调用瞬间槽位并回写熔断健康状态 */
  chat(messages: ChatMessage[], tools?: ToolDefinition[], options?: ChatOptions): AsyncIterable<ChatEvent> {
    let selectedIndex = this.activeIndex
    let slot = this.slots[selectedIndex]
    const breaker = this.circuitBreaker
    if (!breaker) {
      const transportTimeouts = options?.transportTimeouts ?? this.resolveTransportTimeouts(options)
      return slot.client.chat(messages, tools, { ...options, transportTimeouts })
    }

    let providerKey = buildProviderCooldownKey(slot.config)
    let ownsProbe = false
    if (this.manualOverrideIndex !== selectedIndex) {
      let permit = breaker.acquireAttempt(providerKey)
      if (!permit.allowed && selectedIndex === 0 && this.slots.length > 1) {
        // 并发竞态下若主槽位探活已被他人抢占，自动顺延到第一个可获批的健康备选
        for (let i = 1; i < this.slots.length; i += 1) {
          const candidateKey = buildProviderCooldownKey(this.slots[i].config)
          const candidatePermit = breaker.acquireAttempt(candidateKey)
          if (candidatePermit.allowed) {
            selectedIndex = i
            slot = this.slots[i]
            providerKey = candidateKey
            permit = candidatePermit
            this.activeIndex = i
            break
          }
        }
      }
      if (!permit.allowed) {
        return createCircuitBlockedStream(slot.config.modelId, permit)
      }
      ownsProbe = permit.isProbe
    }

    const abortSignal = options?.abortSignal
    if (abortSignal?.aborted) {
      if (ownsProbe) breaker.releaseProbe(providerKey)
      return createCancelledStream()
    }

    let probeSettledOrReleased = !ownsProbe
    const detachAbortListener = (): void => {
      if (abortSignal && onAbortBeforeConsume) {
        abortSignal.removeEventListener('abort', onAbortBeforeConsume)
      }
    }
    const releaseProbeOnce = (): void => {
      detachAbortListener()
      this.unconsumedProbeCleanups.delete(releaseProbeOnce)
      if (!probeSettledOrReleased) {
        probeSettledOrReleased = true
        breaker.releaseProbe(providerKey)
      }
    }
    const onAbortBeforeConsume = ownsProbe ? () => { releaseProbeOnce() } : null
    if (ownsProbe) {
      this.unconsumedProbeCleanups.add(releaseProbeOnce)
      if (abortSignal && onAbortBeforeConsume) {
        abortSignal.addEventListener('abort', onAbortBeforeConsume, { once: true })
      }
    }

    const transportTimeouts = options?.transportTimeouts ?? this.resolveTransportTimeouts(options)
    let stream: AsyncIterable<ChatEvent>
    try {
      stream = slot.client.chat(messages, tools, { ...options, transportTimeouts })
    } catch (err) {
      releaseProbeOnce()
      throw err
    }

    const settleProbeOwnership = (): void => {
      detachAbortListener()
      this.unconsumedProbeCleanups.delete(releaseProbeOnce)
      probeSettledOrReleased = true
    }

    const self = this
    return {
      [Symbol.asyncIterator]() {
        // 开始消费后移除“未消费”清理句柄，由下方迭代器的 finally 托管探活生命周期
        self.unconsumedProbeCleanups.delete(releaseProbeOnce)
        const gen = self.observeStreamHealth(
          stream,
          breaker,
          providerKey,
          ownsProbe,
          settleProbeOwnership,
          releaseProbeOnce
        )
        return gen[Symbol.asyncIterator]()
      }
    }
  }

  private async *observeStreamHealth(
    stream: AsyncIterable<ChatEvent>,
    breaker: ProviderCircuitBreaker,
    providerKey: string,
    ownsProbe: boolean,
    markSettled: () => void,
    releaseProbeOnce: () => void
  ): AsyncIterable<ChatEvent> {
    let settled = false
    try {
      for await (const event of stream) {
        if (event.type === 'message_end') {
          breaker.recordSuccess(providerKey)
          markSettled()
          settled = true
        } else if (event.type === 'error') {
          const transient = event.failure?.retryable === true || isTransientError(event.error)
          if (transient) {
            breaker.recordTransientFailure(providerKey)
            markSettled()
          } else if (ownsProbe) {
            releaseProbeOnce()
          }
          settled = true
        } else if (event.type === 'cancelled') {
          if (ownsProbe) releaseProbeOnce()
          settled = true
        }
        yield event
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (err instanceof Error && err.name === 'AbortError') {
        if (ownsProbe) releaseProbeOnce()
      } else if (isTransientError(msg)) {
        breaker.recordTransientFailure(providerKey)
        markSettled()
      } else if (ownsProbe) {
        releaseProbeOnce()
      }
      settled = true
      throw err
    } finally {
      if (!settled && ownsProbe) {
        releaseProbeOnce()
      }
    }
  }

  /** 释放当前 pool 上所有已签发但尚未进入迭代的探活锁（供 AgentLoop finalizeTurn/dispose 调用）。 */
  releasePendingProbes(): void {
    for (const cleanup of [...this.unconsumedProbeCleanups]) {
      cleanup()
    }
  }

  /** 实现 ModelClient.updateConfig：更新主模型配置并清除旧/新服务商的冷却判断 */
  updateConfig(config: ModelConfig): void {
    const previousKey = buildProviderCooldownKey(this.slots[0].config)
    this.manualOverrideIndex = null
    this.releasePendingProbes()
    this.slots[0].client.updateConfig(config)
    this.slots[0].config = config
    if (this.circuitBreaker) {
      this.circuitBreaker.clear(previousKey)
      this.circuitBreaker.clear(buildProviderCooldownKey(config))
    }
  }

  /**
   * 切换到指定 fallback 索引（手动切换按调用方指令生效，自动 fallback 仍受熔断约束）。
   * @param index 0=主模型，1+=第 N 个 fallback
   * @throws 索引越界时抛错
   */
  switchToFallback(index: number, options?: { source?: 'manual' | 'fallback' }): void {
    if (index < 0 || index >= this.slots.length) {
      throw new Error(`fallback 索引越界: ${index}（共 ${this.slots.length} 个 provider）`)
    }
    this.activeIndex = index
    this.manualOverrideIndex = options?.source === 'fallback' ? null : index
  }

  /**
   * 只读选择下一个当前未处于冷却/探活占用中的 fallback 索引（不预占探活锁）；
   * 若全部不可用则返回 null。真正占锁推迟至 chat() 发起瞬间。
   */
  findNextFallbackIndex(fromIndex: number): number | null {
    const start = fromIndex + 1
    if (start >= this.slots.length) return null
    if (!this.circuitBreaker) return start
    for (let i = start; i < this.slots.length; i += 1) {
      const key = buildProviderCooldownKey(this.slots[i].config)
      if (!this.circuitBreaker.isCoolingDown(key)) {
        return i
      }
    }
    return null
  }

  /**
   * 重置回主模型（新轮次开始时只读选槽，不提前占用探活锁）：
   * 若主模型处于冷却期或已有探活在途且存在健康备选，直接路由到健康备选；
   * 实际 half_open 单探活锁仅在 chat() 发起上游请求时原子获取。
   */
  resetToPrimary(): void {
    this.manualOverrideIndex = null
    if (!this.circuitBreaker) {
      this.activeIndex = 0
      return
    }
    const primaryKey = buildProviderCooldownKey(this.slots[0].config)
    if (!this.circuitBreaker.isCoolingDown(primaryKey)) {
      this.activeIndex = 0
      return
    }
    for (let i = 1; i < this.slots.length; i += 1) {
      const key = buildProviderCooldownKey(this.slots[i].config)
      if (!this.circuitBreaker.isCoolingDown(key)) {
        this.activeIndex = i
        return
      }
    }
    this.activeIndex = 0
  }

  /** 当前是否在使用主模型 */
  isPrimary(): boolean {
    return this.activeIndex === 0
  }

  /** 当前 active 的 fallback 索引（0=主） */
  getActiveFallbackIndex(): number {
    return this.activeIndex
  }

  /** 配置的 fallback 数量（不含主模型） */
  getFallbackCount(): number {
    return this.slots.length - 1
  }

  /** 是否启用了 fallback（至少配置了一个） */
  hasFallback(): boolean {
    return this.slots.length > 1
  }

  /** 当前 active provider 信息（供 UI 展示与日志） */
  getActiveProvider(): ActiveProviderInfo {
    const slot = this.slots[this.activeIndex]
    return {
      modelId: slot.config.modelId,
      fallbackIndex: this.activeIndex,
      baseUrl: slot.config.baseUrl,
      toolDialect: slot.config.toolDialect,
      cacheProfile: slot.config.cacheProfile,
      cacheStrategy: slot.config.cacheStrategy
    }
  }
}
