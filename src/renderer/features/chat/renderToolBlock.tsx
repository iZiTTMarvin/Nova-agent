/**
 * 单条工具块渲染分发
 *
 * - 默认：L3 ToolTraceRow（等宽原子行，L4 按需挂载）
 * - askQuestion：消息内状态行（正在询问 / 已询问 N 题）；答题在底部 AskQuestionPanel
 * - todo_write：由右侧会话状态统一渲染，此处返回 null 避免与消息流重复
 * - present_evidence：工具产物卡（中性外观，不表示验证通过）
 */
import React from 'react'
import type { PendingPlanReview } from '../../../shared/planReview'
import { isPlanReviewIgnoredResult } from '../../../shared/planReview'
import { AskQuestionToolCard } from './AskQuestionToolCard'
import { PlanApprovalIgnoredCard, PlanApprovalPendingRow } from './PlanApprovalCard'
import { PlanReviewCard } from './PlanReviewCard'
import { EvidenceCard } from './EvidenceCard'
import { ToolTraceRow } from './ToolTraceRow'
import { isPersistentToolBlock } from './renderingPolicy'
import type { RendererToolBlock } from '../../stores/types'
import { SubagentInstructionRow } from '../subagents/SubagentCommunicationRow'
import { SubagentToolRow } from '../subagents/SubagentActivityRow'

export interface RenderToolBlockContext {
  messageId: string
  sessionId?: string | null
  pendingPlanReview?: PendingPlanReview | null
  /** 过程列表保存的单项展开状态，按 toolCallId 索引 */
  traceOpen?: Readonly<Record<string, boolean>>
  onTraceOpenChange?: (toolCallId: string, open: boolean) => void
}

export function renderToolBlock(
  block: RendererToolBlock,
  isCurrentAssistantGenerating: boolean,
  context?: RenderToolBlockContext
): React.ReactNode {
  // 工具级：瞬时工具（askQuestion / write / edit / 默认行）流式态，工具完成即结束
  const isLive = isCurrentAssistantGenerating && block.status === 'running'

  // 待办只在会话状态区显示，不随工具历史重复。
  if (block.toolName === 'todo_write') {
    return null
  }

  if (block.toolName === 'present_evidence' && isPersistentToolBlock(block)) {
    // 证据读取必须带会话归属；无会话上下文时退回默认行
    if (context?.sessionId && block.evidence) {
      return <EvidenceCard key={block.toolCallId} sessionId={context.sessionId} evidence={block.evidence} />
    }
  }

  if (block.toolName === 'save_plan') {
    if (!context?.sessionId) return null
    return (
      <PlanReviewCard
        key={block.toolCallId}
        sessionId={context.sessionId}
        messageId={context.messageId}
        toolCallId={block.toolCallId}
        status={block.status}
        args={block.arguments}
        result={block.result}
      />
    )
  }

  if (block.toolName === 'switch_mode') {
    // 控制面工具只有两种可见形态：等待审批的状态行（交互在底部审批 dock），
    // 以及忽略决定随工具结果持久化后的灰态记录
    if (context?.pendingPlanReview?.toolCallId === block.toolCallId) {
      return <PlanApprovalPendingRow key={block.toolCallId} />
    }
    if (isPlanReviewIgnoredResult(block.result)) {
      return <PlanApprovalIgnoredCard key={block.toolCallId} />
    }
    return null
  }

  if (block.toolName === 'askQuestion') {
    return (
      <AskQuestionToolCard
        key={block.toolCallId}
        toolCallId={block.toolCallId}
        args={block.arguments}
        status={block.status}
        result={block.result}
        isLiveStreaming={isLive}
      />
    )
  }

  if ((block.toolName === 'task_followup' || block.toolName === 'task_steer') && context?.sessionId) {
    return <SubagentInstructionRow key={block.toolCallId} block={block} sessionId={context.sessionId}
      fallback={<ToolTraceRow toolCallId={block.toolCallId} name={block.toolName} args={block.arguments}
        status={block.status} result={block.result} isLiveStreaming={isLive} />} />
  }
  if (block.toolName === 'task') {
    return (
      <SubagentToolRow
        key={block.toolCallId}
        toolCallId={block.toolCallId}
        name={block.toolName}
        args={block.arguments}
        status={block.status}
        result={block.result}
        isLiveStreaming={isLive}
      />
    )
  }

  // write/edit 流式：优先 argumentsRaw（primitive），finalize 后走 args
  if (
    (block.toolName === 'write' || block.toolName === 'edit') &&
    block.argumentsRaw !== undefined
  ) {
    return (
      <ToolTraceRow
        key={block.toolCallId}
        toolCallId={block.toolCallId}
        name={block.toolName}
        argumentsRaw={block.argumentsRaw}
        status={block.status}
        result={block.result}
        isLiveStreaming={isLive}
        {...(context?.onTraceOpenChange
          ? { open: context.traceOpen?.[block.toolCallId] ?? false, onOpenChange: context.onTraceOpenChange }
          : {})}
      />
    )
  }

  return (
    <ToolTraceRow
      key={block.toolCallId}
      toolCallId={block.toolCallId}
      name={block.toolName}
      args={block.arguments}
      status={block.status}
      result={block.result}
      isLiveStreaming={isLive}
      nestedActivities={block.nestedActivities}
      {...(context?.onTraceOpenChange
        ? { open: context.traceOpen?.[block.toolCallId] ?? false, onOpenChange: context.onTraceOpenChange }
        : {})}
    />
  )
}
