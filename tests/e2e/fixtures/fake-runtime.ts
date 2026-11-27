import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { BROWSER_VISION_PROBE_MARKER } from '../../../src/runtime/browser/visionProbe'

type JsonObject = Record<string, unknown>
type TurnFactory = (record: RecordedRequest) => FakeTurn | Promise<FakeTurn | null> | null

export type FakeTurn =
  | {
      kind: 'text'
      text: string
      reasoning?: string
      chunks?: string[]
      chunkDelayMs?: number
    }
  | {
      kind: 'tool'
      name: string
      arguments: JsonObject
      callId?: string
      reasoning?: string
      /** 提供时按顺序分片发送 JSON.stringify(arguments) 的切片，模拟流式参数 */
      argumentChunks?: string[]
      chunkDelayMs?: number
    }
  | {
      kind: 'hold'
      id: string
      text: string
      reasoning?: string
      /** 等待释放之前先发出的正文；缺省仍发空串占位 */
      before?: string
      usage?: JsonObject
    }
  | {
      kind: 'error'
      status: number
      retryAfterSeconds?: number
      body?: JsonObject
    }
  | {
      kind: 'raw'
      events: Array<{ payload: JsonObject | '[DONE]'; delayMs?: number }>
    }
  | {
      /** 已回 200 并吐出部分正文后直接断开连接，模拟中途断流 */
      kind: 'drop'
      chunks: string[]
    }
  | {
      /** 原样返回任意 HTTP 状态、Content-Type 与响应体，用于验证非标准 SSE/代理页等对抗输入 */
      kind: 'raw_response'
      status?: number
      contentType: string
      body: string
    }

export interface RecordedRequest {
  path: string
  body: JsonObject
  aborted: boolean
  authorization?: string
}

interface Deferred {
  promise: Promise<void>
  resolve: () => void
}

function createDeferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

function writeSse(res: ServerResponse, payload: JsonObject | '[DONE]'): void {
  const data = payload === '[DONE]' ? '[DONE]' : JSON.stringify(payload)
  res.write(`data: ${data}\n\n`)
}

function contentChunk(content: string): JsonObject {
  return {
    choices: [
      {
        index: 0,
        delta: { content },
        finish_reason: null
      }
    ]
  }
}

function reasoningChunk(reasoningContent: string): JsonObject {
  return {
    choices: [
      {
        index: 0,
        delta: { reasoning_content: reasoningContent },
        finish_reason: null
      }
    ]
  }
}

function finishChunk(reason: 'stop' | 'tool_calls' = 'stop'): JsonObject {
  return {
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: reason
      }
    ]
  }
}

async function readJson(req: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return {}
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('request body must be an object')
  }
  return parsed as JsonObject
}

/** Chromium 禁止 fetch 访问的受限端口（命中会直接报 net::ERR_UNSAFE_PORT）。 */
const CHROMIUM_UNSAFE_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080
])

export class FakeRuntime {
  readonly requests: RecordedRequest[] = []

  private readonly turns: FakeTurn[] = []
  private turnFactory: TurnFactory | null = null
  /** 按请求体标记路由的独立回合队列：父子并发派遣时各自保持确定性顺序 */
  private readonly lanes: Array<{ marker: string; turns: FakeTurn[] }> = []
  private readonly holds = new Map<string, Deferred>()
  private readonly sockets = new Set<Socket>()
  /** 设置后校验 Authorization 头，不匹配直接 401（覆盖首次配置错 Key 的链路） */
  private expectedApiKey: string | undefined
  private readonly server = createServer((req, res) => {
    void this.handle(req, res)
  })
  private closed = false

