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

  it('撤销后重发：全部文件撤销成功后才发送分支消息', async () => {
    seedMessages(2)
    useChatStore.setState({
      messageDiffs: {
        msg_1: {
          diffs: [{ filePath: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, hunks: [], currentDigest: 'dig-a' }],
          reviews: {}
        }
      }
    })
    mockInvoke.mockImplementation(async (channel: string) => {
      if (channel === 'reject-all-files') return { restored: ['src/a.ts'], failed: [] }
      if (channel === 'send-message') return { accepted: true }
      return undefined
    })

    const ok = await useChatStore.getState().editResend('sess-1', 'msg_0', '改写需求', { undoTurnMessageId: 'msg_1' })
    expect(ok).toBe(true)
    expect(mockInvoke).toHaveBeenNthCalledWith(1, 'reject-all-files', {
      sessionId: 'sess-1',
      messageId: 'msg_1',
      files: [{ filePath: 'src/a.ts', expectedDigest: 'dig-a' }]
    })
    expect(mockInvoke).toHaveBeenNthCalledWith(2, 'send-message', {
      sessionId: 'sess-1',
      branch: { kind: 'edit', messageId: 'msg_0' },
      content: '改写需求'
    })
  })

  it('撤销后重发：部分文件撤销失败时中止重发且不建分支，并准确报告已撤销与失败文件', async () => {
    seedMessages(2)
    useChatStore.setState({
      messageDiffs: {
        msg_1: {
          diffs: [
            { filePath: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, hunks: [], currentDigest: 'dig-a' },
            { filePath: 'src/b.ts', status: 'modified', additions: 1, deletions: 0, hunks: [], currentDigest: 'dig-b' }
          ],
          reviews: {}
        }
      }
    })
    mockInvoke.mockImplementation(async (channel: string) => {
      if (channel === 'reject-all-files') {
        return {
          restored: ['src/a.ts'],
          failed: [{ filePath: 'src/b.ts', error: '文件已被后续修改' }]
        }
      }
      if (channel === 'get-message-diffs') {
        return { diffs: [], reviews: {} }
      }
      if (channel === 'send-message') return { accepted: true }
      return undefined
    })

    const ok = await useChatStore.getState().editResend('sess-1', 'msg_0', '改写需求', { undoTurnMessageId: 'msg_1' })
    expect(ok).toBe(false)
    expect(mockInvoke.mock.calls.some(([ch]) => ch === 'send-message')).toBe(false)
    const err = useChatStore.getState().rollbackErrors.msg_0 ?? ''
    expect(err).toContain('已撤销：src/a.ts')
    expect(err).toContain('src/b.ts（文件已被后续修改）')
  })
})
