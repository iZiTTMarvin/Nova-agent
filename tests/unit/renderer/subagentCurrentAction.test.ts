import { describe, expect, it } from 'vitest'
import type { RunSnapshot } from '../../../src/shared/run/types'
import { describeSubagentCurrentAction } from '../../../src/renderer/features/subagents/currentAction'

function makeSnapshot(
  blocks: NonNullable<RunSnapshot['turnDraft']>['blocks'],
  overrides: Partial<RunSnapshot> = {}
): RunSnapshot {
  return {
    runId: 'run-1',
    kind: 'agent',
    workspaceId: '/ws',
    sessionId: 'sess-child',
    messageId: 'msg-1',
    status: 'running',
    sequence: 1,
    pendingInteractions: [],
    currentAttempt: null,
    progress: { phase: 'tool', label: '调用 read' },
    lastHeartbeatAt: 1000,
    createdAt: 1000,
    updatedAt: 1000,
    turnDraft: {
      messageId: 'msg-1',
      attemptId: 'attempt-1',
      blocks,
      finalized: false,
      updatedAt: 1000
    },
    ...overrides
  }
}

describe('describeSubagentCurrentAction', () => {
  it('为非执行期活跃状态返回固定中文短语且不暴露内部 progress.label', () => {
    const snap = makeSnapshot([], { progress: { phase: 'thinking', label: 'interrupted' } })
    expect(describeSubagentCurrentAction({ status: 'waiting_user' }, snap)).toBe('等待授权')
    expect(describeSubagentCurrentAction({ status: 'queued' }, snap)).toBe('排队中')
    expect(describeSubagentCurrentAction({ status: 'retrying' }, snap)).toBe('正在重试')
    expect(describeSubagentCurrentAction({ status: 'cancelling' }, snap)).toBe('正在停止')
  })

  it('运行中且末块为运行中工具时格式化中文动作与目标，并复用工作区相对路径', () => {
    const snapshot = makeSnapshot([
      { type: 'thinking', content: '先看配置' },
      {
        type: 'tool',
        toolCallId: 'tc-1',
        toolName: 'read',
        arguments: { path: '/ws/src/config.py' },
        status: 'running'
      }
    ])
    expect(describeSubagentCurrentAction({ status: 'running' }, snapshot)).toBe('读取 src/config.py')
    expect(describeSubagentCurrentAction({ status: 'resuming' }, snapshot)).toBe('读取 src/config.py')
  })

  it('末块为思考、正文、已完成工具或空块时返回思考中，绝不透出 progress.label', () => {
    expect(
      describeSubagentCurrentAction(
        { status: 'running' },
        makeSnapshot([{ type: 'thinking', content: '分析边界' }])
      )
    ).toBe('思考中')

    expect(
      describeSubagentCurrentAction(
        { status: 'running' },
        makeSnapshot([
          {
            type: 'tool',
            toolCallId: 'tc-1',
            toolName: 'read',
            arguments: { path: 'a.ts' },
            status: 'success',
            result: 'ok'
          }
        ])
      )
    ).toBe('思考中')

    expect(
      describeSubagentCurrentAction(
        { status: 'running' },
        makeSnapshot([{ type: 'text', content: '正在整理' }])
      )
    ).toBe('思考中')

    expect(describeSubagentCurrentAction({ status: 'running' }, makeSnapshot([]))).toBe('思考中')
  })

  it('缺少运行快照时回退为状态文案「正在工作」', () => {
    expect(describeSubagentCurrentAction({ status: 'running' }, undefined)).toBe('正在工作')
    expect(describeSubagentCurrentAction({ status: 'resuming' }, null)).toBe('正在工作')
  })

  it('超长工具目标按 40 个 Unicode 码点截断且不切裂代理对', () => {
    const emojiCommand = `echo ${'😀'.repeat(50)}`
    const snapshot = makeSnapshot([
      {
        type: 'tool',
        toolCallId: 'tc-long',
        toolName: 'bash',
        arguments: { command: emojiCommand },
        status: 'running'
      }
    ])

    const result = describeSubagentCurrentAction({ status: 'running' }, snapshot)
    const codePoints = Array.from(result)
    expect(codePoints.length).toBeLessThanOrEqual(40)
    expect(result.endsWith('…')).toBe(true)
    // 无孤立高/低代理项
    expect(/[\uD800-\uDFFF]/.test(result.replace(/\p{Emoji_Presentation}/gu, ''))).toBe(false)
  })
})
