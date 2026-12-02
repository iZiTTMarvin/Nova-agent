/**
 * 模型边界对抗性契约测试（真实 loopback HTTP 服务 + 真实客户端 + 真实 StreamProcessor）。
 * 覆盖实机与协议边界暴露的 429/400 重试风暴、本地消费异常、HTML 拦截页、
 * SSE 可选空格方言、分段内容数组、确定性网络/TLS 错误与接口地址规范化。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { describe, it, expect } from 'vitest'
import { OpenAICompatibleModelClient } from '../../../../src/runtime/model/OpenAICompatibleModelClient'
import { fetchProviderModels } from '../../../../src/runtime/model/fetchProviderModels'
import { ModelClientPool } from '../../../../src/runtime/model/ModelClientPool'
import { transportErrorToChatEvent } from '../../../../src/runtime/model/ModelTransport'
import { StreamProcessor } from '../../../../src/runtime/agent/stream/StreamProcessor'
import { RecoveryStateMachine } from '../../../../src/runtime/agent/recovery/RecoveryStateMachine'
import { CacheDiagnostics } from '../../../../src/runtime/model/cacheDiagnostics'
import { HookManager } from '../../../../src/runtime/agent/core/HookManager'
import { identitySummaryProjection } from '../../../../src/test-support/builders/identitySummaryProjection'
import {
  formatTerminalErrorMessage,
  resolveTerminalErrorActions,
  REMOTE_RESULT_UNKNOWN_NOTICE
} from '../../../../src/shared/session/terminalErrorBlocks'
import type { AgentContext } from '../../../../src/runtime/agent/core/AgentContext'
import type { AgentEvent } from '../../../../src/runtime/agent/types'
import type { ModelClient } from '../../../../src/runtime/model/ModelClient'
import type { ChatEvent } from '../../../../src/runtime/model/types'

function createNativeContext(): AgentContext {
  return {
    messages: [{ role: 'user', content: 'hi' }],
    systemPrompt: '',
    toolRegistry: null,
    dialect: 'native',
    mode: 'default',
    workingDir: null,
    shellPath: undefined,
    binDirs: [],
    sessionStore: null,
    sessionId: null,
    artifactStore: null,
    readState: { readFiles: new Set() } as unknown as AgentContext['readState'],
    compactionLevel: 0,
    lastEstimatedTokens: 0,
    compactionState: null,
    skillsTokenBudget: 0
  }
}

async function withStrictHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (ctx: { baseUrl: string; hits: () => number; paths: () => string[] }) => Promise<void>
): Promise<void> {
  let hitCount = 0
  const seenPaths: string[] = []
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    hitCount += 1
    seenPaths.push(`${req.method ?? ''} ${req.url ?? ''}`)
    handler(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('server failed to bind port')
  try {
    await run({
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      hits: () => hitCount,
      paths: () => seenPaths
    })
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

function createStreamHarness(
  client: ModelClient,
  opts?: {
    emitContextBreakdown?: () => void
    onCompaction?: (mode: 'standard' | 'aggressive') => Promise<boolean>
  }
) {
  const emitted: AgentEvent[] = []
  const sleeps: number[] = []
  const compactions: string[] = []
  const pool = new ModelClientPool({
    primary: client,
    primaryConfig: { baseUrl: 'http://contract-test', apiKey: 'test', modelId: 'test-model' }
  })
  const processor = new StreamProcessor({
    modelPool: pool,
    recovery: new RecoveryStateMachine(),
    cacheDiagnostics: new CacheDiagnostics(),
    emit: event => emitted.push(event),
    emitContextBreakdown: opts?.emitContextBreakdown ?? (() => {}),
    runOverflowCompaction: async mode => {
      compactions.push(mode)
      return opts?.onCompaction ? opts.onCompaction(mode) : false
    },
    hookManager: new HookManager()
  })

  async function drive() {
    let calls = 0
    let result: Awaited<ReturnType<StreamProcessor['run']>> = { kind: 'cancelled' }
    for (let i = 0; i < 30; i++) {
      calls += 1
      result = await processor.run({
        messageId: 'msg_contract',
        chatMessages: [{ role: 'user', content: 'hi' }],
        nativeTools: undefined,
        context: createNativeContext(),
        signal: undefined,
        summaryProjection: identitySummaryProjection,
        isCancelled: () => false,
        sleep: async ms => { sleeps.push(ms) }
      })
      if (result.kind !== 'retry') break
    }
    return { result, calls }
  }

  return { emitted, sleeps, compactions, drive }
}

describe('模型边界对抗性契约', () => {
  it('HTTP 429 + Retry-After + TPM 文案遵守退避并展示真实停止文案，不无退避连发', async () => {
    await withStrictHttpServer(
      (_req, res) => {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' })
        res.end(
          JSON.stringify({
            error: {
              message:
                'Rate limit reached for gpt-4o on tokens per min (TPM): Limit 30000, Used 29000, Requested 5000.'
            }
          })
        )
      },
      async ({ baseUrl, hits }) => {
        const client = new OpenAICompatibleModelClient({ baseUrl, apiKey: 'k', modelId: 'm' })
        const harness = createStreamHarness(client)
        const { result } = await harness.drive()

        expect(result.kind).toBe('error')
        expect(hits()).toBe(10)
        expect(harness.sleeps).toHaveLength(9)
        expect(harness.sleeps.every(ms => ms === 30_000)).toBe(true)
        expect(harness.emitted.some(e => e.type === 'recovery_state' && e.state.kind === 'retrying')).toBe(true)
        const display = formatTerminalErrorMessage(result.kind === 'error' ? result.error : '')
        expect(display).toContain('自动重试已停止')
        expect(display).not.toContain('稍等会自动重试')
      }
    )
  })

  it('HTTP 400 确定性参数错误（含 output token limit）只发 1 次并展示具体原因', async () => {
    await withStrictHttpServer(
      (_req, res) => {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              message: "Invalid 'max_tokens': this model supports a maximum output token limit of 8192."
            }
          })
        )
      },
      async ({ baseUrl, hits }) => {
        const client = new OpenAICompatibleModelClient({ baseUrl, apiKey: 'k', modelId: 'm' })
        const harness = createStreamHarness(client)
        const { result } = await harness.drive()

        expect(result.kind).toBe('error')
        expect(hits()).toBe(1)
        expect(harness.sleeps).toEqual([])
        const display = formatTerminalErrorMessage(result.kind === 'error' ? result.error : '')
        expect(display).toContain('HTTP 400')
        expect(display).toContain('output token limit')
        expect(resolveTerminalErrorActions(result.kind === 'error' ? result.error : '')).toEqual([
          'open-settings',
          'export-diagnostics'
        ])
      }
    )
  })

  it('HTTP 400 非常规英文与中文上下文溢出均可触发 standard → aggressive 压缩，不盲目重发 11 次', async () => {
    for (const message of [
      "This model's maximum request token limit is 128000 tokens. However, your request contains 130000 tokens.",
      '输入过长，超过最大上下文限制'
    ]) {
      await withStrictHttpServer(
        (_req, res) => {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message } }))
        },
        async ({ baseUrl, hits }) => {
          const client = new OpenAICompatibleModelClient({ baseUrl, apiKey: 'k', modelId: 'm' })
          const harness = createStreamHarness(client)
          const { result } = await harness.drive()

          expect(result.kind).toBe('error')
          expect(hits()).toBe(1)
          expect(harness.compactions).toEqual(['standard', 'aggressive'])
          const display = formatTerminalErrorMessage(result.kind === 'error' ? result.error : '')
          expect(display).toContain('上下文预算')
        }
      )
    }
  })

  it('消费侧与生成器本地 TypeError 不伪装为 network_reset，不重放付费请求', async () => {
    let generatorCalls = 0
    const buggyGeneratorClient: ModelClient = {
      chat() {
        generatorCalls += 1
        return (async function* (): AsyncIterable<ChatEvent> {
          yield { type: 'text_delta', delta: '半截正文' }
          throw new TypeError("Cannot read properties of undefined (reading 'toolName')")
        })()
      },
      updateConfig: () => {}
    }
    const genHarness = createStreamHarness(buggyGeneratorClient)
    const genOut = await genHarness.drive()
    expect(genOut.result.kind).toBe('error')
    expect(generatorCalls).toBe(1)
    expect(formatTerminalErrorMessage(genOut.result.kind === 'error' ? genOut.result.error : '')).not.toBe(
      REMOTE_RESULT_UNKNOWN_NOTICE
    )

    let consumerCalls = 0
    const normalClient: ModelClient = {
      chat() {
        consumerCalls += 1
        return (async function* (): AsyncIterable<ChatEvent> {
          yield { type: 'text_delta', delta: '正文' }
          yield {
            type: 'usage',
            usage: {
              uncachedInputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 5,
              rawUsage: {},
              usageDialect: 'openai',
              cacheReadReport: 'unreported',
              promptTokens: 10
            }
          } as unknown as ChatEvent
        })()
      },
      updateConfig: () => {}
    }
    const consumerHarness = createStreamHarness(normalClient, {
      emitContextBreakdown: () => {
        throw new TypeError("Cannot read properties of undefined (reading 'budget')")
      }
    })
    const consumerOut = await consumerHarness.drive()
    expect(consumerOut.result.kind).toBe('error')
    expect(consumerCalls).toBe(1)
    expect(formatTerminalErrorMessage(consumerOut.result.kind === 'error' ? consumerOut.result.error : '')).not.toBe(
      REMOTE_RESULT_UNKNOWN_NOTICE
    )
  })

  it('HTTP 200 HTML 代理拦截页只发 1 次并提示非预期响应格式与摘要', async () => {
    await withStrictHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><head><title>Corporate Proxy Blocked</title></head><body>Access denied</body></html>')
      },
      async ({ baseUrl, hits }) => {
        const client = new OpenAICompatibleModelClient({ baseUrl, apiKey: 'k', modelId: 'm' })
        const harness = createStreamHarness(client)
        const { result } = await harness.drive()

        expect(result.kind).toBe('error')
        expect(hits()).toBe(1)
        const display = formatTerminalErrorMessage(result.kind === 'error' ? result.error : '')
        expect(display).toContain('text/html')
        expect(display).toContain('Corporate Proxy Blocked')
        expect(display).not.toBe(REMOTE_RESULT_UNKNOWN_NOTICE)
      }
    )
  })

  it('无空格与混合空格 SSE 正文完整交付，不静默丢内容记为完成', async () => {
    for (const doneLine of ['data:[DONE]\n\n', 'data: [DONE]\n\n']) {
      await withStrictHttpServer(
        (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            [
              'data:{"choices":[{"index":0,"delta":{"content":"SPEC_SSE_OK"},"finish_reason":null}]}\n\n',
              'data:{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
              doneLine
            ].join('')
          )
        },
        async ({ baseUrl, hits }) => {
          const client = new OpenAICompatibleModelClient({ baseUrl, apiKey: 'k', modelId: 'm' })
          const harness = createStreamHarness(client)
          const { result } = await harness.drive()

          expect(hits()).toBe(1)
          expect(result.kind).toBe('assistant')
          if (result.kind === 'assistant') {
            expect(result.assistantContent).toBe('SPEC_SSE_OK')
          }
        }
      )
    }
  })

  it('delta.content 分段对象数组正确提取文本，不产出 [object Object]', async () => {
    await withStrictHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          [
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    content: [
                      { type: 'text', text: '第一段' },
                      { type: 'text', text: '第二段' }
                    ]
                  },
                  finish_reason: null
                }
              ]
            })}\n\n`,
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n'
          ].join('')
        )
      },
      async ({ baseUrl }) => {
        const client = new OpenAICompatibleModelClient({ baseUrl, apiKey: 'k', modelId: 'm' })
        const harness = createStreamHarness(client)
        const { result } = await harness.drive()

        expect(result.kind).toBe('assistant')
        if (result.kind === 'assistant') {
          expect(result.assistantContent).toBe('第一段第二段')
          expect(result.assistantContent).not.toContain('[object Object]')
        }
      }
    )
  })

  it('只收到 : keepalive 注释行就断开的 SSE 归类为可重试断流，并在下一次尝试恢复', async () => {
    let attempt = 0
    await withStrictHttpServer(
      (_req, res) => {
        attempt += 1
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        if (attempt === 1) {
          res.end(': keepalive\n\n')
          return
        }
        res.end(
          [
            'data: {"choices":[{"index":0,"delta":{"content":"KEEPALIVE_RECOVERED"},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n'
          ].join('')
        )
      },
      async ({ baseUrl, hits }) => {
        const client = new OpenAICompatibleModelClient({ baseUrl, apiKey: 'k', modelId: 'm' })
        const harness = createStreamHarness(client)
        const { result } = await harness.drive()

        expect(hits()).toBe(2)
        expect(result.kind).toBe('assistant')
        if (result.kind === 'assistant') {
          expect(result.assistantContent).toBe('KEEPALIVE_RECOVERED')
        }
      }
    )
  })

  it('SSE 结尾无换行时仍完整解析最后一段 JSON 正文与 finish_reason', async () => {
    await withStrictHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.end(
          'data: {"choices":[{"index":0,"delta":{"content":"前半句"},"finish_reason":null}]}\n' +
          'data:{"choices":[{"index":0,"delta":{"content":"末尾无换行"},"finish_reason":"stop"}]}'
        )
      },
      async ({ baseUrl, hits }) => {
        const client = new OpenAICompatibleModelClient({ baseUrl, apiKey: 'k', modelId: 'm' })
        const harness = createStreamHarness(client)
        const { result } = await harness.drive()

        expect(hits()).toBe(1)
        expect(result.kind).toBe('assistant')
        if (result.kind === 'assistant') {
          expect(result.assistantContent).toBe('前半句末尾无换行')
        }
      }
    )
  })

  it('确定性 DNS/TLS/连接拒绝错误立即终止（retryable=false），瞬态断流仍可重试', () => {
    const deterministicErrors = [
      Object.assign(new Error('getaddrinfo ENOTFOUND bad.invalid'), { code: 'ENOTFOUND' }),
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }),
      new Error('net::ERR_NAME_NOT_RESOLVED'),
      new Error('net::ERR_CERT_AUTHORITY_INVALID'),
      Object.assign(new Error('self signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
      Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
      Object.assign(new Error('write EPROTO SSL routines:ssl3_get_record:wrong version number'), { code: 'EPROTO' })
    ]
    for (const err of deterministicErrors) {
      const ev = transportErrorToChatEvent(err, { headersReceived: false })
      expect(ev.type).toBe('error')
      if (ev.type === 'error') {
        expect(ev.failure?.kind).toBe('network')
        expect(ev.failure?.retryable).toBe(false)
        expect(ev.failure?.dispatchOutcome).toBeUndefined()
      }
    }

    const transientErrors = [
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      new Error('net::ERR_CONNECTION_RESET')
    ]
    for (const err of transientErrors) {
      const ev = transportErrorToChatEvent(err, { headersReceived: false })
      expect(ev.type).toBe('error')
      if (ev.type === 'error') {
        expect(ev.failure?.kind).toBe('network')
        expect(ev.failure?.retryable).toBe(true)
      }
    }
  })

  it('粘贴完整 /v1/chat/completions 地址时，拉取模型列表与发起对话均命中严格路由', async () => {
    await withStrictHttpServer(
      (req, res) => {
        if (req.method === 'GET' && req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'strict-model-1' }] }))
          return
        }
        if (req.method === 'POST' && req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            'data: {"choices":[{"index":0,"delta":{"content":"ROUTE_OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
          )
          return
        }
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: `unexpected ${req.method} ${req.url}` } }))
      },
      async ({ baseUrl, paths }) => {
        const pastedFullEndpoint = `${baseUrl}/chat/completions/`
        const fetched = await fetchProviderModels({ baseUrl: pastedFullEndpoint, apiKey: 'test-key' })
        expect(fetched).toEqual({ ok: true, modelIds: ['strict-model-1'] })

        const client = new OpenAICompatibleModelClient({
          baseUrl: pastedFullEndpoint,
          apiKey: 'test-key',
          modelId: 'strict-model-1'
        })
        const harness = createStreamHarness(client)
        const { result } = await harness.drive()
        expect(result.kind).toBe('assistant')
        if (result.kind === 'assistant') {
          expect(result.assistantContent).toBe('ROUTE_OK')
        }
        expect(paths()).toEqual(['GET /v1/models', 'POST /v1/chat/completions'])
      }
    )
  })
})