  private constructor() {
    this.server.on('connection', socket => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
  }

  static async start(): Promise<FakeRuntime> {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const runtime = new FakeRuntime()
      await new Promise<void>((resolve, reject) => {
        runtime.server.once('error', reject)
        runtime.server.listen(0, '127.0.0.1', () => {
          runtime.server.off('error', reject)
          resolve()
        })
      })
      const address = runtime.server.address()
      if (address && typeof address !== 'string' && !CHROMIUM_UNSAFE_PORTS.has(address.port)) {
        return runtime
      }
      await runtime.close()
    }
    throw new Error('failed to bind a Chromium-safe ephemeral port for FakeRuntime')
  }

  get baseUrl(): string {
    const address = this.server.address()
    if (!address || typeof address === 'string') {
      throw new Error('fake runtime is not listening')
    }
    return `http://127.0.0.1:${address.port}/v1`
  }

  enqueue(...turns: FakeTurn[]): void {
    this.turns.push(...turns)
  }

  setTurnFactory(factory: TurnFactory | null): void {
    this.turnFactory = factory
  }

  setExpectedApiKey(key: string | undefined): void {
    this.expectedApiKey = key
  }

  /**
   * 建立按请求体标记路由的回合队列：请求体 JSON 含 marker 的请求消耗本队列，
   * 其余请求仍走默认 FIFO。用于后台派遣时把父子请求编排成确定性顺序。
   */
  enqueueLane(marker: string, ...turns: FakeTurn[]): void {
    let lane = this.lanes.find(candidate => candidate.marker === marker)
    if (!lane) {
      lane = { marker, turns: [] }
      this.lanes.push(lane)
    }
    lane.turns.push(...turns)
  }

  release(id: string): void {
    const gate = this.holds.get(id)
    if (!gate) {
      throw new Error(`unknown hold: ${id}`)
    }
    gate.resolve()
  }

  async waitForRequestCount(count: number, timeoutMs = 5_000): Promise<void> {
    await this.waitUntil(() => this.requests.length >= count, timeoutMs, `request count >= ${count}`)
  }

  async waitForAbortCount(count: number, timeoutMs = 5_000): Promise<void> {
    await this.waitUntil(
      () => this.requests.filter(request => request.aborted).length >= count,
      timeoutMs,
      `aborted request count >= ${count}`
    )
  }

  async close(): Promise<void> {
    // E2E 内跨多次 Electron 启动共享同一实例：close 幂等，避免二次关闭报错。
    if (this.closed) return
    this.closed = true
    for (const gate of this.holds.values()) {
      gate.resolve()
    }
    this.holds.clear()
    for (const socket of this.sockets) {
      socket.destroy()
    }
    await new Promise<void>(resolve => {
      this.server.close(() => resolve())
    })
  }

