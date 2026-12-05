import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { assertSessionDetail } from '../../../src/shared/session/loadError'
import { expect, test, type NovaHarness } from '../fixtures/nova'

async function completeFileTurn(nova: NovaHarness) {
  await nova.createSession('default')
  const file = path.join(nova.workspacePath, 'branch-example.txt')
  await writeFile(file, 'baseline\n')
  nova.provider.enqueue(
    { kind: 'tool', name: 'read', arguments: { path: 'branch-example.txt' } },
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
  await editButton.press('Enter')
  const editor = nova.page.getByLabel('编辑消息', { exact: true })
  const editorBox = await editor.boundingBox()
  expect(editorBox?.width ?? 0).toBeGreaterThanOrEqual(300)
  expect(editorBox?.height ?? 0).toBeGreaterThanOrEqual(70)
  const invalid = '/invalid-edit-command'
  await editor.fill(invalid)
  await nova.page.getByRole('button', { name: '仅重发', exact: true }).press('Enter')
  await expect(nova.page.getByRole('alert').filter({ hasText: invalid })).toBeVisible()
  await expect(editor).toHaveValue(invalid)
  expect(await readFile(file, 'utf8')).toBe('agent changes\n')
  expect(assertSessionDetail(await nova.invoke('load-session', { sessionId })).messages.map(message => message.content))
    .toContain('ORIGINAL_BRANCH_ANSWER')
  expect(nova.provider.requests).toHaveLength(3)

  await editor.fill('说明这个文件的用途')
  nova.provider.enqueue({ kind: 'text', text: 'EDITED_BRANCH_ANSWER' })
  await nova.page.getByRole('button', { name: '仅重发', exact: true }).press('Enter')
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

test('编辑重发选择撤销后重发：外部修改冲突时中止重发且不覆盖，正常时安全撤销并创建新分支', async ({ nova }) => {
  const file = await completeFileTurn(nova)
  const { currentSessionId: sessionId } = await nova.getWorkspace()
  if (!sessionId) throw new Error('missing session')

  // 1) 外部修改冲突：撤销后重发中止，不覆盖用户手动改动，也不发送请求或创建分支
  await writeFile(file, 'user edited manually\n', 'utf8')
  const editButton = nova.page.getByRole('button', { name: '编辑并重发', exact: true })
  await nova.page.getByRole('article', { name: 'Message from user' }).hover()
  await editButton.press('Enter')
  const editor = nova.page.getByLabel('编辑消息', { exact: true })
  await editor.fill('冲突场景下改写提示')
  await nova.page.getByRole('button', { name: '撤销后重发', exact: true }).press('Enter')

  await expect(nova.page.getByRole('alert')).toContainText(/中止重发|撤销失败|已变更|已修改|过期/)
  await expect(editor).toHaveValue('冲突场景下改写提示')
  expect(await readFile(file, 'utf8')).toBe('user edited manually\n')
  expect(nova.provider.requests).toHaveLength(3)
  expect(assertSessionDetail(await nova.invoke('load-session', { sessionId })).messages.map(m => m.content))
    .toContain('ORIGINAL_BRANCH_ANSWER')

  // 2) 新会话干净轮次：正常「撤销后重发」恢复紧邻一轮文件并成功创建新分支
  await nova.createSession('default')
  const cleanFile = await completeFileTurn(nova)
  await nova.page.getByRole('article', { name: 'Message from user' }).hover()
  await nova.page.getByRole('button', { name: '编辑并重发', exact: true }).press('Enter')
  const cleanEditor = nova.page.getByLabel('编辑消息', { exact: true })
  await cleanEditor.fill('安全撤销后再重发')
  nova.provider.enqueue({ kind: 'text', text: 'UNDO_AND_RESEND_ANSWER' })
  await nova.page.getByRole('button', { name: '撤销后重发', exact: true }).press('Enter')

  await expect(nova.page.getByText('UNDO_AND_RESEND_ANSWER', { exact: true })).toBeVisible()
  await nova.waitUntilIdle()
  expect(await readFile(cleanFile, 'utf8')).toBe('baseline\n')
})

test('会话自己的追问跨切换和刷新保留，在后台完成后发出一次', async ({ nova }) => {
  await nova.createSession('default')
  const { currentSessionId: first } = await nova.getWorkspace()
  if (!first) throw new Error('missing session')
  nova.provider.enqueue({ kind: 'hold', id: 'queue-owner', text: 'FIRST_TURN_DONE' })
  await nova.sendPrompt('排队的原会话')
  await nova.provider.waitForRequestCount(1)
  const input = nova.page.getByLabel('消息输入')
  const queue = nova.page.getByTestId('input-queue-queued')
  const invalidQueueInput = '/invalid-queue-command 检查输入'
  await input.fill(invalidQueueInput)
  await input.press('Control+Enter')
  await expect(nova.page.getByText(/未找到技能 \/invalid-queue-command/)).toBeVisible()
  await expect(input).toHaveText(invalidQueueInput)
  await expect(queue).toHaveCount(0)
  const followUp = '补充检查 Windows'
  await input.fill(followUp)
  await input.press('Control+Enter')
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
  await expect.poll(async () => assertSessionDetail(await nova.invoke('load-session', { sessionId: first })).messages.at(-1)?.content)
    .toBe('FOLLOWUP_DONE')
  expect((await nova.getWorkspace()).currentSessionId).toBe(second)
  await expect(nova.page.getByText('FOLLOWUP_DONE', { exact: true })).toHaveCount(0)
  await nova.selectSession(first)
  await expect(nova.page.getByText('FOLLOWUP_DONE', { exact: true })).toBeVisible()
  await expect(queue).toHaveCount(0)
  expect(nova.provider.requests).toHaveLength(2)
})

test('停止后暂停待发输入，编辑取回时保留 Composer 草稿', async ({ nova }) => {
  await nova.createSession('default')
  nova.provider.enqueue({ kind: 'hold', id: 'queue-stop', text: 'STOPPED_TURN' })
  await nova.sendPrompt('保持运行，随后停止')
  await nova.provider.waitForRequestCount(1)
  const input = nova.page.getByLabel('消息输入')
  await input.fill('原始追问')
  await input.press('Control+Enter')
  await expect(nova.page.getByTestId('input-queue-queued')).toBeVisible()
  await nova.page.getByRole('button', { name: '中断生成' }).click()
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(1)

  await expect(nova.page.getByText('本轮已停止，待发送消息已暂停')).toBeVisible()
  await input.fill('已有草稿')
  await nova.page.getByRole('button', { name: '编辑', exact: true }).click()
  await expect(input).toContainText('已有草稿')
  await expect(input).toContainText('原始追问')
  await expect(nova.page.getByTestId('input-queue-queued')).toHaveCount(0)
  await input.fill('修改后的追问')
  nova.provider.enqueue({ kind: 'text', text: 'EDITED_FOLLOWUP_DONE' })
  await input.press('Enter')
  await expect(nova.page.getByText('EDITED_FOLLOWUP_DONE')).toBeVisible()
  await expect(nova.page.getByTestId('input-queue-queued')).toHaveCount(0)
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
  await input.press('Control+Enter')
  await expect(nova.page.getByTestId('input-queue-queued')).toBeVisible()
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
  expect(await nova.invoke('input-queue:command', { sessionId, action: 'list' })).toMatchObject({
    kind: 'view',
    view: { items: [{ content: '检查排队里的图片', imageRefs: [{ fileName: 'queued.png' }], status: 'pending' }] }
  })
  expect(nova.provider.requests).toHaveLength(1)

  for (const provider of registry.providers) {
    for (const model of provider.models) model.supportsVision = true
  }
  await nova.invoke('save-llm-registry', registry)
  nova.provider.enqueue({ kind: 'text', text: 'QUEUED_IMAGE_DONE' })
  await nova.page.getByRole('button', { name: '继续发送' }).click()
  await expect(nova.page.getByText('QUEUED_IMAGE_DONE')).toBeVisible()
  expect(JSON.stringify(nova.provider.requests[1]?.body.messages)).toContain('data:image/png;base64')
})


test('引导在安全边界接纳，并即时出现在折叠过程之外', async ({ nova }) => {
  await nova.createSession('default')
  nova.provider.enqueue(
    { kind: 'hold', id: 'before-steering', text: 'BEFORE_STEERING' },
    { kind: 'hold', id: 'after-steering', text: 'AFTER_STEERING' }
  )
  await nova.sendPrompt('开始工作')
  await nova.provider.waitForRequestCount(1)
  const input = nova.page.getByLabel('消息输入')
  await input.fill('/plan')
  await nova.page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(nova.page.getByText(/命令或技能需等待本轮结束/)).toBeVisible()
  await expect(input).toHaveText('/plan')
  await input.fill('先检查新标题')
  await input.press('Enter')
  await expect(nova.page.getByTestId('input-queue-steering')).toContainText('先检查新标题')
  nova.provider.release('before-steering')
  await nova.provider.waitForRequestCount(2)
  expect(nova.provider.requests[1].body.messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'user', content: '先检查新标题' })
  ]))
  const bubble = nova.page.getByTestId('user-steering-message')
  await expect(bubble).toHaveText('先检查新标题')
  await expect(nova.page.getByTestId('input-queue-steering')).toHaveCount(0)
  await expect(nova.page.locator('.turn-process-tree__body').getByTestId('user-steering-message')).toHaveCount(0)
  nova.provider.release('after-steering')
  await nova.waitUntilIdle()
  await expect(nova.page.getByTestId('turn-process-header')).toHaveAttribute('aria-expanded', 'false')
  await expect(bubble).toBeVisible()
  await nova.page.reload()
  await expect(bubble).toHaveText('先检查新标题')
  expect(nova.provider.requests).toHaveLength(2)
})

