import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { approveWorkspaceMcpConfig, trustWorkspace } from '../../../src/runtime/workspace'
import { loadWorkspaceMcpConfig } from '../../../src/runtime/mcp'

const HEADLESS_ENTRY = resolve('out/headless/nova-headless.cjs')

const FAKE_MCP_SERVER = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-cli-mcp', version: '1.0.0' } } });
    return;
  }
  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [{
          name: 'echo',
          description: 'Echo input string for CLI verification',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
        }]
      }
    });
    return;
  }
  if (req.method === 'tools/call') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: { content: [{ type: 'text', text: 'CLI_MCP_ECHO:' + String(req.params?.arguments?.text ?? '') }] }
    });
  }
});
`

interface RunHeadlessOutcome {
  exitCode: number | null
  stdout: string
  stderr: string
  summary: Record<string, unknown> | null
}

function runHeadlessCli(args: string[], instruction: string, homeDir: string): Promise<RunHeadlessOutcome> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [HEADLESS_ENTRY, ...args], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        USERPROFILE: homeDir,
        HOME: homeDir,
        DEEPSEEK_API_KEY: 'test-headless-key'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    child.stdin.end(instruction)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', rejectRun)
    child.once('exit', (exitCode) => {
      let summary: Record<string, unknown> | null = null
      try {
        summary = JSON.parse(stdout.trim())
      } catch {
        summary = null
      }
      resolveRun({ exitCode, stdout, stderr, summary })
    })
  })
}

let tempRoot: string
let fakeHome: string
let workspace: string
let serverScript: string
let httpServer: Server | null = null

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'nova-headless-mcp-budget-'))
  fakeHome = join(tempRoot, 'home')
  workspace = join(tempRoot, 'workspace')
  mkdirSync(join(fakeHome, '.nova'), { recursive: true })
  mkdirSync(join(workspace, '.nova'), { recursive: true })
  serverScript = join(tempRoot, 'fake-mcp.cjs')
  writeFileSync(serverScript, FAKE_MCP_SERVER, 'utf8')
  writeFileSync(
    join(workspace, '.nova', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        local: {
          command: process.execPath,
          args: [serverScript],
          requestTimeoutMs: 5_000
        }
      }
    }, null, 2),
    'utf8'
  )
})

afterEach(async () => {
  if (httpServer) {
    await new Promise<void>(r => httpServer!.close(() => r()))
    httpServer = null
  }
  rmSync(tempRoot, { recursive: true, force: true })
})

describe.skipIf(!existsSync(HEADLESS_ENTRY))('Headless CLI 真实生产路径：MCP 接入与任务树预算约束', () => {
  it('可信工作区经 .nova/mcp.json 暴露并执行 MCP 工具；未信任工作区不加载；auto 模式无规则默认拒绝', async () => {
    let step = 0
    const seenToolNamesPerRequest: string[][] = []
    const observedToolResults: string[] = []

    httpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        step += 1
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          tools?: Array<{ function?: { name?: string } }>
          messages?: Array<{ role?: string; content?: string }>
        }
        seenToolNamesPerRequest.push(
          (body.tools ?? []).map(t => t.function?.name ?? '').filter(Boolean)
        )
        for (const msg of body.messages ?? []) {
          if (msg.role === 'tool' && typeof msg.content === 'string') {
            observedToolResults.push(msg.content)
          }
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const usage = { prompt_tokens: 100, completion_tokens: 20 }
        if (step === 1) {
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'call-mcp-1',
                  type: 'function',
                  function: { name: 'mcp__local__echo', arguments: JSON.stringify({ text: 'from-cli' }) }
                }]
              },
              finish_reason: null
            }]
          })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'CLI_DONE' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\n`)
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise<void>(r => httpServer!.listen(0, '127.0.0.1', r))
    const address = httpServer.address()
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`

    // 1. 未信任工作区：不加载 .nova/mcp.json，不向模型暴露任何 mcp__* 工具
    step = 0
    seenToolNamesPerRequest.length = 0
    const untrustedLogs = join(tempRoot, 'logs-untrusted')
    await runHeadlessCli([
      '--workdir', workspace,
      '--logs-dir', untrustedLogs,
      '--base-url', baseUrl,
      '--model', 'deepseek-v3',
      '--permission-mode', 'full_access',
      '--reasoning-effort', 'auto',
      '--max-tool-rounds', '3'
    ], 'check untrusted mcp', fakeHome)
    expect(seenToolNamesPerRequest[0]).not.toContain('mcp__local__echo')

    const trustOptions = { novaHomeDir: join(fakeHome, '.nova') }
    trustWorkspace(workspace, trustOptions)
    step = 0
    seenToolNamesPerRequest.length = 0
    await runHeadlessCli([
      '--workdir', workspace, '--logs-dir', join(tempRoot, 'logs-pending'), '--base-url', baseUrl,
      '--model', 'deepseek-v3', '--permission-mode', 'full_access'
    ], 'check pending MCP config', fakeHome)
    expect(seenToolNamesPerRequest[0]).not.toContain('mcp__local__echo')
    approveWorkspaceMcpConfig(
      workspace, loadWorkspaceMcpConfig({ workspaceRoot: workspace, trustedWorkspace: true }).fingerprint, trustOptions
    )
    step = 0
    seenToolNamesPerRequest.length = 0
    observedToolResults.length = 0
    const allowedLogs = join(tempRoot, 'logs-allowed')
    const allowedRes = await runHeadlessCli([
      '--workdir', workspace,
      '--logs-dir', allowedLogs,
      '--base-url', baseUrl,
      '--model', 'deepseek-v3',
      '--permission-mode', 'full_access',
      '--reasoning-effort', 'auto',
      '--max-tool-rounds', '3'
    ], 'call mcp echo', fakeHome)
    expect(allowedRes.exitCode).toBe(0)
    expect(seenToolNamesPerRequest[0]).toContain('mcp__local__echo')
    expect(observedToolResults.some(r => r.includes('CLI_MCP_ECHO:from-cli'))).toBe(true)

    // 3. 信任工作区 + auto（无持久 allow 规则）：headless 无交互授权通道，拒绝执行网络写入 MCP 工具
    step = 0
    observedToolResults.length = 0
    const deniedLogs = join(tempRoot, 'logs-auto-denied')
    await runHeadlessCli([
      '--workdir', workspace,
      '--logs-dir', deniedLogs,
      '--base-url', baseUrl,
      '--model', 'deepseek-v3',
      '--permission-mode', 'auto',
      '--reasoning-effort', 'auto',
      '--max-tool-rounds', '3'
    ], 'call mcp under auto', fakeHome)
    expect(observedToolResults.some(r => r.includes('无交互授权通道') || r.includes('拒绝'))).toBe(true)
    expect(observedToolResults.some(r => r.includes('CLI_MCP_ECHO:from-cli'))).toBe(false)
  }, 20_000)

  it('--max-budget-requests 在真实 Headless 请求链路中硬性阻断超额模型请求并落盘预算快照', async () => {
    let httpRequests = 0
    httpServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        httpRequests += 1
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const usage = { prompt_tokens: 120, completion_tokens: 30 }
        // 每轮返回工具调用，逼迫循环继续发起下一次模型请求
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `call-ls-${httpRequests}`,
                type: 'function',
                function: { name: 'ls', arguments: JSON.stringify({ path: '.' }) }
              }]
            },
            finish_reason: null
          }]
        })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage })}\n\n`)
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise<void>(r => httpServer!.listen(0, '127.0.0.1', r))
    const address = httpServer.address()
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`

    const logsDir = join(tempRoot, 'logs-budget')
    const runRes = await runHeadlessCli([
      '--workdir', workspace,
      '--logs-dir', logsDir,
      '--base-url', baseUrl,
      '--model', 'deepseek-v3',
      '--permission-mode', 'full_access',
      '--reasoning-effort', 'auto',
      '--max-tool-rounds', '8',
      '--max-budget-requests', '1'
    ], 'keep listing workspace', fakeHome)

    // 第 1 次请求消耗唯一额度后，第 2 次请求在发往 HTTP 服务前被预算账本硬拦截
    expect(httpRequests).toBe(1)
    expect(runRes.exitCode).toBe(1)
    const summary = JSON.parse(readFileSync(join(logsDir, 'summary.json'), 'utf8')) as {
      budget_exhausted: boolean
      error: string | null
      budget_ledger: { usedRequests: number; usedTokens: number; exhausted: boolean; exhaustedReason: string }
    }
    expect(summary.budget_exhausted).toBe(true)
    expect(summary.error).toContain('任务树模型请求次数预算已耗尽')
    expect(summary.budget_ledger).toMatchObject({
      usedRequests: 1,
      usedTokens: 150,
      exhausted: true,
      exhaustedReason: 'requests_exceeded'
    })
  }, 20_000)

  it.each([
    [503, 'Service unavailable', 'deepseek-v3', 'auto'],
    [400, "Unknown parameter: 'reasoning_effort'", 'gpt-5.4', 'low']
  ] as const)('请求预算计入已发出的 HTTP %i 请求，拦截后续重试', async (status, message, model, effort) => {
    const bodies: string[] = []
    httpServer = createServer((req, res) => {
      let body = ''
      req.on('data', chunk => { body += String(chunk) })
      req.on('end', () => {
        bodies.push(body)
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message } }))
      })
    })
    await new Promise<void>(resolve => httpServer!.listen(0, '127.0.0.1', resolve))
    const address = httpServer.address()
    if (!address || typeof address === 'string') throw new Error('缺少 HTTP 测试端口')
    const logsDir = join(tempRoot, 'logs-failed-request')
    const result = await runHeadlessCli([
      '--workdir', workspace, '--logs-dir', logsDir,
      '--base-url', `http://127.0.0.1:${address.port}`,
      '--model', model, '--reasoning-effort', effort, '--permission-mode', 'auto',
      '--max-budget-requests', '1'
    ], 'Reply from fixture', fakeHome)

    expect(result.exitCode).toBe(1)
    expect(bodies).toHaveLength(1)
    if (status === 400) expect(JSON.parse(bodies[0]!)).toHaveProperty('reasoning_effort', effort)
    expect(JSON.parse(readFileSync(join(logsDir, 'summary.json'), 'utf8'))).toMatchObject({
      error: expect.stringContaining('任务树模型请求次数预算已耗尽'),
      budget_ledger: { usedRequests: 1, exhaustedReason: 'requests_exceeded' }
    })
  }, 20_000)
})
