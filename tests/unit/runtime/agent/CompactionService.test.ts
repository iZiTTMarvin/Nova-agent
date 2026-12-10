import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CacheDiagnostics } from '../../../../src/runtime/model/cacheDiagnostics'
import type { ChatEvent, ChatMessage } from '../../../../src/runtime/model/types'
import { extractTextFromContent } from '../../../../src/runtime/model/types'
import { createProductionContextBudgetManager, defaultContextBudgetManager } from '../../../../src/runtime/agent/ContextBudgetManager'
import { CompactionService } from '../../../../src/runtime/agent/compaction/CompactionService'
import {
  createAgentContext,
  type AgentContext
} from '../../../../src/runtime/agent/core/AgentContext'
import type { CompactionMeta } from '../../../../src/runtime/agent/types'
import { createReadState } from '../../../../src/runtime/tools/editTool'
import { MockModelClient } from '../../../../src/test-support/builders/MockModelClient'
import { identitySummaryProjection } from '../../../../src/test-support/builders/identitySummaryProjection'
import { makeCompactionLedger, handoffJson } from '../../../../src/test-support/builders/compactionLedger'
import { OpenAICompatibleModelClient } from '../../../../src/runtime/model/OpenAICompatibleModelClient'
import { measureRequestBudget } from '../../../../src/runtime/model/requestBudget'
import { getMetricBuffer, registerMetricSink, resetMetricsForTests } from '../../../../src/shared/diagnostics/metrics'
import { SessionStore } from '../../../../src/runtime/sessions/SessionStore'
import { resetSessionIndexHostForTests } from '../../../../src/runtime/sessions/SessionIndexHost'
import { buildConversationContext, projectAssistantWithReasoningReplay, selectActiveTurnDraft } from '../../../../src/runtime/sessions'
import { createRunCoordinator } from '../../../../src/runtime/run'
import type { MessageBlock } from '../../../../src/shared/session'

const persistenceRoots: string[] = []

