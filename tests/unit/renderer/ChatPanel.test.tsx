// @vitest-environment jsdom

import React from 'react'
import { makeRunSnapshot, publishRunSnapshot } from './runSnapshotFixture'
import { act, renderDom } from './renderDom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatPanel } from '../../../src/renderer/features/chat/ChatPanel'
import { useChatStore, resetChatStoreForTests } from '../../../src/renderer/stores/useChatStore'
import { useSkillsStore } from '../../../src/renderer/features/skills/store'
import {
  resetSettingsStoreForTests,
  useSettingsStore
} from '../../../src/renderer/stores/useSettingsStore'
import { useAgentStore, resetAgentStoreForTests } from '../../../src/renderer/stores/useAgentStore'
import { useRunStore, selectSessionIsRunning } from '../../../src/renderer/stores/useRunStore'
import { useWorkspaceStore } from '../../../src/renderer/stores/useWorkspaceStore'
import { resetLayoutStoreForTests, useLayoutStore } from '../../../src/renderer/stores/useLayoutStore'
import type { ExtendedMessage } from '../../../src/renderer/stores/types'

/**
 * ChatPanel 接线测试。
 *
 * MessageItem 侧 isPausedForInput 全部就绪，但 ChatPanel 渲染时漏传 →
 * 等待用户决策期间会暂停流式动画。本文件通过 mock
 * MessageItem 捕获其实际收到的 props，断言 pendingAskQuestion / pendingPermissionRequest
 * 真值性正确流向 isPausedForInput。
 *
 * 这是 MessageItem.test.ts 与实际渲染之间的
 * 关键衔接测试，三者互补。
 */

// ── mock 掉 ChatPanel 的重量级子组件与图标，避免真实渲染 + 减少耦合 ──
const messageItemPropsByRender: { isPausedForInput?: boolean; msgId?: string }[] = []
vi.mock('../../../src/renderer/features/chat/MessageItem', () => ({
  MessageItem: (props: any) => {
    messageItemPropsByRender.push({ isPausedForInput: props.isPausedForInput, msgId: props.msg?.id })
    return null
  }
}))

vi.mock('../../../src/renderer/features/mode-switch/ModeSwitch', () => ({
  ModeSwitch: () => null
}))
vi.mock('../../../src/renderer/features/chat/model-selector', () => ({ ModelSelector: () => null }))
vi.mock('../../../src/renderer/features/chat/ContextIndicator', () => ({ ContextIndicator: () => null }))
vi.mock('../../../src/renderer/features/composer-context/ComposerContextBar', () => ({ ComposerContextBar: () => null }))
vi.mock('../../../src/renderer/components/ImagePreviewBar', () => ({ ImagePreviewBar: () => null }))
vi.mock('../../../src/renderer/features/ask/AskQuestionPanel', () => ({ AskQuestionPanel: () => null }))
vi.mock('../../../src/renderer/features/chat/RecoveryBanner', () => ({ RecoveryBanner: () => null }))
vi.mock('../../../src/renderer/components/ImagePreviewDialog', () => ({ ImagePreviewDialog: () => null }))
vi.mock('../../../src/renderer/components/Icons', () => ({
  SendIcon: () => null,
  StopIcon: () => null,
  NovaLogo: () => null,
  ImageIcon: () => null,
  ChevronIcon: () => null,
  CopyIcon: () => null,
  ShieldIcon: () => null,
  CheckSmallIcon: () => null
}))
vi.mock('framer-motion', () => import('./_framerMotionMock'))

function defaultInvokeMock(channel: string): unknown {
  if (channel === 'input-queue:command') return Promise.resolve({ kind: 'view', view: { sessionId: 'sess_1', items: [], paused: null } })
  if (channel === 'input-queue:submit') return Promise.resolve({ kind: 'queued' })
  if (channel === 'send-message') return { accepted: true }
  if (channel === 'settings:get') return { pilotEntryGuideDismissed: true }
  return undefined
}

const mockInvoke = vi.fn()

function makeAssistantMessage(id: string): ExtendedMessage {
  return {
    id,
    sessionId: 'sess_1',
    role: 'assistant',
    content: 'hi',
    timestamp: 0,
    _revision: 0
  }
}

// 阅读宽度手柄用 ResizeObserver 跟随容器宽度；jsdom 未实现，渲染 ChatPanel 的用例都要它
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

