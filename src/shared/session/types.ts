import type {
  SubagentActivityProjection,
  SubagentSessionListMetadata
} from '../subagents'
import type { TodoItem } from '../todo/types'
import type { ToolTruncationMeta } from '../tools/types'

/** 当时投递的注入片段；用户原文仍由 userMessageId 指向的消息拥有。 */
export interface UserDeliveryFacts {
  userMessageId: string
  sessionPrefix: string | null
  modeInstruction: string
  /** 缺省表示旧会话或未变换输入；不得用当前技能正文补写历史。 */
  skillInput?: { assistantPrelude: string; userContent: string }
  /** 本轮实际任务文本与落盘原文不同时记录；重建必须用它，否则前后请求不一致并打断前缀缓存。 */
  deliveredInput?: string
}

/** 工具结果的当前投递表示：提交时为 original 全文，首次投影归档后改写为 archive；全文仍由 result 拥有。 */
export type ToolDelivery =
  | { version: 1; kind: 'original'; bodySha256: string }
  | { version: 1; kind: 'archive'; bodySha256: string; placeholder: string }

export interface ToolDeliveryTarget {
  readonly messageId: string
  readonly step: number
  readonly toolCallId: string
  readonly delivery: Extract<ToolDelivery, { kind: 'archive' }>
}

/** 运行模式：plan 只读分析、default 协作模式、auto 高自动化 */
/**
 * 行为模式（ModeSwitch）：
 * - default：模型自主循环（协作聊天）
 * - plan：只读规划
 * - pilot：领航，用内置方法组织开发，复用普通 Run 与工具面
 * 权限档位由 PermissionMode 独立表达，不再用 Mode 表达 auto。
 */
export type Mode = 'plan' | 'default' | 'pilot' | 'learn'

/** 当前会话的工具执行权限档位。 */
export type PermissionMode = 'request_approval' | 'auto' | 'full_access'

/** 消息角色 */
export type MessageRole = 'user' | 'assistant' | 'system' | 'tool'

/** 工具调用记录 */
export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

// ── 顺序消息块类型 ──────────────────────────────────

/** 思考块 */
export interface ThinkingBlock {
  type: 'thinking'
  responseStep?: number
  content: string
  /**
   * 产生该 thinking 的缓存档案 ID（如 glm / kimi / deepseek）。
   * 用于跨模型回放门控；旧数据缺省时视为与当前档案兼容。
   */
  providerId?: string
  /**
   * 本段思考耗时（毫秒）。流式封存时写入并随消息持久化；旧数据缺省。
   */
  durationMs?: number
}

/** 正文块 */
export interface TextBlock {
  type: 'text'
  responseStep?: number
  content: string
  /** 该响应及工具结果之后投递的运行时指令；不属于用户原文或可见回复。 */
  continuation?: string
}

/** 工具调用块 */
export interface ToolBlock {
  type: 'tool'
  resultImages?: import('../tools/types').ImageContent[]
  evidence?: import('../evidence').EvidenceReference[]
  delivery?: ToolDelivery
  responseStep?: number
  toolCallId: string
  toolName: string
  arguments: Record<string, unknown>
  status: 'running' | 'success' | 'error'
  result?: string
  processOutcome?: import('../tools/types').ToolProcessOutcome
  artifactId?: string
  truncationMeta?: ToolTruncationMeta
  /** 当前工具结果已显式读取的后台通知 ID；只用于持久消费消重，不进入模型 wire 正文。 */
  subagentNotificationIds?: string[]
}

/** 图片块（用户消息中携带的图片，用于 UI 流式渲染） */
export interface ImageBlock {
  type: 'image'
  fileName: string
  /** base64 data: URI，可直接作为 <img src> 渲染 */
  dataUrl: string
  mimeType: string
}

/** 交互式上下文压缩触发来源（idle 后台压缩静默，不进入消息流） */
export type CompactionDividerTrigger = 'manual' | 'threshold' | 'overflow'

/** 消息流内的上下文压缩分隔线块；仅 completed 态落盘，running 态只驻留活跃流 */
export interface CompactionBlock {
  type: 'compaction'
  compactionId: string
  trigger: CompactionDividerTrigger
  status: 'running' | 'completed'
  beforePercent?: number
  afterPercent?: number
  beforeTokens?: number
  afterTokens?: number
  contextWindow?: number
  createdAt: number
}

export const RUNTIME_INPUT_VERSION = 2

export type PersistedQueueImageRef = Pick<ImageBlock, 'fileName' | 'dataUrl' | 'mimeType'>

interface RuntimeInputPosition {
  readonly type: 'runtime_input'
  readonly afterStep: number
  readonly order: number
  readonly content: string
}

export type SubagentNotificationSubject = 'user_steer'

