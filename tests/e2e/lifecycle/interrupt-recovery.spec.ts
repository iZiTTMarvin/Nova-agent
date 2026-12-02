/**
 * 中断与恢复关键路径 E2E
 *
 * 覆盖的回归：
 * - 运行中进程退出后，重启对账把 run 收敛为 interrupted（工具块不再转圈），可以发送新消息继续任务
 * - 挂起的权限请求在启动对账时收敛为已取消，不再残留「等待你处理」徽标
 * - 轮次失败/中断后，落盘工具块为终态：重载后仍是终态而非永久执行中
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import sharp from 'sharp'
import path from 'node:path'
import { UNCERTAIN_DISPATCH_REPLAY_BUDGET } from '../../../src/runtime/agent/recovery/AttemptController'
import type { ElectronApplication } from '@playwright/test'
import type { FakeTurn } from '../fixtures/fake-runtime'
import {
  RUN_LIST_WAITING,
  SAVE_MODEL_CONFIG,
  WORKSPACE_SET_PERMISSION_MODE
} from '../../../src/shared/ipc/channels'
import { expect, launchNova, test, type NovaHarness } from '../fixtures/nova'

const CONTINUE_PROMPT = '请从中断处继续完成刚才的任务。'

test('读取截图后继续回答，图片传输体积不会被误判为文本上下文溢出', async ({ nova }) => {
  await nova.invoke(SAVE_MODEL_CONFIG, {
    baseUrl: nova.provider.baseUrl, apiKey: 'nova-e2e-key', modelId: 'MiniMax-M3',
    contextWindow: 200_000, supportsVision: true, cacheProfile: 'generic', toolDialect: 'native'
  })
  const png = await sharp(randomBytes(640 * 480 * 3), { raw: { width: 640, height: 480, channels: 3 } }).png().toBuffer()
  await writeFile(path.join(nova.workspacePath, 'review.png'), png)
  nova.provider.enqueue(
    { kind: 'tool', name: 'read', arguments: { path: 'review.png' }, callId: 'read-review' },
    { kind: 'text', text: 'NOVA_IMAGE_REVIEW_COMPLETE' }
  )
  await nova.sendPrompt('查看截图并继续审阅')
  await expect(nova.page.getByText('NOVA_IMAGE_REVIEW_COMPLETE', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(2)
  const wire = JSON.stringify(nova.provider.requests[1].body.messages)
  expect(wire.includes('data:image/png;base64,')).toBe(true)
  expect(wire.length).toBeGreaterThan(720_000)
  expect((await nova.getRunSnapshot())?.status).toBe('completed')
  expect(nova.pageErrors).toEqual([])
})

/** 关闭主进程（不取消运行），保证 run 以非终态落盘供下次启动对账 */
async function quitAppWithoutCancelling(app: ElectronApplication): Promise<void> {
  const proc = app.process()
  const closed = app.waitForEvent('close', { timeout: 30_000 }).catch(() => undefined)
  // 走真实退出路径（will-quit 落盘后 exit），复用同 profile 不会残留单实例锁
  await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => undefined)
  await app.close().catch(() => undefined)
  await closed
  // 兜底：优雅退出未完成则强杀进程
  try {
    proc.kill()
  } catch {
    // 应用已关闭，进程句柄失效
  }
  // 等进程句柄与单实例锁完全释放，再启动下一实例
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && proc.exitCode === null) {
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  await new Promise(resolve => setTimeout(resolve, 1_000))
}

async function killApp(app: ElectronApplication): Promise<void> {
  const proc = app.process()
  const closed = app.waitForEvent('close')
  if (process.platform === 'win32') {
    try {
      await promisify(execFile)('taskkill', ['/pid', String(proc.pid), '/T', '/F'])
    } catch (error) {
      // 子进程可能已自行退出，确认主进程仍会被强制终止。
      if (proc.exitCode === null && proc.signalCode === null && !proc.kill('SIGKILL')) throw error
    }
  } else {
    proc.kill('SIGKILL')
  }
  await closed
}

async function relaunchSameProfile(
  testInfo: Parameters<typeof launchNova>[0],
  nova: NovaHarness
): Promise<NovaHarness> {
  return launchNova(testInfo, {}, {
    profileRoot: nova.profileRoot,
    workspacePath: nova.workspacePath,
    provider: nova.provider
  })
}

