import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetChatStoreForTests,
  useChatStore
} from '../../../../../src/renderer/stores/useChatStore'
import {
  resetWorkspaceStoreForTests,
  useWorkspaceStore
} from '../../../../../src/renderer/stores/useWorkspaceStore'

const mockInvoke = vi.fn()

function seedMessages(count: number) {
  const messages = Array.from({ length: count }, (_, i) => ({
    id: `msg_${i}`,
    sessionId: 'sess-1',
    role: (i % 2 === 0 ? 'user' : 'assistant') as const,
    content: `c_${i}`,
    timestamp: i,
    _revision: 0
  }))
  useChatStore.setState({
    currentSessionId: 'sess-1',
    messages,
    messageIndexById: Object.fromEntries(messages.map((m, i) => [m.id, i]))
  })
  return messages
}

describe('branchSlice', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(async (channel: string) =>
      channel === 'send-message' ? { accepted: true } : undefined
    )
    resetChatStoreForTests()
    resetWorkspaceStoreForTests()
    useWorkspaceStore.setState({ currentProjectPath: '/tmp/project' })
    global.window = {
      ...global.window,
      api: {
        invoke: mockInvoke,
        on: vi.fn(() => () => {}),
        removeAllListeners: vi.fn()
      }
    } as unknown as Window & typeof globalThis
  })

  it('编辑被拒时保留完整对话，并允许继续重发', async () => {
    const messages = seedMessages(4)
    mockInvoke.mockResolvedValueOnce({
      accepted: false,
      rejection: { reason: 'not_found', skillName: 'missing', suggestions: [] }
    })
    const result = await useChatStore.getState().editResend('sess-1', 'msg_0', '/missing')
    expect(result).toBe(false)
    expect(useChatStore.getState().messages).toBe(messages)
    expect(useChatStore.getState().rollbackErrors.msg_0).toContain('/missing')
    expect(await useChatStore.getState().editResend('sess-1', 'msg_0', '新需求')).toBe(true)
    expect(useChatStore.getState().rollbackErrors.msg_0).toBeUndefined()
  })

  it('重新生成的迟到失败不能回滚已经切换到的新会话', async () => {
    seedMessages(4)
    let rejectOld!: (error: Error) => void
    mockInvoke.mockImplementation((channel: string, params?: { branch?: { kind: string }; sessionId?: string }) => {
      if (channel === 'send-message') return params?.branch?.kind === 'regenerate'
        ? new Promise((_resolve, reject) => { rejectOld = reject }) : new Promise(() => {})
      if (channel === 'run:get-snapshot') return Promise.resolve({ snapshot: null, waitingSessions: [] })
      if (channel === 'load-session') return Promise.resolve({ id: params?.sessionId, messages: [] })
      return Promise.resolve([])
    })
    const old = useChatStore.getState().regenerateAssistant('sess-1', 'msg_3')
    await vi.waitFor(() => expect(rejectOld).toBeTypeOf('function'))
    useChatStore.getState().syncFromWorkspace({
      currentSessionId: 'sess-2', availableSessions: [], messagesRevision: 1
    })
    await vi.waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('load-session', { sessionId: 'sess-2' }))
    await vi.waitFor(() => expect(useWorkspaceStore.getState().isSessionLoading).toBe(false))
    void useChatStore.getState().sendMessage('新会话输入')
    await vi.waitFor(() => expect(useChatStore.getState().sendInFlight).toBe(true))
    rejectOld(new Error('旧重生成失败'))
    await old
    expect(useChatStore.getState().messages.map(message => message.content)).toEqual(['新会话输入'])
    expect(useChatStore.getState().sendInFlight).toBe(true)
    expect(useChatStore.getState().rollbackErrors).toEqual({})
  })
})
