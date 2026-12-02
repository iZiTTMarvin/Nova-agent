import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHash } from 'crypto'
import { deriveChildSessionId, SessionStore } from '../../../../src/runtime/sessions/SessionStore'
import { resetSessionIndexHostForTests } from '../../../../src/runtime/sessions/SessionIndexHost'
import { RunCoordinator } from '../../../../src/runtime/run/RunCoordinator'
import { RunStore } from '../../../../src/runtime/run/RunStore'
import { AgentLoop } from '../../../../src/runtime/agent/AgentLoop'
import { EventBus } from '../../../../src/runtime/agent/EventBus'
import { MockModelClient } from '../../../../src/test-support/builders/MockModelClient'
import { ArtifactStore } from '../../../../src/runtime/artifacts/ArtifactStore'
import { OpenAICompatibleModelClient } from '../../../../src/runtime/model/OpenAICompatibleModelClient'
import { PermissionManager } from '../../../../src/runtime/permissions/PermissionManager'
import { ToolRegistry } from '../../../../src/runtime/tools/ToolRegistry'
import { agentRoute, resolveAgentTurnRoute } from '../../../../src/runtime/agent/turn'
import { TurnDispatcher } from '../../../../src/runtime/agent/turn/TurnDispatcher'
import { recoverSessionTurnDrafts } from '../../../../src/runtime/sessions/turnDraftRecovery'
import type { SkillManifest } from '../../../../src/runtime/skills/types'
import { SkillRegistry } from '../../../../src/runtime/skills/SkillRegistry'
import { buildConversationContext, projectAssistantWithReasoningReplay, selectActiveTurnDraft, SESSION_MESSAGE_PATCHES_FILE } from '../../../../src/runtime/sessions'
import { restoreFromLedger, restoreOrInjectHistory } from '../../../../src/runtime/sessions/contextSnapshot'
import { makeCompactionLedger } from '../../../../src/test-support/builders/compactionLedger'
import { toSharedMessage } from '../../../../src/main/ipc/sessionMessageMapper'
import { toRendererRunSnapshot } from '../../../../src/shared/run/rendererProjection'
import type { RunSnapshot } from '../../../../src/shared/run/types'
import { forwardEventToRenderer } from '../../../../src/main/agent/events/AgentEventForwarder'
import type { MessageContext } from '../../../../src/main/agent/events/types'
import {
  ACTIVE_TOOL_RESULT_MAX_TOKENS,
  CHARS_PER_TOKEN,
  isArchivedPlaceholder
} from '../../../../src/runtime/request-projection'
import { createSpawnIdentity } from '../../../../src/runtime/subagents/identity'
import { SubagentDeliveryCoordinator } from '../../../../src/runtime/subagents'
import { isContentSummary, sanitizeToolInput } from '../../../../src/shared/tool-input-sanitizer'

let sessionStore: SessionStore
let coordinator: RunCoordinator

vi.mock('electron', () => ({ app: { getPath: () => '' }, BrowserWindow: class {} }))
vi.mock('../../../../src/main/services/SessionStoreHost', () => ({ getSessionStore: () => sessionStore }))
vi.mock('../../../../src/main/services/RunCoordinatorHost', () => ({ getRunCoordinator: () => coordinator }))
import { accumulateStreamEvent, activeStreams, markActiveStreamsCancelled, persistRuntimeInputFact, persistToolDeliveryFact } from '../../../../src/main/agent/events/AgentEventAccumulator'

const roots: string[] = []
afterEach(() => {
  activeStreams.clear()
  vi.restoreAllMocks()
  resetSessionIndexHostForTests()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
type WireMessage = { role: string; content?: unknown; tool_call_id?: string; [key: string]: unknown }
const asWire = (messages: unknown[]) => messages as WireMessage[]
const wireTool = (messages: unknown[], id: string) =>
  asWire(messages).find(message => message.role === 'tool' && message.tool_call_id === id)
const wireBeforeTool = (messages: unknown[], id: string) => {
  const list = asWire(messages)
  const index = list.findIndex(message => message.role === 'tool' && message.tool_call_id === id)
  return index === -1 ? list : list.slice(0, index)
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'nova-message-facts-'))
  roots.push(root)
  sessionStore = new SessionStore(root)
  const session = sessionStore.create(root)
  const runStore = new RunStore({ runsRoot: join(root, 'runs') })
  coordinator = new RunCoordinator({ store: runStore })
  const run = coordinator.startRun({ kind: 'agent', sessionId: session.id, workspaceId: root })
  coordinator.bindExecutionGeneration(run.runId, 1)
  const bus = new EventBus()
  const ctx: MessageContext = { mode: 'default', permissionMode: 'full_access', workspaceRoot: root,
    sessionsDir: join(root, 'sessions'), eventBus: bus, getMainWindow: () => null,
    runId: run.runId, executionGeneration: 1 }
  return { root, session, run, runStore, bus, ctx,
    feed: (event: Parameters<typeof accumulateStreamEvent>[1]) => accumulateStreamEvent(session.id, event, ctx) }
}

