/**
 * Agent 层事件和状态类型
 * EventBus 的结构化事件定义，对应 IPC 推送给 renderer 的事件
 */
import type { DiffReviewStatus } from '../../shared/diff/types'
import type { NormalizedUsage } from '../../shared/model/types'
import type { CacheDiagnosticResult } from '../model/cacheDiagnostics'
import type { TodoItem, TodoViewInfo } from '../../shared/todo/types'
import type { RecoveryState } from './recovery/RecoveryStateMachine'
import type { ToolTruncationMeta } from '../../shared/tools/types'
import type { AskQuestionItem } from '../../shared/askQuestion/types'
import type { HookEvent } from '../../shared/agent/types'
import type { ReasoningEffort } from '../../shared/config/llmRegistry'
import type { RepairKind as NativeArgsRepairKind } from './stream/nativeArgsRepair'
import type { ShapeRepairKind } from './execution/toolShapeValidation'
import type { ToolProcessHandle } from '../tools/types'
import type { PermissionManager } from '../permissions/PermissionManager'
import type { CompactionLedger, LedgerTrigger, TouchedFilesSnapshot } from '../sessions'
import type { ToolDeliveryTarget, UserDeliveryFacts } from '../../shared/session/types'

/**
 * repair_diagnostic 事件的分型联合，唯一来源。
 * native / shape 分型由各自修复层 Owner 定义，tool_name_case 由执行器发出；
 * 消费端（headless summary 等）只 import 此处，不得复制字面量列表。
 */
export type RepairDiagnosticKind = NativeArgsRepairKind | ShapeRepairKind | 'tool_name_case'

export type { HookEvent }

