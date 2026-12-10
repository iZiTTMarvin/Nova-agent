/**
 * 后台子代理生命周期：后台接纳立即归还父执行权 → 空闲接力送达通知 →
 * task_wait 显式等待与子代理交互 → 并行批次汇总与等待授权自动展开 →
 * 单独停止与直连恢复 → 真实进程重启后的结果找回 →
 * 右栏详情复用主聊天轨迹与直连补充同步 → 崩溃恢复与精确结算。
 *
 * 父子会话共用 fake provider，但通过 enqueueLane 按请求体标记路由成独立回合队列：
 * 父回合顺序与子回合顺序各自确定，配合 hold 屏障把通知到达时机控制
 * 在 final answer / 停止 / 重启之间，不用 sleep 掩盖竞态。
 */
import { exec } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  LOAD_SESSION_MESSAGES,
  RUN_GET_SNAPSHOT,
  SAVE_MODEL_CONFIG,
  SETTINGS_SET,
  SUBAGENTS_CREATE,
  SUBAGENT_LIST_PROJECTIONS,
  WORKSPACE_SET_PERMISSION_MODE
} from '../../../src/shared/ipc/channels'
import type { Message, MessageBlock } from '../../../src/shared/session/types'
import type { SubAgentSpec } from '../../../src/shared/settings/types'
import {
  SUBAGENT_NICKNAME_LEXICON,
  type SubagentActivityProjection
} from '../../../src/shared/subagents'
import type { RunSnapshot } from '../../../src/shared/run/types'
import { expect, launchNova, test, waitForInspectorWidth, type NovaHarness } from '../fixtures/nova'

const PARENT_TEXT_AFTER_SPAWN = 'NOVA_E2E_BG_PARENT_AFTER_SPAWN'
const RELAY_ANSWER = 'NOVA_E2E_BG_RELAY_ANSWER'
const CHILD_REPORT = 'NOVA_E2E_BG_CHILD_REPORT'
const PARENT_TEXT_AFTER_WAIT = 'NOVA_E2E_BG_PARENT_AFTER_WAIT'
const CHILD_REPORT_AFTER_APPROVAL = 'NOVA_E2E_BG_CHILD_REPORT_APPROVED'
const CHILD_A_REPORT = 'NOVA_E2E_BATCH_CHILD_A_REPORT'
const AFTER_RESTART_ANSWER = 'NOVA_E2E_BG_AFTER_RESTART_ANSWER'

type ToolBlockView = Extract<MessageBlock, { type: 'tool' }>

interface ProbePreset {
  readonly id: string
  readonly name: string
  readonly marker: string
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function bgPreset(suffix: string, marker: string, allowedTools: string[]): ProbePreset & { spec: SubAgentSpec } {
  const id = `e2e-bg-${suffix}`
  const name = `E2E 后台探针 ${suffix.toUpperCase()}`
  return {
    id,
    name,
    marker,
    spec: {
      id,
      name,
      description: '后台子代理生命周期验证探针',
      enabled: true,
      allowedTools,
      prompt: `${marker} 检查工作区并汇报结论。`,
      maxToolRounds: 4
    }
  }
}

async function createPreset(
  nova: NovaHarness,
  spec: SubAgentSpec
): Promise<void> {
  await nova.invoke(SUBAGENTS_CREATE, {
    preset: spec,
    location: 'project',
    workspaceRoot: nova.workspacePath
  })
}

async function listProjections(
  nova: NovaHarness,
  parentSessionId: string
): Promise<SubagentActivityProjection[]> {
  return nova.invoke(SUBAGENT_LIST_PROJECTIONS, { parentSessionId })
}

async function loadMessages(nova: NovaHarness, sessionId: string): Promise<Message[]> {
  const result = await nova.invoke(LOAD_SESSION_MESSAGES, { sessionId, limit: 200 })
  return result.messages
}

function toolBlocks(messages: readonly Message[], toolName: string): ToolBlockView[] {
  return messages.flatMap(message =>
    (message.blocks ?? []).filter(
      (block): block is ToolBlockView => block.type === 'tool' && block.toolName === toolName
    )
  )
}

function messageTexts(messages: readonly Message[]): string[] {
  return messages.map(message => JSON.stringify(message.blocks ?? message.content))
}

async function currentSessionId(nova: NovaHarness): Promise<string> {
  const sessionId = (await nova.getWorkspace()).currentSessionId
  if (!sessionId) throw new Error('当前会话缺失')
  return sessionId
}

async function runSnapshot(
  nova: NovaHarness,
  sessionId: string,
  runId: string
): Promise<RunSnapshot | null> {
  const result = await nova.invoke(RUN_GET_SNAPSHOT, { sessionId, runId })
  return result.snapshot
}

async function expandTurnProcess(nova: NovaHarness, turnText: string): Promise<void> {
  const turn = nova.page
    .getByRole('article', { name: 'Message from assistant' })
    .filter({ hasText: turnText })
  await turn.getByRole('button', { name: /已工作/ }).click()
}

async function openStatus(nova: NovaHarness): Promise<void> {
  const capsule = nova.page.locator('.session-status__topbar-capsule')
  await waitForInspectorWidth(nova.page)
  await capsule.click({ trial: true })
  if ((await capsule.getAttribute('aria-expanded')) !== 'true') await capsule.click()
  await expect(capsule).toHaveAttribute('aria-expanded', 'true')
}

function chatRosterRow(nova: NovaHarness, nickname: string) {
  return nova.page.locator('.chat-panel .subagent-roster-row').filter({
    has: nova.page.locator('.subagent-name-chip', { hasText: nickname })
  })
}

function overviewSubagentRow(nova: NovaHarness, nickname: string) {
  return nova.page
    .locator('.session-status__section[aria-label="子代理"] .subagent-roster-row')
    .filter({ has: nova.page.locator('.subagent-name-chip', { hasText: nickname }) })
}

/** 仅在显式设置 CAPTURE_VISUAL_VERIFY_DIR 时写盘截图，常态测试不留大文件。 */
async function captureDualThemeVisuals(
  nova: NovaHarness,
  prefix: string,
  restoreView?: () => Promise<void>
): Promise<void> {
  const dir = process.env.CAPTURE_VISUAL_VERIFY_DIR
  if (!dir) return
  await mkdir(dir, { recursive: true })
  await nova.page.screenshot({ path: path.join(dir, `${prefix}-light.png`) })
  await nova.invoke(SETTINGS_SET, { theme: 'dark' })
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  await expect(nova.page.locator('html')).toHaveAttribute('data-theme', 'dark')
  if (restoreView) await restoreView()
  await nova.page.screenshot({ path: path.join(dir, `${prefix}-dark.png`) })
  await nova.invoke(SETTINGS_SET, { theme: 'light' })
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  await expect(nova.page.locator('html')).toHaveAttribute('data-theme', 'light')
  if (restoreView) await restoreView()
}

interface BgDispatch {
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly childRunId: string
  readonly nickname: string
  readonly title: string
}

/** 派遣后台探针并等父 turn 完成；子代理被 hold 屏障卡在运行中。 */
async function dispatchBackgroundChild(
  nova: NovaHarness,
  preset: ProbePreset & { spec: SubAgentSpec },
  holdId: string,
  description = '检查根目录'
): Promise<BgDispatch> {
  await createPreset(nova, preset.spec)
  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'task',
      arguments: {
        subagent_type: preset.id,
        description,
        task: 'NOVA_E2E_BG_TASK 检查根目录'
      },
      callId: 'call_bg_spawn'
    },
    { kind: 'text', text: PARENT_TEXT_AFTER_SPAWN }
  )
  nova.provider.enqueueLane(preset.marker, { kind: 'hold', id: holdId, text: CHILD_REPORT })

  await nova.sendPrompt('后台派遣子代理检查根目录，先继续别的事')
  await nova.waitUntilIdle()

  const parentSessionId = await currentSessionId(nova)
  const birth = (await listProjections(nova, parentSessionId)).find(
    projection => projection.profile.profileId === preset.id
  )
  if (!birth) throw new Error('后台派遣后未产生子代理投影')
  expect(SUBAGENT_NICKNAME_LEXICON).toContain(birth.nickname)
  expect(birth.title).toBe(description)
  return {
    parentSessionId,
    childSessionId: birth.childSessionId,
    childRunId: birth.childRunId,
    nickname: birth.nickname,
    title: birth.title
  }
}

/** 关闭主进程（走 will-quit 落盘路径），供同 profile 重启 */
async function quitGracefully(nova: NovaHarness): Promise<void> {
  const proc = nova.app.process()
  const closed = nova.app.waitForEvent('close', { timeout: 30_000 }).catch(() => undefined)
  await nova.app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => undefined)
  await nova.app.close().catch(() => undefined)
  await closed
  try {
    proc.kill()
  } catch {
    // 进程已退出，句柄失效
  }
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && proc.exitCode === null) {
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}

