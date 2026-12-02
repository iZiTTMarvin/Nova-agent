import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CacheDiagnostics } from '../../../../src/runtime/model/cacheDiagnostics'
import type { ChatEvent, ChatMessage } from '../../../../src/runtime/model/types'
import { extractTextFromContent } from '../../../../src/runtime/model/types'
import { defaultContextBudgetManager } from '../../../../src/runtime/agent/ContextBudgetManager'
import { CompactionService } from '../../../../src/runtime/agent/compaction/CompactionService'
import {
  splitForCompactionByTokens,
  getTailTokenBudget,
  getStateTokenBudget
} from '../../../../src/runtime/agent/compaction/compaction'
import {
  createSummaryProjection
} from '../../../../src/runtime/agent/core/runAgentLoop'
import {
  ACTIVE_TOOL_RESULT_MAX_TOKENS,
  createRequestProjectionArchiveCache,
  isArchivedPlaceholder
} from '../../../../src/runtime/request-projection'
import { CHARS_PER_TOKEN } from '../../../../src/runtime/agent/tokenEstimator'
import {
  createAgentContext,
  getEffectiveToolDefinitions,
  type AgentContext
} from '../../../../src/runtime/agent/core/AgentContext'
import type { ReasoningEffort } from '../../../../src/shared/config/llmRegistry'
import type { CompactionMeta } from '../../../../src/runtime/agent/types'
import { createReadState } from '../../../../src/runtime/tools/editTool'
import { ArtifactStore } from '../../../../src/runtime/artifacts/ArtifactStore'
import { MockModelClient } from '../../../../src/test-support/builders/MockModelClient'
import { identitySummaryProjection } from '../../../../src/test-support/builders/identitySummaryProjection'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createMessages(count = 30, contentLength = 80): ChatMessage[] {
  return [
    { role: 'system', content: 'system prompt' },
    ...Array.from({ length: count }, (_, index): ChatMessage => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `message-${index}-${'x'.repeat(contentLength)}`
    }))
  ]
}

function createContext(messages: ChatMessage[]): AgentContext {
  return createAgentContext({
    readState: createReadState(),
    messages,
    systemPrompt: 'system prompt'
  })
}

function createService(options: {
  context: AgentContext
  client: MockModelClient
  onCompaction?: (context: ChatMessage[], meta: CompactionMeta) => void
  promptCacheKey?: string
  getReasoningEffort?: () => ReasoningEffort | undefined
}): {
  service: CompactionService
  context: AgentContext
  client: MockModelClient
  cacheDiagnostics: CacheDiagnostics
} {
  const cacheDiagnostics = new CacheDiagnostics()
  const service = new CompactionService({
    context: options.context,
    modelClient: options.client,
    contextBudgetManager: defaultContextBudgetManager,
    cacheDiagnostics,
    contextWindow: 100,
    onCompaction: options.onCompaction,
    getIdleCacheProfile: () => ({ idlePolicy: 'anthropic-short-ttl' }),
    idleProjection: identitySummaryProjection,
    ...(options.promptCacheKey ? { promptCacheKey: options.promptCacheKey } : {}),
    ...(options.getReasoningEffort ? { getReasoningEffort: options.getReasoningEffort } : {})
  })
  return { service, context: options.context, client: options.client, cacheDiagnostics }
}

function summaryResponse(text: string): { events: ChatEvent[] } {
  return {
    events: [
      { type: 'text_delta', delta: text },
      { type: 'message_end', finishReason: 'stop' }
    ]
  }
}

/** 大工具结果 + reasoning 的历史：被压缩区域落在带归档占位符与 reasoning 回放的范围内 */
function createProjectedHistoryFixture(): ChatMessage[] {
  const bigResult = 'x'.repeat(ACTIVE_TOOL_RESULT_MAX_TOKENS * CHARS_PER_TOKEN + 500)
  const nonSystem: ChatMessage[] = [
    { role: 'user', content: '请读取 data.txt' },
    {
      role: 'assistant',
      content: '',
      reasoningContent: '先读文件再总结',
      reasoningProviderId: 'deepseek',
      toolCalls: [{ id: 'call-big', name: 'read', arguments: '{"path":"data.txt"}' }]
    },
    { role: 'tool', content: bigResult, toolCallId: 'call-big' },
    ...Array.from({ length: 27 }, (_, index): ChatMessage => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `filler-${index}-${'y'.repeat(60)}`
    }))
  ]
  return [{ role: 'system', content: 'system prompt' }, ...nonSystem]
}

