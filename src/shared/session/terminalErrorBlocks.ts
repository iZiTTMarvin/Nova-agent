/**
 * 终态错误并入消息 blocks：主进程落盘与渲染层 UI 共用，避免文案/标错逻辑分叉。
 */
import { parseModelFailureError, type ModelFailureKind } from '../model/failureKinds'

export const TERMINAL_ERROR_NOTICE_PREFIX = '⚠️ '
export const CONTEXT_BUDGET_EXCEEDED_NOTICE =
  '对话内容已超过模型上下文预算。请移除部分图片、缩短消息，或新建会话后重试。'
/** 已拿到响应头后断流：请求可能已送达，不能改写成「网络连不上」或提供重试 */
export const REMOTE_RESULT_UNKNOWN_NOTICE = '远端结果与费用未知，已停止自动重试。'
/** 执行权被新请求接管：不是失败，不给重试动作 */
export const AUTHORITY_TAKEN_OVER_NOTICE = '本轮执行已被新的请求接管，历史保持不变。'
/** 本地运行状态落盘失败的机器前缀与统一提示文案 */
export const LOCAL_PERSISTENCE_ERROR_PREFIX = 'LocalPersistenceError:'
export const LOCAL_PERSISTENCE_NOTICE =
  '本地运行状态保存失败（文件可能正被其他程序占用或磁盘不可写），本轮已停止。请稍后重试。'
/** 上下文恢复失败家族的统一收尾；读侧据此认出落盘的历史提示 */
const CONTEXT_RECOVERY_NOTICE_SUFFIX = '，本轮已停止。原始记录已保留，可重试继续任务。'

export function encodeLocalPersistenceError(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error ?? '未知写入错误')
  return `${LOCAL_PERSISTENCE_ERROR_PREFIX} ${detail}`
}

/** 错误恢复动作：展示侧据此渲染按钮，语义跨端一致 */
export type TerminalErrorAction =
  | 'open-settings'
  | 'retry'
  | 'switch-model'
  | 'new-session'
  | 'export-diagnostics'

const NON_SSE_NOTICE_PREFIX = '服务商返回了非预期的响应格式（'
const NON_SSE_NOTICE_SUFFIX = '），请检查接口地址或代理设置。'
const CLIENT_HTTP_NOTICE_PREFIX = '请求被服务商拒绝（'
const CLIENT_HTTP_NOTICE_SUFFIX = '），请检查模型配置或导出诊断包排查。'
const DETERMINISTIC_NETWORK_NOTICE_PREFIX = '无法连接服务商（'
const DETERMINISTIC_NETWORK_NOTICE_SUFFIX = '），请检查接口地址、证书或代理设置。'

/** 每类失败的用户文案与建议动作；文案说人话，动作可执行 */
const MODEL_FAILURE_PRESENTATIONS: Record<ModelFailureKind, { text: string; actions: TerminalErrorAction[] }> = {
  auth: { text: 'API Key 不对或已失效，请到设置里检查服务商配置。', actions: ['open-settings'] },
  provider_billing: { text: '服务商账户余额不足或已欠费，充值后即可恢复。', actions: ['open-settings'] },
  rate_limit: { text: '触发了服务商限流，自动重试已停止；可以稍后重试或先换个模型。', actions: ['retry', 'switch-model'] },
  network: { text: '网络连不上服务商，请检查网络或代理设置后重试。', actions: ['retry'] },
  timeout: { text: '服务商响应超时了，重试通常可以解决。', actions: ['retry'] },
  context_overflow: { text: CONTEXT_BUDGET_EXCEEDED_NOTICE, actions: ['new-session'] },
  provider_unavailable: { text: '服务商暂时不可用，可以换个模型或稍后再试。', actions: ['switch-model'] },
  provider_protocol: { text: '模型返回的工具调用格式不完整或不一致，本轮已停止，未执行这批工具。可以换个模型或导出诊断包排查。', actions: ['switch-model', 'export-diagnostics'] },
  unknown: { text: '出了个没识别出来的问题，可以导出诊断包帮忙定位。', actions: ['export-diagnostics'] }
}