/** 强杀主进程模拟崩溃：绕过 will-quit，非终态 run 原样落盘供重启对账 */
async function crashAndRelaunch(
  nova: NovaHarness,
  testInfo: Parameters<typeof launchNova>[0],
  options: { skipWorkspaceSetup?: boolean } = {}
): Promise<NovaHarness> {
  const proc = nova.app.process()
  // 树杀：Windows 上仅杀主进程时，残留子进程可能继续持有单实例锁
  if (process.platform === 'win32') {
    await new Promise<void>(resolve => {
      exec(`taskkill /pid ${proc.pid} /T /F`, () => resolve())
    })
  } else {
    proc.kill('SIGKILL')
  }
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline && proc.exitCode === null && proc.signalCode === null) {
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  return launchNova(testInfo, options, {
    profileRoot: nova.profileRoot,
    workspacePath: nova.workspacePath,
    provider: nova.provider
  })
}

test('后台接纳立即归还父执行权；父结束后空闲接力自动送达通知且主代理获知名字与标题', async ({ nova }) => {
  const preset = bgPreset('relay', 'NOVA_E2E_BG_PROBE_RELAY_MARKER', ['ls'])
  const dispatch = await dispatchBackgroundChild(nova, preset, 'bg-relay-hold')

  // 父执行权已归还：最终回答可见，后台 child 仍在运行（accepted 不伪装完成）
  const birth = (await listProjections(nova, dispatch.parentSessionId)).find(
    projection => projection.childRunId === dispatch.childRunId
  )
  expect(birth?.execution).toBe('background_read_only')
  const midRun = await runSnapshot(nova, dispatch.childSessionId, dispatch.childRunId)
  expect(['running', 'queued']).toContain(midRun?.status ?? '')

  // 主代理收到的后台接纳工具结果里携带冻结名字与短标题
  const spawnResultRequest = nova.provider.requests.find(req =>
    JSON.stringify(req.body).includes(dispatch.childSessionId)
  )
  expect(spawnResultRequest).toBeTruthy()
  expect(JSON.stringify(spawnResultRequest!.body)).toContain(dispatch.nickname)
  expect(JSON.stringify(spawnResultRequest!.body)).toContain(dispatch.title)

  await openStatus(nova)
  const overviewSection = nova.page.locator('.session-status__section[aria-label="子代理"]')
  await expect(overviewSection).not.toContainText('@提及')
  await expect(overviewSection.locator('.agent-dot')).toHaveCount(0)
  await overviewSubagentRow(nova, dispatch.nickname).click()

  const childDetail = nova.page.getByRole('region', { name: '子代理详情' })
  await expect(childDetail).toBeVisible()
  await expect(childDetail.locator('.subagent-inspector__header .subagent-name-chip')).toHaveText(
    dispatch.nickname
  )
  await expect(childDetail.locator('.subagent-inspector__title')).toHaveText(dispatch.title)
  await expect(childDetail.getByRole('button', { name: '停止', exact: true })).toBeVisible()
  await expect(nova.page.locator('.chat-workspace .session-status')).toHaveAttribute('data-expanded', 'false')
  expect((await nova.getWorkspace()).currentSessionId).toBe(dispatch.parentSessionId)
  await childDetail.getByRole('button', { name: '返回', exact: true }).click()
  await expect(childDetail).toHaveCount(0)

  // 单个子代理在聊天里直接是单行列表行，不套汇总头
  await expandTurnProcess(nova, PARENT_TEXT_AFTER_SPAWN)
  await expect(nova.page.locator('.subagent-roster-group__header')).toHaveCount(0)
  const row = chatRosterRow(nova, dispatch.nickname)
  await expect(row).toHaveAttribute('aria-label', /正在工作|等待开始/)
  await expect(row).not.toContainText('已完成')
  expect(nova.provider.requests).toHaveLength(3)

  // 释放屏障：child 完成 → 空闲接力自动开父 turn 消费通知，且通知携带冻结名字
  nova.provider.enqueue({ kind: 'text', text: RELAY_ANSWER })
  nova.provider.release('bg-relay-hold')
  await nova.provider.waitForRequestCount(4)
  await nova.waitUntilIdle()

  await expect(nova.page.getByText(RELAY_ANSWER, { exact: false })).toBeVisible()
  const relayBody = JSON.stringify(nova.provider.requests[3]!.body)
  expect(relayBody).toContain(CHILD_REPORT)
  expect(relayBody).toContain(dispatch.nickname)

  const done = (await listProjections(nova, dispatch.parentSessionId)).find(
    projection => projection.childRunId === dispatch.childRunId
  )
  expect(done?.status).toBe('completed')
  expect(done?.summary ?? '').toContain(CHILD_REPORT)
  await nova.page
    .getByRole('button', { name: new RegExp(`${escapeRegExp(dispatch.nickname)} → 主代理`) })
    .click()
  await expect(childDetail.locator('[data-focused="true"]')).toContainText(CHILD_REPORT)

  // 通知不重复投递：无第 5 次请求
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(4)
  expect(nova.pageErrors).toEqual([])
})

test('审查结论经父会话压缩与重启后交给执行者，兄弟子会话仍互相隔离', async ({}, testInfo) => {
  let nova = await launchNova(testInfo)
  try {
    await nova.invoke(SAVE_MODEL_CONFIG, {
      baseUrl: nova.provider.baseUrl, apiKey: 'nova-e2e-key', modelId: 'MiniMax-M3',
      contextWindow: 40_000, cacheProfile: 'minimax', toolDialect: 'native'
    })
    const review = bgPreset('review-handoff', 'E2E_REVIEW_HANDOFF_MODEL', ['ls'])
    const implement = bgPreset('implementation-handoff', 'E2E_IMPLEMENTATION_HANDOFF_MODEL', ['subagent_read'])
    await createPreset(nova, review.spec)
    await createPreset(nova, implement.spec)
    const { currentSessionId: sessionId } = await nova.createSession('default')
    if (!sessionId) throw new Error('缺少父会话')
    const conclusion = 'REVIEW_FINAL_BUILD_FAILED'
    const followup = '根据上次的最终审查结论派执行者'
    nova.provider.setTurnFactory(({ body }) => {
      const last = Array.isArray(body.messages) ? body.messages.at(-1)?.content : undefined
      if (typeof last !== 'string') return null
      if (last.includes('请只总结上面被折叠的这一段对话')) return { kind: 'text', text: '审查已经完成，等待执行。' }
      if (last.includes('生成结构化交接') || last.includes('修正并收紧以下原始候选')) return {
        kind: 'text', text: JSON.stringify({ schemaVersion: 1, goal: '继续处理审查结果',
          nextActions: '派遣执行者', keyContext: '已完成审查', progress: conclusion, decisions: '按最终结论继续', facts: [] })
      }
      return null
    })

    nova.provider.enqueue({ kind: 'tool', name: 'task', callId: 'audit-a', arguments: {
      subagent_type: review.id, description: '审查构建', task: '审查构建结果'
    } }, { kind: 'text', text: 'REVIEW_DISPATCHED' })
    nova.provider.enqueueLane(review.marker, { kind: 'raw', events: [{ payload: { choices: [{ index: 0,
      delta: { content: 'REVIEW_INITIAL_BUILD_PASSED ' + 'early progress '.repeat(650),
        tool_calls: [{ index: 0, id: 'review-ls', type: 'function', function: { name: 'ls', arguments: '{"path":"."}' } }] },
      finish_reason: 'tool_calls'
    }] } }] }, { kind: 'hold', id: 'hold-final-a', text: conclusion })
    await nova.sendPrompt('派一次后台审查，给出最终结论后继续处理')
    await expect(nova.page.getByText('REVIEW_DISPATCHED', { exact: true })).toBeVisible()
    await nova.waitUntilIdle()
    const reviewer = (await listProjections(nova, sessionId)).find(item => item.profile.profileId === review.id)
    if (!reviewer) throw new Error('缺少审查者派遣记录')
    await expect.poll(() => nova.provider.requests.filter(request => JSON.stringify(request.body).includes(review.marker)).length)
      .toBe(2)
    nova.provider.enqueue({ kind: 'text', text: 'PARENT_RECEIVED_REVIEW ' + 'history '.repeat(13_000) })
    nova.provider.release('hold-final-a')
    await expect(nova.page.getByText('PARENT_RECEIVED_REVIEW', { exact: false })).toBeVisible()
    await nova.waitUntilIdle()
    const delivery = nova.provider.requests.find(({ body }) => Array.isArray(body.messages) && body.messages.some(message =>
      typeof message.content === 'string' && message.content.includes('[后台子任务通知]') && message.content.includes(reviewer.childRunId)))
    expect(delivery).toBeDefined()
    expect(JSON.stringify(delivery?.body.messages)).toContain(conclusion)

    nova.provider.enqueue({ kind: 'text', text: 'REVIEW_HISTORY_COMPACTED' })
    await nova.sendPrompt('继续整理审查历史')
    await expect(nova.page.getByText('REVIEW_HISTORY_COMPACTED', { exact: true })).toBeVisible()
    await nova.waitUntilIdle()
    const ledgerPath = path.join(nova.profileRoot, 'userData', 'sessions', sessionId, 'context-snapshot.json')
    const ledger: { entries: unknown[] } = JSON.parse(await readFile(ledgerPath, 'utf8'))
    expect(ledger.entries.length).toBeGreaterThan(0)

    await nova.app.close()
    nova = await launchNova(testInfo, { skipWorkspaceSetup: true }, nova)
    const requestStart = nova.provider.requests.length
    nova.provider.enqueue(
      { kind: 'tool', name: 'subagent_read', callId: 'list-children', arguments: { operation: 'list' } },
      { kind: 'tool', name: 'task', callId: 'execute-b', arguments: {
        subagent_type: implement.id, description: '执行最终判断', task: `根据最终结论 ${conclusion} 修复构建`
      } },
      { kind: 'text', text: 'IMPLEMENTATION_DISPATCHED' },
      { kind: 'text', text: 'IMPLEMENTATION_RETURNED' }
    )
    nova.provider.enqueueLane(
      implement.marker,
      { kind: 'tool', name: 'subagent_read', callId: 'list-sibling-from-b', arguments: { operation: 'list' } },
      { kind: 'tool', name: 'subagent_read', callId: 'read-sibling-a',
        arguments: { child_session_id: reviewer.childSessionId, operation: 'inspect' } },
      { kind: 'text', text: 'IMPLEMENTATION_READ_DENIED' }
    )
    await nova.sendPrompt(followup)
    await expect(nova.page.getByText('IMPLEMENTATION_RETURNED', { exact: true })).toBeVisible()
    await nova.waitUntilIdle()

    const parentRequestsAfterRestart = nova.provider.requests.slice(requestStart).filter(({ body }) =>
      !JSON.stringify(body).includes(implement.marker))
    const firstParentRequest = parentRequestsAfterRestart.find(({ body }) =>
      Array.isArray(body.messages) && typeof body.messages.at(-1)?.content === 'string' && body.messages.at(-1).content.includes(followup))
    expect(firstParentRequest).toBeDefined()
    expect(JSON.stringify(firstParentRequest?.body.messages)).toContain(conclusion)

    const readToolMessage = (body: Record<string, unknown>, callId: string): { content?: unknown } | undefined => {
      if (!Array.isArray(body.messages)) return undefined
      return body.messages.find(
        (message): message is { role?: string; tool_call_id?: string; content?: unknown } =>
          typeof message === 'object' && message !== null &&
          (message as { role?: unknown }).role === 'tool' &&
          (message as { tool_call_id?: unknown }).tool_call_id === callId
      )
    }

    const afterListRequest = parentRequestsAfterRestart.find(({ body }) => Boolean(readToolMessage(body, 'list-children')))
    expect(afterListRequest).toBeDefined()
    const listToolMessage = afterListRequest ? readToolMessage(afterListRequest.body, 'list-children') : undefined
    const listResult = JSON.parse(String(listToolMessage?.content ?? '{}'))
    expect(listResult).toMatchObject({ ok: true, operation: 'list', total: 1 })
    expect(listResult.subagents[0]).toMatchObject({
      childSessionId: reviewer.childSessionId,
      latestRunId: reviewer.childRunId,
      status: 'completed'
    })
    expect(listResult.subagents[0].summary).toContain(conclusion)

    const executorRequests = nova.provider.requests.filter(request => JSON.stringify(request.body).includes(implement.marker))
    expect(executorRequests).toHaveLength(3)
    expect(JSON.stringify(executorRequests[0].body.messages)).toContain(conclusion)
    const siblingListToolMessage = readToolMessage(executorRequests[1].body, 'list-sibling-from-b')
    expect(JSON.parse(String(siblingListToolMessage?.content ?? '{}'))).toMatchObject({
      ok: true,
      operation: 'list',
      total: 0,
      subagents: []
    })
    expect(JSON.stringify(executorRequests[2].body.messages)).toContain('只能读取当前会话派生出的子代理记录')
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.cleanup()
  }
})

