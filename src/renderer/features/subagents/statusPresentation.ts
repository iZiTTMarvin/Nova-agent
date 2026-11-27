/**
 * 子代理状态的界面文案与色调：活动行与会话状态面板共用，保证同一状态处处同名。
 */
import type { SubagentActivityProjection } from '../../../shared/subagents'

export interface StatusPresentation {
  label: string
  tone: 'running' | 'attention' | 'success' | 'error' | 'muted'
}

export function presentSubagentStatus(status: SubagentActivityProjection['status']): StatusPresentation {
  switch (status) {
    case 'queued':
      return { label: '等待开始', tone: 'running' }
    case 'running':
    case 'resuming':
      return { label: '正在工作', tone: 'running' }
    case 'retrying':
      return { label: '正在重试', tone: 'running' }
    case 'waiting_user':
      return { label: '等待授权', tone: 'attention' }
    case 'cancelling':
      return { label: '正在停止', tone: 'running' }
    case 'completed':
      return { label: '已完成', tone: 'success' }
    case 'failed':
      return { label: '失败', tone: 'error' }
    case 'cancelled':
      return { label: '已取消', tone: 'muted' }
    case 'interrupted':
      return { label: '已中断', tone: 'attention' }
    case 'record_missing':
      return { label: '记录不可用', tone: 'muted' }
  }
}

export type SubagentSummaryBucket =
  | 'waiting_user'
  | 'running'
  | 'failed'
  | 'interrupted'
  | 'cancelled'
  | 'completed'
  | 'record_missing'

export type SubagentSummaryEmphasis = 'warning' | 'error' | 'muted'

export interface SubagentSummarySegment {
  readonly bucket: SubagentSummaryBucket
  readonly count: number
  readonly text: string
  readonly emphasis: SubagentSummaryEmphasis
}

export function resolveSubagentSummaryBucket(
  status: SubagentActivityProjection['status']
): SubagentSummaryBucket {
  switch (status) {
    case 'waiting_user':
      return 'waiting_user'
    case 'queued':
    case 'running':
    case 'retrying':
    case 'resuming':
    case 'cancelling':
      return 'running'
    case 'failed':
      return 'failed'
    case 'interrupted':
      return 'interrupted'
    case 'cancelled':
      return 'cancelled'
    case 'completed':
      return 'completed'
    case 'record_missing':
      return 'record_missing'
  }
}

const SUMMARY_BUCKET_SPECS: ReadonlyArray<{
  readonly bucket: SubagentSummaryBucket
  readonly label: string
  readonly emphasis: SubagentSummaryEmphasis
}> = [
  { bucket: 'waiting_user', label: '等待授权', emphasis: 'warning' },
  { bucket: 'running', label: '运行中', emphasis: 'muted' },
  { bucket: 'failed', label: '失败', emphasis: 'error' },
  { bucket: 'interrupted', label: '已中断', emphasis: 'muted' },
  { bucket: 'cancelled', label: '已停止', emphasis: 'muted' },
  { bucket: 'completed', label: '完成', emphasis: 'muted' },
  { bucket: 'record_missing', label: '无记录', emphasis: 'muted' }
]

/**
 * 按固定优先级将子代理状态归并为非零汇总片段，供聊天汇总头与会话总览共用。
 */
export function buildSubagentSummarySegments(
  statuses: readonly SubagentActivityProjection['status'][]
): SubagentSummarySegment[] {
  const counts: Record<SubagentSummaryBucket, number> = {
    waiting_user: 0,
    running: 0,
    failed: 0,
    interrupted: 0,
    cancelled: 0,
    completed: 0,
    record_missing: 0
  }
  for (const status of statuses) {
    counts[resolveSubagentSummaryBucket(status)] += 1
  }
  const segments: SubagentSummarySegment[] = []
  for (const spec of SUMMARY_BUCKET_SPECS) {
    const count = counts[spec.bucket]
    if (count > 0) {
      segments.push({
        bucket: spec.bucket,
        count,
        text: `${count} ${spec.label}`,
        emphasis: spec.emphasis
      })
    }
  }
  return segments
}
