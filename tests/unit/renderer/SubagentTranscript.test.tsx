// @vitest-environment jsdom

import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '../../../src/shared/session'
import type { RunSnapshot } from '../../../src/shared/run/types'
import type { SubagentActivityProjection } from '../../../src/shared/subagents'
import { SubagentInspectorView } from '../../../src/renderer/features/inspector/SubagentInspectorView'
import { SubagentTranscript } from '../../../src/renderer/features/inspector/SubagentTranscript'
import { useSubagentProjectionStore } from '../../../src/renderer/features/subagents/projection'
import { resetAgentStoreForTests, useAgentStore } from '../../../src/renderer/stores/useAgentStore'
import { resetChatStoreForTests } from '../../../src/renderer/stores/useChatStore'
import { useLayoutStore } from '../../../src/renderer/stores/useLayoutStore'
import { useRunStore } from '../../../src/renderer/stores/useRunStore'
import { useWorkspaceStore } from '../../../src/renderer/stores/useWorkspaceStore'
import { act, renderDom, waitFor } from './renderDom'

const mockInvoke = vi.fn()
const mockOn = vi.fn(() => () => {})

function makeProjection(
  overrides: Partial<SubagentActivityProjection> = {}
): SubagentActivityProjection {
  return {
    parentSessionId: 'sess-parent',
    childSessionId: 'sess-child-1',
    childRunId: 'run-child-1',
    parentToolCallId: 'call-1',
    nickname: '柠檬',
    title: '梳理后端基础设施',
    profile: {
      profileId: 'explore',
      name: 'Explore',
      permissionCeiling: 'read_only'
    },
    status: 'completed',
    model: { providerId: 'google', modelId: 'gemini-flash' },
    reasoningEffort: 'high',
    startedAt: 10_000,
    completedAt: 28_000,
    summary: '梳理完成',
    artifactCount: 0,
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: 'run-child-1',
    kind: 'agent',
    workspaceId: '/ws',
    sessionId: 'sess-child-1',
    messageId: 'msg-assistant-1',
    status: 'running',
    sequence: 2,
    pendingInteractions: [],
    currentAttempt: null,
    progress: null,
    lastHeartbeatAt: 20_000,
    createdAt: 10_000,
    updatedAt: 20_000,
    ...overrides
  }
}