function isRemoteResultUnknown(message: string): boolean {
  return message.includes(REMOTE_RESULT_UNKNOWN_NOTICE)
}

function sanitizeDisplaySnippet(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***')
    .replace(/sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}/g, '***')
    .replace(/\s+/g, ' ')
    .trim()
}

function formatSpecificModelFailure(kind: ModelFailureKind, message: string): {
  text: string
  actions: TerminalErrorAction[]
} | null {
  const cleaned = sanitizeDisplaySnippet(
    message.replace(/^(?:http_retryable|http_fatal|network_reset|network_fatal|timeout_connect|timeout_first_byte|timeout_idle|timeout_total|unknown):\s*/i, '')
  )
  if (kind === 'unknown') {
    const nonSseMatch = /服务端返回非 SSE 响应（([^）]+)）(?:[：:]\s*(.*))?$/.exec(cleaned)
    if (nonSseMatch) {
      const contentType = nonSseMatch[1]!.trim()
      const detail = nonSseMatch[2]?.trim() ?? ''
      const brief = detail.length > 100 ? `${detail.slice(0, 100)}…` : detail
      const summary = brief ? `${contentType}：${brief}` : contentType
      return {
        text: `${NON_SSE_NOTICE_PREFIX}${summary}${NON_SSE_NOTICE_SUFFIX}`,
        actions: ['open-settings', 'export-diagnostics']
      }
    }
    const httpMatch = /API\s*错误\s*(4\d{2})\s*[:：]\s*(.*)$/.exec(cleaned)
    if (httpMatch) {
      const status = httpMatch[1]!
      const body = httpMatch[2]?.trim() ?? ''
      const extracted = extractInlineErrorSummary(body) ?? (body && !body.startsWith('<') ? body : '')
      const brief = extracted.length > 120 ? `${extracted.slice(0, 120)}…` : extracted
      const summary = brief ? `HTTP ${status}：${brief}` : `HTTP ${status}`
      return {
        text: `${CLIENT_HTTP_NOTICE_PREFIX}${summary}${CLIENT_HTTP_NOTICE_SUFFIX}`,
        actions: ['open-settings', 'export-diagnostics']
      }
    }
  }
  if (kind === 'network' && /^network_fatal:/i.test(message.trim())) {
    const brief = cleaned.length > 120 ? `${cleaned.slice(0, 120)}…` : cleaned
    if (brief) {
      return {
        text: `${DETERMINISTIC_NETWORK_NOTICE_PREFIX}${brief}${DETERMINISTIC_NETWORK_NOTICE_SUFFIX}`,
        actions: ['open-settings', 'retry']
      }
    }
  }
  return null
}