test('task_wait 显式等待返回 waiting_user；父界面交互入口批准后子任务完成并接力', async ({ nova }) => {
  const preset = bgPreset('wait', 'NOVA_E2E_BG_PROBE_WAIT_MARKER', ['read'])
  const sessionId = await currentSessionId(nova)
  await nova.invoke(WORKSPACE_SET_PERMISSION_MODE, { sessionId, permissionMode: 'request_approval' })

  // 工作区外的可读文件：request_approval 下外部路径读取会向用户请求授权
  const externalPath = path.join(nova.profileRoot, 'home', 'external-note.txt')
  await writeFile(externalPath, 'NOVA_E2E_EXTERNAL_NOTE_CONTENT', 'utf8')

  await createPreset(nova, preset.spec)
  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'task',
      arguments: {
        subagent_type: preset.id,
        description: '读取外部说明',
        task: 'NOVA_E2E_WAIT_TASK 读取外部说明',
        background: true
      },
      callId: 'call_wait_spawn'
    },
    {
      kind: 'tool',
      name: 'task_wait',
      arguments: { all_unfinished: true, timeout_ms: 30_000 },
      callId: 'call_bg_wait'
    },
    { kind: 'text', text: PARENT_TEXT_AFTER_WAIT }
  )
  nova.provider.enqueueLane(
    preset.marker,
    { kind: 'tool', name: 'read', arguments: { path: externalPath }, callId: 'call_bg_read' },
    { kind: 'text', text: CHILD_REPORT_AFTER_APPROVAL }
  )

  await nova.sendPrompt('后台派遣子代理读取外部说明，并等待它需要处理的事情')
  await nova.waitUntilIdle()

  const child = (await listProjections(nova, sessionId)).find(
    projection => projection.profile.profileId === preset.id
  )
  if (!child) throw new Error('等待测试未生成子代理投影')

  // task_wait 及时返回 waiting_user，不把子交互伪造成完成
  const waitBlocks = toolBlocks(await loadMessages(nova, sessionId), 'task_wait')
  expect(waitBlocks).toHaveLength(1)
  expect(waitBlocks[0]!.status).toBe('success')
  expect(waitBlocks[0]!.result ?? '').toContain('waiting_user')
  expect(waitBlocks[0]!.result ?? '').toContain(child.nickname)

  // 子代理列表行显示等待授权，权限条贴在对应行下方且不重复
  await expandTurnProcess(nova, PARENT_TEXT_AFTER_WAIT)
  const row = chatRosterRow(nova, child.nickname)
  await expect(row).toHaveAttribute('aria-label', /等待授权/)
  const permBar = nova.page.locator('.subagent-roster-group__permission')
  await expect(permBar).toHaveCount(1)
  await expect(permBar).toBeVisible()
  await expect(permBar).toContainText('external-note.txt')

  // 批准 → 子任务继续并完成 → 空闲接力送达通知
  nova.provider.enqueue({ kind: 'text', text: RELAY_ANSWER })
  await permBar.locator('.inline-perm__btn--allow').click()
  await nova.provider.waitForRequestCount(6)
  await nova.waitUntilIdle()

  expect(JSON.stringify(nova.provider.requests[5]!.body)).toContain(CHILD_REPORT_AFTER_APPROVAL)
  const projections = (await listProjections(nova, sessionId)).find(
    projection => projection.profile.profileId === preset.id
  )
  expect(projections?.status).toBe('completed')
  expect(projections?.summary ?? '').toContain(CHILD_REPORT_AFTER_APPROVAL)
  expect(nova.pageErrors).toEqual([])
})