export interface SubagentNotificationInput extends RuntimeInputPosition {
  // v1 历史会话与 v2 使用相同字段；待历史会话迁移完成后可移除 v1。
  readonly version: 1 | 2
  readonly inputKind: 'subagent_notification'
  readonly notificationId: string
  readonly sourceRunId: string
  /** 缺省表示子代理终态完成通知；'user_steer' 表示用户直连子代理补充后的轻提示。 */
  readonly subject?: SubagentNotificationSubject
  /** subject === 'user_steer' 时的结构化展示事实，供渲染层直接显示轻提示而无需反解正文。 */
  readonly childSessionId?: string
  readonly nickname?: string
  readonly userMessage?: string
}

export type RuntimeInputBlock =
  | SubagentNotificationInput
  | (RuntimeInputPosition & {
      readonly version: 2
      readonly inputKind: 'user_steering'
      readonly submissionId: string
      readonly actor: 'user' | 'parent_agent'
      readonly imageRefs?: readonly PersistedQueueImageRef[]
    })
  | (RuntimeInputPosition & {
      readonly version: 2
      readonly inputKind: 'turn_aborted' | 'interrupted_subagents' | 'goal_steering'
      readonly entryId: string
    })

export function runtimeInputId(block: RuntimeInputBlock): string {
  if (block.inputKind === 'subagent_notification') return block.notificationId
  if (block.inputKind === 'user_steering') return block.submissionId
  return block.entryId
}

function requireInputString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`runtime_input: "${field}" must be a non-empty string`)
  }
  return value
}

export function decodeRuntimeInputBlock(raw: unknown): RuntimeInputBlock {
  if (!raw || typeof raw !== 'object') throw new Error('runtime_input: not an object')
  const { type, version, inputKind, afterStep, order, content, ...fields } = raw as Record<string, unknown>
  if (type !== 'runtime_input') throw new Error('runtime_input: invalid type')
  if (version !== 1 && version !== RUNTIME_INPUT_VERSION) {
    throw new Error(`runtime_input: unsupported version ${String(version)}`)
  }
  if (typeof afterStep !== 'number' || !Number.isSafeInteger(afterStep) || afterStep < -1) {
    throw new Error('runtime_input: "afterStep" must be an integer greater than or equal to -1')
  }
  if (typeof order !== 'number' || !Number.isSafeInteger(order) || order < 0) {
    throw new Error('runtime_input: "order" must be a non-negative integer')
  }
  if (typeof content !== 'string') throw new Error('runtime_input: invalid content')
  const position = { type, afterStep, order, content } as const
  if (inputKind === 'subagent_notification') {
    const { subject, childSessionId, nickname, userMessage } = fields
    if (subject !== undefined && subject !== 'user_steer') {
      throw new Error(`runtime_input: invalid notification subject ${String(subject)}`)
    }
    if (
      subject === undefined &&
      (childSessionId !== undefined || nickname !== undefined || userMessage !== undefined)
    ) {
      throw new Error('runtime_input: user_steer metadata requires subject="user_steer"')
    }
    if (subject === 'user_steer' && version !== RUNTIME_INPUT_VERSION) {
      throw new Error(`runtime_input: unsupported version ${String(version)} for user_steer`)
    }
    return {
      ...position,
      version,
      inputKind,
      content: requireInputString(content, 'content'),
      notificationId: requireInputString(fields.notificationId, 'notificationId'),
      sourceRunId: requireInputString(fields.sourceRunId, 'sourceRunId'),
      ...(subject ? { subject } : {}),
      ...(childSessionId !== undefined
        ? { childSessionId: requireInputString(childSessionId, 'childSessionId') }
        : {}),
      ...(nickname !== undefined ? { nickname: requireInputString(nickname, 'nickname') } : {}),
      ...(userMessage !== undefined
        ? { userMessage: requireInputString(userMessage, 'userMessage') }
        : {})
    }
  }
  if (version === 2) {
    if (inputKind === 'turn_aborted' || inputKind === 'interrupted_subagents' || inputKind === 'goal_steering') {
      return { ...position, version, inputKind, content: requireInputString(content, 'content'), entryId: requireInputString(fields.entryId, 'entryId') }
    }
    if (inputKind === 'user_steering') {
      const { actor, imageRefs } = fields
      if (actor !== 'user' && actor !== 'parent_agent') throw new Error('runtime_input: invalid actor')
      if (imageRefs !== undefined && !Array.isArray(imageRefs)) throw new Error('runtime_input: invalid imageRefs')
      if (!content.trim() && !imageRefs?.length) throw new Error('runtime_input: empty user steering')
      return {
        ...position, version, inputKind, actor,
        submissionId: requireInputString(fields.submissionId, 'submissionId'),
        ...(imageRefs ? { imageRefs: imageRefs.map(decodeQueueImageRef) } : {})
      }
    }
  }
  throw new Error(`runtime_input: invalid inputKind ${String(inputKind)}`)
}

