// @vitest-environment jsdom

import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SubagentSessionHeader } from '../../../src/renderer/features/subagents/SubagentSessionHeader'
import { useSubagentProjectionStore } from '../../../src/renderer/features/subagents/projection'
import { resetAgentStoreForTests, useAgentStore } from '../../../src/renderer/stores/useAgentStore'
import { resetChatStoreForTests, useChatStore } from '../../../src/renderer/stores/useChatStore'
import type { Session } from '../../../src/shared/session/types'
import type { SubagentActivityProjection } from '../../../src/shared/subagents'
import { act, renderDom } from './renderDom'

const mockInvoke = vi.fn()

// @ts-expect-error test environment
global.window.api = { invoke: mockInvoke }

const session: Session = {
  id: 'child-session',
  kind: 'subagent',
  workspaceRoot: 'D:/workspace',
  mode: 'default',
  createdAt: 1,
  updatedAt: 1,
  messageCount: 1,
  subagent: {
    lineage: {
      parentSessionId: 'parent-session',
      depth: 1
    },
    profile: {
      profileId: 'explore',
      name: 'Explore',
      permissionCeiling: 'read_only'
    }
  }
}

const projection: SubagentActivityProjection = {
  childSessionId: session.id,
  childRunId: 'child-run',
  parentSessionId: 'parent-session',
  parentToolCallId: 'parent-tool-call',
  taskLabel: 'inspect the durable session history',
  profile: session.subagent.profile,
  status: 'running',
  sequence: 2,
  startedAt: 1,
  artifactCount: 0
}

function makeInterruptedProjection(overrides: Partial<SubagentActivityProjection> = {}): SubagentActivityProjection {
  return {
    childSessionId: session.id,
    childRunId: 'interrupted-run',
    parentSessionId: 'parent-session',
    parentToolCallId: 'parent-tool-call',
    taskLabel: 'was interrupted',
    profile: session.subagent.profile,
    status: 'interrupted', canResume: true,
    sequence: 3,
    startedAt: 1,
    artifactCount: 0,
    ...overrides
  }
}