function mockSessionApi(messages: Message[], snapshot: RunSnapshot | null = null): void {
  mockInvoke.mockImplementation((channel: string) => {
    if (channel === 'run:get-snapshot') {
      return Promise.resolve({ snapshot })
    }
    if (channel === 'load-session-messages') {
      return Promise.resolve({ messages, hasMore: false })
    }
    if (channel === 'get-session-diffs') {
      return Promise.resolve({ diffs: [], reviews: {}, messageIdByFile: {}, skippedFiles: [] })
    }
    return Promise.resolve(undefined)
  })
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('SubagentTranscript', () => {
  beforeEach(() => {
    useSubagentProjectionStore.getState().resetForTests()
    resetAgentStoreForTests()
    resetChatStoreForTests()
    useRunStore.getState().resetForTests()
    useLayoutStore.getState().closeInspector()
    mockInvoke.mockReset()
    mockOn.mockReset()
    // @ts-expect-error jsdom 测试环境手动挂载 bridge
    global.window.api = {
      invoke: mockInvoke,
      on: mockOn,
      removeAllListeners: vi.fn()
    } as never
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('任务书默认折叠并可展开为 Markdown；长追加指令折叠；短追加指令显示来源与用户气泡', async () => {
    const longFollowup = Array.from({ length: 8 }, (_, index) => `第 ${index + 1} 行追加要求`).join('\n')
    const projection = makeProjection()
    mockSessionApi([
      {
        id: 'msg-brief',
        sessionId: 'sess-child-1',
        role: 'user',
        content: '排查所有路由入口\n\n- 检查中间件\n- 汇总边界条件',
        timestamp: 10_000
      },
      {
        id: 'msg-followup-short',
        sessionId: 'sess-child-1',
        role: 'user',
        content: '顺便看下错误码映射',
        timestamp: 12_000
      },
      {
        id: 'msg-followup-long',
        sessionId: 'sess-child-1',
        role: 'user',
        content: longFollowup,
        timestamp: 14_000
      }
    ])

    const runs = [
      makeProjection({
        childRunId: 'run-followup-short',
        instructionMessageId: 'msg-followup-short',
        instructionActor: 'user'
      }),
      makeProjection({
        childRunId: 'run-followup-long',
        instructionMessageId: 'msg-followup-long',
        instructionActor: 'parent_agent'
      })
    ]

    const { container, unmount } = renderDom(
      <SubagentTranscript projection={projection} runs={runs} />
    )

    await flushMicrotasks()
    await waitFor(() => container.querySelector('.subagent-brief__summary') !== null)

    expect(container.querySelectorAll('details')).toHaveLength(0)

    const briefSummaries = [...container.querySelectorAll<HTMLButtonElement>('.subagent-brief__summary')]
    expect(briefSummaries).toHaveLength(2)

    const taskBriefButton = briefSummaries[0]!
    expect(taskBriefButton.getAttribute('aria-expanded')).toBe('false')
    expect(taskBriefButton.textContent).toContain('任务书')
    expect(taskBriefButton.textContent).toContain('排查所有路由入口')
    expect(container.querySelector('[data-message-id="msg-brief"] .chat-msg--user')).toBeNull()
    expect(container.textContent).not.toContain('汇总边界条件')

    act(() => taskBriefButton.click())
    expect(taskBriefButton.getAttribute('aria-expanded')).toBe('true')
    await waitFor(() => container.textContent?.includes('汇总边界条件') ?? false)
    expect(container.querySelector('.subagent-brief__content .markdown-body')).not.toBeNull()

    const followupShort = container.querySelector('[data-message-id="msg-followup-short"]')
    expect(followupShort?.querySelector('.subagent-inspector__source')?.textContent).toBe('你')
    expect(followupShort?.querySelector('.chat-msg--user')?.textContent).toContain('顺便看下错误码映射')

    const longSummary = briefSummaries[1]!
    expect(longSummary.getAttribute('aria-expanded')).toBe('false')
    expect(longSummary.textContent).toContain('追加指令')
    expect(
      container.querySelector('[data-message-id="msg-followup-long"] .subagent-inspector__source')
        ?.textContent
    ).toBe('主代理')

    unmount()
  })

  it('助手回合经共享主聊天管线渲染思考块与活动组，不包含原生 details', async () => {
    const projection = makeProjection({ status: 'running', completedAt: undefined })
    mockSessionApi([
      {
        id: 'msg-brief',
        sessionId: 'sess-child-1',
        role: 'user',
        content: '检查配置文件',
        timestamp: 10_000
      }
    ])

    useRunStore.setState({
      snapshotsByRunId: {
        'run-child-1': makeSnapshot({
          turnDraft: {
            messageId: 'msg-assistant-live',
            attemptId: 'att-1',
            finalized: false,
            updatedAt: 15_000,
            blocks: [
              { type: 'thinking', content: '先读取两个配置文件核对字段' },
              {
                type: 'tool',
                toolCallId: 'tc-read-1',
                toolName: 'read',
                arguments: { path: '/ws/a.ts' },
                status: 'success',
                result: 'ok'
              },
              {
                type: 'tool',
                toolCallId: 'tc-read-2',
                toolName: 'read',
                arguments: { path: '/ws/b.ts' },
                status: 'success',
                result: 'ok'
              },
              { type: 'text', content: '已完成基础核对。' }
            ]
          }
        })
      }
    })

    const { container, unmount } = renderDom(
      <SubagentTranscript projection={projection} runs={[projection]} />
    )

    await flushMicrotasks()
    await waitFor(() => container.querySelector('[data-testid="turn-process-tree"]') !== null)

    expect(container.querySelectorAll('details')).toHaveLength(0)
    const groupHeader = container.querySelector<HTMLButtonElement>('.tool-call-group__header')
    expect(groupHeader).not.toBeNull()
    expect(groupHeader?.textContent).toContain('读取了 2 个文件')
    await waitFor(() => container.textContent?.includes('已完成基础核对。') ?? false)

    // 展开共享活动组后，组内思考块经主聊天 ThinkingBlock 渲染
    act(() => groupHeader!.click())
    await waitFor(() => container.querySelector('.thinking-block') !== null)
    expect(container.querySelector('.thinking-block__summary')).not.toBeNull()
    expect(container.querySelectorAll('details')).toHaveLength(0)

    unmount()
  })

  it('实时草稿替换同 id 的历史消息且不产生重复条目', async () => {
    const projection = makeProjection({ status: 'running', completedAt: undefined })
    mockSessionApi([
      {
        id: 'msg-brief',
        sessionId: 'sess-child-1',
        role: 'user',
        content: '核对实现',
        timestamp: 10_000
      },
      {
        id: 'msg-shared',
        sessionId: 'sess-child-1',
        role: 'assistant',
        content: '旧历史正文',
        blocks: [{ type: 'text', content: '旧历史正文' }],
        timestamp: 11_000
      }
    ])

    useRunStore.setState({
      snapshotsByRunId: {
        'run-child-1': makeSnapshot({
          messageId: 'msg-shared',
          turnDraft: {
            messageId: 'msg-shared',
            attemptId: 'att-1',
            finalized: false,
            updatedAt: 16_000,
            blocks: [{ type: 'text', content: '最新实时草稿正文' }]
          }
        })
      }
    })

    const { container, unmount } = renderDom(
      <SubagentTranscript projection={projection} runs={[projection]} />
    )

    await flushMicrotasks()
    await waitFor(() => container.textContent?.includes('最新实时草稿正文') ?? false)

    const wrappers = container.querySelectorAll('[data-message-id="msg-shared"]')
    expect(wrappers).toHaveLength(1)
    expect(container.textContent).not.toContain('旧历史正文')
    expect(container.textContent).toContain('最新实时草稿正文')

    unmount()
  })

  it('focusMessageId 标记目标消息并滚动定位到该节点', async () => {
    const projection = makeProjection()
    const scrollIntoView = vi.fn()
    mockSessionApi([
      {
        id: 'msg-brief',
        sessionId: 'sess-child-1',
        role: 'user',
        content: '任务书内容',
        timestamp: 10_000
      },
      {
        id: 'msg-target',
        sessionId: 'sess-child-1',
        role: 'assistant',
        content: '目标结论',
        blocks: [{ type: 'text', content: '目标结论' }],
        timestamp: 12_000
      }
    ])

    const originalDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollIntoView'
    )
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoView
    })
    try {
      const { container, unmount } = renderDom(
        <SubagentTranscript
          projection={projection}
          runs={[projection]}
          focusMessageId="msg-target"
        />
      )

      await flushMicrotasks()
      await waitFor(
        () =>
          container
            .querySelector('[data-message-id="msg-target"]')
            ?.getAttribute('data-focused') === 'true'
      )
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
      unmount()
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalDescriptor)
      }
    }
  })

  it('待授权请求已锚定在轨迹工具上时不重复渲染底部兜底栏，未锚定时展示兜底栏', async () => {
    const projection = makeProjection({ status: 'waiting_user', completedAt: undefined })
    mockSessionApi([
      {
        id: 'msg-brief',
        sessionId: 'sess-child-1',
        role: 'user',
        content: '执行测试',
        timestamp: 10_000
      }
    ])

    useRunStore.setState({
      snapshotsByRunId: {
        'run-child-1': makeSnapshot({
          status: 'waiting_user',
          turnDraft: {
            messageId: 'msg-live-perm',
            attemptId: 'att-1',
            finalized: false,
            updatedAt: 15_000,
            blocks: [
              {
                type: 'tool',
                toolCallId: 'tc-bash-1',
                toolName: 'bash',
                arguments: { command: 'npm test' },
                status: 'running'
              }
            ]
          }
        })
      }
    })

    useAgentStore.getState().handlePermissionRequest({
      messageId: 'msg-live-perm',
      requestId: 'perm-1',
      toolName: 'bash',
      args: { command: 'npm test' },
      riskLevel: 'low',
      reason: '需要执行测试命令',
      toolCallIds: ['tc-bash-1'],
      sessionId: 'sess-child-1',
      runId: 'run-child-1'
    })

    const { container, unmount } = renderDom(
      <SubagentTranscript projection={projection} runs={[projection]} />
    )

    await flushMicrotasks()
    await waitFor(() => container.querySelectorAll('.inline-perm').length > 0)
    expect(container.querySelectorAll('.inline-perm')).toHaveLength(1)
    expect(container.querySelector('.subagent-inspector__permission')).toBeNull()

    // 切换为无法匹配任何已渲染工具块的待授权请求：只显示一次底部兜底栏
    act(() => {
      useAgentStore.getState().handlePermissionRequest({
        messageId: 'msg-live-perm',
        requestId: 'perm-2',
        toolName: 'bash',
        args: { command: 'git status' },
        riskLevel: 'low',
        reason: '未锚定的权限请求',
        toolCallIds: ['tc-unknown'],
        sessionId: 'sess-child-1',
        runId: 'run-child-1'
      })
    })

    await waitFor(() => container.querySelector('.subagent-inspector__permission') !== null)
    expect(container.querySelectorAll('.inline-perm')).toHaveLength(1)
    expect(container.querySelector('.subagent-inspector__permission .inline-perm')).not.toBeNull()

    unmount()
  })
})

