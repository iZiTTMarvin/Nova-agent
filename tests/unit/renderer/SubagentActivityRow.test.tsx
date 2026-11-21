// @vitest-environment jsdom

import React from 'react'
import { useChatStore, resetChatStoreForTests } from '../../../src/renderer/stores/useChatStore'
import { makeRunSnapshot, publishRunSnapshot } from './runSnapshotFixture'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SubagentActivityRow,
  SubagentToolRow
} from '../../../src/renderer/features/subagents/SubagentActivityRow'
import { useSubagentProjectionStore } from '../../../src/renderer/features/subagents/projection'
import { useLayoutStore } from '../../../src/renderer/stores/useLayoutStore'
import { SubagentDiffCard } from '../../../src/renderer/features/subagents/SubagentDiffCard'
import { SubagentInspectorTimeline } from '../../../src/renderer/features/inspector/SubagentInspectorTimeline'
import {
  resetAgentStoreForTests,
  useAgentStore
} from '../../../src/renderer/stores/useAgentStore'
import type { SubagentActivityProjection } from '../../../src/shared/subagents'
import type { RunSnapshot } from '../../../src/shared/run/types'
import { useRunStore } from '../../../src/renderer/stores/useRunStore'
import { renderDom, act, waitFor } from './renderDom'

const mockInvoke = vi.fn()
const mockOn = vi.fn(() => () => {})

function baseProjection(
  overrides: Partial<SubagentActivityProjection> = {}
): SubagentActivityProjection {
  return {
    childSessionId: 'sess-child',
    childRunId: 'internal-run-id',
    parentSessionId: 'sess-parent',
    parentToolCallId: 'call-task',
    taskLabel: '检查运行时边界',
    profile: {
      profileId: 'explore',
      name: 'Explore',
      permissionCeiling: 'read_only'
    },
    status: 'completed',
    startedAt: 1_000,
    completedAt: 3_000,
    summary: '检查完成',
    artifactCount: 2,
    ...overrides
  }
}

