import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test, type NovaHarness } from '../fixtures/nova'

async function completeFileTurn(nova: NovaHarness) {
  await nova.createSession('default')
  const file = path.join(nova.workspacePath, 'branch-example.txt')
  await writeFile(file, 'baseline\n')
  nova.provider.enqueue(
    { kind: 'tool', name: 'write', arguments: { path: 'branch-example.txt', content: 'agent changes\n' } },
    { kind: 'text', text: 'ORIGINAL_BRANCH_ANSWER' }
  )
  await nova.sendPrompt('修改 branch-example.txt')
  await expect(nova.page.getByText('ORIGINAL_BRANCH_ANSWER', { exact: true })).toBeVisible()
  await nova.waitUntilIdle()
  expect(await readFile(file, 'utf8')).toBe('agent changes\n')
  return file
}

test('重新生成和翻页只改对话分支，手动保存的文件不变', async ({ nova }) => {
  const file = await completeFileTurn(nova)
  await writeFile(file, 'my manual changes\n')
  nova.provider.enqueue({ kind: 'text', text: 'REGENERATED_ANSWER' })
  await nova.page.getByRole('button', { name: '重新生成此回答', exact: true }).click()
  await expect(nova.page.getByText('REGENERATED_ANSWER', { exact: true })).toBeVisible()
  await nova.waitUntilIdle()
  expect(await readFile(file, 'utf8')).toBe('my manual changes\n')
  const previous = nova.page.getByRole('button', { name: '上一条分支', exact: true })
  await previous.click()
  await expect(nova.page.getByText('ORIGINAL_BRANCH_ANSWER', { exact: true })).toBeVisible()
  expect(await readFile(file, 'utf8')).toBe('my manual changes\n')
  await nova.page.getByRole('button', { name: '下一条分支', exact: true }).click()
  await expect(nova.page.getByText('REGENERATED_ANSWER', { exact: true })).toBeVisible()
  expect(await readFile(file, 'utf8')).toBe('my manual changes\n')
})

test('拒绝编辑重发保留原分支、文件和编辑内容，改好后可以重新发送', async ({ nova }) => {
  const file = await completeFileTurn(nova)
  const { currentSessionId: sessionId } = await nova.getWorkspace()
  if (!sessionId) throw new Error('missing session')
  const editButton = nova.page.getByRole('button', { name: '编辑并重发', exact: true })
  await nova.page.getByRole('article', { name: 'Message from user' }).hover()
  await editButton.click()
  const editor = nova.page.getByLabel('编辑消息', { exact: true })
  const invalid = '/invalid-edit-command'
  await editor.fill(invalid)
  await nova.page.getByRole('button', { name: '重发', exact: true }).click()
  await expect(nova.page.getByRole('alert').filter({ hasText: invalid })).toBeVisible()
  await expect(editor).toHaveValue(invalid)
  expect(await readFile(file, 'utf8')).toBe('agent changes\n')
  expect((await nova.invoke('load-session', { sessionId })).messages.map(message => message.content))
    .toContain('ORIGINAL_BRANCH_ANSWER')
  expect(nova.provider.requests).toHaveLength(2)

  await editor.fill('说明这个文件的用途')
  nova.provider.enqueue({ kind: 'text', text: 'EDITED_BRANCH_ANSWER' })
  await nova.page.getByRole('button', { name: '重发', exact: true }).click()
  await expect(nova.page.getByText('EDITED_BRANCH_ANSWER', { exact: true })).toBeVisible()
  await nova.waitUntilIdle()
  expect(JSON.stringify(nova.provider.requests.at(-1)?.body.messages)).not.toContain('ORIGINAL_BRANCH_ANSWER')
  expect(await readFile(file, 'utf8')).toBe('agent changes\n')
  await nova.page.reload()
  await expect(nova.page.getByText('EDITED_BRANCH_ANSWER', { exact: true })).toBeVisible()
  const editedMessage = nova.page.getByRole('article', { name: 'Message from user' })
  await expect(editedMessage).toHaveCount(1)
  await editedMessage.hover()
  await editedMessage.getByRole('button', { name: '上一条分支', exact: true }).click()
  await expect(nova.page.getByText('ORIGINAL_BRANCH_ANSWER', { exact: true })).toBeVisible()
  expect(await readFile(file, 'utf8')).toBe('agent changes\n')
})

