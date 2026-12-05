import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { SAVE_MODEL_CONFIG } from '../../../src/shared/ipc/channels'
import type { FakeTurn, RecordedRequest } from '../fixtures/fake-runtime'
import { expect, launchNova, test } from '../fixtures/nova'

function requestPurpose({ body }: RecordedRequest): 'main' | 'summary' | 'handoff' | 'tighten' {
  const message = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
  const content = typeof message?.content === 'string' ? message.content : ''
  if (content.includes('修正并收紧以下原始候选')) return 'tighten'
  if (content.includes('生成结构化交接')) return 'handoff'
  if (content.includes('请只总结上面被折叠的这一段对话')) return 'summary'
  return 'main'
}

const handoff = JSON.stringify({ schemaVersion: 1, goal: '继续分析', nextActions: '继续回复用户',
  keyContext: '历史讨论已整理', progress: '已分析历史', decisions: '继续当前任务', facts: [] })

function compactionReply(request: RecordedRequest): FakeTurn | null {
  const purpose = requestPurpose(request)
  if (purpose === 'summary') return { kind: 'text', text: '历史讨论已整理。' }
  if (purpose === 'handoff' || purpose === 'tighten') return { kind: 'text', text: handoff }
  return null
}

function mainRequestPrefixChanges(requests: readonly RecordedRequest[]): Array<{ handoffs: number; firstChanged: number | null }> {
  const changes: Array<{ handoffs: number; firstChanged: number | null }> = []
  let handoffs = 0
  let previousHandoffs = 0
  let previous: unknown[] | undefined
  for (const request of requests) {
    const purpose = requestPurpose(request)
    if (purpose === 'handoff') handoffs += 1
    if (purpose !== 'main') continue
    if (!Array.isArray(request.body.messages)) throw new Error('Missing wire messages')
    const messages: unknown[] = request.body.messages
    if (previous) {
      const changed = previous.findIndex((message, index) => JSON.stringify(message) !== JSON.stringify(messages[index]))
      expect(changed >= 0).toBe(handoffs > previousHandoffs)
      changes.push({ handoffs, firstChanged: changed >= 0 ? changed : null })
    }
    previous = messages
    previousHandoffs = handoffs
  }
  return changes
}

async function readLedgerEntryCount(snapshotPath: string): Promise<number> {
  try {
    const ledger: { entries: unknown[] } = JSON.parse(await readFile(snapshotPath, 'utf8'))
    return ledger.entries.length
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 0
    throw error
  }
}

test('长历史在本轮投影后压缩提交，主请求恢复并可重启续聊', async ({}, testInfo) => {
  let nova = await launchNova(testInfo)
  try {
    await nova.invoke(SAVE_MODEL_CONFIG, {
      baseUrl: nova.provider.baseUrl, apiKey: 'nova-e2e-key', modelId: 'MiniMax-M3',
      contextWindow: 40_000, cacheProfile: 'minimax', toolDialect: 'native'
    })
    const session = await nova.createSession('default')
    nova.provider.setTurnFactory(compactionReply)
    nova.provider.enqueue({ kind: 'text', text: 'history '.repeat(7_000) })
    await nova.sendPrompt('分析当前任务')
    await nova.waitUntilIdle()
    expect(nova.provider.requests[0].body.model).toBe('MiniMax-M3')
    nova.provider.enqueue({ kind: 'text', text: 'history '.repeat(7_000) })
    await nova.sendPrompt('继续分析当前任务')
    await nova.waitUntilIdle()
    nova.provider.enqueue({
      kind: 'raw', events: [
        { payload: { choices: [{ index: 0, delta: { content: 'COMPACTION_MAIN_OK' }, finish_reason: null }] } },
        { payload: { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1234, completion_tokens: 4, total_tokens: 1238 } } }
      ]
    })
    await nova.sendPrompt('继续分析')
    await nova.waitUntilIdle()
    await expect(nova.page.getByText('COMPACTION_MAIN_OK', { exact: false })).toBeVisible()
    const snapshotPath = path.join(nova.profileRoot, 'userData', 'sessions', session.currentSessionId!, 'context-snapshot.json')
    const ledger = JSON.parse(await readFile(snapshotPath, 'utf8'))
    expect(ledger.entries.length).toBeGreaterThan(0)
    expect(nova.provider.requests.filter(request => requestPurpose(request) === 'handoff')).toHaveLength(ledger.entries.length)
    expect(nova.provider.requests.filter(request => requestPurpose(request) === 'summary')).toHaveLength(0)
    expect(nova.provider.requests.filter(request => requestPurpose(request) === 'tighten')).toHaveLength(0)
    expect(ledger.budgetAnchor.inputTokens).toBe(1234)
    expect(ledger.budgetAnchor.estimatorVersion).toBe(5)
    const compactedRequest = nova.provider.requests.filter(request => requestPurpose(request) === 'main').at(-1)!.body
    await nova.app.close()
    nova = await launchNova(testInfo, { skipWorkspaceSetup: true }, nova)
    nova.provider.enqueue({ kind: 'text', text: 'COMPACTION_RESTART_OK' })
    await nova.sendPrompt('继续')
    await expect(nova.page.getByText('COMPACTION_RESTART_OK', { exact: false })).toBeVisible()
    await nova.waitUntilIdle()
    const resumed = nova.provider.requests.filter(request => requestPurpose(request) === 'main').at(-1)!.body
    if (!Array.isArray(compactedRequest.messages) || !Array.isArray(resumed.messages)) throw new Error('Missing wire messages')
    expect(resumed.messages.slice(0, compactedRequest.messages.length)).toEqual(compactedRequest.messages)
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.cleanup()
  }
})