function decodeQueueImageRef(raw: unknown): PersistedQueueImageRef {
  if (!raw || typeof raw !== 'object') throw new Error('runtime_input: invalid image reference')
  const { dataUrl, fileName, mimeType } = raw as Record<string, unknown>
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('nova-image://')) {
    throw new Error('runtime_input: invalid image reference URL')
  }
  return {
    dataUrl,
    fileName: requireInputString(fileName, 'fileName'),
    mimeType: requireInputString(mimeType, 'mimeType')
  }
}

/** 顺序消息块：按流式事件的到达顺序排列 */
export type MessageBlock = ThinkingBlock | TextBlock | ToolBlock | ImageBlock | RuntimeInputBlock | CompactionBlock

// ── 消息类型 ──────────────────────────────────────────────

/** 分叉点 UI 元信息（主进程折叠 active path 时附加） */
export interface BranchMeta {
  /** 当前节点在兄弟中的序号（1-based） */
  index: number
  /** 兄弟分支总数 */
  total: number
  /** 所有兄弟节点 id（含自身），按 timestamp 升序 */
  siblingIds: string[]
}

/** 单条消息 */
export interface Message {
  id: string
  sessionId: string
  role: MessageRole
  /**
   * 正文文本。新版本以 blocks 为事实源时，content 为加载投影，勿与 blocks 双向同步写。
   */
  content: string
  /**
   * 工具调用列表。新版本由 blocks 中 tool 块投影而来。
   */
  toolCalls?: ToolCall[]
  /**
   * 顺序块数组，按流式事件顺序排列的 thinking/text/tool 块。
   * 新版本消息以此为唯一事实源。
   */
  blocks?: MessageBlock[]
  /** 单条消息 schema 子版本；1 = blocks 为事实源 */
  messageSchemaVersion?: number
  /** 该 user 消息由运行时接力创建，不代表用户输入或授权。 */
  internalSource?: 'runtime_input'
  /**
   * true 表示本条消息是 cancel 中断产生的。
   * 持久化层在 saveAssistantMessage 时根据 message_end.interrupted 写入，
   * 历史会话加载后 UI 据此显示「已中断」标识。
   */
  interrupted?: boolean
  /** 存在兄弟分支时由主进程附加，供 UI 翻页器展示 ‹ k/n › */
  branch?: BranchMeta
  /** assistant 回合的开始时刻，用于历史工作时长展示 */
  turnStartedAt?: number
  /** assistant 回合的结束时刻，用于历史工作时长展示 */
  turnEndedAt?: number
  timestamp: number
}

interface SessionBase {
  id: string
  workspaceRoot: string
  mode: Mode
  permissionMode: PermissionMode
  createdAt: number
  updatedAt: number
  messageCount: number
  /** 侧边栏展示的会话标题 */
  title?: string
  /** 置顶标记：置顶会话在侧边栏独立分区展示；旧会话缺省视为未置顶 */
  pinned?: boolean
  memoryOptOut?: boolean
  memorySnapshot?: import('../memory/types').MemorySnapshotSummary
  /** 存在即表示这条会话读不出来，只能查看原因或删除，不能打开 */
  loadError?: import('./loadError').SessionLoadErrorCategory
}

/** 普通会话摘要不携带 child lineage。 */
export interface PrimarySession extends SessionBase {
  kind: 'primary'
  /** 尚未提交的内存草稿；不属于历史列表，也不写入持久化格式。 */
  isDraft?: true
  subagent?: never
}

/** Child Session 摘要只暴露导航所需的窄 lineage/profile。 */
export interface SubagentSession extends SessionBase {
  kind: 'subagent'
  subagent: SubagentSessionListMetadata
}

/** 会话摘要（用于列表展示，不含消息体）。 */
export type Session = PrimarySession | SubagentSession

/** 会话详情（含完整消息列表，用于加载历史对话） */
export type SessionDetail = Session & {
  /** 累计用量独立于消息分页恢复；旧会话可能没有记录。 */
  usage?: import('./usage').SessionUsageSnapshot | null
  contextBreakdown?: import('../agent/contextBreakdown').ContextBreakdown
  messages: Message[]
  /** 当前会话直接拥有的 Child Session 投影，可由 durable owners 重新构建。 */
  subagentProjections: SubagentActivityProjection[]
  /** Child Session 原始任务从首条 user message 派生，不复制进 metadata。 */
  subagentTask?: string
  /**
   * 首屏是否只返回了尾部子集；为 true 时表示 messages 之前还有更早历史，
   * 可通过 load-session-messages 按游标补载。
   */
  hasMoreMessagesAbove?: boolean
  /** 当前激活叶子 id；正常 UI 不依赖，调试与 Tier 1 上下文用 */
  currentLeafId?: string | null
  /**
   * 会话级待办清单随详情透出，renderer 水合 TodoPanel；
   * 旧会话或从未写过待办的会话缺省。
   */
  todos?: TodoItem[]
  /** 待办所属轮次与终态封存元信息；旧会话缺省 */
  todoMeta?: import('../todo/types').TodoListMeta
}
