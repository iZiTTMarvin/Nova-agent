/**
 * AgentTurnService 路由行为级集成测试。
 * 真实执行 sendAgentMessage，观察 startRun / appendMessageFast 的调用，
 * 证明 pilot 与 default 都沿普通 AgentLoop durable run 进入执行。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'

// ---- hoisted mocks：服务宿主与运行时装配 ----
// 按 runId 分派的快照事实表：接力用例要区分「预约仍 queued」与「父 run 已终态」。
// 未显式登记的 runId 回落默认快照，既有用例无需改动。
const snapshotTable = vi.hoisted(() => ({ entries: new Map<string, any>() }))
const defaultSnapshot = vi.hoisted(() => ({
  runId: 'run-agent', kind: 'agent', status: 'running',
  sessionId: 'sess-1', workspaceId: '/tmp/ws'
}))
const coordinator = vi.hoisted(() => ({
  listActiveRuns: vi.fn(() => [] as any[]),
  listSnapshotsForSession: vi.fn(() => [] as any[]),
  getSnapshotForSession: vi.fn(() => null),
  snapshotTable,
  defaultSnapshot,
  getSnapshot: vi.fn((runId?: string) =>
    (runId ? snapshotTable.entries.get(runId) : undefined) ?? defaultSnapshot),
  startRun: vi.fn((params: any) => ({
    runId: params.runId ?? `run-${params.kind}`, kind: params.kind, status: 'queued',
    sessionId: params.sessionId, workspaceId: params.workspaceId
  })),
  transition: vi.fn(),
  markRunning: vi.fn(),
  setMessageId: vi.fn(),
  recordToolPhase: vi.fn(),
  heartbeat: vi.fn(),
  batch: vi.fn((_runId: string, fn: () => unknown) => fn()),
  commitTerminal: vi.fn(),
  bindExecutionGeneration: vi.fn(),
  isExecutionCurrent: vi.fn(() => true),
  touchHeartbeat: vi.fn(),
  getStallLiveness: vi.fn(() => null),
  inbox: { enqueue: vi.fn(() => ({ interactionId: 'i', version: 1 })), cancelAllForRun: vi.fn() },
  onTerminalHook: vi.fn()
}))
const executionRegistry = vi.hoisted(() => ({
  register: vi.fn(),
  unregister: vi.fn()
}))
const eventPipeline = vi.hoisted(() => ({
  listeners: [] as Array<(event: any) => void>,
  accumulated: vi.fn(),
  forwarded: vi.fn()
}))

// 捕获 sendAgentMessage 实际传给 AgentLoop.sendMessage 的 route
const sentRoutes = vi.hoisted(() => [] as any[])
const sentOptions = vi.hoisted(() => [] as any[])
const stubAgentLoop = vi.hoisted(() => ({
  setRuntimeInputReceiver: vi.fn(),
  setRunRef: vi.fn(),
  setExecutionIdentity: vi.fn(),
  setRequestBudgetGuard: vi.fn(),
  setExecutionFence: vi.fn(),
  cancel: vi.fn(),
  dispose: vi.fn(),
  hasPendingIdleCompaction: vi.fn(() => true),
  getHookManager: vi.fn(() => ({ trigger: vi.fn() })),
  sendMessage: vi.fn(async (_content: any, route: any, options: any) => {
    sentRoutes.push(route)
    sentOptions.push(options)
    return { status: 'completed' }
  })
}))

// 每个用例可替换的 skillRegistry（决定 slash 解析结果）
const registryHolder = vi.hoisted(() => ({ current: null as any }))
// 会话占用门闩：接力用例需要「该会话已有活跃 turn」这一事实
const turnGate = vi.hoisted(() => ({ inProgress: false }))
const preparedRuntimeInputs = vi.hoisted(() => [] as unknown[])
const codeGraphHost = vi.hoisted(() => ({
  port: { query: vi.fn() },
  getQueryPort: vi.fn(),
  ensure: vi.fn()
}))
const workspaceServiceMock = vi.hoisted(() => ({
  refreshAvailableSessions: vi.fn(),
  setMode: vi.fn(),
  bumpMessagesRevision: vi.fn(),
  getState: vi.fn(() => ({
    currentSessionId: 'sess-1',
    currentProjectPath: '/tmp/ws'
  }))
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp/nova-test-userdata') },
  BrowserWindow: class BrowserWindow {}
}))

vi.mock('../../../src/main/services/RunCoordinatorHost', () => ({
  getRunCoordinator: () => coordinator,
  getRunExecutionRegistry: () => executionRegistry
}))

// 投递协调器是外部状态 Owner：这里只记录调用并给出受控返回值，
// 真实接纳/预算/资格判定由 SubagentDeliveryCoordinator 自己的单测覆盖。
const deliveryCoordinator = vi.hoisted(() => ({
  createActiveTurnReceiver: vi.fn(() => ({ receive: vi.fn(async () => []) })),
  noteExecutionSettled: vi.fn(),
  admitIdleRelay: vi.fn(() => null as { relayRunId: string } | null),
  settleRelayReservation: vi.fn(),
  supersedeQueuedRelayReservations: vi.fn(),
  reconcileDeliveryOnStartup: vi.fn(() => [] as string[]),
  listSessionsAwaitingRelay: vi.fn(() => [] as string[])
}))

vi.mock('../../../src/main/services/SubagentDeliveryCoordinatorHost', () => ({
  getSubagentDeliveryCoordinator: () => deliveryCoordinator,
  setIdleRelayCallback: vi.fn()
}))

vi.mock('../../../src/main/services/WorkspaceService', () => ({
  getWorkspaceService: () => workspaceServiceMock
}))

vi.mock('../../../src/main/services/CodeGraphHost', () => ({
  getCodeContextQueryPort: codeGraphHost.getQueryPort,
  ensureCodeGraphForWorkspace: codeGraphHost.ensure
}))

vi.mock('../../../src/main/services/MemoryConsolidationHost', () => ({
  ensureObservationCaptureForSession: vi.fn()
}))
vi.mock('../../../src/shared/config/types', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/config/types')>()
  return { ...actual, resolveSupportsVision: vi.fn(() => true) }
})

vi.mock('../../../src/main/services/SessionStoreHost', () => ({
  getSessionStore: () => sessionStore
}))

vi.mock('../../../src/main/services/SkillServiceHost', () => ({
  getSkillService: vi.fn(),
  bindSkillServiceWindow: vi.fn(),
  getCatalogSnapshot: vi.fn(),
  emitSkillChanged: vi.fn(),
  reloadSkillsForWorkspace: vi.fn(),
  refreshSkillsAfterMutation: vi.fn(),
  ensureSkillRegistryForWorkspace: vi.fn(() => registryHolder.current)
}))


vi.mock('../../../src/main/services/MemoryExtractHost', () => ({
  onMemoryExtractTurnStarted: vi.fn(),
  onUserTurnCompleteForExtract: vi.fn()
}))

vi.mock('../../../src/main/agent/state', () => ({
  getReadStateForSession: vi.fn(() => ({})),
  isSessionTurnInProgress: vi.fn(() => turnGate.inProgress)
}))

vi.mock('../../../src/main/agent/events', () => ({
  accumulateStreamEvent: eventPipeline.accumulated,
  disposeTurnStreams: vi.fn(),
  forwardEventToRenderer: eventPipeline.forwarded,
  activeStreams: new Map()
}))

vi.mock('../../../src/main/agent/interaction/askQuestionWaiters', () => ({
  pendingAskQuestions: new Map(),
  dismissPendingAskQuestionsForSession: vi.fn()
}))

vi.mock('../../../src/runtime/memory/MemoryObservationBridge', () => ({
  subscribeObservationCapture: vi.fn()
}))

vi.mock('../../../src/runtime/model/config', () => ({
  loadModelConfig: vi.fn(() => ({ modelId: 'test-model' }))
}))

vi.mock('../../../src/runtime/settings/novaSettings', () => ({
  loadNovaSettings: vi.fn(() => ({
    permissionMode: 'auto',
    memoryEnabled: false,
    maxToolRounds: 20
  }))
}))

vi.mock('../../../src/main/services/tavilyCredentialStore', () => ({
  refreshRuntimeTavilyApiKey: vi.fn(() => ({ apiKey: undefined }))
}))

vi.mock('../../../src/shared/diagnostics/stallDetector', () => ({
  createEventStallDetector: vi.fn(() => vi.fn())
}))

vi.mock('../../../src/main/agent/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/agent/runtime')>()
  return {
    ...actual,
    resolveToDataUrl: vi.fn((_store: any, url: string) => url),
    prepareAgentRuntime: vi.fn((input: unknown) => {
      preparedRuntimeInputs.push(input)
      return {
        agentLoop: stubAgentLoop,
        eventBus: {
          on: vi.fn((listener: (event: any) => void) => {
            eventPipeline.listeners.push(listener)
            return vi.fn()
          })
        },
        modelPool: {},
        runRefs: { runId: '', resourceOwnerRunId: '', executionGeneration: 0 },
        frozenPrompt: 'system',
        skillRegistry: registryHolder.current
      }
    })
  }
})

import {
  configureIdleRelay,
  sendAgentMessage
} from '../../../src/main/agent/turn/AgentTurnService'
import { SkillRegistry } from '../../../src/runtime/skills/SkillRegistry'
import { createSkillId } from '../../../src/shared/skills/identity'
import { loadNovaSettings } from '../../../src/runtime/settings/novaSettings'
import { resetLearningHandoffsForTests } from '../../../src/main/agent/turn/LearningHandoffQueue'
import { getSessionInputQueue } from '../../../src/main/services/SessionInputQueueHost'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createRegistry(skills: Array<{ name: string }>): SkillRegistry {
  const root = mkdtempSync(join(tmpdir(), 'nova-turn-svc-'))
  roots.push(root)
  const skillsDir = join(root, 'skills')
  for (const s of skills) {
    const dir = join(skillsDir, s.name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), [
      '---',
      `name: ${s.name}`,
      `description: ${s.name} skill`,
      'user-invocable: true',
      '---',
      `Body of ${s.name}.`
    ].join('\n'))
  }
  return SkillRegistry.load({ globalDir: skillsDir })
}

function makeSession(
  mode: 'default' | 'pilot' = 'default',
  codeIndexEnabled = false
) {
  return {
    id: 'sess-1',
    mode,
    workspaceRoot: '/tmp/ws',
    messages: [],
    schemaVersion: 2,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    currentLeafId: null,
    codeIndexEnabled,
    frozenSystemPrompt: ''
  }
}

const sessionStore = {
  getControlIntent: vi.fn(() => null),
  isDraft: () => false,
  load: vi.fn(() => makeSession()),
  loadMetadata: vi.fn(() => makeSession()),
  save: vi.fn(),
  getSessionsDir: vi.fn(() => '/tmp/sessions'),
  listInternal: vi.fn(() => []),
  ensureCacheRoutingKey: vi.fn(() => null),
  appendMessageFast: vi.fn(() => ({ ok: true })),
  updateTitle: vi.fn(() => false),
  addGrantedSkillRoot: vi.fn(),
  loadContextSnapshot: vi.fn(() => null)
}

const deps = {
  getMainWindow: () => null,
  getModelClient: () => ({} as any),
  getImageStore: () => ({ read: vi.fn() } as any)
}

beforeEach(() => {
  vi.clearAllMocks()
  sentRoutes.length = 0
  sentOptions.length = 0
  eventPipeline.listeners.length = 0
  registryHolder.current = null
  preparedRuntimeInputs.length = 0
  resetLearningHandoffsForTests()
  turnGate.inProgress = false
  defaultSnapshot.status = 'running'
  codeGraphHost.getQueryPort.mockReturnValue(codeGraphHost.port)
  workspaceServiceMock.getState.mockReturnValue({
    currentSessionId: 'sess-1',
    currentProjectPath: '/tmp/ws'
  })
  coordinator.listActiveRuns.mockReturnValue([])
  coordinator.getSnapshotForSession.mockReturnValue(null)
  snapshotTable.entries.clear()
  deliveryCoordinator.admitIdleRelay.mockReturnValue(null)
  deliveryCoordinator.reconcileDeliveryOnStartup.mockReturnValue([])
  deliveryCoordinator.listSessionsAwaitingRelay.mockReturnValue([])
  sessionStore.load.mockReturnValue(makeSession())
  sessionStore.loadMetadata.mockReturnValue(makeSession())
})

describe('sendAgentMessage 路由行为级集成', () => {
  it('把当前会话的工作区查询端传入 Runtime 装配', async () => {
    registryHolder.current = createRegistry([])
    sessionStore.load.mockReturnValue(makeSession('default', true))

    await sendAgentMessage({ sessionId: 'sess-1', content: '查看代码' }, deps)

    const input = preparedRuntimeInputs.at(-1)
    if (!input || typeof input !== 'object') throw new Error('Runtime 未装配')
    const getter = Reflect.get(input, 'getCodeContextQueryPort')
    expect(typeof getter).toBe('function')
    if (typeof getter !== 'function') throw new Error('查询端 getter 缺失')
    expect(getter()).toBe(codeGraphHost.port)
    expect(codeGraphHost.ensure).not.toHaveBeenCalled()
    expect(codeGraphHost.getQueryPort).toHaveBeenCalledWith('/tmp/ws')
  })

  it('启用会话缺少工作区查询端时才重新确保 Runtime', async () => {
    registryHolder.current = createRegistry([])
    sessionStore.load.mockReturnValue(makeSession('default', true))
    codeGraphHost.getQueryPort.mockReturnValue(null)

    await sendAgentMessage({ sessionId: 'sess-1', content: '查看代码' }, deps)

    expect(codeGraphHost.ensure).toHaveBeenCalledOnce()
    expect(codeGraphHost.ensure).toHaveBeenCalledWith('/tmp/ws')
  })

  it('pilot + 普通文本 → 创建 agent run，且 route 传给 sendMessage', async () => {
    registryHolder.current = createRegistry([])
    sessionStore.load.mockReturnValue(makeSession('pilot'))

    await sendAgentMessage({ sessionId: 'sess-1', content: '实现登录功能' }, deps)

    expect(coordinator.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'agent' })
    )
    expect(sentRoutes).toHaveLength(1)
    expect(sentRoutes[0]).toEqual({ kind: 'agent', dispatch: { kind: 'passthrough' } })
  })

  it('pilot + 已许可 slash skill → 仍创建 agent run', async () => {
    const registry = createRegistry([{ name: 'onboard' }])
    registryHolder.current = registry
    sessionStore.load.mockReturnValue(makeSession('pilot'))
    const settings = loadNovaSettings()
    vi.mocked(loadNovaSettings).mockReturnValue({
      ...settings,
      pilotSkillIds: [createSkillId(registry.get('onboard')!, '/tmp/ws')]
    })
    try {
      const result = await sendAgentMessage({ sessionId: 'sess-1', content: '/onboard 当前项目' }, deps)
      expect(result).toEqual({ accepted: true })
      expect(coordinator.startRun).toHaveBeenCalledWith(expect.objectContaining({ kind: 'agent' }))
      expect(sentRoutes[0]).toEqual(expect.objectContaining({
        kind: 'agent', dispatch: expect.objectContaining({ kind: 'inject' })
      }))
    } finally {
      vi.mocked(loadNovaSettings).mockReturnValue(settings)
    }
  })

  it('default + 普通文本 → 创建 agent run', async () => {
    registryHolder.current = createRegistry([])
    sessionStore.load.mockReturnValue(makeSession('default'))

    await sendAgentMessage({ sessionId: 'sess-1', content: '帮我写个函数' }, deps)

    expect(coordinator.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'agent' })
    )
    expect(sentRoutes[0].kind).toBe('agent')
  })

  it('无效 slash 本地拒绝：不落盘、不建 run、不进执行器', async () => {
    registryHolder.current = createRegistry([{ name: 'onboard' }])
    sessionStore.load.mockReturnValue(makeSession('default'))

    const result = await sendAgentMessage({ sessionId: 'sess-1', content: '/nonexistent-skill' }, deps)

    expect(result).toEqual({
      accepted: false,
      rejection: expect.objectContaining({ reason: 'not_found', skillName: 'nonexistent-skill' })
    })
    expect(sessionStore.appendMessageFast).not.toHaveBeenCalled()
    expect(coordinator.startRun).not.toHaveBeenCalled()
    expect(stubAgentLoop.sendMessage).not.toHaveBeenCalled()
    expect(sentRoutes).toHaveLength(0)
  })

  it('有效 slash 仍走正常执行并返回 accepted', async () => {
    registryHolder.current = createRegistry([{ name: 'onboard' }])
    sessionStore.load.mockReturnValue(makeSession('default'))

    const result = await sendAgentMessage({ sessionId: 'sess-1', content: '/onboard 做点事' }, deps)

    expect(result).toEqual({ accepted: true })
    expect(coordinator.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'agent' })
    )
  })

  it('/plan 复用模式 Owner，持久化回执且不启动模型回合', async () => {
    registryHolder.current = createRegistry([])

    const result = await sendAgentMessage({
      sessionId: 'sess-1',
      content: '/plan',
      userMessageId: 'msg-plan-user'
    }, deps)

    expect(result).toEqual({ accepted: true, completion: { commandName: 'plan' } })
    expect(workspaceServiceMock.setMode).toHaveBeenCalledWith({
      sessionId: 'sess-1', mode: 'plan', source: 'user'
    })
    expect(sessionStore.appendMessageFast.mock.calls.map(([, message]) => message)).toEqual([
      expect.objectContaining({ id: 'msg-plan-user', role: 'user', content: '/plan' }),
      expect.objectContaining({ id: 'msg-plan-user_assistant', role: 'assistant', content: expect.stringContaining('规划模式') })
    ])
    expect(workspaceServiceMock.bumpMessagesRevision).toHaveBeenCalledOnce()
    expect(preparedRuntimeInputs).toHaveLength(0)
    expect(coordinator.startRun).not.toHaveBeenCalled()
  })

  it('原生命令参数错误在落盘和模型装配前拒绝', async () => {
    registryHolder.current = createRegistry([])

    const result = await sendAgentMessage({ sessionId: 'sess-1', content: `/compact ${'焦'.repeat(501)}` }, deps)

    expect(result).toEqual({
      accepted: false,
      rejection: expect.objectContaining({ type: 'command', commandName: 'compact', reason: 'invalid_arguments' })
    })
    expect(sessionStore.appendMessageFast).not.toHaveBeenCalled()
    expect(preparedRuntimeInputs).toHaveLength(0)
    expect(coordinator.startRun).not.toHaveBeenCalled()
  })

  it('pilot 图片消息 → 创建 agent run', async () => {
    registryHolder.current = createRegistry([])
    sessionStore.load.mockReturnValue(makeSession('pilot'))

    await sendAgentMessage({
      sessionId: 'sess-1',
      content: '看这张图',
      images: [{ fileName: 'a.png', data: 'nova-image://a', mimeType: 'image/png' }]
    }, deps)

    expect(coordinator.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'agent' })
    )
    expect(sentRoutes[0].kind).toBe('agent')
  })

  it('用户消息落盘发生在 startRun 之前', async () => {
    registryHolder.current = createRegistry([])
    sessionStore.load.mockReturnValue(makeSession('default'))
    const order: string[] = []
    sessionStore.appendMessageFast.mockImplementation(() => {
      order.push('append')
      return { ok: true }
    })
    coordinator.startRun.mockImplementation((params: any) => {
      order.push('startRun')
      return {
        runId: 'run-agent', kind: params.kind, status: 'queued',
        sessionId: params.sessionId, workspaceId: params.workspaceId
      }
    })

    await sendAgentMessage({ sessionId: 'sess-1', content: '你好' }, deps)

    expect(order).toEqual(['append', 'startRun'])
  })

  it('普通 turn 切换到统一 executor 后仍按原顺序 forward 与 accumulate 全部事件', async () => {
    const emitted = [
      { type: 'message_start', messageId: 'msg-agent' },
      { type: 'text_delta', messageId: 'msg-agent', delta: 'hello' },
      { type: 'message_end', messageId: 'msg-agent', interrupted: false }
    ] as const
    stubAgentLoop.sendMessage.mockImplementationOnce(async (_content: any, route: any) => {
      sentRoutes.push(route)
      for (const event of emitted) {
        for (const listener of eventPipeline.listeners) listener({ ...event })
      }
      return { status: 'completed' }
    })

    await sendAgentMessage({ sessionId: 'sess-1', content: 'hello' }, deps)

    expect(eventPipeline.forwarded.mock.calls.map((call) => call[1].type)).toEqual([
      'message_start', 'text_delta', 'message_end'
    ])
    expect(eventPipeline.accumulated.mock.calls.map((call) => call[1].type)).toEqual([
      'message_start', 'text_delta', 'message_end'
    ])
    expect(eventPipeline.accumulated.mock.calls.every((call) => call[0] === 'sess-1')).toBe(true)
  })

  it('appendMessageFast 返回 already_exists 且已绑定到既有 run 时跳过重复执行', async () => {
    // 会话中已有 assistant 消息持久化了该 userMessageId 的投递事实 → 已绑定
    const boundSession = {
      ...makeSession(),
      messages: [
        { id: 'msg-repeat', role: 'user', content: 'repeat', timestamp: 1 },
        { id: 'msg-assistant-done', role: 'assistant', content: 'done', timestamp: 2, userDelivery: { userMessageId: 'msg-repeat', modeInstruction: '', sessionPrefix: null } }
      ]
    }
    sessionStore.load.mockReturnValueOnce(boundSession as any)
    sessionStore.appendMessageFast.mockReturnValueOnce({ ok: true, status: 'already_exists', meta: {} as any })

    const result = await sendAgentMessage({ sessionId: 'sess-1', content: 'repeat', userMessageId: 'msg-repeat' }, deps)

    expect(result).toEqual({ accepted: true })
    expect(stubAgentLoop.sendMessage).not.toHaveBeenCalled()
    expect(coordinator.startRun).not.toHaveBeenCalled()
  })

  it('appendMessageFast 返回 already_exists 但无绑定时复用既有消息继续后续 turn 流程', async () => {
    sessionStore.appendMessageFast.mockReturnValueOnce({ ok: true, status: 'already_exists', meta: {} as any })
    coordinator.listSnapshotsForSession.mockReturnValueOnce([])
    stubAgentLoop.sendMessage.mockImplementationOnce(async () => ({ status: 'completed' }))

    const result = await sendAgentMessage({ sessionId: 'sess-1', content: 'continue after crash', userMessageId: 'msg-crash' }, deps)

    expect(result).toEqual({ accepted: true })
    expect(stubAgentLoop.sendMessage).toHaveBeenCalled()
  })

  it('同 userMessageId 两次发送：appendMessageFast 返回 already_exists 时第二次被跳过', async () => {
    // 第一次：正常追加并完成；此后会话内出现该 userMessageId 的绑定 assistant 消息
    let bound = false
    sessionStore.load.mockImplementation(() => bound
      ? ({
          ...makeSession(),
          messages: [
            { id: 'msg-identical', role: 'user', content: 'first send', timestamp: 1 },
            { id: 'msg-assistant-1', role: 'assistant', content: 'done', timestamp: 2, userDelivery: { userMessageId: 'msg-identical', modeInstruction: '', sessionPrefix: null } }
          ]
        })
      : makeSession())
    sessionStore.appendMessageFast.mockImplementation((_sid: string, msg: { id?: string }) => {
      if (msg.id === 'msg-identical' && bound) return { ok: true, status: 'already_exists', meta: {} }
      if (msg.id === 'msg-identical') bound = true
      return { ok: true }
    })

    await sendAgentMessage({ sessionId: 'sess-1', content: 'first send', userMessageId: 'msg-identical' }, deps)
    expect(stubAgentLoop.sendMessage).toHaveBeenCalledTimes(1)
    await sendAgentMessage({ sessionId: 'sess-1', content: 'second send', userMessageId: 'msg-identical' }, deps)

    expect(stubAgentLoop.sendMessage).toHaveBeenCalledTimes(1)
  })
})

describe('sendAgentMessage 内部接力入场', () => {
  const relayRunId = 'relay-run-1'
  const receiveMessageId = `msg_relay_${relayRunId}`
  const trigger = {
    version: 1,
    requestId: relayRunId,
    receiveMessageId,
    originUserMessageId: 'user-origin',
    anchorMessageId: null,
    items: [{ notificationId: 'ntf_child', sourceRunId: 'run-child', content: '后台结果' }],
    createdAt: 1
  }
  const reservation = {
    runId: relayRunId, kind: 'agent', status: 'queued',
    sessionId: 'sess-1', workspaceId: '/tmp/ws', relayTrigger: trigger
  }

  beforeEach(() => {
    registryHolder.current = createRegistry([])
    snapshotTable.entries.set(relayRunId, reservation)
  })

  it('有效预约：用同一 runId 执行、以接力消息为 userMessageId、不再落盘消息', async () => {
    const before = sessionStore.appendMessageFast.mock.calls.length

    const result = await sendAgentMessage({ sessionId: 'sess-1', internalRelay: { relayRunId } }, deps)

    expect(result).toEqual({ accepted: true })
    expect(coordinator.startRun).toHaveBeenCalledWith(expect.objectContaining({ runId: relayRunId }))
    // 接力消息在接纳时已落盘：本轮不重复写用户消息，也不把接力当成用户取代
    expect(sessionStore.appendMessageFast.mock.calls.length).toBe(before)
    expect(sentOptions).toEqual([{ userMessageId: receiveMessageId }])
    expect(deliveryCoordinator.supersedeQueuedRelayReservations).not.toHaveBeenCalled()
  })

  it('预约已取消：静默 no-op，不执行也不落盘', async () => {
    snapshotTable.entries.set(relayRunId, { ...reservation, status: 'cancelled' })

    const result = await sendAgentMessage({ sessionId: 'sess-1', internalRelay: { relayRunId } }, deps)

    expect(result).toEqual({ accepted: true })
    expect(stubAgentLoop.sendMessage).not.toHaveBeenCalled()
    expect(coordinator.startRun).not.toHaveBeenCalled()
    expect(sessionStore.appendMessageFast).not.toHaveBeenCalled()
  })

  it('会话已有活跃 turn：接力保持 queued 且不进 steering queue', async () => {
    turnGate.inProgress = true

    const result = await sendAgentMessage({ sessionId: 'sess-1', internalRelay: { relayRunId } }, deps)

    expect(result).toEqual({ accepted: true })
    expect(getSessionInputQueue().list('sess-1')).toEqual([])
    expect(snapshotTable.entries.get(relayRunId).status).toBe('queued')
    expect(stubAgentLoop.sendMessage).not.toHaveBeenCalled()
  })

  it('用户入场取代未执行的接力预约', async () => {
    await sendAgentMessage({ sessionId: 'sess-1', content: '继续' }, deps)

    expect(deliveryCoordinator.supersedeQueuedRelayReservations).toHaveBeenCalledWith('sess-1')
  })
})

describe('空闲接力终态门控', () => {
  const sessionId = 'sess-idle'

  it('父 turn 正常完成后接纳并接管一次接力', async () => {
    const relayRunId = 'relay-accepted'
    // 预约自身仍是未执行的 queued：接管必须落在同一 run 身份上
    snapshotTable.entries.set(relayRunId, {
      runId: relayRunId, kind: 'agent', status: 'queued',
      sessionId, workspaceId: '/tmp/ws',
      relayTrigger: {
        version: 1,
        requestId: relayRunId,
        receiveMessageId: `msg_relay_${relayRunId}`,
        originUserMessageId: 'user-origin',
        anchorMessageId: null,
        items: [{ notificationId: 'ntf_child', sourceRunId: 'run-child', content: '后台结果' }],
        createdAt: 1
      }
    })
    snapshotTable.entries.set('run-agent', {
      ...defaultSnapshot, runId: 'run-agent', status: 'completed'
    })
    deliveryCoordinator.admitIdleRelay.mockReturnValue({ relayRunId })

    // 生产由 agentHandler 注册时注入接管依赖；未配置时只接纳不接管
    configureIdleRelay(deps)
    await sendAgentMessage({ sessionId, content: '你好' }, deps)
    // 接管异步发起：等接力 turn 真正进入执行
    await vi.waitFor(() => expect(sentOptions).toHaveLength(2))
    const takenOver = sentOptions.slice(0, 2)

    // 当前 turn 先执行，接力紧随其后：接纳发生在父 turn 收敛之后
    expect(takenOver[0].userMessageId).toMatch(/^msg_/)
    expect(takenOver[1].userMessageId).toBe(`msg_relay_${relayRunId}`)
    expect(deliveryCoordinator.admitIdleRelay.mock.calls[0]).toEqual([sessionId])
    expect(coordinator.startRun).toHaveBeenCalledWith(expect.objectContaining({ runId: relayRunId }))
  })

  it.each(['failed', 'cancelled', 'interrupted'])('父 turn %s 后不再自动接力', async status => {
    deliveryCoordinator.admitIdleRelay.mockReturnValue({ relayRunId: 'relay-accepted' })
    defaultSnapshot.status = status

    await sendAgentMessage({ sessionId, content: '你好' }, deps)

    expect(deliveryCoordinator.admitIdleRelay).not.toHaveBeenCalled()
    expect(stubAgentLoop.sendMessage).toHaveBeenCalledTimes(1)
  })
})