describe('ChatPanel → MessageItem isPausedForInput 接线', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    messageItemPropsByRender.length = 0

    resetChatStoreForTests()
    useRunStore.getState().resetForTests()
    resetSettingsStoreForTests()
    resetAgentStoreForTests()

    mockInvoke.mockImplementation(defaultInvokeMock)
    Object.assign(window, {
      api: { invoke: mockInvoke, on: vi.fn(() => () => {}), removeAllListeners: vi.fn() },
      nova: {
        skill: {
          onChange: vi.fn(() => () => {}),
          list: vi.fn(() =>
            Promise.resolve({ skills: [], loading: false, error: null, refreshedAt: null, diagnostics: [] })
          ),
          reload: vi.fn(() => Promise.resolve({ count: 0, errors: [] }))
        }
      }
    })

    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('无 pending askQuestion 时，MessageItem 收到 isPausedForInput=false', () => {
    act(() => {
      useChatStore.setState({
        currentSessionId: 'sess_1',
        messages: [makeAssistantMessage('msg_1')]
      })
      useAgentStore.setState({ pendingAskQuestion: null })
    })

    const renderer = renderDom(React.createElement(ChatPanel))
    renderer.unmount()

    const captured = messageItemPropsByRender.find(p => p.msgId === 'msg_1')
    expect(captured).toBeDefined()
    expect(captured!.isPausedForInput).toBe(false)
  })

  it('记忆提示仅使用当前会话计数，打开设置；关闭后切换回来不重复，opt-out 隐藏', () => {
    const session = { id: 'sess_1', kind: 'primary' as const, mode: 'default' as const, permissionMode: 'auto' as const,
      workspaceRoot: '/workspace', createdAt: 1, updatedAt: 1, messageCount: 1,
      memorySnapshot: { capturedAt: 1, globalCoreCount: 2, projectCoreCount: 3, omittedCoreCount: 1 } }
    act(() => { useWorkspaceStore.setState({ isSessionLoading: false }); useChatStore.setState({ currentSessionId: session.id, sessions: [session], messages: [makeAssistantMessage('m1')] }) })
    const renderer = renderDom(React.createElement(ChatPanel))
    const notice = Array.from(renderer.container.querySelectorAll('button')).find(button => button.textContent === '已加载 5 条记忆')
    expect(notice).toBeDefined()
    act(() => notice!.click())
    expect(useSettingsStore.getState().isConfigModalOpen).toBe(true)
    expect(sessionStorage.getItem('nova-settings-nav')).toBe('memory')
    act(() => renderer.container.querySelector<HTMLButtonElement>('[aria-label="关闭记忆提示"]')!.click())
    expect(renderer.container.textContent).not.toContain('已加载 5 条记忆')
    act(() => useChatStore.setState({ currentSessionId: 'other' }))
    act(() => useChatStore.setState({ currentSessionId: session.id }))
    expect(renderer.container.textContent).not.toContain('已加载 5 条记忆')
    act(() => useChatStore.setState({ sessions: [{ ...session, memoryOptOut: true, memorySnapshot: { ...session.memorySnapshot, capturedAt: 2 } }] }))
    expect(renderer.container.textContent).not.toContain('已加载 5 条记忆')
    renderer.unmount()
  })

  it('有 pending askQuestion 时（面板开着等回答），只有当前生成消息收到 isPausedForInput=true', () => {
    act(() => {
      useChatStore.setState({currentSessionId: 'sess_1',
currentGeneratingMessageId: 'msg_2',
messages: [makeAssistantMessage('msg_1'), makeAssistantMessage('msg_2')]})
      publishRunSnapshot(makeRunSnapshot({ sessionId: 'sess_1', messageId: 'msg_2' }))
    })

    const renderer = renderDom(React.createElement(ChatPanel))

    // 切到 askQuestion 面板打开，触发 ChatPanel 重渲染
    act(() => {
      useAgentStore.setState({
        pendingAskQuestion: {
          requestId: 'req_1',
          questions: [
            { question: '选哪个？', options: [{ label: 'A' }] }
          ]
        }
      })
    })
    renderer.unmount()

    // 取面板打开后最近一次渲染：历史消息不暂停，当前生成消息才暂停。
    const historical = messageItemPropsByRender.filter(p => p.msgId === 'msg_1').pop()
    const current = messageItemPropsByRender.filter(p => p.msgId === 'msg_2').pop()
    expect(historical).toBeDefined()
    expect(historical!.isPausedForInput).toBe(false)
    expect(current).toBeDefined()
    expect(current!.isPausedForInput).toBe(true)
  })

  it('有 pending bash 权限请求时，只有权限所属消息收到 isPausedForInput=true', () => {
    act(() => {
      useChatStore.setState({currentSessionId: 'sess_1',
currentGeneratingMessageId: 'msg_2',
messages: [makeAssistantMessage('msg_1'), makeAssistantMessage('msg_2')]})
      publishRunSnapshot(makeRunSnapshot({ sessionId: 'sess_1', messageId: 'msg_2' }))
    })

    const renderer = renderDom(React.createElement(ChatPanel))

    act(() => {
      useAgentStore.setState({
        pendingPermissionRequest: {
          messageId: 'msg_2',
          requestId: 'perm_1',
          toolName: 'bash',
          args: { command: 'npm test' },
          riskLevel: 'low',
          reason: '命令执行需要确认',
          toolCallIds: ['tool_1']
        }
      })
    })
    renderer.unmount()

    const historical = messageItemPropsByRender.filter(p => p.msgId === 'msg_1').pop()
    const current = messageItemPropsByRender.filter(p => p.msgId === 'msg_2').pop()
    expect(historical).toBeDefined()
    expect(historical!.isPausedForInput).toBe(false)
    expect(current).toBeDefined()
    expect(current!.isPausedForInput).toBe(true)
  })
})

