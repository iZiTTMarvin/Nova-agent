import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunSnapshot } from '../../../src/shared/run/types'
import { toRendererRunSnapshot } from '../../../src/shared/run/rendererProjection'
import { restoreTurnDraftMessage } from '../../../src/renderer/lib/focusedSessionRecovery'
import type { EvidenceReference } from '../../../src/shared/evidence'
import type { WorkspaceState } from '../../../src/shared/workspace/types'
import {
  resetWorkspaceDispatcherForTests,
  dispatchWorkspaceChange
} from '../../../src/renderer/stores/workspaceDispatcher'
import {
  resetChatStoreForTests,
  useChatStore
} from '../../../src/renderer/stores/useChatStore'
import { useRunStore, selectSessionIsRunning } from '../../../src/renderer/stores/useRunStore'
import { useWorkspaceStore } from '../../../src/renderer/stores/useWorkspaceStore'

const sessionId = 'session-A'
const messageId = 'assistant-A'

const runningSnapshot: RunSnapshot = {
  runId: 'run-A',
  kind: 'agent',
  workspaceId: '/test/project',
  sessionId,
  messageId,
  status: 'running',
  sequence: 4,
  pendingInteractions: [],
  currentAttempt: null,
  progress: null,
  lastHeartbeatAt: 4,
  createdAt: 1,
  updatedAt: 4,
  turnStartedAt: 2,
  turnDraft: {
    messageId,
    attemptId: 'attempt-A',
    blocks: [
      { type: 'text', content: '已恢复的草稿' },
      {
        type: 'tool',
        toolCallId: 'tool-A',
        toolName: 'read',
        arguments: { path: 'README.md' },
        status: 'success',
        result: '文件内容'
      }
    ],
    finalized: false,
    updatedAt: 3
  }
}

function workspaceState(
  id = sessionId,
  messagesRevision = 1
): WorkspaceState {
  return {
    currentProjectPath: '/test/project',
    currentSessionId: id,
    currentMode: 'default',
    availableSessions: [
      {
        id,
        workspaceRoot: '/test/project',
        mode: 'default',
        createdAt: 1,
        updatedAt: 2,
        messageCount: 1,
        title: 'A'
      }
    ],
    messagesRevision,
  }
}

function sessionDetail(messages: Array<Record<string, unknown>>) {
  return {
    id: sessionId,
    workspaceRoot: '/test/project',
    mode: 'default' as const,
    createdAt: 1,
    updatedAt: 2,
    messageCount: messages.length,
    messages
  }
}

const userMessage = {
  id: 'user-A',
  sessionId,
  role: 'user',
  content: '开始',
  timestamp: 1
}

