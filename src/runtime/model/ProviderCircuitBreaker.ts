/**
 * ProviderCircuitBreaker — 按服务商身份维护主备熔断与冷却状态。
 *
 * 状态流转：
 * - closed：正常可路由；连续瞬态失败达到阈值后进入 open。
 * - open：冷却期内跳过该服务商，优先路由到健康备选；冷却时间指数退避并受上限约束。
 * - half_open：冷却到期后仅放行单个探活请求（并发请求不蜂拥），成功即恢复 closed，
 *   再次瞬态失败则退避重开，用户主动取消探活时释放探活槽位而不惩罚。
 */
import type { ModelConfig } from '../../shared/config'

export type ProviderCircuitState = 'closed' | 'open' | 'half_open'

export interface ProviderCircuitBreakerOptions {
  /** 连续瞬态失败多少次后开启冷却（默认 3） */
  failureThreshold?: number
  /** 首次冷却时长 ms（默认 30_000） */
  baseCooldownMs?: number
  /** 最大冷却时长 ms（默认 300_000） */
  maxCooldownMs?: number
  /** 单次 half_open 探活锁的最大租约时长 ms（默认 max(maxCooldownMs, 300_000)），防止异常未消费流永久锁死 */
  probeTimeoutMs?: number
  /** 时钟源，供测试确定性推进时间 */
  now?: () => number
}

export interface ProviderAttemptPermit {
  allowed: boolean
  state: ProviderCircuitState
  isProbe: boolean
  retryAfterMs: number
}

export interface ProviderCircuitSnapshot {
  key: string
  state: ProviderCircuitState
  consecutiveFailures: number
  openCount: number
  openedUntilMs: number
  probeInFlight: boolean
}

interface ProviderSlotHealth {
  state: ProviderCircuitState
  consecutiveFailures: number
  openCount: number
  openedUntilMs: number
  probeInFlight: boolean
  probeStartedAtMs: number
}

const DEFAULT_FAILURE_THRESHOLD = 3
const DEFAULT_BASE_COOLDOWN_MS = 30_000
const DEFAULT_MAX_COOLDOWN_MS = 300_000
const DEFAULT_PROBE_TIMEOUT_MS = 300_000

/** 归一化服务商身份：以规范化 baseUrl 与 modelId 联合标识，避免不同地址/模型串用冷却结论。 */
export function buildProviderCooldownKey(config: Pick<ModelConfig, 'baseUrl' | 'modelId'>): string {
  const rawUrl = config.baseUrl.trim().replace(/\/+$/, '')
  let normalizedUrl = rawUrl
  try {
    const parsed = new URL(rawUrl)
    normalizedUrl = `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`
  } catch {
    normalizedUrl = rawUrl.toLowerCase()
  }
  return `${normalizedUrl}\0${config.modelId.trim()}`
}

export class ProviderCircuitBreaker {
  private readonly failureThreshold: number
  private readonly baseCooldownMs: number
  private readonly maxCooldownMs: number
  private readonly probeTimeoutMs: number
  private readonly now: () => number
  private readonly entries = new Map<string, ProviderSlotHealth>()