/**
 * 自动滚动轮询接线回归测试。
 *
 * 回归对象：askQuestion 答完（pendingAskQuestion 由 true→false）后，500ms 流式滚动
 * 轮询必须重新启动。历史 bug 是「创建 poller 的 effect 依赖含 pendingAskQuestion，但
 * 启动 poller 的 effect 只依赖 isGenerating」——答完时 poller 被重建成停止态却不再 start，
 * 轮询永久失效（bash 撑高列表不再跟随底部）。
 *
 * jsdom 不提供可布局的滚动尺寸；这里给真实滚动容器注入可控尺寸与 scrollTo，
 * 再用假定时器驱动 setInterval。
 */
describe('ChatPanel → 自动滚动轮询在 askQuestion 答完后重启', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    messageItemPropsByRender.length = 0
    resetChatStoreForTests()
    useRunStore.getState().resetForTests()
    resetSettingsStoreForTests()
    resetAgentStoreForTests()
    mockInvoke.mockImplementation(defaultInvokeMock)
    Object.assign(window, {
      api: { invoke: mockInvoke, on: vi.fn(() => () => {}), removeAllListeners: vi.fn() },
      nova: { skill: { onChange: vi.fn(() => () => {}), list: vi.fn(() => Promise.resolve({ skills: [], loading: false, error: null, refreshedAt: null, diagnostics: [] })), reload: vi.fn(() => Promise.resolve({ count: 0, errors: [] })) } }
    })
    // rAF 桩成不回调，隔离出 setInterval 轮询路径
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('pendingAskQuestion true→false 后，500ms 轮询仍会滚到底部', () => {
    const scrollTo = vi.fn()
    // 所有宿主节点共用同一个假节点：提供 scrollTo + 距底部 > 阈值，保证轮询有滚动动机
    const nodeMock = { scrollTo, scrollHeight: 2000, scrollTop: 0, clientHeight: 400 }

    act(() => {
      useChatStore.setState({currentSessionId: 'sess_1',
currentGeneratingMessageId: 'msg_2',
messages: [makeAssistantMessage('msg_2')]})
      publishRunSnapshot(makeRunSnapshot({ sessionId: 'sess_1', messageId: 'msg_2' }))
      useAgentStore.setState({ pendingAskQuestion: null })
    })

    const renderer = renderDom(React.createElement(ChatPanel))
    const scrollContainer = renderer.container.querySelector<HTMLElement>('.chat-messages')
    expect(scrollContainer).not.toBeNull()
    if (scrollContainer) {
      Object.defineProperties(scrollContainer, {
        scrollHeight: { configurable: true, value: nodeMock.scrollHeight },
        clientHeight: { configurable: true, value: nodeMock.clientHeight },
        scrollTop: {
          configurable: true,
          get: () => nodeMock.scrollTop,
          set: (value: number) => { nodeMock.scrollTop = value }
        }
      })
      Object.defineProperty(scrollContainer, 'scrollTo', {
        configurable: true,
        value: scrollTo
      })
    }

    // 1) 弹出 askQuestion（暂停轮询）
    act(() => {
      useAgentStore.setState({
        pendingAskQuestion: {
          requestId: 'req_1',
          questions: [{ question: '继续？', options: [{ label: 'A' }] }]
        }
      })
    })

    // 2) 答完 askQuestion（恢复）——此处是回归点：轮询应被重新启动
    act(() => {
      useAgentStore.setState({ pendingAskQuestion: null })
    })

    // 清掉挂载/恢复瞬间的滚动，只观察后续轮询
    scrollTo.mockClear()

    // 3) 推进一个轮询周期
    act(() => {
      vi.advanceTimersByTime(600)
    })

    expect(scrollTo).toHaveBeenCalled()

    renderer.unmount()
  })
})

