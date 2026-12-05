/**
 * 纯 Agent kernel：协调 hooks、压缩、模型流和工具批次，不拥有产品路由与终态协议。
 *
 * 返回循环结束原因，供门面做轮次收尾。不在此发 message_end。
 * - normal：正常结束或 cancelled，门面执行 finishMessageRound
 * - error：终态错误，门面直接收敛失败终态，不启动空闲压缩
 *
 * 关于 cancelled：runAgentLoop 不持有门面的 cancelled 字段。检测到取消
 * （StreamProcessor 返回 cancelled / executeBatch abort / signal）时返回 ended='normal'，
 * 由门面按 cancelled 标志完成 interrupted 收尾。
 */
import { isSameMessageOrigin, type ChatMessage } from '../../model/types'
import type { ToolDeliveryTarget } from '../../../shared/session/types'
import { toToolContent, type ToolBatchExecutionResult } from '../execution/toolBatchExecutor'
import type { HookManager } from './HookManager'
import { getEffectiveToolDefinitions } from './AgentContext'
import type { AgentEvent } from '../types'
import type { AgentContext } from './AgentContext'
import type { AgentLoopConfig, StopReason } from './loopTypes'
import {
  originalToolDelivery,
  projectAssistantContent,
  serializeToolArguments,
  createRequestProjectionArchiveCache,
  imageBlockFingerprint,
  projectRequestMessages,
  type ActiveToolResultPrunePolicy,
  type ArchiveCandidate,
  type FrozenToolDelivery,
  type RequestProjectionArchiveCache,
  type SummaryProjection,
  DISABLED_PRUNE_POLICY
} from '../../request-projection'
import type { StreamProcessor } from '../stream/StreamProcessor'
import type { TurnStreamResult } from '../stream/streamTypes'
import { repairEmptyArgsFromContent } from '../stream/nativeArgsRepair'
import { stripTextToolCalls } from '../../../shared/tool-call-text-fallback'
import type { RequestBudgetMeasurement } from '../../model/requestBudget'
import type { UsageSource } from '../../../shared/model/types'
import { sanitizeToolInput } from '../../../shared/tool-input-sanitizer'

/** 将 toolCall.arguments 字符串解析为对象，供空参护栏统计 */
function parseToolCallArgsRecord(argumentsValue: string): Record<string, unknown> {
  const trimmed = (argumentsValue ?? '').trim()
  if (!trimmed || trimmed === '{}') return {}
  try {
    const parsed = JSON.parse(trimmed)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // 非法 JSON 视为空参
  }
  return {}
}

/**
 * runAgentLoop 入参。
 * 门面装配后传入。executeBatch 由门面构建 options（注入
 * PermissionCoordinator 的权限回调与截断回调 applyTruncation）。
 */
export interface RunAgentLoopParams {
  messageId: string
  /** 本轮 user 文本（beforeAgentStart hook 需要） */
  userText: string
  context: AgentContext
  config: AgentLoopConfig
  streamProcessor: StreamProcessor
  hookManager: HookManager
  emit: (event: AgentEvent) => void
  emitContextBreakdown: (messageId: string, promptTokens: number) => void
  /** 读取取消态（cancelled） */
  signal: () => boolean
  /** 取消信号（透传给 StreamProcessor） */
  abortSignal: () => AbortSignal | undefined
  /** 执行工具批次；门面负责注入权限与截断策略。 */
  executeBatch: (toolCalls: import('../../model/types').ChatToolCall[], messageId: string) => Promise<ToolBatchExecutionResult>
  onToolResultCommitted?: (content: ChatMessage['content']) => void
  persistToolDelivery?: (target: ToolDeliveryTarget) => boolean
  /** 在完整协议边界接收已持久化的运行时输入；空结果必须是无副作用快路径。 */
  receiveRuntimeInputs?: (input: {
    messageId: string
    afterStep: number
  }) => Promise<readonly ChatMessage[]>
  prepareMainRequest: (
    messages: ChatMessage[],
    tools: import('../../model/types').ToolDefinition[] | undefined,
    projection: SummaryProjection,
    options?: { suppressThresholdCompaction?: boolean }
  ) => Promise<{ status: 'within' | 'compacted'; revision: number }>
  observeMainRequest: (inputTokens: number, request: RequestBudgetMeasurement, source: UsageSource, revision: number) => void
  /** 上下文变化后更新压缩 token 簿记 */
  updateTokenEstimate: () => void
  /** 指数退避 sleep（透传给 StreamProcessor） */
  sleep: (ms: number) => Promise<void>
  /**
   * 终态错误交给门面统一记录；返回 error 后不再继续循环。
   */
  onTerminalError: (error: string) => void
}