  constructor(options: ProviderCircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD)
    this.baseCooldownMs = Math.max(1, options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS)
    this.maxCooldownMs = Math.max(this.baseCooldownMs, options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS)
    this.probeTimeoutMs = Math.max(
      1,
      options.probeTimeoutMs ?? Math.max(this.maxCooldownMs, DEFAULT_PROBE_TIMEOUT_MS)
    )
    this.now = options.now ?? Date.now
  }

  private hasActiveProbe(entry: ProviderSlotHealth, nowMs: number): boolean {
    if (!entry.probeInFlight) return false
    if (nowMs - entry.probeStartedAtMs >= this.probeTimeoutMs) {
      entry.probeInFlight = false
      entry.probeStartedAtMs = 0
      return false
    }
    return true
  }

  /**
   * 申请一次向目标服务商发起请求的许可；冷却到期时仅放行单个 half_open 探活。
   */
  acquireAttempt(key: string): ProviderAttemptPermit {
    const entry = this.entries.get(key)
    if (!entry || entry.state === 'closed') {
      return { allowed: true, state: 'closed', isProbe: false, retryAfterMs: 0 }
    }
    const nowMs = this.now()
    if (entry.state === 'open') {
      if (nowMs < entry.openedUntilMs) {
        return {
          allowed: false,
          state: 'open',
          isProbe: false,
          retryAfterMs: Math.max(1, entry.openedUntilMs - nowMs)
        }
      }
      entry.state = 'half_open'
      entry.probeInFlight = true
      entry.probeStartedAtMs = nowMs
      return { allowed: true, state: 'half_open', isProbe: true, retryAfterMs: 0 }
    }
    // half_open：已有未过期的探活在途时拒绝并发拥入，等待探活出结果
    if (this.hasActiveProbe(entry, nowMs)) {
      return {
        allowed: false,
        state: 'half_open',
        isProbe: false,
        retryAfterMs: Math.min(1_000, this.baseCooldownMs)
      }
    }
    entry.probeInFlight = true
    entry.probeStartedAtMs = nowMs
    return { allowed: true, state: 'half_open', isProbe: true, retryAfterMs: 0 }
  }

  /** 只读检查当前是否处于冷却或已有探活在途（不占用探活槽位）。 */
  isCoolingDown(key: string): boolean {
    const entry = this.entries.get(key)
    if (!entry || entry.state === 'closed') return false
    const nowMs = this.now()
    if (entry.state === 'open') return nowMs < entry.openedUntilMs
    return this.hasActiveProbe(entry, nowMs)
  }

  /** 记录一次成功完成：立即关闭熔断并清零历史退避。 */
  recordSuccess(key: string): void {
    this.entries.delete(key)
  }

  /** 记录一次瞬态故障（429/5xx/超时/断网）：达到阈值或探活失败时按有界退避进入冷却。 */
  recordTransientFailure(key: string): ProviderCircuitSnapshot {
    const nowMs = this.now()
    const entry = this.entries.get(key) ?? {
      state: 'closed' as ProviderCircuitState,
      consecutiveFailures: 0,
      openCount: 0,
      openedUntilMs: 0,
      probeInFlight: false,
      probeStartedAtMs: 0
    }
    entry.consecutiveFailures += 1
    const wasHalfOpen = entry.state === 'half_open'
    entry.probeInFlight = false
    entry.probeStartedAtMs = 0

    if (wasHalfOpen || entry.consecutiveFailures >= this.failureThreshold) {
      entry.openCount += 1
      const exponent = Math.min(10, Math.max(0, entry.openCount - 1))
      const cooldownMs = Math.min(this.maxCooldownMs, this.baseCooldownMs * 2 ** exponent)
      entry.state = 'open'
      entry.openedUntilMs = nowMs + cooldownMs
    }

    this.entries.set(key, entry)
    return {
      key,
      state: entry.state,
      consecutiveFailures: entry.consecutiveFailures,
      openCount: entry.openCount,
      openedUntilMs: entry.openedUntilMs,
      probeInFlight: entry.probeInFlight
    }
  }

  /** 探活因用户主动取消或外部中止而未出结论时，释放探活锁但不延长冷却。 */
  releaseProbe(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    if (entry.state === 'half_open') {
      entry.probeInFlight = false
      entry.probeStartedAtMs = 0
    }
  }

  /** 清除单个或全部服务商的冷却判断（配置切换或重建路由时调用）。 */
  clear(key?: string): void {
    if (key === undefined) {
      this.entries.clear()
      return
    }
    this.entries.delete(key)
  }

  inspect(key: string): ProviderCircuitSnapshot {
    const entry = this.entries.get(key)
    if (!entry) {
      return {
        key,
        state: 'closed',
        consecutiveFailures: 0,
        openCount: 0,
        openedUntilMs: 0,
        probeInFlight: false
      }
    }
    const activeProbe = entry.state === 'half_open' ? this.hasActiveProbe(entry, this.now()) : entry.probeInFlight
    return {
      key,
      state: entry.state,
      consecutiveFailures: entry.consecutiveFailures,
      openCount: entry.openCount,
      openedUntilMs: entry.openedUntilMs,
      probeInFlight: activeProbe
    }
  }
}