/** 将内部预算错误转换为用户可执行的提示，其他错误保留原文。 */
export function formatTerminalErrorMessage(error: string): string {
  const modelFailure = parseModelFailureError(error)
  if (modelFailure) {
    // unknown 分类可能包裹更具体的旧家族错误（如压缩链抛的 ContextBudgetExceeded）；
    // 内层能翻出更准确指引时优先内层
    if (modelFailure.kind === 'unknown') {
      const inner = formatTerminalErrorMessage(modelFailure.message)
      if (inner !== modelFailure.message) return inner
    }
    if (isRemoteResultUnknown(modelFailure.message)) return REMOTE_RESULT_UNKNOWN_NOTICE
    const specific = formatSpecificModelFailure(modelFailure.kind, modelFailure.message)
    if (specific) return specific.text
    return MODEL_FAILURE_PRESENTATIONS[modelFailure.kind].text
  }
  if (error.startsWith('ContextRecoveryFailed:')) {
    const reason = error.slice('ContextRecoveryFailed:'.length).trim()
    // 执行权被接管不是失败，不提示重试（新请求已在处理）。
    if (reason === 'authority-expired') return AUTHORITY_TAKEN_OVER_NOTICE
    const detail = reason === 'invalid-summary' ? '模型返回的历史摘要未通过完整性校验'
      : reason === 'empty-summary' ? '模型没有返回历史摘要'
      : reason === 'request-overflow' ? '摘要请求超过模型可接收的上下文'
      : reason === 'summary-budget' ? '历史摘要仍超出可用预算'
      : reason === 'required-facts-budget' ? '需要逐字保留的要求超出模型可用上下文'
      : reason === 'commit-rejected' ? '历史摘要未能安全保存'
      : reason === 'stale-context' ? '会话上下文已变化，旧摘要未被采纳'
      : '历史摘要请求失败'
    return `${detail}${CONTEXT_RECOVERY_NOTICE_SUFFIX}`
  }
  if (error.startsWith(LOCAL_PERSISTENCE_ERROR_PREFIX)) {
    return LOCAL_PERSISTENCE_NOTICE
  }
  return error.startsWith('ContextBudgetExceeded:')
    ? CONTEXT_BUDGET_EXCEEDED_NOTICE
    : error
}

/** 从终态错误文本解析建议动作；无分类前缀的错误没有按钮。 */
export function resolveTerminalErrorActions(error: string): TerminalErrorAction[] {
  const modelFailure = parseModelFailureError(error)
  if (!modelFailure) {
    // 旧家族前缀没有 ModelFailure 分类，但语义明确：与文案翻译保持同一映射
    if (error.startsWith('ContextBudgetExceeded:')) return ['new-session']
    if (error.startsWith(LOCAL_PERSISTENCE_ERROR_PREFIX)) return ['retry', 'export-diagnostics']
    return []
  }
  if (isRemoteResultUnknown(modelFailure.message)) return []
  // unknown 包裹更具体错误时（如压缩链抛的 ContextBudgetExceeded），跟随内层语义给动作，
  // 与 formatTerminalErrorMessage 的内层回退保持一致
  if (modelFailure.kind === 'unknown') {
    const innerActions = resolveTerminalErrorActions(modelFailure.message)
    if (innerActions.length > 0) return innerActions
  }
  const specific = formatSpecificModelFailure(modelFailure.kind, modelFailure.message)
  if (specific) return specific.actions
  return MODEL_FAILURE_PRESENTATIONS[modelFailure.kind].actions
}

/** 生成终态错误提示文案（含统一前缀） */
export function formatTerminalErrorNotice(error: string): string {
  return `${TERMINAL_ERROR_NOTICE_PREFIX}${formatTerminalErrorMessage(error)}`
}

function extractInlineErrorSummary(raw: string): string | null {
  const start = raw.indexOf('{')
  if (start === -1) return null
  try {
    const parsed: unknown = JSON.parse(raw.slice(start))
    if (!parsed || typeof parsed !== 'object') return null
    const rec = parsed as Record<string, unknown>
    const err = rec.error && typeof rec.error === 'object' ? rec.error as Record<string, unknown> : null
    const baseResp = rec.base_resp && typeof rec.base_resp === 'object' ? rec.base_resp as Record<string, unknown> : null
    const msg =
      (typeof err?.message === 'string' && err.message.trim()) ||
      (typeof baseResp?.status_msg === 'string' && baseResp.status_msg.trim()) ||
      (typeof rec.message === 'string' && rec.message.trim()) ||
      ''
    return msg || null
  } catch {
    return null
  }
}