/** Agent 产出的结构化事件 */
export type AgentEvent =
  | { type: 'context_instruction'; messageId: string; afterStep: number; content: string; sessionId?: string }
  | { type: 'user_delivery'; messageId: string; facts: UserDeliveryFacts; sessionId?: string }
  | { type: 'assistant_step'; messageId: string; step: number; content: string; reasoningContent?: string; reasoningProviderId?: string; toolCalls: import('../../shared/session/types').ToolCall[]; sessionId?: string }
  | ({ type: 'tool_delivery'; sessionId?: string } & ToolDeliveryTarget)
  | { type: 'message_start'; messageId: string; sessionId?: string }
  | { type: 'thinking_delta'; messageId: string; delta: string; providerId?: string; sessionId?: string }
  | { type: 'text_delta'; messageId: string; delta: string; sessionId?: string }
  | { type: 'tool_call_start'; messageId: string; toolCallId: string; toolName: string; sessionId?: string }
  | { type: 'tool_call_delta'; messageId: string; toolCallId: string; argumentsDelta: string; sessionId?: string }
  | { type: 'tool_call'; messageId: string; toolCallId: string; toolName: string; args: Record<string, unknown>; sessionId?: string; parentToolCallId?: string }
  | { type: 'tool_output_delta'; messageId: string; toolCallId: string; toolName: string; delta: string; truncated?: boolean; sessionId?: string }
  | { type: 'tool_result'; messageId: string; toolCallId: string; toolName: string; result: string; resultImages?: import('../../shared/tools/types').ImageContent[]; evidence?: import('../../shared/evidence').EvidenceReference[]; failed?: boolean; artifactId?: string; truncationMeta?: ToolTruncationMeta; sessionId?: string; parentToolCallId?: string; processOutcome?: import('../../shared/tools/types').ToolProcessOutcome; processHandle?: ToolProcessHandle; subagentNotificationIds?: string[] }
  | { type: 'permission_request'; messageId: string; requestId: string; toolName: string; args: Record<string, unknown>; riskLevel: 'low' | 'high'; reason: string; commands?: string[]; toolCallIds?: string[]; sessionId?: string; parentSessionId?: string; externalPaths?: string[]; pathAccess?: 'read' | 'write' }
  | {
      type: 'diff_update'
      messageId: string
      sessionId?: string
      /**
       * live：工具执行完后实时发出的占位信号，只携带文件列表和状态，不含 hunks；
       *       前端用于点亮 loading skeleton，不应渲染 +X -Y 统计。
       * final：message_end 后通过 get-message-diffs 主动拉取的最终数据。
       *        emitLiveDiffUpdate 不会再发 final，保留枚举值供未来扩展。
       */
      phase: 'live' | 'final'
      diffs: Array<{ filePath: string; status: 'added' | 'modified' | 'deleted'; added?: number; removed?: number }>
      reviews: Record<string, DiffReviewStatus>
    }
  | { type: 'usage'; messageId: string; usage: NormalizedUsage; cacheProfileId: string; sessionId?: string }
  | {
      type: 'repair_diagnostic'
      messageId: string
      /** 工具调用参数与工具名修复分型。 */
      kind: RepairDiagnosticKind
      toolCallId: string
      toolName: string
      sessionId?: string
    }
  | ({ type: 'context_breakdown' } & import('../../shared/agent/contextBreakdown').ContextBreakdown)
  | {
      type: 'compaction_status'
      messageId: string
      compactionId: string
      phase: 'started' | 'completed' | 'aborted'
      trigger: import('../../shared/session/types').CompactionDividerTrigger
      beforePercent?: number
      afterPercent?: number
      beforeTokens?: number
      afterTokens?: number
      contextWindow?: number
      createdAt: number
      sessionId?: string
    }
  | { type: 'cache_diagnostic'; messageId: string; diagnostic: CacheDiagnosticResult; sessionId?: string }
  | { type: 'error'; messageId: string; error: string; sessionId?: string }
  | { type: 'hook_error'; messageId: string; hookEvent: HookEvent; error: string; sessionId?: string }
  | { type: 'recovery_hint'; messageId: string; hint: string; attempt: number; sessionId?: string }
  | { type: 'recovery_state'; messageId: string; state: RecoveryState; sessionId?: string }
  | { type: 'model_switched'; messageId: string; modelId: string; fallbackIndex: number; reason: string; sessionId?: string }
  /**
   * 某次模型 attempt 失败（将重试或切 fallback）。
   * Renderer / activeStreams 应丢弃该 attempt 的临时流式块，避免与下一次 attempt 文本重复。
   */
  | { type: 'attempt_failed'; messageId: string; attemptId: string; error: string; sessionId?: string }
  | {
      type: 'message_end'
      messageId: string
      sessionId?: string
      /**
       * true 表示本轮 message-end 是由 cancel 触发的（用户主动中断），
       * renderer 据此把消息标记为 interrupted 状态，避免后续操作误判。
       * 正常完成的消息不写此字段，UI 视为未设置即可。
       */
      interrupted?: boolean
    }
  | {
      /**
       * todo 列表更新事件（不参与 AgentLoop 主流程状态机，仅给渲染端订阅）。
       * 由 todo_write 工具在写入 store 后同步 emit；payload 含 view，前端不用再算。
       */
      type: 'todos_updated'
      sessionId: string
      todos: TodoItem[]
      view: TodoViewInfo
      meta?: import('../../shared/todo/types').TodoListMeta
    }
  | {
      /** askQuestion 工具请求事件，转发到 renderer 展示提问 UI */
      type: 'ask_question_request'
      requestId: string
      questions: AskQuestionItem[]
      /** 可选归属（由 agentHandler 注入后转发） */
      sessionId?: string
      messageId?: string
      runId?: string
      interactionId?: string
      version?: number
    }
  | {
      /** askQuestion 用户回复事件，renderer 收到后清除 pending 状态 */
      type: 'ask_question_resolved'
      requestId: string
    }

/** 事件监听回调 */
export type AgentEventCallback = (event: AgentEvent) => void

/** AgentLoop 的当前状态 */
export type AgentState = 'idle' | 'running' | 'cancelled' | 'error'

/** system prompt 分层结构（见 SystemPromptBuilder；memoryContext 在 projectRules 之后） */
export interface SystemPromptLayers {
  agentRole: string
  baseRules?: string
  projectRules?: string | null
  memoryContext?: string | null
  skillContext?: string
  modeInstruction?: string
  /** 任务策略约束（如 headless economy 硬约束）；空则跳过 */
  taskPolicy?: string
  toolSummary?: string
  memorySnapshot?: string
}

