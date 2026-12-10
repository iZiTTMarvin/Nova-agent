/**
 * 工具层类型定义
 * 定义工具的统一接口、执行上下文和返回结构
 */

import type { ToolDefinition } from '../model/types'
import type { SessionStore } from '../sessions/SessionStore'
import type { ReadActiveTurnDraft } from '../sessions'
import type { EventBus } from '../agent/EventBus'
import type { ReadState } from './editTool'
import type { AskQuestionItem, AskQuestionAnswer } from '../../shared/askQuestion/types'
import type { JsonValue, ToolTruncationMeta } from '../../shared/tools/types'
import type { ImageContent } from '../../shared/tools/types'
import type { Mode } from '../../shared/session/types'
import type { ModelClient } from '../model/ModelClient'
import type { PlanReviewResolution } from '../../shared/planReview'

export type { ToolTruncationMeta }

/** 工具执行模式：并发安全工具可以进入并发批次，顺序工具必须独占执行 */
export type ToolExecutionMode = 'parallel' | 'sequential'

/**
 * Immutable identity of one model-emitted tool invocation.
 *
 * It is absent when a host cannot provide a complete durable session/run
 * identity; tools must not synthesize partially identified lineage.
 */
export interface ToolInvocationRef {
  readonly sessionId: string
  readonly runId: string
  readonly messageId: string
  readonly toolCallId: string
}

/** Run lifecycle identity and shared workspace ownership are intentionally distinct. */
export interface ExecutionIdentity {
  readonly runId: string
  readonly resourceOwnerRunId: string
  readonly treeRootRunId?: string
  readonly writeScope?: readonly string[]
}

/**
 * 嵌套工具调用（如 run_code 沙箱内的 tools.read）的派发请求与结果。
 * 派发必须重入统一 Tool Runtime 执行流水线（权限/可用性/截断/取消全部生效），
 * 结果只回给发起方工具，不写入主对话历史。
 */
export interface NestedToolCallRequest {
  readonly toolName: string
  readonly args: Record<string, unknown>
}

export interface NestedToolCallResult {
  readonly toolCallId: string
  readonly toolName: string
  readonly success: boolean
  /** 成功时的工具输出文本（已过流水线截断与 sanitize） */
  readonly output: string
  /** 仅供代码沙箱使用的结构化结果；不写入主对话历史。 */
  readonly structuredContent?: JsonValue
  /** 失败原因（权限拒绝 / 组未激活 / 工具错误等，已含可读文案） */
  readonly error?: string
}

/** 工具触发的 Runtime 控制信号，不依赖本地化后的输出文本做控制流判断。 */
export type ToolControlSignal =
  | {
      type: 'mode_transition'
      previousMode: Mode
      currentMode: Mode
    }
  | { type: 'turn_complete' }

