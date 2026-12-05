import { beforeEach, describe, expect, it } from 'vitest'
import { resetChatStoreForTests, useChatStore } from '../../../src/renderer/stores/useChatStore'

const CHAT_STATE_KEYS = [
  'sessions', 'currentSessionId', 'messages', 'messageIndexById', 'lastMessagesRevision',
  'branchForkInProgress',
  'currentGeneratingMessageId', 'activeAgentSessionId', 'sendInFlight', 'sendRequestId', 'streamingToolArgs',
  'messageDiffs', 'loadingDiffs', 'loadingDiffPlaceholders',
  'recoveryState', 'hookErrors', 'rollbackErrors', 'hasMoreMessagesAbove',
  'isLoadingOlderMessages', 'oldestLoadedMessageId', 'suspendHeadTrim', 'olderMessagesError', 'liveTurn',
  'sessionHydration', 'retrySessionHydration',
  'loadSessions', 'selectSession', 'deleteSession', 'renameSession', 'setSessionPinned', 'createNewSession',
  'sendMessage', 'regenerateAssistant', 'switchBranch', 'editResend', 'acceptFile',
  'rejectFile', 'acceptAllFiles', 'rejectAllFiles', 'loadMessageDiffs', 'clearMessageDiffs',
  'loadOlderMessages', 'applyStreamDeltas',
  'handleMessageStart', 'handleAttemptFailed', 'handleUserSteering', 'handleCompactionStatus', 'handleThinkingDelta', 'handleTextDelta',
  'handleToolCallStart', 'handleToolCallDelta', 'handleToolCall', 'handleToolResult',
  'handleRunTerminal', 'handleRunActive', 'handleDiffUpdate', 'handleMessageEnd', 'handleError', 'handleRecoveryState',
  'handleHookError',
  'syncFromWorkspace'
] as const

describe('chat store shape baseline', () => {
  beforeEach(() => {
    resetChatStoreForTests()
  })

  it('ChatState 对外 key 集合保持固定', () => {
    const actual = Object.keys(useChatStore.getState()).sort()
    const expected = [...CHAT_STATE_KEYS].sort()
    expect(actual).toEqual(expected)
  })

  it('resetChatStoreForTests 恢复全部状态字段默认值', () => {
    useChatStore.setState({
      sessions: [{ id: 's1', workspaceRoot: 'w', mode: 'default', createdAt: 1, updatedAt: 1, messageCount: 1 }],
      currentSessionId: 's1',
      messages: [{ id: 'm1', sessionId: 's1', role: 'assistant', content: 'x', timestamp: 1, _revision: 0 }],
      messageIndexById: { m1: 0 },
      lastMessagesRevision: 99,
      branchForkInProgress: true,
      currentGeneratingMessageId: 'm1',
      activeAgentSessionId: 's1',
      sendInFlight: true,
      streamingToolArgs: { tc1: '{}' },
      messageDiffs: { m1: { diffs: [], reviews: {} } },
      loadingDiffs: new Set(['m1']),
      loadingDiffPlaceholders: { m1: [{ filePath: 'a.ts', status: 'modified' }] },
      recoveryState: { m1: 'recovering' },
      hookErrors: { m1: [{ hookEvent: 'tool_before' as const, error: 'err' }] },
      rollbackErrors: { m1: 'err' },
      hasMoreMessagesAbove: true,
      isLoadingOlderMessages: true,
      oldestLoadedMessageId: 'm1',
      suspendHeadTrim: true,
      liveTurn: { m1: { type: 'text', content: 'streaming' } }
    })

    const firstSet = useChatStore.getState().loadingDiffs
    resetChatStoreForTests()
    const state = useChatStore.getState()

    expect(state.sessions).toEqual([])
    expect(state.currentSessionId).toBeNull()
    expect(state.messages).toEqual([])
    expect(state.messageIndexById).toEqual({})
    expect(state.lastMessagesRevision).toBe(0)
    expect(state.branchForkInProgress).toBe(false)
    expect(state).not.toHaveProperty('isGenerating')
    expect(state.currentGeneratingMessageId).toBeNull()
    expect(state.activeAgentSessionId).toBeNull()
    expect(state.sendInFlight).toBe(false)
    expect(state.streamingToolArgs).toEqual({})
    expect(state.messageDiffs).toEqual({})
    expect(state.loadingDiffs.size).toBe(0)
    expect(state.loadingDiffPlaceholders).toEqual({})
    expect(state.recoveryState).toEqual({})
    expect(state.hookErrors).toEqual({})
    expect(state.rollbackErrors).toEqual({})
    expect(state.hasMoreMessagesAbove).toBe(false)
    expect(state.isLoadingOlderMessages).toBe(false)
    expect(state.oldestLoadedMessageId).toBeNull()
    expect(state.suspendHeadTrim).toBe(false)
    expect(state.olderMessagesError).toBeNull()
    expect(state.sessionHydration).toEqual({ sessionId: null, status: 'idle', error: null })
    expect(state.liveTurn).toEqual({})
    expect(state.loadingDiffs).not.toBe(firstSet)
  })
})
