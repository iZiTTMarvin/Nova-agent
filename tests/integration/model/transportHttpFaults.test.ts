import { createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { OpenAICompatibleModelClient } from '../../../src/runtime/model/OpenAICompatibleModelClient'
import { ModelClientPool } from '../../../src/runtime/model/ModelClientPool'
import { ProviderCircuitBreaker } from '../../../src/runtime/model/ProviderCircuitBreaker'
import type { ChatEvent } from '../../../src/runtime/model/types'

function semantic(res: ServerResponse, text: string, finish = false): void {
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: finish ? 'stop' : null }] })}\n\n`)
  if (finish) res.end('data: [DONE]\n\n')
}

describe('真实 HTTP 传输边界', () => {
  it('分开测量默认与试验窗口：慢头、慢语义、comment 黑洞及 80 秒语义间隔', async () => {
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const records: Array<{ scenario: string; started: number; headers?: number; closed?: number }> = []
    const schedule = (ms: number, action: () => void): void => {
      const timer = setTimeout(() => { timers.delete(timer); action() }, ms)
      timers.add(timer)
    }
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* consume request */ }
      const scenario = req.url!.split('/')[1]
      const record = { scenario, started: Date.now(), headers: undefined as number | undefined, closed: undefined as number | undefined }
      records.push(record)
      res.on('close', () => { record.closed = Date.now() })
      const headers = (): void => { record.headers = Date.now(); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders() }
      if (scenario.startsWith('headers')) {
        schedule(scenario.includes('35') ? 35_000 : 59_000, () => { if (!res.destroyed) { headers(); semantic(res, 'ok', true) } })
      } else {
        headers()
        if (scenario.startsWith('semantic')) {
          res.write(': comment\n\n')
          schedule(scenario.includes('65') ? 65_000 : 85_000, () => { if (!res.destroyed) semantic(res, 'ok', true) })
        } else if (scenario === 'progress') {
          semantic(res, 'start')
          schedule(80_000, () => { if (!res.destroyed) semantic(res, 'middle') })
          schedule(160_000, () => { if (!res.destroyed) semantic(res, 'end', true) })
        } else {
          if (scenario === 'idle-comment') semantic(res, 'start')
          for (let ms = 10_000; ms <= 120_000; ms += 10_000) schedule(ms, () => { if (!res.destroyed) res.write(': comment\n\n') })
        }
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing HTTP port')
    const run = async (scenario: string, experimental: boolean): Promise<{ scenario: string; experimental: boolean; elapsed: number; terminal: string }> => {
      const client = new OpenAICompatibleModelClient({ baseUrl: `http://127.0.0.1:${address.port}/${scenario}`, apiKey: 'fixture', modelId: 'fixture' })
      const events: ChatEvent[] = []
      const start = Date.now()
      for await (const event of client.chat([{ role: 'user', content: 'timing fixture' }], undefined,
        experimental ? { transportTimeouts: { connectMs: 75_000, firstByteMs: 120_000 } } : undefined)) events.push(event)
      const failure = events.find(event => event.type === 'error')
      return { scenario, experimental, elapsed: Date.now() - start, terminal: failure?.type === 'error' ? failure.error : events.at(-1)?.type ?? 'missing' }
    }
    try {
      const results = await Promise.all([
        run('headers35', false), run('headers35', true), run('headers59', true),
        run('semantic65', false), run('semantic65', true), run('semantic85', true),
        run('comment', true), run('idle-comment', true), run('progress', true)
      ])
      console.log(JSON.stringify({ kind: 'transport-window-evidence', results, records }))
      expect(results[0].terminal).toContain('timeout_connect')
      expect(results[3].terminal).toContain('timeout_first_byte')
      expect(results[6].terminal).toContain('timeout_first_byte')
      expect(results[7].terminal).toContain('timeout_idle')
      for (const index of [1, 2, 4, 5, 8]) expect(results[index].terminal).toBe('message_end')
      expect(records).toHaveLength(9)
      expect(results[8].elapsed).toBeGreaterThanOrEqual(160_000)
    } finally {
      for (const timer of timers) clearTimeout(timer)
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  }, 180_000)

  it('HTTP 400 拒绝可选推理字段时做一次有界降级，保留溢出/鉴权语义且切换服务商不串用能力结论', async () => {
    const receivedBodies: Array<{ path: string; body: Record<string, unknown> }> = []
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}
      const path = req.url ?? '/'
      receivedBodies.push({ path, body })

      if (path.startsWith('/reject-effort/')) {
        if ('reasoning_effort' in body) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: "Unknown parameter: 'reasoning_effort'" } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        semantic(res, 'effort-degraded-ok', true)
        return
      }

      if (path.startsWith('/reject-thinking/')) {
        if ('thinking' in body) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: "Extra inputs are not permitted: 'thinking'" } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        semantic(res, 'thinking-degraded-ok', true)
        return
      }

      if (path.startsWith('/overflow/')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'maximum context length is 8192 tokens; reasoning_effort was low' } }))
        return
      }

      if (path.startsWith('/auth-fail/')) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Invalid API key for reasoning_effort request' } }))
        return
      }

      if (path.startsWith('/always-400/')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'reasoning_effort' and invalid payload" } }))
        return
      }

      res.writeHead(200, { 'content-type': 'text/event-stream' })
      semantic(res, 'fresh-provider-ok', true)
    })

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing HTTP port')
    const base = `http://127.0.0.1:${address.port}`

    const collect = async (client: OpenAICompatibleModelClient) => {
      const events: ChatEvent[] = []
      for await (const event of client.chat([{ role: 'user', content: 'hi' }])) events.push(event)
      return events
    }

    try {
      // 1) reasoning_effort 被拒 → 降级一次成功，不重复输出，后续调用不再携带该字段
      const client = new OpenAICompatibleModelClient({
        baseUrl: `${base}/reject-effort`,
        apiKey: 'fixture',
        modelId: 'o3',
        reasoningEffort: 'low'
      })
      const events1 = await collect(client)
      expect(events1.filter(e => e.type === 'capability_downgrade')).toHaveLength(1)
      expect(events1.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('effort-degraded-ok')
      const snap1 = events1.find(e => e.type === 'wire_snapshot')
      expect(snap1?.type === 'wire_snapshot' ? snap1.source.routeId : '').toContain('|o3|auto|')

      const events1Second = await collect(client)
      expect(events1Second.filter(e => e.type === 'capability_downgrade')).toHaveLength(0)
      expect(receivedBodies.filter(r => r.path.startsWith('/reject-effort/')).map(r => 'reasoning_effort' in r.body)).toEqual([true, false, false])

      // 2) 切换服务商后，不串用旧目标的能力禁用结论
      client.updateConfig({
        baseUrl: `${base}/fresh-provider`,
        apiKey: 'fixture',
        modelId: 'o3',
        reasoningEffort: 'low'
      })
      expect(client.getDisabledCapabilities().size).toBe(0)
      const freshEvents = await collect(client)
      expect(freshEvents.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('fresh-provider-ok')
      const freshReq = receivedBodies.find(r => r.path.startsWith('/fresh-provider/'))
      expect(freshReq?.body.reasoning_effort).toBe('low')

      // 3) thinking 被拒 → 降级一次成功
      const thinkingClient = new OpenAICompatibleModelClient({
        baseUrl: `${base}/reject-thinking`,
        apiKey: 'fixture',
        modelId: 'glm-4.6',
        reasoningEffort: 'none'
      })
      const thinkingEvents = await collect(thinkingClient)
      expect(thinkingEvents.filter(e => e.type === 'capability_downgrade')).toEqual([
        expect.objectContaining({ capability: 'thinking' })
      ])
      expect(thinkingEvents.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('thinking-degraded-ok')

      // 4) 溢出错误优先进 context_overflow，不误触发参数降级
      const overflowClient = new OpenAICompatibleModelClient({
        baseUrl: `${base}/overflow`,
        apiKey: 'fixture',
        modelId: 'o3',
        reasoningEffort: 'low'
      })
      const overflowEvents = await collect(overflowClient)
      expect(overflowEvents.some(e => e.type === 'context_overflow')).toBe(true)
      expect(overflowEvents.some(e => e.type === 'capability_downgrade')).toBe(false)

      // 5) 鉴权 401 保留原语义，不触发降级重试
      const authClient = new OpenAICompatibleModelClient({
        baseUrl: `${base}/auth-fail`,
        apiKey: 'fixture',
        modelId: 'o3',
        reasoningEffort: 'low'
      })
      const authEvents = await collect(authClient)
      expect(authEvents.some(e => e.type === 'error')).toBe(true)
      expect(receivedBodies.filter(r => r.path.startsWith('/auth-fail/'))).toHaveLength(1)

      // 6) 降级重试仍失败时严格有界（最多 2 次物理尝试）
      const boundedClient = new OpenAICompatibleModelClient({
        baseUrl: `${base}/always-400`,
        apiKey: 'fixture',
        modelId: 'o3',
        reasoningEffort: 'low'
      })
      const boundedEvents = await collect(boundedClient)
      expect(boundedEvents.some(e => e.type === 'error')).toBe(true)
      expect(receivedBodies.filter(r => r.path.startsWith('/always-400/'))).toHaveLength(2)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })

  it('主备服务商本地 HTTP 故障冷却、单探活恢复与配置切换清旧判断', async () => {
    let primaryHealthy = false
    let primaryHits = 0
    let fallbackHits = 0
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* consume */ }
      if ((req.url ?? '').startsWith('/primary/')) {
        primaryHits += 1
        if (!primaryHealthy) {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'upstream overloaded' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        semantic(res, 'primary-recovered', true)
        return
      }
      fallbackHits += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      semantic(res, 'fallback-served', true)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing HTTP port')
    const base = `http://127.0.0.1:${address.port}`

    let clock = 50_000
    const breaker = new ProviderCircuitBreaker({
      failureThreshold: 2,
      baseCooldownMs: 10_000,
      maxCooldownMs: 40_000,
      now: () => clock
    })
    const primaryConfig = { baseUrl: `${base}/primary`, apiKey: 'fixture', modelId: 'main-m' }
    const fallbackConfig = { baseUrl: `${base}/fallback`, apiKey: 'fixture', modelId: 'bak-m' }
    const pool = new ModelClientPool({
      primary: new OpenAICompatibleModelClient(primaryConfig),
      primaryConfig,
      fallbacks: [{ config: fallbackConfig, client: new OpenAICompatibleModelClient(fallbackConfig) }],
      circuitBreaker: breaker
    })
    const collect = async (): Promise<ChatEvent[]> => {
      const out: ChatEvent[] = []
      for await (const ev of pool.chat([{ role: 'user', content: 'ping' }])) out.push(ev)
      return out
    }

    try {
      // 主路由连续两次 503 → 触发冷却
      expect((await collect()).some(e => e.type === 'error')).toBe(true)
      expect((await collect()).some(e => e.type === 'error')).toBe(true)
      expect(primaryHits).toBe(2)

      // 冷却期内新轮次直接路由至备选，不再重复撞击主路由
      pool.resetToPrimary()
      expect(pool.getActiveFallbackIndex()).toBe(1)
      const fbEvents = await collect()
      expect(fbEvents.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('fallback-served')
      expect(primaryHits).toBe(2)
      expect(fallbackHits).toBe(1)

      // 冷却到期且主路由恢复 200 → 单次 half_open 探活成功恢复主路由
      clock += 10_000
      primaryHealthy = true
      pool.resetToPrimary()
      expect(pool.getActiveFallbackIndex()).toBe(0)
      const okEvents = await collect()
      expect(okEvents.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('primary-recovered')
      expect(primaryHits).toBe(3)

      // 再次故障触发冷却后，updateConfig 立即清除冷却判断
      primaryHealthy = false
      expect((await collect()).some(e => e.type === 'error')).toBe(true)
      expect((await collect()).some(e => e.type === 'error')).toBe(true)
      pool.resetToPrimary()
      expect(pool.getActiveFallbackIndex()).toBe(1)
      primaryHealthy = true
      pool.updateConfig({ ...primaryConfig, modelId: 'main-m-v2' })
      pool.resetToPrimary()
      expect(pool.getActiveFallbackIndex()).toBe(0)
      const afterConfigEvents = await collect()
      expect(afterConfigEvents.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('primary-recovered')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })
})
