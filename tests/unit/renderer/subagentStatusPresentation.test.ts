import { describe, expect, it } from 'vitest'
import type { SubagentActivityProjection } from '../../../src/shared/subagents'
import { formatElapsed } from '../../../src/renderer/features/subagents/elapsed'
import {
  buildSubagentSummarySegments,
  presentSubagentStatus
} from '../../../src/renderer/features/subagents/statusPresentation'

describe('presentSubagentStatus', () => {
  it('为全部子代理状态返回约定的中文文案与内部分类色调', () => {
    const expected: Record<
      SubagentActivityProjection['status'],
      { label: string; tone: 'running' | 'attention' | 'success' | 'error' | 'muted' }
    > = {
      queued: { label: '等待开始', tone: 'running' },
      running: { label: '正在工作', tone: 'running' },
      resuming: { label: '正在工作', tone: 'running' },
      retrying: { label: '正在重试', tone: 'running' },
      cancelling: { label: '正在停止', tone: 'running' },
      waiting_user: { label: '等待授权', tone: 'attention' },
      completed: { label: '已完成', tone: 'success' },
      failed: { label: '失败', tone: 'error' },
      interrupted: { label: '已中断', tone: 'attention' },
      cancelled: { label: '已取消', tone: 'muted' },
      record_missing: { label: '记录不可用', tone: 'muted' }
    }

    for (const [status, presentation] of Object.entries(expected)) {
      expect(presentSubagentStatus(status as SubagentActivityProjection['status'])).toEqual(
        presentation
      )
    }
  })
})

describe('buildSubagentSummarySegments', () => {
  it('空状态列表返回空数组', () => {
    expect(buildSubagentSummarySegments([])).toEqual([])
  })

  it('按固定优先级顺序输出全部非零桶，并仅对等待授权与失败设置强调色', () => {
    const segments = buildSubagentSummarySegments([
      'record_missing',
      'completed',
      'cancelled',
      'interrupted',
      'failed',
      'running',
      'waiting_user'
    ])

    expect(segments).toEqual([
      { bucket: 'waiting_user', count: 1, text: '1 等待授权', emphasis: 'warning' },
      { bucket: 'running', count: 1, text: '1 运行中', emphasis: 'muted' },
      { bucket: 'failed', count: 1, text: '1 失败', emphasis: 'error' },
      { bucket: 'interrupted', count: 1, text: '1 已中断', emphasis: 'muted' },
      { bucket: 'cancelled', count: 1, text: '1 已停止', emphasis: 'muted' },
      { bucket: 'completed', count: 1, text: '1 完成', emphasis: 'muted' },
      { bucket: 'record_missing', count: 1, text: '1 无记录', emphasis: 'muted' }
    ])
  })

  it('将排队、运行、重试、恢复与停止中全部归入运行中桶，并省略计数为零的项', () => {
    const segments = buildSubagentSummarySegments([
      'queued',
      'running',
      'retrying',
      'resuming',
      'cancelling',
      'completed',
      'completed'
    ])

    expect(segments).toEqual([
      { bucket: 'running', count: 5, text: '5 运行中', emphasis: 'muted' },
      { bucket: 'completed', count: 2, text: '2 完成', emphasis: 'muted' }
    ])
  })
})

describe('formatElapsed', () => {
  it('格式化秒与分秒并在缺少起点时返回 null', () => {
    expect(formatElapsed(undefined, 10_000)).toBeNull()
    expect(formatElapsed(5_000, 3_000)).toBe('0s')
    expect(formatElapsed(1_000, 19_000)).toBe('18s')
    expect(formatElapsed(1_000, 61_000)).toBe('1m')
    expect(formatElapsed(1_000, 126_000)).toBe('2m 5s')
  })
})
