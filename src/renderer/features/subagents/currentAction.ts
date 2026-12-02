/**
 * 子代理当前实时动作的纯投影：从状态与运行快照末尾工具块派生可读中文短语，
 * 不直接暴露内部 progress.label。
 */
import type { RunSnapshot } from '../../../shared/run/types'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import { getToolTraceActionChinese, getToolTraceTarget } from '../chat/toolTraceDisplay'
import { presentSubagentStatus } from './statusPresentation'

const CURRENT_ACTION_MAX_CODE_POINTS = 40

function clampCodePoints(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(normalized)
  if (chars.length <= maxLength) return normalized
  return `${chars.slice(0, maxLength - 1).join('').trimEnd()}…`
}

export function describeSubagentCurrentAction(
  projection: Pick<SubagentActivityProjection, 'status'>,
  snapshot?: RunSnapshot | null
): string {
  switch (projection.status) {
    case 'waiting_user':
      return '等待授权'
    case 'queued':
      return '排队中'
    case 'retrying':
      return '正在重试'
    case 'cancelling':
      return '正在停止'
    case 'running':
    case 'resuming': {
      if (!snapshot) {
        return presentSubagentStatus(projection.status).label
      }
      const blocks = snapshot.turnDraft?.blocks
      const lastBlock = blocks && blocks.length > 0 ? blocks[blocks.length - 1] : undefined
      if (lastBlock?.type === 'tool' && lastBlock.status === 'running') {
        const action = getToolTraceActionChinese(lastBlock.toolName)
        const target = getToolTraceTarget(
          lastBlock.toolName,
          lastBlock.arguments,
          snapshot.workspaceId
        )
        const combined = target ? `${action} ${target}` : action
        return clampCodePoints(combined, CURRENT_ACTION_MAX_CODE_POINTS)
      }
      return '思考中'
    }
    case 'completed':
    case 'failed':
    case 'interrupted':
    case 'cancelled':
    case 'record_missing':
      return presentSubagentStatus(projection.status).label
  }
}