test('强杀后启动只恢复本地记录，继续按钮开新轮次且不新增用户消息', async ({ nova }, testInfo) => {
  const state = await nova.createSession('default')
  const sessionId = state.currentSessionId
  if (!sessionId) throw new Error('session id missing')

  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'write',
      arguments: { path: 'interrupt-target.txt', content: 'nova e2e interrupt' },
      callId: 'call_write_first'
    },
    { kind: 'hold', id: 'interrupt-hold', text: 'SHOULD_NOT_COMPLETE' }
  )

  await nova.sendPrompt('执行一个会被中断的任务')
  await nova.provider.waitForRequestCount(2)
  await expect(nova.page.getByRole('button', { name: '中断生成' })).toBeVisible()
  await expect(nova.page.locator('.tool-trace-row').filter({ hasText: 'interrupt-target.txt' }))
    .toBeVisible()

  const input = nova.page.getByLabel('消息输入')
  await input.fill('重启后仍要处理')
  await input.press('Enter')
  await expect(nova.page.getByTestId('input-queue-steering')).toContainText('重启后仍要处理')

  await killApp(nova.app)

  const resumed = await relaunchSameProfile(testInfo, nova)
  try {
    await resumed.selectSession(sessionId)

    await expect(resumed.page.getByText('上次运行中断，待发送消息已暂停')).toBeVisible()
    await expect(resumed.page.getByTestId('input-queue-steering')).toContainText('重启后仍要处理')

    await expect(resumed.page.getByText('上次运行已中断', { exact: true })).toBeVisible()
    const resume = resumed.page.getByRole('button', { name: '继续执行' })
    await expect(resume).toBeEnabled()
    expect(await resumed.invoke('resume-turn', { sessionId, expectedLastRunId: 'stale-run' }))
      .toMatchObject({ kind: 'rejected', code: 'stale_run' })
    expect(resumed.provider.requests).toHaveLength(2)
    await expect(resumed.page.getByRole('button', { name: '继续分析' })).toHaveCount(0)
    await expect.poll(async () => (await resumed.getRunSnapshot(sessionId))?.status)
      .toBe('interrupted')

    // 工具块为终态（成功落盘）而非转圈，输入可继续使用
    await expect(resumed.page.getByTestId('turn-process-header')).toHaveAttribute('aria-expanded', 'true')
    await expect(resumed.page.locator('.tool-trace-row').filter({ hasText: 'interrupt-target.txt' }))
      .toBeVisible()
    await expect(resumed.page.locator('.tool-trace-row--live')).toHaveCount(0)
    await expect(resumed.page.getByRole('button', { name: '中断生成' })).toHaveCount(0)
    await expect(resumed.page.getByLabel('消息输入')).toBeEditable()
    // 停靠式输入区应贴着聊天面板底边：底部间距即输入区自身高度
    await expect.poll(async () => resumed.page.locator('.chat-panel').evaluate(panel => {
      const dock = panel.querySelector('.chat-panel__composer-area')
      return dock ? panel.getBoundingClientRect().bottom - dock.getBoundingClientRect().bottom : -1
    })).toBeLessThanOrEqual(1)
    expect(await readFile(path.join(nova.workspacePath, 'interrupt-target.txt'), 'utf8'))
      .toContain('nova e2e interrupt')

    // 手动继续开新轮次
    resumed.provider.enqueue({ kind: 'hold', id: 'resume-hold', text: 'NOVA_E2E_RECOVERED' })
    await resume.click()

    await resumed.provider.waitForRequestCount(3)
    await expect(resumed.page.getByRole('button', { name: '继续分析' })).toHaveCount(0)
    await expect(resumed.page.getByRole('button', { name: '中断生成' })).toBeVisible()
    await resumed.page.reload()
    await expect(resumed.page.getByRole('button', { name: '中断生成' })).toBeVisible()
    await expect(resumed.page.getByRole('button', { name: '继续分析' })).toHaveCount(0)
    await expect.poll(async () => {
      const tail = await resumed.page.locator('.chat-messages__tail-status').boundingBox()
      const dock = await resumed.page.locator('.chat-panel__composer-area').boundingBox()
      return tail && dock ? dock.y - (tail.y + tail.height) : -1
    }).toBeGreaterThanOrEqual(0)
    resumed.provider.release('resume-hold')
    expect(JSON.stringify(resumed.provider.requests[2].body.messages)).toContain('interrupt-target.txt')
    expect(JSON.stringify(resumed.provider.requests[2].body.messages)).toContain('<turn_aborted>')
    const history = await resumed.invoke('load-session-messages', { sessionId, limit: 50 })
    expect(history.messages.filter(message => message.role === 'user' && !message.internalSource)).toHaveLength(1)
    await expect(resumed.page.getByText('NOVA_E2E_RECOVERED', { exact: false })).toBeVisible()
    await expect(resumed.page.getByRole('button', { name: '继续分析' })).toHaveCount(0)
    await resumed.waitUntilIdle()
    expect((await resumed.getRunSnapshot(sessionId))?.status).toBe('completed')

    await expect(resumed.page.getByText('上次运行中断，待发送消息已暂停')).toBeVisible()
    expect(resumed.provider.requests).toHaveLength(3)
    resumed.provider.enqueue({ kind: 'text', text: 'RECOVERED_QUEUE_SENT' })
    await resumed.page.getByRole('button', { name: '继续发送' }).click()
    await expect(resumed.page.getByText('RECOVERED_QUEUE_SENT', { exact: true })).toBeVisible()
    await expect(resumed.page.getByTestId('input-queue-steering')).toHaveCount(0)
    expect(JSON.stringify(resumed.provider.requests[3].body.messages)).toContain('重启后仍要处理')

    expect(resumed.pageErrors).toEqual([])
  } finally {
    await resumed.cleanup()
  }
})

