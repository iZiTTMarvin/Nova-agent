import { describe, it, expect } from 'vitest'
import {
  ProviderCircuitBreaker,
  buildProviderCooldownKey
} from '../../../../src/runtime/model/ProviderCircuitBreaker'
import { ModelClientPool } from '../../../../src/runtime/model/ModelClientPool'
import { AttemptController } from '../../../../src/runtime/agent/recovery/AttemptController'
import { RecoveryStateMachine } from '../../../../src/runtime/agent/recovery/RecoveryStateMachine'
import type { ModelClient } from '../../../../src/runtime/model/ModelClient'
import type { ChatEvent } from '../../../../src/runtime/model/types'
import type { ModelConfig } from '../../../../src/shared/config'

function makeConfig(baseUrl: string, modelId: string): ModelConfig {
  return { baseUrl, apiKey: 'test-key', modelId }
}

function makeFakeClient(handler: () => AsyncIterable<ChatEvent>): ModelClient & { calls: number } {
  const client: ModelClient & { calls: number } = {
    calls: 0,
    chat() {
      client.calls += 1
      return handler()
    },
    updateConfig() {}
  }
  return client
}

async function drain(stream: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const out: ChatEvent[] = []
  for await (const event of stream) out.push(event)
  return out
}

describe('ProviderCircuitBreaker 与 ModelClientPool 冷却路由', () => {
  it('按规范化 baseUrl 与 modelId 隔离身份，并按指数退避有界冷却', () => {
    let clock = 1_000
    const breaker = new ProviderCircuitBreaker({
      failureThreshold: 2,
      baseCooldownMs: 5_000,
      maxCooldownMs: 12_000,
      now: () => clock
    })
    const keyA = buildProviderCooldownKey({ baseUrl: 'https://API.Example.com/v1/', modelId: 'model-a' })
    const keyASame = buildProviderCooldownKey({ baseUrl: 'https://api.example.com/v1', modelId: 'model-a' })
    const keyB = buildProviderCooldownKey({ baseUrl: 'https://api.example.com/v1', modelId: 'model-b' })
    expect(keyA).toBe(keyASame)
    expect(keyA).not.toBe(keyB)

    // 首次失败未达阈值，保持 closed
    breaker.recordTransientFailure(keyA)
    expect(breaker.acquireAttempt(keyA).allowed).toBe(true)

    // 第 2 次失败触发首次冷却 5_000ms；不影响同域不同模型 keyB
    breaker.recordTransientFailure(keyA)
    expect(breaker.acquireAttempt(keyA)).toMatchObject({ allowed: false, state: 'open' })
    expect(breaker.acquireAttempt(keyB)).toMatchObject({ allowed: true, state: 'closed' })

    // 冷却到期：仅放行单个 half_open 探活，并发请求被挡在门外
    clock += 5_000
    expect(breaker.acquireAttempt(keyA)).toMatchObject({ allowed: true, state: 'half_open', isProbe: true })
    expect(breaker.acquireAttempt(keyA)).toMatchObject({ allowed: false, state: 'half_open' })

    // 探活失败：退避翻倍至 10_000ms，再失败封顶至 12_000ms
    const open2 = breaker.recordTransientFailure(keyA)
    expect(open2.openedUntilMs - clock).toBe(10_000)
    clock += 10_000
    expect(breaker.acquireAttempt(keyA).isProbe).toBe(true)
    const open3 = breaker.recordTransientFailure(keyA)
    expect(open3.openedUntilMs - clock).toBe(12_000)

    // 探活被取消时释放探活锁但不延长冷却
    clock += 12_000
    expect(breaker.acquireAttempt(keyA).isProbe).toBe(true)
    breaker.releaseProbe(keyA)
    expect(breaker.acquireAttempt(keyA)).toMatchObject({ allowed: true, state: 'half_open', isProbe: true })

    // 探活成功立即恢复 closed 并清零退避
    breaker.recordSuccess(keyA)
    expect(breaker.inspect(keyA)).toMatchObject({ state: 'closed', openCount: 0, consecutiveFailures: 0 })
  })

  it('冷却期自动绕开故障主路由，并发不蜂拥，配置更新清除旧判断，且手动切换与在途流互不干扰', async () => {
    let clock = 10_000
    const breaker = new ProviderCircuitBreaker({
      failureThreshold: 2,
      baseCooldownMs: 30_000,
      maxCooldownMs: 120_000,
      now: () => clock
    })
    let primaryFails = true
    let releaseSlowFallback!: () => void
    let slowFallbackStarted!: () => void
    const slowReady = new Promise<void>(resolve => { slowFallbackStarted = resolve })
    const slowGate = new Promise<void>(resolve => { releaseSlowFallback = resolve })

    const primary = makeFakeClient(async function* () {
      if (primaryFails) {
        yield { type: 'error', error: 'HTTP 503 service unavailable', failure: { kind: 'http_retryable', message: '503', retryable: true, dispatchOutcome: 'not_executed', httpStatus: 503 } }
        return
      }
      yield { type: 'text_delta', delta: 'from-primary' }
      yield { type: 'message_end', stopReason: 'end_turn' }
    })

    let slowNextFallback = false
    const fallback = makeFakeClient(async function* () {
      if (slowNextFallback) {
        slowNextFallback = false
        slowFallbackStarted()
        await slowGate
      }
      yield { type: 'text_delta', delta: 'from-fallback' }
      yield { type: 'message_end', stopReason: 'end_turn' }
    })

    const primaryCfg = makeConfig('https://primary.test/v1', 'model-main')
    const fallbackCfg = makeConfig('https://backup.test/v1', 'model-bak')
    const poolA = new ModelClientPool({
      primary,
      primaryConfig: primaryCfg,
      fallbacks: [{ config: fallbackCfg, client: fallback }],
      circuitBreaker: breaker
    })
    const poolB = new ModelClientPool({
      primary,
      primaryConfig: primaryCfg,
      fallbacks: [{ config: fallbackCfg, client: fallback }],
      circuitBreaker: breaker
    })

    // 主模型连续 2 次瞬态 503 → 开启冷却
    await drain(poolA.chat([{ role: 'user', content: 't1' }]))
    await drain(poolA.chat([{ role: 'user', content: 't2' }]))
    expect(primary.calls).toBe(2)

    // 下一轮 resetToPrimary 直接落到健康备选，主模型 0 次无效撞击
    poolA.resetToPrimary()
    expect(poolA.getActiveFallbackIndex()).toBe(1)
    const fbEvents = await drain(poolA.chat([{ role: 'user', content: 't3' }]))
    expect(fbEvents.some(e => e.type === 'text_delta' && e.delta === 'from-fallback')).toBe(true)
    expect(primary.calls).toBe(2)

    // 在途请求不因后续手动切换而被篡改
    slowNextFallback = true
    const inflightPromise = drain(poolA.chat([{ role: 'user', content: 'inflight' }]))
    await slowReady
    poolA.switchToFallback(0)
    expect(poolA.getActiveFallbackIndex()).toBe(0)
    releaseSlowFallback()
    const inflightEvents = await inflightPromise
    expect(inflightEvents.some(e => e.type === 'text_delta' && e.delta === 'from-fallback')).toBe(true)

    // 冷却到期：poolA 发起唯一 half_open 探活，并发 poolB 自动走备选不蜂拥（即使两者同时先 resetToPrimary）
    clock += 30_000
    primaryFails = false
    poolA.resetToPrimary()
    poolB.resetToPrimary()
    expect(poolA.getActiveFallbackIndex()).toBe(0)
    // resetToPrimary 仅只读选槽，不提前占锁，避免未进 chat() 时全进程死锁
    expect(breaker.inspect(buildProviderCooldownKey(primaryCfg)).probeInFlight).toBe(false)

    const probeStream = poolA.chat([{ role: 'user', content: 'probe' }])
    expect(breaker.inspect(buildProviderCooldownKey(primaryCfg)).probeInFlight).toBe(true)
    // poolA 探活在途时，并发 poolB 在 chat() 自动顺延到健康备选，主模型不被穿透
    const concurrentFbEvents = await drain(poolB.chat([{ role: 'user', content: 'concurrent-during-probe' }]))
    expect(concurrentFbEvents.some(e => e.type === 'text_delta' && e.delta === 'from-fallback')).toBe(true)
    expect(poolB.getActiveFallbackIndex()).toBe(1)

    const probeEvents = await drain(probeStream)
    expect(probeEvents.some(e => e.type === 'text_delta' && e.delta === 'from-primary')).toBe(true)
    // 探活成功后，后续 poolB 也恢复到主模型
    poolB.resetToPrimary()
    expect(poolB.getActiveFallbackIndex()).toBe(0)

    // 重新触发冷却后，updateConfig 立即清除旧冷却判断
    primaryFails = true
    await drain(poolA.chat([{ role: 'user', content: 'fail1' }]))
    await drain(poolA.chat([{ role: 'user', content: 'fail2' }]))
    expect(breaker.isCoolingDown(buildProviderCooldownKey(primaryCfg))).toBe(true)
    poolA.updateConfig(makeConfig('https://primary.test/v1', 'model-main-v2'))
    expect(breaker.isCoolingDown(buildProviderCooldownKey(primaryCfg))).toBe(false)
    poolA.resetToPrimary()
    expect(poolA.getActiveFallbackIndex()).toBe(0)
  })

  it('主模型已有探活且备模型仍在冷却时，并发任务不穿透主模型或备模型，且自动 fallback 跳过全冷却备选', async () => {
    let clock = 20_000
    const breaker = new ProviderCircuitBreaker({
      failureThreshold: 1,
      baseCooldownMs: 10_000,
      maxCooldownMs: 60_000,
      now: () => clock
    })
    const primaryCfg = makeConfig('https://primary.race/v1', 'main')
    const fallbackCfg = makeConfig('https://backup.race/v1', 'bak')
    const primaryKey = buildProviderCooldownKey(primaryCfg)
    const fallbackKey = buildProviderCooldownKey(fallbackCfg)

    // 主模型先进入冷却，5s 后备模型也进入冷却
    breaker.recordTransientFailure(primaryKey)
    clock += 5_000
    breaker.recordTransientFailure(fallbackKey)

    // 再过 5s：主模型冷却刚好到期可 half_open 探活，备模型仍剩 5s 冷却
    clock += 5_000
    let probeStarted!: () => void
    let finishProbe!: () => void
    const probeReady = new Promise<void>(resolve => { probeStarted = resolve })
    const probeGate = new Promise<void>(resolve => { finishProbe = resolve })

    const primary = makeFakeClient(async function* () {
      if (primary.calls === 1) {
        probeStarted()
        await probeGate
      }
      yield { type: 'text_delta', delta: 'primary-ok' }
      yield { type: 'message_end', stopReason: 'end_turn' }
    })
    const fallback = makeFakeClient(async function* () {
      yield { type: 'text_delta', delta: 'fallback-ok' }
      yield { type: 'message_end', stopReason: 'end_turn' }
    })

    const poolA = new ModelClientPool({
      primary,
      primaryConfig: primaryCfg,
      fallbacks: [{ config: fallbackCfg, client: fallback }],
      circuitBreaker: breaker
    })
    const poolB = new ModelClientPool({
      primary,
      primaryConfig: primaryCfg,
      fallbacks: [{ config: fallbackCfg, client: fallback }],
      circuitBreaker: breaker
    })

    // 任务 A 抢到唯一 half_open 探活并进入在途等待
    poolA.resetToPrimary()
    const taskA = drain(poolA.chat([{ role: 'user', content: 'probe-A' }]))
    await probeReady
    expect(primary.calls).toBe(1)
    expect(breaker.inspect(primaryKey)).toMatchObject({ state: 'half_open', probeInFlight: true })

    // 任务 B 在主模型探活在途、备模型仍在冷却时发起请求：严禁穿透主模型或备模型
    poolB.resetToPrimary()
    const taskBEvents = await drain(poolB.chat([{ role: 'user', content: 'concurrent-B' }]))
    expect(primary.calls).toBe(1)
    expect(fallback.calls).toBe(0)
    expect(taskBEvents).toHaveLength(1)
    expect(taskBEvents[0]).toMatchObject({
      type: 'error',
      failure: { kind: 'provider_unavailable', retryable: false }
    })
    // 本地拦截不得破坏探活锁或额外累加失败次数
    expect(breaker.inspect(primaryKey)).toMatchObject({
      state: 'half_open',
      probeInFlight: true,
      consecutiveFailures: 1,
      openCount: 1
    })

    // AttemptController 在备选同样冷却时不再强行切换撞击备选
    const controller = new AttemptController({
      recovery: new RecoveryStateMachine(),
      modelPool: poolB,
      maxAttemptsPerProvider: 1
    })
    controller.beginAttempt('step-1')
    const decision = controller.onError(
      'HTTP 503',
      { kind: 'provider_unavailable', retryable: false, message: 'cooling down' },
      true
    )
    expect(decision.action).toBe('fail')
    expect(fallback.calls).toBe(0)

    // 放行任务 A 探活成功 → 熔断关闭，随后任务 B 可正常请求主模型
    finishProbe()
    const taskAEvents = await taskA
    expect(taskAEvents.some(e => e.type === 'text_delta' && e.delta === 'primary-ok')).toBe(true)
    expect(breaker.inspect(primaryKey).state).toBe('closed')

    poolB.resetToPrimary()
    const taskBRetryEvents = await drain(poolB.chat([{ role: 'user', content: 'after-recovery' }]))
    expect(taskBRetryEvents.some(e => e.type === 'text_delta' && e.delta === 'primary-ok')).toBe(true)
    expect(primary.calls).toBe(2)
  })

  it('resetToPrimary 未进入 chat、未迭代流被 releasePendingProbes/abort/租约超时释放时均不产生探活死锁', async () => {
    let clock = 50_000
    const breaker = new ProviderCircuitBreaker({
      failureThreshold: 1,
      baseCooldownMs: 5_000,
      maxCooldownMs: 10_000,
      probeTimeoutMs: 15_000,
      now: () => clock
    })
    const primaryCfg = makeConfig('https://deadlock.test/v1', 'main')
    const primaryKey = buildProviderCooldownKey(primaryCfg)
    const primary = makeFakeClient(async function* () {
      yield { type: 'text_delta', delta: 'ok' }
      yield { type: 'message_end', stopReason: 'end_turn' }
    })
    const pool = new ModelClientPool({
      primary,
      primaryConfig: primaryCfg,
      circuitBreaker: breaker
    })

    // 1. 触发冷却并推进到冷却到期
    breaker.recordTransientFailure(primaryKey)
    clock += 5_000

    // 2. resetToPrimary 后不调 chat()（模拟取消或预算拒发），不得占用探活锁
    pool.resetToPrimary()
    expect(breaker.inspect(primaryKey).probeInFlight).toBe(false)

    // 3. chat() 返回流但未迭代即由宿主 releasePendingProbes() 释放，探活锁立即归还
    const unconsumed1 = pool.chat([{ role: 'user', content: 'dropped-1' }])
    expect(unconsumed1).toBeDefined()
    expect(breaker.inspect(primaryKey)).toMatchObject({ state: 'half_open', probeInFlight: true })
    pool.releasePendingProbes()
    expect(breaker.inspect(primaryKey).probeInFlight).toBe(false)

    // 4. chat() 返回流未迭代但 abortSignal 中止，探活锁立即归还
    const ac = new AbortController()
    const unconsumed2 = pool.chat([{ role: 'user', content: 'dropped-2' }], undefined, { abortSignal: ac.signal })
    expect(unconsumed2).toBeDefined()
    expect(breaker.inspect(primaryKey).probeInFlight).toBe(true)
    ac.abort()
    expect(breaker.inspect(primaryKey).probeInFlight).toBe(false)

    // 5. 即便流被丢弃既不迭代也不调 releasePendingProbes，租约到期后自动解锁，防止永久死锁
    const leaked = pool.chat([{ role: 'user', content: 'leaked' }])
    expect(leaked).toBeDefined()
    expect(breaker.inspect(primaryKey).probeInFlight).toBe(true)
    clock += 15_000
    expect(breaker.isCoolingDown(primaryKey)).toBe(false)

    const recovered = await drain(pool.chat([{ role: 'user', content: 'recover-ok' }]))
    expect(recovered.some(e => e.type === 'text_delta' && e.delta === 'ok')).toBe(true)
    expect(breaker.inspect(primaryKey).state).toBe('closed')
  })
})