afterEach(() => {
  resetSessionIndexHostForTests()
  for (const root of persistenceRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** 恒等投影：单测里摘要输入与权威消息逐条一致，便于断言服务侧行为 */


function createMessages(count = 30): ChatMessage[] {
  return [
    { role: 'system', content: 'system prompt' },
    ...Array.from({ length: count }, (_, index): ChatMessage => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `message-${index}-${'x'.repeat(80)}`
    }))
  ]
}

function createContext(messages = createMessages()): AgentContext {
  return createAgentContext({
    readState: createReadState(),
    messages,
    systemPrompt: 'system prompt'
  })
}

function createService(options?: {
  context?: AgentContext
  client?: Pick<MockModelClient, 'chat' | 'getCalls'>
  contextWindow?: number
  onCompaction?: (context: ChatMessage[], meta: CompactionMeta) => void
  promptCacheKey?: string
  measureRequest?: ConstructorParameters<typeof CompactionService>[0]['measureRequest']
}): {
  service: CompactionService
  context: AgentContext
  client: Pick<MockModelClient, 'chat' | 'getCalls'>
  cacheDiagnostics: CacheDiagnostics
} {
  const context = options?.context ?? createContext()
  const client = options?.client ?? new MockModelClient()
  const cacheDiagnostics = new CacheDiagnostics()
  const service = new CompactionService({
    context,
    modelClient: client,
    contextBudgetManager: defaultContextBudgetManager,
    cacheDiagnostics,
    contextWindow: options?.contextWindow ?? 100,
    measureRequest: options?.measureRequest,
    onCompaction: options?.onCompaction,
    getIdleCacheProfile: () => ({ idlePolicy: 'anthropic-short-ttl' }),
    idleProjection: identitySummaryProjection,
    ...(options?.promptCacheKey ? { promptCacheKey: options.promptCacheKey } : {})
  })
  return { service, context, client, cacheDiagnostics }
}

describe('CompactionService', () => {
  it.each(['commit', 'partial', 'cancel', 'retry', 'branch'] as const)('主请求按持久化工具边界提交或放弃候选（%s）', async outcome => {
    const root = mkdtempSync(join(tmpdir(), 'nova-active-compaction-'))
    persistenceRoots.push(root)
    const store = new SessionStore(root)
    const { id } = store.create(root)
    store.appendMessage(id, { id: 'user', role: 'user', content: '读取并比较文件', timestamp: 1 })
    const coordinator = createRunCoordinator(root)
    const { runId } = coordinator.startRun({ kind: 'agent', sessionId: id, workspaceId: root })
    coordinator.markRunning(runId, 'assistant')
    coordinator.bindExecutionGeneration(runId, 1)
    const blocks = [0, 1, 2].flatMap((step): MessageBlock[] => [
      { type: 'text', responseStep: step, content: `已读取第 ${step} 项` },
      { type: 'tool', responseStep: step, toolCallId: `read-${step}`, toolName: 'read', arguments: { path: `${step}.txt` },
        status: 'success', result: step < 2 ? 'large output '.repeat(700) : 'latest result' }
    ])
    if (outcome === 'partial') blocks.push({ type: 'tool', responseStep: 2, toolCallId: 'read-pending',
      toolName: 'read', arguments: { path: 'pending.txt' }, status: 'running' })
    coordinator.upsertTurnDraft(runId, { messageId: 'assistant', blocks,
      userDelivery: { userMessageId: 'user', sessionPrefix: null, modeInstruction: '' } })
    const archived = store.load(id)!
    const projected = projectAssistantWithReasoningReplay({ id: 'assistant', parentId: 'user', role: 'assistant',
      content: '', timestamp: 2, blocks }, 'none')
    const context = createContext([{ role: 'system', content: 'system' }, ...buildConversationContext(archived, 'default'), ...projected])
    context.sessionId = id
    context.sessionStore = store
    const client = new MockModelClient().addHandoffPair({ events: [{ type: 'text_delta', delta: '已有两个结果。' }] })
    const abort = new AbortController()
    const chat = client.chat.bind(client)
    vi.spyOn(client, 'chat').mockImplementation((messages, tools, options) => {
      if (options?.purpose === 'compaction-state') {
        if (outcome === 'cancel') abort.abort()
        if (outcome === 'retry') coordinator.bindExecutionGeneration(runId, 2)
        if (outcome === 'branch') {
          store.setCurrentLeaf(id, null)
          store.appendMessage(id, { id: 'other', role: 'user', content: '新分支', timestamp: 3 })
        }
      }
      return chat(messages, tools, options)
    })
    const contextWindow = outcome === 'partial' ? 4_000 : 3_000
    const service = new CompactionService({ context, modelClient: client, contextWindow,
      contextBudgetManager: createProductionContextBudgetManager({ contextWindow }),
      cacheDiagnostics: new CacheDiagnostics(), getIdleCacheProfile: () => null,
      idleProjection: identitySummaryProjection })
    service.setHistoryProjection({}, () => selectActiveTurnDraft(coordinator.getSnapshot(runId), id, { runId, executionGeneration: 1 }))
    try {
      const original = context.messages
      const request = service.prepareMainRequest(original, undefined, identitySummaryProjection, abort.signal)
      if (outcome === 'commit' || outcome === 'partial') {
        await expect(request).resolves.toMatchObject({ status: 'compacted' })
        expect(client.getCalls().map(call => call.options?.purpose)).toEqual(['compaction-state'])
        const expectedCut = outcome === 'partial' ? 0 : 1
        expect(store.loadContextSnapshot(id)?.entries[0].shadows.to).toEqual({ messageId: 'assistant', step: expectedCut })
        expect(context.messages.slice(1)).toEqual(projected.filter(message => (message.origin?.step ?? -1) > expectedCut))
        expect(store.load(id)?.messages.map(message => message.id)).toEqual(['user'])
      } else {
        await expect(request).rejects.toMatchObject(outcome === 'cancel' ? { reason: 'authority-expired' } : { name: 'ContextBudgetExceededError' })
        expect(context.messages).toBe(original)
        expect(store.loadContextSnapshot(id)).toBeNull()
      }
    } finally {
      service.dispose()
    }
  })

  it.each([true, false])('必需原句超出常规状态预算时，按主请求容量决定是否发送摘要（%s）', async fits => {
    const constraints = Array.from({ length: 30 }, (_, index) => `must retain ${index}: ${'x'.repeat(240)}`)
    const contextWindow = fits ? 40_000 : 2_000
    const context = createContext([
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: constraints.join('\n'), origin: { messageId: 'constraints', step: 0 } },
      { role: 'assistant', content: 'history '.repeat(fits ? 7_000 : 1_800), origin: { messageId: 'progress', step: 0 } },
      { role: 'user', content: '继续工作', origin: { messageId: 'current', step: 0 } }
    ])
    const client = new MockModelClient().addHandoffPair({ events: [{ type: 'text_delta', delta: '已检查历史进展' }] })
      .addResponse({ events: [{ type: 'text_delta', delta: handoffJson('继续') }] })
    const { service } = createService({ context, contextWindow, client,
      measureRequest: (messages, tools) => measureRequestBudget({ messages, tools }, 'unknown', contextWindow) })
    const request = measureRequestBudget({ messages: context.messages }, 'unknown', contextWindow)
    expect(service.observeMainRequest(contextWindow, request, {
      logicalRequestId: 'main-constraints', physicalAttemptId: 'first', routeId: 'unknown', purpose: 'main'
    }, 0)).toBe(true)
    try {
      const plan = service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)
      if (fits) {
        await expect(plan).resolves.toMatchObject({ status: 'compacted' })
        expect(context.compactionState?.state?.handoff?.facts.map(fact => fact.quote)).toEqual(constraints)
        expect(client.getCalls().map(call => call.options?.purpose)).toEqual(['compaction-state'])
      } else {
        await expect(plan).rejects.toMatchObject({ reason: 'required-facts-budget' })
        expect(client.getCalls()).toEqual([])
      }
    } finally {
      service.dispose()
    }
  })

  it.each([false, true])('摘要不缩小时保留原文，取消=%s 时不得签发请求许可', async cancel => {
    const context = createContext()
    const original = context.messages
    const client = new MockModelClient().addHandoffPair({ events: [
      { type: 'text_delta', delta: '继续任务' }, { type: 'message_end', finishReason: 'stop' }
    ] })
    const { service } = createService({ context, client })
    const controller = new AbortController()
    let calls = 0
    const projection = { project: async (messages: ChatMessage[]) => {
      if (++calls === 3) {
        if (cancel) controller.abort()
        return original
      }
      return messages
    } }
    const pending = service.prepareMainRequest(original, undefined, projection, controller.signal)
    if (cancel) await expect(pending).rejects.toMatchObject({ reason: 'authority-expired' })
    else await expect(pending).resolves.toMatchObject({ status: 'within' })
    expect(context.messages).toBe(original)
    expect(context.compactionState).toBeNull()
    service.dispose()
  })
  it('长思考历史压缩后一次回到预算内，不能只按可见正文保留过大的尾部', async () => {
    const context = createContext([
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '保留金额单位 CNY', origin: { messageId: 'u', step: 0 } },
      ...Array.from({ length: 24 }, (_, step): ChatMessage => ({ role: 'assistant', content: '检查',
        reasoningContent: '核对来源'.repeat(2000), origin: { messageId: 'a', step } }))
    ])
    const client = new MockModelClient().addHandoffPair({ events: [
      { type: 'text_delta', delta: '继续核对金额来源' }, { type: 'message_end', finishReason: 'stop' }
    ] })
    const { service } = createService({ context, client, contextWindow: 200_000 })
    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })
    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'within' })
    expect(context.compactionState?.state?.handoff?.facts.some(fact => fact.value === '保留金额单位 CNY')).toBe(true)
    expect(context.messages.at(-1)?.origin).toEqual({ messageId: 'a', step: 23 })
    service.dispose()
  })
  it.each([
    [{ type: 'error', error: 'provider unavailable' }, 'request-failed'],
    [{ type: 'context_overflow', rawError: 'too long' }, 'request-overflow'],
    [{ type: 'message_end', finishReason: 'stop' }, 'empty-summary'],
    [{ type: 'text_delta', delta: 'invalid JSON' }, 'invalid-summary']
  ] as const)('compact 下摘要失败放行主请求且原因不丢：%s', async (event, reason) => {
    const previous = process.env.NOVA_METRICS
    process.env.NOVA_METRICS = '1'
    registerMetricSink(() => {})
    try {
      const context = createContext(createMessages(60))
      const original = context.messages
      const client = new MockModelClient()
        .addResponse({ events: [event] })
        .addResponse({ events: [{ type: 'text_delta', delta: 'still invalid JSON' }] })
      const { service } = createService({ context, contextWindow: 2_000, client })
      await expect(service.prepareMainRequest(original, undefined, identitySummaryProjection))
        .resolves.toMatchObject({ status: 'within' })
      expect(context.messages).toBe(original)
      expect(context.compactionState).toBeNull()
      const failOpen = getMetricBuffer()
        .filter(e => e.category === 'compaction.rejected' && e.tags?.reason === 'fail-open')
      expect(failOpen.at(-1)?.tags?.failure).toBe(reason)
      service.dispose()
    } finally {
      resetMetricsForTests()
      if (previous === undefined) delete process.env.NOVA_METRICS
      else process.env.NOVA_METRICS = previous
    }
  })
  it('fail-open 后估算未明显增长时不再重试摘要，增长 ≥ 2% 窗口后重试', async () => {
    const context = createContext(createMessages(60))
    const client = new MockModelClient()
      .addResponse({ events: [{ type: 'text_delta', delta: 'invalid JSON' }] })
      .addResponse({ events: [{ type: 'text_delta', delta: 'still invalid JSON' }] })
    const { service } = createService({ context, contextWindow: 2_000, client })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection))
      .resolves.toMatchObject({ status: 'within' })
    const afterFailure = client.getCalls().length
    expect(afterFailure).toBe(2)

    // 相同估算处于退避窗口内：不再发出摘要调用
    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection))
      .resolves.toMatchObject({ status: 'within' })
    expect(client.getCalls().length).toBe(afterFailure)

    // 估算增长超过窗口 2%（2_000 × 0.02 = 40 token）后重试压缩
    for (let index = 0; index < 4; index++) {
      context.messages.push({ role: 'user', content: `grow-${index}-${'g'.repeat(160)}` })
    }
    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection))
      .resolves.toMatchObject({ status: 'within' })
    expect(client.getCalls().length).toBeGreaterThan(afterFailure)
    service.dispose()
  })
  it('blocked 状态摘要失败仍抛出，fail-open 只豁免 compact', async () => {
    const context = createContext(createMessages(60))
    const original = context.messages
    // 同一请求已被 provider 实测 5_000 input token，高于高水位（2_000 - 300 预留）→ blocked
    const request = measureRequestBudget({ messages: context.messages }, 'unknown', 2_000)
    const client = new MockModelClient()
      .addResponse({ events: [{ type: 'text_delta', delta: 'stub' }] })
      .addResponse({ events: [{ type: 'text_delta', delta: 'invalid JSON' }] })
      .addResponse({ events: [{ type: 'text_delta', delta: 'still invalid JSON' }] })
    const { service } = createService({ context, contextWindow: 2_000, client })
    expect(service.observeMainRequest(5_000, request, {
      logicalRequestId: 'main-1', physicalAttemptId: 'attempt-1',
      routeId: 'unknown', purpose: 'main'
    }, 0)).toBe(true)
    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection))
      .rejects.toThrow('ContextRecoveryFailed: invalid-summary')
    expect(context.messages).toBe(original)
    service.dispose()
  })
  it('恢复后的无锚点长历史先压缩可归档前缀，再允许主请求', async () => {
    const context = createContext(createMessages(60))
    const { service, client } = createService({ context, contextWindow: 2_000,
      client: new MockModelClient().addHandoffPair({ events: [
        { type: 'text_delta', delta: '已完成历史工作，继续当前任务。' },
        { type: 'message_end', finishReason: 'stop' }
      ] })
    })
    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection))
      .resolves.toMatchObject({ status: 'compacted' })
    expect(context.messages.length).toBeLessThan(61)
    expect(client.getCalls().length).toBeGreaterThan(0)
    service.dispose()
  })
  it('真实客户端单次合并请求完成压缩，usage 与上下文采纳准确关联且输入减半', async () => {
    const previous = process.env.NOVA_METRICS
    process.env.NOVA_METRICS = '1'
    registerMetricSink(() => {})
    const releases: Array<() => void> = []
    const client = new OpenAICompatibleModelClient({
      baseUrl: 'https://example.test/v1', apiKey: 'fixture', modelId: 'model'
    }, {
      fetchImpl: async () => new Promise<Response>(resolve => {
        releases.push(() => resolve(new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: handoffJson('summary') }, finish_reason: 'stop' }] })}\n\ndata: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":2}}\n\ndata: [DONE]\n\n`)))
      })
    })
    const { service, context } = createService({ client: { chat: client.chat.bind(client), getCalls: () => [] } })
    try {
      const pending = service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)
      await vi.waitFor(() => expect(releases).toHaveLength(1))
      releases.forEach(release => release())
      expect(await pending).toMatchObject({ status: 'compacted' })
      const reported = getMetricBuffer().filter(e => e.category === 'usage.report')
      const adopted = getMetricBuffer().filter(e => e.category === 'usage.adoption')
      expect(reported.map(e => e.tags?.purpose)).toEqual(['compaction-state'])
      expect(new Set(reported.map(e => e.id)).size).toBe(1)
      expect(reported.map(e => e.tags?.cacheCountCoverage)).toEqual(['unreported'])
      expect(adopted).toHaveLength(1)
      expect(adopted.map(e => e.tags?.physicalAttemptId)).toEqual(reported.map(e => e.tags?.physicalAttemptId))
      expect(adopted.every(e => e.values.adopted === 1)).toBe(true)
      expect(reported.reduce((sum, e) => sum + e.values.promptTokens, 0)).toBe(100)
    } finally {
      service.dispose()
      resetMetricsForTests()
      if (previous === undefined) delete process.env.NOVA_METRICS
      else process.env.NOVA_METRICS = previous
    }
  })
  it('threshold 未命中时不调用摘要模型', async () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'short message' }
    ]
    const context = createContext(messages)
    const { service, client } = createService({ context, contextWindow: 200_000 })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'within' })

    expect(client.getCalls()).toHaveLength(0)
    expect(context.messages).toBe(messages)
  })

  it('threshold 命中后统一应用摘要、簿记、缓存 epoch 与回调 payload', async () => {
    const original = createMessages()
    original[1].reasoningContent = 'internal reasoning'
    const context = createContext(original)
    const client = new MockModelClient().addHandoffPair({
      events: [
        { type: 'text_delta', delta: '  compacted summary  ' },
        { type: 'message_end', finishReason: 'stop' }
      ]
    })
    const onCompaction = vi.fn()
    const { service, cacheDiagnostics } = createService({
      context,
      client,
      onCompaction,
      promptCacheKey: 'routing-key-1'
    })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })

    expect(extractTextFromContent(context.messages[0].content)).toContain('compacted summary')
    const tail = context.messages.slice(1)
    expect(tail.length).toBeGreaterThan(0)
    expect(original.slice(-tail.length)).toEqual(tail)
    expect(context.compactionLevel).toBe(1)
    expect(context.lastEstimatedTokens).toBeGreaterThan(0)
    expect(cacheDiagnostics.getEpochReason()).toBe('compaction')
    expect(onCompaction).toHaveBeenCalledTimes(1)
    const meta = onCompaction.mock.calls[0][1]
    expect(meta).toMatchObject({
      summary: expect.stringContaining('compacted summary'),
      compactionLevel: 1,
      trigger: 'threshold'
    })
    expect(meta.ledger.entries).toHaveLength(1)
    expect(meta.ledger.state?.handoff.goal).toBe('compacted summary')
    expect(context.compactionState).toBe(meta.ledger)

    const summaryCalls = client.getCalls()
    expect(summaryCalls).toHaveLength(1)
    expect(summaryCalls[0]!.options).toMatchObject({
      includeInternalMessages: true,
      purpose: 'compaction-state'
    })
    expect(summaryCalls[0]!.options?.promptCacheKey).toBe('routing-key-1')
    expect(summaryCalls[0]!.messages.some(message => message.reasoningContent !== undefined)).toBe(true)
  })

  it('manual 未达阈值也执行压缩，并将 manual trigger 持久化到真实账本', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nova-manual-compaction-'))
    persistenceRoots.push(root)
    const store = new SessionStore(root)
    const session = store.create(root, 'default')
    const messages: ChatMessage[] = [{ role: 'system', content: 'system prompt' }]
    for (let index = 0; index < 24; index++) {
      const user = { id: `u-${index}`, role: 'user' as const, content: `继续工作 ${index}`, timestamp: index * 2 }
      const assistant = { id: `a-${index}`, role: 'assistant' as const, content: 'x'.repeat(1000), timestamp: index * 2 + 1 }
      store.appendMessage(session.id, user)
      store.appendMessage(session.id, assistant)
      messages.push(
        { role: 'user', content: user.content, origin: { messageId: user.id, step: 0 } },
        { role: 'assistant', content: assistant.content, origin: { messageId: assistant.id, step: 0 } }
      )
    }
    const context = createAgentContext({
      readState: createReadState(),
      messages,
      systemPrompt: 'system prompt',
      sessionStore: store,
      sessionId: session.id
    })
    const current = { id: 'u-compact', role: 'user' as const, content: '/compact', timestamp: 100 }
    store.appendMessage(session.id, current)
    context.messages.push({ role: 'user', content: current.content, origin: { messageId: current.id, step: 0 } })
    const client = new MockModelClient().addHandoffPair({ events: [
      { type: 'text_delta', delta: '手动压缩摘要' },
      { type: 'message_end', finishReason: 'stop' }
    ] })
    const onCompaction = vi.fn()
    const { service } = createService({ context, client, contextWindow: 20_000, onCompaction })

    await expect(service.runManualCompaction(identitySummaryProjection)).resolves.toMatchObject({
      status: 'compacted',
      summary: expect.stringContaining('已压缩')
    })

    const persisted = store.loadContextSnapshot(session.id)
    expect(persisted?.entries[0]?.trigger).toBe('manual')
    expect(persisted).toEqual(context.compactionState)
    expect(store.load(session.id)?.currentLeafId).toBe(current.id)
    expect(context.messages.at(-1)?.origin).toEqual({ messageId: current.id, step: 0 })
    expect(onCompaction).toHaveBeenCalledWith(context.messages, expect.objectContaining({ trigger: 'manual' }))
    service.dispose()
  })

  it('manual 没有可折叠前缀时返回 nothing_to_compact，不调用摘要模型', async () => {
    const context = createContext([
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'short message' }
    ])
    const original = context.messages
    const { service, client } = createService({ context, contextWindow: 200_000 })

    await expect(service.runManualCompaction(identitySummaryProjection)).resolves.toEqual({
      status: 'nothing_to_compact',
      summary: '当前没有可压缩的上下文。'
    })
    expect(client.getCalls()).toHaveLength(0)
    expect(context.messages).toBe(original)
    service.dispose()
  })

  it('manual 摘要没有缩减上下文时返回 no_reduction 并保留原文', async () => {
    const context = createContext()
    const original = context.messages
    const client = new MockModelClient().addHandoffPair({ events: [
      { type: 'text_delta', delta: '继续任务' },
      { type: 'message_end', finishReason: 'stop' }
    ] })
    const { service } = createService({ context, client })
    let projectionCalls = 0
    const projection = {
      project: async (messages: ChatMessage[]): Promise<ChatMessage[]> => {
        projectionCalls++
        return projectionCalls === 3 ? original : messages
      }
    }

    await expect(service.runManualCompaction(projection)).resolves.toEqual({
      status: 'no_reduction',
      summary: '压缩结果未能减少上下文，已保留原始内容。'
    })
    expect(context.messages).toBe(original)
    expect(context.compactionState).toBeNull()
    service.dispose()
  })

  it('manual 摘要失败不像阈值优化那样 fail-open', async () => {
    const context = createContext()
    const original = context.messages
    const client = new MockModelClient()
      .addResponse({ events: [{ type: 'text_delta', delta: 'stub' }] })
      .addResponse({ events: [{ type: 'error', error: 'provider unavailable' }] })
    const { service } = createService({ context, client })

    await expect(service.runManualCompaction(identitySummaryProjection)).rejects.toMatchObject({
      reason: 'request-failed'
    })
    expect(context.messages).toBe(original)
    expect(context.compactionState).toBeNull()
    service.dispose()
  })

  it('standard overflow 成功时保留最近消息与 pulled-back 消息的原始顺序', async () => {
    const original = createMessages(32)
    const context = createContext(original)
    const client = new MockModelClient().addHandoffPair({
      events: [
        { type: 'text_delta', delta: 'overflow summary' },
        { type: 'message_end', finishReason: 'stop' }
      ]
    })
    const { service } = createService({ context, client })

    await expect(service.runOverflowCompaction('standard', identitySummaryProjection)).resolves.toBe(true)

    const tail = context.messages.slice(1)
    expect(tail.length).toBeGreaterThan(0)
    expect(original.slice(-tail.length)).toEqual(tail)
    expect(extractTextFromContent(context.messages[0].content)).toContain('overflow summary')
    expect(service.isCompressingForOverflow()).toBe(false)

    // overflow 与 threshold 共用同一摘要调用点：单次 compaction-state，无路由 key 的会话同样不携带
    expect(client.getCalls()).toHaveLength(1)
    expect(client.getCalls()[0]!.options?.promptCacheKey).toBeUndefined()
    expect(client.getCalls()[0]!.options?.purpose).toBe('compaction-state')
  })

  it('overflow 组合层不会拆散 recent 与 pulled-back 边界上的工具调用组', async () => {
    const toolAssistant: ChatMessage = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call-1', name: 'read', arguments: '{"path":"a.ts"}' }]
    }
    const toolResult: ChatMessage = {
      role: 'tool',
      content: 'file content',
      toolCallId: 'call-1'
    }
    const original: ChatMessage[] = [
      { role: 'system', content: 'system prompt' },
      ...Array.from({ length: 9 }, (_, index): ChatMessage => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `prefix-${index}-` + 'x'.repeat(800)
      })),
      toolAssistant,
      toolResult,
      ...Array.from({ length: 20 }, (_, index): ChatMessage => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `tail-${index}`
      }))
    ]
    const context = createContext(original)
    const client = new MockModelClient().addHandoffPair({
      events: [
        { type: 'text_delta', delta: 'tool-safe summary' },
        { type: 'message_end', finishReason: 'stop' }
      ]
    })
    const { service } = createService({ context, client, contextWindow: 10_000 })

    await expect(service.runOverflowCompaction('standard', identitySummaryProjection)).resolves.toBe(true)

    const assistantIndex = context.messages.findIndex(message =>
      message.role === 'assistant' && message.toolCalls?.[0]?.id === 'call-1'
    )
    const resultIndex = context.messages.findIndex(message =>
      message.role === 'tool' && message.toolCallId === 'call-1'
    )
    expect(assistantIndex).toBeGreaterThan(0)
    expect(resultIndex).toBe(assistantIndex + 1)
    expect(context.messages.at(-1)).toEqual(original.at(-1))
  })

  it('standard 失败后可由 aggressive 成功，失败尝试不改写共享 context', async () => {
    const original = createMessages(70)
    const originalSnapshot = structuredClone(original)
    const context = createContext(original)
    const overflowFail = { events: [{ type: 'context_overflow' as const, rawError: 'still too large' }] }
    const client = new MockModelClient()
      .addHandoffPair(overflowFail)
      .addHandoffPair({
        events: [
          { type: 'text_delta', delta: 'aggressive summary' },
          { type: 'message_end', finishReason: 'stop' }
        ]
      })
    const { service } = createService({ context, client })

    await expect(service.runOverflowCompaction('standard', identitySummaryProjection)).resolves.toBe(false)
    expect(context.messages).toEqual(originalSnapshot)

    await expect(service.runOverflowCompaction('aggressive', identitySummaryProjection)).resolves.toBe(true)
    expect(extractTextFromContent(context.messages[0].content)).toContain('aggressive summary')
    expect(context.messages.at(-1)).toEqual(originalSnapshot.at(-1))
  })

  it('standard 与 aggressive 都失败时保持上下文和簿记不变', async () => {
    const original = createMessages(70)
    const snapshot = structuredClone(original)
    const context = createContext(original)
    context.compactionLevel = 2
    context.lastEstimatedTokens = 1234
    const client = new MockModelClient()
      .addHandoffPair({ events: [{ type: 'error', error: 'standard failed' }] })
      .addHandoffPair({ events: [{ type: 'context_overflow', rawError: 'aggressive failed' }] })
    const onCompaction = vi.fn()
    const { service, cacheDiagnostics } = createService({ context, client, onCompaction })

    await expect(service.runOverflowCompaction('standard', identitySummaryProjection)).resolves.toBe(false)
    await expect(service.runOverflowCompaction('aggressive', identitySummaryProjection)).resolves.toBe(false)

    expect(context.messages).toEqual(snapshot)
    expect(context.compactionLevel).toBe(2)
    expect(context.lastEstimatedTokens).toBe(1234)
    expect(cacheDiagnostics.getEpochReason()).toBe('session_init')
    expect(onCompaction).not.toHaveBeenCalled()
  })

  it('abort 在写回前到达时不替换 context 或触发持久化回调', async () => {
    const abortController = new AbortController()
    const original = createMessages()
    const context = createContext(original)
    const onCompaction = vi.fn()
    const client = {
      getCalls: () => [],
      async *chat(): AsyncIterable<ChatEvent> {
        yield { type: 'text_delta', delta: 'must not be applied' }
        abortController.abort()
        yield { type: 'message_end', finishReason: 'stop' }
      }
    }
    const { service } = createService({ context, client, onCompaction })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection, abortController.signal)).rejects.toMatchObject({ reason: 'authority-expired' })

    expect(context.messages).toBe(original)
    expect(context.compactionLevel).toBe(0)
    expect(onCompaction).not.toHaveBeenCalled()
  })

  it('重建上下文的投影等待期间取消时不写回任何压缩状态', async () => {
    const original = createMessages()
    const snapshot = structuredClone(original)
    const context = createContext(original)
    const abortController = new AbortController()
    const onCompaction = vi.fn()
    let projectionCalls = 0
    let releaseSecondProjection: ((messages: ChatMessage[]) => void) | undefined
    const projection = {
      project: async (messages: ChatMessage[]): Promise<ChatMessage[]> => {
        projectionCalls++
        if (projectionCalls === 2) {
          return new Promise(resolve => {
            releaseSecondProjection = resolve
          })
        }
        return messages
      }
    }
    const client = new MockModelClient().addHandoffPair({
      events: [
        { type: 'text_delta', delta: 'compacted summary' },
        { type: 'message_end', finishReason: 'stop' }
      ]
    })
    const { service } = createService({ context, client, onCompaction })
    const compaction = service.prepareMainRequest(context.messages, undefined, projection, abortController.signal)

    await vi.waitFor(() => expect(projectionCalls).toBe(2))
    abortController.abort()
    releaseSecondProjection?.(snapshot)

    await expect(compaction).rejects.toMatchObject({ reason: 'authority-expired' })
    expect(context.messages).toBe(original)
    expect(context.messages).toEqual(snapshot)
    expect(context.compactionLevel).toBe(0)
    expect(onCompaction).not.toHaveBeenCalled()
  })

  it('一轮内两次压缩 system 只有一份 state，没有第二段摘要标记', async () => {
    const original = createMessages()
    const context = createContext(original)
    const client = new MockModelClient()
      .addHandoffPair({
        events: [
          { type: 'text_delta', delta: '第一版摘要' },
          { type: 'message_end', finishReason: 'stop' }
        ]
      })
      .addHandoffPair({
        events: [
          { type: 'text_delta', delta: '第二版摘要' },
          { type: 'message_end', finishReason: 'stop' }
        ]
      })
    const { service } = createService({ context, client, contextWindow: 80 })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })
    const afterFirst = extractTextFromContent(context.messages[0].content)
    expect(afterFirst).toContain('第一版摘要')
    expect(afterFirst).not.toContain('[对话历史摘要]')

    for (let i = 0; i < 12; i++) {
      context.messages.push({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `extra-${i}-${'z'.repeat(80)}`
      })
    }
    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })
    const systemText = extractTextFromContent(context.messages[0].content)
    expect(systemText).toContain('第二版摘要')
    expect(systemText).not.toContain('第一版摘要')
    expect(systemText.split('第二版摘要')).toHaveLength(2)
    expect(systemText).not.toContain('[对话历史摘要]')
    expect(context.compactionState?.state?.handoff?.goal).toBe('第二版摘要')
    expect(context.compactionState?.entries.length).toBe(2)
  })

  it('未输出 entryStub 时自动降级提取简报并保留指针与 touchedFiles，且不发第二次请求', async () => {
    const original: ChatMessage[] = [
      { role: 'system', content: 'system prompt' },
      ...Array.from({ length: 30 }, (_, index): ChatMessage => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `message-${index}-${'x'.repeat(800)}`,
        origin: { messageId: `m${index}`, step: 0 }
      }))
    ]
    const context = createContext(original)
    const client = new MockModelClient()
      .addResponse({
        events: [
          { type: 'text_delta', delta: handoffJson('state still ok') },
          { type: 'message_end', finishReason: 'stop' }
        ]
      })
    const onCompaction = vi.fn()
    const service = new CompactionService({
      context,
      modelClient: client,
      contextBudgetManager: defaultContextBudgetManager,
      cacheDiagnostics: new CacheDiagnostics(),
      contextWindow: 4_000,
      onCompaction,
      collectTouchedFiles: () => ({ paths: ['src/kept.ts'], omittedCount: 0 }),
      getIdleCacheProfile: () => ({ idlePolicy: 'anthropic-short-ttl' }),
      idleProjection: identitySummaryProjection
    })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })

    expect(client.getCalls()).toHaveLength(1)
    expect(context.compactionState?.state?.handoff?.goal).toBe('state still ok')
    expect(context.compactionState?.entries).toHaveLength(1)
    expect(context.compactionState?.entries[0]?.stub).toContain('history_read')
    expect(extractTextFromContent(context.messages[0]!.content)).toContain('src/kept.ts')
    expect(onCompaction).toHaveBeenCalledTimes(1)
  })

  it('手动压缩传入关注点 focus 时写入摘要指令且不破坏必需事实校验', async () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '必须保留端口 8080 约束', origin: { messageId: 'u-req', step: 0 } },
      ...Array.from({ length: 24 }, (_, index): ChatMessage => ({
        role: index % 2 === 0 ? 'assistant' : 'user',
        content: `detail-${index}-${'z'.repeat(600)}`,
        origin: { messageId: `m-${index}`, step: 0 }
      }))
    ]
    const context = createContext(messages)
    const client = new MockModelClient().addHandoffPair({
      events: [
        { type: 'text_delta', delta: '聚焦接口兼容性' },
        { type: 'message_end', finishReason: 'stop' }
      ]
    })
    const { service } = createService({ context, client, contextWindow: 4_000 })

    const res = await service.runManualCompaction(identitySummaryProjection, undefined, '优先保留接口兼容与端口约定')
    expect(res.status).toBe('compacted')
    expect(client.getCalls()).toHaveLength(1)
    const sentInstruction = extractTextFromContent(client.getCalls()[0]!.messages.at(-1)!.content)
    expect(sentInstruction).toContain('优先保留接口兼容与端口约定')
    expect(context.compactionState?.state?.handoff?.facts.some(f => f.quote.includes('端口 8080'))).toBe(true)
  })

  it('state 失败时整轮放弃，不写账本', async () => {
    const original = createMessages()
    const context = createContext(original)
    const client = new MockModelClient()
      .addResponse({ events: [{ type: 'error', error: 'state failed' }] })
    const onCompaction = vi.fn()
    const { service } = createService({ context, client, onCompaction })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'within' })

    expect(context.messages).toBe(original)
    expect(context.compactionState).toBeNull()
    expect(context.compactionLevel).toBe(0)
    expect(onCompaction).not.toHaveBeenCalled()
  })

  it('恢复与 token 估算由 service 更新同一 AgentContext', () => {
    const context = createContext([
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'old message' }
    ])
    const { service, cacheDiagnostics } = createService({ context })
    const recent: ChatMessage[] = [
      { role: 'user', content: 'recent user' },
      { role: 'assistant', content: 'recent assistant' }
    ]
    const ledger = makeCompactionLedger({ summary: 'restored summary', entryCount: 3 })

    service.restoreCompactedContext(ledger, recent)
    expect(context.messages.slice(1)).toEqual(recent)
    expect(context.compactionLevel).toBe(3)
    expect(context.compactionState).toBe(ledger)
    expect(extractTextFromContent(context.messages[0].content)).toContain('restored summary')
    expect(cacheDiagnostics.getEpochReason()).toBe('compaction')

    const beforeTokens = context.lastEstimatedTokens
    context.messages.push({ role: 'user', content: 'next turn' })
    service.updateTokenEstimate()
    expect(context.lastEstimatedTokens).toBeGreaterThan(beforeTokens)
  })

  it('当前任务 user 被折叠时写入 taskVerbatim，仍在尾部则为 null', async () => {
    const folded = [
      { role: 'system' as const, content: 'system prompt' },
      ...Array.from({ length: 20 }, (_, index): ChatMessage => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `fat-${index}-${'x'.repeat(80)}`,
        origin: { messageId: `m${index}`, step: 0 }
      })),
      {
        role: 'user' as const,
        content: 'FOLDED_TASK',
        origin: { messageId: 'u-fold', step: 0 }
      },
      { role: 'assistant' as const, content: 'ack-' + 'y'.repeat(80) }
    ]
    const foldedCtx = createContext(folded)
    const foldedClient = new MockModelClient().addHandoffPair({
      events: [{ type: 'text_delta', delta: 's' }, { type: 'message_end', finishReason: 'stop' }]
    })
    const { service: foldedService } = createService({ context: foldedCtx, client: foldedClient })
    await expect(foldedService.prepareMainRequest(foldedCtx.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })
    expect(foldedCtx.compactionState?.state?.taskVerbatim?.text).toBe('FOLDED_TASK')

    const tailed = [
      { role: 'system' as const, content: 'system prompt' },
      ...Array.from({ length: 20 }, (_, index): ChatMessage => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `fat-${index}-${'x'.repeat(80)}`,
        origin: { messageId: `n${index}`, step: 0 }
      })),
      {
        role: 'user' as const,
        content: 'KEEP_IN_TAIL',
        origin: { messageId: 'u-tail', step: 0 }
      }
    ]
    const tailedCtx = createContext(tailed)
    const tailedClient = new MockModelClient().addHandoffPair({
      events: [{ type: 'text_delta', delta: 's' }, { type: 'message_end', finishReason: 'stop' }]
    })
    const { service: tailedService } = createService({ context: tailedCtx, client: tailedClient })
    await expect(tailedService.prepareMainRequest(tailedCtx.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })
    expect(tailedCtx.compactionState?.state?.taskVerbatim).toBeNull()
    expect(extractTextFromContent(tailedCtx.messages[tailedCtx.messages.length - 1]!.content)).toBe('KEEP_IN_TAIL')
  })

  it('同一轮连续压缩保留首次冻结的任务原文', async () => {
    const context = createContext([
      { role: 'system', content: 'system prompt' },
      ...Array.from({ length: 20 }, (_, index): ChatMessage => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `history-${index}-${'h'.repeat(160)}`,
        origin: { messageId: `history-${index}`, step: 0 }
      })),
      {
        role: 'user',
        content: 'FROZEN_TASK',
        origin: { messageId: 'u-task', step: 0 }
      },
      {
        role: 'assistant',
        content: 'a'.repeat(400),
        origin: { messageId: 'a-first', step: 0 }
      }
    ])
    const client = new MockModelClient()
      .addHandoffPair({
        events: [
          { type: 'text_delta', delta: 'first-state' },
          { type: 'message_end', finishReason: 'stop' }
        ]
      })
      .addHandoffPair({
        events: [
          { type: 'text_delta', delta: 'second-state' },
          { type: 'message_end', finishReason: 'stop' }
        ]
      })
    const { service } = createService({ context, client, contextWindow: 100 })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })
    expect(context.compactionState?.state?.taskVerbatim?.text).toBe('FROZEN_TASK')

    for (let index = 0; index < 8; index++) {
      context.messages.push({
        role: 'assistant',
        content: `continued-${index}-${'b'.repeat(160)}`,
        origin: { messageId: `a-${index}`, step: 0 }
      })
    }
    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })
    expect(context.compactionState?.state?.taskVerbatim?.text).toBe('FROZEN_TASK')
  })

  it('提交后交接包只读：追加消息与 touchedFiles 回调变化都不改已提交渲染', async () => {
    const original: ChatMessage[] = [
      { role: 'system', content: 'system prompt' },
      ...Array.from({ length: 30 }, (_, index): ChatMessage => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `message-${index}-${'x'.repeat(800)}`,
        origin: { messageId: `m${index}`, step: 0 }
      }))
    ]
    original[1] = { ...original[1], origin: { messageId: 'u-task', step: 0 } }
    const context = createContext(original)
    const client = new MockModelClient().addHandoffPair({
      events: [
        { type: 'text_delta', delta: 'frozen-state' },
        { type: 'message_end', finishReason: 'stop' }
      ]
    })
    let files = ['src/a.ts']
    const serviceWithPorts = new CompactionService({
      context,
      modelClient: client,
      contextBudgetManager: defaultContextBudgetManager,
      cacheDiagnostics: new CacheDiagnostics(),
      contextWindow: 4_000,
      collectTouchedFiles: () => ({ paths: files, omittedCount: 0 }),
      getRealityAnchors: () => ({ workspacePath: '/ws', activePlanPath: '/ws/plan.md' }),
      getIdleCacheProfile: () => ({ idlePolicy: 'anthropic-short-ttl' }),
      idleProjection: identitySummaryProjection
    })

    await expect(serviceWithPorts.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })
    const first = extractTextFromContent(context.messages[0].content)
    expect(context.compactionState?.entries[0]?.touchedFiles).toEqual({
      paths: ['src/a.ts'],
      omittedCount: 0
    })
    expect(first).toContain('src/a.ts')
    expect(first).toContain('/ws')
    files = ['src/new.ts']
    context.messages.push({ role: 'user', content: 'later' })
    const second = extractTextFromContent(context.messages[0].content)
    expect(second).toBe(first)
    expect(context.compactionState?.entries[0]?.touchedFiles).toEqual({
      paths: ['src/a.ts'],
      omittedCount: 0
    })
    expect(second).not.toContain('src/new.ts')
    expect(second).not.toContain('later')
  })

  it('溢出二次压缩 standard → aggressive 严格缩小保留尾部、不拆工具对且保留必需事实', async () => {
    const buildHistory = (): ChatMessage[] => [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '必须保持端口 8080 且不要删 src/core.ts', origin: { messageId: 'u0', step: 0 } },
      ...Array.from({ length: 18 }, (_, i): ChatMessage[] => [
        { role: 'user', content: `turn-${i}-${'u'.repeat(400)}`, origin: { messageId: `u${i + 1}`, step: 0 } },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: `tc_${i}`, name: 'read', arguments: `{"path":"f${i}.ts"}` }],
          origin: { messageId: `a${i + 1}`, step: 0 }
        },
        { role: 'tool', toolCallId: `tc_${i}`, content: `res-${i}-${'r'.repeat(400)}`, origin: { messageId: `a${i + 1}`, step: 0 } },
        { role: 'assistant', content: `done-${i}-${'a'.repeat(400)}`, origin: { messageId: `a${i + 1}`, step: 1 } }
      ]).flat()
    ]

    // 1. standard 溢出压缩
    const stdCtx = createContext(buildHistory())
    const stdClient = new MockModelClient().addHandoffPair({
      events: [
        { type: 'text_delta', delta: 'standard-state' },
        { type: 'message_end', finishReason: 'stop' }
      ]
    })
    const { service: stdSvc } = createService({ context: stdCtx, client: stdClient, contextWindow: 12_000 })
    await expect(stdSvc.runOverflowCompaction('standard', identitySummaryProjection)).resolves.toBe(true)
    const stdTail = stdCtx.messages.slice(1)

    // 2. 同一会话走 aggressive 溢出压缩：原文尾部严格更短
    const aggCtx = createContext(buildHistory())
    const aggClient = new MockModelClient().addHandoffPair({
      events: [
        { type: 'text_delta', delta: 'aggressive-state' },
        { type: 'message_end', finishReason: 'stop' }
      ]
    })
    const { service: aggSvc } = createService({ context: aggCtx, client: aggClient, contextWindow: 12_000 })
    await expect(aggSvc.runOverflowCompaction('aggressive', identitySummaryProjection)).resolves.toBe(true)
    const aggTail = aggCtx.messages.slice(1)

    expect(aggTail.length).toBeGreaterThan(0)
    expect(aggTail.length).toBeLessThan(stdTail.length)
    // 工具组完整性：尾部绝不以孤立 tool 开头
    expect(aggTail[0]?.role).not.toBe('tool')
    // 顺序走完 standard 后继续触发 aggressive：尾部进一步收紧且账本累加
    stdClient.addHandoffPair({
      events: [
        { type: 'text_delta', delta: 'second-aggressive-state' },
        { type: 'message_end', finishReason: 'stop' }
      ]
    })
    await expect(stdSvc.runOverflowCompaction('aggressive', identitySummaryProjection)).resolves.toBe(true)
    expect(stdCtx.messages.slice(1).length).toBeLessThan(stdTail.length)
    expect(stdCtx.compactionState?.entries).toHaveLength(2)

    // 3. 取消或失败时绝不提交账本
    const beforeAbortMessages = stdCtx.messages
    const beforeAbortRevision = stdCtx.compactionState?.revision
    const ac = new AbortController()
    ac.abort()
    await expect(stdSvc.runOverflowCompaction('aggressive', identitySummaryProjection, ac.signal)).resolves.toBe(false)
    expect(stdCtx.messages).toBe(beforeAbortMessages)
    expect(stdCtx.compactionState?.revision).toBe(beforeAbortRevision)

    stdSvc.dispose()
    aggSvc.dispose()
  })
})