test('挂起权限请求在重启对账后收敛为已取消，不残留「等待你处理」', async ({ nova }, testInfo) => {
  const state = await nova.createSession('default')
  const sessionId = state.currentSessionId
  if (!sessionId) throw new Error('session id missing')

  await nova.invoke(WORKSPACE_SET_PERMISSION_MODE, {
    sessionId,
    permissionMode: 'request_approval'
  })

  nova.provider.enqueue({
    kind: 'tool',
    name: 'bash',
    arguments: { command: 'echo nova_e2e_perm' },
    callId: 'call_bash_perm'
  })

  await nova.sendPrompt('执行需要授权的命令')
  await expect.poll(async () => (await nova.getRunSnapshot(sessionId))?.status)
    .toBe('waiting_user')
  await expect(nova.page.locator('.inline-perm')).toBeVisible()

  const input = nova.page.getByLabel('消息输入')
  await input.fill('先处理其他工作')
  await input.press('Enter')
  await expect(nova.page.getByText(/请先处理权限或计划审批/)).toBeVisible()
  await expect(input).toHaveText('先处理其他工作')
  await expect(nova.page.locator('.inline-perm')).toBeVisible()
  await expect(nova.page.getByTestId('input-queue-steering')).toHaveCount(0)
  await input.fill('')

  // 当前会话处于等待视图时，「等待你处理」徽标只出现在其他会话行；
  // 先切到新会话，确认等待中的旧会话带徽标，退出后必须消失
  await expect.poll(async () => (await nova.invoke(RUN_LIST_WAITING)).length).toBe(1)
  const other = await nova.createSession('default')
  const otherId = other.currentSessionId
  if (!otherId) throw new Error('session id missing')
  await expect(nova.page.getByLabel('等待你处理')).toBeVisible()
  await nova.selectSession(sessionId)

  await quitAppWithoutCancelling(nova.app)

  const resumed = await relaunchSameProfile(testInfo, nova)
  try {
    await resumed.selectSession(sessionId)

    // 对账：run 为 interrupted，挂起权限请求已收敛为已取消，等待列表为空
    await expect(resumed.page.getByText('上次运行已中断', { exact: true })).toBeVisible()
    await expect.poll(async () => (await resumed.getRunSnapshot(sessionId))?.status)
      .toBe('interrupted')
    await expect.poll(async () => {
      const waiting = await resumed.invoke(RUN_LIST_WAITING)
      return waiting.length
    }).toBe(0)

    // 切到其他会话视图后，旧会话不再挂「等待你处理」徽标
    await resumed.createSession('default')
    await expect(resumed.page.getByLabel('等待你处理')).toHaveCount(0)
    await resumed.selectSession(sessionId)

    // 发送消息仍可开新轮次
    resumed.provider.enqueue({ kind: 'text', text: 'NOVA_E2E_RECOVERED_AFTER_PERM' })
    await resumed.sendPrompt(CONTINUE_PROMPT)

    await resumed.provider.waitForRequestCount(2)
    await expect(resumed.page.getByText('NOVA_E2E_RECOVERED_AFTER_PERM', { exact: false })).toBeVisible()
    await resumed.waitUntilIdle()
    expect((await resumed.getRunSnapshot(sessionId))?.status).toBe('completed')

    expect(resumed.pageErrors).toEqual([])
  } finally {
    await resumed.cleanup()
  }
})

