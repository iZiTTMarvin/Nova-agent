/**
 * 后台任务总览与详情：真实长命令输出贴底增长、向上滚动不跟随、悬停停止、
 * 停止后主代理读取不缺失；顶栏入口跨状态静态；reload 重建与重启清空。
 */
import { mkdir, readFile } from 'node:fs/promises'
import { expect, launchNova, test, type NovaHarness } from '../fixtures/nova'
import { SETTINGS_SET, SUBAGENTS_CREATE } from '../../../src/shared/ipc/channels'
import type { RecordedRequest } from '../fixtures/fake-runtime'

// 缩短前台等待边界（宿主级旋钮，非模型可见），让长命令尽快让出进后台。
process.env['NOVA_BASH_YIELD_BOUNDARY_MS'] = '1500'

const floatingCard = '.session-status-rail:not(.session-status-rail--inspector) .session-status'
const TICK_COMMAND = 'node -e "setInterval(()=>console.log(\'tick\'),300)"'

function tickCommandWithPid(pidFile: string): string {
  return `node -e "require('fs').writeFileSync('${pidFile.replace(/\\/g, '\\\\')}',String(process.pid));setInterval(()=>console.log('tick'),300)"`
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 从真实模型请求体里找 bash 让出时回灌的进程会话引用 */
function findSessionRef(requests: RecordedRequest[]): string | null {
  for (const request of requests) {
    const messages = request.body['messages']
    if (!Array.isArray(messages)) continue
    for (const message of messages) {
      const content = (message as { content?: unknown }).content
      if (typeof content !== 'string') continue
      const match = /psn_[A-Za-z0-9_-]{12}/.exec(content)
      if (match) return match[0]
    }
  }
  return null
}

/** 顶栏按钮归一化快照：只允许打开态差异，其余必须完全一致 */
async function topbarSnapshot(nova: NovaHarness): Promise<string> {
  return nova.page.evaluate(() => {
    const button = document.querySelector('.session-status__topbar-capsule')!
    return button.outerHTML
      .replace(/data-active="[^"]*"/, '')
      .replace(/aria-expanded="[^"]*"/, '')
      .replace(/aria-label="[^"]*"/, '')
      .replace(/title="[^"]*"/, '')
  })
}

async function startTickTask(nova: NovaHarness, command: string, marker: string): Promise<void> {
  nova.provider.enqueue(
    { kind: 'tool', name: 'bash', arguments: { command, description: 'e2e 后台输出' } },
    { kind: 'text', text: marker }
  )
  await nova.sendPrompt('启动一个持续输出的后台命令')
  await expect(nova.page.getByText(marker)).toBeVisible()
  await nova.waitUntilIdle()
}

test('后台任务：四分区总览、详情贴底与停止、主代理读取不缺失、顶栏静态', async ({ nova }, info) => {
  test.setTimeout(240_000)
  await nova.page.setViewportSize({ width: 1600, height: 1000 })
  await nova.invoke(SETTINGS_SET, { defaultPermissionMode: 'auto', theme: 'light' })
  const sessionId = (await nova.createSession('default')).currentSessionId!

  // 子代理（旧块）：自定义探针后台派遣，hold 屏障让它全程保持运行，避免空闲接力打乱队列
  const childMarker = 'NOVA_BG_OVERVIEW_CHILD'
  await nova.invoke(SUBAGENTS_CREATE, {
    preset: {
      id: 'e2e-bg-overview',
      name: 'E2E 总览探针',
      description: '会话总览后台任务验证探针',
      enabled: true,
      allowedTools: ['ls'],
      prompt: `${childMarker} 待命。`,
      maxToolRounds: 4
    },
    location: 'project',
    workspaceRoot: nova.workspacePath
  })
  nova.provider.enqueueLane(childMarker, { kind: 'hold', id: 'bg-child-hold', text: 'BG_CHILD_DONE' })
  nova.provider.enqueue(
    { kind: 'tool', name: 'task', arguments: { subagent_type: 'e2e-bg-overview', task: '观察工作区' }, callId: 'bg_inspector' },
    { kind: 'text', text: 'BG_SUB_DONE' }
  )
  await nova.sendPrompt('派一个探针在后台看着工作区')
  await expect(nova.page.getByText('BG_SUB_DONE')).toBeVisible()
  await nova.waitUntilIdle()
  await expect(nova.page.locator(floatingCard).getByLabel('子代理', { exact: true })).toBeVisible()

  // 进度 + 计划
  nova.provider.enqueue(
    { kind: 'tool', name: 'todo_write', arguments: { todos: [
      { content: '观察后台输出', status: 'in_progress', priority: 'medium' },
      { content: '停止并核对', status: 'pending', priority: 'medium' }
    ] } },
    { kind: 'tool', name: 'save_plan', arguments: { title: '后台观察计划', content: '# 后台观察计划\n\n- 看输出\n- 停止' }, callId: 'bg_plan' },
    { kind: 'text', text: 'BG_PLAN_DONE' }
  )
  await nova.sendPrompt('列个清单并保存计划')
  await expect(nova.page.getByText('BG_PLAN_DONE')).toBeVisible()
  await nova.waitUntilIdle()
  const snapshotWithSections = await topbarSnapshot(nova)

  // 后台任务：真实 node 长命令让出进后台
  await startTickTask(nova, TICK_COMMAND, 'BG_YIELDED')
  const card = nova.page.locator(floatingCard)
  await expect(card).toHaveAttribute('data-expanded', 'true')
  await expect(card.getByLabel('后台任务', { exact: true })).toBeVisible()
  await expect(card.locator('.process-symbol--running')).toHaveCount(1)
  expect(await topbarSnapshot(nova)).toBe(snapshotWithSections)

  // 四个分区齐全时深浅主题各截一张；主题在启动时读取，切换后需 reload
  await nova.page.screenshot({ path: info.outputPath('overview-light.png') })
  await nova.invoke(SETTINGS_SET, { theme: 'dark' })
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  await expect(card).toHaveAttribute('data-expanded', 'true')
  await nova.page.screenshot({ path: info.outputPath('overview-dark.png') })
  await nova.invoke(SETTINGS_SET, { theme: 'light' })
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  await expect(card).toHaveAttribute('data-expanded', 'true')

  // 计划行打开计划详情，关闭后回到打开前的右栏状态
  await card.getByRole('button', { name: /后台观察计划/ }).click()
  await expect(nova.page.locator('.inspector-plan')).toBeVisible()
  await nova.page.getByRole('button', { name: '关闭计划' }).click()
  await expect(card).toHaveAttribute('data-expanded', 'true')

  // 详情：输出持续增长且贴底，顶栏与会话头同高（40px）
  await card.locator('.process-row__main').click()
  const detail = nova.page.locator('.process-inspector')
  await expect(detail).toBeVisible()
  await expect(detail.locator('.process-inspector__header')).toHaveCSS('height', '40px')
  await expect(detail.locator('.process-inspector__subline')).toContainText('运行中 · 已运行')
  const log = detail.locator('.process-inspector__log')
  await expect(log).toContainText('tick')
  const lengthBefore = (await log.textContent())!.length
  await nova.page.waitForTimeout(1200)
  const lengthAfter = (await log.textContent())!.length
  expect(lengthAfter).toBeGreaterThan(lengthBefore)
  expect(await log.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(24)
  await nova.page.screenshot({ path: info.outputPath('detail-light.png') })
  await nova.invoke(SETTINGS_SET, { theme: 'dark' })
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  await card.locator('.process-row__main').click()
  await expect(detail).toBeVisible()
  await expect(log).toContainText('tick')
  await nova.page.screenshot({ path: info.outputPath('detail-dark.png') })
  await nova.invoke(SETTINGS_SET, { theme: 'light' })
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  await card.locator('.process-row__main').click()
  await expect(detail).toBeVisible()
  await expect(log).toContainText('tick')

  // 向上滚动后不再跟随，出现回到底部；点击恢复贴底（先等输出多到溢出容器）
  await expect.poll(() => log.evaluate(el => el.scrollHeight - el.clientHeight), { timeout: 30_000 }).toBeGreaterThan(100)
  await log.evaluate(el => { el.scrollTop = 0 })
  await expect(detail.getByRole('button', { name: '回到底部' })).toBeVisible()
  await nova.page.waitForTimeout(1200)
  expect(await log.evaluate(el => el.scrollTop)).toBeLessThan(50)
  await detail.getByRole('button', { name: '回到底部' }).click()
  expect(await log.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(24)

  // 查看日志期间主代理 read 不缺失：peek 尾窗继续增长
  const ref = findSessionRef(nova.provider.requests)
  expect(ref).not.toBeNull()
  const peekBefore = await nova.invoke('process:peek', { sessionId, ref: ref! })
  nova.provider.enqueue(
    { kind: 'tool', name: 'shell_session', arguments: { ref: ref!, action: 'read' } },
    { kind: 'text', text: 'BG_READ_WHILE_VIEWING' }
  )
  await nova.sendPrompt('看看后台命令的输出')
  await expect(nova.page.getByText('BG_READ_WHILE_VIEWING')).toBeVisible()
  await nova.waitUntilIdle()
  const peekAfter = await nova.invoke('process:peek', { sessionId, ref: ref! })
  expect(peekAfter.endOffset).toBeGreaterThan(peekBefore.endOffset)
  await expect(log).toContainText('tick')

  // 返回总览，悬停行停止（危险命令时二次确认）
  await detail.getByRole('button', { name: '返回' }).click()
  await expect(card).toHaveAttribute('data-expanded', 'true')
  await card.locator('.process-row').hover()
  const stopButton = card.locator('.process-row__stop')
  await expect(stopButton).toBeVisible()
  await expect(stopButton).toHaveCSS('font-size', '11.5px')
  await stopButton.click()
  await nova.page.waitForTimeout(200)
  if ((await stopButton.textContent()) === '确认停止') await stopButton.click()
  await expect.poll(async () => (await nova.invoke('process:list', { sessionId }))[0]?.state, { timeout: 15_000 }).toBe('exited')
  await expect(card.locator('.process-symbol--stopped')).toHaveCount(1)
  // 已退出行悬停时用时保持可见，不被运行中悬停规则隐藏
  await card.locator('.process-row').hover()
  await expect(card.locator('.process-row__duration')).toHaveCSS('opacity', '1')
  const listed = await nova.invoke('process:list', { sessionId })
  expect(listed).toHaveLength(1)
  expect(listed[0]).toMatchObject({ state: 'exited', stoppedByUser: true })
  expect(await topbarSnapshot(nova)).toBe(snapshotWithSections)

  // 详情头变为已停止
  await card.locator('.process-row__main').click()
  await expect(detail.locator('.process-inspector__subline')).toContainText('已停止 · 用时')
  await detail.getByRole('button', { name: '返回' }).click()

  // 停止后主代理下一次 read 仍收到停止前的输出与已退出状态
  nova.provider.enqueue(
    { kind: 'tool', name: 'shell_session', arguments: { ref: ref!, action: 'read' } },
    { kind: 'text', text: 'BG_READ_AFTER_STOP' }
  )
  await nova.sendPrompt('再收一次后台输出')
  await expect(nova.page.getByText('BG_READ_AFTER_STOP')).toBeVisible()
  await nova.waitUntilIdle()
  const lastBody = JSON.stringify(nova.provider.requests.at(-1)!.body.messages)
  expect(lastBody).toContain('tick')
  // read 路径终态尾缀；Windows 强杀报非零退出码，Unix 可能为空
  expect(lastBody).toContain('[会话已结束')

  // 空会话顶栏与有内容时完全一致
  await nova.createSession('default')
  await expect(nova.page.locator(floatingCard)).toHaveCount(0)
  expect(await topbarSnapshot(nova)).toBe(snapshotWithSections)
  expect(nova.pageErrors).toEqual([])
})

test('后台任务列表：reload 后从主进程重建，应用重启后清空且无残留进程', async ({}, testInfo) => {
  test.setTimeout(180_000)
  let nova = await launchNova(testInfo)
  try {
    await nova.invoke(SETTINGS_SET, { defaultPermissionMode: 'auto' })
    const sessionId = (await nova.createSession('default')).currentSessionId!
    // PID 落到测试输出目录而非工作区，确保无任何文件改动时 reload 也能靠主动拉取重建列表并自动展开
    await mkdir(testInfo.outputDir, { recursive: true })
    const pidFile = testInfo.outputPath('nova-e2e-bg-pid.txt')
    await startTickTask(nova, tickCommandWithPid(pidFile), 'BG_RELOAD_YIELDED')
    const pid = Number((await readFile(pidFile, 'utf8')).trim())
    expect(isPidAlive(pid)).toBe(true)
    expect(await nova.invoke('process:list', { sessionId })).toHaveLength(1)

    // renderer reload：列表由挂载拉取重建，运行中记录仍在
    await nova.page.reload()
    await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
    const card = nova.page.locator(floatingCard)
    await expect(card.getByLabel('后台任务', { exact: true })).toBeVisible()
    await expect(card.locator('.process-symbol--running')).toHaveCount(1)
    expect(await nova.invoke('process:list', { sessionId })).toHaveLength(1)

    // 应用退出清理进程；等主进程完全退出再重启，避免单实例锁竞态
    const proc = nova.app.process()
    await nova.app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => undefined)
    await nova.app.close().catch(() => undefined)
    await expect.poll(() => isPidAlive(pid), { timeout: 20_000 }).toBe(false)
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && proc.exitCode === null) {
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    nova = await launchNova(testInfo, { skipWorkspaceSetup: true }, nova)
    expect((await nova.getWorkspace()).currentSessionId).toBe(sessionId)
    expect(await nova.invoke('process:list', { sessionId })).toEqual([])
    // 重启后小窗可能因已有文件改动自动展开，顶栏文案随之为“收起”；按实际展开态决定是否点击。
    const capsule = nova.page.locator('.session-status__topbar-capsule')
    await expect(capsule).toBeVisible()
    if ((await capsule.getAttribute('aria-expanded')) !== 'true') await capsule.click()
    await expect(nova.page.locator(floatingCard).getByLabel('后台任务', { exact: true })).toHaveCount(0)
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.cleanup()
  }
})