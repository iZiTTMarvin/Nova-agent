/**
 * streamTypes — StreamProcessor 输入/输出契约（PRD §6.3）
 *
 * 本阶段只定义类型，StreamProcessor 在后续实现，把
 * sendMessage 中 modelPool.chat 起、到兜底解析结束的整段搬入。
 *
 * 设计理念（PRD §0 / 附录 A）：解析下沉到 StreamProcessor——loop 永远只拿
 * 结构化 AssistantMessage。nova 的方言/兜底解析是响应侧最脏的一段，隔离后
 * XML/native 早期分流，杜绝串线，且可独立单测。
 */
import type { ChatMessage, ChatToolCall, ToolDefinition } from '../../model/types'
import type { AgentEvent } from '../types'
import type { AgentContext } from '../core/AgentContext'
import type { SummaryProjection } from '../../request-projection'
import type { ModelClientPool } from '../../model/ModelClientPool'
import type { RecoveryStateMachine } from '../recovery/RecoveryStateMachine'
import type { CacheDiagnostics } from '../../model/cacheDiagnostics'

/**
 * 一轮模型调用 + 流解析 + 重试/降级/溢出压缩后的确定结果。
 *
 * - assistant：成功的 assistant 结果（含兜底解析后的 toolCalls）
 * - retry：已处理重试/降级/溢出压缩，调用方应重跑本轮（对应现状 shouldRetryChat）
 * - cancelled：流被取消
 * - error：终态错误，调用方应 state=error 并结束（不启动 idleTimer）
 */
export type TurnStreamResult =
  | {
      kind: 'assistant'
      assistantContent: string
      toolCalls: ChatToolCall[]
      finishReason: string
      sawUsage: boolean
      /** 本轮 provider 回报的 prompt/input tokens；未见 usage 时省略 */
      promptTokens?: number
      usageSource?: import('../../../shared/model/types').UsageSource
      requestBudget?: import('../../model/requestBudget').RequestBudgetMeasurement
      /** 本子轮聚合的 reasoning；无 thinking_delta 时省略 */
      reasoningContent?: string
      /** 产生 reasoningContent 的缓存档案 ID */
      reasoningProviderId?: string
    }
  | { kind: 'retry' }
  | { kind: 'cancelled' }
  | { kind: 'error'; error: string }

/**
 * 实际模型请求前的任务树预算端口。
 * 由宿主（RunCoordinator / Headless）注入，agent 层不反向依赖 run 存储。
 */
export interface RunRequestBudgetGuard {
  reserve(input: {
    runId?: string | null
    requestId: string
    estimatedTokens?: number
    steps?: number
  }): { allowed: true } | { allowed: false; reason: string }
  settle(input: {
    runId?: string | null
    requestId: string
    actualTokens: number
    steps?: number
  }): void
  release(input: {
    runId?: string | null
    requestId: string
  }): void
}

/**
 * StreamProcessor 的依赖注入契约（PRD §6.3 StreamProcessorDeps）。
 *
 * emit / emitContextBreakdown / runOverflowCompaction 由 Facade 提供，
 * 确保"所有流式事件由 Processor 内部经 deps.emit 发射，时机与现状一致"。
 */
export interface StreamProcessorDeps {
  modelPool: ModelClientPool
  recovery: RecoveryStateMachine
  cacheDiagnostics: CacheDiagnostics
  emit: (event: AgentEvent) => void
  emitContextBreakdown: (messageId: string, promptTokens: number) => void
  /**
   * 溢出压缩回调（由 Facade/compaction 提供，复用 runOverflowCompaction 逻辑）。
   * 摘要投影由调用方传入，保证摘要请求回放主请求前缀。
   */
  runOverflowCompaction: (
    mode: 'standard' | 'aggressive',
    projection: SummaryProjection
  ) => Promise<boolean>
}

/**
 * StreamProcessor.run 的入参（PRD §6.3）。
 *
 * 单轮重试态（跨 retry 的 modelErrorAttempt / contextOverflowRetryAttempted）
 * 由 Processor 自持，不在入参中传递。
 */
export interface StreamRunParams {
  messageId: string
  chatMessages: ChatMessage[]
  nativeTools: ToolDefinition[] | undefined
  context: AgentContext
  signal: AbortSignal | undefined
  /** 本轮摘要投影；溢出压缩恢复时回放主请求前缀使用 */
  summaryProjection: SummaryProjection
  /**
   * 溢出恢复第一档：把可省略的历史工具图片降级为占位文本。
   * 返回 true 表示降级集合已更新、调用方应重投影重试；false 表示无可降级对象或本 turn 已降级过。
   * 策略与集合 Owner 是 Agent turn；StreamProcessor 只负责调用时机。
   */
  requestOverflowImageDegradation?: () => boolean
}

/**
 * StreamProcessor 契约（PRD §6.3）。
 *
 * 实现：内部封装 dialect 策略选择、scanner 生命周期、三层兜底解析、
 * RecoveryStateMachine 重试、FallbackDecider 降级、context_overflow 压缩重试。
 * 所有流式事件由内部经 deps.emit 发射，时机与现状 §4.2 一致。
 *
 * 关键约定（PRD §6.3）：run 返回 retry 等价于现状的 shouldRetryChat=true; continue；
 * 返回 error 等价于现状在流内 return 的终态；返回 assistant 后由 runAgentLoop 接管。
 *
 * 本阶段仅为类型占位，StreamProcessor 类在后续创建。
 */
export interface StreamProcessorLike {
  run(params: StreamRunParams): Promise<TurnStreamResult>
}