test('工具调用流中途失败后重载：工具块保持终态不转圈', async ({ nova }) => {
  const state = await nova.createSession('default')
  const sessionId = state.currentSessionId
  if (!sessionId) throw new Error('session id missing')

  // 不完整工具流远端结果未知：步骤内有界重放，预算耗尽后以失败收敛，绝不执行半截工具。
  const partialToolTurn: FakeTurn = {
    kind: 'raw',
    events: [
      {
        payload: {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_partial_write',
                    type: 'function',
                    function: {
                      name: 'write',
                      arguments: '{"path":'
                    }
                  }
                ]
              },
              finish_reason: null
            }
          ]
        }
      },
      { payload: '[DONE]' }
    ]
  }
  const maxRequests = 1 + UNCERTAIN_DISPATCH_REPLAY_BUDGET
  nova.provider.enqueue(...Array.from({ length: maxRequests }, () => partialToolTurn))

  await nova.sendPrompt('触发工具调用中断')
  await expect.poll(async () => (await nova.getRunSnapshot(sessionId))?.status, { timeout: 15_000 })
    .toBe('failed')
  await nova.waitUntilIdle()

  // 轮次以失败收敛：错误文案可见，对话不残留 live 转圈行
  await expect(nova.page.getByText('远端结果与费用未知，已停止自动重试。', { exact: false })).toBeVisible()
  expect(nova.provider.requests).toHaveLength(maxRequests)
  await expect(nova.page.locator('.tool-trace-row--live')).toHaveCount(0)

  // 重载后：错误终态保持，无 live 转圈行、无「中断生成」，会话可继续输入
  await nova.page.reload()
  await expect(nova.page.getByLabel('消息输入')).toBeVisible()
  await expect(nova.page.locator('.tool-trace-row--live')).toHaveCount(0)
  await expect(nova.page.getByRole('button', { name: '中断生成' })).toHaveCount(0)
  await expect(nova.page.getByLabel('消息输入')).toBeEditable()
  await expect(nova.page.getByText('远端结果与费用未知，已停止自动重试。', { exact: false })).toBeVisible()
  expect(nova.provider.requests).toHaveLength(maxRequests)

  expect(nova.pageErrors).toEqual([])
})

test('已提交工具后服务暂不可用，错误卡可原地继续并保留成果', async ({ nova }) => {
  let available = false
  nova.provider.setTurnFactory(() => {
    if (nova.provider.requests.length === 1) {
      return { kind: 'tool', name: 'write', callId: 'write-before-503',
        arguments: { path: 'before-503.txt', content: 'preserved' } }
    }
    return available
      ? { kind: 'text', text: 'NOVA_E2E_RESUMED_AFTER_503' }
      : { kind: 'error', status: 503, retryAfterSeconds: 0 }
  })

  await nova.sendPrompt('写入文件后报告结果')
  await expect.poll(async () => (await nova.getRunSnapshot())?.status).toBe('failed')
  const previous = (await nova.getRunSnapshot())!
  expect(previous.terminalReason).toContain('ModelFailure:provider_unavailable:')
  expect(previous.toolCommits).toContainEqual(expect.objectContaining({
    toolCallId: 'write-before-503', phase: 'committed'
  }))
  const notice = nova.page.getByTestId('terminal-error-notice')
  await expect(notice.getByRole('button', { name: '原地继续' })).toBeVisible()
  await expect(notice.getByRole('button', { name: '重新生成' })).toBeVisible()
  await expect(nova.page.getByRole('button', { name: '继续执行' })).toBeEnabled()
  available = true
  await notice.getByRole('button', { name: '原地继续' }).click()
  await expect(nova.page.getByText('NOVA_E2E_RESUMED_AFTER_503')).toBeVisible()
  await nova.waitUntilIdle()
  const latest = (await nova.getRunSnapshot())!
  expect(latest.runId).not.toBe(previous.runId)
  expect(latest.status).toBe('completed')
  expect(JSON.stringify(nova.provider.requests.at(-1)?.body.messages)).toContain('<turn_aborted>')
  expect(await readFile(path.join(nova.workspacePath, 'before-503.txt'), 'utf8')).toBe('preserved')
  const history = await nova.invoke('load-session-messages', { sessionId: previous.sessionId, limit: 50 })
  expect(history.messages.filter(message => message.role === 'user' && !message.internalSource)).toHaveLength(1)
})


