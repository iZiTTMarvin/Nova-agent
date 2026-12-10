/**
 * 模型层类型定义
 * 对齐 OpenAI Chat Completions API 的请求/响应结构
 */

import type { ToolTruncationMeta } from '../../shared/tools/types'
import type { NormalizedUsage } from '../../shared/model/types'
import type { CacheStrategy, CacheProfileId, ModelRouteRef } from '../../shared/config/types'
import type { ReasoningEffort } from '../../shared/config/llmRegistry'

export type {
  NormalizedUsage,
  UsageDialect,
  CacheCountReport,
  UsageReport
} from '../../shared/model/types'
export { computeCacheHitRate } from '../../shared/model/types'

/**
 * 网关不兼容后被会话级禁用的请求能力（协议适配层概念，唯一类型来源）。
 * 每次因降级而重发都是一次新的物理 attempt，不得藏在同一次派发下。
 */
export type DowngradeCapability =
  | 'prompt_cache_key'
  | 'reasoning_content'
  | 'clear_thinking'
  | 'reasoning_effort'
  | 'thinking'

// ── 消息格式 ──────────────────────────────────────────────

/**
 * 多模态内容块。
 * OpenAI Chat Completions API 的 content 字段既支持纯字符串，
 * 也支持由 text 和 image_url 块组成的数组。
 */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: string } }