describe('SubagentInspectorView', () => {
  beforeEach(() => {
    useSubagentProjectionStore.getState().resetForTests()
    resetAgentStoreForTests()
    resetChatStoreForTests()
    useRunStore.getState().resetForTests()
    useLayoutStore.getState().closeInspector()
    useWorkspaceStore.setState({ currentSessionId: 'sess-parent' })
    mockInvoke.mockReset()
    mockOn.mockReset()
    // @ts-expect-error jsdom 测试环境手动挂载 bridge
    global.window.api = {
      invoke: mockInvoke,
      on: mockOn,
      removeAllListeners: vi.fn()
    } as never
    mockSessionApi([])
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('头部展示返回、名字胶囊、标题、副行及右栏操作槽，不再提供兄弟切换条，副行不暴露内部开关值', async () => {
    const first = makeProjection({
      childSessionId: 'sess-child-1',
      childRunId: 'run-1',
      nickname: '柠檬',
      title: '梳理后端基础设施',
      status: 'completed',
      startedAt: 10_000,
      completedAt: 28_000
    })
    const second = makeProjection({
      childSessionId: 'sess-child-2',
      childRunId: 'run-2',
      nickname: '草莓',
      title: '排查前端样式',
      status: 'running',
      model: undefined,
      reasoningEffort: 'enabled',
      startedAt: 15_000,
      completedAt: undefined
    })

    useSubagentProjectionStore.getState().hydrateParent('sess-parent', [first])
    useLayoutStore.getState().openSubagent({
      parentSessionId: 'sess-parent',
      childSessionId: 'sess-child-1'
    })

    const { container, unmount } = renderDom(<SubagentInspectorView />)
    await flushMicrotasks()

    expect(container.querySelector('button[aria-label="返回"]')).not.toBeNull()
    expect(container.textContent).not.toContain('关闭详情')
    expect(
      container.querySelector('.subagent-inspector__header .subagent-name-chip')?.textContent
    ).toBe('柠檬')
    expect(container.querySelector('.subagent-inspector__title')?.textContent).toBe('梳理后端基础设施')
    expect(
      container.querySelector('.subagent-inspector__header .inspector-panel__actions')
    ).not.toBeNull()
    expect(container.querySelector('.subagent-inspector__subline')?.textContent).toBe(
      'Explore · gemini-flash · high · 已完成 · 18s'
    )
    // 切换子代理走会话总览列表，详情里不放兄弟切换条
    act(() => {
      useSubagentProjectionStore.getState().hydrateParent('sess-parent', [first, second])
    })
    expect(container.querySelector('.subagent-inspector__siblings')).toBeNull()

    act(() => {
      useLayoutStore.getState().openSubagent({
        parentSessionId: 'sess-parent',
        childSessionId: 'sess-child-2'
      })
    })
    await flushMicrotasks()
    expect(useLayoutStore.getState().subagentTarget?.childSessionId).toBe('sess-child-2')
    // 缺失模型与 auto 强度不产生空分隔点，活跃态显示停止图标按钮
    const secondSubline = container.querySelector('.subagent-inspector__subline')?.textContent ?? ''
    expect(secondSubline).not.toContain('·  ·')
    expect(secondSubline).not.toContain('enabled')
    expect(secondSubline).toContain('Explore · 正在工作')
    expect(container.querySelector('button[aria-label="停止"]')).not.toBeNull()

    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="返回"]')?.click()
    })
    expect(useLayoutStore.getState().inspectorSurface).toBe('standard')

    unmount()
  })

  it('活跃子代理用时按秒刷新，停止失败时展示错误提示', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(20_000)

    const running = makeProjection({
      childSessionId: 'sess-child-live',
      childRunId: 'run-live',
      status: 'running',
      startedAt: 10_000,
      completedAt: undefined
    })
    useSubagentProjectionStore.getState().hydrateParent('sess-parent', [running])
    useLayoutStore.getState().openSubagent({
      parentSessionId: 'sess-parent',
      childSessionId: 'sess-child-live'
    })
    mockInvoke.mockImplementation((channel: string) => {
      if (channel === 'cancel-execution') return Promise.reject(new Error('停止通道超时'))
      if (channel === 'run:get-snapshot') return Promise.resolve({ snapshot: null })
      if (channel === 'load-session-messages') return Promise.resolve({ messages: [], hasMore: false })
      return Promise.resolve(undefined)
    })

    const { container, unmount } = renderDom(<SubagentInspectorView />)
    await flushMicrotasks()

    expect(container.querySelector('.subagent-inspector__subline')?.textContent).toContain('10s')

    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(container.querySelector('.subagent-inspector__subline')?.textContent).toContain('12s')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="停止"]')?.click()
      await Promise.resolve()
    })
    expect(container.querySelector('.subagent-inspector__error[role="alert"]')?.textContent).toBe(
      '停止通道超时'
    )

    unmount()
  })
})