describe('运行中会话切回恢复', () => {
  beforeEach(() => {
    resetChatStoreForTests()
    resetWorkspaceDispatcherForTests()
    useRunStore.getState().resetForTests()
  })

  it('展示快照兼容无效证据并恢复合法证据与工具步骤', () => {
    const evidence: EvidenceReference = {
      kind: 'artifact', artifactId: 'abcdef123456', mimeType: 'text/plain',
      sourceTool: 'bash', description: '构建日志', bytes: 32
    }
    const tool = {
      type: 'tool' as const, toolCallId: 'evidence', toolName: 'present_evidence',
      arguments: {}, status: 'success' as const, responseStep: 3,
      evidence: [evidence, { ...evidence, artifactId: 'invalid' }],
      delivery: { version: 1 as const, kind: 'archive' as const, bodySha256: 'deadbeef', placeholder: '仅供模型' },
      artifactId: 'abcdef123456', resultImages: [], subagentNotificationIds: ['internal']
    }
    const projected = toRendererRunSnapshot({
      ...runningSnapshot,
      turnDraft: { ...runningSnapshot.turnDraft!, blocks: [tool] }
    })!
    const display = projected.turnDraft?.blocks[0]
    const restored = restoreTurnDraftMessage(sessionId, projected)?.blocks?.[0]
    for (const block of [restored, display]) {
      expect(block).toMatchObject({ evidence: [evidence], responseStep: 3, artifactId: tool.artifactId })
      expect(block).not.toHaveProperty('resultImages')
      expect(block).not.toHaveProperty('subagentNotificationIds')
      expect(block).not.toHaveProperty('delivery')
    }
  })

  it('切换到空工作区会结束加载，迟到水合不会重新挂起 spinner', async () => {
    useWorkspaceStore.getState().setSessionLoading(true)
    const state = workspaceState(sessionId, 1)
    dispatchWorkspaceChange({ ...state, currentSessionId: null, availableSessions: [] })
    await vi.waitFor(() => expect(useWorkspaceStore.getState().isSessionLoading).toBe(false))
    expect(useChatStore.getState().currentSessionId).toBeNull()
  })

  it('切回运行中会话时用 turnDraft 恢复 assistant 消息', async () => {
    global.window = {
      ...global.window,
      api: {
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'run:get-snapshot') {
            return { snapshot: runningSnapshot, waitingSessions: [] }
          }
          if (channel === 'load-session') {
            return sessionDetail([userMessage])
          }
          if (channel === 'run:list-waiting') return []
          return undefined
        }),
        on: vi.fn(),
        removeAllListeners: vi.fn()
      }
    } as unknown as Window & typeof globalThis

    dispatchWorkspaceChange(workspaceState())

    await vi.waitFor(() => {
      const state = useChatStore.getState()
      expect(selectSessionIsRunning(useRunStore.getState(), sessionId)).toBe(true)
      expect(state.currentGeneratingMessageId).toBe(messageId)
      expect(state.messages.map(message => message.id)).toEqual(['user-A', messageId])
      expect(state.messages[1]?.content).toBe('已恢复的草稿')
      expect(state.messages[1]?.toolCalls?.[0]).toMatchObject({
        id: 'tool-A',
        name: 'read',
        status: 'success',
        result: '文件内容'
      })
    })
  })

  it('未绑定消息的 queued 快照只恢复 busy，不创建空 assistant 行', async () => {
    const queued: RunSnapshot = { ...runningSnapshot, sequence: 1, status: 'queued', messageId: '', turnDraft: null }
    global.window = {
      ...global.window,
      api: {
        invoke: vi.fn(async (channel: string) => channel === 'run:get-snapshot'
          ? { snapshot: queued, waitingSessions: [] }
          : channel === 'load-session' ? sessionDetail([userMessage]) : []),
        on: vi.fn(), removeAllListeners: vi.fn()
      }
    } as unknown as Window & typeof globalThis
    dispatchWorkspaceChange(workspaceState())
    await vi.waitFor(() => expect(useChatStore.getState().messages.map(message => message.id)).toEqual(['user-A']))
    expect(selectSessionIsRunning(useRunStore.getState(), sessionId)).toBe(true)
    useRunStore.getState().handleSnapshotEvent(runningSnapshot, { sequence: 4, type: 'message_bound', at: 4 })
    useChatStore.getState().handleMessageStart(messageId)
    expect(useChatStore.getState().messages.map(message => message.id)).toEqual(['user-A', messageId])
  })

  it('同会话并发二次 pull 不得让水合丢失运行态', async () => {
    let releaseSnapshot!: () => void
    const snapshotGate = new Promise<void>(resolve => {
      releaseSnapshot = resolve
    })
    let getSnapshotCalls = 0

    global.window = {
      ...global.window,
      api: {
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'run:get-snapshot') {
            getSnapshotCalls += 1
            await snapshotGate
            return { snapshot: runningSnapshot, waitingSessions: [] }
          }
          if (channel === 'load-session') {
            return sessionDetail([userMessage])
          }
          if (channel === 'run:list-waiting') return []
          return undefined
        }),
        on: vi.fn(),
        removeAllListeners: vi.fn()
      }
    } as unknown as Window & typeof globalThis

    dispatchWorkspaceChange(workspaceState())
    const extraPull = useRunStore.getState().pullSnapshot(sessionId)
    // 并发二次 pull 仍合并为同一次 IPC
    expect(getSnapshotCalls).toBe(1)

    releaseSnapshot()
    await extraPull

    await vi.waitFor(() => {
      expect(selectSessionIsRunning(useRunStore.getState(), sessionId)).toBe(true)
      expect(useChatStore.getState().currentGeneratingMessageId).toBe(messageId)
    })
    expect(getSnapshotCalls).toBe(1)
  })

  it('错过 message_start 时首个 delta 自动创建 assistant 消息壳（文本进活跃回合）', () => {
    useChatStore.setState({
      currentSessionId: sessionId,
      messages: [userMessage],
      messageIndexById: { 'user-A': 0 },
      currentGeneratingMessageId: messageId
    })

    useChatStore.getState().applyStreamDeltas([
      { kind: 'text', messageId, delta: '继续输出' }
    ])

    const state = useChatStore.getState()
    const assistant = state.messages.find(message => message.id === messageId)
    // 消息壳被自动补建；流式文本进入活跃回合（messages 内容仍为空）
    expect(assistant).toMatchObject({
      id: messageId,
      sessionId,
      role: 'assistant'
    })
    expect(assistant?.content).toBe('')
    expect(state.liveTurn[messageId]).toEqual({ type: 'text', content: '继续输出' })
  })

  it('迟到的 load-session 不能覆盖切回后已经收到的实时内容', async () => {
    let resolveLoad!: (value: ReturnType<typeof sessionDetail>) => void
    const delayedLoad = new Promise<ReturnType<typeof sessionDetail>>(resolve => {
      resolveLoad = resolve
    })

    global.window = {
      ...global.window,
      api: {
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'run:get-snapshot') {
            return { snapshot: runningSnapshot, waitingSessions: [] }
          }
          if (channel === 'load-session') return delayedLoad
          if (channel === 'run:list-waiting') return []
          return undefined
        }),
        on: vi.fn(),
        removeAllListeners: vi.fn()
      }
    } as unknown as Window & typeof globalThis

    dispatchWorkspaceChange(workspaceState())
    useChatStore.getState().handleMessageStart(messageId)
    useChatStore.getState().applyStreamDeltas([
      { kind: 'text', messageId, delta: '实时内容' }
    ])
    resolveLoad(sessionDetail([userMessage]))

    await vi.waitFor(() => {
      const assistant = useChatStore.getState().messages.find(message => message.id === messageId)
      expect(assistant?.content).toBe('实时内容')
    })
  })

  it('message_end 后用持久化终态替换不完整的实时消息', async () => {
    const finalizedAssistant = {
      id: messageId,
      sessionId,
      role: 'assistant',
      content: '完整终态',
      timestamp: 3,
      blocks: [{ type: 'text', content: '完整终态' }]
    }
    global.window = {
      ...global.window,
      api: {
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'load-session') {
            return sessionDetail([userMessage, finalizedAssistant])
          }
          if (channel === 'get-message-diffs') return { diffs: [], reviews: {} }
          return undefined
        }),
        on: vi.fn(),
        removeAllListeners: vi.fn()
      }
    } as unknown as Window & typeof globalThis

    useChatStore.setState({
      currentSessionId: sessionId,
      sessions: workspaceState().availableSessions,
      messages: [
        userMessage,
        {
          id: messageId,
          sessionId,
          role: 'assistant',
          content: '后半段',
          timestamp: 2,
          blocks: [{ type: 'text', content: '后半段' }],
          _revision: 0
        }
      ],
      messageIndexById: { 'user-A': 0, [messageId]: 1 },
      currentGeneratingMessageId: messageId
    })

    await useChatStore.getState().handleMessageEnd(messageId)

    expect(useChatStore.getState().messages.find(message => message.id === messageId)?.content)
      .toBe('完整终态')
  })

  it('同会话切分支时不保留旧 active path 的消息', async () => {
    const branchMessage = {
      id: 'branch-user',
      sessionId,
      role: 'user',
      content: '新分支',
      timestamp: 4
    }
    global.window = {
      ...global.window,
      api: {
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'run:get-snapshot') {
            return { snapshot: null, waitingSessions: [] }
          }
          if (channel === 'load-session') {
            return sessionDetail([branchMessage])
          }
          return undefined
        }),
        on: vi.fn(),
        removeAllListeners: vi.fn()
      }
    } as unknown as Window & typeof globalThis

    useChatStore.setState({
      currentSessionId: sessionId,
      lastMessagesRevision: 1,
      messages: [userMessage],
      messageIndexById: { 'user-A': 0 }
    })

    useChatStore.getState().syncFromWorkspace(workspaceState(sessionId, 2))

    await vi.waitFor(() => {
      expect(useChatStore.getState().messages.map(message => message.id)).toEqual(['branch-user'])
    })
  })

  it('快速切换后迟到的旧会话加载结果不能覆盖当前会话', async () => {
    const otherSessionId = 'session-B'
    const otherMessage = {
      id: 'user-B',
      sessionId: otherSessionId,
      role: 'user',
      content: 'B 会话',
      timestamp: 5
    }
    let resolveFirstLoad!: (value: ReturnType<typeof sessionDetail>) => void
    const firstLoad = new Promise<ReturnType<typeof sessionDetail>>(resolve => {
      resolveFirstLoad = resolve
    })

    global.window = {
      ...global.window,
      api: {
        invoke: vi.fn(async (channel: string, payload?: { sessionId?: string }) => {
          if (channel === 'run:get-snapshot') {
            return { snapshot: null, waitingSessions: [] }
          }
          if (channel === 'load-session' && payload?.sessionId === sessionId) {
            return firstLoad
          }
          if (channel === 'load-session' && payload?.sessionId === otherSessionId) {
            return {
              ...sessionDetail([otherMessage]),
              id: otherSessionId
            }
          }
          return undefined
        }),
        on: vi.fn(),
        removeAllListeners: vi.fn()
      }
    } as unknown as Window & typeof globalThis

    dispatchWorkspaceChange(workspaceState(sessionId, 1))
    await vi.waitFor(() => {
      expect(useRunStore.getState().selectedSessionId).toBe(sessionId)
    })
    dispatchWorkspaceChange(workspaceState(otherSessionId, 1))

    await vi.waitFor(() => {
      expect(useChatStore.getState().messages.map(message => message.id)).toEqual(['user-B'])
    })
    resolveFirstLoad(sessionDetail([userMessage]))
    await Promise.resolve()

    expect(useChatStore.getState().currentSessionId).toBe(otherSessionId)
    expect(useChatStore.getState().messages.map(message => message.id)).toEqual(['user-B'])
  })
})
