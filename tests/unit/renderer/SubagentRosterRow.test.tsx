// @vitest-environment jsdom

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunSnapshot } from '../../../src/shared/run/types'
import type { SubagentActivityProjection } from '../../../src/shared/subagents'
import { SubagentRosterRow } from '../../../src/renderer/features/subagents/SubagentRosterRow'
import { useLayoutStore } from '../../../src/renderer/stores/useLayoutStore'
import { useRunStore } from '../../../src/renderer/stores/useRunStore'
import { act, renderDom } from './renderDom'

const rosterRowCss = readFileSync(
  resolve(__dirname, '../../../src/renderer/features/subagents/SubagentRosterRow.css'),
  'utf8'
)

function makeProjection(
  overrides: Partial<SubagentActivityProjection> = {}
): SubagentActivityProjection {
  return {
    childSessionId: 'sess-child',
    childRunId: 'run-child',
    parentSessionId: 'sess-parent',
    parentToolCallId: 'call-1',
    nickname: '柠檬',
    title: '梳理后端基础设施',
    profile: {
      profileId: 'explore',
      name: 'Explore',
      permissionCeiling: 'read_only'
    },
    status: 'running',
    model: { providerId: 'google', modelId: 'gemini-flash' },
    reasoningEffort: 'high',
    startedAt: 10_000,
    artifactCount: 0,
    ...overrides
  }
}

describe('SubagentRosterRow', () => {
  beforeEach(() => {
    useRunStore.getState().resetForTests()
    useLayoutStore.getState().closeInspector()
  })

  it('单按钮行展示状态符号、名字胶囊、仅模型 id、标题与实时动作、diff 与统一计时，不含角色/箭头/嵌套按钮', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval')
    try {
      const snapshot: RunSnapshot = {
        runId: 'run-child',
        kind: 'agent',
        workspaceId: '/ws',
        sessionId: 'sess-child',
        messageId: 'msg-1',
        status: 'running',
        sequence: 2,
        pendingInteractions: [],
        currentAttempt: null,
        progress: { phase: 'tool', label: '调用 read' },
        lastHeartbeatAt: 28_000,
        createdAt: 10_000,
        updatedAt: 28_000,
        turnDraft: {
          messageId: 'msg-1',
          attemptId: 'att-1',
          finalized: false,
          updatedAt: 28_000,
          blocks: [
            {
              type: 'tool',
              toolCallId: 'tc-read',
              toolName: 'read',
              arguments: { path: '/ws/config.py' },
              status: 'running'
            }
          ]
        }
      }
      useRunStore.setState({ snapshotsByRunId: { 'run-child': snapshot } })

      const renderer = renderDom(
        <SubagentRosterRow
          projection={makeProjection({
            fileChanges: [
              { filePath: 'a.ts', status: 'modified', addedLines: 5, removedLines: 2 }
            ]
          })}
          nowMs={28_000}
        />
      )

      const buttons = renderer.container.querySelectorAll('button')
      expect(buttons).toHaveLength(1)
      const rowButton = buttons[0]!
      const chip = rowButton.querySelector('.subagent-name-chip')
      expect(chip?.tagName).toBe('SPAN')
      expect(chip?.textContent).toBe('柠檬')
      expect(chip?.getAttribute('data-hue')).toBe('blue')

      expect(rowButton.querySelector('.subagent-roster-row__model')?.textContent).toBe('gemini-flash')
      expect(rowButton.querySelector('.subagent-roster-row__title')?.textContent).toBe('梳理后端基础设施')
      expect(rowButton.querySelector('.subagent-roster-row__action')?.textContent).toBe('读取 config.py')
      expect(rowButton.querySelector('.subagent-roster-row__diff')?.textContent).toBe('+5 −2')
      expect(rowButton.querySelector('.subagent-roster-row__elapsed')?.textContent).toBe('18s')

      // 角色名、思考强度与 @ 不出现在行内可见文本，角色仅在悬停提示中
      const visibleText = rowButton.textContent ?? ''
      expect(visibleText).not.toContain('Explore')
      expect(visibleText).not.toContain('high')
      expect(visibleText).not.toContain('@')
      expect(rowButton.getAttribute('title')).toContain('Explore')

      // 行自身不注册独立定时器
      expect(setIntervalSpy).not.toHaveBeenCalled()

      act(() => rowButton.click())
      expect(useLayoutStore.getState()).toMatchObject({
        inspectorSurface: 'subagent',
        subagentTarget: { parentSessionId: 'sess-parent', childSessionId: 'sess-child' }
      })

      renderer.unmount()
    } finally {
      setIntervalSpy.mockRestore()
    }
  })

  it('终态展示失败原因或摘要首行非空行，失败态为动作附加错误类', () => {
    const failed = renderDom(
      <SubagentRosterRow
        projection={makeProjection({
          status: 'failed',
          completedAt: 15_000,
          failure: { code: 'tool', message: '\n  读取被拒绝\n第二行详情' }
        })}
        nowMs={99_000}
      />
    )
    const errorAction = failed.container.querySelector('.subagent-roster-row__action')
    expect(errorAction?.textContent).toBe('读取被拒绝')
    expect(errorAction?.classList.contains('subagent-roster-row__action--error')).toBe(true)
    expect(failed.container.querySelector('.subagent-roster-row__elapsed')?.textContent).toBe('5s')
    failed.unmount()

    const completed = renderDom(
      <SubagentRosterRow
        projection={makeProjection({
          status: 'completed',
          completedAt: 12_000,
          summary: '\n检查通过\n更多细节'
        })}
        nowMs={99_000}
      />
    )
    const doneAction = completed.container.querySelector('.subagent-roster-row__action')
    expect(doneAction?.textContent).toBe('检查通过')
    expect(doneAction?.classList.contains('subagent-roster-row__action--error')).toBe(false)
    completed.unmount()
  })

  it('占位行渲染禁用的空心圈行、无名字胶囊并显示准备中', () => {
    const renderer = renderDom(<SubagentRosterRow placeholder title="扫描路由表" />)
    const button = renderer.container.querySelector('button')!
    expect(button.disabled).toBe(true)
    expect(button.querySelector('.subagent-name-chip')).toBeNull()
    expect(button.querySelector('[data-status="placeholder"]')).not.toBeNull()
    expect(button.querySelector('.subagent-roster-row__title')?.textContent).toBe('扫描路由表')
    expect(button.querySelector('.subagent-roster-row__action')?.textContent).toBe('准备中')
    renderer.unmount()
  })

  it('样式使用容器查询在窄宽度隐藏模型 id，且不含禁用的旧 token 与修饰属性', () => {
    const cleaned = rosterRowCss.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(cleaned).toContain('container-type: inline-size')
    expect(cleaned).toMatch(/@container\s*\(max-width:\s*419px\)/)
    expect(cleaned).not.toContain('!important')
    expect(cleaned).not.toContain('backdrop-filter')
    expect(cleaned).not.toContain('--bg-sand')
    expect(cleaned).not.toContain('--border-cream')
    expect(cleaned).not.toContain('--accent-running')
  })
})