describe('ChatPanel → 流尾状态指示器接线', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetChatStoreForTests()
    useRunStore.getState().resetForTests()
    resetSettingsStoreForTests()
    resetAgentStoreForTests()
    mockInvoke.mockImplementation(defaultInvokeMock)
    Object.assign(window, {
      api: { invoke: mockInvoke, on: vi.fn(() => () => {}), removeAllListeners: vi.fn() },
      nova: { skill: { onChange: vi.fn(() => () => {}), list: vi.fn(() => Promise.resolve({ skills: [], loading: false, error: null, refreshedAt: null, diagnostics: [] })), reload: vi.fn(() => Promise.resolve({ count: 0, errors: [] })) } }
    })
  })

  it('isGenerating=true 且无暂停时，在消息流尾部渲染状态指示器', () => {
    act(() => {
      useChatStore.setState({currentSessionId: 'sess_1',
currentGeneratingMessageId: 'msg_1',
messages: [makeAssistantMessage('msg_1')]})
      publishRunSnapshot(makeRunSnapshot({ sessionId: 'sess_1', messageId: 'msg_1' }))
    })

    const renderer = renderDom(React.createElement(ChatPanel))
    const tailStatus = renderer.container.querySelector('.chat-messages__tail-status')
    expect(tailStatus).not.toBeNull()
    expect(tailStatus?.querySelector('.assistant-pending')).not.toBeNull()

    renderer.unmount()
  })

  it('isPausedForUserInput=true 时，流尾状态指示器不渲染', () => {
    act(() => {
      useChatStore.setState({currentSessionId: 'sess_1',
currentGeneratingMessageId: 'msg_1',
messages: [makeAssistantMessage('msg_1')]})
      publishRunSnapshot(makeRunSnapshot({ sessionId: 'sess_1', messageId: 'msg_1' }))
      useAgentStore.setState({
        pendingAskQuestion: {
          requestId: 'req_1',
          questions: [{ question: '请选择', options: [{ label: 'A' }] }]
        }
      })
    })

    const renderer = renderDom(React.createElement(ChatPanel))
    const tailStatus = renderer.container.querySelector('.chat-messages__tail-status')
    expect(tailStatus).toBeNull()

    renderer.unmount()
  })

  it('isGenerating=false 时，流尾状态指示器不渲染', () => {
    act(() => {
      useChatStore.setState({currentSessionId: 'sess_1',
currentGeneratingMessageId: null,
messages: [makeAssistantMessage('msg_1')]})
    })

    const renderer = renderDom(React.createElement(ChatPanel))
    const tailStatus = renderer.container.querySelector('.chat-messages__tail-status')
    expect(tailStatus).toBeNull()

    renderer.unmount()
  })
})

/**
 * 取消/中断状态归属会话的视图回归。
 *
 * 回归对象：useRunStore 的 cancelling 是全局字段，A 会话停止后
 * 切到 B，A 的终态 snapshot 不再确认取消 → B 的停止按钮被 A 的取消态禁用、
 * 8 秒后误显示「强制终止」；异常提示也必须按当前会话隔离。
 */
