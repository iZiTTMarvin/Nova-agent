/**
 * idle loop 接替：新 turn 一开始就把上一轮托管的 loop 销毁。
 *
 * turn 结束后 AgentLoop 不销毁，而是交给 idleLoopsBySession 托管 266 秒的空闲压缩
 * 计时器。若旧 loop 一直活到新 turn 的 finally 才被接替，新一轮跑得比计时器剩余
 * 时间长时，旧 loop 会在新 turn 执行期间提交压缩——白白多花两次摘要请求，极端
 * 情况下还会抢跑压缩版本号，让之后的所有压缩被拒。
 *
 * 这里断言的是顺序：旧 loop 的 dispose 必须发生在新一轮 sendMessage 之前，
 * 且上一轮结束时它还没被销毁（托管语义本身不能被破坏）。
 */
import { writeFileSync } from 'node:fs'
import { beforeEach, describe, it, expect, vi } from 'vitest'

const snapHolder = vi.hoisted(() => ({
  current: {
    runId: 'run-agent', kind: 'agent', status: 'completed',
    sessionId: 'sess-1', workspaceId: '/tmp/ws'
  } as Record<string, unknown> | null,
  byRunId: new Map<string, Record<string, unknown>>()
}))
const coordinator = vi.hoisted(() => ({
  listActiveRuns: vi.fn(() => [] as any[]),
  listSnapshotsForSession: vi.fn(() => [] as any[]),
  getSnapshotForSession: vi.fn((): Record<string, unknown> | null => null),
  getSnapshot: vi.fn((runId?: string) =>
    (runId ? snapHolder.byRunId.get(runId) : undefined) ?? snapHolder.current),
  startRun: vi.fn((params: any) => ({
    runId: 'run-agent', kind: params.kind, status: 'queued',
    sessionId: params.sessionId, workspaceId: params.workspaceId
  })),
  transition: vi.fn(),
  markRunning: vi.fn(),
  commitTerminal: vi.fn(),
  bindExecutionGeneration: vi.fn(),
  isExecutionCurrent: vi.fn(() => true),
  touchHeartbeat: vi.fn(),
  batch: vi.fn((_runId: string, fn: () => unknown) => fn()),
  getStallLiveness: vi.fn(() => null),
  inbox: { enqueue: vi.fn(() => ({ interactionId: 'i', version: 1 })), cancelAllForRun: vi.fn() },
  onTerminalHook: vi.fn()
}))
const executionRegistry = vi.hoisted(() => ({
  register: vi.fn(),
  unregister: vi.fn(),
  get: vi.fn(() => undefined)
}))

const deliveryCoordinator = vi.hoisted(() => ({
  createActiveTurnReceiver: vi.fn(() => ({ receive: vi.fn(async () => []) })),
  noteExecutionSettled: vi.fn(),
  admitIdleRelay: vi.fn(() => null as { relayRunId: string } | null),
  settleRelayReservation: vi.fn(),
  supersedeQueuedRelayReservations: vi.fn(),
  reconcileDeliveryOnStartup: vi.fn(() => [] as string[]),
  listSessionsAwaitingRelay: vi.fn(() => [] as string[])
}))