test('一条指令多次压缩工具步骤后完成，重启续聊保留请求前缀', async ({}, testInfo) => {
  let nova = await launchNova(testInfo)
  try {
    await nova.invoke(SAVE_MODEL_CONFIG, {
      baseUrl: nova.provider.baseUrl, apiKey: 'nova-e2e-key', modelId: 'MiniMax-M3',
      contextWindow: 40_000, cacheProfile: 'minimax', toolDialect: 'native'
    })
    const session = await nova.createSession('default')
    await writeFile(path.join(nova.workspacePath, 'sample.txt'), 'check this report\n')
    nova.provider.setTurnFactory(compactionReply)
    const ids = Array.from({ length: 8 }, (_, index) => `long-read-${index}`)
    for (const [index, callId] of ids.entries()) {
      nova.provider.enqueue({ kind: 'tool', name: 'read', arguments: { path: 'sample.txt', limit: index + 1 },
        reasoning: 'observation '.repeat(3_300), callId })
    }
    nova.provider.enqueue({ kind: 'text', text: 'LONG_ACTIVE_TURN_DONE' })
    await nova.sendPrompt('读取文件并综合检查结果')
    await expect(nova.page.getByText('LONG_ACTIVE_TURN_DONE', { exact: true })).toBeVisible()
    await nova.waitUntilIdle()
    await expect(nova.page.getByText(/ContextBudgetExceeded|上下文.*超预算/)).toHaveCount(0)

    const sessionDir = path.join(nova.profileRoot, 'userData', 'sessions', session.currentSessionId!)
    const ledger: { entries: unknown[] } = JSON.parse(await readFile(path.join(sessionDir, 'context-snapshot.json'), 'utf8'))
    expect(ledger.entries.length).toBeGreaterThanOrEqual(2)
    const rows: Array<{ blocks?: Array<{ type: string; toolCallId?: string; status?: string }> }> =
      (await readFile(path.join(sessionDir, 'messages.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const completed = rows.flatMap(row => row.blocks ?? []).filter(block => block.type === 'tool' && block.status === 'success')
    expect(completed.map(block => block.toolCallId)).toEqual(ids)

    const purposes = nova.provider.requests.map(requestPurpose)
    const prefixChanges = mainRequestPrefixChanges(nova.provider.requests)
    const requests = nova.provider.requests.filter(request => requestPurpose(request) === 'main')
    expect(requests).toHaveLength(ids.length + 1)
    expect(purposes.filter(purpose => purpose === 'handoff')).toHaveLength(ledger.entries.length)
    expect(purposes).not.toContain('tighten')
    for (const request of requests) {
      if (!Array.isArray(request.body.messages)) throw new Error('Missing wire messages')
      const calls = request.body.messages.flatMap(message => message.tool_calls?.map((call: { id: string }) => call.id) ?? [])
      const results = request.body.messages.filter(message => message.role === 'tool').map(message => message.tool_call_id)
      expect(results).toEqual(calls)
    }
    const before = requests.at(-1)!.body.messages
    if (!Array.isArray(before)) throw new Error('Missing wire messages')
    await nova.app.close()
    nova = await launchNova(testInfo, { skipWorkspaceSetup: true }, nova)
    nova.provider.enqueue({ kind: 'text', text: 'LONG_ACTIVE_TURN_RESUMED' })
    await nova.sendPrompt('继续说明检查结果')
    await expect(nova.page.getByText('LONG_ACTIVE_TURN_RESUMED', { exact: true })).toBeVisible()
    await nova.waitUntilIdle()
    const resumed = nova.provider.requests.at(-1)!.body.messages
    if (!Array.isArray(resumed)) throw new Error('Missing wire messages')
    expect(resumed.slice(0, before.length)).toEqual(before)
    expect(nova.pageErrors).toEqual([])
    await testInfo.attach('active-compaction-counts', {
      contentType: 'application/json', body: JSON.stringify({ entries: ledger.entries.length, purposes, prefixChanges })
    })
  } finally {
    await nova.cleanup()
  }
})

test('九轮对话与进程重启期间只有账本新增时改变旧请求前缀', async ({}, testInfo) => {
  let nova = await launchNova(testInfo)
  try {
    await nova.invoke(SAVE_MODEL_CONFIG, {
      baseUrl: nova.provider.baseUrl, apiKey: 'nova-e2e-key', modelId: 'MiniMax-M3',
      contextWindow: 40_000, cacheProfile: 'minimax', toolDialect: 'native'
    })
    const session = await nova.createSession('default')
    const snapshotPath = path.join(nova.profileRoot, 'userData', 'sessions', session.currentSessionId!, 'context-snapshot.json')
    nova.provider.setTurnFactory(compactionReply)
    const entries: number[] = []
    for (let round = 1; round <= 9; round++) {
      if (round === 7) {
        await nova.app.close()
        nova = await launchNova(testInfo, { skipWorkspaceSetup: true }, nova)
      }
      const marker = `COMPARED_TURN_${round}`
      const text = [1, 4, 7].includes(round) ? `${marker} ${'history '.repeat(7_000)}` : marker
      nova.provider.enqueue({ kind: 'text', text })
      await nova.sendPrompt(`继续检查，当前第 ${round} 轮`)
      await expect(nova.page.getByText(marker, { exact: false })).toBeVisible()
      await nova.waitUntilIdle()
      entries.push(await readLedgerEntryCount(snapshotPath))
    }
    const purposes = nova.provider.requests.map(requestPurpose)
    expect(purposes.filter(purpose => purpose === 'main')).toHaveLength(9)
    expect(purposes.filter(purpose => purpose === 'handoff')).toHaveLength(entries.at(-1)!)
    expect(purposes).not.toContain('tighten')
    expect(entries.at(-1)).toBeGreaterThan(0)
    expect(nova.pageErrors).toEqual([])
    await testInfo.attach('nine-turn-compaction-counts', {
      contentType: 'application/json', body: JSON.stringify({ entries, purposes, prefixChanges: mainRequestPrefixChanges(nova.provider.requests) })
    })
  } finally {
    await nova.cleanup()
  }
})

test('/compact 支持关注点参数，非法参数返回回执且不额外发 stub 请求', async ({}, testInfo) => {
  const nova = await launchNova(testInfo)
  try {
    await nova.invoke(SAVE_MODEL_CONFIG, {
      baseUrl: nova.provider.baseUrl, apiKey: 'nova-e2e-key', modelId: 'MiniMax-M3',
      contextWindow: 65_536, cacheProfile: 'generic', toolDialect: 'native'
    })
    const session = await nova.createSession('default')
    nova.provider.setTurnFactory(compactionReply)

    // 先积累 10 轮包含约束条件的对话（低于自动压缩阈值，但明显大于最近尾部预算），保证手动压缩有可摘要历史
    for (let i = 1; i <= 10; i++) {
      const marker = `MANUAL_ROUND_${i}_OK`
      nova.provider.enqueue({ kind: 'text', text: `${marker} ${'x'.repeat(5_000)}` })
      const prompt = i === 1 ? '必须保持 API v2 兼容，请先分析架构' : `继续核对第 ${i} 个模块`
      await nova.sendPrompt(prompt)
      await expect(nova.page.getByText(marker, { exact: false })).toBeVisible({ timeout: 15_000 })
      await nova.waitUntilIdle()
    }

    const beforeRequests = nova.provider.requests.length
    await nova.sendPrompt('/compact 重点保留 API v2 兼容约定')
    const compactionDivider = nova.page.locator('[data-testid="compaction-divider"][data-status="completed"]').last()
    await expect(compactionDivider).toBeVisible({ timeout: 15_000 })
    await expect(compactionDivider).toContainText('上下文已压缩')
    await nova.waitUntilIdle()

    const compactRequests = nova.provider.requests.slice(beforeRequests)
    const handoffReqs = compactRequests.filter(request => requestPurpose(request) === 'handoff')
    const summaryReqs = compactRequests.filter(request => requestPurpose(request) === 'summary')
    expect(handoffReqs).toHaveLength(1)
    expect(summaryReqs).toHaveLength(0)
    const sentMessages = Array.isArray(handoffReqs[0]!.body.messages) ? handoffReqs[0]!.body.messages : []
    const lastMsgContent = typeof sentMessages.at(-1)?.content === 'string' ? sentMessages.at(-1).content : ''
    expect(lastMsgContent).toContain('重点保留 API v2 兼容约定')

    const snapshotPath = path.join(nova.profileRoot, 'userData', 'sessions', session.currentSessionId!, 'context-snapshot.json')
    const ledger = JSON.parse(await readFile(snapshotPath, 'utf8'))
    expect(ledger.entries.length).toBeGreaterThanOrEqual(1)
    expect(ledger.entries.at(-1)?.trigger).toBe('manual')
    expect(JSON.stringify(ledger.state?.handoff?.facts ?? [])).toContain('API v2')

    // 超长非法参数直接拦截并返回明确回执，不触发模型调用
    const afterManualCount = nova.provider.requests.length
    await nova.sendPrompt(`/compact ${'长'.repeat(520)}`)
    await expect(nova.page.getByText(/关注点过长|500/)).toBeVisible({ timeout: 10_000 })
    await nova.waitUntilIdle()
    expect(nova.provider.requests.length).toBe(afterManualCount)
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.cleanup()
  }
})