describe('SubagentSessionHeader', () => {
  beforeEach(() => {
    resetChatStoreForTests()
    resetAgentStoreForTests()
    useSubagentProjectionStore.getState().resetForTests()
    mockInvoke.mockReset()
    mockInvoke.mockImplementation(async (channel) => channel === 'subagent:interact'
      ? { kind: 'accepted', runId: 'new-run' } : [])
  })

  it('展示持久化原始任务，并将返回与停止路由到正确 owner', () => {
    const selectSession = vi.fn().mockResolvedValue(undefined)
    const cancelExecution = vi.fn().mockResolvedValue(undefined)
    useChatStore.setState({
      sessions: [session],
      currentSessionId: session.id,
      selectSession
    })
    useAgentStore.setState({ cancelExecution })
    useSubagentProjectionStore.getState().hydrateParent('parent-session', [projection])

    const renderer = renderDom(
      <SubagentSessionHeader originalTask="inspect the durable session history" />
    )

    const output = renderer.container.textContent ?? ''
    expect(output).toContain('inspect the durable session history')
    expect(output).toContain('只读')

    const backButton = Array.from(renderer.container.querySelectorAll('button'))
      .find(button => button.textContent?.includes('返回父任务'))
    const stopButton = renderer.container.querySelector<HTMLButtonElement>('button[aria-label="停止子代理 Explore"]')
    expect(backButton).toBeDefined()
    expect(stopButton).not.toBeNull()
    act(() => {
      backButton!.click()
      stopButton!.click()
    })
    expect(selectSession).toHaveBeenCalledWith('parent-session')
    expect(cancelExecution).toHaveBeenCalledWith('child-run')
    renderer.unmount()
  })

  it('interrupted 状态显示继续按钮，与停止互斥', () => {
    const selectSession = vi.fn().mockResolvedValue(undefined)
    useChatStore.setState({
      sessions: [session],
      currentSessionId: session.id,
      selectSession
    })
    const interrupted = makeInterruptedProjection()
    useSubagentProjectionStore.getState().hydrateParent('parent-session', [interrupted])

    const renderer = renderDom(<SubagentSessionHeader />)
    const output = renderer.container.textContent ?? ''
    expect(output).toContain('继续此子任务')
    expect(output).not.toContain('停止')
    renderer.unmount()
  })

  it('点击继续按钮直接恢复指定子会话轮次', async () => {
    vi.useFakeTimers()
    try {
      const selectSession = vi.fn().mockResolvedValue(undefined)
      useChatStore.setState({
        sessions: [session],
        currentSessionId: session.id,
        selectSession
      })
      const interrupted = makeInterruptedProjection()
      useSubagentProjectionStore.getState().hydrateParent('parent-session', [interrupted])

      const renderer = renderDom(<SubagentSessionHeader />)
      const resumeBtn = Array.from(renderer.container.querySelectorAll('button'))
        .find(b => b.textContent?.includes('继续此子任务'))
      expect(resumeBtn).toBeDefined()

      await act(async () => {
        resumeBtn!.click()
        await vi.advanceTimersByTimeAsync(0)
      })

      expect(mockInvoke).toHaveBeenCalledWith('subagent:interact', {
        kind: 'resume',
        parentSessionId: 'parent-session',
        childSessionId: session.id,
        resumeRunId: 'interrupted-run'
      })
      renderer.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('未确认工具先展示清单，用户确认后才提交带确认的恢复', async () => {
    mockInvoke.mockResolvedValueOnce({
      kind: 'needs_confirmation',
      uncertainTools: [{ toolName: 'write', target: 'target.txt' }]
    }).mockResolvedValueOnce({ kind: 'accepted', runId: 'resumed-run' })
      .mockResolvedValueOnce([makeInterruptedProjection()])
    useChatStore.setState({ sessions: [session], currentSessionId: session.id })
    useSubagentProjectionStore.getState().hydrateParent('parent-session', [makeInterruptedProjection()])
    const renderer = renderDom(<SubagentSessionHeader />)
    const click = async (label: string) => {
      const button = Array.from(renderer.container.querySelectorAll('button'))
        .find(item => item.textContent?.includes(label))
      expect(button).toBeDefined()
      await act(async () => button!.click())
    }
    await click('继续此子任务')
    expect(renderer.container.textContent).toContain('write · target.txt')
    expect(mockInvoke).toHaveBeenCalledTimes(1)
    await click('确认并继续此子任务')
    expect(mockInvoke).toHaveBeenCalledWith('subagent:interact', expect.objectContaining({
      acknowledgeUncertainTools: true,
      resumeRunId: 'interrupted-run'
    }))
    expect(renderer.container.textContent).toContain('子任务已接纳')
    renderer.unmount()
  })

  it('拒绝时显示 failed 并可重试', async () => {
    vi.useFakeTimers()
    try {
      mockInvoke.mockResolvedValue({ kind: 'rejected', code: 'model_unavailable', message: '冻结模型不可用' })
      const selectSession = vi.fn().mockResolvedValue(undefined)
      useChatStore.setState({
        sessions: [session],
        currentSessionId: session.id,
        selectSession
      })
      const interrupted = makeInterruptedProjection()
      useSubagentProjectionStore.getState().hydrateParent('parent-session', [interrupted])

      const renderer = renderDom(<SubagentSessionHeader />)
      const resumeBtn = Array.from(renderer.container.querySelectorAll('button'))
        .find(b => b.textContent?.includes('继续此子任务'))

      await act(async () => {
        resumeBtn!.click()
        await vi.advanceTimersByTimeAsync(0)
      })

      expect(renderer.container.textContent).toContain('冻结模型不可用')
      renderer.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('active 状态不显示继续按钮', () => {
    const selectSession = vi.fn().mockResolvedValue(undefined)
    useChatStore.setState({
      sessions: [session],
      currentSessionId: session.id,
      selectSession
    })
    useSubagentProjectionStore.getState().hydrateParent('parent-session', [projection])

    const renderer = renderDom(<SubagentSessionHeader />)
    expect(renderer.container.textContent).not.toContain('继续此子任务')
    renderer.unmount()
  })
})