/** AgentLoop 配置 */
export interface AgentLoopConfig {
  /** 系统提示词（向后兼容：等价于仅设置 agentRole 层） */
  systemPrompt?: string
  /** 6 层 system prompt（优先于 systemPrompt 字符串） */
  systemPromptLayers?: SystemPromptLayers
  toolSummaryRenderer?: (definitions: import('../model/types').ToolDefinition[]) => string
  /**
   * 同一 cache epoch 内复用的冻结 system prompt。
   * 有值时构造期不再按当前工具面重算 messages[0]。
   */
  reuseFrozenSystemPrompt?: string
  /** 本轮捕获的会话权限模式；裸构造测试默认请求批准。 */
  permissionMode?: import('../../shared/session/types').PermissionMode
  /** 能力上限（如只读子代理）；缺省表示无上限。 */
  permissionCeiling?: import('../../shared/permissions/types').PermissionCapabilityCeiling
  /** 权限规则引擎；Runtime 构造时必须注入已加载规则的实例。 */
  permissionManager: PermissionManager
  /**
   * 无交互授权通道（如 headless）时 ask 决策的拒绝原因；
   * 提供后 ask 不等待用户，直接以该原因拒绝。
   */
  permissionAskDeniedReason?: string
  /**
   * skillContext 层正文 token 估算（char/4）。
   * agentHandler 在拼完 skillContext 后算一次传入，AgentLoop 用它把"技能正文"
   * 单独算一桶，而不是从 frozenSystemPrompt 字符串里反向正则切分（脆弱）。
   */
  skillsTokenEstimate?: number
  /** 最大连续工具调用轮数，防止无限循环；null 表示不限制，由循环检测兜底 */
  maxToolRounds?: number | null
  /** 模型最大上下文窗口（tokens），用于计算动态压缩阈值（上限的 80%） */
  contextWindow?: number
  /** 当前模型是否支持图片输入（vision），用于 readTool 决定是否发送图片 */
  supportsVision?: boolean
  /** 全局工具执行策略：parallel 允许并发安全工具并行，sequential 强制顺序执行 */
  toolExecution?: 'parallel' | 'sequential'
  /** 全局最大并发工具数，小于 1 时按 1 处理 */
  maxParallelToolCalls?: number
  /** 提交压缩时按被折叠消息坐标聚合 checkpoint 文件。 */
  collectCompactionTouchedFiles?: (
    messageIds: readonly string[]
  ) => TouchedFilesSnapshot
  /**
   * 压缩回调：上下文压缩完成后触发，携带重建后的完整上下文与元数据。
   * 仅观察已提交结果；持久化由 CompactionService 请求 SessionStore 完成。
   */
  onCompaction?: (
    compactedContext: import('../model/types').ChatMessage[],
    meta: CompactionMeta
  ) => void
  /** 空闲计时、摘要与重调度均结束；宿主可据此释放本轮实例。 */
  onIdleSettled?: () => void
  onToolResultCommitted?: (
    content: import('../model/types').ChatMessage['content']
  ) => void
  /** 宿主在完整模型/工具边界提交并返回可追加的运行时输入。 */
  receiveRuntimeInputs?: (input: {
    messageId: string
    afterStep: number
  }) => Promise<readonly import('../model/types').ChatMessage[]>
  /**
   * 工具调用方言用户覆盖（来自 ModelConfig.toolDialect）。
   * 'auto'/未设置时走 preferredToolDialect 自动判定。
   */
  toolDialectOverride?: 'auto' | 'native' | 'xml'
  /**
   * 会话级缓存路由 key，透传到主对话 / 子代理轮次 modelPool.chat 的
   * ChatOptions.promptCacheKey。压缩等一次性内部调用不跟随（见 CONTEXT.md 术语边界）。
   */
  promptCacheKey?: string
  /**
   * 会话思考强度覆盖，仅透传到主对话 modelPool.chat 的 ChatOptions.reasoningEffort；
   * 压缩等内部调用不跟随（见 CONTEXT.md 术语边界）。
   */
  reasoningEffort?: ReasoningEffort
  /**
   * 停止通知受众：primary 含面向人类的操作指引；subagent（子代理装配）版本
   * 不含，避免误导读取摘要的父代理。
   */
  stopNoticeAudience?: import('./extensions/stopPolicyExtension').StopNoticeAudience
  /**
   * 投影层归档经济门槛：'auto' 按 provider 缓存档案的价格参数裁决；
   * 'off' 回到固定批量门槛（对照实验与回退用）。
   */
  projectionEconomics?: 'auto' | 'off'
  /** 可选的任务树请求预算守卫：每次发起真实模型请求前预留、结束后结算或释放。 */
  requestBudgetGuard?: import('./stream/streamTypes').RunRequestBudgetGuard | null
}

/** 压缩完成时传给 onCompaction 的元数据 */
export interface CompactionMeta {
  /** 模型生成的摘要原文（当前 state.text） */
  summary: string
  /** 压缩层级，等于账本 entries.length */
  compactionLevel: number
  /** 触发来源，仅诊断用 */
  trigger: LedgerTrigger
  /** 提交后的账本，供持久化；不含消息正文 */
  ledger: CompactionLedger
}