describe('压缩摘要质量协议', () => {
  it('摘要 + 保留区不小于压缩前总量时拒绝采纳（fail-open）', async () => {
    const original = createMessages()
    const context = createContext(original)
    context.compactionLevel = 1
    const onCompaction = vi.fn()
    // 被折叠的 oldMessages 约 900 字符（≈225 估算 token），摘要明显更大
    // 无换行，避免 boundSummaryText 在 maxChars 前回退到首行就把摘要裁没
    const bloated = 's'.repeat(getStateTokenBudget(100) * CHARS_PER_TOKEN + 4000)
    const client = new MockModelClient().addHandoffPair(summaryResponse(bloated))
    const { service, cacheDiagnostics } = createService({ context, client, onCompaction })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'within' })

    expect(context.messages).toBe(original)
    expect(context.compactionLevel).toBe(1)
    expect(cacheDiagnostics.getEpochReason()).toBe('session_init')
    expect(onCompaction).not.toHaveBeenCalled()
  })

  it('overflow 路径同样 fail-open：拒绝时不改写上下文', async () => {
    const original = createMessages(32)
    const context = createContext(original)
    const onCompaction = vi.fn()
    const client = new MockModelClient().addHandoffPair(
      summaryResponse('o'.repeat(getStateTokenBudget(100) * CHARS_PER_TOKEN + 4000))
    )
    const { service } = createService({ context, client, onCompaction })

    await expect(service.runOverflowCompaction('standard', identitySummaryProjection)).resolves.toBe(false)

    expect(context.messages).toBe(original)
    expect(context.compactionLevel).toBe(0)
    expect(onCompaction).not.toHaveBeenCalled()
  })

  it('摘要足够小时正常采纳并通知', async () => {
    const original = createMessages()
    const context = createContext(original)
    const onCompaction = vi.fn()
    const client = new MockModelClient().addHandoffPair(summaryResponse('简短摘要'))
    const { service } = createService({ context, client, onCompaction })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })

    expect(extractTextFromContent(context.messages[0].content)).toContain('简短摘要')
    const tail = context.messages.slice(1)
    expect(tail.length).toBeGreaterThan(0)
    expect(original.slice(-tail.length)).toEqual(tail)
    expect(context.compactionLevel).toBe(1)
    expect(onCompaction).toHaveBeenCalledTimes(1)
    expect(onCompaction.mock.calls[0][1]).toMatchObject({
      summary: expect.stringContaining('简短摘要'),
      compactionLevel: 1,
      trigger: 'threshold'
    })
    expect(onCompaction.mock.calls[0][1].ledger.state?.handoff?.goal).toBe('简短摘要')
  })

  it('超过估算上限且收紧失败时保留完整旧上下文', async () => {
    // 长消息让 oldMessages 明显大于 768 估算 token，截断后的摘要仍有压缩收益
    const context = createContext(createMessages(30, 500))
    const onCompaction = vi.fn()
    const stateBudget = getStateTokenBudget(100)
    const hugeSummary = 'h'.repeat(stateBudget * CHARS_PER_TOKEN + 2000)
    const client = new MockModelClient().addHandoffPair(summaryResponse(hugeSummary))
    const { service } = createService({ context, client, onCompaction })

    const original = structuredClone(context.messages)
    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'within' })
    expect(client.getCalls()).toHaveLength(3)
    expect(String(client.getCalls()[2].messages.at(-1)?.content)).toContain(hugeSummary)
    expect(context.messages).toEqual(original)
    expect(context.compactionState).toBeNull()
    expect(onCompaction).not.toHaveBeenCalled()
  })

  it('二次压缩时把前序摘要显式注入压缩输入并要求增量更新', async () => {
    const context = createContext(createMessages())
    const client = new MockModelClient()
      .addHandoffPair(summaryResponse('第一版摘要'))
      .addHandoffPair(summaryResponse('第二版摘要'))
    const { service } = createService({ context, client })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })

    expect(client.getCalls()).toHaveLength(2)
    const firstState = client.getCalls()[1]
    const firstInstruction = firstState.messages[firstState.messages.length - 1]
    expect(extractTextFromContent(firstInstruction.content)).not.toContain('前序摘要')

    context.messages.push(...Array.from({ length: 30 }, (_, index): ChatMessage => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `round2-${index}-${'y'.repeat(80)}`
    })))

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })

    expect(client.getCalls()).toHaveLength(4)
    const secondState = client.getCalls()[3]
    const secondInstruction = secondState.messages[secondState.messages.length - 1]
    const instructionText = extractTextFromContent(secondInstruction.content)
    expect(instructionText).toContain('前序摘要')
    expect(instructionText).toContain('第一版摘要')
    expect(instructionText).toContain('不要推翻重写')
    expect(extractTextFromContent(context.messages[0].content)).toContain('第二版摘要')
  })
})

