import { expect, launchNova, test, type NovaHarness } from '../fixtures/nova'
import { isTerminalRunStatus } from '../../../src/shared/run/types'
import { readFile, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

test('损坏历史启动后显示读取错误，两次重试仍可切换到正常会话', async ({}, testInfo) => {
  const original = await launchNova(testInfo)
  let restarted: NovaHarness | undefined
  try {
    await original.runTurnToCompletion({ prompt: '保留正常会话', text: 'NOVA_HEALTHY_HISTORY' })
    const healthy = (await original.getWorkspace()).currentSessionId!
    const broken = (await original.createSession()).currentSessionId!
    await original.runTurnToCompletion({ prompt: '待损坏的会话', text: 'NOVA_BROKEN_HISTORY' })
    await original.app.close()

    const directory = path.join(original.profileRoot, 'userData', 'sessions', broken)
    const metadataPath = path.join(directory, 'session.json')
    const metadata: Record<string, unknown> = JSON.parse(await readFile(metadataPath, 'utf8'))
    await writeFile(metadataPath, JSON.stringify({ ...metadata, title: '损坏会话', updatedAt: Date.now() + 1_000 }))
    const messagesPath = path.join(directory, 'messages.jsonl')
    const messages = await readFile(messagesPath, 'utf8')
    await writeFile(messagesPath, `损坏行\n${messages}`)
    const externallyChangedAt = new Date(Date.now() + 1_000)
    await utimes(messagesPath, externallyChangedAt, externallyChangedAt)

    restarted = await launchNova(testInfo, { skipWorkspaceSetup: true, expectSessionLoadError: true }, original)
    const { page } = restarted
    const alert = page.getByRole('alert').filter({ hasText: '无法读取这个会话' })
    await expect(alert).toContainText('会话记录的消息文件已损坏')
    await expect(page.getByLabel('消息输入')).toHaveCount(0)
    await expect(page.locator('.sidebar-session-row--unreadable').filter({ hasText: '损坏会话' })).toBeVisible()
    for (let attempt = 0; attempt < 2; attempt++) {
      const retry = alert.getByRole('button', { name: '重试' })
      await retry.click({ trial: true })
      await retry.click()
      await expect(alert).toContainText('会话记录的消息文件已损坏')
    }
    await restarted.selectSession(healthy)
    await expect(page.getByText('NOVA_HEALTHY_HISTORY', { exact: false })).toBeVisible()
    await expect(page.getByLabel('消息输入')).toBeEditable()
    expect(restarted.pageErrors).toEqual([])
  } finally {
    await (restarted ?? original).cleanup()
  }
})

test('消息输入内 Ctrl+N 新建会话，主区轻量过渡且两个会话的草稿各自恢复', async ({ nova }) => {
  const input = nova.page.getByLabel('消息输入')
  const first = (await nova.getWorkspace()).currentSessionId
  if (!first) throw new Error('first session id missing')
  nova.provider.enqueue({ kind: 'text', text: 'CTRL_N_SESSION_READY' })
  await nova.sendPrompt('保存原会话')
  await nova.waitUntilIdle()
  await input.fill('第一个会话的草稿')
  await input.press('Control+n')

  await nova.page.waitForFunction(() => {
    const main = document.querySelector('.app-workspace__main')
    return main?.getAnimations().some(animation => animation.effect?.getTiming().duration === 220) ?? false
  })
  await expect.poll(async () => (await nova.getWorkspace()).currentSessionId).not.toBe(first)
  const second = (await nova.getWorkspace()).currentSessionId
  await expect(input).toHaveText('')
  await input.fill('第二个会话的草稿')
  await nova.selectSession(first)
  await expect(input).toHaveText('第一个会话的草稿')
  await nova.selectSession(second!)
  await expect(input).toHaveText('第二个会话的草稿')

  await nova.page.emulateMedia({ reducedMotion: 'reduce' })
  await nova.selectSession(first)
  expect(await nova.page.locator('.app-workspace__main').evaluate(main => main.getAnimations().length)).toBe(0)
  expect(nova.pageErrors).toEqual([])
})

test('读取旧会话详情不会改变当前选择或重新进入加载状态', async ({ nova }) => {
  nova.provider.enqueue({ kind: 'text', text: 'FIRST_SESSION_READY' })
  await nova.sendPrompt('保留第一条会话')
  await nova.waitUntilIdle()
  const old = await nova.getWorkspace()
  if (!old.currentSessionId) throw new Error('session id missing')
  const current = await nova.createSession()
  expect(current.currentSessionId).not.toBe(old.currentSessionId)
  await nova.invoke('load-session', { sessionId: old.currentSessionId })
  expect((await nova.getWorkspace()).currentSessionId).toBe(current.currentSessionId)
  await expect(nova.page.locator('.chat-session-loading')).toHaveCount(0)
  await expect(nova.page.getByLabel('消息输入')).toBeEditable()
})

test('记忆计数跟随会话投影，菜单选择持久化且下轮排除工具和快照', async ({ nova }) => {
  await nova.invoke('settings:set', { memoryEnabled: true })
  await nova.invoke('memory:write-file', { scopeKind: 'project', relPath: 'conventions.md', content: '<!-- nova-memory v1 -->\n- Always check release notes before publishing\n' })
  nova.provider.enqueue({ kind: 'text', text: 'MEMORY_FIRST_READY' })
  await nova.sendPrompt('第一轮记忆投影')
  await nova.waitUntilIdle()
  const first = (await nova.getWorkspace()).currentSessionId
  if (!first) throw new Error('missing first session')
  const summary = (await nova.getWorkspace()).availableSessions.find(session => session.id === first)
  expect(summary?.memorySnapshot).toEqual(expect.objectContaining({ globalCoreCount: 0, projectCoreCount: 1 }))
  await expect(nova.page.getByRole('button', { name: '已加载 1 条记忆', exact: true })).toBeVisible()
  expect(JSON.stringify(summary)).not.toContain('Always check release notes')
  await nova.page.getByRole('button', { name: '已加载 1 条记忆', exact: true }).click()
  await nova.page.locator('.memory-settings-panel__advanced > summary').click()
  await expect(nova.page.getByText('开局记忆预览', { exact: true })).toBeVisible()
  await nova.page.getByRole('button', { name: '返回应用', exact: true }).click()
  await nova.page.getByRole('button', { name: '当前会话操作', exact: true }).click()
  await nova.page.getByRole('menuitem', { name: '本会话不记忆', exact: true }).click()
  await expect.poll(async () => (await nova.getWorkspace()).availableSessions.find(session => session.id === first)?.memoryOptOut).toBe(true)
  await expect(nova.page.getByRole('button', { name: '已加载 1 条记忆', exact: true })).toHaveCount(0)
  nova.provider.enqueue({ kind: 'text', text: 'MEMORY_PRIVATE_READY' })
  await nova.sendPrompt('私密内容不应写入记忆')
  await nova.waitUntilIdle()
  const wire = nova.provider.requests.at(-1)?.body
  expect(JSON.stringify(wire?.tools)).not.toMatch(/memory_(read|search|manage)/)
  const system = Array.isArray(wire?.messages) ? wire.messages.filter((message: { role?: string }) => message.role === 'system') : []
  expect(JSON.stringify(system)).not.toContain('Always check release notes')
  await nova.createSession()
  await expect(nova.page.getByRole('button', { name: /^已加载 \d+ 条记忆$/ })).toHaveCount(0)
  await nova.selectSession(first)
  await nova.page.reload()
  await expect(nova.page.getByLabel('消息输入')).toBeEditable()
  expect((await nova.getWorkspace()).availableSessions.find(session => session.id === first)?.memoryOptOut).toBe(true)
  expect(JSON.parse(await readFile(path.join(nova.profileRoot, 'userData', 'sessions', first, 'session.json'), 'utf8')).memoryOptOut).toBe(true)
  // 渲染层拿到的只有主进程给出的原因，不带 Electron 的通道前缀
  const rejection = await nova.page.evaluate(async () => {
    const api = (window as unknown as { api: { invoke: (channel: string, ...args: unknown[]) => Promise<unknown> } }).api
    return api.invoke('session:set-memory-opt-out', { sessionId: 'missing', optOut: true })
      .then(() => null, (error: unknown) => (error instanceof Error ? error.message : String(error)))
  })
  expect(rejection).toBe('主会话不存在')
  expect(nova.pageErrors).toEqual([])
})

test('旧会话迟到完成后，当前会话不会被旧结果污染', async ({ nova }) => {
  nova.provider.enqueue({
    kind: 'hold',
    id: 'old-session-run',
    text: 'OLD_SESSION_LATE_RESULT'
  })

  const before = await nova.getWorkspace()
  const oldSessionId = before.currentSessionId
  expect(oldSessionId).not.toBeNull()
  if (!oldSessionId) throw new Error('old session id missing')

  await nova.sendPrompt('在旧会话中保持运行')
  await expect(nova.page.getByRole('button', { name: '中断生成' })).toBeVisible()

  const next = await nova.createSession()
  expect(next.currentSessionId).not.toBe(oldSessionId)
  await expect(nova.page.getByLabel('消息输入')).toBeEditable()

  nova.provider.release('old-session-run')
  await expect.poll(async () => {
    const snapshot = await nova.getRunSnapshot(oldSessionId)
    return snapshot != null && isTerminalRunStatus(snapshot.status)
  }).toBe(true)

  expect((await nova.getWorkspace()).currentSessionId).toBe(next.currentSessionId)
  await expect(nova.page.getByText('OLD_SESSION_LATE_RESULT', { exact: false })).toHaveCount(0)
  await expect(nova.page.getByLabel('消息输入')).toBeEditable()
})

test('两个会话并发时，后台读取和结束不改变前台焦点或停止目标', async ({ nova }) => {
  const first = (await nova.getWorkspace()).currentSessionId
  if (!first) throw new Error('first session id missing')
  nova.provider.enqueue({ kind: 'hold', id: 'concurrent-a', text: 'CONCURRENT_A_DONE' })
  await nova.sendPrompt('保持会话 A 运行')
  await nova.provider.waitForRequestCount(1)
  const second = (await nova.createSession()).currentSessionId
  if (!second) throw new Error('second session id missing')
  nova.provider.enqueue({ kind: 'hold', id: 'concurrent-b', text: 'CONCURRENT_B_DONE' })
  await nova.sendPrompt('保持会话 B 运行')
  await nova.provider.waitForRequestCount(2)
  expect((await nova.getRunSnapshot(first))?.status).toBe('running')
  expect((await nova.getRunSnapshot(second))?.status).toBe('running')
  expect((await nova.getWorkspace()).currentSessionId).toBe(second)

  nova.provider.release('concurrent-a')
  await expect.poll(async () => (await nova.getRunSnapshot(first))?.status).toBe('completed')
  await expect(nova.page.getByRole('button', { name: '中断生成' })).toBeVisible()
  expect((await nova.getWorkspace()).currentSessionId).toBe(second)
  expect((await nova.getRunSnapshot(second))?.status).toBe('running')
  await expect(nova.page.getByText('CONCURRENT_A_DONE', { exact: false })).toHaveCount(0)

  await nova.page.getByRole('button', { name: '中断生成' }).click()
  await nova.waitUntilIdle()
  expect((await nova.getRunSnapshot(first))?.status).toBe('completed')
  expect((await nova.getRunSnapshot(second))?.status).toBe('cancelled')
})