test('会话自己的追问跨切换和刷新保留，在后台完成后发出一次', async ({ nova }) => {
  await nova.createSession('default')
  const { currentSessionId: first } = await nova.getWorkspace()
  if (!first) throw new Error('missing session')
  nova.provider.enqueue({ kind: 'hold', id: 'queue-owner', text: 'FIRST_TURN_DONE' })
  await nova.sendPrompt('排队的原会话')
  await nova.provider.waitForRequestCount(1)
  const input = nova.page.getByLabel('消息输入')
  const queue = nova.page.getByText('已排队 1 条消息', { exact: true })
  const invalidQueueInput = '/invalid-queue-command 检查输入'
  await input.fill(invalidQueueInput)
  await input.press('Enter')
  await expect(nova.page.getByText(/未找到技能 \/invalid-queue-command/)).toBeVisible()
  await expect(input).toHaveText(invalidQueueInput)
  await expect(queue).toHaveCount(0)
  const followUp = '补充检查 Windows'
  await input.fill(followUp)
  await input.press('Enter')
  await expect(queue).toBeVisible()
  await expect(input).toHaveText('')

  await nova.page.getByRole('button', { name: /^新会话/ }).first().click()
  await expect.poll(async () => (await nova.getWorkspace()).currentSessionId).not.toBe(first)
  await expect(queue).toHaveCount(0)
  await nova.selectSession(first)
  await expect(queue).toBeVisible()
  await nova.page.reload()
  await expect(queue).toBeVisible()
  await nova.createSession('default')
  const second = (await nova.getWorkspace()).currentSessionId
  expect(second).not.toBe(first)
  nova.provider.enqueue({ kind: 'text', text: 'FOLLOWUP_DONE' })
  nova.provider.release('queue-owner')
  await nova.provider.waitForRequestCount(2)
  expect(JSON.stringify(nova.provider.requests[1]?.body.messages)).toContain(followUp)
  await expect.poll(async () => (await nova.invoke('load-session', { sessionId: first })).messages.at(-1)?.content)
    .toBe('FOLLOWUP_DONE')
  expect((await nova.getWorkspace()).currentSessionId).toBe(second)
  await expect(nova.page.getByText('FOLLOWUP_DONE', { exact: true })).toHaveCount(0)
  await nova.selectSession(first)
  await expect(nova.page.getByText('FOLLOWUP_DONE', { exact: true })).toBeVisible()
  await expect(queue).toHaveCount(0)
  expect(nova.provider.requests).toHaveLength(2)
})

test('停止生成会留下待发追问，用户可以在队列中编辑后发送', async ({ nova }) => {
  await nova.createSession('default')
  nova.provider.enqueue({ kind: 'hold', id: 'queue-stop', text: 'STOPPED_TURN' })
  await nova.sendPrompt('保持运行，随后停止')
  await nova.provider.waitForRequestCount(1)
  const input = nova.page.getByLabel('消息输入')
  await input.fill('原始追问')
  await input.press('Enter')
  await expect(nova.page.getByText('已排队 1 条消息')).toBeVisible()
  await nova.page.getByRole('button', { name: '中断生成' }).click()
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(1)

  await nova.page.getByRole('button', { name: '编辑排队消息' }).click()
  await nova.page.getByRole('textbox', { name: '编辑排队消息' }).fill('修改后的追问')
  await nova.page.getByRole('button', { name: '保存排队消息' }).click()
  await expect(nova.page.getByText('修改后的追问', { exact: true })).toBeVisible()
  nova.provider.enqueue({ kind: 'text', text: 'EDITED_FOLLOWUP_DONE' })
  await nova.page.getByRole('button', { name: '发送排队消息' }).click()
  await expect(nova.page.getByText('EDITED_FOLLOWUP_DONE')).toBeVisible()
  await expect(nova.page.getByText('已排队 1 条消息')).toHaveCount(0)
  expect(JSON.stringify(nova.provider.requests[1]?.body.messages)).toContain('修改后的追问')
})

test('待发图片因模型能力变化被拒时保留附件和原文，换回模型可以重试', async ({ nova }) => {
  await nova.createSession('default')
  await nova.invoke('save-model-config', {
    baseUrl: nova.provider.baseUrl, apiKey: 'nova-e2e-key', modelId: 'nova-e2e-model',
    cacheProfile: 'generic', toolDialect: 'native', supportsVision: true
  })
  await nova.page.reload()
  nova.provider.enqueue({ kind: 'hold', id: 'queue-vision', text: 'BEFORE_VISION_ERROR' })
  await nova.sendPrompt('保持生成以便排队图片')
  await nova.provider.waitForRequestCount(1)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=', 'base64')
  await nova.page.locator('input[type="file"]').setInputFiles({ name: 'queued.png', mimeType: 'image/png', buffer: png })
  await expect(nova.page.locator('.image-preview-bar__item')).toHaveCount(1)
  const input = nova.page.getByLabel('消息输入')
  await input.fill('检查排队里的图片')
  await input.press('Enter')
  await expect(nova.page.getByText('已排队 1 条消息')).toBeVisible()
  const registry = await nova.invoke('load-llm-registry')
  if (!registry) throw new Error('missing registry')
  for (const provider of registry.providers) {
    for (const model of provider.models) model.supportsVision = false
  }
  await nova.invoke('save-llm-registry', registry)
  nova.provider.release('queue-vision')
  await expect(nova.page.getByRole('alert').filter({ hasText: '当前模型不支持图片输入' })).toBeVisible()
  const { currentSessionId: sessionId } = await nova.getWorkspace()
  if (!sessionId) throw new Error('missing session')
  expect(await nova.invoke('steering-queue', { sessionId, action: 'list' })).toEqual([
    expect.objectContaining({ content: '检查排队里的图片', imageNames: ['queued.png'], sending: false })
  ])
  expect(nova.provider.requests).toHaveLength(1)

  for (const provider of registry.providers) {
    for (const model of provider.models) model.supportsVision = true
  }
  await nova.invoke('save-llm-registry', registry)
  nova.provider.enqueue({ kind: 'text', text: 'QUEUED_IMAGE_DONE' })
  await nova.page.getByRole('button', { name: '发送排队消息' }).click()
  await expect(nova.page.getByText('QUEUED_IMAGE_DONE')).toBeVisible()
  expect(JSON.stringify(nova.provider.requests[1]?.body.messages)).toContain('data:image/png;base64')
})