/** 从 content（string 或 ContentBlock 数组）中提取纯文本；回放/恢复数据中的 null 按空文本计 */
export function extractTextFromContent(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

/** 发送给模型的消息 */
export interface ChatMessage {
  /** 已投递的运行时续做指令，不能作为原始用户约束。 */
  contextInstruction?: boolean
  toolDelivery?: import('../../shared/session/types').ToolDelivery
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | ContentBlock[]
  /** assistant 消息可携带工具调用 */
  toolCalls?: ChatToolCall[]
  /** tool 消息必须携带 toolCallId */
  toolCallId?: string
  /**
   * 大输出 artifact 指针（role: 'tool' 时可选）。
   * 与 ToolResult.artifactId 对齐，便于会话重启后 read artifact:// 续读。
   */
  artifactId?: string
  /** 大输出截断元数据，与 ToolResult.truncationMeta 对齐 */
  truncationMeta?: ToolTruncationMeta
  /**
   * 内部消息标记（参考 OpenClacky 的 system_injected 机制）
   * 标记为 internal 的消息：
   * - 不被缓存标记选择器标记（不注入 cache_control）
   * - 默认不会发送给 API；但受控内部调用（如上下文压缩）可显式放行正文
   * - 无论是否放行正文，internal 字段本身都会在序列化时被剥离
   * 适用场景：压缩指令、运行时临时提示等动态信息
   */
  internal?: boolean
  /**
   * 排除出缓存断点选择，但仍发送给模型（用于每轮变化的尾部注入，如记忆 L2）。
   * 与 internal 不同：internal 默认不发送；skipCacheMarker 始终发送，只是不参与 cache_control 标记。
   */
  skipCacheMarker?: boolean
  /**
   * 运行时字段：本子轮聚合的 reasoning / thinking 正文，供模型历史回传用。
   * 不写入 renderer / UI blocks / 导出文件 / SessionMessage.content（约束 4）。
   */
  reasoningContent?: string
  /**
   * 产生 reasoningContent 的缓存档案 ID；与 ThinkingBlock.providerId 对齐。
   * 跨档案回放时由序列化门控剥离；缺省视为与当前档案兼容。
   */
  reasoningProviderId?: string
  /** 与紧随其后的 user 构成不可拆投递单元；仅存在于本地投影。 */
  inputPrelude?: boolean
  /**
   * 运行时档案坐标：普通 user 为 step 0；技能 prelude/user 为 step 0/1。
   * assistant/tool 为该 SessionMessage 内工具组序号。
   * 与 internal 一样只存在于本地上下文，API 序列化时剥离。
   */
  origin?: MessageOrigin
}

/** 运行时消息在档案中的来源。一组 assistant(toolCalls)+tool* 算一步。 */
export interface MessageOrigin {
  messageId: string
  step: number
  /** 同一 assistant 子轮之后的运行时输入坐标；避免旧压缩把新输入并入旧 origin。 */
  runtimeInputId?: string
}

export function isSameMessageOrigin(
  left: MessageOrigin | null | undefined,
  right: MessageOrigin | null | undefined
): boolean {
  return Boolean(
    left && right &&
    left.messageId === right.messageId &&
    left.step === right.step &&
    left.runtimeInputId === right.runtimeInputId
  )
}

/** 模型返回的工具调用 */
export interface ChatToolCall {
  id: string
  name: string
  arguments: string
}

// ── 工具 schema ─────────────────────────────────────────

/** 向模型暴露的工具描述 */
export interface ToolDefinition {
  name: string
  description: string
  /** JSON Schema 格式的参数定义 */
  parameters: Record<string, unknown>
  /**
   * 仅本地投影：Anthropic 工具前缀的稳定 cache_control 锚点。
   * ModelClient 不会把它写进 function schema，只用来选择 marker 下标。
   */
  cacheAnchor?: true
}

// ── 模型配置 ─────────────────────────────────────────────

/**
 * transportFetch 使用的 fetch 子集签名。
 * 由宿主在构造客户端时注入：Electron 主进程注入 Chromium 网络栈（遵循系统代理与系统证书），
 * headless 注入环境变量代理实现；缺省使用 Node 全局 fetch（直连、不读系统代理）。
 */
export type TransportFetchImpl = (
  url: string,
  init: {
    method?: string
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
  }
) => Promise<Response>

/**
 * 客户端的传输依赖。与 ModelClientConfig 分离：传输由进程装配决定，
 * 不属于用户可切换的模型配置，updateConfig 不得改动它。
 */
export interface ModelClientTransport {
  fetchImpl?: TransportFetchImpl
}

/** 创建 ModelClient 实例所需的配置 */
export interface ModelClientConfig {
  contextWindow?: number
  toolDialect?: import('../../shared/config/types').ModelConfig['toolDialect']
  baseUrl: string
  apiKey: string
  modelId: string
  /**
   * 注册表稳定引用；用于解析无密钥路由身份（观测分账与预算锚点兼容性）。
   * ad-hoc 配置缺省时路由身份记为无稳定引用，不由 baseUrl 反推伪造。
   */
  routeRef?: ModelRouteRef
  connectionRevision?: string
  /**
   * 缓存策略（兼容字段）。唯一类型来源：shared/config/types.CacheStrategy。
   * 与 cacheProfile 一并交给 resolveCacheProfile；缺省时按 URL/modelId 自动判定。
   */
  cacheStrategy?: CacheStrategy
  /**
   * 缓存档案覆盖。唯一类型来源：shared/config/types.CacheProfileId。
   * 'auto'/缺省时走 resolveCacheProfile 自动判定。
   */
  cacheProfile?: 'auto' | CacheProfileId
  /**
   * 思考强度覆盖。缺省或 'auto'：非 GLM 不发送；GLM 仍注入保留式思考。
   * 显式值按 provider 方言注入 reasoning_effort（GLM 额外带 thinking 对象）。
   */
  reasoningEffort?: ReasoningEffort
  /**
   * 是否支持图片输入。未设置时按优先级查注册表→字符串兜底→默认 false（见 resolveSupportsVision）。
   * 用于 API 层视觉投影（剥离 / provider 适配），与 UI 门控共用同一语义。
   */
  supportsVision?: boolean
}

// ── 流式事件 ─────────────────────────────────────────────

/** 模型产出的流式事件 */
export type ChatEvent =
  | { type: 'thinking_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call_start'; toolCallId: string; toolName: string; index: number }
  | { type: 'tool_call_delta'; toolCallId: string; argumentsDelta: string }
  | { type: 'tool_call'; toolCall: ChatToolCall }
  | { type: 'message_start' }
  | { type: 'message_end'; finishReason: 'stop' | 'tool_calls' | string }
  | { type: 'usage'; requestBudget?: import('./requestBudget').RequestBudgetMeasurement; usage: NormalizedUsage; source?: import('../../shared/model/types').UsageSource }
  | { type: 'error'; error: string; failure?: import('./failureTypes').ModelFailure }
  | { type: 'context_overflow'; rawError: string }
  | { type: 'cancelled' }
  /**
   * 网关拒绝 prompt_cache_key 后，本 client 已剥离该字段并重试一次。
   * StreamProcessor 转为 cache_diagnostic，不触发 fallback / 工具重跑。
   * @deprecated 新路径统一走 capability_downgrade；保留以兼容旧测试/诊断。
   */
  | { type: 'prompt_cache_key_stripped'; detail: string }
  /**
   * 网关拒绝某请求参数后，本 client 已记录会话级禁用并剥离重试。
   * StreamProcessor 调用 bumpEpoch('provider_capability_downgrade')。
   */
  | {
      type: 'capability_downgrade'
      capability: DowngradeCapability
      detail: string
    }
  /**
   * 最终请求体语义快照（仅哈希，无明文）。StreamProcessor 写入 CacheDiagnostics。
   */
  | {
      type: 'wire_snapshot'
      snapshot: import('./requestFingerprint').WireSnapshot
      source?: import('../../shared/model/types').UsageSource
    }