/** 工具执行上下文，携带工作区边界和 checkpoint 信息 */
export interface ToolContext {
  /** 工作区根目录的绝对路径，所有路径操作不得越界 */
  workingDir: string
  /**
   * 工作区根（与 workingDir 同义；专门用于写者租约按工作区分桶）。
   * 写工具用它向 writer lease 登记；只读工具不消费。
   */
  workspaceRoot?: string
  /** 当前 runId；用于 run 生命周期、interaction 与 generation fencing。 */
  runId?: string
  /** root run 的 workspace ownership group；writer lease 只使用此身份。 */
  resourceOwnerRunId?: string
  readonly treeRootRunId?: string
  readonly writeScope?: readonly string[]
  /**
   * 文件读取状态（read state）：记录"模型已 read 过哪些文件以及当时的内容/mtime"。
   * edit / write 工具的"先读后改"校验依赖此状态。
   *
   * 每个 AgentLoop 实例持有独立的 readState，由 toolBatchExecutor 注入。
   * 主 agent 与 sub agent 之间通过 clone 实现隔离，避免 sub agent 读过的文件
   * 污染主 agent 的校验逻辑。
   */
  readState: ReadState
  /** checkpoint 管理器（写入类工具需要通过它做写前备份） */
  checkpointManager?: import('../checkpoints/CheckpointManager').CheckpointManager
  /** 取消信号，用户点击取消时触发，bashTool 等长时间运行工具应监听此信号终止执行 */
  abortSignal?: AbortSignal
  /** 当前模型是否支持图片输入（vision），用于 readTool 决定是否发送图片 */
  supportsVision?: boolean
  /**
   * 会话级状态存储（可选）。
   * 仅 todo_write 等需要把状态外化到会话的工具使用；其他工具拿不到也无所谓。
   * 不存在时工具走降级路径，不影响主循环。
   */
  sessionStore?: SessionStore
  readActiveTurnDraft?: ReadActiveTurnDraft
  /** 当前会话 ID，与 sessionStore 配套使用 */
  sessionId?: string
  /** 当前单次模型工具调用的完整 durable 身份；由批执行器按调用注入。 */
  readonly invocationRef?: ToolInvocationRef
  /** 当前轮次使用的模型客户端，供需要派发子任务的工具装配宿主能力。 */
  modelClient?: ModelClient
  /** 当前轮次的工具解析入口，供需要创建隔离工具集的工具使用。 */
  resolveTool?: (name: string) => ToolExecutor | undefined
  /** 当前循环已注册的工具名集合，用于截断提示只提及可用工具 */
  availableToolNames?: ReadonlySet<string>
  /** 当前模型上下文窗口，供需要创建子 Agent 的宿主能力使用。 */
  contextWindow?: number
  /** 当前轮次运行模式，供宿主构造子 Agent 的行为上下文。 */
  mode?: Mode
  /**
   * 事件总线（可选）。提供工具向 main → renderer 链路发送自定义事件的能力。
   * 当前只 todo_write 使用，emit 'todos_updated' 触发 renderer store 更新。
   */
  eventBus?: EventBus
  /**
   * 自定义 shell 可执行路径（可选）。
   * 仅为 bash 工具使用：覆盖默认的 Shell 发现（pwsh / powershell / Git Bash / cmd）。
   * 路径不存在时 bash 工具会直接报错。
   */
  shellPath?: string
  /**
   * 需要注入到 PATH 前面的目录列表（可选）。
   * 仅为 bash 工具使用：让项目内的本地工具（node_modules/.bin、vendor 等）优先可用。
   * 仅绝对路径会被处理；空数组 / 仅含相对路径的输入会被忽略。
   */
  binDirs?: string[]
  /**
   * 会话级 artifact 存储（可选）。
   * bash / grep / read 在大输出时写入 artifact 目录，上下文只保留截断块 + 指针。
   */
  artifactStore?: import('../artifacts/ArtifactStore').ArtifactStore
  /**
   * askQuestion 阻塞回调（可选）。
   *
   * 注入路径（与 eventBus / readState 同一条透传链，不是在 agentHandler 直接拼 ToolContext）：
   *   agentHandler（setAskQuestionHandler，闭包捕获本次 eventBus + pendingAskQuestions）
   *     → AgentLoop（实例字段 askQuestionHandler）
   *       → executeBatch 的 options.askQuestion
   *         → toolBatchExecutor.buildToolContext 注入到 ToolContext
   *
   * 工具调用它发起一次提问请求，返回 Promise，resolve 时拿到用户答案。
   * 回调内部负责：创建 Promise → 存 resolve 到模块级 pendingAskQuestions → emit 事件到 renderer → IPC 回复时 resolve。
   * 不存在时工具降级为 no-op（不阻塞）；是否可交互由宿主按 run 身份装配。
   */
  askQuestion?: (requestId: string, questions: AskQuestionItem[]) => Promise<AskQuestionAnswer[]>
  /** 等待宿主对当前工具调用完成计划审阅。 */
  requestPlanReview?: (ref: ToolInvocationRef) => Promise<PlanReviewResolution>
  /**
   * 普通模式切换由宿主完成：同步 WorkspaceService、会话元数据与当前 AgentLoop。
   * 进入只读 Plan 可自动完成；退出 Plan 的用户确认由 PermissionManager 在执行前处理。
   */
  switchMode?: (
    targetMode: Extract<Mode, 'plan' | 'default'>,
    reason: string
  ) => Promise<{ previousMode: Mode; currentMode: Mode }>
  /**
   * 执行 generation fencing：副作用前必须为 true。
   * generation 失效（grace 超时 / interrupted）后拒绝写文件与 checkpoint。
   */
  assertExecutionCurrent?: () => boolean
  /**
   * 嵌套工具派发入口（当前唯一消费方：run_code 沙箱工具桥）。
   * 由批执行器从当前批次依赖派生：嵌套调用重入 executeToolBatch，
   * 走与模型直调完全相同的可用性/权限/取消/截断工序；
   * 嵌套调用自身不再携带该入口（禁止无限递归派发）。
   * 调用方必须持有完整 invocationRef 身份（沙箱工具以此建立父子关联）。
   */
  dispatchNestedToolCall?: (request: NestedToolCallRequest) => Promise<NestedToolCallResult>
}