/** 将重试阶段的原始错误压缩为单行可读原因，供界面状态行展示且不暴露凭据。 */
export function formatRetryReason(error: string): string | undefined {
  const cleaned = error
    .replace(/^(?:http_retryable|http_fatal|network_reset|timeout_connect|timeout_first_byte|timeout_idle|timeout_total):\s*/i, '')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***')
    .replace(/sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}/g, '***')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return undefined

  const httpMatch = /API\s*错误\s*(\d{3})\s*[:：]\s*(.*)$/.exec(cleaned)
  if (httpMatch) {
    const status = Number(httpMatch[1])
    const body = httpMatch[2]?.trim() ?? ''
    const summary = extractInlineErrorSummary(body) ?? (body && !body.startsWith('<') ? body : '')
    const brief = summary.length > 80 ? `${summary.slice(0, 80)}…` : summary
    if (status === 429) {
      return brief ? `触发限流（HTTP 429）：${brief}` : '触发服务商限流（HTTP 429）'
    }
    return brief ? `服务商返回 HTTP ${status}：${brief}` : `服务商返回 HTTP ${status}`
  }

  if (/timeout_connect|建连超时|CONNECT_TIMEOUT/i.test(error)) {
    return '连接服务商超时'
  }
  if (/timeout_first_byte|timeout_idle|timeout_total|超时/i.test(error)) {
    return '等待服务商响应超时'
  }

  const netCode = /(net::ERR_[A-Z0-9_]+|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE)/i.exec(cleaned)
  if (netCode) {
    return `网络连接失败（${netCode[1]}）`
  }

  if (/SSE ended before model completion/i.test(cleaned)) {
    return '服务端流提前中断'
  }

  return cleaned.length > 100 ? `${cleaned.slice(0, 100)}…` : cleaned
}

/** 可被本函数处理的最小 block 形状（兼容 MessageBlock / RendererMessageBlock） */
export type TerminalErrorBlockLike = {
  type: string
  content?: string
  status?: string
  result?: string
}

/**
 * 将终态错误并入 blocks：
 * - running / 无 status 的 tool → status=error，result=翻译后文案
 * - 末尾已是 text → 拼接提示；否则新增 text 块
 */
export function appendTerminalErrorToBlocks<T extends TerminalErrorBlockLike>(
  blocks: readonly T[],
  error: string
): T[] {
  const notice = formatTerminalErrorNotice(error)
  // tool 行的 result 同样出翻译后文案：分类前缀是机器协议，不给用户看
  const display = formatTerminalErrorMessage(error)
  const out = blocks.map(b => {
    if (b.type === 'tool' && (b.status === 'running' || !b.status)) {
      return { ...b, status: 'error', result: display }
    }
    return b
  })

  const last = out[out.length - 1]
  if (last && last.type === 'text' && typeof last.content === 'string') {
    out[out.length - 1] = {
      ...last,
      content: `${last.content}\n\n${notice}`
    }
  } else {
    out.push({ type: 'text', content: notice } as T)
  }
  return out
}

/** 会落盘的全部提示文案；与写侧同一张表，读侧据此把提示从正文里认出来 */
const KNOWN_NOTICE_TEXTS = new Set<string>([
  ...Object.values(MODEL_FAILURE_PRESENTATIONS).map(presentation => presentation.text),
  CONTEXT_BUDGET_EXCEEDED_NOTICE,
  REMOTE_RESULT_UNKNOWN_NOTICE,
  AUTHORITY_TAKEN_OVER_NOTICE,
  LOCAL_PERSISTENCE_NOTICE
])

/** 提示文案 → 建议动作：与 resolveTerminalErrorActions 同源，供落盘历史重建动作按钮 */
const NOTICE_ACTIONS: ReadonlyMap<string, readonly TerminalErrorAction[]> = new Map([
  ...Object.values(MODEL_FAILURE_PRESENTATIONS).map(
    (presentation): [string, TerminalErrorAction[]] => [presentation.text, presentation.actions]
  ),
  [CONTEXT_BUDGET_EXCEEDED_NOTICE, ['new-session']],
  [REMOTE_RESULT_UNKNOWN_NOTICE, []],
  [AUTHORITY_TAKEN_OVER_NOTICE, []],
  [LOCAL_PERSISTENCE_NOTICE, ['retry', 'export-diagnostics']]
])