/** 循环结束原因，供门面执行终态收尾。 */
export type LoopEndReason = 'normal' | 'error'

/**
 * 把权威上下文中的工具结果正文写入内容寻址 artifact。
 * 失败契约：表达为 null，不得抛异常（调用方保留原文并计诊断）。
 */
export function createArchiveWriter(
  context: AgentContext
): (candidate: ArchiveCandidate) => Promise<{ artifactId: string } | null> {
  return async (candidate) => {
    if (!context.artifactStore || !context.sessionId) return null
    try {
      const meta = await context.artifactStore.writeContentAddressed(
        context.sessionId,
        candidate.body,
        { toolName: candidate.toolName }
      )
      if (await context.artifactStore.read(context.sessionId, meta.id) !== candidate.body) return null
      return { artifactId: meta.id }
    } catch {
      return null
    }
  }
}

/**
 * 压缩摘要投影（契约见 SummaryProjection）：与主请求共用同一策略与归档回调，
 * 活跃轮次传入主请求的 archiveCache 实例；缺省时独立建缓存（空闲压缩路径）。
 */
export function createSummaryProjection(options: {
  context: AgentContext
  policy: ActiveToolResultPrunePolicy | (() => ActiveToolResultPrunePolicy)
  archiveCache?: RequestProjectionArchiveCache
  /** 与主请求同源的延后归档集合：摘要投影必须复现主请求对最新结果的全文投递 */
  deferToolCallIds?: () => ReadonlySet<string>
  /** 与主请求同源的溢出降级集合：两视图对同一图片的替换决策必须一致 */
  omittedImages?: () => ReadonlySet<string>
}): SummaryProjection {
  const archive = createArchiveWriter(options.context)
  return {
    project: async messages => {
      const result = await projectRequestMessages({
        messages,
        policy: typeof options.policy === 'function' ? options.policy() : options.policy,
        archiveCache: options.archiveCache ?? createRequestProjectionArchiveCache(),
        archive,
        ...(options.context.sessionStore ? { acceptToolDelivery: () => false } : {}),
        ...(options.deferToolCallIds ? { deferToolCallIds: options.deferToolCallIds() } : {}),
        ...(options.omittedImages ? { omittedImages: options.omittedImages() } : {})
      })
      return result.messages
    }
  }
}

/** cancelled=true 时，门面按 interrupted 完成轮次收尾。 */
export interface LoopEndResult {
  ended: LoopEndReason
  /** StreamProcessor 返回 cancelled 或 executeBatch abort 时为 true */
  cancelled?: boolean
  /** 命中停止策略或循环条件耗尽时的原因；模型自然收工（无工具调用）时为 undefined */
  stopReason?: StopReason
}