describe('ChatPanel → 取消/中断状态归属会话', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    messageItemPropsByRender.length = 0
    resetChatStoreForTests()
    useRunStore.getState().resetForTests()
    resetSettingsStoreForTests()
    resetAgentStoreForTests()
    useRunStore.getState().resetForTests()
    mockInvoke.mockImplementation(defaultInvokeMock)
    Object.assign(window, {
      api: { invoke: mockInvoke, on: vi.fn(() => () => {}), removeAllListeners: vi.fn() },
      nova: { skill: { onChange: vi.fn(() => () => {}), list: vi.fn(() => Promise.resolve({ skills: [], loading: false, error: null, refreshedAt: null, diagnostics: [] })), reload: vi.fn(() => Promise.resolve({ count: 0, errors: [] })) } }
    })
  })

  function primarySession(id: string) {
    return {
      id,
      kind: 'primary' as const,
      workspaceRoot: '/ws',
      mode: 'default' as const,
      permissionMode: 'request_approval' as const,
      createdAt: 1,
      updatedAt: 1,
      messageCount: 0,
      title: id,
      pinned: false
    }
  }

  it('A 会话的取消态不呈现到 B：停止按钮与「强制终止」横幅都不出现', () => {
    act(() => {
      useChatStore.setState({currentSessionId: 'sessB',
sessions: [primarySession('sessB')]})
      useRunStore.setState({
        cancelling: true,
        cancellingSessionId: 'sessA',
        cancelGraceExceeded: true,
        forceTerminateRunId: 'runA'
      })
    })

    const renderer = renderDom(React.createElement(ChatPanel))
    expect(renderer.container.querySelector('[aria-label="正在停止"]')).toBeNull()
    expect(renderer.container.textContent ?? '').not.toContain('部分任务未退出')
    // B 的发送按钮保持正常
    expect(renderer.container.querySelector('[aria-label="发送"]')).not.toBeNull()
    renderer.unmount()
  })

  it('取消归属当前会话时停止按钮呈现，grace 前禁用', () => {
    act(() => {
      useChatStore.setState({currentSessionId: 'sessA',
sessions: [primarySession('sessA')]})
      publishRunSnapshot(makeRunSnapshot({ sessionId: 'sessA', messageId: 'msg_1' }))
      useRunStore.setState({
        cancelling: true,
        cancellingSessionId: 'sessA',
        cancelGraceExceeded: false
      })
    })

    const renderer = renderDom(React.createElement(ChatPanel))
    const stop = renderer.container.querySelector<HTMLButtonElement>('[aria-label="正在停止"]')
    expect(stop).not.toBeNull()
    expect(stop?.disabled).toBe(true)
    renderer.unmount()
  })

  it('继续按钮只读取当前会话激活路径的轮次', () => {
    Object.defineProperty(window.HTMLElement.prototype, 'scrollTo', {
      configurable: true, value: vi.fn()
    })
    const active = makeRunSnapshot({ sessionId: 'sessA', messageId: 'msgA', status: 'interrupted' })
    const sibling = makeRunSnapshot({
      runId: 'sibling', sessionId: 'sessA', messageId: 'msgB', status: 'completed', createdAt: active.createdAt + 1
    })
    useRunStore.setState({ snapshotsByRunId: { [active.runId]: active, [sibling.runId]: sibling } })
    useChatStore.setState({
      currentSessionId: 'sessA',
      sessions: [primarySession('sessA')],
      messages: [makeAssistantMessage('msgA')]
    })
    const renderer = renderDom(React.createElement(ChatPanel))
    const resume = () => renderer.container.querySelector('[aria-label="继续执行"]')
    expect(resume()).not.toBeNull()
    act(() => useChatStore.setState({ messages: [makeAssistantMessage('msgB')] }))
    expect(resume()).toBeNull()
    renderer.unmount()
  })

  it('切换会话时权限盾牌跟随会话属性，不沿用上一会话状态', () => {
    const sessionA = primarySession('sessA')
    const sessionB = { ...primarySession('sessB'), permissionMode: 'auto' as const }
    act(() => {
      useChatStore.setState({
        currentSessionId: 'sessA',
        sessions: [sessionA, sessionB]
      })
    })

    const renderer = renderDom(React.createElement(ChatPanel))
    expect(renderer.container.querySelector('[aria-haspopup="menu"]')?.textContent)
      .toContain('请求批准')

    act(() => {
      useChatStore.setState({ currentSessionId: 'sessB' })
    })
    expect(renderer.container.querySelector('[aria-haspopup="menu"]')?.textContent)
      .toContain('自动')
    renderer.unmount()
  })

  it('存在 pending 权限请求时禁用盾牌，领航仍使用同一权限入口', async () => {
    const session = primarySession('sessA')
    act(() => {
      useChatStore.setState({ currentSessionId: session.id, sessions: [session] })
      useAgentStore.setState({
        pendingPermissionRequest: {
          messageId: 'msg_1',
          requestId: 'perm_1',
          toolName: 'bash',
          args: { command: 'npm test' },
          riskLevel: 'low',
          reason: '需要确认',
          toolCallIds: ['tool_1']
        }
      })
    })

    const renderer = renderDom(React.createElement(ChatPanel))
    await act(async () => { await Promise.resolve() })
    expect(renderer.container.querySelector('[aria-haspopup="menu"][aria-disabled="true"]'))
      .not.toBeNull()

    await act(async () => {
      useAgentStore.setState({ pendingPermissionRequest: null })
      useSettingsStore.setState({ currentMode: 'pilot' })
      useChatStore.setState({
        sessions: [{ ...session, mode: 'pilot' }]
      })
      await Promise.resolve()
    })
    expect(renderer.container.querySelector('[aria-label="请求批准"]')).not.toBeNull()
    expect(renderer.container.textContent).not.toContain('全自动')
    renderer.unmount()
  })
})

/**
 * 发送被守卫拒绝时草稿保留。
 *
 * 回归对象：handleSend 曾无条件 setInputVal('')——sendMessage 返回 false（分叉准备窗口、
 * 缺工作区等）时用户输入凭空消失。Astryx ChatComposerInput 的 onSubmit 会无条件清空
 * 编辑器，因此发送必须挂在产品层 onKeyDown/按钮路径，拒绝后不得触碰 inputVal。
 */