test('并行批次汇总组、等待授权自动展开、互异冻结名字与双主题可视化状态', async ({ nova }) => {
  await nova.page.setViewportSize({ width: 1440, height: 900 })
  const sessionId = await currentSessionId(nova)
  await nova.invoke(WORKSPACE_SET_PERMISSION_MODE, { sessionId, permissionMode: 'request_approval' })

  const externalPath = path.join(nova.profileRoot, 'home', 'external-batch-note.txt')
  await writeFile(externalPath, 'NOVA_E2E_EXTERNAL_BATCH_NOTE', 'utf8')

  const presetA = bgPreset('tri-a', 'NOVA_E2E_TRI_A_LANE', ['ls'])
  const presetB = bgPreset('tri-b', 'NOVA_E2E_TRI_B_LANE', ['ls'])
  const presetC = bgPreset('tri-c', 'NOVA_E2E_TRI_C_LANE', ['read'])
  await createPreset(nova, presetA.spec)
  await createPreset(nova, presetB.spec)
  await createPreset(nova, presetC.spec)

  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'batch_task',
      arguments: {
        background: true,
        items: [
          { itemId: 'item-a', profileId: presetA.id, description: '梳理目录结构', task: '检查工作区目录结构' },
          { itemId: 'item-b', profileId: presetB.id, description: '检查配置文件', task: '核对项目配置文件' },
          { itemId: 'item-c', profileId: presetC.id, description: '核对外部说明', task: '读取工作区外说明文件' }
        ]
      },
      callId: 'call_tri_batch'
    },
    { kind: 'text', text: 'NOVA_E2E_TRI_PARENT_AFTER_SPAWN' }
  )
  nova.provider.enqueueLane(presetA.marker, { kind: 'hold', id: 'tri-a-hold', text: 'NOVA_E2E_TRI_A_DONE' })
  nova.provider.enqueueLane(presetB.marker, { kind: 'hold', id: 'tri-b-hold', text: 'NOVA_E2E_TRI_B_DONE' })
  nova.provider.enqueueLane(
    presetC.marker,
    { kind: 'tool', name: 'read', arguments: { path: externalPath }, callId: 'call_tri_c_read' },
    { kind: 'text', text: 'NOVA_E2E_TRI_C_DONE' }
  )

  await nova.sendPrompt('并行派发三个子代理分别梳理目录、配置和外部说明')
  await nova.waitUntilIdle()

  // 等待 C 进入 waiting_user、B 进入 running，然后释放 A 完成，得到三态并存现场
  await expect
    .poll(async () => {
      const projections = await listProjections(nova, sessionId)
      const byProfile = new Map(projections.map(p => [p.profile.profileId, p]))
      return {
        count: projections.length,
        a: byProfile.get(presetA.id)?.status ?? '',
        b: byProfile.get(presetB.id)?.status ?? '',
        c: byProfile.get(presetC.id)?.status ?? ''
      }
    })
    .toMatchObject({ count: 3, c: 'waiting_user' })

  const initialProjections = await listProjections(nova, sessionId)
  const projA = initialProjections.find(p => p.profile.profileId === presetA.id)!
  const projB = initialProjections.find(p => p.profile.profileId === presetB.id)!
  const projC = initialProjections.find(p => p.profile.profileId === presetC.id)!

  // 同树内三个并行子代理名字互不相同，且均来自词表并带正确短标题
  const nicknames = [projA.nickname, projB.nickname, projC.nickname]
  expect(new Set(nicknames).size).toBe(3)
  for (const name of nicknames) {
    expect(SUBAGENT_NICKNAME_LEXICON).toContain(name)
  }
  expect(projA.title).toBe('梳理目录结构')
  expect(projB.title).toBe('检查配置文件')
  expect(projC.title).toBe('核对外部说明')

  // 父模型在 batch_task 接纳结果中收到了三个子代理的冻结名字与短标题
  const batchAckBody = nova.provider.requests
    .map(r => JSON.stringify(r.body))
    .find(raw => raw.includes(projA.childSessionId) && raw.includes(projB.childSessionId))
  expect(batchAckBody).toBeTruthy()
  for (const proj of [projA, projB, projC]) {
    expect(batchAckBody!).toContain(proj.nickname)
    expect(batchAckBody!).toContain(proj.title)
  }

  // 释放 A，让 A 完成后父空闲接力消费通知，形成「1 等待授权 + 1 运行中 + 1 完成」三态
  nova.provider.enqueue({ kind: 'text', text: 'NOVA_E2E_TRI_RELAY_A' })
  nova.provider.release('tri-a-hold')
  await expect(nova.page.getByText('NOVA_E2E_TRI_RELAY_A', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()

  await expandTurnProcess(nova, 'NOVA_E2E_TRI_PARENT_AFTER_SPAWN')
  const group = nova.page.locator('.subagent-roster-group').first()
  const header = group.locator('.subagent-roster-group__header')
  await expect(header).toBeVisible()
  // 有等待授权项时汇总组自动强制展开
  await expect(header).toHaveAttribute('aria-expanded', 'true')
  await expect(header).toContainText('3 个子代理')
  await expect(header).toContainText('1 等待授权')
  await expect(header).toContainText('1 运行中')
  await expect(header).toContainText('1 完成')

  const rows = group.locator('.subagent-roster-row')
  await expect(rows).toHaveCount(3)
  for (let i = 0; i < 3; i += 1) {
    const row = rows.nth(i)
    await expect(row.locator('button')).toHaveCount(0)
    await expect(row).not.toContainText('@')
    await expect(row).not.toContainText('E2E 后台探针')
    const hue = await row.locator('.subagent-name-chip').getAttribute('data-hue')
    expect(hue && hue !== 'neutral').toBe(true)
  }

  // 权限条仅在等待授权的那一行正下方出现一次
  const permBars = group.locator('.subagent-roster-group__permission')
  await expect(permBars).toHaveCount(1)
  await expect(permBars.first()).toContainText('external-batch-note.txt')

  await captureDualThemeVisuals(nova, 'subagent-three-states', async () => {
    await expandTurnProcess(nova, 'NOVA_E2E_TRI_PARENT_AFTER_SPAWN')
    await expect(nova.page.locator('.subagent-roster-group__permission')).toBeVisible()
  })

  // 批准 C 并释放 B，等待三项全部完成，再刷新页面确认冻结名字保持不变
  nova.provider.enqueue(
    { kind: 'text', text: 'NOVA_E2E_TRI_RELAY_BC_1' },
    { kind: 'text', text: 'NOVA_E2E_TRI_RELAY_BC_2' }
  )
  await permBars.locator('.inline-perm__btn--allow').click()
  nova.provider.release('tri-b-hold')
  await expect
    .poll(async () => {
      const projections = await listProjections(nova, sessionId)
      return projections.filter(p => p.status === 'completed').length
    })
    .toBe(3)
  await nova.waitUntilIdle()

  await nova.page.reload()
  await expect(nova.page.getByLabel('消息输入')).toBeVisible()
  const reloadedProjections = await listProjections(nova, sessionId)
  expect(reloadedProjections.find(p => p.profile.profileId === presetA.id)?.nickname).toBe(projA.nickname)
  expect(reloadedProjections.find(p => p.profile.profileId === presetB.id)?.nickname).toBe(projB.nickname)
  expect(reloadedProjections.find(p => p.profile.profileId === presetC.id)?.nickname).toBe(projC.nickname)
  expect(nova.pageErrors).toEqual([])
})

test('右栏详情复用主聊天轨迹、任务书折叠、顶栏几何防遮挡与直连补充同步主代理', async ({ nova }) => {
  await nova.page.setViewportSize({ width: 1440, height: 900 })
  const preset = bgPreset('inspector', 'NOVA_E2E_INSPECTOR_REUSE_LANE', ['ls', 'read'])
  await createPreset(nova, preset.spec)

  const taskBrief = '分析服务入口\n\n- 第一项检查\n- 第二项检查'
  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'task',
      arguments: {
        subagent_type: preset.id,
        description: '分析服务入口',
        task: taskBrief
      },
      callId: 'call_inspector_reuse'
    },
    { kind: 'text', text: 'NOVA_E2E_INSPECTOR_PARENT_SPAWNED' }
  )
  nova.provider.enqueueLane(
    preset.marker,
    {
      kind: 'tool',
      name: 'ls',
      arguments: { path: '.' },
      callId: 'call_inspector_ls',
      reasoning: '先扫描目录结构再核对核心标记文件'
    },
    {
      kind: 'tool',
      name: 'read',
      arguments: { path: 'e2e-marker.txt' },
      callId: 'call_inspector_read'
    },
    { kind: 'hold', id: 'inspector-reuse-hold', text: 'NOVA_E2E_INSPECTOR_CHILD_BEFORE_STEER' },
    { kind: 'text', text: 'NOVA_E2E_INSPECTOR_CHILD_AFTER_STEER' }
  )

  await nova.sendPrompt('派发后台子代理分析服务入口')
  await nova.waitUntilIdle()
  await nova.provider.waitForRequestCount(5, 15_000)

  const parentSessionId = await currentSessionId(nova)
  const child = (await listProjections(nova, parentSessionId)).find(
    p => p.profile.profileId === preset.id
  )
  if (!child) throw new Error('右栏详情用例未生成子代理投影')

  // 先打开标准右栏面板，后续点击「返回」应恢复该打开态
  await nova.page.getByRole('button', { name: '审阅、文件与浏览面板', exact: true }).click()
  await expect(nova.page.locator('.inspector-panel')).toHaveAttribute('aria-hidden', 'false')
  await expect(nova.page.locator('.inspector-panel__home')).toBeVisible()

  await expandTurnProcess(nova, 'NOVA_E2E_INSPECTOR_PARENT_SPAWNED')
  await chatRosterRow(nova, child.nickname).click()

  const inspector = nova.page.getByRole('region', { name: '子代理详情' })
  await expect(inspector).toBeVisible()
  await expect(inspector.getByRole('button', { name: '关闭详情' })).toHaveCount(0)
  await expect(inspector.locator('.subagent-inspector__header .subagent-name-chip')).toHaveText(
    child.nickname
  )
  await expect(inspector.locator('.subagent-inspector__title')).toHaveText('分析服务入口')
  await expect(inspector.locator('.subagent-inspector__subline')).toContainText(preset.name)
  await expect(inspector.locator('.subagent-inspector__subline')).toContainText('nova-e2e-model')
  await expect(inspector.locator('.subagent-inspector__subline')).toContainText(/\d+[sm]/)

  // 几何防遮挡：详情顶栏右侧按钮与标题不得被全局右栏开关遮挡
  const toggleBox = await nova.page.locator('.inspector-pinned-toggle').boundingBox()
  const stopBox = await inspector.getByRole('button', { name: '停止', exact: true }).boundingBox()
  const titleBox = await inspector.locator('.subagent-inspector__title').boundingBox()
  expect(toggleBox).not.toBeNull()
  expect(stopBox).not.toBeNull()
  expect(titleBox).not.toBeNull()
  expect(stopBox!.x + stopBox!.width).toBeLessThanOrEqual(toggleBox!.x)
  expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(toggleBox!.x)

  // 任务书默认折叠，点击展开为 Markdown；时间线复用主聊天回合管线且无原生 details
  await expect(inspector.locator('details')).toHaveCount(0)
  const briefButton = inspector.locator('.subagent-brief__summary').first()
  await expect(briefButton).toHaveAttribute('aria-expanded', 'false')
  await expect(briefButton).toContainText('任务书')
  await expect(inspector).not.toContainText('第二项检查')
  await briefButton.click()
  await expect(briefButton).toHaveAttribute('aria-expanded', 'true')
  await expect(inspector.locator('.subagent-brief__content .markdown-body')).toContainText('第二项检查')

  await expect(inspector.locator('[data-testid="turn-process-tree"]')).toBeVisible()
  const groupHeader = inspector.locator('.tool-call-group__header').first()
  await expect(groupHeader).toBeVisible()
  if ((await groupHeader.getAttribute('aria-expanded')) !== 'true') {
    await groupHeader.click()
  }
  await expect(inspector.locator('.thinking-block').first()).toBeVisible()
  await expect(inspector.locator('details')).toHaveCount(0)

  // 紧凑单行输入：无原生 resize: vertical 拖拽角，占位与按钮语义匹配
  const childInput = inspector.getByLabel('子代理输入')
  await expect(childInput).toHaveAttribute('rows', '1')
  await expect(childInput).toHaveAttribute('placeholder', '补充一句…')
  expect(await childInput.evaluate(el => getComputedStyle(el).resize)).toBe('none')

  await captureDualThemeVisuals(nova, 'subagent-inspector', async () => {
    await nova.page.getByRole('button', { name: '审阅、文件与浏览面板', exact: true }).click()
    await expandTurnProcess(nova, 'NOVA_E2E_INSPECTOR_PARENT_SPAWNED')
    await chatRosterRow(nova, child.nickname).click()
    await expect(inspector).toBeVisible()
  })

  // 用户在右栏直连补充：不唤醒空闲父会话，父下次发问时携带 [用户直接补充] 并在聊天留轻提示
  const steerText = '优先关注错误边界'
  const requestCountBeforeSteer = nova.provider.requests.length
  await childInput.fill(steerText)
  await inspector.getByRole('button', { name: '发送补充', exact: true }).click()
  await expect(childInput).toHaveValue('')
  expect(nova.provider.requests).toHaveLength(requestCountBeforeSteer)

  nova.provider.enqueue({ kind: 'text', text: 'NOVA_E2E_PARENT_SAW_STEER' })
  await nova.sendPrompt('汇报目前子代理状态')
  await nova.waitUntilIdle()

  const parentReqAfterSteer = nova.provider.requests
    .map(r => JSON.stringify(r.body))
    .find(raw => raw.includes('汇报目前子代理状态'))
  expect(parentReqAfterSteer).toBeTruthy()
  expect(parentReqAfterSteer!).toContain('[用户直接补充]')
  expect(parentReqAfterSteer!).toContain(child.nickname)
  expect(parentReqAfterSteer!).toContain(steerText)

  const chatPanel = nova.page.locator('.chat-panel')
  await expect(chatPanel).toContainText('你向')
  await expect(chatPanel).toContainText(child.nickname)
  await expect(chatPanel).toContainText('补充了一句')
  await expect(chatPanel).toContainText(steerText)

  // 点击「返回」恢复打开详情前的标准右栏面板
  await inspector.getByRole('button', { name: '返回', exact: true }).click()
  await expect(inspector).toHaveCount(0)
  await expect(nova.page.locator('.inspector-panel')).toHaveAttribute('aria-hidden', 'false')
  await expect(nova.page.locator('.inspector-panel__home')).toBeVisible()

  // 释放屏障完成收尾
  nova.provider.enqueue({ kind: 'text', text: 'NOVA_E2E_INSPECTOR_FINAL_RELAY' })
  nova.provider.release('inspector-reuse-hold')
  await expect(nova.page.getByText('NOVA_E2E_INSPECTOR_FINAL_RELAY', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  expect(nova.pageErrors).toEqual([])
})

