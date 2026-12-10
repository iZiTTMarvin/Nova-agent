// @vitest-environment jsdom

import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { batchItemToolCallIdPrefix, type SubagentActivityProjection } from '../../../src/shared/subagents'
import type { RendererToolBlock } from '../../../src/renderer/stores/types'
import { resetChatStoreForTests, useChatStore } from '../../../src/renderer/stores/useChatStore'
import { resetAgentStoreForTests, useAgentStore } from '../../../src/renderer/stores/useAgentStore'
import { useLayoutStore } from '../../../src/renderer/stores/useLayoutStore'
import { useRunStore } from '../../../src/renderer/stores/useRunStore'
import { useSubagentProjectionStore } from '../../../src/renderer/features/subagents/projection'
import { SubagentRosterGroup } from '../../../src/renderer/features/subagents/SubagentRosterGroup'
import { SubagentDiffCard } from '../../../src/renderer/features/subagents/SubagentDiffCard'
import {
  SubagentInstructionRow,
  SubagentReportRow
} from '../../../src/renderer/features/subagents/SubagentCommunicationRow'
import { makeRunSnapshot, publishRunSnapshot } from './runSnapshotFixture'
import { act, renderDom, waitFor } from './renderDom'

const mockInvoke = vi.fn()
const mockOn = vi.fn(() => () => {})