test('默认排队时 Enter 排队，Ctrl+Enter 同轮引导', async ({ nova }) => {
  await nova.invoke('settings:set', { runningEnterAction: 'queue' })
  await nova.page.reload()
  await nova.createSession('default')
  nova.provider.enqueue(
    { kind: 'hold', id: 'queue-shortcut', text: 'ORIGINAL' },
    { kind: 'text', text: 'STEERED' },
    { kind: 'text', text: 'QUEUED' }
  )
  await nova.sendPrompt('先开始')
  await nova.provider.waitForRequestCount(1)
  const input = nova.page.getByLabel('消息输入')
  await input.fill('下一轮再聊')
  await input.press('Enter')
  await expect(nova.page.getByTestId('input-queue-queued')).toContainText('下一轮再聊')
  await input.fill('现在先转向')
  await input.press('Control+Enter')
  await expect(nova.page.getByTestId('input-queue-steering')).toContainText('现在先转向')
  nova.provider.release('queue-shortcut')
  await expect(nova.page.getByText('QUEUED', { exact: true })).toBeVisible()
  expect(nova.provider.requests[1].body.messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'user', content: '现在先转向' })
  ]))
  expect(nova.provider.requests[1].body.messages).not.toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'user', content: '下一轮再聊' })
  ]))
})

