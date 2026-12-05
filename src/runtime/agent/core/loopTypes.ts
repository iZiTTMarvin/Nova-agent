/** Agent kernel 真实消费的运行时回调契约。 */
import type { ChatMessage } from '../../model/types'
import type { ActiveToolResultPrunePolicy, SummaryProjection } from '../../request-projection'
import type { ToolControlSignal } from '../../tools/types'

/** shouldStopAfterTurn 回调入参 */
export interface ShouldStopArgs {
  messageId: string
  toolRound: number
  /** null 表示不限制轮数（主会话默认）；子代理与 headless 显式设置 */
  maxToolRounds: number | null
  /** 本轮工具执行结果（供熔断判定读取 failed 标记） */
  outcomes: Array<{
    toolCall: { id: string; name: string }
    args: Record<string, unknown>
    resultText: string
    failed?: boolean
    skippedByAbort?: boolean
  }>
  /** 本轮工具调用（repairEmptyArgsFromContent 之后），供空参护栏判定 */
  toolCallsThisRound?: Array<{
    name: string
    args: Record<string, unknown>
  }>
}

import type { StopPolicyReason as StopReason } from '../../../shared/run/types'

/**
 * 停止策略命中或循环条件耗尽时的停止原因；模型自然收工时为 undefined。
 * 类型唯一来源在 shared/run（durable 终态记录复用同一联合）。
 */
export type { StopPolicyReason as StopReason } from '../../../shared/run/types'

/** shouldStopAfterTurn 返回：终止当前轮次，或向下一次模型请求注入恢复指令。 */
export type StopDecision =
  | {
      stop: true
      /** 缺省表示用户确认后的正常收尾（终态 completed），非异常截断。 */
      reason?: StopReason
      notice: string
      instruction?: never
    }
  | {
      stop: false
      instruction: string
      reason?: never
      notice?: never
    }

/** 模型未调用工具时，完成策略判断是否需要继续当前任务。 */
export interface AssistantCompletionArgs {
  messageId: string
  toolRound: number
  finishReason: string
  assistantContent: string
  reasoningContent?: string
}

export interface AssistantContinuationDecision {
  instruction: string
  /** 为 true 时，下一次主请求允许跳过软阈值（compact）压缩，但硬预算与溢出恢复仍持续生效。 */
  suppressThresholdCompaction?: boolean
}

export type AssistantCompletionPolicy = (
  args: AssistantCompletionArgs
) => AssistantContinuationDecision | void | Promise<AssistantContinuationDecision | void>

export interface AgentLoopConfig {
  /** 轮数上限；null 表示不限制，由循环检测兜底 */
  maxToolRounds: number | null
  /** 工具执行模式 */
  toolExecution: 'parallel' | 'sequential'
  maxParallelToolCalls: number
  supportsVision: boolean

  /**
   * 每轮结束后判定是否停止或注入恢复指令。
   * 停止提示由 kernel 在 break 前发射；恢复指令只进入下一次模型请求。
   */
  shouldStopAfterTurn?: (args: ShouldStopArgs) => Promise<StopDecision | void>

  /** 模型未调用工具时，允许宿主注入继续当前任务的窄策略。 */
  assistantCompletionPolicy?: AssistantCompletionPolicy

  /**
   * 模式切换成功后生成最新模式约束。循环会把它作为内部 user 控制消息追加到
   * 工具结果之后，再在同一任务中继续调用模型。
   */
  getModeTransitionInstruction?: (
    transition: Extract<ToolControlSignal, { type: 'mode_transition' }>
  ) => string

  /**
   * 溢出压缩回调，由门面提供。
   * 返回 true 表示压缩成功，应回到循环顶重新校验。
   * 摘要投影由调用方传入，保证摘要请求回放主请求前缀。
   */
  runOverflowCompaction?: (
    mode: 'standard' | 'aggressive',
    projection: SummaryProjection
  ) => Promise<boolean>

  /**
   * 当轮工具结果归档策略：每次模型请求前解析一次（随预算压力在 economic / relief 间变化）；
   * 未设置时投影关闭。已冻结的占位符不随策略回落复活。
   */
  resolveRequestProjectionPolicy?: () => ActiveToolResultPrunePolicy

}
