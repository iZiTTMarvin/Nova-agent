/**
 * ModelTransport 故障注入（转绿）
 *
 * 四种故障形态：永不返回响应头 / 有头无首 token / 输出一半后永久静默 / body 抛 ECONNRESET。
 * 通过 ChatOptions.transportTimeouts 把窗口压到秒级，避免单测等待默认 30–90s。
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { getEventListeners } from 'node:events'
import { TransportBodyReader, transportFetch } from '../../../../src/runtime/model/ModelTransport'
import { OpenAICompatibleModelClient } from '../../../../src/runtime/model/OpenAICompatibleModelClient'
import type { ChatEvent } from '../../../../src/runtime/model/types'

const config = {
  baseUrl: 'http://localhost:19999/v1',
  apiKey: 'test-key',
  modelId: 'test-model'
}

/** 测试用短超时 */
const FAST = { connectMs: 200, firstByteMs: 200, idleMs: 200 }

/** 在限时内消费 chat 流；超时则抛错 */
async function collectWithDeadline(
  client: OpenAICompatibleModelClient,
  deadlineMs: number,
  timeouts = FAST
): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  const iter = client.chat(
    [{ role: 'user', content: 'hello' }],
    undefined,
    { transportTimeouts: timeouts }
  )[Symbol.asyncIterator]()

  const deadline = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`attempt 未在 ${deadlineMs}ms 内结束`)), deadlineMs)
  })

  while (true) {
    const next = await Promise.race([iter.next(), deadline])
    if (next.done) break
    events.push(next.value)
    if (next.value.type === 'error' || next.value.type === 'cancelled' || next.value.type === 'message_end') {
      break
    }
  }
  return events
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('ModelTransport 故障注入', () => {
  it('同 signal 连续一百次 EOF 后 listener 和 reader lock 回到基线', async () => {
    const signal = new AbortController().signal
    const baseline = getEventListeners(signal, 'abort').length
    for (let i = 0; i < 100; i++) {
      const body = new ReadableStream<Uint8Array>({ start(controller) { controller.close() } })
      const reader = new TransportBodyReader(body, { userSignal: signal })
      expect(await reader.read()).toEqual({ done: true })
      reader.release()
      expect(body.locked).toBe(false)
      expect(getEventListeners(signal, 'abort')).toHaveLength(baseline)
    }
  })

  it('忽略取消的 fetch 本地立即结束，晚到响应被释放', async () => {
    const controller = new AbortController()
    let finish!: (response: Response) => void
    const cancel = vi.fn()
    const pending = transportFetch({ url: 'http://localhost', userSignal: controller.signal,
      fetchImpl: () => new Promise<Response>(resolve => { finish = resolve }) })
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await rejected
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    finish(new Response(new ReadableStream({ cancel })))
    await Promise.resolve()
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('停在首个 wire yield 处也取消 HTTP body 并清理 listener', async () => {
    const signal = new AbortController().signal
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({ cancel })
    const client = new OpenAICompatibleModelClient(config, { fetchImpl: async () => new Response(body) })
    const iterator = client.chat([{ role: 'user', content: 'hello' }], undefined, { abortSignal: signal })[Symbol.asyncIterator]()
    expect((await iterator.next()).value.type).toBe('wire_snapshot')
    await iterator.return?.()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })
  it('永不返回响应头 → 在 connect timeout 窗口内结束 attempt', async () => {
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>(() => {
          /* 永不 resolve */
        })
    )

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const last = events[events.length - 1]
    expect(last?.type).toBe('error')
    expect(String((last as { error?: string })?.error ?? '')).toMatch(/timeout|connect|超时/i)
  })

  it('返回头但无首 token → 在 first-byte timeout 窗口内结束 attempt', async () => {
    const body = new ReadableStream<Uint8Array>({
      start() {
        /* 永不 enqueue */
      }
    })

    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const last = events[events.length - 1]
    expect(last?.type).toBe('error')
    expect(String((last as { error?: string })?.error ?? '')).toMatch(/timeout|first.?byte|首/i)
  })

  it('无限 keepalive 但没有模型事件 → 不得重置首个语义事件超时', async () => {
    const encoder = new TextEncoder()
    let timer: ReturnType<typeof setInterval> | undefined
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // SSE 注释与 ping 都是传输保活，不能被误认为模型已经开始输出。
        timer = setInterval(() => controller.enqueue(encoder.encode(': keepalive\n\n')), 20)
      },
      cancel() {
        if (timer) clearInterval(timer)
      }
    })

    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const last = events[events.length - 1]
    expect(last?.type).toBe('error')
    expect(String((last as { error?: string })?.error ?? '')).toMatch(/首个模型语义事件|first/i)
  })

  it('输出一半后永久静默 → 在 idle timeout 窗口内结束 attempt', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const chunk = JSON.stringify({
          choices: [{ delta: { content: 'half' }, finish_reason: null }]
        })
        controller.enqueue(encoder.encode(`data: ${chunk}\n\n`))
        // 之后永不关闭、不再发数据 → idle
      }
    })

    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    expect(events.some(e => e.type === 'text_delta')).toBe(true)
    const last = events[events.length - 1]
    expect(last?.type).toBe('error')
    expect(String((last as { error?: string })?.error ?? '')).toMatch(/timeout|idle|静默/i)
  })

  it('body 抛 ECONNRESET → 规范化为 network_reset 类错误并结束 attempt', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const chunk = JSON.stringify({
          choices: [{ delta: { content: 'partial' }, finish_reason: null }]
        })
        controller.enqueue(encoder.encode(`data: ${chunk}\n\n`))
        const err = new Error('read ECONNRESET')
        ;(err as NodeJS.ErrnoException).code = 'ECONNRESET'
        controller.error(err)
      }
    })

    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const errEvent = events.find(e => e.type === 'error') as Extract<ChatEvent, { type: 'error' }> | undefined
    expect(errEvent).toBeDefined()
    expect(errEvent!.error).toMatch(/network_reset|ECONNRESET|重置/i)
    expect(errEvent!.failure?.retryable).toBe(false)
    expect(errEvent!.failure?.dispatchOutcome).toBe('unknown')
  })

  it('建连阶段 fetch failed → 可重试且不宣称远端未知', async () => {
    vi.stubGlobal('fetch', async () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('other side closed'), {
          code: 'UND_ERR_SOCKET',
          name: 'SocketError'
        })
      })
    })

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const errEvent = events.find(e => e.type === 'error') as
      | Extract<ChatEvent, { type: 'error' }>
      | undefined
    expect(errEvent).toBeDefined()
    expect(errEvent!.error).toMatch(/fetch failed/i)
    expect(errEvent!.error).toMatch(/UND_ERR_SOCKET|other side closed/i)
    expect(errEvent!.error).not.toMatch(/已停止自动重试/)
    expect(errEvent!.failure?.retryable).toBe(true)
    expect(errEvent!.failure?.dispatchOutcome).toBeUndefined()
  })

  it('非 2xx 错误体无限流 → 超时后取消 reader 并结束 attempt', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start() {
        /* 永不输出也不结束 */
      },
      cancel() {
        cancelled = true
      }
    })
    vi.stubGlobal('fetch', async () => new Response(body, { status: 503 }))

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const last = events[events.length - 1]
    expect(last?.type).toBe('error')
    expect(String((last as { error?: string })?.error ?? '')).toMatch(/http_retryable|503/)
    expect(cancelled).toBe(true)
  })

  it('用户取消时立即取消 reader，避免遗留语义计时器', async () => {
    let cancelled = false
    const controller = new AbortController()
    const body = new ReadableStream<Uint8Array>({
      start() {
        /* 永不输出 */
      },
      cancel() {
        cancelled = true
      }
    })
    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const iter = client.chat(
      [{ role: 'user', content: 'hello' }],
      undefined,
      { abortSignal: controller.signal, transportTimeouts: { ...FAST, firstByteMs: 1_000 } }
    )[Symbol.asyncIterator]()
    const next = iter.next()
    setTimeout(() => controller.abort(), 20)
    const result = await next
    // 成功路径先 yield wire_snapshot，再 message_start
    expect(result.value.type).toBe('wire_snapshot')
    const startEvent = await iter.next()
    expect(startEvent.value.type).toBe('message_start')
    const cancelledEvent = await iter.next()
    expect(cancelledEvent.value.type).toBe('cancelled')
    expect(cancelled).toBe(true)
  })

  it('HTTP 200 SSE 内嵌 400/参数错误不再按瞬态错误盲目重试', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = JSON.stringify({
          error: { type: 'invalid_request_error', code: 400, message: 'messages[2].content cannot be empty' }
        })
        controller.enqueue(encoder.encode(`data: ${chunk}\n\n`))
        controller.close()
      }
    })
    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const errEvent = events.find(e => e.type === 'error') as Extract<ChatEvent, { type: 'error' }> | undefined
    expect(errEvent).toBeDefined()
    expect(errEvent!.error).toContain('cannot be empty')
    expect(errEvent!.failure?.retryable).toBe(false)
  })

  it('HTTP 200 非 SSE JSON 错误体（如 MiniMax base_resp）直接暴露原错误且不重试', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(JSON.stringify({ base_resp: { status_code: 2013, status_msg: 'invalid params, empty content' } }))
        )
        controller.close()
      }
    })
    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const errEvent = events.find(e => e.type === 'error') as Extract<ChatEvent, { type: 'error' }> | undefined
    expect(errEvent).toBeDefined()
    expect(errEvent!.error).toContain('invalid params')
    expect(errEvent!.failure?.retryable).toBe(false)
  })

  it('本地非法 URL/Header 异常立即终止，不伪装成可重试网络重置', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Failed to execute fetch: Invalid character in header content')
    })

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const errEvent = events.find(e => e.type === 'error') as Extract<ChatEvent, { type: 'error' }> | undefined
    expect(errEvent).toBeDefined()
    expect(errEvent!.failure?.retryable).toBe(false)
  })

  it('MiniMax base_resp 1002 按限流自动重试，1004/2049 才按鉴权终止', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = JSON.stringify({ base_resp: { status_code: 1002, status_msg: 'rate limit' } })
        controller.enqueue(encoder.encode(`data: ${chunk}\n\n`))
        controller.close()
      }
    })
    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const errEvent = events.find(e => e.type === 'error') as Extract<ChatEvent, { type: 'error' }> | undefined
    expect(errEvent).toBeDefined()
    expect(errEvent!.failure?.kind).toBe('rate_limit')
    expect(errEvent!.failure?.retryable).toBe(true)
  })

  it.each([
    [1004, 'not authorized'],
    [2049, 'invalid API Key']
  ])('MiniMax base_resp %i 按鉴权失败终止', async (statusCode, statusMsg) => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = JSON.stringify({ base_resp: { status_code: statusCode, status_msg: statusMsg } })
        controller.enqueue(encoder.encode(`data: ${chunk}\n\n`))
        controller.close()
      }
    })
    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const errEvent = events.find(e => e.type === 'error') as Extract<ChatEvent, { type: 'error' }> | undefined
    expect(errEvent).toBeDefined()
    expect(errEvent!.failure?.kind).toBe('auth')
    expect(errEvent!.failure?.retryable).toBe(false)
  })

  it.each([
    [1113, 'Insufficient balance or no resource package', 'provider_billing', false],
    [1302, 'Rate limit reached for requests', 'rate_limit', true],
    [1214, 'Parameter temperature is invalid', 'unknown', false]
  ] as const)('Z.AI chunk.error 业务码 %i 保持既有分类', async (code, message, kind, retryable) => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = JSON.stringify({ error: { code: String(code), message } })
        controller.enqueue(encoder.encode(`data: ${chunk}\n\n`))
        controller.close()
      }
    })
    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const errEvent = events.find(e => e.type === 'error') as Extract<ChatEvent, { type: 'error' }> | undefined
    expect(errEvent).toBeDefined()
    expect(errEvent!.failure?.kind).toBe(kind)
    expect(errEvent!.failure?.retryable).toBe(retryable)
  })

  it('MiniMax base_resp 精确匹配业务码，21002 不命中 1002 的鉴权语义', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(JSON.stringify({ base_resp: { status_code: 21002, status_msg: 'vendor specific upstream failure' } }))
        )
        controller.close()
      }
    })
    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const events = await collectWithDeadline(client, 2_000)
    const errEvent = events.find(e => e.type === 'error') as Extract<ChatEvent, { type: 'error' }> | undefined
    expect(errEvent).toBeDefined()
    expect(errEvent!.failure?.kind).toBe('provider_unavailable')
    expect(errEvent!.failure?.retryable).toBe(true)
  })

  it('HTTP 200 SSE 内嵌错误是单个终态事件，不追加 EOF 网络重置', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = JSON.stringify({
          error: { type: 'rate_limit_error', code: 429, message: 'too many requests' }
        })
        controller.enqueue(encoder.encode(`data: ${chunk}\n\n`))
        controller.close()
      }
    })
    vi.stubGlobal('fetch', async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    )

    const client = new OpenAICompatibleModelClient(config)
    const iterator = client.chat(
      [{ role: 'user', content: 'hello' }],
      undefined,
      { transportTimeouts: FAST }
    )[Symbol.asyncIterator]()
    const events: ChatEvent[] = []
    while (true) {
      const next = await iterator.next()
      if (next.done) break
      events.push(next.value)
    }

    const errors = events.filter(e => e.type === 'error') as Extract<ChatEvent, { type: 'error' }>[]
    expect(errors).toHaveLength(1)
    expect(errors[0].failure?.kind).toBe('rate_limit')
    expect(errors[0].error).not.toMatch(/SSE ended before model completion/)
  })
})