function flushAsync(): Promise<void> {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('SubagentActivityRow', () => {
  beforeEach(() => {
    useSubagentProjectionStore.getState().resetForTests()
    resetAgentStoreForTests()
    resetChatStoreForTests()
    useRunStore.getState().resetForTests()
    mockInvoke.mockReset()
    mockOn.mockReset()
    // 就地替换 bridge（不重建 window，避免丢失 jsdom 原型上的 matchMedia）
    // @ts-expect-error jsdom 测试环境手动挂载 bridge，global.window 类型未声明 api
    global.window.api = {
      invoke: mockInvoke,
      on: mockOn,
      removeAllListeners: vi.fn()
    } as never
    mockInvoke.mockImplementation((channel: string, params: unknown) => {
      if (channel === 'load-session-messages') {
        return Promise.resolve({ messages: [], hasMore: false })
      }
      if (channel === 'get-session-diffs') {
        return Promise.resolve({ diffs: [], reviews: {}, messageIdByFile: {}, skippedFiles: [] })
      }
      return Promise.resolve(undefined)
    })
  })

  it('运行态展示当前动作并提供可读状态', () => {
    const renderer = renderDom(
      <SubagentActivityRow
        projection={baseProjection({
          status: 'running',
          startedAt: 1_000,
          summary: undefined,
          latestActivity: 'Reading src/…'
        })}
      />
    )
    const output = renderer.container.textContent ?? ''
    expect(renderer.container.querySelector('.subagent-activity-row--running')).not.toBeNull()
    expect(output).toContain('Reading src/')
    expect(renderer.container.querySelector('button')?.getAttribute('aria-label')).toContain('正在工作')
    renderer.unmount()
  })

  it('执行中的详情合并 run 草稿，并随快照更新而不反复读取历史', async () => {
    const snapshot: RunSnapshot = {
      runId: 'internal-run-id', kind: 'agent', workspaceId: '/ws', sessionId: 'sess-child',
      messageId: 'draft', status: 'running', sequence: 1, pendingInteractions: [],
      currentAttempt: null, progress: null, lastHeartbeatAt: 1, createdAt: 1, updatedAt: 1,
      turnDraft: { messageId: 'draft', attemptId: 'attempt', finalized: false, updatedAt: 1,
        blocks: [{ type: 'tool', toolName: 'read', toolCallId: 'read-live', arguments: { path: 'index.html' }, status: 'running' }] }
    }
    mockInvoke.mockImplementation((channel: string) => Promise.resolve(channel === 'run:get-snapshot'
      ? { snapshot } : { messages: [], hasMore: false }))
    const renderer = renderDom(<SubagentInspectorTimeline projection={baseProjection({ status: 'running' })} runs={[]} />)
    await flushAsync()
    expect(renderer.container.querySelector('.subagent-inspector__timeline')?.textContent).toContain('index.html')
    const historyReads = mockInvoke.mock.calls.filter(([channel]) => channel === 'load-session-messages').length
    act(() => useRunStore.setState({ snapshotsByRunId: { [snapshot.runId]: {
      ...snapshot, sequence: 2, turnDraft: { ...snapshot.turnDraft!, blocks: [
        ...snapshot.turnDraft!.blocks, { type: 'thinking', content: '正在核对表单' }
      ] }
    } } }))
    expect(renderer.container.querySelector('.subagent-inspector__timeline')?.textContent).toContain('正在核对表单')
    expect(mockInvoke.mock.calls.filter(([channel]) => channel === 'load-session-messages')).toHaveLength(historyReads)
    renderer.unmount()
  })

  it('完成态原位展示一句话摘要', () => {
    const renderer = renderDom(
      <SubagentActivityRow projection={baseProjection({ status: 'completed' })} />
    )
    const output = renderer.container.textContent ?? ''
    expect(output).toContain('检查完成')
    expect(renderer.container.querySelector('button')?.getAttribute('aria-label')).toContain('已完成')
    renderer.unmount()
  })

  it('失败态展示具体原因', () => {
    const renderer = renderDom(
      <SubagentActivityRow
        projection={baseProjection({
          status: 'failed',
          failure: { code: 'tool', message: '读取被拒绝' }
        })}
      />
    )
    expect(renderer.container.textContent ?? '').toContain('读取被拒绝')
    renderer.unmount()
  })

  it('模型与思考强度显示：auto/缺省省略对应段', () => {
    const withEffort = renderDom(
      <SubagentActivityRow
        projection={baseProjection({
          model: { providerId: 'deepseek', modelId: 'deepseek-v4-flash' },
          reasoningEffort: 'high'
        })}
      />
    )
    expect([...withEffort.container.querySelectorAll('.subagent-model-part')].map(part => part.textContent)).toEqual(['deepseek-v4-flash', 'high'])
    expect(withEffort.container.textContent ?? '').not.toContain('·')
    withEffort.unmount()

    const autoEffort = renderDom(
      <SubagentActivityRow
        projection={baseProjection({
          model: { providerId: 'deepseek', modelId: 'deepseek-v4-flash' },
          reasoningEffort: 'auto'
        })}
      />
    )
    const autoText = autoEffort.container.textContent ?? ''
    expect(autoText).toContain('deepseek-v4-flash')
    expect(autoText).not.toContain('auto')
    autoEffort.unmount()

    const noModel = renderDom(<SubagentActivityRow projection={baseProjection()} />)
    expect(noModel.container.querySelector('.subagent-activity-row__model')).toBeNull()
    noModel.unmount()
  })

  it('click opens the related child in the inspector', () => {
    const renderer = renderDom(<SubagentActivityRow projection={baseProjection()} />)
    act(() => renderer.container.querySelector<HTMLButtonElement>('.subagent-activity-row__trigger')!.click())
    expect(useLayoutStore.getState().subagentTarget).toEqual({
      parentSessionId: 'sess-parent', childSessionId: 'sess-child'
    })
    act(() => useLayoutStore.getState().closeInspector())
    renderer.unmount()
  })

  it('终态且有文件改动时展示 diff 卡：统计、Show N more 折叠展开', () => {
    const fileChanges = Array.from({ length: 6 }, (_, index) => ({
      filePath: `src/file-${index}.ts`,
      status: (index % 2 === 0 ? 'modified' : 'added') as 'modified' | 'added',
      addedLines: index + 1,
      removedLines: index % 2 === 0 ? 1 : 0
    }))
    const renderer = renderDom(
      <SubagentDiffCard
        projection={baseProjection({ status: 'completed', fileChanges })}
      />
    )
    const output = renderer.container.textContent ?? ''
    expect(renderer.container.querySelector('.subagent-diff-card')).not.toBeNull()
    expect(output).toContain('6 个文件改动')
    expect(renderer.container.querySelectorAll('.subagent-diff-card__file')).toHaveLength(5)
    expect(output).toContain('Show 1 more')

    act(() => {
      const more = renderer.container.querySelector<HTMLButtonElement>(
        '.subagent-diff-card__more'
      )
      more!.click()
    })
    expect(renderer.container.querySelectorAll('.subagent-diff-card__file')).toHaveLength(6)
    expect(renderer.container.textContent ?? '').toContain('+6')
    renderer.unmount()
  })

  it('只读子代理（无 fileChanges）不出现 diff 卡', () => {
    const renderer = renderDom(<SubagentDiffCard projection={baseProjection()} />)
    expect(renderer.container.querySelector('.subagent-diff-card')).toBeNull()
    renderer.unmount()
  })

  it('Review 展开 DiffViewer，accept 按 messageIdByFile 路由到既有消息级 IPC', async () => {
    const projectState = {
      diffs: [
        {
          filePath: 'src/a.ts',
          status: 'modified' as const,
          hunks: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              content: '-old\n+new'
            }
          ]
        }
      ],
      reviews: {},
      messageIdByFile: { 'src/a.ts': 'msg-early' },
      skippedFiles: []
    }
    mockInvoke.mockImplementation((channel: string) => {
      if (channel === 'get-session-diffs') return Promise.resolve(projectState)
      if (channel === 'accept-file' || channel === 'reject-file') return Promise.resolve()
      return Promise.resolve(undefined)
    })

    const renderer = renderDom(
      <SubagentDiffCard
        projection={baseProjection({
          status: 'completed',
          fileChanges: [
            { filePath: 'src/a.ts', status: 'modified', addedLines: 1, removedLines: 1 }
          ]
        })}
      />
    )
    act(() => {
      const review = renderer.container.querySelector<HTMLButtonElement>(
        '.subagent-diff-card__review-btn'
      )
      review!.click()
    })
    await flushAsync()
    // DiffViewer 按需加载：等它真正挂载后再断言
    await waitFor(() => renderer.container.querySelector('.diff-viewer') !== null)

    expect(renderer.container.querySelector('.diff-viewer')).not.toBeNull()
    // 会话级聚合视图逐文件路由消息各异，文件头仍可按自身 hunk 折叠，但不提供审查按钮
    const fileHeader = renderer.container.querySelector('.diff-file__header')
    expect(fileHeader?.querySelector('button.diff-file__toggle')?.getAttribute('aria-expanded')).toBe('false')
    const reviewBtn = Array.from(renderer.container.querySelectorAll('button'))
      .find(b => b.textContent === '审查')
    expect(reviewBtn).toBeUndefined()
    const accept = renderer.container.querySelector<HTMLButtonElement>('.diff-action-btn--accept')
    expect(accept).not.toBeNull()
    act(() => accept!.click())
    await flushAsync()

    expect(mockInvoke).toHaveBeenCalledWith('accept-file', {
      sessionId: 'sess-child',
      messageId: 'msg-early',
      filePath: 'src/a.ts'
    })
    renderer.unmount()
  })

  it('子代理权限请求锚定到父会话视图的对应活动行，可拒绝并送达子 run', async () => {
    useChatStore.setState({ currentSessionId: 'sess-parent', sessions: [{
      id: 'sess-child', kind: 'subagent', workspaceRoot: '/ws', mode: 'default',
      createdAt: 1, updatedAt: 1, messageCount: 0,
      subagent: {
        lineage: { parentSessionId: 'sess-parent', depth: 1 },
        profile: { profileId: 'explore', name: 'Explore', permissionCeiling: 'read_only' }
      }
    }] })
    useRunStore.getState().selectSession('sess-parent')
    const snapshot = makeRunSnapshot({
      sessionId: 'sess-child', runId: 'internal-run-id', messageId: 'msg-child', status: 'waiting_user',
      pendingInteractions: [{
        interactionId: 'perm-child', runId: 'internal-run-id', sessionId: 'sess-child', messageId: 'msg-child',
        type: 'permission', status: 'pending', version: 1, createdAt: 1,
        payload: { requestId: 'perm-child', toolName: 'bash', args: { command: 'npm test' }, riskLevel: 'low', reason: '运行测试命令' }
      }]
    })
    publishRunSnapshot(snapshot)
    await useRunStore.getState().refreshInteractionProjection()
    mockInvoke.mockImplementation(async (channel: string) => {
      if (channel === 'respond-permission') return { ok: true }
      if (channel === 'run:get-snapshot') return { snapshot, waitingSessions: [] }
      return undefined
    })

    const renderer = renderDom(
      <SubagentActivityRow projection={baseProjection({ status: 'waiting_user' })} />
    )
    const bar = renderer.container.querySelector('.subagent-activity-row__permission')
    expect(bar).not.toBeNull()
    expect(bar).not.toBeNull()
    expect(bar?.textContent ?? '').toContain('运行测试命令')
    expect(bar?.textContent ?? '').toContain('npm test')

    const deny = renderer.container.querySelector<HTMLButtonElement>(
      '.inline-perm__btn--deny'
    )
    expect(deny).not.toBeNull()
    act(() => deny!.click())
    await flushAsync()

    expect(mockInvoke).toHaveBeenCalledWith(
      'respond-permission',
      expect.objectContaining({
        requestId: 'perm-child',
        decision: 'deny',
        interactionId: 'perm-child',
        expectedVersion: 1
      })
    )
    expect(useAgentStore.getState().pendingPermissionRequest?.requestId).toBe('perm-child')
    expect(renderer.container.querySelector('.subagent-activity-row__permission')).not.toBeNull()
    await act(async () => {
      publishRunSnapshot({ ...snapshot, status: 'running', sequence: 2, pendingInteractions: [] })
      await useRunStore.getState().refreshInteractionProjection()
    })
    expect(renderer.container.querySelector('.subagent-activity-row__permission')).toBeNull()
    expect(useAgentStore.getState().pendingPermissionRequest).toBeNull()
    renderer.unmount()
  })

  it('其他会话的权限请求不锚定到本行', () => {
    useAgentStore.getState().handlePermissionRequest({
      messageId: 'msg-x',
      requestId: 'perm-x',
      toolName: 'bash',
      args: {},
      riskLevel: 'low',
      reason: '',
      sessionId: 'sess-other'
    })
    const renderer = renderDom(
      <SubagentActivityRow projection={baseProjection({ status: 'waiting_user' })} />
    )
    expect(renderer.container.querySelector('.subagent-activity-row__permission')).toBeNull()
    renderer.unmount()
  })

  it('没有结构化 lineage 时保留旧 task ToolTraceRow', () => {
    const renderer = renderDom(
      <SubagentToolRow
        toolCallId="legacy-call"
        name="task"
        status="success"
        result="[子代理 explore / old]\nlegacy summary"
      />
    )
    expect(renderer.container.querySelector('.tool-trace-row')).not.toBeNull()
    renderer.unmount()
  })

})