function baseProjection(
  overrides: Partial<SubagentActivityProjection> = {}
): SubagentActivityProjection {
  return {
    childSessionId: 'sess-child',
    childRunId: 'run-child',
    parentSessionId: 'sess-parent',
    parentToolCallId: 'call-task',
    nickname: '柠檬',
    title: '检查运行时边界',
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

function taskBlock(
  toolCallId: string,
  args: Record<string, unknown> = { task: '检查边界' },
  status: 'running' | 'success' | 'error' = 'success'
): RendererToolBlock {
  return {
    type: 'tool',
    toolCallId,
    toolName: 'task',
    arguments: args,
    status
  }
}

function batchBlock(
  toolCallId: string,
  items: Array<{ itemId: string; profileId: string; task: string; description?: string }>,
  status: 'running' | 'success' | 'error' = 'running'
): RendererToolBlock {
  return {
    type: 'tool',
    toolCallId,
    toolName: 'batch_task',
    arguments: { items },
    status
  }
}

function flushAsync(): Promise<void> {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('SubagentRosterGroup', () => {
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
    mockInvoke.mockImplementation((channel: string) => {
      if (channel === 'load-session-messages') return Promise.resolve({ messages: [], hasMore: false })
      if (channel === 'get-session-diffs') {
        return Promise.resolve({ diffs: [], reviews: {}, messageIdByFile: {}, skippedFiles: [] })
      }
      return Promise.resolve(undefined)
    })
  })

  it('单行子代理直接渲染列表行，不套汇总头', () => {
    useSubagentProjectionStore.getState().hydrateParent('sess-parent', [
      baseProjection({ parentToolCallId: 'call-1', status: 'running', completedAt: undefined })
    ])

    const renderer = renderDom(
      <SubagentRosterGroup groupId="call-1" blocks={[taskBlock('call-1', { task: '排查' }, 'running')]} />
    )
    expect(renderer.container.querySelector('.subagent-roster-group__header')).toBeNull()
    const rows = renderer.container.querySelectorAll('.subagent-roster-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.textContent).toContain('柠檬')
    renderer.unmount()
  })

  it('2 个及以上子代理默认折叠并展示汇总头与固定顺序片段，点击展开共用单个计时器', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval')
    try {
      const p1 = baseProjection({
        childSessionId: 'sess-1',
        childRunId: 'run-1',
        parentToolCallId: 'call-1',
        nickname: '柠檬',
        title: '扫描后端',
        status: 'running',
        completedAt: undefined
      })
      const p2 = baseProjection({
        childSessionId: 'sess-2',
        childRunId: 'run-2',
        parentToolCallId: 'call-2',
        nickname: '草莓',
        title: '检查测试',
        status: 'completed'
      })
      const p3 = baseProjection({
        childSessionId: 'sess-3',
        childRunId: 'run-3',
        parentToolCallId: 'call-3',
        nickname: '橘子',
        title: '复核构建',
        status: 'failed',
        failure: { code: 'tool', message: '构建失败' }
      })
      useSubagentProjectionStore.getState().hydrateParent('sess-parent', [p1, p2, p3])

      const renderer = renderDom(
        <SubagentRosterGroup
          groupId="call-1"
          blocks={[taskBlock('call-1'), taskBlock('call-2'), taskBlock('call-3')]}
        />
      )

      const header = renderer.container.querySelector<HTMLButtonElement>('.subagent-roster-group__header')
      expect(header).not.toBeNull()
      expect(header?.getAttribute('aria-expanded')).toBe('false')
      expect(header?.querySelector('.subagent-roster-group__count')?.textContent).toBe('3 个子代理')
      const segmentTexts = [...header!.querySelectorAll('.subagent-roster-group__segment')].map(
        (el) => el.textContent
      )
      expect(segmentTexts).toEqual(['1 运行中', '1 失败', '1 完成'])
      expect(renderer.container.querySelectorAll('.subagent-roster-row')).toHaveLength(0)

      // 整个汇总组只注册一个 1 秒计时器
      expect(setIntervalSpy).toHaveBeenCalledTimes(1)

      act(() => header!.click())
      expect(header?.getAttribute('aria-expanded')).toBe('true')
      expect(renderer.container.querySelectorAll('.subagent-roster-row')).toHaveLength(3)
      renderer.unmount()
    } finally {
      setIntervalSpy.mockRestore()
    }
  })

  it('有子代理等待授权时强制展开并把授权条贴在对应行下方，授权解决后恢复用户折叠选择', async () => {
    useChatStore.setState({
      currentSessionId: 'sess-parent',
      sessions: [
        {
          id: 'sess-child-wait',
          kind: 'subagent',
          workspaceRoot: '/ws',
          mode: 'default',
          createdAt: 1,
          updatedAt: 1,
          messageCount: 0,
          subagent: {
            lineage: { parentSessionId: 'sess-parent', depth: 1 },
            profile: { profileId: 'explore', name: 'Explore', permissionCeiling: 'read_only' }
          }
        }
      ]
    })
    useRunStore.getState().selectSession('sess-parent')

    const waitingSnapshot = makeRunSnapshot({
      sessionId: 'sess-child-wait',
      runId: 'run-wait',
      messageId: 'msg-child',
      status: 'waiting_user',
      pendingInteractions: [
        {
          interactionId: 'perm-child',
          runId: 'run-wait',
          sessionId: 'sess-child-wait',
          messageId: 'msg-child',
          type: 'permission',
          status: 'pending',
          version: 1,
          createdAt: 1,
          payload: {
            requestId: 'perm-child',
            toolName: 'bash',
            args: { command: 'npm test' },
            riskLevel: 'low',
            reason: '运行测试命令'
          }
        }
      ]
    })
    publishRunSnapshot(waitingSnapshot)
    await useRunStore.getState().refreshInteractionProjection()

    mockInvoke.mockImplementation(async (channel: string) => {
      if (channel === 'respond-permission') return { ok: true }
      if (channel === 'run:get-snapshot') return { snapshot: waitingSnapshot, waitingSessions: [] }
      return undefined
    })

    const waitingProj = baseProjection({
      childSessionId: 'sess-child-wait',
      childRunId: 'run-wait',
      parentToolCallId: 'call-w1',
      nickname: '柠檬',
      status: 'waiting_user',
      completedAt: undefined
    })
    const okProj = baseProjection({
      childSessionId: 'sess-child-ok',
      childRunId: 'run-ok',
      parentToolCallId: 'call-w2',
      nickname: '草莓',
      status: 'completed'
    })
    useSubagentProjectionStore.getState().hydrateParent('sess-parent', [waitingProj, okProj])

    const renderer = renderDom(
      <SubagentRosterGroup groupId="call-w1" blocks={[taskBlock('call-w1'), taskBlock('call-w2')]} />
    )

    const header = renderer.container.querySelector<HTMLButtonElement>('.subagent-roster-group__header')!
    expect(header.getAttribute('aria-expanded')).toBe('true')
    const bar = renderer.container.querySelector('.subagent-roster-group__permission')
    expect(bar?.textContent).toContain('运行测试命令')

    // 等待授权期间点击折叠头不会收起阻塞的授权条
    act(() => header.click())
    expect(header.getAttribute('aria-expanded')).toBe('true')

    const deny = renderer.container.querySelector<HTMLButtonElement>('.inline-perm__btn--deny')!
    act(() => deny.click())
    await flushAsync()
    expect(mockInvoke).toHaveBeenCalledWith(
      'respond-permission',
      expect.objectContaining({ requestId: 'perm-child', decision: 'deny' })
    )

    // 授权解决且状态回到 running 后，恢复用户原有的默认折叠选择
    await act(async () => {
      useSubagentProjectionStore.getState().hydrateParent('sess-parent', [
        { ...waitingProj, status: 'running', sequence: 2 },
        okProj
      ])
      publishRunSnapshot({ ...waitingSnapshot, status: 'running', sequence: 2, pendingInteractions: [] })
      await useRunStore.getState().refreshInteractionProjection()
    })
    expect(header.getAttribute('aria-expanded')).toBe('false')
    renderer.unmount()
  })

  it('batch_task 按 items 顺序展示已水合行与未水合占位行', () => {
    const prefix = batchItemToolCallIdPrefix('call-batch')
    useSubagentProjectionStore.getState().hydrateParent('sess-parent', [
      baseProjection({
        childSessionId: 'sess-a',
        childRunId: 'run-a',
        parentToolCallId: `${prefix}abc123:item-1`,
        nickname: '柠檬',
        title: '查路由',
        status: 'running',
        completedAt: undefined
      })
    ])

    const block = batchBlock('call-batch', [
      { itemId: 'item-1', profileId: 'explore', task: '检查路由', description: '查路由' },
      { itemId: 'item-2', profileId: 'explore', task: '检查存储层', description: '查存储' },
      { itemId: 'item-3', profileId: 'review', task: '审查权限边界' }
    ])

    const renderer = renderDom(<SubagentRosterGroup groupId="call-batch" blocks={[block]} />)
    const header = renderer.container.querySelector<HTMLButtonElement>('.subagent-roster-group__header')!
    expect(header.querySelector('.subagent-roster-group__count')?.textContent).toBe('3 个子代理')

    act(() => header.click())
    const rows = renderer.container.querySelectorAll('.subagent-roster-row')
    expect(rows).toHaveLength(3)
    expect(rows[0]?.textContent).toContain('柠檬')
    expect(rows[1]?.classList.contains('subagent-roster-row--placeholder')).toBe(true)
    expect(rows[1]?.textContent).toContain('查存储')
    expect(rows[1]?.textContent).toContain('准备中')
    expect(rows[2]?.classList.contains('subagent-roster-row--placeholder')).toBe(true)
    expect(rows[2]?.textContent).toContain('审查权限边界')
    renderer.unmount()
  })

  it('整组无任何投影时逐块退回 ToolTraceRow', () => {
    const renderer = renderDom(
      <SubagentRosterGroup
        groupId="legacy-call"
        blocks={[
          taskBlock('legacy-call', { task: '旧历史任务' }),
          batchBlock('legacy-batch', [
            { itemId: 'a', profileId: 'explore', task: '任务一' },
            { itemId: 'b', profileId: 'explore', task: '任务二' }
          ], 'success')
        ]}
      />
    )
    expect(renderer.container.querySelector('.subagent-roster-group__header')).toBeNull()
    expect(renderer.container.querySelectorAll('.tool-trace-row')).toHaveLength(2)
    expect(renderer.container.textContent).toContain('并行 2 个子代理')
    renderer.unmount()
  })

  it('通讯行与汇报行使用可点击名字胶囊且无按钮嵌套', () => {
    const proj = baseProjection({
      childSessionId: 'sess-c1',
      childRunId: 'run-c1',
      parentToolCallId: 'call-follow',
      nickname: '草莓',
      resultMessageId: 'msg-res',
      instructionMessageId: 'msg-inst'
    })
    useSubagentProjectionStore.getState().hydrateParent('sess-parent', [proj])

    const report = renderDom(
      <SubagentReportRow
        sessionId="sess-parent"
        block={{
          type: 'runtime_input',
          version: 2,
          inputKind: 'subagent_notification',
          notificationId: 'n1',
          sourceRunId: 'run-c1',
          afterStep: 0,
          order: 0,
          content: 'done'
        }}
      />
    )
    const reportChip = report.container.querySelector<HTMLButtonElement>('.subagent-name-chip')
    expect(reportChip?.tagName).toBe('BUTTON')
    expect(reportChip?.textContent).toBe('草莓')
    expect(reportChip?.closest('button')).toBe(reportChip)
    expect(report.container.querySelector('button button')).toBeNull()
    act(() => reportChip!.click())
    expect(useLayoutStore.getState().subagentTarget).toEqual({
      parentSessionId: 'sess-parent',
      childSessionId: 'sess-c1',
      focusMessageId: 'msg-res'
    })
    report.unmount()

    useLayoutStore.getState().closeInspector()
    const inst = renderDom(
      <SubagentInstructionRow
        sessionId="sess-parent"
        block={{
          type: 'tool',
          toolCallId: 'call-follow',
          toolName: 'task_followup',
          arguments: { child_session_id: 'sess-c1', task: '再核对一遍' },
          status: 'success'
        }}
        fallback={null}
      />
    )
    expect(inst.container.querySelector('button button')).toBeNull()
    const instChip = inst.container.querySelector<HTMLButtonElement>('.subagent-name-chip')!
    expect(instChip.textContent).toBe('草莓')
    act(() => instChip.click())
    expect(useLayoutStore.getState().subagentTarget).toEqual({
      parentSessionId: 'sess-parent',
      childSessionId: 'sess-c1',
      focusMessageId: 'msg-inst'
    })
    inst.unmount()
  })

  it('用户直连补充通知渲染单行轻提示、可点击胶囊、40 码点安全截断与缺省兜底，且不影响普通完成汇报', () => {
    const steerHint = renderDom(
      <SubagentReportRow
        sessionId="sess-parent"
        block={{
          type: 'runtime_input',
          version: 2,
          inputKind: 'subagent_notification',
          notificationId: 'steer_ntf_run1_sub1',
          sourceRunId: 'run-1',
          subject: 'user_steer',
          childSessionId: 'sess-child-1',
          nickname: '柠檬',
          userMessage: '先只检查 runtime\n目录的边界',
          afterStep: 0,
          order: 0,
          content: '[用户直接补充] ...'
        }}
      />
    )
    const hintEl = steerHint.container.querySelector('.subagent-steer-hint')!
    expect(hintEl).not.toBeNull()
    expect(hintEl.getAttribute('data-subject')).toBe('user_steer')
    expect(hintEl.textContent).toBe('你向柠檬补充了一句:「先只检查 runtime 目录的边界」')
    expect(hintEl.textContent).not.toContain('→ 主代理')
    expect(steerHint.container.querySelector('button button')).toBeNull()

    const chip = hintEl.querySelector<HTMLButtonElement>('.subagent-name-chip')!
    expect(chip.tagName).toBe('BUTTON')
    act(() => chip.click())
    expect(useLayoutStore.getState().subagentTarget).toEqual({
      parentSessionId: 'sess-parent',
      childSessionId: 'sess-child-1'
    })
    steerHint.unmount()

    // 超过 40 个 Unicode 码点（含 emoji 代理对）安全截断并加省略号
    const longEmojiMsg = `重点看${'🔍'.repeat(45)}`
    const truncated = renderDom(
      <SubagentReportRow
        sessionId="sess-parent"
        block={{
          type: 'runtime_input',
          version: 2,
          inputKind: 'subagent_notification',
          notificationId: 'steer_ntf_run1_sub2',
          sourceRunId: 'run-1',
          subject: 'user_steer',
          childSessionId: 'sess-child-1',
          nickname: '草莓',
          userMessage: longEmojiMsg,
          afterStep: 0,
          order: 1,
          content: '[用户直接补充] ...'
        }}
      />
    )
    const textSpan = truncated.container.querySelector('.subagent-steer-hint__text')?.textContent ?? ''
    const match = /^补充了一句:「(.*)」$/.exec(textSpan)
    expect(match).not.toBeNull()
    const inner = match![1]!
    expect(Array.from(inner).length).toBeLessThanOrEqual(40)
    expect(inner.endsWith('…')).toBe(true)
    expect(/[\uD800-\uDFFF]/.test(inner.replace(/\p{Emoji_Presentation}/gu, ''))).toBe(false)
    truncated.unmount()

    // 缺省 nickname 与 userMessage 时优雅兜底，不崩溃
    const fallback = renderDom(
      <SubagentReportRow
        sessionId="sess-parent"
        block={{
          type: 'runtime_input',
          version: 2,
          inputKind: 'subagent_notification',
          notificationId: 'steer_ntf_run2_sub3',
          sourceRunId: 'run-unknown',
          subject: 'user_steer',
          afterStep: 0,
          order: 2,
          content: '[用户直接补充] ...'
        }}
      />
    )
    const fallbackChip = fallback.container.querySelector('.subagent-name-chip')
    expect(fallbackChip?.tagName).toBe('SPAN')
    expect(fallbackChip?.textContent).toBe('子代理')
    expect(fallback.container.querySelector('.subagent-steer-hint__text')?.textContent).toBe(
      '补充了一句:「…」'
    )
    fallback.unmount()
  })

  it('终态且有文件改动时 SubagentDiffCard 展示统计、展开并按 messageIdByFile 路由 accept', async () => {
    const fileChanges = Array.from({ length: 6 }, (_, index) => ({
      filePath: `src/file-${index}.ts`,
      status: (index % 2 === 0 ? 'modified' : 'added') as 'modified' | 'added',
      addedLines: index + 1,
      removedLines: index % 2 === 0 ? 1 : 0
    }))
    const listView = renderDom(
      <SubagentDiffCard projection={baseProjection({ status: 'completed', fileChanges })} />
    )
    expect(listView.container.textContent).toContain('6 个文件改动')
    expect(listView.container.querySelectorAll('.subagent-diff-card__file')).toHaveLength(5)
    act(() => listView.container.querySelector<HTMLButtonElement>('.subagent-diff-card__more')!.click())
    expect(listView.container.querySelectorAll('.subagent-diff-card__file')).toHaveLength(6)
    listView.unmount()

    const projectState = {
      diffs: [
        {
          filePath: 'src/a.ts',
          status: 'modified' as const,
          hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, content: '-old\n+new' }]
        }
      ],
      reviews: {},
      messageIdByFile: { 'src/a.ts': 'msg-early' },
      skippedFiles: []
    }
    mockInvoke.mockImplementation((channel: string) => {
      if (channel === 'get-session-diffs') return Promise.resolve(projectState)
      if (channel === 'accept-file') return Promise.resolve()
      return Promise.resolve(undefined)
    })

    const reviewView = renderDom(
      <SubagentDiffCard
        projection={baseProjection({
          status: 'completed',
          fileChanges: [{ filePath: 'src/a.ts', status: 'modified', addedLines: 1, removedLines: 1 }]
        })}
      />
    )
    act(() => reviewView.container.querySelector<HTMLButtonElement>('.subagent-diff-card__review-btn')!.click())
    await flushAsync()
    await act(async () => { await vi.dynamicImportSettled() })
    await waitFor(() => reviewView.container.querySelector('.diff-viewer') !== null)
    act(() => reviewView.container.querySelector<HTMLButtonElement>('.diff-action-btn--accept')!.click())
    await flushAsync()
    expect(mockInvoke).toHaveBeenCalledWith('accept-file', {
      sessionId: 'sess-child',
      messageId: 'msg-early',
      filePath: 'src/a.ts'
    })
    reviewView.unmount()
  })
})