/** 副作用入口统一 fencing：abort + generation */
export function assertSideEffectAllowed(context: ToolContext, label = '操作'): void {
  if (context.abortSignal?.aborted) {
    throw new Error(`${label}已取消`)
  }
  if (context.assertExecutionCurrent && !context.assertExecutionCurrent()) {
    throw new Error(`${label}被拒绝：执行 generation 已失效`)
  }
}

/** 图片内容块，用于多模态工具结果（如 readTool 读取图片） */
export type { ImageContent } from '../../shared/tools/types'

/** 运行中进程的会话句柄：ref 用于后续轮询/续接，state 标记进程当前是否仍在跑 */
export interface ToolProcessHandle {
  ref: string
  state: 'running' | 'exited'
}

/** 工具执行结果 */
export interface ToolResult {
  /** 是否执行成功 */
  success: boolean
  /** 工具输出（文本格式，供模型理解） */
  output: string
  /** 运行期结构化结果；仅嵌套调用消费，不复制进会话或模型消息。 */
  structuredContent?: JsonValue
  /** 错误信息（仅在 success=false 时有值） */
  error?: string
  /**
   * 图片内容列表（可选）。
   * 当工具返回图片时，output 为文字说明，images 为 base64 编码的图片数据。
   * AgentLoop 会将 output + images 组合为多模态 content 数组发送给模型。
   */
  images?: ImageContent[]
  evidence?: import('../../shared/evidence').EvidenceReference[]
  /**
   * 大输出落盘后的会话内 artifact ID。
   * 模型上下文只保留截断文本 + artifact:// 指针；全文可通过 read artifact:// 续读。
   */
  artifactId?: string
  /** 截断元数据：总行数/字节数、展示行数等，供 UI 与持久化使用 */
  truncationMeta?: ToolTruncationMeta
  /**
   * 进程退出码（仅执行外部命令的工具提供）。
   * 非零退出码不算工具故障（success 仍为 true），因此调用方要判定命令成败必须看本字段，
   * 不能从 success 推断。
   */
  exitCode?: number
  /** 随工具结果持久化的进程退出确认事实。 */
  processOutcome?: import('../../shared/tools/types').ToolProcessOutcome
  /** 成功执行后交给 AgentLoop 的结构化控制信号。 */
  control?: ToolControlSignal
  /**
   * 运行中进程会话句柄：只有 bash / shell_session 在进程未随调用结束时填充；
   * UI 据此区分「跑完了」与「还在跑」，不进入模型上下文与持久化侧车。
   */
  processHandle?: ToolProcessHandle
  /** 当前工具结果已显式读取的后台通知 ID；只用于持久消费消重，不进入模型 wire 正文。 */
  subagentNotificationIds?: string[]
}

/** 工具执行器接口，所有工具必须实现 */
export interface ToolExecutor {
  /** 工具名称，全局唯一 */
  name: string
  /** 工具描述，供模型理解用途 */
  description: string
  /** JSON Schema 格式的入参定义，供模型生成调用 */
  parameters: ToolDefinition['parameters']
  /** Code Mode 返回值 schema；不进入模型原生 tool schema。 */
  codeModeResultSchema?: Record<string, unknown>
  /** 输出最大字符数，超出后由 AgentLoop 通过 TruncationPipeline 截断。未设置则不限制 */
  maxResultSizeChars?: number
  /** 工具默认执行模式。未声明时视为 sequential。 */
  executionMode?: ToolExecutionMode
  /**
   * 判断当前入参和上下文是否允许并发执行。
   * 未声明或抛错时一律视为不安全，避免误把有副作用的工具放进并发批次。
   */
  isConcurrencySafe?: (args: Record<string, unknown>, context: ToolContext) => boolean
  /** 执行工具 */
  execute(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>
  /**
   * 等待类调用（等子代理、读后台进程输出等）不产生新信息：既不推进循环检测的
   * 无进展窗口，也不算作进展。由工具自己按入参声明，kernel 不认识具体工具名。
   */
  isProgressNeutral?: (args: Record<string, unknown>) => boolean
}