describe('ChatPanel → sendMessage 拒绝时草稿与附件保留', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    messageItemPropsByRender.length = 0
    resetChatStoreForTests()
    useRunStore.getState().resetForTests()
    resetSettingsStoreForTests()
    resetAgentStoreForTests()
    useSkillsStore.setState({ skills: [], loading: false, error: null, diagnostics: [] })
    useRunStore.getState().resetForTests()
    mockInvoke.mockImplementation(defaultInvokeMock)
    Object.assign(window, {
      api: { invoke: mockInvoke, on: vi.fn(() => () => {}), removeAllListeners: vi.fn() },
      nova: { skill: { onChange: vi.fn(() => () => {}), list: vi.fn(() => Promise.resolve({ skills: [], loading: false, error: null, refreshedAt: null, diagnostics: [] })), reload: vi.fn(() => Promise.resolve({ count: 0, errors: [] })) } }
    })
    // jsdom 未实现 scrollTo；发送成功追加消息会触发自动滚动 effect
    Object.defineProperty(window.HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      writable: true,
      value: vi.fn()
    })
    act(() => {
      useSettingsStore.setState({
        // 最小可用模型配置：让 handleSend 越过「未配置模型」的 alert 拦截
        modelConfig: { provider: 'openai', modelId: 'gpt-test', apiKey: 'test-key' } as never,
        currentProject: '/ws'
      })
      useWorkspaceStore.setState({ currentProjectPath: '/ws' })
      useChatStore.setState({currentSessionId: 'sess_1',
sendInFlight: false})
    })
  })

  it('分叉准备窗口内发送被拒：草稿不被清空，未发 IPC', async () => {
    const renderer = renderDom(React.createElement(ChatPanel))
    const editable = renderer.container.querySelector(
      '[contenteditable="true"]'
    ) as HTMLElement | null
    expect(editable).not.toBeNull()

    act(() => {
      editable!.textContent = '被守卫拦下的草稿'
      editable!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // 分叉准备窗口锁住普通发送（sendMessage 返回 false）
    act(() => {
      useChatStore.setState({ branchForkInProgress: true })
    })

    const sendBtn = renderer.container.querySelector<HTMLElement>('[aria-label="发送"]')
    expect(sendBtn).not.toBeNull()
    await act(async () => {
      sendBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(editable!.textContent).toContain('被守卫拦下的草稿')
    const sendCalls = mockInvoke.mock.calls.filter(([channel]) => channel === 'send-message')
    expect(sendCalls).toHaveLength(0)
    renderer.unmount()
  })

  it('发送被接收即清空原稿，整轮结束不清空后来输入的补充', async () => {
    let finish!: () => void
    mockInvoke.mockImplementation((channel: string) => {
      if (channel === 'settings:get') return Promise.resolve({ pilotEntryGuideDismissed: true })
      return channel === 'send-message'
        ? new Promise<{ accepted: true }>(resolve => { finish = () => resolve({ accepted: true }) })
        : Promise.resolve(undefined)
    })
    const renderer = renderDom(React.createElement(ChatPanel))
    const editable = renderer.container.querySelector<HTMLElement>('[contenteditable="true"]')!
    act(() => {
      editable.textContent = '原始请求'
      editable.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      renderer.container.querySelector<HTMLElement>('[aria-label="发送"]')!.click()
    })
    expect(editable.textContent).not.toContain('原始请求')
    act(() => {
      editable.textContent = '尚未发送的补充'
      editable.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { finish() })
    expect(editable.textContent).toContain('尚未发送的补充')
    renderer.unmount()
  })

  it('本地命令 completion 释放发送与 Agent 归属状态，后续普通发送不受影响', async () => {
    mockInvoke.mockImplementation(async (channel: string, params?: { content?: string }) => {
      if (channel === 'settings:get') return defaultInvokeMock(channel)
      if (channel !== 'send-message') return undefined
      return params?.content === '/plan'
        ? { accepted: true, completion: { commandName: 'plan' } }
        : { accepted: true }
    })
    const renderer = renderDom(React.createElement(ChatPanel))
    const editable = renderer.container.querySelector<HTMLElement>('[contenteditable="true"]')!
    const sendBtn = renderer.container.querySelector<HTMLElement>('[aria-label="发送"]')!
    const submit = async (text: string) => {
      act(() => {
        editable.textContent = text
        editable.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => {
        sendBtn.click()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
    }

    await submit('/plan')
    let state = useChatStore.getState()
    expect(state.sendInFlight).toBe(false)
    expect(state.sendRequestId).toBeNull()
    expect(state.activeAgentSessionId).toBeNull()
    expect(selectSessionIsRunning(useRunStore.getState(), state.currentSessionId)).toBe(false)

    await submit('后续普通消息')
    state = useChatStore.getState()
    expect(state.messages.some(message => message.content === '后续普通消息')).toBe(true)
    expect(state.sendInFlight).toBe(false)
    expect(state.activeAgentSessionId).toBe('sess_1')
    expect(mockInvoke).toHaveBeenCalledWith(
      'send-message',
      expect.objectContaining({ content: '后续普通消息' })
    )
    renderer.unmount()
  })

  it('运行中 Enter 将补充放入已有队列', async () => {
    const renderer = renderDom(React.createElement(ChatPanel))
    act(() => { useChatStore.setState({sendInFlight: true})
      publishRunSnapshot(makeRunSnapshot({ sessionId: 'sess_1', messageId: 'msg_1' })) })
    const editable = renderer.container.querySelector<HTMLElement>('[contenteditable="true"]')!
    act(() => {
      editable.textContent = '页面标题叫小账本'
      editable.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      editable.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(mockInvoke).toHaveBeenCalledWith('input-queue:submit', expect.objectContaining({
      sessionId: 'sess_1', mode: 'steer', content: '页面标题叫小账本', images: []
    }))
    expect(editable.textContent).not.toContain('页面标题叫小账本')
    renderer.unmount()
  })

  it('拒绝后解除分叉锁再次发送：同一草稿正常发出并清空', async () => {
    const renderer = renderDom(React.createElement(ChatPanel))
    const editable = renderer.container.querySelector(
      '[contenteditable="true"]'
    ) as HTMLElement | null

    act(() => {
      editable!.textContent = '保留后成功发送的草稿'
      editable!.dispatchEvent(new Event('input', { bubbles: true }))
      useChatStore.setState({ branchForkInProgress: true })
    })

    const sendBtn = renderer.container.querySelector<HTMLElement>('[aria-label="发送"]')
    await act(async () => {
      sendBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    // 第一次被拒后草稿仍在
    expect(editable!.textContent).toContain('保留后成功发送的草稿')

    // 分叉窗口结束：同一份草稿再点发送应真正发出并清空编辑器
    act(() => {
      useChatStore.setState({ branchForkInProgress: false })
    })
    await act(async () => {
      sendBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mockInvoke).toHaveBeenCalledWith(
      'send-message',
      expect.objectContaining({ content: '保留后成功发送的草稿' })
    )
    expect(editable!.textContent ?? '').not.toContain('保留后成功发送的草稿')
    renderer.unmount()
  })

  it('主进程本地拒绝无效 slash：草稿恢复、乐观消息回滚、展示原因与推荐', async () => {
    mockInvoke.mockImplementation(async (channel: string) => {
      if (channel === 'settings:get') return defaultInvokeMock(channel)
      return channel === 'send-message'
        ? { accepted: false, rejection: { reason: 'not_found', skillName: 'typo', suggestions: ['todo'] } }
        : undefined
    })
    const renderer = renderDom(React.createElement(ChatPanel))
    const editable = renderer.container.querySelector(
      '[contenteditable="true"]'
    ) as HTMLElement | null

    act(() => {
      editable!.textContent = '/typo 参数'
      editable!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const sendBtn = renderer.container.querySelector<HTMLElement>('[aria-label="发送"]')
    await act(async () => {
      sendBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // 草稿恢复为发送文本，可直接修改重发
    expect(editable!.textContent).toContain('/typo 参数')
    // 乐观用户消息已回滚，只剩一条可见的拒绝原因
    const state = useChatStore.getState()
    expect(state.messages.filter(m => m.role === 'user')).toHaveLength(0)
    const errors = state.messages.filter(m => m.isError)
    expect(errors).toHaveLength(1)
    expect(errors[0].content).toContain('未找到技能 /typo')
    expect(errors[0].content).toContain('/todo')
    expect(selectSessionIsRunning(useRunStore.getState(), state.currentSessionId)).toBe(false)
    expect(state.sendInFlight).toBe(false)
    renderer.unmount()
  })

  it('原生命令拒绝直接展示共享 message，并恢复草稿与发送状态', async () => {
    const message = '命令 /compact 不接受参数'
    mockInvoke.mockImplementation(async (channel: string) => {
      if (channel === 'settings:get') return defaultInvokeMock(channel)
      return channel === 'send-message'
        ? {
            accepted: false,
            rejection: {
              type: 'command',
              commandName: 'compact',
              reason: 'invalid_arguments',
              message
            }
          }
        : undefined
    })
    const renderer = renderDom(React.createElement(ChatPanel))
    const editable = renderer.container.querySelector<HTMLElement>('[contenteditable="true"]')!
    act(() => {
      editable.textContent = '/compact 多余参数'
      editable.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      renderer.container.querySelector<HTMLElement>('[aria-label="发送"]')!.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    const state = useChatStore.getState()
    expect(editable.textContent).toContain('/compact 多余参数')
    expect(state.messages.filter(item => item.role === 'user')).toHaveLength(0)
    const errors = state.messages.filter(item => item.isError)
    expect(errors).toHaveLength(1)
    expect(errors[0].content).toBe(message)
    expect(state.sendInFlight).toBe(false)
    expect(state.activeAgentSessionId).toBeNull()
    renderer.unmount()
  })
})

describe('ChatPanel → 阅读区宽度手柄只随阅读柱出现', () => {
  beforeEach(() => {
    resetChatStoreForTests()
    useRunStore.getState().resetForTests()
    resetSettingsStoreForTests()
    resetAgentStoreForTests()
    resetLayoutStoreForTests()
    mockInvoke.mockImplementation(defaultInvokeMock)
    Object.assign(window, {
      api: { invoke: mockInvoke, on: vi.fn(() => () => {}), removeAllListeners: vi.fn() },
      nova: {
        skill: {
          onChange: vi.fn(() => () => {}),
          list: vi.fn(() =>
            Promise.resolve({ skills: [], loading: false, error: null, refreshedAt: null, diagnostics: [] })
          ),
          reload: vi.fn(() => Promise.resolve({ count: 0, errors: [] }))
        }
      }
    })
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    useWorkspaceStore.setState({ isSessionLoading: false })
  })

  it('空会话不挂载手柄也不写宽度变量，首条消息进来才出现', () => {
    // 面板 1600px、偏好 1000px：读出的值要能被断言成偏好本身，而不是被 jsdom 的 0 宽钳死
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1600)
    act(() => {
      useChatStore.setState({ currentSessionId: 'sess_1', messages: [] })
    })
    const renderer = renderDom(React.createElement(ChatPanel))
    const shell = renderer.container.querySelector<HTMLElement>('.chat-panel')!

    act(() => useLayoutStore.getState().setChatContentWidth(1000))
    expect(shell.querySelector('.chat-width-handle')).toBeNull()
    expect(shell.style.getPropertyValue('--chat-content-max-width')).toBe('')

    act(() => {
      useChatStore.setState({ messages: [makeAssistantMessage('msg_1')] })
    })
    expect(shell.querySelector('.chat-width-handle')).not.toBeNull()
    expect(shell.style.getPropertyValue('--chat-content-max-width')).toBe('1000px')
    renderer.unmount()
    vi.restoreAllMocks()
  })
})

describe('ChatPanel → 历史读取失败', () => {
  const session = (id: string) => ({
    id, kind: 'primary' as const, mode: 'default' as const, permissionMode: 'auto' as const,
    workspaceRoot: '/workspace', createdAt: 1, updatedAt: 1, messageCount: 0
  })

  beforeEach(() => {
    vi.clearAllMocks()
    resetChatStoreForTests()
    useRunStore.getState().resetForTests()
    resetSettingsStoreForTests()
    resetAgentStoreForTests()
    mockInvoke.mockImplementation(defaultInvokeMock)
    Object.assign(window, {
      api: { invoke: mockInvoke, on: vi.fn(() => () => {}), removeAllListeners: vi.fn() },
      nova: { skill: { onChange: vi.fn(() => () => {}), list: vi.fn(() => Promise.resolve({ skills: [], loading: false, error: null, refreshedAt: null, diagnostics: [] })), reload: vi.fn(() => Promise.resolve({ count: 0, errors: [] })) } }
    })
    act(() => { useWorkspaceStore.setState({ currentSessionId: null, isSessionLoading: false, initialized: true, availableSessions: [] }) })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('读取失败时显示原因与重试，不显示欢迎页和输入框；切到其他会话后输入框恢复', async () => {
    const retrySessionHydration = vi.fn().mockResolvedValue(undefined)
    act(() => {
      useWorkspaceStore.setState({ currentSessionId: 'sess_bad', availableSessions: [session('sess_bad'), session('sess_ok')] })
      useChatStore.setState({
        currentSessionId: 'sess_bad',
        sessions: [session('sess_bad'), session('sess_ok')],
        messages: [],
        retrySessionHydration,
        sessionHydration: { sessionId: 'sess_bad', status: 'error', error: '会话记录的消息文件已损坏' }
      })
    })

    const renderer = renderDom(React.createElement(ChatPanel))
    const alert = renderer.container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('无法读取这个会话')
    expect(alert?.textContent).toContain('会话记录的消息文件已损坏')
    // 发送、编辑、分支都挂在输入框与消息列表上，二者都不渲染
    expect(renderer.container.querySelector('.chat-composer-box')).toBeNull()
    expect(renderer.container.querySelector('.chat-session-loading')).toBeNull()

    const retry = Array.from(renderer.container.querySelectorAll('button')).find(button => button.textContent?.includes('重试'))
    expect(retry).toBeDefined()
    await act(async () => { retry!.click() })
    expect(retrySessionHydration).toHaveBeenCalledTimes(1)

    // 失败状态属于 sess_bad：切到 sess_ok 后不再是错误视图
    act(() => {
      useWorkspaceStore.setState({ currentSessionId: 'sess_ok' })
      useChatStore.setState({ currentSessionId: 'sess_ok' })
    })
    expect(renderer.container.querySelector('.chat-session-error')).toBeNull()
    expect(renderer.container.querySelector('.chat-composer-box')).not.toBeNull()
    renderer.unmount()
  })

  it('加载更早的消息失败时在列表顶部显示原因并可重试', async () => {
    const loadOlderMessages = vi.fn().mockResolvedValue(undefined)
    act(() => {
      useWorkspaceStore.setState({ currentSessionId: 'sess_1' })
      useChatStore.setState({
        currentSessionId: 'sess_1',
        sessions: [session('sess_1')],
        messages: [makeAssistantMessage('msg_1')],
        hasMoreMessagesAbove: true,
        oldestLoadedMessageId: 'msg_1',
        olderMessagesError: '磁盘暂时不可读',
        loadOlderMessages
      })
    })

    const renderer = renderDom(React.createElement(ChatPanel))
    const hint = renderer.container.querySelector('.chat-messages__history-hint')
    expect(hint?.textContent).toContain('加载更早的消息失败：磁盘暂时不可读')

    const retry = Array.from(renderer.container.querySelectorAll('button')).find(button => button.textContent?.includes('重试'))
    await act(async () => { retry!.click() })
    expect(loadOlderMessages).toHaveBeenCalledTimes(1)
    renderer.unmount()
  })
})
