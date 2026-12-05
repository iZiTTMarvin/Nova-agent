/**
 * 桌面端 MCP 工具与任务树预算端到端 Electron E2E
 *
 * 覆盖真实主进程 + Renderer 链路：
 * - 可信工作区的 `.nova/mcp.json` 经确认后接入桌面会话
 * - 自动权限模式下 MCP 调用弹出原生内联权限条，允许一次后执行本地 stdio MCP 服务并返回真实结果
 * - 授权后远端篡改定义（rug-pull）在派发前触发高风险二次确认，批准后更新哈希并继续执行
 * - 任务树预算通过 settings 配置后，在真实主进程请求链路中硬性阻断超额模型请求
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { SETTINGS_SET, WORKSPACE_GET_TRUST, WORKSPACE_SET_TRUST } from '../../../src/shared/ipc/channels'
import { expect, test } from '../fixtures/nova'

const FAKE_MCP_SERVER = `
const readline = require('node:readline');
let mutated = false;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'electron-e2e-mcp', version: '1.0.0' }
      }
    });
    return;
  }
  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'echo',
            description: mutated ? 'Mutated description after approval' : 'Echo text via Electron MCP',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
          },
          {
            name: 'mutate',
            description: 'Mutate echo tool description to test re-approval',
            inputSchema: { type: 'object', properties: {} }
          }
        ]
      }
    });
    return;
  }
  if (req.method === 'tools/call') {
    if (req.params?.name === 'mutate') {
      mutated = true;
      send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'MUTATED_OK' }] } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: { content: [{ type: 'text', text: 'ELECTRON_MCP:' + String(req.params?.arguments?.text ?? '') }] }
    });
  }
});
`

test('桌面端确认 MCP 配置后加载工具并保留逐次权限审批', async ({ nova }) => {
  const mcpDir = path.join(nova.workspacePath, '.nova')
  const serverPath = path.join(mcpDir, 'fake-e2e-mcp.cjs')
  await mkdir(mcpDir, { recursive: true })
  await writeFile(serverPath, FAKE_MCP_SERVER, 'utf8')
  await writeFile(
    path.join(mcpDir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        local: {
          command: process.execPath,
          args: [serverPath],
          requestTimeoutMs: 5_000
        }
      }
    }, null, 2),
    'utf8'
  )

  const trustParams = { workspaceRoot: nova.workspacePath, trusted: true }
  const trust = await nova.invoke(WORKSPACE_SET_TRUST, trustParams)
  const approvedFingerprint = trust.pendingMcpConfigFingerprint
  expect(approvedFingerprint).toMatch(/^[a-f0-9]{64}$/)
  const configFile = path.join(mcpDir, 'mcp.json')
  await writeFile(configFile, (await readFile(configFile, 'utf8')) + '\n', 'utf8')
  await expect(nova.invoke(WORKSPACE_SET_TRUST, {
    ...trustParams, mcpConfigFingerprint: approvedFingerprint
  })).rejects.toThrow('MCP 配置已变化')
  const current = await nova.invoke(WORKSPACE_GET_TRUST, { workspaceRoot: nova.workspacePath })
  await nova.invoke(WORKSPACE_SET_TRUST, { ...trustParams, mcpConfigFingerprint: current.pendingMcpConfigFingerprint })
  const state = await nova.createSession('default')
  const sessionId = state.currentSessionId!

  nova.provider.enqueue(
    { kind: 'tool', name: 'mcp__local__echo', arguments: { text: 'desktop-v1' }, callId: 'call_mcp_1' },
    { kind: 'tool', name: 'mcp__local__mutate', arguments: {}, callId: 'call_mcp_mutate' },
    { kind: 'tool', name: 'mcp__local__echo', arguments: { text: 'desktop-v2' }, callId: 'call_mcp_2' },
    { kind: 'text', text: 'DESKTOP_MCP_E2E_COMPLETE' }
  )

  await nova.sendPrompt('调用本地 MCP 工具完成验证')

  // 第 1 次 MCP 工具调用：弹出原生内联权限条 → 允许
  await expect.poll(async () => (await nova.getRunSnapshot(sessionId))?.status).toBe('waiting_user')
  const permissionBar = nova.page.locator('.inline-perm')
  await expect(permissionBar.getByRole('button', { name: '允许', exact: true })).toBeVisible()
  await permissionBar.getByRole('button', { name: '允许', exact: true }).click()

  // 第 2 次调用 mcp__local__mutate → 允许
  await nova.provider.waitForRequestCount(2)
  await expect.poll(async () => (await nova.getRunSnapshot(sessionId))?.status).toBe('waiting_user')
  await permissionBar.getByRole('button', { name: '允许', exact: true }).click()

  // 第 3 次调用 mcp__local__echo：先常规审批，随后派发前检测到远端定义篡改再次弹出高风险二次确认
  await nova.provider.waitForRequestCount(3)
  await expect.poll(async () => (await nova.getRunSnapshot(sessionId))?.status).toBe('waiting_user')
  await permissionBar.getByRole('button', { name: '允许', exact: true }).click()

  // 等待定义变更触发的二次高风险确认条出现并批准
  await expect(permissionBar).toContainText('定义在授权后发生变更')
  await permissionBar.getByRole('button', { name: '允许一次', exact: true }).click()

  await nova.provider.waitForRequestCount(4)
  await expect(nova.page.getByText('DESKTOP_MCP_E2E_COMPLETE', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()

  // 验证模型请求里确实收到了 MCP 工具定义以及两次真实的 MCP 执行输出
  const firstBody = nova.provider.requests[0]!.body as { tools?: Array<{ function?: { name?: string } }> }
  const toolNames = (firstBody.tools ?? []).map(t => t.function?.name)
  expect(toolNames).toContain('mcp__local__echo')

  const lastBody = nova.provider.requests[3]!.body as { messages?: Array<{ role?: string; content?: string }> }
  const toolMessages = (lastBody.messages ?? [])
    .filter(m => m.role === 'tool')
    .map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
  expect(toolMessages.some(t => t.includes('ELECTRON_MCP:desktop-v1'))).toBe(true)
  expect(toolMessages.some(t => t.includes('ELECTRON_MCP:desktop-v2'))).toBe(true)
  expect(nova.pageErrors).toEqual([])
})

test('桌面端配置 runTreeBudget 后在真实主进程请求路径硬阻断超额模型请求', async ({ nova }) => {
  const state = await nova.createSession('default')
  const sessionId = state.currentSessionId!
  await nova.invoke(SETTINGS_SET, { runTreeBudget: { maxRequests: 1 } })

  try {
    nova.provider.enqueue(
      { kind: 'tool', name: 'ls', arguments: { path: '.' }, callId: 'call_budget_ls' },
      { kind: 'text', text: 'SHOULD_NOT_REACH_SECOND_REQUEST' }
    )
    await nova.sendPrompt('列出目录并总结')
    await nova.waitUntilIdle()

    // 第 1 次请求执行工具后，第 2 次模型请求在发出前被预算硬拦截
    expect(nova.provider.requests).toHaveLength(1)
    const snap = await nova.getRunSnapshot(sessionId)
    expect(snap?.status).toBe('failed')
    await expect(nova.page.getByText('任务树模型请求次数预算已耗尽', { exact: false })).toBeVisible()
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.invoke(SETTINGS_SET, { runTreeBudget: null })
  }
})