test('重启按会话事实清理两个已接纳但尚未删队列的崩溃窗口', async ({ nova }, testInfo) => {
  const { currentSessionId: sessionId } = await nova.createSession('default')
  if (!sessionId) throw new Error('session id missing')
  nova.provider.enqueue(
    { kind: 'hold', id: 'window-before-steer', text: 'STARTED' },
    { kind: 'hold', id: 'window-after-steer', text: 'STEERED' },
    { kind: 'hold', id: 'window-queue-accepted', text: 'QUEUED' }
  )
  await nova.sendPrompt('开始验证')
  await nova.provider.waitForRequestCount(1)
  const input = nova.page.getByLabel('消息输入')
  await input.fill('已经落盘的引导')
  await input.press('Enter')
  await expect(nova.page.getByTestId('input-queue-steering')).toBeVisible()
  await input.fill('已经接纳的排队消息')
  await input.press('Control+Enter')
  await expect(nova.page.getByTestId('input-queue-queued')).toBeVisible()
  const queueFile = path.join(nova.profileRoot, 'userData', 'sessions', sessionId, 'input-queue.json')
  const document = JSON.parse(await readFile(queueFile, 'utf8')) as {
    items: { mode: string; status: string; content: string }[]
  }
  expect(document.items.map(item => [item.mode, item.status])).toEqual([['steer', 'pending'], ['queue', 'pending']])

  nova.provider.release('window-before-steer')
  await nova.provider.waitForRequestCount(2)
  await expect(nova.page.getByTestId('user-steering-message')).toHaveText('已经落盘的引导')
  nova.provider.release('window-after-steer')
  await nova.provider.waitForRequestCount(3)
  await expect(nova.page.getByTestId('input-queue-queued')).toHaveCount(0)
  await killApp(nova.app)

  // 恢复重命名前的队列内容，保留真实运行留下的引导块和用户消息。
  document.items[1].status = 'sending'
  await writeFile(queueFile, JSON.stringify(document), 'utf8')
  const resumed = await relaunchSameProfile(testInfo, nova)
  try {
    await resumed.selectSession(sessionId)
    const result = await resumed.invoke('input-queue:command', { sessionId, action: 'list' })
    expect(result).toMatchObject({ kind: 'view', view: { items: [], paused: null } })
    const history = await resumed.invoke('load-session-messages', { sessionId, limit: 50 })
    expect(history.messages.filter(message => message.role === 'user' && message.content === '已经接纳的排队消息')).toHaveLength(1)
    expect(history.messages.flatMap(message => message.blocks ?? []).filter(block =>
      block.type === 'runtime_input' && block.inputKind === 'user_steering' && block.content === '已经落盘的引导'
    )).toHaveLength(1)
    expect(resumed.provider.requests).toHaveLength(3)
  } finally {
    await resumed.cleanup()
  }
})

