/**
 * StdioMcpClient — 基于换行分隔 JSON-RPC 2.0 的本地 stdio MCP 客户端。
 *
 * 安全与生命周期不变量：
 * 1. 未信任工作区（trustedWorkspace !== true）拒绝拉起任何外部子进程；
 * 2. 环境变量走显式安全白名单，不透传宿主 API 密钥或云凭据；
 * 3. 支持 AbortSignal 立即取消在途请求并发送 notifications/cancelled，不泄漏监听与定时器；
 * 4. close() 幂等终止子进程并收敛全部在途 Promise。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { resolve } from 'node:path'
import type {
  McpCallContentBlock,
  McpClientPort,
  McpRawToolDefinition,
  McpServerConfig,
  McpToolCallResponse
} from './types'

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const MCP_PROTOCOL_VERSION = '2024-11-05'

const SAFE_MCP_ENV_ALLOWLIST = new Set([
  'path',
  'pathext',
  'systemroot',
  'systemdrive',
  'comspec',
  'windir',
  'temp',
  'tmp',
  'tmpdir',
  'home',
  'userprofile',
  'homedrive',
  'homepath',
  'lang',
  'lc_all',
  'node_env',
  'tz'
])

function buildSafeMcpEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (SAFE_MCP_ENV_ALLOWLIST.has(key.toLowerCase())) {
      out[key] = value
    }
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      out[key] = value
    }
  }
  return out
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  cleanup: () => void
}

export class StdioMcpClient implements McpClientPort {
  readonly serverId: string
  readonly workspaceRoot: string
  private readonly config: McpServerConfig
  private readonly requestTimeoutMs: number
  private child: ChildProcessWithoutNullStreams | null = null
  private initialized = false
  private closed = false
  private connectPromise: Promise<void> | null = null
  private connectWaiters = 0
  private connectHandshakeAbort: AbortController | null = null
  private closePromise: Promise<void> | null = null
  private nextId = 1
  private stdoutBuffer = ''
  private readonly pending = new Map<number, PendingRpc>()

  constructor(config: McpServerConfig) {
    if (!config.trustedWorkspace) {
      throw new Error(`受限或未信任工作区禁止启动 MCP 服务: ${config.id}`)
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,48}$/.test(config.id)) {
      throw new Error(`非法 MCP 服务标识: ${config.id}`)
    }
    if (!config.command.trim()) {
      throw new Error(`MCP 服务缺少启动命令: ${config.id}`)
    }
    this.config = config
    this.serverId = config.id
    this.workspaceRoot = resolve(config.workspaceRoot)
    this.requestTimeoutMs = Math.max(200, config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new Error(`MCP 客户端已关闭: ${this.serverId}`)
    if (this.initialized) return
    if (signal?.aborted) {
      const err = new Error('MCP 请求已取消')
      err.name = 'AbortError'
      throw err
    }

    if (!this.connectPromise) {
      const handshakeAbort = new AbortController()
      this.connectWaiters = 0
      this.connectHandshakeAbort = handshakeAbort
      const handshake = this.performConnect(handshakeAbort.signal)
      // 防止所有等待方提前取消后出现未捕获拒绝
      handshake.catch(() => undefined)
      this.connectPromise = handshake
    }

    const activeHandshake = this.connectPromise
    const activeAbort = this.connectHandshakeAbort
    this.connectWaiters += 1

    return await new Promise<void>((resolveConnect, rejectConnect) => {
      let settled = false
      const releaseWaiter = (): number => {
        this.connectWaiters = Math.max(0, this.connectWaiters - 1)
        return this.connectWaiters
      }
      const onAbort = (): void => {
        if (settled) return
        settled = true
        const remaining = releaseWaiter()
        const abortErr = new Error('MCP 请求已取消')
        abortErr.name = 'AbortError'
        if (remaining === 0 && activeAbort && !activeAbort.signal.aborted) {
          activeAbort.abort()
          void activeHandshake.catch(() => undefined).finally(() => rejectConnect(abortErr))
          return
        }
        rejectConnect(abortErr)
      }

      signal?.addEventListener('abort', onAbort, { once: true })
      activeHandshake.then(
        () => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          releaseWaiter()
          resolveConnect()
        },
        (err) => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          releaseWaiter()
          rejectConnect(err)
        }
      )
    })
  }

  private async performConnect(signal: AbortSignal): Promise<void> {
    let child: ChildProcessWithoutNullStreams | null = null
    try {
      if (this.closed) throw new Error(`MCP 客户端已关闭: ${this.serverId}`)
      this.stdoutBuffer = ''
      child = spawn(this.config.command, [...(this.config.args ?? [])], {
        cwd: this.workspaceRoot,
        env: buildSafeMcpEnv(this.config.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
      this.child = child

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => this.handleStdoutChunk(chunk))
      child.stderr.resume()
      child.stdin.on('error', () => {
        // 管道写入错误由 child error/exit 或请求异常统一收敛
      })
      const spawnedChild = child
      child.on('error', (err) => {
        if (this.child === spawnedChild) {
          this.child = null
          this.initialized = false
        }
        this.failAllPending(new Error(`MCP 服务启动失败 (${this.serverId}): ${err.message}`))
      })
      child.on('exit', (code, sig) => {
        if (this.child === spawnedChild) {
          this.child = null
          this.initialized = false
        }
        this.failAllPending(new Error(`MCP 服务已退出 (${this.serverId}, code=${code ?? 'null'}, signal=${sig ?? 'null'})`))
      })

      await this.request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'nova-agent', version: '0.2.0' }
      }, signal)

      if (this.closed || this.child !== spawnedChild) {
        throw new Error(`MCP 客户端已关闭: ${this.serverId}`)
      }
      this.notify('notifications/initialized', {})
      this.initialized = true
    } catch (err) {
      this.initialized = false
      if (child) {
        if (this.child === child) {
          this.child = null
        }
        await this.terminateChild(child)
      }
      throw err
    } finally {
      this.connectPromise = null
      this.connectHandshakeAbort = null
    }
  }

  async listTools(signal?: AbortSignal): Promise<readonly McpRawToolDefinition[]> {
    await this.connect(signal)
    const result = await this.request('tools/list', {}, signal) as { tools?: unknown }
    if (!result || typeof result !== 'object' || !Array.isArray(result.tools)) {
      return []
    }
    const defs: McpRawToolDefinition[] = []
    for (const entry of result.tools) {
      if (!entry || typeof entry !== 'object') continue
      const candidate = entry as Record<string, unknown>
      if (typeof candidate.name !== 'string' || !candidate.name.trim()) continue
      defs.push({
        name: candidate.name.trim(),
        description: typeof candidate.description === 'string' ? candidate.description : undefined,
        inputSchema: candidate.inputSchema
      })
    }
    return defs
  }

  async callTool(
    remoteName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<McpToolCallResponse> {
    await this.connect(signal)
    const result = await this.request('tools/call', { name: remoteName, arguments: args }, signal) as {
      content?: unknown
      isError?: unknown
    }
    const content: McpCallContentBlock[] = []
    if (result && typeof result === 'object' && Array.isArray(result.content)) {
      for (const item of result.content) {
        if (!item || typeof item !== 'object') continue
        const block = item as Record<string, unknown>
        if (typeof block.type === 'string') {
          content.push({
            type: block.type,
            ...(typeof block.text === 'string' ? { text: block.text } : {})
          })
        }
      }
    }
    return {
      content,
      isError: result?.isError === true
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      await this.closePromise
      return
    }
    this.closed = true
    this.initialized = false
    const pendingHandshake = this.connectPromise
    this.connectHandshakeAbort?.abort()
    this.failAllPending(new Error(`MCP 客户端已关闭: ${this.serverId}`))
    const child = this.child
    this.child = null

    this.closePromise = (async () => {
      if (child) {
        await this.terminateChild(child)
      }
      if (pendingHandshake) {
        await pendingHandshake.catch(() => undefined)
      }
    })()
    await this.closePromise
  }

  private async terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    try {
      child.stdin.end()
    } catch {
      // 忽略已关闭管道
    }
    if (child.pid === undefined) return
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          resolveExit()
        }, 1_500)
        timer.unref?.()
        child.once('exit', () => {
          clearTimeout(timer)
          resolveExit()
        })
        try {
          child.kill()
        } catch {
          clearTimeout(timer)
          resolveExit()
        }
      })
    }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.child.killed || !this.child.stdin.writable) return
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    } catch {
      // 通知写失败由后续 exit 事件收敛
    }
  }

  private request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (this.closed || !this.child || this.child.killed || !this.child.stdin.writable) {
      return Promise.reject(new Error(`MCP 服务不可用: ${this.serverId}`))
    }
    if (signal?.aborted) {
      const err = new Error('MCP 请求已取消')
      err.name = 'AbortError'
      return Promise.reject(err)
    }

    const id = this.nextId++
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        entry.cleanup()
        this.notify('notifications/cancelled', { requestId: id, reason: 'timeout' })
        rejectPromise(new Error(`MCP 请求超时 (${this.serverId}/${method}, ${this.requestTimeoutMs}ms)`))
      }, this.requestTimeoutMs)
      timer.unref?.()

      const onAbort = (): void => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        entry.cleanup()
        this.notify('notifications/cancelled', { requestId: id, reason: 'cancelled' })
        const err = new Error('MCP 请求已取消')
        err.name = 'AbortError'
        rejectPromise(err)
      }

      signal?.addEventListener('abort', onAbort, { once: true })
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }

      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, cleanup })
      try {
        this.child!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (err) {
        this.pending.delete(id)
        cleanup()
        rejectPromise(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk
    let newlineIndex = this.stdoutBuffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1)
      if (line) {
        this.handleMessageLine(line)
      }
      newlineIndex = this.stdoutBuffer.indexOf('\n')
    }
  }

  private handleMessageLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const msg = parsed as { id?: unknown; result?: unknown; error?: { message?: unknown; code?: unknown } }
    if (typeof msg.id !== 'number') return
    const pending = this.pending.get(msg.id)
    if (!pending) return
    this.pending.delete(msg.id)
    pending.cleanup()
    if (msg.error) {
      const detail = typeof msg.error.message === 'string' ? msg.error.message : 'JSON-RPC error'
      pending.reject(new Error(`MCP 调用失败 (${this.serverId}): ${detail}`))
      return
    }
    pending.resolve(msg.result)
  }

  private failAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      entry.cleanup()
      entry.reject(error)
    }
  }
}