test('单独停止后台子任务后可直连恢复，结果恰好回传一次且刷新后名字保持不变', async ({ nova }) => {
  const preset = bgPreset('stop', 'NOVA_E2E_BG_PROBE_STOP_MARKER', ['ls'])
  const dispatch = await dispatchBackgroundChild(nova, preset, 'bg-stop-hold')

  await expandTurnProcess(nova, PARENT_TEXT_AFTER_SPAWN)
  await chatRosterRow(nova, dispatch.nickname).click()
  const stop = nova.page.getByRole('region', { name: '子代理详情' }).getByRole('button', { name: '停止', exact: true })
  await expect(stop).toBeVisible()
  const steering = '恢复后仍要核对这个子任务'
  expect(await nova.invoke('subagent:interact', {
    kind: 'steer', parentSessionId: dispatch.parentSessionId, childSessionId: dispatch.childSessionId,
    expectedRunId: dispatch.childRunId, content: steering
  })).toMatchObject({ kind: 'steering', outcome: { status: 'steered' } })
  // 连点：第二次点击可能因状态翻转落空，不得造成重复取消或报错
  await Promise.allSettled([stop.click(), stop.click()])

  await nova.provider.waitForAbortCount(1, 10_000)
  await nova.waitUntilIdle()

  // 被停的是后台 child；父 turn 与其他内容不受牵连
  const cancelled = await runSnapshot(nova, dispatch.childSessionId, dispatch.childRunId)
  expect(cancelled?.status).toBe('cancelled')

  // 面板已在点击停止前展开，保持展开状态验证行状态翻转
  const row = chatRosterRow(nova, dispatch.nickname)
  await expect(row).toHaveAttribute('aria-label', /已取消/)
  await expect(row.locator('.subagent-status-glyph')).toHaveAttribute('data-status', 'cancelled')
  await expect(stop).toHaveCount(0)
  // 取消前的工具记录与接纳表头保留
  const taskBlock = toolBlocks(await loadMessages(nova, dispatch.parentSessionId), 'task')
  expect(JSON.parse(taskBlock[0]!.result ?? '{}')).toMatchObject({
    childSessionId: dispatch.childSessionId,
    nickname: dispatch.nickname,
    status: 'accepted'
  })

  // reload 后行状态与冻结名字保持、无重复行；被停止的通知不触发接力
  await nova.page.reload()
  await expect(nova.page.getByLabel('消息输入')).toBeVisible()
  await expandTurnProcess(nova, PARENT_TEXT_AFTER_SPAWN)
  const reloadedRow = chatRosterRow(nova, dispatch.nickname)
  await expect(reloadedRow).toHaveCount(1)
  await expect(reloadedRow).toHaveAttribute('aria-label', /已取消/)
  expect(nova.provider.requests).toHaveLength(3)
  const originalTaskIds = (await loadMessages(nova, dispatch.childSessionId))
    .filter(message => message.role === 'user' && !message.internalSource).map(message => message.id)
  expect(originalTaskIds).toHaveLength(1)
  const resumedReport = 'NOVA_E2E_DIRECT_RESUMED_CHILD'
  const resumedAnswer = 'NOVA_E2E_DIRECT_RELAY_ANSWER'
  nova.provider.enqueueLane(preset.marker, { kind: 'text', text: resumedReport })
  nova.provider.enqueue({ kind: 'text', text: resumedAnswer })
  await reloadedRow.click()
  await nova.page.getByRole('region', { name: '子代理详情' }).getByRole('button', { name: '原地续跑' }).click()
  await expect(nova.page.getByText(resumedAnswer, { exact: false })).toBeVisible()
  const projections = await listProjections(nova, dispatch.parentSessionId)
  const resumed = projections.find(projection => projection.resumedFromRunId === dispatch.childRunId)
  expect(resumed).toMatchObject({
    childSessionId: dispatch.childSessionId,
    nickname: dispatch.nickname,
    status: 'completed'
  })
  expect(nova.provider.requests).toHaveLength(5)
  expect(JSON.stringify(nova.provider.requests[3].body.messages)).toContain('<turn_aborted>')
  expect(JSON.stringify(nova.provider.requests[3].body.messages)).toContain(steering)
  const resumedMessages = await loadMessages(nova, dispatch.childSessionId)
  expect(resumedMessages.filter(message => message.role === 'user' && !message.internalSource)
    .map(message => message.id)).toEqual(originalTaskIds)
  expect(resumedMessages.flatMap(message => message.blocks ?? [])
    .filter(block => block.type === 'runtime_input' && block.inputKind === 'user_steering' && block.content === steering))
    .toHaveLength(1)
  const parentMessages = await loadMessages(nova, dispatch.parentSessionId)
  expect(parentMessages.filter(message => message.role === 'user' && !message.internalSource)).toHaveLength(1)
  expect(messageTexts(parentMessages).filter(text => text.includes(resumedReport))).toHaveLength(1)
  expect(nova.pageErrors).toEqual([])
})

