// @vitest-environment jsdom

import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubagentActivityProjection } from '../../../src/shared/subagents'
import { SubagentSection } from '../../../src/renderer/features/session-status/SubagentSection'
import { useLayoutStore } from '../../../src/renderer/stores/useLayoutStore'
import { useRunStore } from '../../../src/renderer/stores/useRunStore'
import { act, renderDom } from './renderDom'

const mockInvoke = vi.fn()

function makeAgent(
  index: number,
  overrides: Partial<SubagentActivityProjection> = {}
): SubagentActivityProjection {
  const nicknames = ['柠檬', '草莓', '橘子', '葡萄', '西瓜', '樱桃']
  return {
    childSessionId: `child-${index}`,
    childRunId: `run-${index}`,
    parentSessionId: 'sess-1',
    parentToolCallId: `call-${index}`,
    nickname: nicknames[index % nicknames.length]!,
    title: `任务 ${index}`,
    profile: { profileId: 'explore', name: 'Explore', permissionCeiling: 'read_only' },
    status: 'running',
    startedAt: index * 1_000,
    artifactCount: 0,
    ...overrides
  }
}

describe('SubagentSection', () => {
  beforeEach(() => {
    useRunStore.getState().resetForTests()
    useLayoutStore.getState().closeInspector()
    mockInvoke.mockReset()
    // @ts-expect-error jsdom 测试环境挂载 bridge
    global.window.api = { invoke: mockInvoke } as never
  })

  it('按等待授权→运行中→其余（最近优先）排序，默认最多展示 4 行，支持原地展开并在切会话后重置', () => {
    const agents: SubagentActivityProjection[] = [
      makeAgent(1, { status: 'interrupted', completedAt: 100 }),
      makeAgent(2, { status: 'running', startedAt: 200 }),
      makeAgent(3, { status: 'waiting_user', startedAt: 50 }),
      makeAgent(4, { status: 'running', startedAt: 500 }),
      makeAgent(5, { status: 'interrupted', completedAt: 400 }),
      makeAgent(6, { status: 'queued', startedAt: 300 })
    ]

    const renderer = renderDom(<SubagentSection sessionId="sess-1" subagents={agents} />)
    const section = renderer.container.querySelector('section[aria-label="子代理"]')!
    expect(section).not.toBeNull()

    // 标题只带总数；仅需要用户处理的状态（等待授权、失败）以醒目片段补充
    expect(section.querySelector('.overview-section__count')?.textContent).toMatch(/^6/)
    const segments = [...section.querySelectorAll('.subagent-section__segment')].map((el) => el.textContent)
    expect(segments).toEqual(['1 等待授权'])

    // 默认最多 4 行，按 waiting_user(3) -> running/queued 按最近优先(4, 6, 2)
    const rowNames = () =>
      [...section.querySelectorAll('.subagent-name-chip')].map((el) => el.textContent)
    expect(rowNames()).toEqual([agents[2]!.nickname, agents[3]!.nickname, agents[5]!.nickname, agents[1]!.nickname])

    // 不含 @提及、agent-dot 与嵌套按钮
    expect(section.textContent).not.toContain('@提及')
    expect(section.querySelector('.session-status__agent-dot')).toBeNull()
    expect(section.querySelector('button button')).toBeNull()

    // 原地展开查看全部 6 个
    const more = section.querySelector<HTMLButtonElement>('.subagent-section__more')!
    expect(more.textContent).toBe('查看全部 6 个')
    act(() => more.click())
    expect(rowNames()).toEqual([
      agents[2]!.nickname,
      agents[3]!.nickname,
      agents[5]!.nickname,
      agents[1]!.nickname,
      agents[4]!.nickname,
      agents[0]!.nickname
    ])

    // 切换 sessionId 后展开态重置回 4 行
    renderer.render(<SubagentSection sessionId="sess-2" subagents={agents} />)
    expect(section.querySelectorAll('.subagent-roster-row')).toHaveLength(4)
    renderer.unmount()
  })

  it('全部停止支持二次确认（错误强调色）与 2 秒自动回落，并展示停止错误', async () => {
    vi.useFakeTimers()
    try {
      mockInvoke.mockResolvedValueOnce({ requiresConfirmation: true })

      const renderer = renderDom(
        <SubagentSection sessionId="sess-1" subagents={[makeAgent(0, { status: 'running' })]} />
      )
      const findStopBtn = () =>
        [...renderer.container.querySelectorAll<HTMLButtonElement>('.subagent-section__action')].find(
          (btn) => btn.textContent === '全部停止' || btn.textContent === '确认全部停止'
        )!

      expect(findStopBtn().textContent).toBe('全部停止')
      await act(async () => {
        findStopBtn().click()
        await Promise.resolve()
      })
      expect(mockInvoke).toHaveBeenLastCalledWith('subagent:stop-all', {
        parentSessionId: 'sess-1',
        confirmedWrites: false
      })
      expect(findStopBtn().textContent).toBe('确认全部停止')
      expect(findStopBtn().classList.contains('subagent-section__action--confirm')).toBe(true)

      // 2 秒无操作自动回落
      act(() => {
        vi.advanceTimersByTime(2000)
      })
      expect(findStopBtn().textContent).toBe('全部停止')

      // 再次进入确认后第二次点击带 confirmedWrites: true
      mockInvoke.mockResolvedValueOnce({ requiresConfirmation: true }).mockResolvedValueOnce({ requiresConfirmation: false })
      await act(async () => {
        findStopBtn().click()
        await Promise.resolve()
      })
      await act(async () => {
        findStopBtn().click()
        await Promise.resolve()
      })
      expect(mockInvoke).toHaveBeenLastCalledWith('subagent:stop-all', {
        parentSessionId: 'sess-1',
        confirmedWrites: true
      })

      // 失败展示错误提示
      mockInvoke.mockRejectedValueOnce(new Error('停止通道失败'))
      await act(async () => {
        findStopBtn().click()
        await Promise.resolve()
      })
      expect(renderer.container.querySelector('[role="alert"]')?.textContent).toBe('停止通道失败')

      renderer.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('有文件改动时提供汇总 Diff 展开并使用名字胶囊，点击行打开子代理详情', () => {
    const agent = makeAgent(0, {
      status: 'completed',
      fileChanges: [{ filePath: 'src/a.ts', status: 'modified', addedLines: 3, removedLines: 1 }]
    })
    const renderer = renderDom(<SubagentSection sessionId="sess-1" subagents={[agent]} />)
    const diffBtn = [...renderer.container.querySelectorAll<HTMLButtonElement>('.subagent-section__action')].find(
      (btn) => btn.textContent === '汇总 Diff'
    )!
    expect(diffBtn.getAttribute('aria-expanded')).toBe('false')
    act(() => diffBtn.click())
    expect(diffBtn.getAttribute('aria-expanded')).toBe('true')
    expect(renderer.container.querySelector('.subagent-diff-card')).not.toBeNull()
    expect(renderer.container.querySelector('.subagent-name-chip')?.textContent).toBe('柠檬')
    renderer.unmount()
  })
})