/** 执行一轮模型与工具循环。 */
export async function runAgentLoop(p: RunAgentLoopParams): Promise<LoopEndResult> {
  const { messageId, userText, context, config, streamProcessor, hookManager, emit } = p
  let toolRound = 0
  let responseStep = 0
  let safeAfterStep = -1
  let turnCompletedByControl = false
  let suppressNextThresholdCompaction = false
  /** 停止策略 / 循环条件命中时的原因；模型自然收工时为 undefined */
  let stopReason: StopReason | undefined
  const requestProjectionArchiveCache = createRequestProjectionArchiveCache()
  const archiveWriter = createArchiveWriter(context)
  // 策略每请求解析一次：占位符一旦冻结，不会因后续策略回落而复活
  let currentProjectionPolicy: ActiveToolResultPrunePolicy = DISABLED_PRUNE_POLICY
  // 最新一批工具调用：其结果在紧随其后的请求中全文投递，再之后才可归档。
  // 摘要投影经 getter 与主请求读同一集合，保证两视图字节前缀恒等。
  let deferredToolCallIds: ReadonlySet<string> = new Set()
  /**
   * 溢出降级集合（turn 级，随本循环释放）：元素为 `${toolCallId}:${imageBlockFingerprint}`。
   * 只作用于投影层，权威上下文不被改写；主请求与摘要投影读取同一实例。
   */
  const omittedImages = new Set<string>()
  const summaryProjection = createSummaryProjection({
    context,
    policy: () => currentProjectionPolicy,
    archiveCache: requestProjectionArchiveCache,
    deferToolCallIds: () => deferredToolCallIds,
    omittedImages: () => omittedImages
  })

  const receiveRuntimeInputs = async (afterStep: number): Promise<number> => {
    if (!p.receiveRuntimeInputs || p.signal() || p.abortSignal()?.aborted) return 0
    const received = await p.receiveRuntimeInputs({ messageId, afterStep })
    if (received.length === 0) return 0
    context.messages.push(...received)
    p.updateTokenEstimate()
    return received.length
  }

  const acceptToolDelivery = (source: ChatMessage, delivery: FrozenToolDelivery['delivery']): boolean => {
    if (p.signal() || p.abortSignal()?.aborted || !source.toolCallId) return false
    const target = context.messages.find(message => message === source || (
      message.role === 'tool' && message.toolCallId === source.toolCallId &&
      !!source.origin && isSameMessageOrigin(message.origin, source.origin)
    ))
    if (!target || typeof target.content !== 'string' || originalToolDelivery(target.content).bodySha256 !== delivery.bodySha256) return false
    const fact = target.origin && { messageId: target.origin.messageId, step: target.origin.step, toolCallId: source.toolCallId, delivery }
    if (p.persistToolDelivery && (!fact || !p.persistToolDelivery(fact))) return false
    target.toolDelivery = delivery
    if (fact) emit({ type: 'tool_delivery', ...fact })
    return true
  }

  /**
   * 受保护的最后一批工具调用 id：当前批直接复用 deferredToolCallIds（其结果是最近投递）；
   * 恢复历史（本批为空）时取最后一条带 toolCalls 的 assistant 消息 id 集与现存 tool 消息求交，
   * 关联不可靠（交集为空 / 无 assistant toolCalls）返回 null。
   */
  const resolveProtectedToolCallIds = (): ReadonlySet<string> | null => {
    if (deferredToolCallIds.size > 0) return deferredToolCallIds
    const lastAssistantWithCalls = [...context.messages]
      .reverse()
      .find(m => m.role === 'assistant' && (m.toolCalls?.length ?? 0) > 0)
    if (!lastAssistantWithCalls?.toolCalls) return null
    const existingToolCallIds = new Set(
      context.messages
        .filter(m => m.role === 'tool' && m.toolCallId)
        .map(m => m.toolCallId!)
    )
    const protectedIds = new Set(
      lastAssistantWithCalls.toolCalls
        .filter(toolCall => existingToolCallIds.has(toolCall.id))
        .map(toolCall => toolCall.id)
    )
    return protectedIds.size > 0 ? protectedIds : null
  }

  /**
   * 溢出恢复第一档：把最近一批之外的历史工具图片登记进降级集合，由投影层替换为占位文本。
   * 每个 turn 最多一次有效降级（集合非空即不再扩充）；无候选或批次关联不可靠时返回 false。
   */
  const requestOverflowImageDegradation = (): boolean => {
    if (omittedImages.size > 0) return false
    const protectedIds = resolveProtectedToolCallIds()
    if (!protectedIds) return false
    const candidates: string[] = []
    for (const message of context.messages) {
      if (message.role !== 'tool' || !message.toolCallId || !Array.isArray(message.content)) continue
      if (protectedIds.has(message.toolCallId)) continue
      for (const block of message.content) {
        if (block.type === 'image_url') {
          candidates.push(`${message.toolCallId}:${imageBlockFingerprint(block.image_url.url)}`)
        }
      }
    }
    if (candidates.length === 0) return false
    for (const candidate of candidates) omittedImages.add(candidate)
    return true
  }

  try {
    // null 表示不限制：主会话靠停止策略的循环检测兜底，不再按轮数硬停。
    while (config.maxToolRounds === null || toolRound < config.maxToolRounds) {
      if (p.signal()) break

      // 只在请求投影与预算许可之前接收；已发出的 HTTP 请求永不被中途改写。
      await receiveRuntimeInputs(safeAfterStep)
      if (p.signal() || p.abortSignal()?.aborted) break

      // beforeAgentStart 可在每次模型调用前改写 messages 或 systemPrompt。
      const beforeAgent = await hookManager.trigger({
        event: 'beforeAgentStart',
        messageId,
        prompt: userText,
        systemPrompt: context.systemPrompt
      })
      if (beforeAgent?.messages) context.messages = beforeAgent.messages
      if (beforeAgent?.systemPrompt) {
        context.systemPrompt = beforeAgent.systemPrompt
        const sysIdx = context.messages.findIndex(m => m.role === 'system')
        if (sysIdx >= 0) {
          context.messages[sysIdx] = { role: 'system', content: beforeAgent.systemPrompt }
        }
      }

      // ── 请求投影（先于压缩检查：摘要输入回放主请求前缀的前提）──
      const tools = getEffectiveToolDefinitions(context)

      // context / preChat 只改写本次请求，不直接替换持久上下文。
      const contextHook = await hookManager.trigger({
        event: 'context',
        messageId,
        messages: [...context.messages]
      })
      let chatMessages = contextHook?.messages ?? context.messages

      const preChatHook = await hookManager.trigger({
        event: 'preChat',
        messageId,
        messages: [...chatMessages]
      })
      chatMessages = preChatHook?.messages ?? chatMessages
      // 请求投影：把本次模型请求看到的消息与权威上下文分离。
      // 投影结果只赋给 chatMessages，绝不写回 context.messages（权威事实保留全文）。
      // 首次归档的冻结投递在此写回权威上下文，供后续投影幂等复用。
      // 预算压缩成功后的 continue 会回到循环顶重新执行投影，
      // 天然满足"恢复后重投影"——若未来把恢复改成就地重试，必须显式重新投影。
      currentProjectionPolicy = config.resolveRequestProjectionPolicy?.() ?? DISABLED_PRUNE_POLICY
      const projection = await projectRequestMessages({
        messages: chatMessages,
        policy: currentProjectionPolicy,
        archiveCache: requestProjectionArchiveCache,
        archive: archiveWriter,
        acceptToolDelivery,
        deferToolCallIds: deferredToolCallIds,
        omittedImages
      })
      chatMessages = projection.messages

      const nativeTools = context.dialect === 'xml' ? undefined : tools
      const suppressThresholdCompaction = suppressNextThresholdCompaction
      suppressNextThresholdCompaction = false
      const permit = await p.prepareMainRequest(
        chatMessages,
        nativeTools,
        summaryProjection,
        suppressThresholdCompaction ? { suppressThresholdCompaction: true } : undefined
      )
      if (permit.status === 'compacted') continue
      p.updateTokenEstimate()

      const turnResult: TurnStreamResult = await streamProcessor.run({
        messageId,
        chatMessages,
        nativeTools,
        context,
        summaryProjection,
        signal: p.abortSignal(),
        isCancelled: () => p.signal(),
        sleep: (ms) => p.sleep(ms),
        requestOverflowImageDegradation
      })

      if (turnResult.kind === 'cancelled') {
        // kernel 不持有门面取消态，只返回信号，由门面执行 interrupted 收尾。
        return { ended: 'normal', cancelled: true }
      }
      if (turnResult.kind === 'retry') {
        continue
      }
      if (turnResult.kind === 'error') {
        // Processor 已触发 onError；门面负责记录终态并完成资源收尾。
        p.onTerminalError(turnResult.error)
        return { ended: 'error' }
      }

      if (turnResult.promptTokens !== undefined && turnResult.requestBudget && turnResult.usageSource) {
        p.observeMainRequest(turnResult.promptTokens, turnResult.requestBudget, turnResult.usageSource, permit.revision)
      }

      const {
        assistantContent,
        toolCalls,
        finishReason,
        sawUsage,
        reasoningContent,
        reasoningProviderId
      } =
        turnResult

      const stepOrigin = { messageId, step: responseStep++ }
      const assistantMsg: ChatMessage = { role: 'assistant', content: assistantContent, origin: stepOrigin }
      if (toolCalls.length > 0) assistantMsg.toolCalls = toolCalls
      // 运行时字段：供后续模型历史回传；不进 UI / SessionMessage.content
      if (reasoningContent) {
        assistantMsg.reasoningContent = reasoningContent
        if (reasoningProviderId) assistantMsg.reasoningProviderId = reasoningProviderId
      }
      context.messages.push(assistantMsg)

      p.updateTokenEstimate()
      if (!sawUsage) {
        p.emitContextBreakdown(messageId, 0)
      }

      await hookManager.trigger({ event: 'postMessage', messageId, message: assistantMsg })

      const commitResponse = (): void => {
        assistantMsg.content = projectAssistantContent(assistantMsg.content)
        const calls = toolCalls.map(call => {
          const args = parseToolCallArgsRecord(call.arguments)
          call.arguments = serializeToolArguments(args)
          return { id: call.id, name: call.name, arguments: args }
        })
        emit({ type: 'assistant_step', messageId, step: stepOrigin.step,
          content: typeof assistantMsg.content === 'string' ? assistantMsg.content : assistantContent,
          reasoningContent, reasoningProviderId, toolCalls: calls })
      }

      const appendContinuation = (instruction: string): void => {
        emit({ type: 'context_instruction', messageId, afterStep: stepOrigin.step, content: instruction })
        context.messages.push({ role: 'user', content: instruction, origin: stepOrigin, contextInstruction: true })
        p.updateTokenEstimate()
      }

      if (toolCalls.length === 0) {
        commitResponse()
        safeAfterStep = stepOrigin.step
        const continuation = await config.assistantCompletionPolicy?.({
          messageId,
          toolRound,
          finishReason,
          assistantContent,
          ...(reasoningContent ? { reasoningContent } : {})
        })
        const instruction = continuation?.instruction.trim()
        if (!instruction) {
          // 最终无工具回答也是安全边界；收到输入才延长当前 turn。
          if (await receiveRuntimeInputs(safeAfterStep)) continue
          break
        }
        suppressNextThresholdCompaction = Boolean(continuation?.suppressThresholdCompaction)
        appendContinuation(instruction)
        continue
      }

      // 尝试从正文恢复 native 工具调用的空参数。
      const repairedIds = repairEmptyArgsFromContent(toolCalls, assistantContent, diagnostic => {
        emit({
          type: 'repair_diagnostic',
          messageId,
          kind: diagnostic.kind,
          toolCallId: diagnostic.toolCallId,
          toolName: diagnostic.toolName
        })
      })
      if (repairedIds.length > 0) {
        assistantMsg.content = stripTextToolCalls(assistantContent)
      }

      commitResponse()

      // 解析 repair 后的参数，供停止策略的空参护栏统计
      const toolCallsThisRound = toolCalls.map(tc => ({
        name: tc.name,
        args: parseToolCallArgsRecord(tc.arguments)
      }))

      toolRound++
      const batchResult = await p.executeBatch(toolCalls, messageId)

      if (!batchResult.aborted && !p.signal() && !p.abortSignal()?.aborted) {
        for (const outcome of batchResult.outcomes) {
          if (outcome.skippedByAbort) continue
          if (!outcome.failed) {
            const historyInput = sanitizeToolInput(outcome.toolCall.name, outcome.args, 'success')
            const call = toolCalls.find(item => item.id === outcome.toolCall.id)
            if (call && historyInput !== outcome.args) call.arguments = serializeToolArguments(historyInput, outcome.toolCall.name)
          }
          const content = toToolContent(outcome.resultText, outcome.resultImages)
          const toolMessage: ChatMessage = {
            role: 'tool',
            content,
            toolCallId: outcome.toolCall.id,
            origin: stepOrigin,
            // 原文随结果提交，归档表示由首次使用时冻结。
            ...(typeof content === 'string' ? { toolDelivery: originalToolDelivery(content) } : {}),
            ...(outcome.artifactId ? { artifactId: outcome.artifactId } : {}),
            ...(outcome.truncationMeta ? { truncationMeta: outcome.truncationMeta } : {})
          }
          if (p.signal() || p.abortSignal()?.aborted) return { ended: 'normal', cancelled: true }
          context.messages.push(toolMessage)
          p.onToolResultCommitted?.(content)
        }
        // 本批结果在下一请求全文投递；再之后的请求才进入归档判定
        deferredToolCallIds = new Set(
          batchResult.outcomes
            .filter(outcome => !outcome.skippedByAbort)
            .map(outcome => outcome.toolCall.id)
        )
        safeAfterStep = stepOrigin.step
        p.updateTokenEstimate()
        if (batchResult.outcomes.some(outcome => outcome.control?.type === 'turn_complete')) {
          turnCompletedByControl = true
          break
        }

      }

      if (batchResult.aborted || p.signal() || p.abortSignal()?.aborted) {
        return { ended: 'normal', cancelled: true }
      }

      const modeTransition = batchResult.outcomes.find(
        outcome => outcome.control?.type === 'mode_transition'
      )?.control
      if (modeTransition?.type === 'mode_transition' && config.getModeTransitionInstruction) {
        const instruction = config.getModeTransitionInstruction(modeTransition).trim()
        if (instruction) {
          appendContinuation(instruction)
        }
        // 模式切换不消耗任务工具轮数，仍须经过循环检测。
        toolRound = Math.max(0, toolRound - 1)
      }

      // 停止策略在整个 batch 完成后按源顺序判定。
      if (config.shouldStopAfterTurn) {
        const stopDecision = await config.shouldStopAfterTurn({
          messageId,
          toolRound,
          maxToolRounds: config.maxToolRounds,
          toolCallsThisRound,
          outcomes: batchResult.outcomes.map(o => ({
            toolCall: { id: o.toolCall.id, name: o.toolCall.name },
            args: o.args,
            resultText: o.resultText,
            failed: o.failed,
            skippedByAbort: o.skippedByAbort
          }))
        })
        if (stopDecision?.stop) {
          stopReason = stopDecision.reason
          if (stopReason === undefined) {
            turnCompletedByControl = true
          }
          if (stopDecision.notice) {
            emit({ type: 'text_delta', messageId, delta: stopDecision.notice })
          }
          break
        }
        if (stopDecision) {
          appendContinuation(stopDecision.instruction)
        }
      }

      // 继续下一轮（带着工具结果）
    }
  } catch (err) {
    // 非取消异常必须触发 onError，并交给门面完成失败终态。
    // 唯一 emit 点：onTerminalError 内部 emit error（与 turnResult.kind==='error' 路径一致）。
    // 不在此重复 emit，避免同一错误产生两个终态事件。
    if (!p.signal()) {
      const errMsg = (err as Error).message
      await hookManager.trigger({ event: 'onError', messageId, error: errMsg })
      p.onTerminalError(errMsg)
      return { ended: 'error' }
    }
  }

  // 循环条件耗尽（while 判定为 false 而非 break 退出）同样记为 max_rounds。
  // toolRound > 0 排除从未进入循环的配置（模型一次都未被调用，不算轮数耗尽）；
  // signal 提前 break 时 toolRound 尚未触及上限，也不会误判。
  if (
    !turnCompletedByControl &&
    stopReason === undefined &&
    config.maxToolRounds !== null &&
    toolRound > 0 &&
    toolRound >= config.maxToolRounds
  ) {
    stopReason = 'max_rounds'
  }
  return { ended: 'normal', ...(stopReason ? { stopReason } : {}) }
}