test('真实进程重启后已保存的完成通知不丢失、不重复投递', async ({ nova }, testInfo) => {
  const preset = bgPreset('restart', 'NOVA_E2E_BG_PROBE_RESTART_MARKER', ['ls'])
  const dispatch = await dispatchBackgroundChild(nova, preset, 'bg-restart-hold')

  // 释放屏障让 child 完成；接力预约持久化后，接力 turn 的模型请求被屏障卡住
  nova.provider.enqueue({ kind: 'hold', id: 'bg-relay-request-hold', text: 'SHOULD_NOT_FINISH' })
  nova.provider.release('bg-restart-hold')
  await nova.provider.waitForRequestCount(4)

  // 退出前通知事实已随接力消息持久化
  const before = messageTexts(await loadMessages(nova, dispatch.parentSessionId))
  expect(before.filter(text => text.includes(CHILD_REPORT))).toHaveLength(1)

  await quitGracefully(nova)
  const resumed = await launchNova(testInfo, {}, {
    profileRoot: nova.profileRoot,
    workspacePath: nova.workspacePath,
    provider: nova.provider
  })
  try {
    await resumed.selectSession(dispatch.parentSessionId)

    // 结果找回：通知事实仍在父会话且恰好一份；接力 turn 中断待用户继续，不自动重跑
    const after = messageTexts(await loadMessages(resumed, dispatch.parentSessionId))
    expect(after.filter(text => text.includes(CHILD_REPORT))).toHaveLength(1)
    await expect.poll(async () => (await resumed.getRunSnapshot(dispatch.parentSessionId))?.status)
      .toBe('interrupted')
    expect(resumed.provider.requests).toHaveLength(4)

    // 用户正常继续：新轮次正常执行，通知不再重复注入
    resumed.provider.enqueue({ kind: 'text', text: AFTER_RESTART_ANSWER })
    await resumed.sendPrompt('继续刚才的话题')
    await resumed.waitUntilIdle()
    await expect(resumed.page.getByText(AFTER_RESTART_ANSWER, { exact: false })).toBeVisible()
    const final = messageTexts(await loadMessages(resumed, dispatch.parentSessionId))
    expect(final.filter(text => text.includes(CHILD_REPORT))).toHaveLength(1)
    expect(resumed.provider.requests).toHaveLength(5)
    expect(resumed.pageErrors).toEqual([])
  } finally {
    await resumed.cleanup()
  }
})

test('后台写任务并行写各自范围；侧栏引导、追问与全部停止走实际运行链路', async ({ nova }) => {
  const parentSessionId = await currentSessionId(nova)
  await nova.invoke(WORKSPACE_SET_PERMISSION_MODE, { sessionId: parentSessionId, permissionMode: 'full_access' })
  const first = bgPreset('write-a', 'NOVA_WRITE_LANE_A', ['write'])
  const second = bgPreset('write-b', 'NOVA_WRITE_LANE_B', ['write'])
  await createPreset(nova, first.spec)
  await createPreset(nova, second.spec)

  await writeFile(path.join(nova.workspacePath, 'outside.txt'), 'keep me', 'utf8')
  nova.provider.enqueue(
    { kind: 'tool', name: 'task', arguments: { subagent_type: first.id, description: '写入首文件', task: '写入 first.txt', write_scope: ['first.txt'] }, callId: 'call_write_a' },
    { kind: 'tool', name: 'task', arguments: { subagent_type: second.id, description: '写入次文件', task: '写入 second.txt', write_scope: ['second.txt'] }, callId: 'call_write_b' },
    { kind: 'tool', name: 'task', arguments: { subagent_type: second.id, description: '重叠写入检查', task: '也修改 first.txt', write_scope: ['first.txt'] }, callId: 'call_write_overlap' },
    { kind: 'text', text: 'NOVA_WRITERS_PARENT_DONE' }
  )
  nova.provider.enqueueLane(first.marker,
    { kind: 'tool', name: 'write', arguments: { path: 'first.txt', content: 'first content' }, callId: 'call_first_file' },
    { kind: 'tool', name: 'write', arguments: { path: 'outside.txt', content: 'overwrite' }, callId: 'call_outside_scope' },
    { kind: 'hold', id: 'writer-a-hold', text: 'NOVA_WRITER_ORIGINAL' },
    { kind: 'text', text: 'NOVA_WRITER_STEERED' },
    { kind: 'text', text: 'NOVA_WRITER_FOLLOWUP' }
  )
  nova.provider.enqueueLane(second.marker,
    { kind: 'tool', name: 'write', arguments: { path: 'second.txt', content: 'second content' }, callId: 'call_second_file' },
    { kind: 'hold', id: 'writer-b-hold', text: 'NOVA_WRITER_B_PENDING' }
  )
  await nova.sendPrompt('分派两个不重叠的文件写入')
  await nova.waitUntilIdle()
  await nova.provider.waitForRequestCount(9, 15_000)
  const projections = await listProjections(nova, parentSessionId)
  expect(projections).toHaveLength(2)
  expect(projections.map(item => item.execution)).toEqual(['background_write', 'background_write'])
  const firstChild = projections.find(item => item.profile.profileId === first.id)!
  const secondChild = projections.find(item => item.profile.profileId === second.id)!
  expect(firstChild.nickname).not.toBe(secondChild.nickname)
  const parentTools = toolBlocks(await loadMessages(nova, parentSessionId), 'task')
  expect(parentTools.find(block => block.toolCallId === 'call_write_overlap')?.result).toContain('scope_reserved')
  expect(await readFile(path.join(nova.workspacePath, 'first.txt'), 'utf8')).toBe('first content')
  expect(await readFile(path.join(nova.workspacePath, 'second.txt'), 'utf8')).toBe('second content')
  expect(await readFile(path.join(nova.workspacePath, 'outside.txt'), 'utf8')).toBe('keep me')

  await openStatus(nova)
  await overviewSubagentRow(nova, firstChild.nickname).click()
  const inspector = nova.page.getByRole('region', { name: '子代理详情' })
  // 详情里没有兄弟切换条：回到会话总览列表再点另一行
  const switchSubagent = async (nickname: string) => {
    await inspector.getByRole('button', { name: '返回', exact: true }).click()
    await openStatus(nova)
    await overviewSubagentRow(nova, nickname).click()
  }
  await expect(inspector.locator('.subagent-inspector__siblings')).toHaveCount(0)
  const childInput = inspector.getByLabel('子代理输入')
  await childInput.fill('只汇报 first.txt 的改动')
  await switchSubagent(secondChild.nickname)
  await expect(childInput).toHaveValue('')
  await childInput.fill('第二个子任务的草稿')
  await switchSubagent(firstChild.nickname)
  await expect(childInput).toHaveValue('只汇报 first.txt 的改动')
  await childInput.press('Control+Enter')
  await expect(childInput).toHaveValue('')
  nova.provider.enqueue({ kind: 'text', text: 'NOVA_WRITER_RELAY_ONE' })
  nova.provider.release('writer-a-hold')
  await expect(nova.page.getByText('NOVA_WRITER_RELAY_ONE', { exact: true })).toBeVisible()
  await expect(inspector).toContainText('只汇报 first.txt 的改动')
  await expect(inspector).toContainText('NOVA_WRITER_STEERED')

  // 侧栏直连引导通过通知同步给主代理，并在聊天流留下轻提示
  const steerRelayBody = nova.provider.requests
    .map(r => JSON.stringify(r.body))
    .find(raw => raw.includes('[用户直接补充]') && raw.includes('只汇报 first.txt 的改动'))
  expect(steerRelayBody).toBeTruthy()
  expect(steerRelayBody!).toContain(firstChild.nickname)
  await expect(nova.page.locator('.chat-panel')).toContainText('补充了一句')

  const requestStart = nova.provider.requests.length
  nova.provider.enqueue({ kind: 'text', text: 'NOVA_WRITER_RELAY_TWO' })
  await childInput.fill('再核对 first.txt')
  await childInput.press('Enter')
  await expect(nova.page.getByText('NOVA_WRITER_RELAY_TWO', { exact: true })).toBeVisible()
  await expect(inspector).toContainText('NOVA_WRITER_FOLLOWUP')

  const writerTaskInput = (start: number) => {
    const request = nova.provider.requests.slice(start).find(({ body }) => Array.isArray(body.messages) &&
      body.messages.some(message => message.role === 'system' && JSON.stringify(message.content).includes(first.marker)))
    if (!request || !Array.isArray(request.body.messages)) throw new Error('未收到写任务的模型请求')
    return request.body.messages.filter(message => message.role === 'user' &&
      typeof message.content === 'string' && message.content.includes('写入 first.txt'))
  }
  const initialInput = writerTaskInput(0)
  expect(initialInput).toHaveLength(1)
  expect(initialInput[0].content).toContain('写入范围：first.txt')
  expect(writerTaskInput(requestStart)).toEqual(initialInput)

  await switchSubagent(secondChild.nickname)
  await expect(childInput).toHaveValue('第二个子任务的草稿')
  await inspector.getByRole('button', { name: '返回', exact: true }).click()
  await openStatus(nova)
  await nova.page.getByRole('button', { name: '全部停止', exact: true }).click()
  await expect(nova.page.getByRole('button', { name: '确认全部停止' })).toBeVisible()
  expect((await runSnapshot(nova, secondChild.childSessionId, secondChild.childRunId))?.status).toBe('running')
  await nova.page.getByRole('button', { name: '确认全部停止' }).click()
  await expect.poll(async () => (await runSnapshot(nova, secondChild.childSessionId, secondChild.childRunId))?.status).toBe('cancelled')
  const final = await listProjections(nova, parentSessionId)
  expect(final.filter(item => item.childSessionId === firstChild.childSessionId)).toHaveLength(2)
  expect(nova.pageErrors).toEqual([])
})

