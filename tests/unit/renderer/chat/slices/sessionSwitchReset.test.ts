import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetChatStoreForTests,
  useChatStore
} from '../../../../../src/renderer/stores/useChatStore'
import { useWorkspaceStore } from '../../../../../src/renderer/stores/useWorkspaceStore'
import { useRunStore, selectSessionIsRunning } from '../../../../../src/renderer/stores/useRunStore'
import type { RunSnapshot } from '../../../../../src/shared/run/types'

function unresolved<T>(): Promise<T> {
  return new Promise<T>(() => {})
}

function snap(
  partial: Partial<RunSnapshot> & Pick<RunSnapshot, 'runId' | 'sessionId' | 'sequence' | 'status'>
): RunSnapshot {
  return {
    kind: 'agent',
    workspaceId: '/ws',
    messageId: 'm',
    pendingInteractions: [],
    currentAttempt: null,
    progress: null,
    lastHeartbeatAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...partial
  }
}

describe('chat workspace sync reset ownership', () => {
  beforeEach(() => {
    resetChatStoreForTests()
    useRunStore.getState().resetForTests()
    global.window = {
      ...global.window,
      api: {
        invoke: vi.fn((channel: string) => {
          if (channel === 'load-session') return unresolved()
          if (channel === 'run:get-snapshot') {
            return Promise.resolve({ snapshot: null, waitingSessions: [] })
          }
          if (channel === 'run:list-waiting') return Promise.resolve([])
          return Promise.resolve(undefined)
        }),
        on: vi.fn(() => () => {}),
        removeAllListeners: vi.fn()
      }
    } as unknown as Window & typeof globalThis
  })

  it('切会话精确清理瞬态，同时保留不属于切换 reset 的状态', () => {
    const loadingDiffs = new Set(['message-a'])
    useChatStore.setState({
      sessions: [{ id: 'session-a', workspaceRoot: 'w', mode: 'default', createdAt: 1, updatedAt: 1, messageCount: 1 }],
      currentSessionId: 'session-a',
      lastMessagesRevision: 1,
      messages: [{ id: 'message-a', sessionId: 'session-a', role: 'assistant', content: 'a', timestamp: 1, _revision: 0 }],
      messageIndexById: { 'message-a': 0 },
      branchForkInProgress: true,
      currentGeneratingMessageId: 'message-a',
      activeAgentSessionId: 'session-a',
      sendInFlight: true,
      streamingToolArgs: { tool: '{"path":' },
      liveTurn: { 'message-a': { type: 'text', content: 'streaming tail' } },
      messageDiffs: { 'message-a': { diffs: [], reviews: {} } },
      loadingDiffs,
      loadingDiffPlaceholders: { 'message-a': [{ filePath: 'a.ts', status: 'modified' }] },
      rollbackErrors: { 'message-a': 'rollback failed' },
      hasMoreMessagesAbove: true,
      isLoadingOlderMessages: true,
      oldestLoadedMessageId: 'message-a',
      suspendHeadTrim: true,
      recoveryState: { 'message-a': 'recovering' },
      hookErrors: { 'message-a': [{ hookEvent: 'tool_before', error: 'hook failed' }] }
    })
    let notifications = 0
    const unsubscribe = useChatStore.subscribe(() => {
      notifications++
    })

    useChatStore.getState().syncFromWorkspace({
      currentSessionId: 'session-b',
      availableSessions: [{ id: 'session-b', workspaceRoot: 'w', mode: 'default', createdAt: 2, updatedAt: 2, messageCount: 0 }],
      messagesRevision: 2,
    })
    unsubscribe()

    const state = useChatStore.getState()
    expect(notifications).toBe(2)
    expect(state.currentSessionId).toBe('session-b')
    expect(state.lastMessagesRevision).toBe(2)
    expect(state.messages).toEqual([])
    expect(state.messageIndexById).toEqual({})
    expect(state.branchForkInProgress).toBe(false)
    // 分叉刷新标记与灰显标记同属旧会话语境：切会话即清零，不能跨会话残留
    expect(selectSessionIsRunning(useRunStore.getState(), state.currentSessionId)).toBe(false)
    expect(state.currentGeneratingMessageId).toBeNull()
    expect(state.activeAgentSessionId).toBeNull()
    expect(state.sendInFlight).toBe(false)
    expect(state.streamingToolArgs).toEqual({})
    expect(state.liveTurn).toEqual({})
    expect(state.messageDiffs).toEqual({})
    expect(state.loadingDiffs.size).toBe(0)
    expect(state.loadingDiffs).not.toBe(loadingDiffs)
    expect(state.loadingDiffPlaceholders).toEqual({})
    expect(state.rollbackErrors).toEqual({})
    expect(state.hasMoreMessagesAbove).toBe(false)
    expect(state.isLoadingOlderMessages).toBe(false)
    expect(state.oldestLoadedMessageId).toBeNull()
    expect(state.suspendHeadTrim).toBe(false)
    expect(state.recoveryState['message-a']).toBe('recovering')
    expect(state.hookErrors['message-a']).toEqual([{ hookEvent: 'tool_before', error: 'hook failed' }])
  })

  it('同会话 revision 变化只清消息序列相关投影，不清轮次与队列状态', () => {
    const message = { id: 'message-a', sessionId: 'session-a', role: 'assistant' as const, content: 'a', timestamp: 1, _revision: 0 }
    useChatStore.setState({
      currentSessionId: 'session-a',
      lastMessagesRevision: 1,
      messages: [message],
      messageIndexById: { 'message-a': 0 },
      currentGeneratingMessageId: 'message-a',
      activeAgentSessionId: 'session-a',
      sendInFlight: true,
      branchForkInProgress: true,
      streamingToolArgs: { tool: '{}' },
      messageDiffs: { 'message-a': { diffs: [], reviews: {} } },
      loadingDiffs: new Set(['message-a']),
      loadingDiffPlaceholders: { 'message-a': [{ filePath: 'a.ts', status: 'modified' }] },
      rollbackErrors: { 'message-a': 'rollback failed' },
      hasMoreMessagesAbove: true,
      isLoadingOlderMessages: true,
      oldestLoadedMessageId: 'message-a',
      suspendHeadTrim: true,
    })

    const running = snap({ runId: 'run-a', sessionId: 'session-a', sequence: 1, status: 'running', messageId: 'message-a' })
    useRunStore.getState().handleSnapshotEvent(running, { sequence: 1, type: 'snapshot', at: 1 })
    useChatStore.getState().syncFromWorkspace({
      currentSessionId: 'session-a',
      availableSessions: [],
      messagesRevision: 2,
    })

    const state = useChatStore.getState()
    expect(state.messages).toEqual([message])
    expect(state.messageIndexById).toEqual({ 'message-a': 0 })
    expect(selectSessionIsRunning(useRunStore.getState(), state.currentSessionId)).toBe(true)
    expect(state.currentGeneratingMessageId).toBe('message-a')
    expect(state.activeAgentSessionId).toBe('session-a')
    expect(state.sendInFlight).toBe(true)
    expect(state.branchForkInProgress).toBe(true)
    // 同会话灰显标记跟随主进程广播（切分支重放结果），不被清理
    expect(state.streamingToolArgs).toEqual({ tool: '{}' })
    expect(state.messageDiffs).toEqual({})
    expect(state.loadingDiffs.size).toBe(0)
    expect(state.loadingDiffPlaceholders).toEqual({})
    expect(state.rollbackErrors).toEqual({})
    expect(state.hasMoreMessagesAbove).toBe(false)
    expect(state.isLoadingOlderMessages).toBe(false)
    expect(state.oldestLoadedMessageId).toBeNull()
    expect(state.suspendHeadTrim).toBe(false)
  })

  it('切到无会话时在两个原子 patch 内清空会话投影', () => {
    useChatStore.setState({
      currentSessionId: 'session-a',
      lastMessagesRevision: 1,
      messages: [{ id: 'message-a', sessionId: 'session-a', role: 'user', content: 'a', timestamp: 1, _revision: 0 }],
      messageIndexById: { 'message-a': 0 },
      messageDiffs: { 'message-a': { diffs: [], reviews: {} } },
      loadingDiffs: new Set(['message-a']),
      hasMoreMessagesAbove: true,
      oldestLoadedMessageId: 'message-a'
    })
    let notifications = 0
    const unsubscribe = useChatStore.subscribe(() => {
      notifications++
    })

    useChatStore.getState().syncFromWorkspace({
      currentSessionId: null,
      availableSessions: [],
      messagesRevision: 2,
    })
    unsubscribe()

    expect(notifications).toBe(2)
    expect(useChatStore.getState()).toMatchObject({
      currentSessionId: null,
      messages: [],
      messageIndexById: {},
      messageDiffs: {},
      hasMoreMessagesAbove: false,
      oldestLoadedMessageId: null
    })
    expect(useChatStore.getState().loadingDiffs.size).toBe(0)
  })

  it('切到收尾会话：terminal snapshot 先到而 pull 快照过期时，水合不复活运行态', async () => {
    const runningSnapshot = snap({
      runId: 'run-b',
      sessionId: 'session-b',
      sequence: 10,
      status: 'running',
      messageId: 'message-b'
    })
    const terminalSnapshot = snap({
      runId: 'run-b',
      sessionId: 'session-b',
      sequence: 12,
      status: 'completed',
      messageId: 'message-b'
    })

    let resolvePull!: (value: { snapshot: RunSnapshot; waitingSessions: unknown[] }) => void
    const pendingPull = new Promise<{ snapshot: RunSnapshot; waitingSessions: unknown[] }>(
      (resolve) => {
        resolvePull = resolve
      }
    )
    const snapshotCalls: Array<string | undefined> = []

    vi.mocked(window.api.invoke).mockImplementation((channel: string, params: unknown) => {
      const p = params as { sessionId?: string } | undefined
      if (channel === 'load-session') {
        return Promise.resolve({
          id: 'session-b',
          workspaceRoot: 'w',
          mode: 'default',
          createdAt: 2,
          updatedAt: 2,
          messageCount: 0,
          kind: 'primary',
          messages: []
        })
      }
      if (channel === 'run:get-snapshot') {
        snapshotCalls.push(p?.sessionId)
        // 第一次调用是 pullSnapshot：挂起，模拟响应晚于 terminal 事件；
        // 第二次是水合前的终态复核。
        if (snapshotCalls.length === 1) return pendingPull
        return Promise.resolve({ snapshot: terminalSnapshot, waitingSessions: [] })
      }
      return Promise.resolve(undefined)
    })

    useRunStore.getState().resetForTests()
    useChatStore.setState({
      sessions: [
        { id: 'session-a', workspaceRoot: 'w', mode: 'default', createdAt: 1, updatedAt: 1, messageCount: 1 }
      ],
      currentSessionId: 'session-a',
      lastMessagesRevision: 1,
      messages: [],
      messageIndexById: {}
    })

    useChatStore.getState().syncFromWorkspace({
      currentSessionId: 'session-b',
      availableSessions: [
        { id: 'session-b', workspaceRoot: 'w', mode: 'default', createdAt: 2, updatedAt: 2, messageCount: 0 }
      ],
      messagesRevision: 2,
    })

    // pull 尚未返回：目标轮次先结束，renderer 已回到非生成态
    useRunStore.getState().handleSnapshotEvent(terminalSnapshot, { sequence: 12, type: 'terminal', at: 12 })
    await useChatStore.getState().handleMessageEnd('message-b')
    expect(selectSessionIsRunning(useRunStore.getState(), useChatStore.getState().currentSessionId)).toBe(false)

    // 过期的 running 快照此时才到达
    resolvePull({ snapshot: runningSnapshot, waitingSessions: [] })

    await useRunStore.getState().pullSnapshot('session-b')
    expect(snapshotCalls).toEqual(['session-b'])
    expect(selectSessionIsRunning(useRunStore.getState(), 'session-b')).toBe(false)
    expect(useRunStore.getState().snapshotsByRunId['run-b'].sequence).toBe(12)
    expect(useChatStore.getState().currentGeneratingMessageId).toBeNull()
    expect(useChatStore.getState().activeAgentSessionId).toBeNull()
  })

  it('load-session 失败时保留已完成的 session/reset 状态且不产生未处理拒绝', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(window.api.invoke).mockImplementation((channel: string) => {
      if (channel === 'load-session') return Promise.reject(new Error('session unavailable'))
      if (channel === 'run:get-snapshot') {
        return Promise.resolve({ snapshot: null, waitingSessions: [] })
      }
      return Promise.resolve(undefined)
    })
    useChatStore.setState({
      currentSessionId: 'session-a',
      lastMessagesRevision: 1,
      messageDiffs: { 'message-a': { diffs: [], reviews: {} } },
      loadingDiffs: new Set(['message-a'])
    })

    try {
      useChatStore.getState().syncFromWorkspace({
        currentSessionId: 'session-b',
        availableSessions: [],
        messagesRevision: 2,
      })
      await vi.waitFor(() => {
        expect(consoleError).toHaveBeenCalled()
      })
    } finally {
      consoleError.mockRestore()
    }

    expect(useChatStore.getState().currentSessionId).toBe('session-b')
    expect(useChatStore.getState().messageDiffs).toEqual({})
    expect(useChatStore.getState().loadingDiffs.size).toBe(0)
  })

  it('load-session invoke 返回非 Promise 时按加载失败处理，不静默卡死', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(window.api.invoke).mockImplementation((channel: string) => {
      if (channel === 'load-session') {
        // 主进程未注册该通道/调用方返回非 Promise：不能停在半水合状态
        return { id: 'session-b', workspaceRoot: 'w', mode: 'default' }
      }
      if (channel === 'run:get-snapshot') {
        return Promise.resolve({ snapshot: null, waitingSessions: [] })
      }
      return Promise.resolve(undefined)
    })
    useChatStore.setState({
      currentSessionId: 'session-a',
      lastMessagesRevision: 1,
      sessions: [{ id: 'session-a', workspaceRoot: 'w', mode: 'default', createdAt: 1, updatedAt: 1, messageCount: 1 }]
    })

    try {
      useChatStore.getState().syncFromWorkspace({
        currentSessionId: 'session-b',
        availableSessions: [],
        messagesRevision: 2,
      })
      await vi.waitFor(() => {
        expect(consoleError).toHaveBeenCalled()
      })
      expect(consoleError.mock.calls.at(-1)?.[0]).toMatch(/加载会话消息失败/)
    } finally {
      consoleError.mockRestore()
    }

    // 走 catch 后不残留半水合状态：会话投影已就位，加载态收敛
    expect(useChatStore.getState().currentSessionId).toBe('session-b')
    expect(useChatStore.getState().lastMessagesRevision).toBe(2)
    // 加载态由 workspace store 收敛，不允许卡在「正在加载会话」旋标
    expect(useWorkspaceStore.getState().isSessionLoading).toBe(false)
  })

  describe('会话历史读取状态', () => {
    const sessionSummary = (id: string) => ({ id, workspaceRoot: 'w', mode: 'default', createdAt: 1, updatedAt: 1, messageCount: 0 })
    const sessionDetail = (id: string) => ({ ...sessionSummary(id), permissionMode: 'request_approval', kind: 'primary', messages: [] })
    const loadFailure = { loadError: { category: 'corrupt-messages', message: 'raw reason' } }

    function mockLoadSession(load: (sessionId: string) => unknown): void {
      vi.mocked(window.api.invoke).mockImplementation((channel: string, params: unknown) => {
        const p = params as { sessionId?: string } | undefined
        if (channel === 'load-session') return load(p?.sessionId ?? '')
        if (channel === 'run:get-snapshot') return Promise.resolve({ snapshot: null, waitingSessions: [] })
        return Promise.resolve(undefined)
      })
    }

    it('读不出会话时记为当前会话的 error；重试只读取当前会话并恢复 ready', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      let broken = true
      mockLoadSession(
        sessionId => Promise.resolve(broken
          ? loadFailure
          : { ...sessionDetail(sessionId), messages: [{ id: 'm1', sessionId, role: 'user', content: 'hello', timestamp: 1 }] })
      )
      useChatStore.setState({ currentSessionId: 'session-a', lastMessagesRevision: 0 })
      useChatStore.getState().syncFromWorkspace({ currentSessionId: 'session-a', availableSessions: [], messagesRevision: 1 })
      await vi.waitFor(() => {
        expect(useChatStore.getState().sessionHydration).toEqual({
          sessionId: 'session-a', status: 'error', error: '会话记录的消息文件已损坏'
        })
      })
      // 读取失败不伪装成空会话
      expect(useChatStore.getState().messages).toEqual([])

      await useChatStore.getState().retrySessionHydration()
      expect(useChatStore.getState().sessionHydration.status).toBe('error')
      broken = false
      await useChatStore.getState().retrySessionHydration()
      await vi.waitFor(() => {
        expect(useChatStore.getState().sessionHydration).toEqual({ sessionId: 'session-a', status: 'ready', error: null })
      })
      expect(useChatStore.getState().messages.map(message => message.id)).toEqual(['m1'])
    })

    it('失败后切到其他会话再切回：状态跟随当前会话，切回时重新读取', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      let broken = true
      mockLoadSession(sessionId => Promise.resolve(broken ? loadFailure : sessionDetail(sessionId)))
      useChatStore.setState({ currentSessionId: 'session-a', lastMessagesRevision: 0 })

      useChatStore.getState().syncFromWorkspace({ currentSessionId: 'session-a', availableSessions: [], messagesRevision: 1 })
      await vi.waitFor(() => {
        expect(useChatStore.getState().sessionHydration.status).toBe('error')
      })

      broken = false
      useChatStore.getState().syncFromWorkspace({ currentSessionId: 'session-b', availableSessions: [], messagesRevision: 2 })
      await vi.waitFor(() => {
        expect(useChatStore.getState().sessionHydration).toEqual({ sessionId: 'session-b', status: 'ready', error: null })
      })

      useChatStore.getState().syncFromWorkspace({ currentSessionId: 'session-a', availableSessions: [], messagesRevision: 3 })
      await vi.waitFor(() => {
        expect(useChatStore.getState().sessionHydration).toEqual({ sessionId: 'session-a', status: 'ready', error: null })
      })
      expect(useChatStore.getState().messages).toEqual([])
    })

    it('两个会话交错失败：旧会话迟到的失败不改写新会话的状态', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      let rejectA!: (reason: Error) => void
      const pendingA = new Promise((_resolve, reject) => { rejectA = reject })
      mockLoadSession(sessionId => sessionId === 'session-a' ? pendingA : Promise.resolve(sessionDetail(sessionId)))
      useChatStore.setState({ currentSessionId: 'session-a', lastMessagesRevision: 0 })

      useChatStore.getState().syncFromWorkspace({ currentSessionId: 'session-a', availableSessions: [], messagesRevision: 1 })
      useChatStore.getState().syncFromWorkspace({ currentSessionId: 'session-b', availableSessions: [], messagesRevision: 2 })
      await vi.waitFor(() => {
        expect(useChatStore.getState().sessionHydration).toEqual({ sessionId: 'session-b', status: 'ready', error: null })
      })

      rejectA(new Error('session-a read failed'))
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(useChatStore.getState().sessionHydration).toEqual({ sessionId: 'session-b', status: 'ready', error: null })
    })
  })
})