describe('压缩摘要前缀回放', () => {
  it('摘要请求消息序列是最近主请求投影视图的逐字节前缀 + 指令尾部', async () => {
    const messages = createProjectedHistoryFixture()
    const context = createContext(messages)
    context.sessionId = 'session-prefix'

    const root = mkdtempSync(join(tmpdir(), 'nova-summary-projection-'))
    roots.push(root)
    context.artifactStore = new ArtifactStore(root)
    const archiveWrites = vi.spyOn(context.artifactStore, 'writeContentAddressed')

    // 活跃轮次的摘要投影：与主请求共用同一归档缓存实例
    const archiveCache = createRequestProjectionArchiveCache()
    const projection = createSummaryProjection({ context, policy: { enabled: true }, archiveCache })

    // 模拟最近一次主请求：投影完整权威消息（大工具结果被归档为占位符，缓存已写入）
    const mainView = await projection.project(messages)
    const bigToolContent = mainView[3].content
    expect(typeof bigToolContent === 'string' && isArchivedPlaceholder(bigToolContent)).toBe(true)
    expect(archiveWrites).toHaveBeenCalledTimes(1)

    // 原生工具方言：摘要请求必须携带与主请求相同的工具定义与思考强度
    const effectiveTools = [
      { name: 'read', description: '读取文件', parameters: { type: 'object', properties: {} } }
    ]
    context.dialect = 'native'
    context.effectiveToolDefinitions = () => effectiveTools
    const client = new MockModelClient().addHandoffPair(summaryResponse('前缀摘要'))
    const { service } = createService({ context, client, getReasoningEffort: () => 'high' })

    await expect(service.prepareMainRequest(mainView, effectiveTools, projection)).resolves.toMatchObject({ status: 'compacted' })

    expect(archiveWrites).toHaveBeenCalledTimes(1)

    const calls = client.getCalls()
    expect(calls).toHaveLength(2)
    const { oldMessages } = splitForCompactionByTokens(messages, getTailTokenBudget(100))
    const oldCount = oldMessages.length
    expect(oldCount).toBeGreaterThan(0)

    const expectedTailLength = oldMessages[oldMessages.length - 1]?.role === 'user' ? 2 : 1
    for (const [index, summaryCall] of calls.entries()) {
      for (let i = 0; i <= oldCount; i++) {
        expect(JSON.stringify(summaryCall.messages[i])).toBe(JSON.stringify(mainView[i]))
      }
      expect(summaryCall.messages.some(m => m.reasoningContent !== undefined)).toBe(true)
      expect(summaryCall.messages).toHaveLength(1 + oldCount + expectedTailLength)
      const tail = summaryCall.messages.slice(1 + oldCount)
      expect(tail.at(-1)?.internal).toBe(true)
      if (expectedTailLength === 2) {
        expect(tail[0].role).toBe('assistant')
      }
      expect(summaryCall.options?.purpose).toBe(index === 0 ? 'compaction-stub' : 'compaction-state')
      expect(summaryCall.tools).toEqual(getEffectiveToolDefinitions(context))
      // tool_choice 计入 provider 缓存键（CommandCode/DeepSeek 实测），摘要请求不得携带
      expect(summaryCall.options?.toolChoice).toBeUndefined()
      expect(summaryCall.options?.reasoningEffort).toBe('high')
    }

    expect(extractTextFromContent(calls[0].messages.at(-1)!.content)).toContain('被折叠的这一段')
    expect(extractTextFromContent(calls[1].messages.at(-1)!.content)).toContain('结构化交接')
  })

  it('无路由 key 的会话摘要调用不携带，配置后与主对话同槽位路由', async () => {
    const client = new MockModelClient().addHandoffPair(summaryResponse('摘要'))
    const context = createContext(createProjectedHistoryFixture())
    const { service } = createService({ context, client, promptCacheKey: 'routing-key-A' })

    await expect(service.prepareMainRequest(context.messages, undefined, identitySummaryProjection)).resolves.toMatchObject({ status: 'compacted' })
    expect(client.getCalls()).toHaveLength(2)
    for (const call of client.getCalls()) {
      expect(call.options?.promptCacheKey).toBe('routing-key-A')
      // xml 方言没有原生工具定义可携带，也不写 toolChoice / reasoningEffort
      expect(call.tools).toBeUndefined()
      expect(call.options?.toolChoice).toBeUndefined()
      expect(call.options?.reasoningEffort).toBeUndefined()
    }
  })
})