test('父代理通过 task_steer 引导后台只读任务，通讯行定位到注入内容', async ({ nova }) => {
  const preset = bgPreset('steer', 'NOVA_STEER_READER_LANE', ['ls'])
  const dispatch = await dispatchBackgroundChild(nova, preset, 'steer-target-hold')
  const instruction = '只核对根目录中的测试文件'
  const parentReply = 'NOVA_PARENT_STEERED_CHILD'
  nova.provider.enqueue(
    { kind: 'tool', name: 'task_steer', arguments: { child_session_id: dispatch.childSessionId, instruction }, callId: 'call_parent_steer' },
    { kind: 'text', text: parentReply }
  )
  await nova.sendPrompt('给刚才的子任务补充检查要求')
  await nova.waitUntilIdle()
  const [steer] = toolBlocks(await loadMessages(nova, dispatch.parentSessionId), 'task_steer')
  expect(JSON.parse(steer.result ?? '{}')).toMatchObject({ status: 'steered', childRunId: dispatch.childRunId })
  nova.provider.enqueueLane(preset.marker, { kind: 'text', text: 'NOVA_READER_STEERED_RESULT' })
  nova.provider.enqueue({ kind: 'text', text: 'NOVA_READER_RELAYED_RESULT' })
  nova.provider.release('steer-target-hold')
  await expect(nova.page.getByText('NOVA_READER_RELAYED_RESULT', { exact: true })).toBeVisible()
  await expandTurnProcess(nova, parentReply)
  await nova.page
    .getByRole('button', { name: new RegExp(`主代理 → ${escapeRegExp(dispatch.nickname)}`) })
    .click()
  const inspector = nova.page.getByRole('region', { name: '子代理详情' })
  await expect(inspector.locator('[data-focused="true"]')).toContainText(instruction)
  await expect(inspector.locator('[data-focused="true"] [data-testid="user-steering-message"]')).toContainText(
    instruction
  )
})

test('等待同步子代理时可把主输入队列中的引导转交给它', async ({ nova }) => {
  const preset = bgPreset('transfer', 'NOVA_TRANSFER_LANE', ['ls'])
  const parentSessionId = await currentSessionId(nova)
  await createPreset(nova, preset.spec)
  nova.provider.enqueue(
    { kind: 'tool', name: 'task', arguments: { subagent_type: preset.id, description: '查看目录', task: '查看目录', background: false }, callId: 'call_transfer_task' },
    { kind: 'text', text: 'NOVA_PARENT_AFTER_TRANSFER' }
  )
  nova.provider.enqueueLane(preset.marker,
    { kind: 'hold', id: 'transfer-hold', text: 'NOVA_CHILD_BEFORE_TRANSFER' },
    { kind: 'text', text: 'NOVA_CHILD_AFTER_TRANSFER' }
  )
  await nova.sendPrompt('调用同步子代理查看目录')
  await nova.provider.waitForRequestCount(2)
  const input = nova.page.getByLabel('消息输入')
  const instruction = '只查看锁文件'
  await input.fill(instruction)
  await input.press('Enter')
  const steering = nova.page.getByTestId('input-queue-steering')
  await steering.getByRole('button', { name: `发给 ${preset.name}` }).click()
  await expect(steering).toHaveCount(0)
  nova.provider.release('transfer-hold')
  await expect(nova.page.getByText('NOVA_PARENT_AFTER_TRANSFER', { exact: true })).toBeVisible()
  const [child] = await listProjections(nova, parentSessionId)
  const steerInputs = (messages: Message[]) => messages.flatMap(message => message.blocks ?? [])
    .filter(block => block.type === 'runtime_input' && block.inputKind === 'user_steering')
  expect(steerInputs(await loadMessages(nova, parentSessionId))).toEqual([])
  expect(steerInputs(await loadMessages(nova, child.childSessionId))).toMatchObject([{ content: instruction, actor: 'user' }])
})

test('崩溃中断的同步 batch 一成一中断；重启精确结算不借用其他 run 输出', async ({ nova }, testInfo) => {
  const presetA = bgPreset('batch-a', 'NOVA_E2E_BATCH_PROBE_A_MARKER', ['ls'])
  const presetB = bgPreset('batch-b', 'NOVA_E2E_BATCH_PROBE_B_MARKER', ['ls'])
  await createPreset(nova, presetA.spec)
  await createPreset(nova, presetB.spec)

  nova.provider.enqueue({
    kind: 'tool',
    name: 'batch_task',
    arguments: {
      items: [
        { itemId: 'item-a', profileId: presetA.id, description: '批次项甲', task: 'NOVA_E2E_BATCH_TASK_A' },
        { itemId: 'item-b', profileId: presetB.id, description: '批次项乙', task: 'NOVA_E2E_BATCH_TASK_B' }
      ]
    },
    callId: 'call_batch_spawn'
  })
  nova.provider.enqueueLane(presetA.marker, { kind: 'text', text: CHILD_A_REPORT })
  nova.provider.enqueueLane(presetB.marker, { kind: 'hold', id: 'batch-b-hold', text: 'SHOULD_NOT_FINISH' })

  await nova.sendPrompt('并行派遣两个子代理检查')
  await nova.provider.waitForRequestCount(3)

  const parentSessionId = await currentSessionId(nova)
  // 等 A 项真实完成再崩溃，保证落盘事实是「一成一执行中」
  await expect.poll(async () => {
    const projections = await listProjections(nova, parentSessionId)
    return projections.find(projection => projection.profile.profileId === presetA.id)?.status ?? ''
  }).toBe('completed')
  const previousEconomy = process.env.NOVA_TOOL_ECONOMY
  process.env.NOVA_TOOL_ECONOMY = 'on'
  const crashed = await crashAndRelaunch(nova, testInfo).finally(() => {
    if (previousEconomy === undefined) delete process.env.NOVA_TOOL_ECONOMY
    else process.env.NOVA_TOOL_ECONOMY = previousEconomy
  })
  try {
    await crashed.selectSession(parentSessionId)

    // 启动对账：父 run interrupted；batch 工具块精确结算，两项互不借用结果
    await expect(crashed.page.getByText('上次运行已中断', { exact: true })).toBeVisible()
    const batchBlocks = toolBlocks(await loadMessages(crashed, parentSessionId), 'batch_task')
    expect(batchBlocks).toHaveLength(1)
    const batchResult = batchBlocks[0]!.result ?? ''
    expect(batchResult).toContain(CHILD_A_REPORT)
    expect(batchResult).toContain('interrupted')

    // 两个 batch 项各自的 run 状态互不覆盖：A 完成保持，B 中断待继续
    const projections = await listProjections(crashed, parentSessionId)
    expect(projections.find(projection => projection.profile.profileId === presetA.id)?.status)
      .toBe('completed')
    const interrupted = projections.find(projection => projection.profile.profileId === presetB.id)
    expect(interrupted?.status).toBe('interrupted')
    expect(new Set(projections.map(projection => projection.childRunId)).size).toBe(2)
    expect(crashed.provider.requests).toHaveLength(3)
    crashed.provider.enqueue({ kind: 'text', text: 'NOVA_E2E_PARENT_RECOVERED_BATCH' })
    await crashed.page.getByRole('button', { name: '继续执行' }).click()
    await crashed.provider.waitForRequestCount(4)
    const request = crashed.provider.requests[3].body
    expect(JSON.stringify(request.messages)).toContain('<interrupted_subagents>')
    expect(JSON.stringify(request.messages)).toContain(interrupted!.childRunId)
    expect(JSON.stringify(request.messages)).toContain(interrupted!.nickname)
    expect(request.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ function: expect.objectContaining({ name: 'task_followup' }) })
    ]))
    await expect(crashed.page.getByText('NOVA_E2E_PARENT_RECOVERED_BATCH')).toBeVisible()
    expect(crashed.pageErrors).toEqual([])
  } finally {
    await crashed.cleanup()
  }
})

test('崩溃中断的同步子代理精确结算，冻结模型失效时直连恢复被拒绝', async ({ nova }, testInfo) => {
  const preset = bgPreset('resume', 'NOVA_E2E_RESUME_PROBE_MARKER', ['ls'])
  await createPreset(nova, preset.spec)

  // 同步 task 派遣后子代理被屏障卡住，父 turn 阻塞在工具执行中；崩溃保留两侧非终态
  nova.provider.enqueue({
    kind: 'tool',
    name: 'task',
    arguments: { subagent_type: preset.id, description: '检查根目录', task: 'NOVA_E2E_RESUME_TASK 检查根目录', background: false },
    callId: 'call_sync_task'
  })
  nova.provider.enqueueLane(preset.marker, { kind: 'hold', id: 'resume-crash-hold', text: 'SHOULD_NOT_FINISH' })

  await nova.sendPrompt('派遣子代理检查根目录')
  await nova.provider.waitForRequestCount(2)

  const parentSessionId = await currentSessionId(nova)
  // 跳过重写模型配置：child header 冻结了 model entry id，重启不得重生成注册表
  const crashed = await crashAndRelaunch(nova, testInfo, { skipWorkspaceSetup: true })
  try {
    await crashed.selectSession(parentSessionId)

    // 启动对账：父 run 与 child run 均收敛 interrupted；task 工具块精确结算且不转圈
    await expect(crashed.page.getByText('上次运行已中断', { exact: true })).toBeVisible()
    const projections = await listProjections(crashed, parentSessionId)
    const interruptedChild = projections.find(
      projection => projection.profile.profileId === preset.id
    )
    expect(interruptedChild?.status).toBe('interrupted')
    const taskBlocks = toolBlocks(await loadMessages(crashed, parentSessionId), 'task')
    expect(taskBlocks).toHaveLength(1)
    expect(taskBlocks[0]!.status).not.toBe('success')
    expect(taskBlocks[0]!.result ?? '').toContain(`会话 ${interruptedChild!.childSessionId}`)

    await crashed.invoke(SAVE_MODEL_CONFIG, {
      baseUrl: nova.provider.baseUrl,
      apiKey: 'nova-e2e-key',
      modelId: 'nova-e2e-model',
      cacheProfile: 'generic',
      toolDialect: 'native'
    })

    await openStatus(crashed)
    await overviewSubagentRow(crashed, interruptedChild!.nickname).click()
    await crashed.page.getByRole('region', { name: '子代理详情' }).getByRole('button', { name: '原地续跑' }).click()
    await expect(crashed.page.getByText(/不可用|冻结模型/).last()).toBeVisible()
    expect(crashed.provider.requests).toHaveLength(2)
    expect((await crashed.getRunSnapshot(parentSessionId))?.status).toBe('interrupted')
    const afterProjections = await listProjections(crashed, parentSessionId)
    expect(afterProjections.find(p => p.profile.profileId === preset.id)?.status).toBe('interrupted')
    expect(afterProjections.some(p => p.resumedFromRunId === interruptedChild!.childRunId)).toBe(false)
    expect(crashed.pageErrors).toEqual([])
  } finally {
    await crashed.cleanup()
  }
})

