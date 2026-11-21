// @vitest-environment jsdom

import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SubagentInspectorComposer } from '../../../src/renderer/features/inspector/SubagentInspectorComposer'
import type { SubagentActivityProjection } from '../../../src/shared/subagents'
import { act, renderDom } from './renderDom'

const invoke = vi.fn()
const projection: SubagentActivityProjection = {
  parentSessionId: 'parent',
  childSessionId: 'child',
  childRunId: 'run',
  taskLabel: '检查工作区',
  artifactCount: 0,
  profile: { profileId: 'explore', name: 'Explore', permissionCeiling: 'read_only' },
  status: 'interrupted',
  canResume: true
}

function click(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll('button')].find(element => element.textContent?.includes(label))
  if (!button) throw new Error(`找不到 ${label}`)
  return act(async () => button.click())
}

describe('子代理侧栏输入', () => {
  beforeEach(() => {
    invoke.mockReset()
    Object.defineProperty(window, 'api', { configurable: true, value: { invoke } })
  })

  it('恢复携带补充指令，确认前展示待核对工具', async () => {
    invoke.mockResolvedValueOnce({ kind: 'needs_confirmation', uncertainTools: [{ toolName: 'write', target: 'a.ts' }] })
      .mockResolvedValueOnce({ kind: 'accepted', runId: 'next' }).mockResolvedValueOnce([])
    const setDraft = vi.fn()
    const { container, unmount } = renderDom(
      <SubagentInspectorComposer projection={projection} draft="检查改动后再继续" setDraft={setDraft} />
    )
    await click(container, '原地续跑')
    expect(container.textContent).toContain('write a.ts')
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(setDraft).not.toHaveBeenCalled()
    await click(container, '确认并继续')
    expect(invoke).toHaveBeenLastCalledWith('subagent:list-projections', { parentSessionId: 'parent' })
    expect(invoke).toHaveBeenNthCalledWith(2, 'subagent:interact', {
      kind: 'resume', parentSessionId: 'parent', childSessionId: 'child', resumeRunId: 'run',
      note: '检查改动后再继续', acknowledgeUncertainTools: true
    })
    expect(setDraft).toHaveBeenCalledWith('', '检查改动后再继续')
    unmount()
  })

  it('引导目标刚结束时保留草稿，等待用户主动追问', async () => {
    invoke.mockResolvedValueOnce({ kind: 'steering', outcome: { status: 'already_finished', hint: '子任务已结束' } })
    const setDraft = vi.fn()
    const { container, unmount } = renderDom(
      <SubagentInspectorComposer projection={{ ...projection, status: 'running', canResume: false }} draft="核对边界" setDraft={setDraft} />
    )
    await click(container, '发送引导')
    expect(invoke).toHaveBeenCalledWith('subagent:interact', {
      kind: 'steer', parentSessionId: 'parent', childSessionId: 'child', expectedRunId: 'run', content: '核对边界'
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('子任务已结束')
    expect(setDraft).not.toHaveBeenCalled()
    unmount()
  })
})
