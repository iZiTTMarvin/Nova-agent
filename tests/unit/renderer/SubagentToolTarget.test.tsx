// @vitest-environment jsdom

import React from 'react'
import { beforeEach, describe, expect, it } from 'vitest'
import type { SubagentActivityProjection } from '../../../src/shared/subagents'
import { ToolTraceRow } from '../../../src/renderer/features/chat/ToolTraceRow'
import { getActivityHeadline } from '../../../src/renderer/features/chat/toolTraceDisplay'
import { useSubagentProjectionStore } from '../../../src/renderer/features/subagents/projection'
import { useLayoutStore } from '../../../src/renderer/stores/useLayoutStore'
import { act, renderDom } from './renderDom'

function makeProj(
  overrides: Partial<SubagentActivityProjection>
): SubagentActivityProjection {
  return {
    childSessionId: 'sess-1',
    childRunId: 'run-1',
    parentSessionId: 'sess-parent',
    parentToolCallId: 'call-1',
    nickname: '柠檬',
    title: '任务标题',
    profile: { profileId: 'explore', name: 'Explore', permissionCeiling: 'read_only' },
    status: 'running',
    artifactCount: 0,
    ...overrides
  }
}

describe('SubagentToolTarget 与活动组纯文本摘要', () => {
  beforeEach(() => {
    useSubagentProjectionStore.getState().resetForTests()
    useLayoutStore.getState().closeInspector()
  })

  it('task_wait 进行中展示等待与可点击胶囊，且在 ToolTraceRow 内无按钮嵌套', () => {
    useSubagentProjectionStore.getState().hydrateParent('sess-parent', [
      makeProj({ childSessionId: 'sess-1', childRunId: 'run-1', nickname: '柠檬' }),
      makeProj({ childSessionId: 'sess-2', childRunId: 'run-2', nickname: '草莓' })
    ])

    const renderer = renderDom(
      <ToolTraceRow
        toolCallId="wait-1"
        name="task_wait"
        args={{ run_ids: ['run-1', 'run-2', 'missing-run'] }}
        status="running"
        sessionId="sess-parent"
      />
    )
    expect(renderer.container.querySelector('button button')).toBeNull()
    const target = renderer.container.querySelector('.subagent-tool-target')!
    expect(target.textContent).toContain('等待')
    const chips = [...target.querySelectorAll<HTMLButtonElement>('.subagent-name-chip')]
    expect(chips.map((c) => c.textContent)).toEqual(['柠檬', '草莓'])

    act(() => chips[1]!.click())
    expect(useLayoutStore.getState().subagentTarget).toEqual({
      parentSessionId: 'sess-parent',
      childSessionId: 'sess-2'
    })
    renderer.unmount()
  })

  it('task_wait 结束后按结果 JSON 分组显示已完成与仍在运行，格式损坏时安全降级', () => {
    useSubagentProjectionStore.getState().hydrateParent('sess-parent', [
      makeProj({ childSessionId: 'sess-1', childRunId: 'run-1', nickname: '柠檬', status: 'completed' }),
      makeProj({ childSessionId: 'sess-2', childRunId: 'run-2', nickname: '草莓', status: 'completed' }),
      makeProj({ childSessionId: 'sess-3', childRunId: 'run-3', nickname: '水獭', status: 'running' })
    ])

    const mixed = renderDom(
      <ToolTraceRow
        toolCallId="wait-2"
        name="task_wait"
        args={{ run_ids: ['run-1', 'run-2', 'run-3'] }}
        status="success"
        sessionId="sess-parent"
        result={JSON.stringify({
          ok: true,
          reason: 'ready',
          targets: [
            { runId: 'run-1', childSessionId: 'sess-1', status: 'completed' },
            { runId: 'run-2', childSessionId: 'sess-2', status: 'completed' },
            { runId: 'run-3', childSessionId: 'sess-3', status: 'running' }
          ]
        })}
      />
    )
    const text = mixed.container.querySelector('.subagent-tool-target')?.textContent ?? ''
    expect(text).toContain('柠檬')
    expect(text).toContain('草莓')
    expect(text).toContain('已完成')
    expect(text).toContain('水獭')
    expect(text).toContain('仍在运行')
    mixed.unmount()

    // 全部 id 无法解析时回退纯文本
    const unknown = renderDom(
      <ToolTraceRow
        toolCallId="wait-3"
        name="task_wait"
        args={{ run_ids: ['x1', 'x2'] }}
        status="success"
        sessionId="sess-parent"
        result="not-valid-json{"
      />
    )
    expect(unknown.container.querySelector('.subagent-tool-target')?.textContent).toBe('等待 2 个子代理')
    unknown.unmount()
  })

  it('subagent_read 按 operation 与状态展示查看进展或读取结果并渲染胶囊', () => {
    useSubagentProjectionStore.getState().hydrateParent('sess-parent', [
      makeProj({ childSessionId: 'sess-1', childRunId: 'run-1', nickname: '柠檬' })
    ])

    const inspectRunning = renderDom(
      <ToolTraceRow
        toolCallId="read-1"
        name="subagent_read"
        args={{ child_session_id: 'sess-1', operation: 'inspect' }}
        status="running"
        sessionId="sess-parent"
      />
    )
    expect(inspectRunning.container.querySelector('.subagent-tool-target')?.textContent).toBe(
      '正在查看柠檬的进展'
    )
    inspectRunning.unmount()

    const readDone = renderDom(
      <ToolTraceRow
        toolCallId="read-2"
        name="subagent_read"
        args={{ child_session_id: 'sess-1', operation: 'read' }}
        status="success"
        sessionId="sess-parent"
      />
    )
    expect(readDone.container.querySelector('.subagent-tool-target')?.textContent).toBe(
      '已读取柠檬的结果'
    )
    readDone.unmount()
  })

  it('活动组折叠头纯字符串摘要只写数量与子代理术语，不上色不带名字', () => {
    expect(
      getActivityHeadline([
        { toolName: 'task_wait', status: 'success' },
        { toolName: 'task_wait', status: 'success' }
      ])
    ).toBe('等待 2 个子代理')
    expect(getActivityHeadline([{ toolName: 'subagent_read', status: 'success' }])).toBe('回读子代理')
  })
})