describe('消息事实提交往返', () => {
  it.each(['draft', 'ledger', 'archived', 'quarantined'] as const)('重启恢复草稿和压缩账本的交接边界（%s）', async exitPoint => {
    for (const cycle of [1, 2]) {
      const { root, session, run, runStore, feed, ctx } = setup()
      const { id } = session
      sessionStore.appendMessageFast(id, { id: 'u0', role: 'user', content: '必须保留旧指令', timestamp: 1 })
      sessionStore.appendMessageFast(id, { id: 'a0', role: 'assistant', content: '旧步骤', timestamp: 2 })
      sessionStore.appendMessageFast(id, { id: 'u1', role: 'user', content: `周期 ${cycle} 的当前指令`, timestamp: 3 })
      const messageId = 'draft-recovery'
      feed({ type: 'message_start', messageId })
      feed({ type: 'user_delivery', messageId, facts: { userMessageId: 'u1', modeInstruction: '', sessionPrefix: null } })
      for (const [step, result] of ['result-first', 'result-second'].entries()) {
        const toolCallId = `call-${step}`
        feed({ type: 'assistant_step', messageId, step, content: '', toolCalls: [{ id: toolCallId, name: 'read', arguments: {} }] })
        feed({ type: 'tool_result', messageId, toolCallId, toolName: 'read', result })
        if (step === 0) persistRuntimeInputFact({ messageId, input: {
          type: 'runtime_input', version: 2, inputKind: 'user_steering', submissionId: 'keep-b', actor: 'user',
          content: 'keep B', order: 0, afterStep: 0
        } }, ctx)
      }
      const active = selectActiveTurnDraft(coordinator.getSnapshot(run.runId), id, { runId: run.runId, executionGeneration: 1 })
      if (!active) throw new Error('active turn draft missing')
      if (exitPoint !== 'draft') {
        const tailFrom = { messageId, step: exitPoint === 'quarantined' ? 1 : 0 }
        const ledger = { ...makeCompactionLedger({ shadows: { from: { messageId: 'u0', step: 0 },
          to: exitPoint === 'quarantined' ? { messageId, step: 0, runtimeInputId: 'keep-b' } : { messageId: 'u1', step: 0 } }, tailFrom }), revision: 1 }
        const session = sessionStore.load(id)!
        const wire = [...buildConversationContext(session, session.mode), ...projectAssistantWithReasoningReplay({
          id: messageId, parentId: 'u1', role: 'assistant', content: '', blocks: active.draft.blocks, timestamp: 4
        }, 'none')]
        expect(sessionStore.commitCompaction(id, ledger, 0, wire, {}, active)).toBe(true)
      }
      if (exitPoint === 'archived') feed({ type: 'message_end', messageId })
      coordinator.commitTerminal({ runId: run.runId, status: 'interrupted', reason: 'process_exit' })
      if (exitPoint === 'quarantined') {
        const snapshot = runStore.loadSnapshot(run.runId)!
        const path = join(root, 'runs', run.runId, 'snapshot.json')
        writeFileSync(path, JSON.stringify({ ...snapshot, turnDraft: { ...snapshot.turnDraft, messageId: 'wrong-turn' } }))
      }
      activeStreams.clear()
      sessionStore = new SessionStore(root)
      coordinator = new RunCoordinator({ store: new RunStore({ runsRoot: join(root, 'runs') }) })
      recoverSessionTurnDrafts(id, sessionStore, coordinator)
      recoverSessionTurnDrafts(id, sessionStore, coordinator)
      const restoredSession = sessionStore.load(id)!
      const snapshot = sessionStore.loadContextSnapshot(id)
      if (exitPoint === 'quarantined') {
        expect(snapshot && restoreFromLedger(restoredSession, snapshot, 'system').kind).toBe('invalid')
        expect(JSON.parse(readFileSync(join(root, 'runs', run.runId, 'quarantined-draft.json'), 'utf8'))).toMatchObject({
          reason: 'draft_identity_mismatch'
        })
      }

      const client = new MockModelClient().addResponse({ events: [{ type: 'text_delta', delta: '已恢复' }, { type: 'message_end', finishReason: 'stop' }] })
      const loop = new AgentLoop(client, new EventBus(), { permissionManager: new PermissionManager() })
      try {
        restoreOrInjectHistory(loop, restoredSession, snapshot, { sessionStore })
        expect((await loop.sendMessage('重启后继续', agentRoute())).status).toBe('completed')
        const request = client.getCalls()[0].messages
        if (exitPoint === 'quarantined') {
          expect(request.filter(message => message.origin).map(message => message.origin?.messageId)).toEqual(['u0', 'a0', 'u1'])
          expect(sessionStore.loadContextSnapshot(id)).toBeNull()
        } else {
          expect(request.filter(message => message.origin?.runtimeInputId === 'keep-b')).toHaveLength(1)
          expect(request.filter(message => message.role === 'tool').map(message => message.content)).toEqual(['result-first', 'result-second'])
          const calls = request.flatMap(message => message.toolCalls?.map(call => call.id) ?? [])
          expect(request.filter(message => message.role === 'tool').map(message => message.toolCallId)).toEqual(calls)
        }
      } finally {
        loop.dispose()
      }
    }
  })

  it('同一调用 ID 在不同步骤的投递事实各自保存，重复提交与空闲合并保持正文', () => {
    const { root, session, run, feed } = setup()
    const messageId = 'a'
    const toolCallId = 'shared-call'
    const firstResult = '原始正文一'
    const secondResult = '原始正文二'
    sessionStore.appendMessageFast(session.id, { id: 'u', role: 'user', content: '检查', timestamp: 1 })
    feed({ type: 'message_start', messageId })
    for (const [step, result] of [firstResult, secondResult].entries()) {
      feed({ type: 'assistant_step', messageId, step, content: '', toolCalls: [{ id: toolCallId, name: 'read', arguments: {} }] })
      feed({ type: 'tool_result', messageId, toolCallId, toolName: 'read', result })
    }
    const makeTarget = (step: number, body: string) => ({ messageId, step, toolCallId,
      delivery: { version: 1 as const, kind: 'archive' as const, bodySha256: hash(body), placeholder: `pointer-${step}` } })
    const first = makeTarget(0, firstResult)
    const second = makeTarget(1, secondResult)
    expect(persistToolDeliveryFact(session.id, { runId: run.runId, executionGeneration: 1 }, second)).toBe(true)
    const draftTools = coordinator.getSnapshot(run.runId)?.turnDraft?.blocks.filter(block => block.type === 'tool')
    expect(draftTools?.map(block => [block.result, block.delivery])).toEqual([
      [firstResult, undefined], [secondResult, second.delivery]
    ])
    feed({ type: 'message_end', messageId })
    const dir = join(root, 'sessions', session.id)
    const file = join(dir, 'messages.jsonl')
    const original = readFileSync(file)
    expect(sessionStore.appendToolDelivery(session.id, makeTarget(0, secondResult))).toBe(false)
    expect(sessionStore.appendToolDelivery(session.id, makeTarget(2, firstResult))).toBe(false)
    expect(sessionStore.appendToolDelivery(session.id, first)).toBe(true)
    expect(sessionStore.appendToolDelivery(session.id, first)).toBe(true)
    expect(readFileSync(file)).toEqual(original)
    const patches = readFileSync(join(dir, SESSION_MESSAGE_PATCHES_FILE), 'utf8').trim().split('\n')
    expect(patches.map(line => JSON.parse(line))).toEqual([{ type: 'tool_delivery_patch', ...first }])
    const reopened = new SessionStore(root)
    const project = () => buildConversationContext(reopened.load(session.id)!, 'default')
      .filter(message => message.role === 'tool').map(message => [message.origin?.step, message.content, message.toolDelivery])
    const expected = [[0, firstResult, first.delivery], [1, secondResult, second.delivery]]
    expect(project()).toEqual(expected)
    expect(reopened.compactMessagePatches(session.id)).toBe(true)
    expect(project()).toEqual(expected)
  })

  it('带图任务续跑保留投递文本与原图引用，不把调整后的任务写回用户原文', async () => {
    const { session, bus, ctx } = setup()
    const savedUrl = 'nova-image://fixture/image.png'
    const modelUrl = 'data:image/png;base64,AQID'
    sessionStore.appendMessageFast(session.id, { id: 'u', role: 'user', content: '修改这张图', timestamp: 1,
      blocks: [{ type: 'text', content: '修改这张图' }, { type: 'image', dataUrl: savedUrl, fileName: 'image.png', mimeType: 'image/png' }] })
    bus.on(event => accumulateStreamEvent(session.id, event, ctx))
    const client = new MockModelClient().addResponse({ events: [{ type: 'text_delta', delta: '已修改' }, { type: 'message_end', finishReason: 'stop' }] })
    const loop = new AgentLoop(client, bus, { permissionManager: new PermissionManager(), permissionMode: 'full_access' })
    const deliveredText = '修改这张图\n写入范围：assets/。'
    try {
      const result = await loop.sendMessage([
        { type: 'text', text: deliveredText }, { type: 'image_url', image_url: { url: modelUrl } }
      ], agentRoute(), { userMessageId: 'u', recordDeliveredInput: true })
      expect(result.status).toBe('completed')
      const saved = sessionStore.load(session.id)!
      const firstInput = client.getCalls()[0].messages.find(message => message.origin?.messageId === 'u')
      const restored = buildConversationContext(saved, 'default', { resolveImageUrl: url => url === savedUrl ? modelUrl : url })
      expect(restored.find(message => message.origin?.messageId === 'u')).toEqual(firstInput)
      expect(saved.messages[0].blocks).toEqual([
        { type: 'text', content: '修改这张图' }, { type: 'image', dataUrl: savedUrl, fileName: 'image.png', mimeType: 'image/png' }
      ])
    } finally {
      loop.dispose()
    }
  })

  it('下一次主请求前已提交完整工具组，草稿和正式历史投影逐条一致', async () => {
    const { session, run, runStore, bus, ctx } = setup()
    sessionStore.appendMessageFast(session.id, { id: 'u', role: 'user', content: '查看两个文件', timestamp: 1 })
    bus.on(event => accumulateStreamEvent(session.id, event, ctx))
    const registry = new ToolRegistry()
    registry.register({ name: 'read', description: 'read', parameters: { type: 'object' },
      execute: async args => ({ success: true, output: `result ${args.path}` }) })
    const projection = { reasoningReplay: 'all-history' as const, currentProviderId: 'minimax' }
    let requests = 0
    const observed: { draft?: RunSnapshot['turnDraft'] } = {}
    const client = new OpenAICompatibleModelClient({
      baseUrl: 'https://offline.test/v1', apiKey: 'fixture', modelId: 'MiniMax-M3'
    }, { fetchImpl: async () => {
      requests += 1
      if (requests === 2) observed.draft = runStore.loadSnapshot(run.runId)?.turnDraft
      const delta = requests === 1 ? {
        content: '<think>先读取这两个文件</think>开始检查',
        tool_calls: ['a.txt', 'b.txt'].map((file, index) => ({ index, id: `call-${index}`, type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: file }) } }))
      } : { content: '检查完成' }
      const finishReason = requests === 1 ? 'tool_calls' : 'stop'
      return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' }
      })
    } })
    const loop = new AgentLoop(client, bus, { permissionManager: new PermissionManager(), permissionMode: 'full_access' })
    loop.setToolRegistry(registry)
    loop.setSessionContext(sessionStore, session.id, projection)
    try {
      expect((await loop.sendMessage('查看两个文件', agentRoute(), { userMessageId: 'u' })).status).toBe('completed')
      expect(requests).toBe(2)
      const { draft } = observed
      if (!draft) throw new Error('下一次主请求前无已提交草稿')
      expect(draft.blocks.filter(block => block.type === 'tool')).toMatchObject([
        { status: 'success', result: 'result a.txt', responseStep: 0 },
        { status: 'success', result: 'result b.txt', responseStep: 0 }
      ])
      const archived = buildConversationContext(sessionStore.load(session.id)!, 'default', projection)
        .filter(message => message.origin?.messageId === draft.messageId && message.origin.step === 0)
      const projectedDraft = projectAssistantWithReasoningReplay({ id: draft.messageId,
        parentId: 'u', role: 'assistant', content: '', timestamp: 1, blocks: draft.blocks
      }, projection.reasoningReplay, projection.currentProviderId)
      expect(projectedDraft).toHaveLength(3)
      expect(archived).toEqual(projectedDraft)
    } finally {
      loop.dispose()
    }
  })

  it('可视化在结果提交前取消时，恢复草稿仍保留修复所需输入', () => {
    const { feed, session, ctx } = setup()
    const draft = '## 尚未发布\n\n等待生成完成。'
    feed({ type: 'message_start', messageId: 'a' })
    feed({ type: 'tool_call', messageId: 'a', toolCallId: 'viz', toolName: 'present_visualization', args: { title: '图', draft } })
    markActiveStreamsCancelled(ctx.runId)
    feed({ type: 'message_end', messageId: 'a', interrupted: true })
    const blocks = sessionStore.load(session.id)!.messages.flatMap(message => message.blocks ?? [])
    expect(blocks.find(block => block.type === 'tool')).toMatchObject({ arguments: { draft } })
  })
  it('历史 present_visualization 持久化记录与摘要经上下文投影往返保持兼容', () => {
    const { session } = setup()
    const draft = `## 调用方向\n\n${'有效讲解内容。'.repeat(70)}`
    const invalid = '## 错误\n\n```\n'
    const summarizedArgs = sanitizeToolInput('present_visualization', { title: '调用方向', draft }, 'success')
    expect(isContentSummary(summarizedArgs.draft)).toBe(true)

    sessionStore.appendMessageFast(session.id, {
      id: 'user-1',
      role: 'user',
      content: '展示调用方向',
      timestamp: 1
    })
    sessionStore.appendMessageFast(session.id, {
      id: 'assistant-1',
      parentId: 'user-1',
      role: 'assistant',
      content: '已展示',
      timestamp: 2,
      toolCalls: [
        { id: 'invalid', name: 'present_visualization', arguments: JSON.stringify({ title: '调用方向', draft: invalid }) },
        { id: 'published', name: 'present_visualization', arguments: JSON.stringify(summarizedArgs) }
      ],
      toolResults: [
        { toolCallId: 'invalid', content: '语法错误', isError: true },
        { toolCallId: 'published', content: JSON.stringify({ title: '调用方向', status: 'ok' }), isError: false }
      ]
    })

    const loaded = sessionStore.load(session.id)!
    const restored = buildConversationContext(loaded, 'default')
      .filter(message => message.toolCalls)
      .flatMap(message => message.toolCalls!)
    expect(restored).toHaveLength(2)
    expect(JSON.parse(restored[0].arguments).draft).toBe(invalid)
    const historyDraft = JSON.parse(restored[1].arguments).draft
    expect(typeof historyDraft).toBe('string')
    expect(JSON.parse(historyDraft)).toEqual(summarizedArgs.draft)
  })
  it('真实存储中的后台终态在首次请求前提交为 runtime_input 再交给受控模型', async () => {
    const { root, session, run, bus, ctx } = setup()
    sessionStore.appendMessageFast(session.id, {
      id: 'parent-user', role: 'user', content: '继续处理', timestamp: 1
    })
    const child = sessionStore.create(root)
    coordinator.startRun({
      kind: 'agent',
      runId: 'child-background',
      workspaceId: root,
      sessionId: child.id,
      dispatch: {
        version: 1,
        callKind: 'task',
        parentSessionId: session.id,
        parentRunId: run.runId,
        parentMessageId: 'parent-message',
        execution: 'background_read_only',
        topParentSessionId: session.id,
        originUserMessageId: 'parent-user'
      }
    })
    coordinator.markRunning('child-background', 'child-message')
    sessionStore.appendMessageFast(child.id, {
      id: 'child-message', role: 'assistant', content: '后台检查完成', timestamp: 2
    })
    coordinator.commitTerminal({
      runId: 'child-background',
      status: 'completed',
      terminalTransitionId: 'terminal-background'
    })

    const delivery = new SubagentDeliveryCoordinator({
      runCoordinator: coordinator,
      sessionStore,
      isRunExecutionActive: () => false
    })
    const receiver = delivery.createActiveTurnReceiver({
      sessionId: session.id,
      runId: () => run.runId,
      persistence: {
        persist: (messageId, input) => persistRuntimeInputFact({ messageId, input }, ctx)
      }
    })
    const client = new MockModelClient().addResponse({ events: [
      { type: 'message_start' },
      { type: 'text_delta', delta: '已吸收后台结果' },
      { type: 'message_end', finishReason: 'stop' }
    ] })
    const loop = new AgentLoop(client, bus, {
      permissionManager: new PermissionManager(),
      permissionMode: 'full_access',
      receiveRuntimeInputs: input => receiver.receive(input)
    })
    loop.setSessionContext(sessionStore, session.id)
    bus.on(event => accumulateStreamEvent(session.id, event, ctx))

    expect((await loop.sendMessage('继续处理', agentRoute(), { userMessageId: 'parent-user' })).status)
      .toBe('completed')

    const request = client.getCalls()[0]!.messages
    expect(request.some(message =>
      message.role === 'user' &&
      typeof message.content === 'string' &&
      message.content.includes('child_run_id: child-background')
    )).toBe(true)
    const fact = sessionStore.findRuntimeInputFact(
      session.id,
      'ntf_child-background_terminal-background'
    )
    expect(fact?.input.content).toContain('后台检查完成')
    expect(coordinator.getSnapshot('child-background')?.deliveryBinding).toMatchObject({
      boundRunId: run.runId,
      boundSessionId: session.id
    })
    loop.dispose()
  })
  it('重复失败后的恢复指令在重启后仍保留于已发送的请求前缀', async () => {
    const { session, bus, ctx } = setup()
    sessionStore.appendMessageFast(session.id, { id: 'u', role: 'user', content: '继续实现', timestamp: 1 })
    bus.on(event => accumulateStreamEvent(session.id, event, ctx))
    const bodies: Array<{ messages: Array<{ role: string; content: string }>; [key: string]: unknown }> = []
    const registry = new ToolRegistry()
    registry.register({ name: 'probe', description: 'probe', parameters: { type: 'object', properties: { value: { type: 'number' } } },
      execute: async () => ({ success: false, output: '前置条件未满足' }) })
    const makeLoop = () => {
      const client = new OpenAICompatibleModelClient({ baseUrl: 'https://offline.test/v1', apiKey: 'fixture', modelId: 'MiniMax-M3', contextWindow: 200_000 }, {
        fetchImpl: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)))
          const n = bodies.length
          const delta = n <= 4 ? { content: `<think>检查前置条件 ${n}</think>`, tool_calls: [{ index: 0, id: `t${n}`, type: 'function', function: { name: 'probe', arguments: '{"value":1}' } }] } : { content: '继续成功' }
          return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: n <= 4 ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 90_033, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
        } })
      const loop = new AgentLoop(client, bus, { permissionManager: new PermissionManager(), permissionMode: 'full_access', contextWindow: 200_000 })
      loop.setToolRegistry(registry)
      loop.setSessionContext(sessionStore, session.id)
      return loop
    }
    const first = makeLoop()
    expect((await first.sendMessage('继续实现', agentRoute(), { userMessageId: 'u' })).status).toBe('incomplete')
    const previous = bodies.at(-1)!
    expect(previous.messages.some(m => m.role === 'user' && m.content.includes('[Runtime guard]'))).toBe(true)
    first.dispose()
    const restored = makeLoop()
    restoreOrInjectHistory(restored, sessionStore.load(session.id)!, sessionStore.loadContextSnapshot(session.id), { reasoningReplay: 'all-history', currentProviderId: 'minimax' })
    const budgets: Array<Extract<Parameters<typeof accumulateStreamEvent>[1], { type: 'context_breakdown' }>['budget']> = []
    bus.on(event => { if (event.type === 'context_breakdown') budgets.push(event.budget) })
    expect((await restored.sendMessage('继续', agentRoute())).status).toBe('completed')
    expect(budgets[0]).toMatchObject({ status: 'within', reason: 'compatible-main-anchor', source: 'anchored-estimate' })
    expect(budgets[0]!.estimatedTokens).toBeLessThan(100_000)
    const next = bodies.at(-1)!
    expect(JSON.stringify(next.messages.slice(0, previous.messages.length))).toBe(JSON.stringify(previous.messages))
    restored.dispose()
  })
  it.each([
    { size: 8035, image: false, skill: true },
    { size: 12000, image: false, skill: false, contextWindow: 50_000 },
    { size: 50, image: true, skill: false }
  ] as Array<{ size: number; image: boolean; skill: boolean; contextWindow?: number }>)('新建 loop 从真实提交恢复后保持完整已发 wire 前缀 $size / image=$image / skill=$skill', async ({ size, image, skill, contextWindow }) => {
    const { root, session, run, runStore, bus, ctx } = setup()
    const input = skill ? '/f 原始问题' : '原始问题'
    const skillDir = join(root, 'skills', 'f')
    const skillFile = join(skillDir, 'SKILL.md')
    if (skill) {
      mkdirSync(skillDir, { recursive: true })
      writeFileSync(skillFile, '---\nname: f\ndescription: frozen skill\n---\n冻结技能正文 <%= arguments %>')
    }
    const route = resolveAgentTurnRoute({ content: input, mode: 'default',
      skillRegistry: skill ? SkillRegistry.load({ globalDir: join(root, 'skills') }) : null })
    sessionStore.appendMessageFast(session.id, { id: 'u', role: 'user', content: input, timestamp: 1 })
    bus.on(event => {
      accumulateStreamEvent(session.id, event, ctx)
      if (skill && event.type === 'user_delivery') {
        expect(runStore.loadSnapshot(run.runId)?.turnDraft?.blocks).toEqual([])
        expect(runStore.loadSnapshot(run.runId)?.turnDraft?.userDelivery?.skillInput).toEqual({
          assistantPrelude: '冻结技能正文 原始问题', userContent: '请按上述技能指令执行。\n\n参数：原始问题'
        })
      }
    })
    const bodies: Array<{ messages: unknown[]; [key: string]: unknown }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      const index = bodies.length
      const delta = index <= 2
        ? { reasoning_content: '推理' + index, tool_calls: [{ index: 0, id: 't' + index, type: 'function', function: { name: 'probe', arguments: '{ "value": 1 }' } }] }
        : { content: 'done' }
      return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: index <= 2 ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1000 + index, completion_tokens: 10 } }) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const registry = new ToolRegistry()
    registry.register({ name: 'probe', description: 'probe', parameters: { type: 'object', properties: { value: { type: 'number' } } }, execute: async () => ({ success: true, output: '中'.repeat(size),
      ...(image ? { images: [{ mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWuoAAAAASUVORK5CYII=' }] } : {}) }) })
    registry.register({ name: 'archive_read', description: '读取归档', parameters: { type: 'object', properties: {} }, execute: async () => ({ success: true, output: 'readable' }) })
    const makeLoop = () => {
      const client = new OpenAICompatibleModelClient({ baseUrl: 'https://offline.test/v1', apiKey: 'test-key', modelId: image ? 'MiniMax-M3' : 'deepseek-chat', cacheProfile: image ? 'minimax' : 'deepseek' })
      const loop = new AgentLoop(client, bus, { permissionManager: new PermissionManager(), permissionMode: 'full_access', contextWindow })
      loop.setToolRegistry(registry)
      loop.setSessionContext(sessionStore, session.id)
      loop.setArtifactStore(new ArtifactStore(root))
      loop.setModeInstructionProvider(() => '模式指令')
      return loop
    }
    const first = makeLoop()
    expect((await first.sendMessage(input, route, { userMessageId: 'u' })).status).toBe('completed')
    expect(sessionStore.load(session.id)!.messages[0].content).toBe(input)
    if (skill) {
      writeFileSync(skillFile, '---\nname: f\ndescription: updated skill\n---\n新技能正文不能改写历史')
      expect(resolveAgentTurnRoute({ content: input, mode: 'default', skillRegistry: SkillRegistry.load({ globalDir: join(root, 'skills') }) }))
        .toMatchObject({ dispatch: { assistantContent: '新技能正文不能改写历史' } })
      const delivered = first.getContext().filter(message => message.origin?.messageId === 'u')
      expect(delivered.map(message => message.origin?.step)).toEqual([0, 1])
      expect(delivered.map(message => message.role)).toEqual(['assistant', 'user'])
      expect(JSON.stringify(bodies[0].messages)).toContain('冻结技能正文 原始问题')
      expect(JSON.stringify(bodies[0].messages)).not.toContain('inputPrelude')
    }
    const previous = bodies.at(-1)!
    const restored = makeLoop()
    const snapshot = sessionStore.loadContextSnapshot(session.id)!
    expect(snapshot.budgetAnchor?.inputTokens).toBe(1003)
    expect(snapshot.revision).toBe(3)
    expect(snapshot.entries).toEqual([])
    restoreOrInjectHistory(restored, sessionStore.load(session.id)!, snapshot, { reasoningReplay: image ? 'all-history' : 'tool-call-history', currentProviderId: image ? 'minimax' : 'deepseek' })
    restored.setModeInstructionProvider(() => '新模式只影响新消息')
    expect((await restored.sendMessage('下一题', agentRoute())).status).toBe('completed')
    expect(sessionStore.loadContextSnapshot(session.id)?.revision).toBe(4)
    const next = bodies.at(-1)!
    const prefix = next.messages.slice(0, previous.messages.length)
    const oversize = size > ACTIVE_TOOL_RESULT_MAX_TOKENS * CHARS_PER_TOKEN
    const fullTool = '中'.repeat(size)
    console.info(JSON.stringify({ previousCount: previous.messages.length, nextCount: next.messages.length, previousHash: hash(JSON.stringify(previous.messages)), restoredPrefixHash: hash(JSON.stringify(prefix)), envelopeEqual: JSON.stringify({ ...previous, messages: null }) === JSON.stringify({ ...next, messages: null }) }))
    if (oversize) {
      // 超体积结果先全文投递；t2 投递后 t1 滑出最近窗口换成可回读占位符，断点前的前缀仍逐字节一致。
      expect(wireTool(bodies[1].messages, 't1')?.content).toBe(fullTool)
      expect(isArchivedPlaceholder(String(wireTool(bodies[2].messages, 't1')?.content))).toBe(true)
      expect(wireTool(bodies[2].messages, 't2')?.content).toBe(fullTool)
      expect(wireBeforeTool(bodies[2].messages, 't1')).toEqual(wireBeforeTool(bodies[1].messages, 't1'))
    } else {
      expect(bodies[2].messages.slice(0, bodies[1].messages.length)).toEqual(bodies[1].messages)
    }
    // 恢复后 t1 复用同一占位符、t2 后缀不足最近窗口仍为全文：整段已发前缀逐字节相等。
    expect(JSON.stringify(prefix)).toBe(JSON.stringify(previous.messages))
    expect({ ...next, messages: null }).toEqual({ ...previous, messages: null })
  })
  it.each(['x'.repeat(8035), 'y'.repeat(12000), '中文🙂'.repeat(2500)])('完整事件经过草稿和正式存储保留工具正文 %#', async (body) => {
    const { root, session, run, runStore, bus, ctx } = setup()
    expect(sessionStore.appendMessageFast(session.id, { id: 'user', role: 'user', content: '原始问题', timestamp: 1 }).ok).toBe(true)
    const draftHashes: string[] = []
    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }
    bus.on(event => {
      accumulateStreamEvent(session.id, event, ctx)
      forwardEventToRenderer(win as never, event)
      if (event.type === 'tool_result') {
        const snapshot = runStore.loadSnapshot(run.runId)!
        const blocks = snapshot.turnDraft?.blocks ?? []
        const block = blocks.find(b => b.type === 'tool' && b.toolCallId === event.toolCallId)
        draftHashes.push(hash(String(block?.type === 'tool' ? block.result : undefined)))
        const preview = toRendererRunSnapshot(snapshot)!.turnDraft!.blocks.find(b => b.type === 'tool')
        expect(preview?.type === 'tool' && preview.result!.length < body.length).toBe(true)
      }
    })
    const client = new MockModelClient()
    for (const id of ['a', 'b']) client.addResponse({ events: [
      { type: 'message_start' },
      { type: 'tool_call', toolCall: { id, name: 'probe', arguments: '{ "value": 1 }' } },
      { type: 'message_end', finishReason: 'tool_calls' }
    ] })
    client.addResponse({ events: [{ type: 'thinking_delta', delta: '最后一轮推理' }, { type: 'text_delta', delta: 'done' }, { type: 'message_end', finishReason: 'stop' }] })
    const registry = new ToolRegistry()
    registry.register({ name: 'probe', description: 'probe', parameters: { type: 'object', properties: { value: { type: 'number' } } },
      execute: async () => ({ success: true, output: body, artifactId: '0123456789ab',
        truncationMeta: { totalBytes: Buffer.byteLength(body), totalLines: 1, shownLines: 1, truncated: false } }) })
    const loop = new AgentLoop(client, bus, { permissionManager: new PermissionManager(), permissionMode: 'full_access' })
    loop.setToolRegistry(registry)
    loop.setSessionId(session.id)
    loop.setModeInstructionProvider(() => '当时的模式指令')
    const outcome = await loop.sendMessage('原始问题', agentRoute(), { userMessageId: 'user' })
    expect(outcome.status).toBe('completed')
    const loaded = sessionStore.load(session.id)!
    const restored = buildConversationContext(loaded, 'default')
    const results = restored.filter(m => m.role === 'tool')
    expect(draftHashes).toEqual([hash(body), hash(body)])
    expect(results.map(m => hash(String(m.content)))).toEqual([hash(body), hash(body)])
    expect(restored.filter(m => m.role === 'assistant').map(m => m.toolCalls?.map(t => t.id) ?? [])).toEqual([['a'], ['b'], []])
    const sent = client.getCalls().at(-1)!.messages.filter(m => m.role === 'assistant' && m.toolCalls)
    expect(restored.filter(m => m.toolCalls).map(m => m.toolCalls)).toEqual(sent.map(m => m.toolCalls))
    expect(coordinator.getSnapshot(run.runId)?.turnDraft).toBeNull()
    const assistant = loaded.messages.find(m => m.role === 'assistant')!
    expect(assistant.messageSchemaVersion).toBe(6)
    expect(assistant.userDelivery).toMatchObject({ userMessageId: 'user', modeInstruction: '当时的模式指令' })
    const delivery = assistant.userDelivery!
    expect(client.getCalls()[0].messages.find(m => m.origin?.messageId === 'user')?.content)
      .toBe(`${delivery.sessionPrefix ? delivery.sessionPrefix + '\n\n' : ''}原始问题\n\n${delivery.modeInstruction}`)
    const replay = buildConversationContext(loaded, 'default', { reasoningReplay: 'all-history' })
    expect(replay.filter(m => m.role === 'assistant').map(m => m.reasoningContent)).toEqual([undefined, undefined, '最后一轮推理'])
    expect(assistant.blocks!.find(b => b.type === 'thinking')).toMatchObject({ responseStep: 2, providerId: expect.any(String) })
    expect(loaded.messages[0].content).toBe('原始问题')
    expect(results.map(m => m.artifactId)).toEqual(['0123456789ab', '0123456789ab'])
    const disk = readFileSync(join(root, 'sessions', session.id, 'messages.jsonl'), 'utf8')
    expect(disk.split(body).length - 1).toBe(2)
    const ui = toSharedMessage(assistant)
    expect(ui.blocks?.filter(b => b.type === 'tool').every(b => (b.result?.length ?? 0) < body.length)).toBe(true)
    expect(send.mock.calls.filter(([channel]) => channel === 'agent:tool-result').map(([, payload]) => payload.result.length))
      .toEqual(ui.blocks?.filter(b => b.type === 'tool').map(b => b.result!.length))
    console.info(JSON.stringify({ chars: body.length, bytes: Buffer.byteLength(body), sha256: hash(body),
      draftHashes, restoredHashes: results.map(m => hash(String(m.content))), toolSteps: results.map(m => m.origin?.step),
      uiChars: ui.blocks?.filter(b => b.type === 'tool').map(b => b.result!.length) }))
  })

  it('任务文本不同于落盘原文时，重建出的用户输入与首发逐字一致', async () => {
    const { session, bus, ctx } = setup()
    sessionStore.appendMessageFast(session.id, { id: 'u-learn', role: 'user', content: '给点提示', timestamp: 1 })
    bus.on(event => accumulateStreamEvent(session.id, event, ctx))
    const client = new MockModelClient().addResponse({ events: [
      { type: 'message_start' },
      { type: 'text_delta', delta: '先想想数据从哪来' },
      { type: 'message_end', finishReason: 'stop' }
    ] })
    const loop = new AgentLoop(client, bus, { permissionManager: new PermissionManager(), permissionMode: 'full_access' })
    loop.setSessionId(session.id)
    loop.setModeInstructionProvider(() => '学习模式指令')
    const modelInput = '[学习提示] 读 learning_context 里的当前问题'
    const outcome = await loop.sendMessage(modelInput, agentRoute(), { userMessageId: 'u-learn', recordDeliveredInput: true })
    expect(outcome.status).toBe('completed')
    loop.dispose()

    const loaded = sessionStore.load(session.id)!
    // 显示与标题只看落盘原文；指令只在投递事实里
    expect(loaded.messages[0].content).toBe('给点提示')
    expect(loaded.messages[1].userDelivery?.deliveredInput).toBe(modelInput)
    const sent = client.getCalls()[0]!.messages.find(m => m.origin?.messageId === 'u-learn')?.content
    const rebuilt = buildConversationContext(loaded, 'default').find(m => m.role === 'user')?.content
    expect(sent).toContain(modelInput)
    expect(rebuilt).toBe(sent)
  })

  it.each(['message_end', 'error'] as const)('过期 generation 的 %s 不提交或清除草稿', type => {
    const { feed, run, session, runStore } = setup()
    feed({ type: 'message_start', messageId: 'a' })
    feed({ type: 'tool_call', messageId: 'a', toolCallId: 't', toolName: 'probe', args: {} })
    const before = runStore.loadSnapshot(run.runId)!.turnDraft
    coordinator.invalidateExecutionGeneration(run.runId)
    feed(type === 'error' ? { type, messageId: 'a', error: 'late' } : { type, messageId: 'a' })
    expect(sessionStore.load(session.id)!.messages).toEqual([])
    expect(runStore.loadSnapshot(run.runId)!.turnDraft).toEqual(before)
  })

  it('取消后丢弃晚到正文与工具结果，保留取消前事实并封存中断', () => {
    const { feed, run, session } = setup()
    feed({ type: 'message_start', messageId: 'a' })
    feed({ type: 'text_delta', messageId: 'a', delta: '已产生' })
    feed({ type: 'tool_call', messageId: 'a', toolCallId: 't', toolName: 'probe', args: {} })
    markActiveStreamsCancelled(run.runId)
    feed({ type: 'text_delta', messageId: 'a', delta: 'late' })
    feed({ type: 'tool_result', messageId: 'a', toolCallId: 't', toolName: 'probe', result: 'late' })
    feed({ type: 'message_end', messageId: 'a', interrupted: true })
    const message = sessionStore.load(session.id)!.messages[0]
    expect(message.content).toBe('已产生')
    expect(message.interrupted).toBe(true)
    expect(message.toolCalls![0].result).toBe('工具执行被中断')
  })

  it.each(['message_end', 'error'] as const)('正式追加失败的 %s 保留完整草稿和注入事实', type => {
    const { feed, run, runStore, session } = setup()
    feed({ type: 'message_start', messageId: 'a' })
    feed({ type: 'user_delivery', messageId: 'a', facts: { userMessageId: 'u', sessionPrefix: 'prefix', modeInstruction: 'mode' } })
    feed({ type: 'tool_call', messageId: 'a', toolCallId: 't', toolName: 'probe', args: {} })
    feed({ type: 'tool_result', messageId: 'a', toolCallId: 't', toolName: 'probe', result: '完整正文' })
    vi.spyOn(sessionStore, 'appendMessageFast').mockReturnValue({ ok: false, status: 'failed', error: 'disk_failure' })
    feed(type === 'error' ? { type, messageId: 'a', error: 'failure' } : { type, messageId: 'a' })
    const draft = runStore.loadSnapshot(run.runId)!.turnDraft!
    expect(draft.finalized).toBe(false)
    expect(draft.userDelivery?.sessionPrefix).toBe('prefix')
    expect(draft.blocks.find(b => b.type === 'tool')).toMatchObject({ result: '完整正文' })
    expect(sessionStore.load(session.id)!.messages).toEqual([])
  })

  it.each(['completed', 'failed', 'throw'] as const)('直接 fork %s 的归档失败后可恢复父用户坐标', async status => {
    const { root, session, run, bus, ctx } = setup()
    sessionStore.appendMessageFast(session.id, { id: 'user-fork', role: 'user', content: '/fork args', timestamp: 1 })
    bus.on(event => accumulateStreamEvent(session.id, event, ctx))
    const loop = new AgentLoop(new MockModelClient(), bus, { permissionManager: new PermissionManager(), permissionMode: 'full_access' })
    loop.setModeInstructionProvider(() => '未投递给父模型的模式指令')
    loop.setTurnDispatcher(new TurnDispatcher({ skillForkRunner: async () => {
      if (status === 'throw') throw new Error('fork dispatch failed')
      return { status, success: status === 'completed', summary: 'child summary' }
    } }))
    const skill: SkillManifest = {
      name: 'fork', description: 'fork', directory: root, body: '仅交给子代理的正文', source: 'virtual',
      sourcePath: join(root, 'SKILL.md'), userInvocable: true, modelInvocable: true,
      enabled: true, warnings: [], hasSupportingFiles: false
    }
    const append = vi.spyOn(sessionStore, 'appendMessageFast').mockReturnValueOnce({ ok: false, status: 'failed', error: 'disk_failure' })
    try {
      const outcome = await loop.sendMessage('/fork args', { kind: 'skill_fork', skill, args: 'args' }, { userMessageId: 'user-fork' })
      expect(outcome.status).toBe(status === 'throw' ? 'failed' : status)
      append.mockRestore()
      expect(coordinator.getSnapshot(run.runId)?.turnDraft?.userDelivery).toEqual({
        userMessageId: 'user-fork', sessionPrefix: null, modeInstruction: ''
      })
      coordinator.commitTerminal({ runId: run.runId, status: 'interrupted', reason: 'restart' })
      recoverSessionTurnDrafts(session.id, sessionStore, coordinator)
      expect(coordinator.getSnapshot(run.runId)?.turnDraft).toBeNull()
      const messages = sessionStore.load(session.id)!.messages
      expect(messages).toHaveLength(2)
      expect(messages[0]).toMatchObject({ id: 'user-fork', content: '/fork args' })
      expect(messages[1].userDelivery?.userMessageId).toBe('user-fork')
      expect(JSON.stringify(messages[1])).not.toContain('未投递给父模型')
      expect(JSON.stringify(messages[1])).not.toContain('仅交给子代理')
    } finally {
      loop.dispose()
    }
  })

  it('未知消息格式从真实磁盘读取失败且原始文件不变', () => {
    const { root, session } = setup()
    const path = join(root, 'sessions', session.id, 'messages.jsonl')
    const raw = JSON.stringify({ id: 'a', parentId: null, role: 'assistant', content: '保留原档案', timestamp: 1,
      messageSchemaVersion: 99 }) + '\n'
    writeFileSync(path, raw)
    expect(sessionStore.load(session.id)).toBeNull()
    expect(readFileSync(path, 'utf8')).toBe(raw)
  })

  it('运行时通知先提交草稿，重建 assistant_step 与正式归档后保持冻结次序', () => {
    const { root, feed, run, session, ctx } = setup()
    coordinator.startRun({
      kind: 'agent',
      runId: 'child-run',
      sessionId: session.id,
      workspaceId: root
    })
    feed({ type: 'message_start', messageId: 'a' })
    feed({
      type: 'assistant_step',
      messageId: 'a',
      step: 0,
      content: '先完成工具',
      toolCalls: [{ id: 'tool-1', name: 'read', arguments: { path: 'a.ts' } }]
    })
    feed({
      type: 'tool_result',
      messageId: 'a',
      toolCallId: 'tool-1',
      toolName: 'read',
      result: 'ok'
    })
    const input = {
      type: 'runtime_input' as const,
      version: 1 as const,
      inputKind: 'subagent_notification' as const,
      notificationId: 'ntf-child-terminal',
      sourceRunId: 'child-run',
      afterStep: 0,
      order: 0,
      content: '子代理已完成：冻结正文'
    }

    expect(persistRuntimeInputFact({ messageId: 'a', input }, ctx))
      .toMatchObject({ status: 'committed', inputId: input.notificationId })
    activeStreams.get('a')!.blocks = activeStreams.get('a')!.blocks.filter(
      block => block.type !== 'runtime_input'
    )
    expect(persistRuntimeInputFact({ messageId: 'a', input }, ctx).status)
      .toBe('already_committed')
    expect(coordinator.getSnapshot(input.sourceRunId)?.deliveryBinding).toMatchObject({
      boundRunId: run.runId,
      boundSessionId: session.id
    })

    feed({ type: 'assistant_step', messageId: 'a', step: 1, content: '继续处理', toolCalls: [] })
    expect(coordinator.getSnapshot(run.runId)?.turnDraft?.blocks.filter(block => block.type === 'runtime_input'))
      .toEqual([input])
    feed({ type: 'message_end', messageId: 'a' })

    const loaded = sessionStore.load(session.id)!
    const archivedInput = loaded.messages[0].blocks?.find(block => block.type === 'runtime_input')
    expect(archivedInput).toEqual(input)
    expect(sessionStore.findRuntimeInputFact(session.id, input.notificationId)).toEqual({
      messageId: 'a',
      input
    })
    const context = buildConversationContext(loaded, 'default', { reasoningReplay: 'all-history' })
    const toolIndex = context.findIndex(message => message.role === 'tool')
    const inputIndex = context.findIndex(message => message.contextInstruction && message.content === input.content)
    expect(toolIndex).toBeGreaterThanOrEqual(0)
    expect(inputIndex).toBeGreaterThan(toolIndex)
    expect(context.filter(message => message.content === input.content)).toHaveLength(1)
  })

  it('运行时通知落盘失败时不进入活动上下文且不返回 ACK', () => {
    const { feed, run, ctx } = setup()
    feed({ type: 'message_start', messageId: 'a' })
    feed({ type: 'assistant_step', messageId: 'a', step: 0, content: '完成一步', toolCalls: [] })
    vi.spyOn(coordinator, 'upsertTurnDraft').mockImplementationOnce(() => {
      throw new Error('disk_failure')
    })
    const input = {
      type: 'runtime_input' as const,
      version: 1 as const,
      inputKind: 'subagent_notification' as const,
      notificationId: 'ntf-failed',
      sourceRunId: 'child-run',
      afterStep: 0,
      order: 0,
      content: '不得发送'
    }

    expect(() => persistRuntimeInputFact({ messageId: 'a', input }, ctx))
      .toThrow('disk_failure')
    expect(activeStreams.get('a')?.blocks.some(block => block.type === 'runtime_input')).toBe(false)
    expect(coordinator.getSnapshot(run.runId)?.turnDraft?.blocks.some(block => block.type === 'runtime_input'))
      .toBe(false)
  })

  it('首次请求前只有源端绑定时仍提交父接收事实，不把预约误当成已接收', () => {
    const { root, feed, run, session, ctx } = setup()
    coordinator.startRun({
      kind: 'agent',
      runId: 'child-reserved',
      sessionId: session.id,
      workspaceId: root
    })
    coordinator.updateDeliveryBinding('child-reserved', {
      boundRunId: run.runId,
      boundSessionId: session.id
    })
    feed({ type: 'message_start', messageId: 'a' })
    const input = {
      type: 'runtime_input' as const,
      version: 1 as const,
      inputKind: 'subagent_notification' as const,
      notificationId: 'ntf-reserved',
      sourceRunId: 'child-reserved',
      afterStep: -1,
      order: 0,
      content: '预约恢复正文'
    }

    expect(persistRuntimeInputFact({ messageId: 'a', input }, ctx).status).toBe('committed')
    expect(coordinator.getSnapshot(run.runId)?.turnDraft?.blocks).toContainEqual(input)
  })

  it('内部接力消息重载后仍投影为运行时输入而非普通用户约束', () => {
    const { session } = setup()
    const input = {
      type: 'runtime_input' as const,
      version: 1 as const,
      inputKind: 'subagent_notification' as const,
      notificationId: 'ntf-idle',
      sourceRunId: 'child-idle',
      afterStep: -1,
      order: 0,
      content: '空闲接力的冻结正文'
    }
    expect(sessionStore.appendMessageFast(session.id, {
      id: 'relay',
      role: 'user',
      internalSource: 'runtime_input',
      content: '',
      blocks: [input],
      messageSchemaVersion: 6,
      timestamp: 1
    }).ok).toBe(true)

    const loaded = sessionStore.load(session.id)!
    const context = buildConversationContext(loaded, 'default')
    expect(context).toEqual([{
      role: 'user',
      content: input.content,
      origin: { messageId: 'relay', step: 0, runtimeInputId: 'ntf-idle' },
      contextInstruction: true
    }])
    expect(toSharedMessage(loaded.messages[0])).toMatchObject({
      role: 'user',
      internalSource: 'runtime_input',
      blocks: [input]
    })
    expect(sessionStore.findRuntimeInputFact(session.id, input.notificationId)).toEqual({
      messageId: 'relay',
      input
    })
  })
})

it('native XML 参数修复后再提交，首发与恢复使用同一规范参数', async () => {
  const { bus, ctx, session } = setup()
  bus.on(event => accumulateStreamEvent(session.id, event, ctx))
  const client = new MockModelClient()
  client.addResponse({ events: [
    { type: 'tool_call', toolCall: { id: 'xml', name: 'probe', arguments: '<invoke name="probe"><parameter name="value">42</parameter></invoke>' } },
    { type: 'message_end', finishReason: 'tool_calls' }
  ] })
  client.addResponse({ events: [{ type: 'text_delta', delta: 'done' }, { type: 'message_end', finishReason: 'stop' }] })
  let received: unknown
  const registry = new ToolRegistry()
  registry.register({ name: 'probe', description: 'probe', parameters: { type: 'object', properties: { value: { type: 'number' } } }, execute: async args => { received = args; return { success: true, output: 'ok' } } })
  const loop = new AgentLoop(client, bus, { permissionManager: new PermissionManager(), permissionMode: 'full_access' })
  loop.setToolRegistry(registry)
  await loop.sendMessage('go', agentRoute())
  expect(received).toEqual({ value: 42 })
  const sent = client.getCalls().at(-1)!.messages.find(m => m.toolCalls?.some(t => t.id === 'xml'))!.toolCalls
  const restored = buildConversationContext(sessionStore.load(session.id)!, 'default').find(m => m.toolCalls)?.toolCalls
  expect(sent).toEqual([{ id: 'xml', name: 'probe', arguments: '{"value":42}' }])
  expect(restored).toEqual(sent)
})

it('草稿提交回调失效 generation 后不追加或清除事实', () => {
  const { feed, run, runStore, session } = setup()
  feed({ type: 'message_start', messageId: 'a' })
  feed({ type: 'text_delta', messageId: 'a', delta: 'old' })
  coordinator = new RunCoordinator({ store: runStore, onSnapshot: (_snapshot, event) => {
    if (event.type === 'turn_draft_upsert') coordinator.invalidateExecutionGeneration(run.runId)
  } })
  feed({ type: 'message_end', messageId: 'a' })
  expect(sessionStore.load(session.id)!.messages).toEqual([])
  expect(runStore.loadSnapshot(run.runId)!.turnDraft).not.toBeNull()
})

// ── 批次 3：live finalize 精确结算用例 ─────────────────────────────────

/** 按真实身份派生建立 child 会话与 run：childSessionId 由 spawnKey 哈希，child runId 即 spawnRunId。 */
function setupChildForFinalize(opts: {
  parentSessionId: string
  parentRunId: string
  workspaceRoot: string
  childAssistantText?: string
  status: 'completed' | 'running'
}) {
  const identity = createSpawnIdentity({
    parentRunId: opts.parentRunId,
    invocation: { kind: 'task_tool', parentMessageId: 'assistant-1', parentToolCallId: 'task-1' }
  })
  const childSessionId = deriveChildSessionId(identity.spawnKey)
  sessionStore.createChildIfAbsent({
    childSessionId,
    workspaceRoot: opts.workspaceRoot,
    mode: 'default',
    permissionMode: 'full_access',
    task: opts.childAssistantText ?? '子代理任务',
    subagent: {
      lineage: {
        parentSessionId: opts.parentSessionId,
        parentRunId: opts.parentRunId,
        rootRunId: opts.parentRunId,
        depth: 1,
        spawnKey: identity.spawnKey,
        spawnRunId: identity.spawnRunId,
        origin: { kind: 'task_tool', parentMessageId: 'assistant-1', parentToolCallId: 'task-1' }
      },
      profile: { profileId: 'test', name: 'test', description: 'test', systemPrompt: 'test', toolNames: [], permissionCeiling: 'read_only', maxToolRounds: 10, configHash: 'hash' }
    },
    codeIndexEnabled: false
  })
  const childRun = coordinator.startRun({
    kind: 'agent',
    runId: identity.spawnRunId,
    sessionId: childSessionId,
    workspaceId: opts.workspaceRoot
  })
  coordinator.markRunning(childRun.runId, 'child-assistant')
  if (opts.status === 'completed') {
    sessionStore.appendMessageFast(childSessionId, {
      id: 'child-assistant',
      role: 'assistant',
      content: opts.childAssistantText ?? '',
      timestamp: 2
    })
    coordinator.commitTerminal({ runId: childRun.runId, status: 'completed', reason: 'done' })
  }
  return { identity, childSessionId, childRun }
}

it('f) live finalize：child completed 时 running task 块落盘为 success 含精确摘要', () => {
  const { feed, run, session, ctx } = setup()
  feed({ type: 'message_start', messageId: 'assistant-1' })
  feed({ type: 'text_delta', messageId: 'assistant-1', delta: '正在派遣子代理' })
  feed({ type: 'tool_call', messageId: 'assistant-1', toolCallId: 'task-1', toolName: 'task', args: {} })

  const { childSessionId } = setupChildForFinalize({
    parentSessionId: session.id,
    parentRunId: run.runId,
    workspaceRoot: ctx.workspaceRoot,
    childAssistantText: '子代理完成：任务已执行',
    status: 'completed'
  })

  feed({ type: 'message_end', messageId: 'assistant-1', finishReason: 'stop', interrupted: true })

  const msg = sessionStore.load(session.id)!.messages.find(m => m.id === 'assistant-1')!
  const taskBlock = (msg.blocks ?? []).find(b => b.type === 'tool' && b.toolCallId === 'task-1')
  expect(taskBlock).toMatchObject({ status: 'success' })
  const result = taskBlock && taskBlock.type === 'tool' ? String(taskBlock.result) : ''
  expect(result).toContain('子代理')
  expect(result).toContain(childSessionId)
  expect(result).toContain('任务已执行')
})

it('f 变体) live finalize：child 仍 running 时 running task 块落盘为 error 且文案含"尚未收到终态"', () => {
  const { feed, run, session, ctx } = setup()
  feed({ type: 'message_start', messageId: 'assistant-1' })
  feed({ type: 'text_delta', messageId: 'assistant-1', delta: '正在派遣子代理' })
  feed({ type: 'tool_call', messageId: 'assistant-1', toolCallId: 'task-1', toolName: 'task', args: {} })

  setupChildForFinalize({
    parentSessionId: session.id,
    parentRunId: run.runId,
    workspaceRoot: ctx.workspaceRoot,
    status: 'running'
  })

  feed({ type: 'message_end', messageId: 'assistant-1', finishReason: 'stop', interrupted: true })

  const msg = sessionStore.load(session.id)!.messages.find(m => m.id === 'assistant-1')!
  const taskBlock = (msg.blocks ?? []).find(b => b.type === 'tool' && b.toolCallId === 'task-1')
  expect(taskBlock).toMatchObject({ status: 'error' })
  const result = taskBlock && taskBlock.type === 'tool' ? String(taskBlock.result) : ''
  expect(result).toContain('尚未收到终态')
})

describe('task_wait 消费事实持久化', () => {
  it('tool_call 后 tool_result 携带 IDs，turnDraft 同一 ToolBlock 为 success+result+IDs', () => {
    const { feed, run, runStore } = setup()
    feed({ type: 'message_start', messageId: 'a' })
    feed({ type: 'tool_call', messageId: 'a', toolCallId: 'tw1', toolName: 'task_wait', args: {} })
    feed({
      type: 'tool_result', messageId: 'a', toolCallId: 'tw1', toolName: 'task_wait',
      result: 'ok', subagentNotificationIds: ['ntf_run-1_t-1', 'ntf_run-2_t-2']
    })

    const draft = runStore.loadSnapshot(run.runId)!.turnDraft!
    const block = draft.blocks.find(b => b.type === 'tool' && b.toolCallId === 'tw1')!
    expect(block.type).toBe('tool')
    expect(block.status).toBe('success')
    expect(block.result).toBe('ok')
    expect(block.subagentNotificationIds).toEqual(['ntf_run-1_t-1', 'ntf_run-2_t-2'])
  })

  it('error tool_result 不保留旧 IDs：先 success 再 error 时 IDs 被清除', () => {
    const { feed, run, runStore } = setup()
    feed({ type: 'message_start', messageId: 'a' })
    feed({ type: 'tool_call', messageId: 'a', toolCallId: 'tw1', toolName: 'task_wait', args: {} })
    // 先 success 携带 IDs
    feed({
      type: 'tool_result', messageId: 'a', toolCallId: 'tw1', toolName: 'task_wait',
      result: 'ok', subagentNotificationIds: ['ntf_run-1_t-1']
    })
    // 同一 toolCallId 再来 error 结果（hook 改写场景）
    feed({
      type: 'tool_result', messageId: 'a', toolCallId: 'tw1', toolName: 'task_wait',
      result: 'hook 改为失败', failed: true
    })

    const draft = runStore.loadSnapshot(run.runId)!.turnDraft!
    const block = draft.blocks.find(b => b.type === 'tool' && b.toolCallId === 'tw1')!
    expect(block.status).toBe('error')
    expect(block.subagentNotificationIds).toBeUndefined()
  })

  it('非 task_wait 工具的 tool_result 即使携带 IDs 也不写入 ToolBlock', () => {
    const { feed, run, runStore } = setup()
    feed({ type: 'message_start', messageId: 'a' })
    feed({ type: 'tool_call', messageId: 'a', toolCallId: 'r1', toolName: 'read', args: {} })
    feed({
      type: 'tool_result', messageId: 'a', toolCallId: 'r1', toolName: 'read',
      result: 'ok', subagentNotificationIds: ['ntf_run-1_t-1']
    })

    const draft = runStore.loadSnapshot(run.runId)!.turnDraft!
    const block = draft.blocks.find(b => b.type === 'tool' && b.toolCallId === 'r1')!
    expect(block.status).toBe('success')
    expect(block.subagentNotificationIds).toBeUndefined()
  })

  it('原地续跑尚未产出实质内容就被取消时，不往会话追加空壳中断消息', () => {
    const { session, run, runStore, ctx } = setup()
    sessionStore.appendMessageFast(session.id, { id: 'u1', role: 'user', content: '了解项目', timestamp: 1 })
    sessionStore.appendMessageFast(session.id, { id: 'a-stopped', role: 'assistant', content: '', interrupted: true, timestamp: 2 })
    const resumeCtx: MessageContext = { ...ctx, continuationParentId: 'a-stopped' }

    accumulateStreamEvent(session.id, { type: 'message_start', messageId: 'a-resume' }, resumeCtx)
    persistRuntimeInputFact({
      messageId: 'a-resume',
      input: {
        type: 'runtime_input',
        version: 2,
        inputKind: 'turn_aborted',
        entryId: 'turn_aborted:prev',
        content: '<turn_aborted>用户停止</turn_aborted>',
        afterStep: -1,
        order: 0
      }
    }, resumeCtx)
    markActiveStreamsCancelled(run.runId)
    accumulateStreamEvent(session.id, { type: 'message_end', messageId: 'a-resume', interrupted: true }, resumeCtx)

    expect(sessionStore.loadActivePath(session.id)!.messages.map(m => m.id)).toEqual(['u1', 'a-stopped'])
    expect(runStore.loadSnapshot(run.runId)!.turnDraft).toBeNull()
  })

  it('用户直连补充通知不占用子 run 终态投递绑定，跨父回合仍正常交付子代理完成通知', async () => {
    const { root, session, run, feed, ctx } = setup()
    sessionStore.appendMessageFast(session.id, {
      id: 'parent-user-1', role: 'user', content: '先派发子任务', timestamp: 1
    })
    const childSessionId = deriveChildSessionId('task_tool:user-steer-coexist')
    sessionStore.createChildIfAbsent({
      childSessionId,
      workspaceRoot: root,
      mode: 'default',
      permissionMode: 'request_approval',
      task: 'inspect backend',
      subagent: {
        lineage: {
          parentSessionId: session.id,
          parentRunId: run.runId,
          rootRunId: run.runId,
          depth: 1,
          spawnKey: 'task_tool:user-steer-coexist',
          spawnRunId: 'child-steer-run',
          origin: {
            kind: 'task_tool',
            parentMessageId: 'parent-msg-1',
            parentToolCallId: 'call-steer-coexist'
          }
        },
        profile: {
          profileId: 'explore',
          name: 'explore',
          description: 'read only',
          systemPrompt: 'inspect',
          toolNames: ['read'],
          permissionCeiling: 'read_only',
          maxToolRounds: 20,
          configHash: 'a'.repeat(64)
        },
        presentation: {
          nickname: '柠檬',
          title: '梳理后端'
        }
      }
    })
    coordinator.startRun({
      kind: 'agent',
      runId: 'child-steer-run',
      workspaceId: root,
      sessionId: childSessionId,
      dispatch: {
        version: 1,
        callKind: 'task',
        parentSessionId: session.id,
        parentRunId: run.runId,
        parentMessageId: 'parent-msg-1',
        execution: 'background_read_only',
        topParentSessionId: session.id,
        originUserMessageId: 'parent-user-1'
      }
    })
    coordinator.markRunning('child-steer-run', 'child-msg-1')

    const delivery = new SubagentDeliveryCoordinator({
      runCoordinator: coordinator,
      sessionStore,
      isRunExecutionActive: () => false
    })
    delivery.noteUserSteerAccepted({
      parentSessionId: session.id,
      childSessionId,
      childRunId: 'child-steer-run',
      submissionId: 'sub-1',
      content: '重点看迁移边界'
    })

    // 父回合 1 在安全边界吸收 user_steer 通知
    coordinator.markRunning(run.runId, 'parent-msg-1')
    feed({ type: 'message_start', messageId: 'parent-msg-1' })
    const receiver1 = delivery.createActiveTurnReceiver({
      sessionId: session.id,
      runId: () => run.runId,
      persistence: {
        persist: (messageId, input) => persistRuntimeInputFact({ messageId, input }, ctx)
      }
    })
    const turn1Messages = await receiver1.receive({ messageId: 'parent-msg-1', afterStep: -1 })
    expect(turn1Messages).toHaveLength(1)
    expect(turn1Messages[0]?.content).toContain('[用户直接补充]')
    expect(coordinator.getSnapshot('child-steer-run')?.deliveryBinding?.boundRunId).toBeUndefined()
    feed({ type: 'text_delta', messageId: 'parent-msg-1', delta: '收到补充' })
    feed({ type: 'message_end', messageId: 'parent-msg-1', interrupted: false })
    coordinator.commitTerminal({ runId: run.runId, status: 'completed' })

    // 子代理稍后完成，父回合 2（不同 runId）仍能正常收到终态完成通知且不被绑定冲突阻断
    sessionStore.appendMessageFast(childSessionId, {
      id: 'child-msg-1',
      role: 'assistant',
      content: '迁移边界核对完毕',
      timestamp: 5
    })
    coordinator.commitTerminal({
      runId: 'child-steer-run',
      status: 'completed',
      terminalTransitionId: 'term-1'
    })
    delivery.noteTerminal(coordinator.getSnapshot('child-steer-run')!)

    const run2 = coordinator.startRun({ kind: 'agent', sessionId: session.id, workspaceId: root })
    coordinator.bindExecutionGeneration(run2.runId, 2)
    coordinator.markRunning(run2.runId, 'parent-msg-2')
    const ctx2: MessageContext = { ...ctx, runId: run2.runId, executionGeneration: 2 }
    accumulateStreamEvent(session.id, { type: 'message_start', messageId: 'parent-msg-2' }, ctx2)
    const receiver2 = delivery.createActiveTurnReceiver({
      sessionId: session.id,
      runId: () => run2.runId,
      persistence: {
        persist: (messageId, input) => persistRuntimeInputFact({ messageId, input }, ctx2)
      }
    })
    const turn2Messages = await receiver2.receive({ messageId: 'parent-msg-2', afterStep: -1 })
    expect(turn2Messages).toHaveLength(1)
    expect(turn2Messages[0]?.content).toContain('[后台子任务通知]')
    expect(turn2Messages[0]?.content).toContain('nickname: 柠檬')
    expect(coordinator.getSnapshot('child-steer-run')?.deliveryBinding?.boundRunId).toBe(run2.runId)
    accumulateStreamEvent(session.id, { type: 'text_delta', messageId: 'parent-msg-2', delta: '已汇总' }, ctx2)
    accumulateStreamEvent(session.id, { type: 'message_end', messageId: 'parent-msg-2', interrupted: false }, ctx2)

    expect(sessionStore.findRuntimeInputFact(session.id, 'steer_ntf_child-steer-run_sub-1')?.input).toMatchObject({
      subject: 'user_steer',
      childSessionId,
      nickname: '柠檬',
      userMessage: '重点看迁移边界'
    })
    expect(sessionStore.findRuntimeInputFact(session.id, 'ntf_child-steer-run_term-1')?.input).toMatchObject({
      inputKind: 'subagent_notification',
      sourceRunId: 'child-steer-run'
    })
  })
})
