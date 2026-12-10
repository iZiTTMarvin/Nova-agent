import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { LOAD_LLM_REGISTRY, WORKSPACE_SET_SESSION_MODEL } from '../../../src/shared/ipc/channels'
import { expect, test } from '../fixtures/nova'

test('provider 失败后 run 明确失败且展示具体原因，用户可以继续输入 @gate', async ({ nova }) => {
  nova.provider.enqueue({
    kind: 'error',
    status: 400,
    body: { error: { message: 'NOVA_E2E_PROVIDER_FAILURE maximum output token limit' } }
  })

  await nova.sendPrompt('触发可控 provider 失败')

  await expect.poll(async () => (await nova.getRunSnapshot())?.status, { timeout: 15_000 }).toBe('failed')
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(1)
  await expect(nova.page.getByText('HTTP 400：NOVA_E2E_PROVIDER_FAILURE', { exact: false }).first()).toBeVisible()
  await expect(nova.page.getByLabel('消息输入')).toBeEditable()
})

test('工具名称缺失时整批拒绝执行，明确失败且用户能够继续对话 @gate', async ({ nova }) => {
  nova.provider.enqueue({
    kind: 'raw',
    events: [
      { payload: { choices: [{ delta: { tool_calls: [
        { index: 0, id: 'call_write_blocked', function: { name: 'write', arguments: '{"path":"e2e-marker.txt","content":"SHOULD_NOT_WRITE"}' } },
        { index: 1, id: 'call_missing_name', function: { name: '', arguments: '{"path":"."}' } }
      ] }, finish_reason: null }] } },
      { payload: { choices: [{ delta: {}, finish_reason: 'tool_calls' }] } }
    ]
  })

  await nova.sendPrompt('触发工具名称缺失的响应')
  await expect.poll(async () => (await nova.getRunSnapshot())?.status).toBe('failed')
  await nova.waitUntilIdle()

  expect(nova.provider.requests).toHaveLength(1)
  expect(await readFile(path.join(nova.workspacePath, 'e2e-marker.txt'), 'utf8')).toBe('Nova Electron E2E marker\n')
  await expect(nova.page.getByText('模型返回的工具调用格式不完整或不一致', { exact: false }).first()).toBeVisible()
  await expect(nova.page.getByText('不可用：未注册工具', { exact: false })).toHaveCount(0)
  await expect(nova.page.getByLabel('消息输入')).toBeEditable()

  nova.provider.enqueue({ kind: 'text', text: 'NOVA_PROTOCOL_FAILURE_RECOVERED' })
  await nova.sendPrompt('继续对话')
  await expect(nova.page.getByText('NOVA_PROTOCOL_FAILURE_RECOVERED', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  expect((await nova.getRunSnapshot())?.status).toBe('completed')
  expect(nova.provider.requests).toHaveLength(2)
  expect(nova.pageErrors).toEqual([])
})

test('中途断流后自动重放，整轮正常完成且半截正文不残留 @gate', async ({ nova }) => {
  nova.provider.enqueue(
    { kind: 'drop', chunks: ['NOVA_E2E_PARTIAL_'] },
    { kind: 'text', text: 'NOVA_E2E_REPLAY_OK' }
  )

  await nova.sendPrompt('触发中途断流')

  await expect.poll(async () => (await nova.getRunSnapshot())?.status, { timeout: 20_000 }).toBe('completed')
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(2)
  await expect(nova.page.getByText('NOVA_E2E_REPLAY_OK', { exact: false })).toHaveCount(1)
  await expect(nova.page.getByText('NOVA_E2E_PARTIAL_', { exact: false })).toHaveCount(0)
  await expect(nova.page.getByLabel('消息输入')).toBeEditable()
})

test('非标准 SSE 空格与分段内容数组完整渲染，且已有会话续发不丢失标题 @gate', async ({ nova }) => {
  nova.provider.enqueue(
    {
      kind: 'raw_response',
      contentType: 'text/event-stream; charset=utf-8',
      body: [
        'data:{"choices":[{"index":0,"delta":{"content":"NOVA_COMPACT_SSE_BODY"},"finish_reason":null}]}\n\n',
        'data:{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ].join('')
    },
    {
      kind: 'raw_response',
      contentType: 'text/event-stream; charset=utf-8',
      body: [
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: [{ type: 'text', text: 'NOVA_PARTS_ARRAY_OK' }] }, finish_reason: null }]
        })}\n\n`,
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ].join('')
    }
  )

  await nova.sendPrompt('供应商协议回归首问')
  await expect(nova.page.getByText('NOVA_COMPACT_SSE_BODY', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  expect((await nova.getRunSnapshot())?.status).toBe('completed')
  await expect(nova.page.getByText('供应商协议回归首问', { exact: false }).first()).toBeVisible()

  await nova.sendPrompt('追问分段数组正文')
  await expect(nova.page.getByText('NOVA_PARTS_ARRAY_OK', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  expect((await nova.getRunSnapshot())?.status).toBe('completed')
  await expect(nova.page.getByText('[object Object]', { exact: false })).toHaveCount(0)
  // 续发完成后顶部与侧边栏仍保持原标题，不回落为「新会话」
  await expect(
    nova.page.getByRole('navigation', { name: 'Side navigation' }).getByText('供应商协议回归首问', { exact: false })
  ).toBeVisible()
  await expect(nova.page.locator('.chat-session-breadcrumb__session')).toHaveText(/供应商协议回归首问/)
  expect(nova.pageErrors).toEqual([])
})

test('连续两轮完整断流后第三轮恢复成功，不残留运行态且消息无重复 @gate', async ({ nova }) => {
  // 每轮完整断流消耗 1 次首次 + 2 次不确定重放 = 3 次请求
  nova.provider.enqueue(
    { kind: 'drop', chunks: ['DROP_CYCLE_1_'] },
    { kind: 'drop', chunks: ['DROP_CYCLE_1_'] },
    { kind: 'drop', chunks: ['DROP_CYCLE_1_'] },
    { kind: 'drop', chunks: ['DROP_CYCLE_2_'] },
    { kind: 'drop', chunks: ['DROP_CYCLE_2_'] },
    { kind: 'drop', chunks: ['DROP_CYCLE_2_'] },
    { kind: 'text', text: 'NOVA_MULTI_DROP_RECOVERED' }
  )

  await nova.sendPrompt('连续断流第一轮')
  await expect.poll(async () => (await nova.getRunSnapshot())?.status, { timeout: 25_000 }).toBe('failed')
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(3)

  await nova.sendPrompt('连续断流第二轮')
  await expect.poll(async () => (await nova.getRunSnapshot())?.status, { timeout: 25_000 }).toBe('failed')
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(6)

  await nova.sendPrompt('健康恢复第三轮')
  await expect(nova.page.getByText('NOVA_MULTI_DROP_RECOVERED', { exact: false })).toHaveCount(1)
  await nova.waitUntilIdle()
  expect((await nova.getRunSnapshot())?.status).toBe('completed')
  expect(nova.provider.requests).toHaveLength(7)
  expect(nova.pageErrors).toEqual([])
})

test('窄聊天栏内暂停队列留在聊天栏边界内且所有操作可点击恢复 @gate', async ({ nova }) => {
  const { page, app } = nova
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed())
    win?.setBounds({ x: 60, y: 60, width: 1200, height: 800 })
  })

  // 打开右侧文件面板并向左侧拖大，使聊天栏收窄到约 290–320px
  await page.getByRole('button', { name: '审阅、文件与浏览面板' }).click()
  await page.waitForFunction(() => {
    const panel = document.querySelector('.inspector-panel')
    return panel !== null && panel.getBoundingClientRect().width > 0 && panel.getAnimations().length === 0
  })
  const resizeHandle = page.locator('.inspector-panel__resize')
  const handleBox = await resizeHandle.boundingBox()
  if (!handleBox) throw new Error('inspector resize handle missing')
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 240)
  await page.mouse.down()
  await page.mouse.move(handleBox.x - 240, handleBox.y + 240, { steps: 10 })
  await page.mouse.up()

  // 启动挂起回答 → 发送追问 → 转排队 → 停止触发暂停态
  nova.provider.enqueue(
    { kind: 'hold', id: 'narrow-hold', before: '先输出一段长回答占位…', text: '不会被释放' },
    { kind: 'text', text: 'NOVA_NARROW_QUEUE_RESUMED' }
  )
  await nova.sendPrompt('窄栏第一轮长回答')
  await expect(page.getByRole('button', { name: '中断生成' })).toBeVisible()

  const input = page.getByLabel('消息输入')
  await input.fill('窄栏排队追问内容验证不溢出右侧面板')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.getByRole('button', { name: '转排队' })).toBeVisible()
  await page.getByRole('button', { name: '转排队' }).click()

  await page.getByRole('button', { name: '中断生成' }).click()
  await nova.waitUntilIdle()

  const queuePanel = page.locator('.input-queue')
  await expect(queuePanel).toBeVisible()
  await expect(page.getByRole('button', { name: '继续发送' })).toBeVisible()

  const geometry = await page.evaluate(() => {
    const chat = document.querySelector('.chat-workspace')?.getBoundingClientRect()
    const queue = document.querySelector('.input-queue')?.getBoundingClientRect()
    const inspector = document.querySelector('.inspector-panel')?.getBoundingClientRect()
    const rows = Array.from(document.querySelectorAll('.input-queue__status, .input-queue__queued')).map(el =>
      el.getBoundingClientRect()
    )
    return { chat, queue, inspector, rows }
  })
  expect(geometry.chat).not.toBeNull()
  expect(geometry.queue).not.toBeNull()
  expect(geometry.inspector).not.toBeNull()
  expect(geometry.queue!.right).toBeLessThanOrEqual(geometry.chat!.right + 1)
  expect(geometry.queue!.right).toBeLessThanOrEqual(geometry.inspector!.left + 1)
  for (const row of geometry.rows) {
    expect(row.right).toBeLessThanOrEqual(geometry.chat!.right + 1)
  }

  await page.getByRole('button', { name: '继续发送' }).click()
  await expect(page.getByText('NOVA_NARROW_QUEUE_RESUMED', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  expect((await nova.getRunSnapshot())?.status).toBe('completed')
  expect(nova.pageErrors).toEqual([])
})

test('设置页粘贴完整 /v1/chat/completions 地址可正常拉取模型并完成对话 @gate', async ({ nova }) => {
  const { page } = nova
  const providerName = '完整端点服务商'
  const apiKey = 'nova-e2e-full-endpoint-key'
  nova.provider.setExpectedApiKey(apiKey)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('tab', { name: '模型' }).click()
  await page.getByRole('button', { name: /添加自定义服务商/ }).click()

  await page.getByLabel('名称', { exact: true }).fill(providerName)
  await page.getByLabel('接口地址').fill(`${nova.provider.baseUrl}/chat/completions`)
  await page.getByRole('textbox', { name: 'API 密钥', exact: true }).fill(apiKey)
  await page.getByRole('button', { name: '获取可用模型', exact: true }).click()

  const picker = page.locator('dialog.llm-picker')
  await expect(picker).toBeVisible()
  await expect(picker.getByText('nova-e2e-model', { exact: true })).toBeVisible()
  await picker.getByText('nova-e2e-model', { exact: true }).click()
  await picker.getByRole('button', { name: /添加|确认/ }).click()

  const providers = page.getByRole('list', { name: '模型服务商' })
  await providers.evaluate(list => {
    const observer = new MutationObserver(() => {
      const editorCount = list.querySelectorAll('.llm-editor').length
      if (editorCount > 1) list.setAttribute('data-duplicate-editors', 'true')
      if (editorCount === 0) observer.disconnect()
    })
    observer.observe(list, { childList: true, subtree: true })
  })
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expect(providers.locator('.llm-editor')).toHaveCount(0)
  await expect(providers).not.toHaveAttribute('data-duplicate-editors', 'true')
  await page.getByRole('button', { name: '返回应用' }).click()
  await expect(page.getByRole('button', { name: '返回应用' })).toBeHidden()

  const registry = await nova.invoke(LOAD_LLM_REGISTRY)
  const provider = registry?.providers.find(entry => entry.name === providerName)
  const model = provider?.models.find(entry => entry.modelId === 'nova-e2e-model')
  if (!provider || !model) throw new Error('Missing saved endpoint model')
  await nova.invoke(WORKSPACE_SET_SESSION_MODEL, { ref: { providerId: provider.id, modelEntryId: model.id } })
  nova.provider.enqueue({ kind: 'text', text: 'NOVA_FULL_ENDPOINT_URL_OK' })
  await nova.sendPrompt('验证完整端点地址规范化')
  await expect(page.getByText('NOVA_FULL_ENDPOINT_URL_OK', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  expect((await nova.getRunSnapshot())?.status).toBe('completed')
  expect(nova.provider.requests).toHaveLength(1)
  expect(nova.provider.requests[0]?.authorization).toBe(`Bearer ${apiKey}`)
  expect(nova.pageErrors).toEqual([])
})

test('快照文件持续被占用时显式中断并解除运行态，解锁后重跑写入一次成功 @gate', async ({ nova }) => {
  const targetFile = path.join(nova.workspacePath, 'lock-delivery.txt')

  // 在工具边界响应返回前打开 snapshot.json 占用，确定性命中工具提交路径的 EPERM
  await nova.app.evaluate(() => {
    const fs = process.getBuiltinModule('fs')!
    const origRename = fs.renameSync
    let locked = false
    ;(globalThis as Record<string, unknown>).__novaLockSnapshot = () => {
      locked = true
    }
    ;(globalThis as Record<string, unknown>).__novaUnlockSnapshot = () => {
      locked = false
    }
    ;(globalThis as Record<string, unknown>).__novaRestoreRename = () => {
      fs.renameSync = origRename
    }
    fs.renameSync = (from, to) => {
      if (locked && String(to).endsWith('snapshot.json')) {
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
      return origRename(from, to)
    }
  })

  try {
    let phaseBRequests = 0
    nova.provider.setTurnFactory(async record => {
      const payload = JSON.stringify(record.body)
      if (payload.includes('LOCK_PHASE_B')) {
        phaseBRequests += 1
        if (phaseBRequests === 1) {
          return {
            kind: 'tool',
            name: 'write',
            arguments: { path: 'lock-delivery.txt', content: 'LOCK_RECOVERED_ONCE' },
            callId: 'call_write_recovered'
          }
        }
        return { kind: 'text', text: 'NOVA_LOCK_RECOVERED_DONE' }
      }
      await nova.app.evaluate(() => {
        ;(globalThis as { __novaLockSnapshot?: () => void }).__novaLockSnapshot?.()
      })
      return {
        kind: 'tool',
        name: 'write',
        arguments: { path: 'lock-delivery.txt', content: 'LOCK_RECOVERED_ONCE' },
        callId: 'call_write_locked'
      }
    })
    await nova.sendPrompt('触发工具阶段快照持续占用 LOCK_PHASE_A')

    await expect.poll(async () => (await nova.getRunSnapshot())?.status, { timeout: 20_000 }).toBe('interrupted')
    await nova.waitUntilIdle()
    await expect(nova.page.getByText('本地运行状态保存失败', { exact: false }).first()).toBeVisible()
    // 未落盘的工具边界不得在磁盘留下未记账文件，也不得在中断后继续发起后续模型请求
    await expect(readFile(targetFile, 'utf8')).rejects.toThrow()
    expect(nova.provider.requests).toHaveLength(1)
    expect(nova.mainConsole.filter(line => line.includes('[EventBus] listener error'))).toHaveLength(0)

    // 解除占用后重新发起请求，交付一次且完成
    await nova.app.evaluate(() => {
      ;(globalThis as { __novaUnlockSnapshot?: () => void }).__novaUnlockSnapshot?.()
    })
    await nova.sendPrompt('解锁后重试写入 LOCK_PHASE_B')
    await expect(nova.page.getByText('NOVA_LOCK_RECOVERED_DONE', { exact: false })).toBeVisible()
    await nova.waitUntilIdle()
    expect((await nova.getRunSnapshot())?.status).toBe('completed')
    expect(await readFile(targetFile, 'utf8')).toBe('LOCK_RECOVERED_ONCE')
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.app.evaluate(() => {
      ;(globalThis as { __novaRestoreRename?: () => void }).__novaRestoreRename?.()
    })
  }
})

test('150 轮不同工具调用保持进展并正常结束，不在 100 轮停止', async ({ nova }) => {
  test.setTimeout(90_000)
  const turns = Array.from({ length: 150 }, (_, index) => ({
    kind: 'tool' as const,
    name: 'read',
    arguments: { path: `progress-${index}.txt` },
    callId: `progress-${index}`
  }))
  await Promise.all(turns.map((turn, index) => writeFile(path.join(nova.workspacePath, turn.arguments.path), `Progress ${index}\n`, 'utf8')))
  nova.provider.enqueue(...turns, { kind: 'text', text: 'NOVA_LONG_TASK_COMPLETE' })
  await nova.sendPrompt('按顺序读取 150 个进度文件后报告完成')
  await expect.poll(async () => (await nova.getRunSnapshot())?.status, { timeout: 60_000 }).toBe('completed')
  expect((await nova.getRunSnapshot())?.incompleteReason).toBeUndefined()
  expect(nova.provider.requests).toHaveLength(151)
  await expect(nova.page.getByText('NOVA_LONG_TASK_COMPLETE', { exact: false })).toBeVisible()
  await expect(nova.page.locator('.ask-question-panel')).toHaveCount(0)
  await nova.waitUntilIdle()
})

for (const choice of ['换个思路继续', '继续，本轮不再提醒', '停止'] as const) {
  test(`重复工具调用先自救再等待用户，选择「${choice}」后遵守裁决`, async ({ nova }, testInfo) => {
    const count = choice === '继续，本轮不再提醒' ? 15 : 7
    nova.provider.enqueue(
      ...Array.from({ length: count }, (_, index) => ({
        kind: 'tool' as const, name: 'read', arguments: { path: 'e2e-marker.txt' }, callId: `repeat-${index}`
      })),
      { kind: 'text', text: 'NOVA_ADJUDICATED_COMPLETE' }
    )
    await nova.sendPrompt('读取标记文件并检查循环保护')
    const panel = nova.page.locator('.ask-question-panel')
    await expect(panel).toContainText('循环检测')
    expect((await nova.getRunSnapshot())?.status).toBe('waiting_user')
    expect(nova.provider.requests).toHaveLength(7)
    await panel.getByRole('radio', { name: new RegExp(choice) }).check()
    await nova.page.screenshot({ path: testInfo.outputPath('loop-adjudication.png') })
    await panel.getByRole('button', { name: '提交答案', exact: true }).click()
    await nova.waitUntilIdle()
    const snapshot = await nova.getRunSnapshot()
    expect(snapshot?.status).toBe('completed')
    if (choice === '停止') {
      expect(snapshot?.incompleteReason).toBe('no_progress')
      expect(nova.provider.requests).toHaveLength(7)
      await expect(nova.page.getByText('NOVA_ADJUDICATED_COMPLETE', { exact: false })).toHaveCount(0)
    } else {
      expect(snapshot?.incompleteReason).toBeUndefined()
      await expect(nova.page.getByText('NOVA_ADJUDICATED_COMPLETE', { exact: false })).toBeVisible()
      expect(nova.provider.requests).toHaveLength(count + 1)
    }
    expect(nova.pageErrors).toEqual([])
  })
}