test('后台派生子代理触发提问或循环裁决时不挂死，明确回报父会话并允许连续再派', async ({ nova }) => {
  const preset = bgPreset('no-ask-hang', 'NOVA_E2E_NO_ASK_HANG', ['ls'])
  await createPreset(nova, {
    ...preset.spec,
    maxToolRounds: 14
  })

  // 第 1 次派发：子代理先尝试调用无权限的 askQuestion，再在重复 ls 命中循环检测后应确定性收敛，不陷入不可见 waiting_user
  nova.provider.enqueue({
    kind: 'tool',
    name: 'task',
    arguments: {
      subagent_type: preset.id,
      description: '尝试提问并排查',
      task: 'NOVA_E2E_NO_ASK_TASK_1 需要确认需求并排查目录',
      background: true
    },
    callId: 'call_bg_no_ask_1'
  })
  nova.provider.enqueue({ kind: 'text', text: 'NOVA_E2E_PARENT_AFTER_NO_ASK_1' })

  nova.provider.enqueueLane(preset.marker, {
    kind: 'tool',
    name: 'askQuestion',
    arguments: {
      questions: [{ question: '需要选 A 还是 B？', options: [{ label: 'A' }, { label: 'B' }] }]
    },
    callId: 'child_try_ask'
  })
  // REPEATED_SUCCESS_LIMIT=5：第 6 次注入恢复指令，第 7 次触发 adjudicateNoProgress；无可见 askQuestionHandler 时立即 stop
  for (let i = 0; i < 8; i++) {
    nova.provider.enqueueLane(preset.marker, {
      kind: 'tool',
      name: 'ls',
      arguments: { path: '.' },
      callId: `child_repeat_ls_${i}`
    })
  }
  // 子任务结算后触发父会话空闲接力
  nova.provider.enqueue({ kind: 'text', text: 'NOVA_E2E_PARENT_RELAY_NO_ASK_1' })

  await nova.sendPrompt('派后台子代理去确认需求')
  await expect(nova.page.getByText('NOVA_E2E_PARENT_RELAY_NO_ASK_1')).toBeVisible({ timeout: 25_000 })

  const parentSessionId = await currentSessionId(nova)
  const firstProjections = await listProjections(nova, parentSessionId)
  const firstChild = firstProjections.find(p => p.profile.profileId === preset.id)
  expect(firstChild).toBeDefined()
  expect(firstChild?.status).toBe('completed')

  // 无残留 askQuestion waiting_user 交互，且 durable run 真实因 no_progress 收敛而非卡死
  const firstSnap = await runSnapshot(nova, firstChild!.childSessionId, firstChild!.childRunId)
  expect(firstSnap?.incompleteReason).toBe('no_progress')
  expect(firstSnap?.pendingInteractions.filter(i => i.status === 'pending')).toEqual([])

  // 连续派发第 2 个同类后台子代理，应正常执行并汇报阻塞问题文本给父会话
  nova.provider.enqueue({
    kind: 'tool',
    name: 'task',
    arguments: {
      subagent_type: preset.id,
      description: '再次排查并回报阻塞问题',
      task: 'NOVA_E2E_NO_ASK_TASK_2 汇报需要用户决定的问题',
      background: true
    },
    callId: 'call_bg_no_ask_2'
  })
  nova.provider.enqueue({ kind: 'text', text: 'NOVA_E2E_PARENT_AFTER_NO_ASK_2' })
  nova.provider.enqueueLane(preset.marker, {
    kind: 'text',
    text: 'NOVA_E2E_CHILD_VISIBLE_BLOCKER: 请确认采用方案 A 还是方案 B'
  })
  nova.provider.enqueue({ kind: 'text', text: 'NOVA_E2E_PARENT_RELAY_NO_ASK_2' })

  await nova.sendPrompt('再派一次同类后台子代理')
  await expect(nova.page.getByText('NOVA_E2E_PARENT_RELAY_NO_ASK_2')).toBeVisible({ timeout: 25_000 })

  const secondProjections = await listProjections(nova, parentSessionId)
  const matching = secondProjections.filter(p => p.profile.profileId === preset.id)
  expect(matching).toHaveLength(2)
  expect(matching.some(p => p.summary?.includes('NOVA_E2E_CHILD_VISIBLE_BLOCKER'))).toBe(true)
  expect(nova.pageErrors).toEqual([])
})

test('后台子代理待审批在页面重载与父子并发等待下按 interactionId 恢复并独立提交', async ({ nova }) => {
  test.setTimeout(90_000)
  const sessionId = await currentSessionId(nova)
  await nova.invoke(WORKSPACE_SET_PERMISSION_MODE, { sessionId, permissionMode: 'request_approval' })
  const preset = bgPreset('reload-approval', 'NOVA_E2E_RELOAD_APPROVAL', ['read'])
  const externalPath = path.join(nova.profileRoot, 'home', 'external-reload-note.txt')
  await writeFile(externalPath, 'NOVA_E2E_RELOAD_EXTERNAL_CONTENT', 'utf8')
  await createPreset(nova, preset.spec)

  // 父会话先派发一个会触发外部路径读取审批的后台子代理，然后父会话自己请求 bash 审批（父子并发等待）
  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'task',
      arguments: {
        subagent_type: preset.id,
        description: '后台读取外部文件',
        task: 'NOVA_E2E_CHILD_APPROVAL_TASK 读取外部文件',
        background: true
      },
      callId: 'call_task_reload_perm'
    },
    {
      kind: 'tool',
      name: 'bash',
      arguments: { command: 'echo PARENT_CONCURRENT_OK' },
      callId: 'call_parent_concurrent_bash'
    },
    { kind: 'text', text: 'NOVA_E2E_PARENT_CONCURRENT_DONE' }
  )
  nova.provider.enqueueLane(preset.marker,
    {
      kind: 'tool',
      name: 'read',
      arguments: { path: externalPath },
      callId: 'call_child_concurrent_read'
    },
    { kind: 'text', text: 'NOVA_E2E_CHILD_CONCURRENT_DONE' }
  )
  // 子代理完成后触发父会话空闲接力
  nova.provider.enqueue({ kind: 'text', text: 'NOVA_E2E_RELAY_CONCURRENT_DONE' })

  await nova.sendPrompt('派后台子代理并同时在父会话跑一条命令')

  // 等父子两条审批都落入 waiting_user
  await expect.poll(async () => {
    const waiting = await nova.invoke('run:list-waiting')
    return waiting.length
  }, { timeout: 20_000 }).toBeGreaterThanOrEqual(2)

  // 父子两条权限条在同一屏各自按 interactionId 独立呈现：先批准父会话命令
  const parentPermBar = nova.page.locator('.inline-perm', { hasText: 'PARENT_CONCURRENT_OK' }).first()
  await expect(parentPermBar).toBeVisible({ timeout: 10_000 })
  await parentPermBar.locator('.inline-perm__btn--allow').click()
  await expect(nova.page.getByText('NOVA_E2E_PARENT_CONCURRENT_DONE')).toBeVisible({ timeout: 15_000 })

  // 此时重载页面：子代理的待审批必须通过 run:get-snapshot 的 descendantSnapshots 自动恢复可见
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))

  await expandTurnProcess(nova, 'NOVA_E2E_PARENT_CONCURRENT_DONE')
  const childPermBarAfterReload = nova.page.locator('.inline-perm', { hasText: 'external-reload-note.txt' }).first()
  await expect(childPermBarAfterReload).toBeVisible({ timeout: 15_000 })
  await childPermBarAfterReload.locator('.inline-perm__btn--allow').click()

  await expect(nova.page.getByText('NOVA_E2E_RELAY_CONCURRENT_DONE')).toBeVisible({ timeout: 20_000 })
  await nova.waitUntilIdle()
  expect(nova.pageErrors).toEqual([])
})
