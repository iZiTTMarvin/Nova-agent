import type {
  SubagentExecutionResult,
  SubagentFailureCode,
  SubagentExecutionStatus
} from '../../shared/subagents'
import type { RunSnapshot } from '../../shared/run/types'
import type { SessionData, SessionMessage } from '../sessions/types'
import { extractTextFromSerializableContent } from '../sessions/types'

export const MAX_SUBAGENT_SUMMARY_CHARS = 8_000
const MAX_FAILURE_MESSAGE_CHARS = 1_000

export function projectSubagentAcceptanceResult(input: {
  readonly childSession: SessionData
  readonly runSnapshot: RunSnapshot
}): SubagentExecutionResult {
  if (isTerminalRunSnapshot(input.runSnapshot)) {
    throw new Error(`child run 已终止，不能投影 accepted: ${input.runSnapshot.status}`)
  }
  return {
    childSessionId: input.childSession.id,
    childRunId: input.runSnapshot.runId,
    ...extractPresentation(input.childSession),
    status: 'accepted',
    execution: input.runSnapshot.dispatch?.execution,
    summary: '后台子任务已持久接纳，等待执行名额；结果将以后台通知交付',
    artifactIds: [],
    startedAt: input.runSnapshot.turnStartedAt ?? input.runSnapshot.createdAt,
    completedAt: input.runSnapshot.updatedAt,
    hasResultMessage: false
  }
}

export function projectSubagentExecutionResult(input: {
  readonly childSession: SessionData
  readonly runSnapshot: RunSnapshot
  readonly failureCode?: SubagentFailureCode
}): SubagentExecutionResult {
  const status = toExecutionStatus(input.runSnapshot)
  const finalMessage = findFinalMessage(input.childSession, input.runSnapshot.messageId)
  const summary = summarizeResult(finalMessage, input.childSession.id, input.runSnapshot.runId, status, MAX_SUBAGENT_SUMMARY_CHARS)
  const artifactIds = finalMessage
    ? [...new Set(
        (finalMessage.toolCalls ?? [])
          .map((toolCall) => toolCall.artifactId)
          .filter((id): id is string => Boolean(id))
      )]
    : []
  const terminalReason = input.runSnapshot.terminalReason?.trim()
  const incompleteReason = input.runSnapshot.incompleteReason

  return {
    childSessionId: input.childSession.id,
    childRunId: input.runSnapshot.runId,
    ...extractPresentation(input.childSession),
    status,
    summary,
    artifactIds,
    startedAt: input.runSnapshot.turnStartedAt ?? input.runSnapshot.createdAt,
    completedAt: input.runSnapshot.updatedAt,
    hasResultMessage: !!finalMessage,
    ...(status === 'incomplete' && incompleteReason
      ? { incompleteReason }
      : {}),
    ...(status === 'failed'
      ? {
          failure: {
            code: input.failureCode ?? 'model',
            message: boundText(
              terminalReason || '子代理执行失败',
              MAX_FAILURE_MESSAGE_CHARS
            )
          }
        }
      : {})
  }
}

function extractPresentation(session: SessionData): {
  readonly nickname?: string
  readonly title?: string
} {
  if (session.kind !== 'subagent' || !session.subagent.presentation) return {}
  return {
    nickname: session.subagent.presentation.nickname,
    title: session.subagent.presentation.title
  }
}

function findFinalMessage(session: SessionData, messageId: string): SessionMessage | undefined {
  if (!messageId) return undefined
  return session.messages.find(
    (message) => message.id === messageId && message.role === 'assistant'
  )
}

export function projectSubagentRunSummary(childSession: SessionData, run: RunSnapshot, limit: number): string {
  return summarizeResult(findFinalMessage(childSession, run.messageId), childSession.id, run.runId, toExecutionStatus(run), limit)
}

export function subagentSummaryTruncationNotice(childSessionId: string, runId: string): string {
  return `[摘要已截断，使用 subagent_read 的 child_session_id=${childSessionId} 读取运行 ${runId} 的完整结果]`
}

function summarySteps(message: SessionMessage): string[] {
  const text = (message.blocks ?? []).filter(block => block.type === 'text').filter(block => block.content.trim())
  if (!text.length) return [extractTextFromSerializableContent(message.content).trim()].filter(Boolean)
  if (!text.some(block => block.responseStep !== undefined)) return [text.map(block => block.content).join('\n').trim()]
  const byStep = new Map<number, string[]>()
  for (const block of text) {
    const step = block.responseStep ?? -1
    const strings = byStep.get(step) ?? []
    strings.push(block.content)
    byStep.set(step, strings)
  }
  return [...byStep].sort(([a], [b]) => b - a).map(([, strings]) => strings.join('\n').trim())
}

function summarizeResult(message: SessionMessage | undefined, childSessionId: string, runId: string, status: SubagentExecutionStatus, limit: number): string {
  if (limit <= 0) return ''
  const steps = message ? summarySteps(message) : []
  if (steps.length === 0) return boundText(fallbackSubagentSummary(status), limit)
  const summary = steps.join('\n\n')
  if (summary.length <= limit) return summary

  const marker = subagentSummaryTruncationNotice(childSessionId, runId)
  if (marker.length + 2 >= limit) return `…${steps[0].slice(Math.max(0, steps[0].length - limit + 1))}`
  const budget = limit - marker.length - 2
  const [last, ...earlier] = steps
  if (last.length >= budget) return `${marker}\n\n${last.slice(-budget)}`
  let preview = last
  for (const step of earlier) {
    const available = budget - preview.length - 2
    if (available <= 0) break
    preview += `\n\n${step.slice(-available)}`
    if (available < step.length) break
  }
  return `${preview}\n\n${marker}`
}

function toExecutionStatus(run: RunSnapshot): SubagentExecutionStatus {
  // completed + 截断原因 = 轮次结束但任务未声称完成
  if (run.status === 'completed' && run.incompleteReason) {
    return 'incomplete'
  }
  if (
    run.status === 'completed' ||
    run.status === 'failed' ||
    run.status === 'cancelled' ||
    run.status === 'interrupted'
  ) {
    return run.status
  }
  throw new Error(`child run 尚未终止: ${run.status}`)
}

export function fallbackSubagentSummary(status: SubagentExecutionStatus): string {
  switch (status) {
    case 'accepted':
      return '子代理任务已接纳，后台执行中'
    case 'completed':
      return '子代理未产生文本输出'
    case 'incomplete':
      return '子代理未完成任务'
    case 'failed':
      return '子代理执行出错'
    case 'cancelled':
      return '子代理执行已取消'
    case 'interrupted':
      return '子代理执行已中断'
  }
}

function isTerminalRunSnapshot(run: RunSnapshot): boolean {
  return (
    run.status === 'completed' ||
    run.status === 'failed' ||
    run.status === 'cancelled' ||
    run.status === 'interrupted'
  )
}

function boundText(value: string, limit: number): string {
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 1))}…`
}
