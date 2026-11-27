/**
 * Shared subagent result text builder.
 * Lives in runtime/subagents so it can be imported by tools without creating cycles.
 */
import type {
  SubagentExecutionResult,
  SubagentExecutionStatus
} from '../../shared/subagents'
import type { TurnTruncationReason } from '../../shared/run/types'
import type { ToolResult } from '../tools/types'

export function failure(error: string): ToolResult {
  return { success: false, output: '', error }
}

/**
 * 格式化面向父模型的子代理结果表头。
 * 保留「会话 <id> /」片段以兼容中断结算的会话 id 解析；旧子会话无 nickname 时沿用原格式。
 */
export function formatSubagentResultHeader(input: {
  readonly kind: 'task' | 'followup'
  readonly profileId?: string
  readonly nickname?: string
  readonly childSessionId: string
  readonly childRunId: string
}): string {
  const { kind, profileId, nickname, childSessionId, childRunId } = input
  if (kind === 'followup') {
    const label = nickname ? `子代理续跑 ${nickname}` : '子代理续跑'
    return `[${label} / 会话 ${childSessionId} / run ${childRunId}]`
  }
  const label = nickname
    ? `子代理 ${nickname}(${profileId ?? '未知'})`
    : `子代理 ${profileId ?? '未知'}`
  return `[${label} / 会话 ${childSessionId} / run ${childRunId}]`
}

export function buildSubagentToolResult(
  header: string,
  result: SubagentExecutionResult
): ToolResult {
  if (result.status === 'accepted') {
    const { childSessionId, childRunId, nickname, title, status, execution } = result
    return {
      success: true,
      output: JSON.stringify({
        childSessionId,
        childRunId,
        ...(nickname ? { nickname } : {}),
        ...(title ? { title } : {}),
        status,
        execution
      })
    }
  }
  const output = `${header}\n${result.summary}`
  if (result.status === 'completed') {
    return { success: true, output }
  }
  return {
    success: false,
    output,
    error:
      result.failure?.message ??
      (result.status === 'incomplete'
        ? `子代理未完成任务${describeIncompleteReason(result.incompleteReason)}`
        : `子代理执行${statusLabel(result.status)}`)
  }
}

export function statusLabel(status: SubagentExecutionStatus): string {
  switch (status) {
    case 'accepted':
      return '已后台接纳'
    case 'completed':
      return '成功'
    case 'incomplete':
      return '未完成'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已取消'
    case 'interrupted':
      return '已中断'
  }
}

export function describeIncompleteReason(reason: TurnTruncationReason | undefined): string {
  switch (reason) {
    case 'max_rounds':
      return '（已达工具轮数上限）'
    case 'breaker':
      return '（重复失败已熔断）'
    case 'empty_args':
      return '（连续空参已中断）'
    case 'deadline':
      return '（达到宿主截止时间）'
    default:
      return ''
  }
}
