// @vitest-environment jsdom
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderDom, waitFor } from '../../../unit/renderer/renderDom'
import { LearningEmptyState } from '../../../../src/renderer/features/learning/LearningEmptyState'
import { RecentChangesChip } from '../../../../src/renderer/features/learning/RecentChangesChip'
import { LearningOutlinePane } from '../../../../src/renderer/features/learning/outline/LearningOutlinePane'
import { useLearningStore } from '../../../../src/renderer/features/learning/useLearningStore'
import type { LearningChangeSummary } from '../../../../src/shared/learning/changes'
import type { LearningSurfaceProjection } from '../../../../src/shared/learning/surface'

vi.mock('@astryxdesign/core/Popover', () => ({
  Popover: ({
    children,
    content,
    isOpen,
    onOpenChange,
    label
  }: {
    children: React.ReactNode
    content: React.ReactNode
    isOpen?: boolean
    onOpenChange?: (open: boolean) => void
    label?: string
  }) => (
    <div>
      <div onClick={() => onOpenChange?.(!isOpen)}>{children}</div>
      {isOpen ? (
        <div role="dialog" aria-label={label}>
          {content}
        </div>
      ) : null}
    </div>
  )
}))

const invoke = vi.fn()
const on = vi.fn(() => () => {})

const SAMPLE_CHANGES: LearningChangeSummary[] = [
  {
    source: { source: 'git_commit', sha: 'a'.repeat(40) },
    title: 'feat(ui): 优化工作台明度对比',
    createdAt: 1_700_000_000_000,
    fileCount: 4,
    hasCompleteDiff: true
  },
  {
    source: { source: 'nova_turn', devSessionId: 'dev-1', devMessageId: 'msg-1' },
    title: '重构保存入口',
    createdAt: 1_700_000_100_000,
    fileCount: 2,
    hasCompleteDiff: true
  }
]

function makeProjection(sessionId: string): LearningSurfaceProjection {
  return {
    sessionId,
    workspaceRoot: '/project/nova-agent',
    projectionRevision: 1,
    cursorVersion: 1,
    clearGeneration: 0,
    selectedNodeId: null,
    currentCheckpointId: null,
    questions: [],
    topicStarts: [],
    nodeProgress: [],
    project: { suggestedNodeId: null, missingPrerequisiteNodeIds: [], misconceptions: [] },
    profile: { background: null, goal: null, depth: 'default', onboardingSeen: true },
    build: { status: 'idle' },
    tree: { knowledgeRevision: null, nodes: [], edges: [] }
  }
}