test('在待回答问题中发消息会持久关闭提问，同一轮接纳引导', async ({ nova }) => {
  const { currentSessionId: sessionId } = await nova.createSession('default')
  if (!sessionId) throw new Error('missing session')
  nova.provider.enqueue({
    kind: 'tool', name: 'askQuestion', callId: 'ask-about-direction',
    arguments: { questions: [{ question: '这次选哪条路线？', options: [{ label: 'A 路线' }, { label: 'B 路线' }] }] }
  }, { kind: 'text', text: 'QUESTION_STEERED' })
  await nova.sendPrompt('先问我走哪条路线')
  await expect(nova.page.getByText('这次选哪条路线？', { exact: true })).toBeVisible()
  const before = await nova.getRunSnapshot(sessionId)
  expect(before?.status).toBe('waiting_user')
  const input = nova.page.getByLabel('消息输入')
  await input.fill('用我刚发的方案继续')
  await input.press('Enter')
  await expect(nova.page.getByTestId('user-steering-message')).toHaveText('用我刚发的方案继续')
  await expect(nova.page.getByText('QUESTION_STEERED', { exact: true })).toBeVisible()
  const after = await nova.getRunSnapshot(sessionId)
  expect(after?.runId).toBe(before?.runId)
  expect(after?.pendingInteractions).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'askQuestion', status: 'dismissed' })
  ]))
  expect(JSON.stringify(nova.provider.requests[1].body.messages)).toContain('User dismissed the question.')
})


test('上一轮结束后迟到的引导会开启新轮，重复提交只接纳一次', async ({ nova }) => {
  await nova.createSession('default')
  const run = await nova.runTurnToCompletion({ prompt: '先完成这一轮', text: 'FIRST_COMPLETED' })
  if (!run.executionGeneration) throw new Error('missing run generation')
  const request = {
    sessionId: run.sessionId, submissionId: 'late-steer', content: '迟到的引导', mode: 'steer' as const,
    expectedRunId: run.runId, expectedGeneration: run.executionGeneration
  }
  nova.provider.enqueue({ kind: 'text', text: 'LATE_STEER_STARTED' })
  expect(await nova.invoke('input-queue:submit', request)).toEqual({ kind: 'started' })
  await expect(nova.page.getByText('LATE_STEER_STARTED', { exact: true })).toBeVisible()
  await nova.waitUntilIdle()
  expect(await nova.invoke('input-queue:submit', request)).toEqual({ kind: 'consumed' })
  const history = await nova.invoke('load-session-messages', { sessionId: run.sessionId, limit: 20 })
  expect(history.messages.filter(message => message.role === 'user' && message.content === request.content)).toHaveLength(1)
  expect(nova.provider.requests).toHaveLength(2)
})


test('编辑重发后新一轮仍在运行时，编辑框立即关闭且旧回答被新分支取代', async ({ nova }) => {
  await completeFileTurn(nova)
  const editor = nova.page.getByLabel('编辑消息', { exact: true })
  await nova.page.getByRole('article', { name: 'Message from user' }).hover()
  await nova.page.getByRole('button', { name: '编辑并重发', exact: true }).press('Enter')
  await editor.fill('换个问法：说明这个文件的用途')
  nova.provider.enqueue({ kind: 'hold', id: 'edited-run', before: 'EDITED_STREAMING', text: 'EDITED_DONE' })
  await nova.page.getByRole('button', { name: '仅重发', exact: true }).press('Enter')

  await expect(nova.page.getByText('EDITED_STREAMING')).toBeVisible()
  await expect(editor).toHaveCount(0)
  await expect(nova.page.getByText('ORIGINAL_BRANCH_ANSWER', { exact: true })).toHaveCount(0)
  await expect(nova.page.getByRole('article', { name: 'Message from user' })).toHaveCount(1)
  await expect(nova.page.getByText('换个问法：说明这个文件的用途')).toBeVisible()

  nova.provider.release('edited-run')
  await expect(nova.page.getByText('EDITED_DONE')).toBeVisible()
  await nova.waitUntilIdle()
})