  private async waitUntil(
    predicate: () => boolean,
    timeoutMs: number,
    description: string
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for ${description}`)
      }
      await delay(25)
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET' && req.url === '/v1/models') {
      if (
        this.expectedApiKey !== undefined &&
        req.headers.authorization !== `Bearer ${this.expectedApiKey}`
      ) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'nova-e2e-model', object: 'model' }]
        })
      )
      return
    }

    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'not found' } }))
      return
    }

    let body: JsonObject
    try {
      body = await readJson(req)
    } catch (error) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: String(error) } }))
      return
    }

    const record: RecordedRequest = {
      path: req.url,
      body,
      aborted: false,
      authorization: req.headers.authorization
    }
    this.requests.push(record)

    if (
      this.expectedApiKey !== undefined &&
      req.headers.authorization !== `Bearer ${this.expectedApiKey}`
    ) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
      return
    }

    if (JSON.stringify(body).includes(BROWSER_VISION_PROBE_MARKER)) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive'
      })
      writeSse(res, contentChunk('{"ok":true}'))
      writeSse(res, finishChunk())
      writeSse(res, '[DONE]')
      res.end()
      return
    }

    const raw = JSON.stringify(body)
    const override = (await Promise.resolve(this.turnFactory?.(record) ?? null)) ?? null
    const lane = this.lanes.find(candidate => raw.includes(candidate.marker) && candidate.turns.length > 0)
    const turn = override ?? lane?.turns.shift() ?? this.turns.shift() ?? { kind: 'text', text: 'NOVA_E2E_DEFAULT' }

    if (turn.kind === 'raw_response') {
      res.writeHead(turn.status ?? 200, { 'content-type': turn.contentType })
      res.end(turn.body)
      return
    }

    if (turn.kind === 'error') {
      res.writeHead(turn.status, {
        'content-type': 'application/json',
        ...(turn.retryAfterSeconds === undefined ? {} : { 'retry-after': String(turn.retryAfterSeconds) })
      })
      res.end(
        JSON.stringify(
          turn.body ?? {
            error: {
              message: `fake provider error ${turn.status}`
            }
          }
        )
      )
      return
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive'
    })

    let finished = false
    const abortController = new AbortController()
    res.on('close', () => {
      if (!finished) {
        record.aborted = true
        abortController.abort()
        if (turn.kind === 'hold') this.holds.get(turn.id)?.resolve()
      }
    })

    try {
      if (turn.kind === 'text') {
        if (turn.reasoning) writeSse(res, reasoningChunk(turn.reasoning))
        const chunks = turn.chunks ?? [turn.text]
        for (const chunk of chunks) {
          if (turn.chunkDelayMs) await delay(turn.chunkDelayMs, undefined, { signal: abortController.signal })
          if (res.destroyed) return
          writeSse(res, contentChunk(chunk))
        }
        writeSse(res, finishChunk())
        writeSse(res, '[DONE]')
        finished = true
        res.end()
        return
      }

      if (turn.kind === 'drop') {
        for (const chunk of turn.chunks) writeSse(res, contentChunk(chunk))
        await delay(50)
        res.destroy()
        return
      }

      if (turn.kind === 'tool') {
        if (turn.reasoning) writeSse(res, reasoningChunk(turn.reasoning))
        const chunks = turn.argumentChunks ?? [JSON.stringify(turn.arguments)]
        for (let index = 0; index < chunks.length; index += 1) {
          if (index > 0 && turn.chunkDelayMs) {
            await delay(turn.chunkDelayMs, undefined, { signal: abortController.signal })
          }
          if (res.destroyed) return
          writeSse(res, {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    index === 0
                      ? {
                          index: 0,
                          id: turn.callId ?? 'call_e2e',
                          type: 'function',
                          function: { name: turn.name, arguments: chunks[index] }
                        }
                      : { index: 0, function: { arguments: chunks[index] } }
                  ]
                },
                finish_reason: null
              }
            ]
          })
        }
        writeSse(res, finishChunk('tool_calls'))
        writeSse(res, '[DONE]')
        finished = true
        res.end()
        return
      }

      if (turn.kind === 'hold') {
        const gate = createDeferred()
        this.holds.set(turn.id, gate)
        if (turn.reasoning) writeSse(res, reasoningChunk(turn.reasoning))
        writeSse(res, contentChunk(turn.before ?? ''))
        await gate.promise
        this.holds.delete(turn.id)
        if (res.destroyed) return
        writeSse(res, contentChunk(turn.text))
        writeSse(res, { ...finishChunk(), ...(turn.usage ? { usage: turn.usage } : {}) })
        writeSse(res, '[DONE]')
        finished = true
        res.end()
        return
      }

      for (const event of turn.events) {
        if (event.delayMs) await delay(event.delayMs, undefined, { signal: abortController.signal })
        if (res.destroyed) return
        writeSse(res, event.payload)
      }
      if (!turn.events.some(event => event.payload === '[DONE]')) {
        writeSse(res, '[DONE]')
      }
      finished = true
      res.end()
    } catch (error) {
      if (!res.destroyed) {
        res.destroy(error as Error)
      }
    }
  }
}

export async function startFakeRuntime(): Promise<FakeRuntime> {
  return FakeRuntime.start()
}