describe('学习空态与按需最近改动入口', () => {
  beforeEach(() => {
    invoke.mockReset()
    on.mockClear()
    Object.assign(window, { api: { invoke, on } })
    useLearningStore.setState({
      sessionId: 'learn-1',
      status: 'ready',
      error: null,
      projection: makeProjection('learn-1'),
      commandPending: false,
      commandError: null,
      drafts: {}
    })
  })

  it('空状态不再平铺最近改动，且输入草稿时隐去底部起点建议', () => {
    const onSend = vi.fn()
    const view = renderDom(
      <LearningEmptyState
        workspaceRoot="/project/nova-agent"
        firstTopic={null}
        continueLearning={false}
        profile={makeProjection('learn-1').profile}
        hasDraft={false}
        disabled={false}
        onSelectTopic={() => {}}
        onSendMessage={onSend}
        onSelectBackground={() => {}}
      >
        <div data-testid="composer-slot" />
      </LearningEmptyState>
    )
    try {
      expect(invoke).not.toHaveBeenCalled()
      expect(view.container.querySelector('[aria-label="最近的改动"]')).toBeNull()
      const suggestions = view.container.querySelector('.learning-empty__suggestions')
      expect(suggestions?.getAttribute('data-hidden')).toBeNull()
      const firstBtn = view.container.querySelector<HTMLButtonElement>('.learning-empty__suggestion')
      expect(firstBtn?.disabled).toBe(false)
      act(() => {
        firstBtn!.click()
      })
      expect(onSend).toHaveBeenCalledWith('画出项目全景与技术栈沙盘')

      view.render(
        <LearningEmptyState
          workspaceRoot="/project/nova-agent"
          firstTopic={null}
          continueLearning={false}
          profile={makeProjection('learn-1').profile}
          hasDraft={true}
          disabled={false}
          onSelectTopic={() => {}}
          onSendMessage={onSend}
          onSelectBackground={() => {}}
        >
          <div data-testid="composer-slot" />
        </LearningEmptyState>
      )
      expect(suggestions?.getAttribute('data-hidden')).toBe('true')
      expect(view.container.querySelector<HTMLButtonElement>('.learning-empty__suggestion')?.disabled).toBe(true)
    } finally {
      view.unmount()
    }
  })

  it('最近改动 chip 未展开时不查询，展开后按需加载、筛选并在选中后收起发送命令', async () => {
    invoke.mockImplementation((channel: string) => {
      if (channel === 'learning:list-changes') return Promise.resolve(SAMPLE_CHANGES)
      if (channel === 'learning:command') return Promise.resolve({ ok: true })
      if (channel === 'learning:get-surface') return Promise.resolve(makeProjection('learn-1'))
      return Promise.resolve(undefined)
    })

    const view = renderDom(<RecentChangesChip sessionId="learn-1" disabled={false} />)
    try {
      expect(invoke).not.toHaveBeenCalled()
      const trigger = view.container.querySelector<HTMLButtonElement>('[data-testid="learning-recent-changes-trigger"]')!
      await act(async () => {
        trigger.click()
        await Promise.resolve()
      })

      await waitFor(() => Boolean(view.container.textContent?.includes('重构保存入口')))
      expect(view.container.textContent).toContain('feat(ui): 优化工作台明度对比')
      expect(invoke).toHaveBeenCalledWith('learning:list-changes', { sessionId: 'learn-1' })

      const searchInput = view.container.querySelector<HTMLInputElement>('input[aria-label="筛选改动"]')!
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, '保存入口')
        searchInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const items = view.container.querySelectorAll<HTMLButtonElement>('.learning-recent-changes__item')
      expect(items).toHaveLength(1)
      expect(items[0]!.textContent).toContain('重构保存入口')
      expect(items[0]!.textContent).not.toContain('·')

      await act(async () => {
        items[0]!.click()
        await Promise.resolve()
      })
      expect(view.container.querySelector('[role="dialog"]')).toBeNull()
      await waitFor(() => invoke.mock.calls.some(call => call[0] === 'learning:command'))
      expect(invoke).toHaveBeenCalledWith(
        'learning:command',
        expect.objectContaining({
          sessionId: 'learn-1',
          command: expect.objectContaining({
            action: { type: 'explain_change', source: 'nova_turn', devSessionId: 'dev-1', devMessageId: 'msg-1' }
          })
        })
      )
    } finally {
      view.unmount()
    }
  })

  it('无大纲时右侧面板也提供折叠的最近改动入口，仅展开后拉取', async () => {
    invoke.mockImplementation((channel: string) => {
      if (channel === 'learning:list-changes') return Promise.resolve(SAMPLE_CHANGES)
      return Promise.resolve(undefined)
    })

    const view = renderDom(<LearningOutlinePane sessionId="learn-1" />)
    try {
      const details = view.container.querySelector<HTMLDetailsElement>('.learning-outline__changes')
      expect(details).not.toBeNull()
      expect(details!.open).toBe(false)
      expect(invoke).not.toHaveBeenCalled()

      await act(async () => {
        details!.open = true
        details!.dispatchEvent(new Event('toggle'))
        await Promise.resolve()
      })
      await waitFor(() => Boolean(view.container.textContent?.includes('重构保存入口')))
      expect(invoke).toHaveBeenCalledWith('learning:list-changes', { sessionId: 'learn-1' })
    } finally {
      view.unmount()
    }
  })
})
