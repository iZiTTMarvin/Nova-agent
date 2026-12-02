// @vitest-environment jsdom

import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SubagentInspectorComposer } from '../../../src/renderer/features/inspector/SubagentInspectorComposer'
import type { SubagentActivityProjection } from '../../../src/shared/subagents'
import { act, renderDom } from './renderDom'

const invoke = vi.fn()
const baseProjection: SubagentActivityProjection = {
  parentSessionId: 'parent',
  childSessionId: 'child',
  childRunId: 'run',
  nickname: '柠檬',
  title: '检查工作区',
  artifactCount: 0,
  profile: { profileId: 'explore', name: 'Explore', permissionCeiling: 'read_only' },
  status: 'interrupted',
  canResume: true
}

function clickButton(container: HTMLElement, matcher: string) {
  const button = [...container.querySelectorAll('button')].find(
    element =>
      element.getAttribute('aria-label') === matcher ||
      element.textContent?.includes(matcher)
  )
  if (!button) throw new Error(`找不到按钮: ${matcher}`)
  return act(async () => button.click())
}

describe('子代理侧栏输入', () => {
  beforeEach(() => {
    invoke.mockReset()
    Object.defineProperty(window, 'api', { configurable: true, value: { invoke } })
  })

  it('恢复携带补充指令，确认前展示待核对工具并使用紧凑单行输入', async () => {
    invoke
      .mockResolvedValueOnce({
        kind: 'needs_confirmation',
        uncertainTools: [{ toolName: 'write', target: 'a.ts' }]
      })
      .mockResolvedValueOnce({ kind: 'accepted', runId: 'next' })
      .mockResolvedValueOnce([])
    const setDraft = vi.fn()
    const { container, unmount } = renderDom(
      <SubagentInspectorComposer
        projection={baseProjection}
        draft="检查改动后再继续"
        setDraft={setDraft}
      />
    )

    const textarea = container.querySelector('textarea')
    expect(textarea?.getAttribute('rows')).toBe('1')
    expect(textarea?.getAttribute('placeholder')).toBe('补充续跑要求(可选)')
    expect(textarea?.disabled).toBe(false)

    await clickButton(container, '续跑')
    expect(container.textContent).toContain('write a.ts')
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(setDraft).not.toHaveBeenCalled()

    await clickButton(container, '确认并继续')
    expect(invoke).toHaveBeenLastCalledWith('subagent:list-projections', {
      parentSessionId: 'parent'
    })
    expect(invoke).toHaveBeenNthCalledWith(2, 'subagent:interact', {
      kind: 'resume',
      parentSessionId: 'parent',
      childSessionId: 'child',
      resumeRunId: 'run',
      note: '检查改动后再继续',
      acknowledgeUncertainTools: true
    })
    expect(setDraft).toHaveBeenCalledWith('', '检查改动后再继续')
    unmount()
  })

  it('活跃可引导态使用补充一句占位与发送补充按钮，目标刚结束时保留草稿', async () => {
    invoke.mockResolvedValueOnce({
      kind: 'steering',
      outcome: { status: 'already_finished', hint: '子代理已结束' }
    })
    const setDraft = vi.fn()
    const { container, unmount } = renderDom(
      <SubagentInspectorComposer
        projection={{ ...baseProjection, status: 'running', canResume: false }}
        draft="核对边界"
        setDraft={setDraft}
      />
    )

    const textarea = container.querySelector('textarea')
    expect(textarea?.getAttribute('placeholder')).toBe('补充一句…')

    await clickButton(container, '发送补充')
    expect(invoke).toHaveBeenCalledWith('subagent:interact', {
      kind: 'steer',
      parentSessionId: 'parent',
      childSessionId: 'child',
      expectedRunId: 'run',
      content: '核对边界'
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('子代理已结束')
    expect(setDraft).not.toHaveBeenCalled()
    unmount()
  })

  it('终态可追问使用继续追问占位与追问按钮', async () => {
    invoke
      .mockResolvedValueOnce({ kind: 'accepted', runId: 'run-2' })
      .mockResolvedValueOnce([])
    const setDraft = vi.fn()
    const { container, unmount } = renderDom(
      <SubagentInspectorComposer
        projection={{ ...baseProjection, status: 'completed', canResume: false }}
        draft="再核对一下边界条件"
        setDraft={setDraft}
      />
    )

    const textarea = container.querySelector('textarea')
    expect(textarea?.getAttribute('placeholder')).toBe('继续追问…')

    await clickButton(container, '追问')
    expect(invoke).toHaveBeenNthCalledWith(1, 'subagent:interact', {
      kind: 'followup',
      parentSessionId: 'parent',
      childSessionId: 'child',
      expectedRunId: 'run',
      content: '再核对一下边界条件'
    })
    expect(setDraft).toHaveBeenCalledWith('', '再核对一下边界条件')
    unmount()
  })

  it('不可继续的子代理禁用输入并展示对应占位文案', () => {
    for (const status of ['record_missing', 'interrupted'] as const) {
      const { container, unmount } = renderDom(
        <SubagentInspectorComposer
          projection={{ ...baseProjection, status, canResume: false }}
          draft=""
          setDraft={vi.fn()}
        />
      )
      const textarea = container.querySelector('textarea')
      const sendButton = container.querySelector<HTMLButtonElement>('button[type="submit"]')
      expect(textarea?.disabled).toBe(true)
      expect(textarea?.getAttribute('placeholder')).toBe('该子代理已不能继续')
      expect(sendButton?.disabled).toBe(true)
      unmount()
    }
  })

  it('回车直接提交，组合输入期间拦截回车，Shift+Enter 不提交', async () => {
    invoke.mockResolvedValue({ kind: 'steering', outcome: { status: 'steered', submissionId: 'sub-1' } })
    const setDraft = vi.fn()
    const { container, unmount } = renderDom(
      <SubagentInspectorComposer
        projection={{ ...baseProjection, status: 'running', canResume: false }}
        draft="先检查日志"
        setDraft={setDraft}
      />
    )
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!

    // Shift+Enter 换行不触发提交
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }))
    })
    expect(invoke).not.toHaveBeenCalled()

    // IME 组合期间的 Enter 不触发提交
    await act(async () => {
      const composingEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      Object.defineProperty(composingEvent, 'isComposing', { value: true })
      textarea.dispatchEvent(composingEvent)
    })
    expect(invoke).not.toHaveBeenCalled()

    // 普通 Enter 提交引导
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith('subagent:interact', {
      kind: 'steer',
      parentSessionId: 'parent',
      childSessionId: 'child',
      expectedRunId: 'run',
      content: '先检查日志'
    })
    unmount()
  })
})