async function crashBeforeQueuedTurn(nova: NovaHarness, withImage = false) {
  const { currentSessionId: sessionId } = await nova.createSession('default')
  if (!sessionId) throw new Error('session id missing')
  if (withImage) {
    await nova.invoke(SAVE_MODEL_CONFIG, {
      baseUrl: nova.provider.baseUrl, apiKey: 'nova-e2e-key', modelId: 'nova-e2e-model',
      cacheProfile: 'generic', toolDialect: 'native', supportsVision: true
    })
    await nova.page.reload()
  }
  const queuedText = '这条消息需要在重启后得到回答'
  nova.provider.enqueue({ kind: 'hold', id: 'hold-before-queue-start', text: 'FIRST_DONE' })
  await nova.sendPrompt('开始第一轮')
  await nova.provider.waitForRequestCount(1)
  if (withImage) {
    await nova.page.locator('input[type="file"]').setInputFiles({
      name: 'queued.png', mimeType: 'image/png',
      buffer: await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } }).png().toBuffer()
    })
    await expect(nova.page.locator('.image-preview-bar__item')).toHaveCount(1)
  }
  const input = nova.page.getByLabel('消息输入')
  await input.fill(queuedText)
  await input.press('Control+Enter')
  await expect(nova.page.getByTestId('input-queue-queued')).toBeVisible()
  const sessionDir = path.join(nova.profileRoot, 'userData', 'sessions', sessionId)
  const document = JSON.parse(await readFile(path.join(sessionDir, 'input-queue.json'), 'utf8')) as {
    items: { userMessageId: string; imageRefs?: { dataUrl: string }[] }[]
  }
  const userMessageId = document.items[0]!.userMessageId
  await nova.app.evaluate((_electron, { sessionFile, userMessageId }) => {
    const fs = process.getBuiltinModule('fs')!
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      rename(from, to)
      if (String(to) === sessionFile && JSON.parse(fs.readFileSync(sessionFile, 'utf8')).currentLeafId === userMessageId) {
        process.kill(process.pid, 'SIGKILL')
      }
    }
  }, { sessionFile: path.join(sessionDir, 'session.json'), userMessageId })
  const processExited = new Promise(resolve => nova.app.process().once('exit', resolve))
  nova.provider.release('hold-before-queue-start')
  await processExited
  return { sessionId, sessionDir, queuedText, userMessageId, imageUrl: document.items[0]?.imageRefs?.[0]?.dataUrl }
}

test('排队消息落盘后尚未开轮即退出，重启后可发送且只投递一次', async ({ nova }, testInfo) => {
  const { sessionId, queuedText, userMessageId } = await crashBeforeQueuedTurn(nova)
  const requestsBeforeRestart = nova.provider.requests.length
  const restarted = await relaunchSameProfile(testInfo, nova)
  try {
    await restarted.selectSession(sessionId)
    await expect(restarted.page.getByTestId('input-queue-queued')).toContainText(queuedText)
    expect(restarted.provider.requests).toHaveLength(requestsBeforeRestart)
    restarted.provider.enqueue({ kind: 'text', text: 'RECOVERED_QUEUED_REPLY' })
    await restarted.page.getByRole('button', { name: '继续发送' }).click()
    await expect(restarted.page.getByText('RECOVERED_QUEUED_REPLY', { exact: true })).toBeVisible()
    await expect(restarted.page.getByTestId('input-queue-queued')).toHaveCount(0)
    const history = await restarted.invoke('load-session-messages', { sessionId, limit: 50 })
    expect(history.messages.filter(message => message.role === 'user' && message.content === queuedText)
      .map(message => message.id)).toEqual([userMessageId])
    const delivered = restarted.provider.requests.slice(requestsBeforeRestart)
      .flatMap(request => Array.isArray(request.body.messages) ? request.body.messages : [])
      .filter(message => JSON.stringify(message).includes(queuedText))
    expect(delivered).toHaveLength(1)
  } finally {
    await restarted.cleanup()
  }
})

test('清空重启后待执行的队列时保留会话历史里的图片', async ({ nova }, testInfo) => {
  const { sessionId, sessionDir, userMessageId, imageUrl } = await crashBeforeQueuedTurn(nova, true)
  const imageName = imageUrl?.split('/').at(-1)
  if (!imageName) throw new Error('缺少队列图片')
  const imageFile = path.join(sessionDir, 'images', imageName)
  const original = await readFile(imageFile)
  const restarted = await relaunchSameProfile(testInfo, nova)
  try {
    await restarted.selectSession(sessionId)
    await restarted.invoke('input-queue:command', { sessionId, action: 'clear' })
    await expect(restarted.page.getByTestId('input-queue-queued')).toHaveCount(0)
    const history = await restarted.invoke('load-session-messages', { sessionId, limit: 50 })
    expect(history.messages.find(message => message.id === userMessageId)?.blocks)
      .toContainEqual(expect.objectContaining({ type: 'image', dataUrl: imageUrl }))
    expect(await readFile(imageFile)).toEqual(original)
  } finally {
    await restarted.cleanup()
  }
})