/** 从已落盘的提示文案取回建议动作；认不出的文案没有按钮 */
export function resolveTerminalErrorActionsForNotice(notice: string): TerminalErrorAction[] {
  const trimmed = notice.trim()
  const exact = NOTICE_ACTIONS.get(trimmed)
  if (exact) return [...exact]
  if (
    (trimmed.startsWith(NON_SSE_NOTICE_PREFIX) && trimmed.endsWith(NON_SSE_NOTICE_SUFFIX)) ||
    (trimmed.startsWith(CLIENT_HTTP_NOTICE_PREFIX) && trimmed.endsWith(CLIENT_HTTP_NOTICE_SUFFIX))
  ) {
    return ['open-settings', 'export-diagnostics']
  }
  if (
    trimmed.startsWith(DETERMINISTIC_NETWORK_NOTICE_PREFIX) &&
    trimmed.endsWith(DETERMINISTIC_NETWORK_NOTICE_SUFFIX)
  ) {
    return ['open-settings', 'retry']
  }
  return []
}

/** 判断一段文本是否就是终态错误提示（不含 ⚠️ 前缀） */
export function isTerminalErrorNoticeText(text: string): boolean {
  const trimmed = text.trim()
  return (
    KNOWN_NOTICE_TEXTS.has(trimmed) ||
    trimmed.endsWith(CONTEXT_RECOVERY_NOTICE_SUFFIX) ||
    (trimmed.startsWith(NON_SSE_NOTICE_PREFIX) && trimmed.endsWith(NON_SSE_NOTICE_SUFFIX)) ||
    (trimmed.startsWith(CLIENT_HTTP_NOTICE_PREFIX) && trimmed.endsWith(CLIENT_HTTP_NOTICE_SUFFIX)) ||
    (trimmed.startsWith(DETERMINISTIC_NETWORK_NOTICE_PREFIX) &&
      trimmed.endsWith(DETERMINISTIC_NETWORK_NOTICE_SUFFIX))
  )
}

function splitTerminalErrorNotice(content: string): { body: string; notice: string } | null {
  const marker = `\n\n${TERMINAL_ERROR_NOTICE_PREFIX}`
  const at = content.lastIndexOf(marker)
  const body = at >= 0 ? content.slice(0, at) : ''
  const tail = at >= 0 ? content.slice(at + 2) : content
  if (!tail.startsWith(TERMINAL_ERROR_NOTICE_PREFIX)) return null
  const notice = tail.slice(TERMINAL_ERROR_NOTICE_PREFIX.length).trim()
  return isTerminalErrorNoticeText(notice) ? { body, notice } : null
}

/**
 * 读侧投影：剥掉文本末尾的终态错误提示，保留正文。
 * 未认出提示时原样返回；提示独占整段时返回空串。供模型上下文收敛复用同一识别口径。
 */
export function stripTerminalErrorNoticeText(content: string): string {
  const split = splitTerminalErrorNotice(content)
  return split ? split.body : content
}

/**
 * appendTerminalErrorToBlocks 的读侧：把末尾文本块里的提示拆出来，让正文与提示分开渲染。
 * 未认出提示时返回 null，调用方须保留原数组引用（流式渲染按引用复用前缀）。
 */
export function extractTerminalErrorNotice<T extends TerminalErrorBlockLike>(
  blocks: readonly T[]
): { blocks: T[]; notice: string } | null {
  const last = blocks[blocks.length - 1]
  if (!last || last.type !== 'text' || typeof last.content !== 'string') return null
  const split = splitTerminalErrorNotice(last.content)
  if (!split) return null
  const rest = blocks.slice(0, -1)
  if (split.body) rest.push({ ...last, content: split.body })
  return { blocks: rest, notice: split.notice }
}