/** 每个 turn 一个独立的 stub loop，记录它在时间线上的动作 */
const loopHolder = vi.hoisted(() => {
  type TurnStatus = 'completed' | 'failed' | 'cancelled'
  type SendBehavior = {
    status: TurnStatus
    started?: () => void
    release?: Promise<void>
  }
  type TurnResult = { status: TurnStatus; error?: Error }
  type StubLoop = {
    name: string
    dispose: (...args: unknown[]) => void
    wasDisposed: () => boolean
    hasPendingIdleCompaction: () => boolean
    settleIdle: () => void
    setRuntimeInputReceiver: (...args: unknown[]) => void
    setRunRef: (...args: unknown[]) => void
    setExecutionIdentity: (...args: unknown[]) => void
    setRequestBudgetGuard: (...args: unknown[]) => void
    setExecutionFence: (...args: unknown[]) => void
    cancel: () => void
    getHookManager: () => { trigger: (...args: unknown[]) => unknown }
    sendMessage: (...args: unknown[]) => Promise<TurnResult>
    retainedMessages?: unknown[]
  }
  const timeline: string[] = []
  const loops: StubLoop[] = []
  const behaviors: SendBehavior[] = []
  let created = 0
  let payloadBytes = 0
  const reset = () => {
    timeline.length = 0
    loops.length = 0
    behaviors.length = 0
    created = 0
    payloadBytes = 0
  }
  const create = (onIdleSettled?: () => void) => {
    created += 1
    const name = `loop${created}`
    const memorySample = payloadBytes > 0
    let pendingIdle = true
    let disposed = false
    const dispose = (): void => {
      disposed = true
      pendingIdle = false
      timeline.push(`dispose:${name}`)
    }
    const hasPendingIdleCompaction = (): boolean => pendingIdle
    const cancel = (): void => { pendingIdle = false }
    const sendMessage = async (): Promise<TurnResult> => {
      timeline.push(`send:${name}`)
      const behavior = behaviors.shift() ?? { status: 'completed' as const }
      behavior.started?.()
      await behavior.release
      pendingIdle = behavior.status === 'completed'
      return behavior.status === 'failed'
        ? { status: behavior.status, error: new Error('模型调用失败') }
        : { status: behavior.status }
    }
    const loop: StubLoop = {
      name,
      dispose: memorySample ? dispose : vi.fn(dispose),
      wasDisposed: () => disposed,
      hasPendingIdleCompaction: memorySample ? hasPendingIdleCompaction : vi.fn(hasPendingIdleCompaction),
      settleIdle: () => {
        pendingIdle = false
        onIdleSettled?.()
      },
      setRuntimeInputReceiver: memorySample ? () => {} : vi.fn(),
      setRunRef: memorySample ? () => {} : vi.fn(),
      setExecutionIdentity: memorySample ? () => {} : vi.fn(),
      setRequestBudgetGuard: vi.fn(),
      setExecutionFence: memorySample ? () => {} : vi.fn(),
      cancel: memorySample ? cancel : vi.fn(cancel),
      getHookManager: memorySample
        ? () => ({ trigger: () => {} })
        : vi.fn(() => ({ trigger: vi.fn() })),
      sendMessage: memorySample ? sendMessage : vi.fn(sendMessage)
    }
    if (payloadBytes > 0) {
      const chunkCount = 256
      const textChars = Math.floor(payloadBytes / 6)
      const imageChars = Math.floor(payloadBytes / 6)
      loop.retainedMessages = Array.from({ length: chunkCount }, (_, index) => ({
        role: 'user',
        content: [
          { type: 'text', text: `${name}-${index}-${'c'.repeat(Math.floor(textChars / chunkCount))}` },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${name}-${index}-${'i'.repeat(Math.floor(imageChars / chunkCount))}` } }
        ]
      }))
      loop.retainedMessages.push({
        role: 'tool-cache',
        entries: Array.from({ length: Math.floor(payloadBytes / 16) }, (_, index) => index)
      })
    }
    loops.push(loop)
    return loop
  }
  return {
    timeline,
    loops,
    behaviors,
    create,
    reset,
    setPayloadBytes: (bytes: number) => { payloadBytes = bytes }
  }
})

const registryHolder = vi.hoisted(() => ({ current: null as any }))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp/nova-test-userdata') },
  BrowserWindow: class BrowserWindow {}
}))
vi.mock('../../../src/main/services/RunCoordinatorHost', () => ({
  getRunCoordinator: () => coordinator,
  getRunExecutionRegistry: () => executionRegistry
}))
vi.mock('../../../src/main/services/SubagentDeliveryCoordinatorHost', () => ({
  getSubagentDeliveryCoordinator: () => deliveryCoordinator,
  setIdleRelayCallback: vi.fn()
}))
vi.mock('../../../src/main/services/WorkspaceService', () => ({
  getWorkspaceService: () => ({ refreshAvailableSessions: vi.fn(), setMode: vi.fn() })
}))
vi.mock('../../../src/main/services/MemoryConsolidationHost', () => ({
  ensureObservationCaptureForSession: vi.fn()
}))
vi.mock('../../../src/shared/config/types', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/config/types')>()
  return { ...actual, resolveSupportsVision: vi.fn(() => true) }
})
vi.mock('../../../src/main/services/MemoryExtractHost', () => ({
  onMemoryExtractTurnStarted: vi.fn(),
  onUserTurnCompleteForExtract: vi.fn()
}))
vi.mock('../../../src/main/agent/state', () => ({
  getReadStateForSession: vi.fn(() => ({})),
  isSessionTurnInProgress: vi.fn(() => false)
}))
vi.mock('../../../src/main/agent/events', () => ({
  accumulateStreamEvent: vi.fn(),
  disposeTurnStreams: vi.fn(),
  forwardEventToRenderer: vi.fn(),
  markActiveStreamsCancelled: vi.fn(),
  activeStreams: new Map()
}))
vi.mock('../../../src/main/agent/interaction/askQuestionWaiters', () => ({
  pendingAskQuestions: new Map(),
  dismissPendingAskQuestionsForSession: vi.fn(),
  dismissPendingAskQuestionsForRun: vi.fn()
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
    maxToolRounds: null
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
    prepareAgentRuntime: vi.fn((input: { onIdleSettled?: () => void }) => ({
      agentLoop: loopHolder.create(input.onIdleSettled),
      eventBus: { on: vi.fn() },
      modelPool: {},
      runRefs: { runId: '', resourceOwnerRunId: '', executionGeneration: 0 },
      frozenPrompt: 'system',
      skillRegistry: registryHolder.current
    }))
  }
})
vi.mock('../../../src/main/services/SkillServiceHost', () => ({
  ensureSkillRegistryForWorkspace: vi.fn(() => registryHolder.current)
}))

const sessionStore = {
  getControlIntent: vi.fn(() => null),
  isDraft: () => false,
  load: vi.fn(() => ({
    id: 'sess-1',
    mode: 'default',
    workspaceRoot: '/tmp/ws',
    messages: [],
    schemaVersion: 2,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    currentLeafId: null,
    frozenSystemPrompt: 'system'
  })),
  save: vi.fn(),
  getSessionsDir: vi.fn(() => '/tmp/sessions'),
  listInternal: vi.fn(() => []),
  ensureCacheRoutingKey: vi.fn(() => null),
  appendMessageFast: vi.fn(() => ({ ok: true })),
  updateTitle: vi.fn(() => false),
  addGrantedSkillRoot: vi.fn(),
  loadContextSnapshot: vi.fn(() => null)
}
vi.mock('../../../src/main/services/SessionStoreHost', () => ({
  getSessionStore: () => sessionStore
}))

import {
  sendAgentMessage,
  disposeIdleLoopForSession
} from '../../../src/main/agent/turn/AgentTurnService'
import { resetLearningHandoffsForTests } from '../../../src/main/agent/turn/LearningHandoffQueue'
import { dismissInteractionsForRuns } from '../../../src/main/agent/interaction/AgentInteractionController'

const deps = {
  getMainWindow: () => null,
  getModelClient: () => ({} as any),
  getImageStore: () => ({ read: vi.fn() } as any)
}

beforeEach(() => {
  // 先释放上一用例托管的 loop，再清时间线，避免它的 dispose 混进本用例
  disposeIdleLoopForSession('sess-1')
  vi.clearAllMocks()
  loopHolder.reset()
  snapHolder.current = {
    runId: 'run-agent', kind: 'agent', status: 'completed',
    sessionId: 'sess-1', workspaceId: '/tmp/ws'
  }
  snapHolder.byRunId.clear()
  coordinator.listActiveRuns.mockReturnValue([])
  coordinator.getSnapshotForSession.mockReturnValue(null)
  deliveryCoordinator.admitIdleRelay.mockReturnValue(null)
  deliveryCoordinator.listSessionsAwaitingRelay.mockReturnValue([])
  resetLearningHandoffsForTests()
})

describe('idle loop 接替', () => {
  it('第 N 轮结束后 loop 仍被托管（空闲压缩窗口保留）', async () => {
    await sendAgentMessage({ sessionId: 'sess-1', content: '第一轮' }, deps)

    expect(loopHolder.loops).toHaveLength(1)
    expect(loopHolder.loops[0].dispose).not.toHaveBeenCalled()
    expect(loopHolder.timeline).toEqual(['send:loop1'])
  })

  it('第 N+1 轮开始前先销毁上一轮的 idle loop', async () => {
    await sendAgentMessage({ sessionId: 'sess-1', content: '第一轮' }, deps)
    await sendAgentMessage({ sessionId: 'sess-1', content: '第二轮' }, deps)

    // 顺序即契约：旧 loop 必须死在新一轮模型调用之前
    expect(loopHolder.timeline).toEqual(['send:loop1', 'dispose:loop1', 'send:loop2'])
    expect(loopHolder.loops[0].dispose).toHaveBeenCalledTimes(1)
    // 第 N+1 轮的 loop 仍是托管态，空闲压缩窗口没有被一起关掉
    expect(loopHolder.loops[1].dispose).not.toHaveBeenCalled()
  })

  it('手动释放时销毁的是当前托管的那一轮 loop', async () => {
    await sendAgentMessage({ sessionId: 'sess-1', content: '第一轮' }, deps)
    await sendAgentMessage({ sessionId: 'sess-1', content: '第二轮' }, deps)

    disposeIdleLoopForSession('sess-1')

    expect(loopHolder.loops[1].dispose).toHaveBeenCalledTimes(1)
    expect(loopHolder.loops[0].dispose).toHaveBeenCalledTimes(1)
  })
})

describe('idle loop 完整回收', () => {
  it('空闲周期结束后只销毁当前实例，并从托管表移除', async () => {
    await sendAgentMessage({ sessionId: 'sess-1', content: '第一轮' }, deps)
    const loop = loopHolder.loops[0]

    loop.settleIdle()
    loop.settleIdle()
    disposeIdleLoopForSession('sess-1')

    expect(loop.dispose).toHaveBeenCalledTimes(1)
  })

  it('failed 轮次立即销毁 loop，不进入 idle 托管', async () => {
    loopHolder.behaviors.push({ status: 'failed' })

    await sendAgentMessage({ sessionId: 'sess-1', content: '失败轮次' }, deps)

    expect(loopHolder.loops[0].hasPendingIdleCompaction()).toBe(false)
    expect(loopHolder.loops[0].dispose).toHaveBeenCalledTimes(1)
    disposeIdleLoopForSession('sess-1')
    expect(loopHolder.loops[0].dispose).toHaveBeenCalledTimes(1)
  })

  it('执行中取消先于 finally 清理时不会被重新塞回托管表', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    loopHolder.behaviors.push({
      status: 'cancelled',
      started: started.resolve,
      release: release.promise
    })
    const sending = sendAgentMessage({ sessionId: 'sess-1', content: '取消轮次' }, deps)
    await started.promise
    const loop = loopHolder.loops[0]
    snapHolder.current = {
      runId: 'run-agent', kind: 'agent', status: 'running',
      sessionId: 'sess-1', workspaceId: '/tmp/ws'
    }
    coordinator.getSnapshotForSession.mockReturnValue(snapHolder.current)

    dismissInteractionsForRuns(['run-agent'])
    loop.cancel()
    release.resolve()
    await sending

    expect(loop.hasPendingIdleCompaction()).toBe(false)
    expect(loop.dispose).toHaveBeenCalledTimes(1)
    disposeIdleLoopForSession('sess-1')
    expect(loop.dispose).toHaveBeenCalledTimes(1)
  })

  it('旧 loop 的晚到空闲回调不会误删或销毁新 loop', async () => {
    await sendAgentMessage({ sessionId: 'sess-1', content: '第一轮' }, deps)
    const oldLoop = loopHolder.loops[0]
    await sendAgentMessage({ sessionId: 'sess-1', content: '第二轮' }, deps)
    const currentLoop = loopHolder.loops[1]

    oldLoop.settleIdle()

    expect(oldLoop.dispose).toHaveBeenCalledTimes(1)
    expect(currentLoop.dispose).not.toHaveBeenCalled()
    currentLoop.settleIdle()
    expect(currentLoop.dispose).toHaveBeenCalledTimes(1)
  })
})

type MemoryPath = 'idle-skipped' | 'idle-compacted' | 'idle-failed' | 'turn-cancelled' | 'turn-failed'

type MemorySample = ReturnType<typeof process.memoryUsage> & {
  session: string
  path: MemoryPath | 'baseline'
  residentLoops: number
}

async function sampleMemory(session: string, path: MemoryPath | 'baseline', residentLoops: number): Promise<MemorySample> {
  const gc = (globalThis as { gc?: () => void }).gc
  if (!gc) throw new Error('内存采样需要 Node --expose-gc')
  for (let pass = 0; pass < 3; pass++) {
    gc()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  return { session, path, residentLoops, ...process.memoryUsage() }
}

async function runMemorySession(sessionId: string, path: MemoryPath): Promise<boolean> {
  if (path === 'turn-cancelled' || path === 'turn-failed') {
    loopHolder.behaviors.push({ status: path === 'turn-cancelled' ? 'cancelled' : 'failed' })
  }
  await sendAgentMessage({ sessionId, content: `长上下文 ${path}` }, deps)
  const loop = loopHolder.loops[0]
  if (path === 'idle-skipped' || path === 'idle-compacted' || path === 'idle-failed') {
    loop.settleIdle()
  }
  const disposed = loop.wasDisposed()
  loopHolder.loops.length = 0
  vi.clearAllMocks()
  return disposed
}

const memoryReportPath = process.env.NOVA_IDLE_LOOP_MEMORY_REPORT

it.runIf(Boolean(memoryReportPath))('连续 10 个含图片长上下文会话的 idle 驻留内存采样', async () => {
  const paths: MemoryPath[] = [
    'idle-skipped', 'idle-compacted', 'idle-failed', 'turn-cancelled', 'turn-failed',
    'idle-skipped', 'idle-compacted', 'idle-failed', 'turn-cancelled', 'turn-failed'
  ]
  const payloadBytesPerLoop = 3 * 1024 * 1024
  const sessionIds = paths.map((_, index) => `sess-memory-${index}`)
  const samples: MemorySample[] = [await sampleMemory('none', 'baseline', 0)]
  let residentLoops = 0
  loopHolder.setPayloadBytes(payloadBytesPerLoop)

  try {
    for (const [index, path] of paths.entries()) {
      const disposed = await runMemorySession(sessionIds[index], path)
      if (!disposed) residentLoops += 1
      samples.push(await sampleMemory(sessionIds[index], path, residentLoops))
    }
    const report = {
      schemaVersion: 1,
      label: process.env.NOVA_IDLE_LOOP_MEMORY_LABEL ?? 'unlabeled',
      runtime: 'Node/Vitest；真实 AgentTurnService 驻留表，Loop 为持有合成载荷的可控边界',
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      sessionCount: paths.length,
      payloadBytesPerLoop,
      finalResidentLoops: residentLoops,
      samples
    }
    writeFileSync(memoryReportPath!, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    expect(residentLoops).toBe(0)
  } finally {
    for (const sessionId of sessionIds) disposeIdleLoopForSession(sessionId)
    loopHolder.setPayloadBytes(0)
  }
})
