import type { AgentEvent } from '../../../runtime/agent'
import { RunSnapshotWriteError } from '../../../runtime/run'
import { readManifest } from '../../../runtime/checkpoints/manifest'
import type { SessionMessageAppend, AppendMessageResult } from '../../../runtime/sessions/types'
import { projectAssistantFieldsFromBlocks, MESSAGE_SCHEMA_VERSION_BLOCKS_SOURCE } from '../../../runtime/sessions/messageProjection'
import { decodeRuntimeInputBlock, runtimeInputId, type MessageBlock, type RuntimeInputBlock, type UserDeliveryFacts } from '../../../shared/session/types'
import { appendTerminalErrorToBlocks, formatTerminalErrorMessage } from '../../../shared/session/terminalErrorBlocks'
import { retainCommittedBlocksForRetry } from '../../../shared/session/retainCommittedBlocksForRetry'
import { getSessionStore } from '../../services/SessionStoreHost'
import { getRunCoordinator } from '../../services/RunCoordinatorHost'
import { computeLiveDiffStatsAsync, isDiffWorkerBundleAvailable } from '../../services/DiffWorkerHost'
import { settleSubagentToolCall } from '../../../runtime/subagents/toolSettlement'
import { hasSubstantiveContinuationOutput } from '../../../runtime/sessions/turnDraftRecovery'
import { applyToolDeliveryToBlocks, type ActiveTurnIdentity } from '../../../runtime/sessions'
import type { ToolDeliveryTarget } from '../../../shared/session/types'
import { redactSecrets } from '../../../shared/diagnostics/redact'
import type { MessageContext, StreamAccumulator } from './types'
import { sanitizeToolInput } from '../../../shared/tool-input-sanitizer'

/** 当前正在累积的流式消息映射：messageId → 累积器（按 turn identity fencing） */
export const activeStreams = new Map<string, StreamAccumulator>()

/** 运行中后台计算逐文件增删行的防抖定时器与代次守卫（messageId → timer / generation） */
const liveDiffStatsTimers = new Map<string, ReturnType<typeof setTimeout>>()
const liveDiffStatsGenerations = new Map<string, number>()

function cancelLiveDiffStatsTimer(messageId: string, clearGeneration = false): void {
  const timer = liveDiffStatsTimers.get(messageId)
  if (timer) {
    clearTimeout(timer)
    liveDiffStatsTimers.delete(messageId)
  }
  if (clearGeneration) {
    liveDiffStatsGenerations.delete(messageId)
  }
}

export function persistToolDeliveryFact(sessionId: string, turn: ActiveTurnIdentity, target: ToolDeliveryTarget): boolean {
  const coordinator = getRunCoordinator()
  const snapshot = coordinator.getSnapshot(turn.runId)
  if (snapshot?.sessionId !== sessionId || !coordinator.isExecutionCurrent(turn.runId, turn.executionGeneration)) return false
  const stream = activeStreams.get(target.messageId)
  if (!stream) return getSessionStore().appendToolDelivery(sessionId, target)
  const draft = snapshot.turnDraft
  if (stream.sessionId !== sessionId || stream.runId !== turn.runId || stream.executionGeneration !== turn.executionGeneration ||
      !draft || draft.messageId !== target.messageId) return false

  const blocks = applyToolDeliveryToBlocks(stream.blocks, target)
  const durable = applyToolDeliveryToBlocks(draft.blocks, target)
  if (!blocks || !durable) return false
  try {
    if (durable !== draft.blocks && !persistTurnDraft(turn.runId, target.messageId, blocks, false, turn.executionGeneration, stream.userDelivery)) return false
    stream.blocks = blocks
    return true
  } catch {
    return false
  }
}

export interface RuntimeInputCommitReceipt {
  status: 'committed' | 'already_committed'
  inputId: string
  runId: string
  messageId: string
}

export interface RuntimeInputCommitCommand {
  messageId: string
  input: RuntimeInputBlock
}

function bindRuntimeInputSource(
  input: RuntimeInputBlock,
  runId: string,
  sessionId: string
): void {
  // 用户直连补充通知不占用子 run 的终态投递绑定，避免阻塞子代理后续完成通知
  if (input.inputKind !== 'subagent_notification' || input.subject === 'user_steer') return
  const coordinator = getRunCoordinator()
  const source = coordinator.getSnapshot(input.sourceRunId)
  if (!source) throw new Error(`runtime_input source run not found: ${input.sourceRunId}`)
  if (source.deliveryBinding?.boundRunId && source.deliveryBinding.boundRunId !== runId) {
    throw new Error('runtime_input source is bound to another run')
  }
  if (source.deliveryBinding?.boundSessionId && source.deliveryBinding.boundSessionId !== sessionId) {
    throw new Error('runtime_input source is bound to another session')
  }
  const bound = coordinator.updateDeliveryBinding(input.sourceRunId, {
    boundRunId: runId,
    boundSessionId: sessionId
  })
  if (!bound) throw new Error('runtime_input source binding was not committed')
}

/**
 * 将运行时输入先提交到 turnDraft，再加入活动上下文。调用方只可把返回回执视为 ACK。
 */
export function persistRuntimeInputFact(
  command: RuntimeInputCommitCommand,
  ctx: MessageContext
): RuntimeInputCommitReceipt {
  if (!ctx.runId) throw new Error('runtime_input requires an active run')
  const stream = resolveStreamForEvent(command.messageId, ctx)
  if (!stream) throw new Error('runtime_input has no matching active stream')
  const input = decodeRuntimeInputBlock(command.input)
  const inputId = runtimeInputId(input)
  const durableDraft = getRunCoordinator().getSnapshot(ctx.runId)?.turnDraft
  const durableInputs = durableDraft?.messageId === command.messageId
    ? durableDraft.blocks.filter((block): block is RuntimeInputBlock => block.type === 'runtime_input')
    : []
  const durableExisting = durableInputs.find(block => runtimeInputId(block) === inputId)
  if (durableExisting) {
    if (JSON.stringify(durableExisting) !== JSON.stringify(input)) {
      throw new Error('runtime_input conflicts with committed input')
    }
    bindRuntimeInputSource(input, ctx.runId, stream.sessionId)
    if (!stream.blocks.some(block => block.type === 'runtime_input' && runtimeInputId(block) === inputId)) {
      stream.blocks = [...stream.blocks, structuredClone(durableExisting)]
    }
    return {
      status: 'already_committed',
      inputId,
      runId: ctx.runId,
      messageId: command.messageId
    }
  }
  if (durableInputs.some(durable =>
    !stream.blocks.some(block => block.type === 'runtime_input' && runtimeInputId(block) === runtimeInputId(durable)))) {
    throw new Error('active stream is missing committed runtime input')
  }
  const existing = stream.blocks.find(
    (block): block is RuntimeInputBlock =>
      block.type === 'runtime_input' && runtimeInputId(block) === inputId
  )
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(input)) {
      throw new Error('runtime_input conflicts with committed input')
    }
  }

  const hasCommittedStep = input.afterStep === -1 || stream.blocks.some(
    block => block.type === 'text' && block.responseStep === input.afterStep
  )
  const hasRunningTool = stream.blocks.some(
    block => block.type === 'tool' && block.responseStep === input.afterStep && block.status === 'running'
  )
  if (!hasCommittedStep || hasRunningTool) {
    throw new Error('runtime_input must follow a complete assistant/tool step')
  }
  const samePosition = stream.blocks.filter(
    (block): block is RuntimeInputBlock =>
      block.type === 'runtime_input' && block.afterStep === input.afterStep
  )
  if (!existing && samePosition.some(block => block.order >= input.order)) {
    throw new Error('runtime_input order must be strictly increasing')
  }

  const nextBlocks = existing ? [...stream.blocks] : [...stream.blocks, input]
  const committed = persistTurnDraft(
    ctx.runId,
    command.messageId,
    nextBlocks,
    false,
    ctx.executionGeneration,
    stream.userDelivery
  )
  const persisted = committed?.turnDraft?.blocks.some(
    block => block.type === 'runtime_input' && runtimeInputId(block) === inputId
  )
  if (!persisted) throw new Error('runtime_input persistence was not confirmed')
  bindRuntimeInputSource(input, ctx.runId, stream.sessionId)
  stream.blocks = nextBlocks
  return {
    status: 'committed',
    inputId,
    runId: ctx.runId,
    messageId: command.messageId
  }
}

/** 把指定 run（或缺省全部）的 active stream 标记为 cancelled */
export function markActiveStreamsCancelled(runId?: string): void {
  for (const stream of activeStreams.values()) {
    if (!runId || stream.runId === runId) {
      stream.cancelled = true
    }
  }
}

/** turn finally：丢弃本 run/generation 残留 stream，防止 late event 污染下一 turn */
export function disposeTurnStreams(runId: string, executionGeneration?: number): void {
  for (const [messageId, stream] of activeStreams) {
    if (stream.runId !== runId) continue
    if (
      executionGeneration != null &&
      stream.executionGeneration !== executionGeneration
    ) {
      continue
    }
    activeStreams.delete(messageId)
    cancelLiveDiffStatsTimer(messageId, true)
  }
}

/** generation / run 不匹配的 late event 一律丢弃 */
function resolveStreamForEvent(
  messageId: string,
  ctx: MessageContext
): StreamAccumulator | null {
  const stream = activeStreams.get(messageId)
  if (!stream) return null
  if (ctx.runId && stream.runId && ctx.runId !== stream.runId) return null
  if (
    ctx.executionGeneration != null &&
    stream.executionGeneration !== 0 &&
    ctx.executionGeneration !== stream.executionGeneration
  ) {
    return null
  }
  return stream
}

/**
 * 累积流式事件内容
 */
export function accumulateStreamEvent(sessionId: string, event: AgentEvent, ctx: MessageContext): void {
  if (ctx.runId && ctx.executionGeneration != null &&
      !getRunCoordinator().isExecutionCurrent(ctx.runId, ctx.executionGeneration)) return
  if ('messageId' in event && event.messageId && event.type !== 'message_start') {
    const existing = activeStreams.get(event.messageId)
    if (existing && !resolveStreamForEvent(event.messageId, ctx)) return
    if (existing?.cancelled && event.type !== 'message_end' && event.type !== 'error') return
  }
  // 注意：tool_call_start / tool_call_delta 是流式增量事件，不写 stream 累积器。
  // 持久化只关心最终完整 tool_call（由 tool_call 事件写入），增量不落盘。
  // 累积器以有序 blocks 为唯一事实源；content/toolCalls 仅在 message_end 投影。
  switch (event.type) {
    case 'context_instruction': {
      const stream = resolveStreamForEvent(event.messageId, ctx)
      if (!stream) break
      const block = stream.blocks.find(b => b.type === 'text' && b.responseStep === event.afterStep)
      if (block?.type !== 'text') throw new Error('Continuation has no committed response')
      if (block.continuation !== undefined && block.continuation !== event.content) throw new Error('Conflicting continuation')
      block.continuation = event.content
      persistTurnDraft(ctx.runId, event.messageId, stream.blocks, false, ctx.executionGeneration, stream.userDelivery)
      break
    }
    case 'user_delivery': {
      const stream = resolveStreamForEvent(event.messageId, ctx)
      if (!stream) break
      stream.userDelivery = { ...event.facts }
      persistTurnDraft(ctx.runId, event.messageId, stream.blocks, false, ctx.executionGeneration, stream.userDelivery)
      break
    }
    case 'assistant_step': {
      const stream = resolveStreamForEvent(event.messageId, ctx)
      if (!stream) break
      stampThinkingDuration(stream)
      const thinking = [...stream.blocks].reverse().find(block => block.type === 'thinking' && block.responseStep === undefined)
      stream.blocks = stream.blocks.filter(block =>
        block.type === 'runtime_input' ||
        block.type === 'compaction' ||
        (block.type !== 'image' && block.responseStep !== undefined))
      if (event.reasoningContent) stream.blocks.push({ type: 'thinking', content: event.reasoningContent,
        responseStep: event.step,
        ...(event.reasoningProviderId ? { providerId: event.reasoningProviderId } : {}),
        ...(thinking?.type === 'thinking' && thinking.durationMs !== undefined ? { durationMs: thinking.durationMs } : {}) })
      stream.blocks.push({ type: 'text', content: event.content, responseStep: event.step })
      for (const call of event.toolCalls) stream.blocks.push({ type: 'tool', toolCallId: call.id,
        toolName: call.name, arguments: call.arguments, status: 'running', responseStep: event.step })
      if (event.toolCalls.length === 0) {
        // 纯文本步紧接着进入 message_end 写入 SessionStore；仅 snapshot.json 被占用时不中止正常回复
        try {
          persistTurnDraft(ctx.runId, event.messageId, stream.blocks, false, ctx.executionGeneration, stream.userDelivery)
        } catch (err) {
          if (!(err instanceof RunSnapshotWriteError)) throw err
          console.warn(`[assistant_step] snapshot.json 被占用，暂缓纯文本草稿写回 runId=${ctx.runId}:`, err)
        }
      } else {
        persistTurnDraft(ctx.runId, event.messageId, stream.blocks, false, ctx.executionGeneration, stream.userDelivery)
      }
      break
    }
    case 'message_start': {
      const snapStarted = ctx.runId
        ? getRunCoordinator().getSnapshot(ctx.runId)?.turnStartedAt
        : undefined
      activeStreams.set(event.messageId, {
        blocks: [],
        cancelled: false,
        runId: ctx.runId ?? '',
        executionGeneration: ctx.executionGeneration ?? 0,
        sessionId,
        messageId: event.messageId,
        turnStartedAt: snapStarted ?? Date.now(),
        ...(ctx.continuationParentId ? { continuationParentId: ctx.continuationParentId } : {})
      })
      if (ctx.continuationParentId) {
        persistTurnDraft(ctx.runId, event.messageId, [], false, ctx.executionGeneration, undefined, ctx.continuationParentId)
      }
      break
    }
    case 'thinking_delta': {
      const stream = resolveStreamForEvent(event.messageId, ctx)
      if (stream) {
        const last = stream.blocks[stream.blocks.length - 1]
        if (last && last.type === 'thinking' && last.responseStep === undefined) {
          last.content += event.delta
        } else {
          stream.thinkingStartedAt = Date.now()
          stream.blocks.push({
            type: 'thinking',
            content: event.delta,
            ...(event.providerId ? { providerId: event.providerId } : {})
          })
        }
      }
      break
    }
    case 'text_delta': {
      const stream = resolveStreamForEvent(event.messageId, ctx)
      if (stream) {
        const last = stream.blocks[stream.blocks.length - 1]
        if (last && last.type === 'text' && last.responseStep === undefined) {
          last.content += event.delta
        } else {
          stampThinkingDuration(stream)
          stream.blocks.push({ type: 'text', content: event.delta })
        }
      }
      break
    }
    case 'tool_call': {
      // 嵌套调用（run_code 沙箱内）不是模型发出的独立调用：不生成持久化工具块，
      // 避免恢复会话时出现无父级上下文的孤儿卡片；实时活动经事件流直达 renderer
      if (event.parentToolCallId) break
      const stream = resolveStreamForEvent(event.messageId, ctx)
      if (stream) {
        stampThinkingDuration(stream)
        stream.blocks.push({
          type: 'tool',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          arguments: event.args,
          status: 'running'
        })
        // 工具参数就绪即落盘草稿，崩溃后可恢复「已准备未执行」边界
        persistTurnDraft(ctx.runId, event.messageId, dropTransientCompactionBlocks(stream.blocks), false, ctx.executionGeneration)
      }
      break
    }
    case 'compaction_status': {
      const stream = resolveStreamForEvent(event.messageId, ctx)
      if (!stream) break
      const existingIdx = stream.blocks.findIndex(
        block => block.type === 'compaction' && block.compactionId === event.compactionId
      )
      if (event.phase === 'started') {
        if (existingIdx >= 0) {
          const existing = stream.blocks[existingIdx]
          if (existing.type === 'compaction' && existing.status === 'completed') break
        }
        stampThinkingDuration(stream)
        const runningBlock: MessageBlock = {
          type: 'compaction',
          compactionId: event.compactionId,
          trigger: event.trigger,
          status: 'running',
          ...(event.beforePercent !== undefined ? { beforePercent: event.beforePercent } : {}),
          ...(event.beforeTokens !== undefined ? { beforeTokens: event.beforeTokens } : {}),
          ...(event.contextWindow !== undefined ? { contextWindow: event.contextWindow } : {}),
          createdAt: event.createdAt
        }
        if (existingIdx >= 0) stream.blocks[existingIdx] = runningBlock
        else stream.blocks.push(runningBlock)
      } else if (event.phase === 'completed') {
        const completedBlock: MessageBlock = {
          type: 'compaction',
          compactionId: event.compactionId,
          trigger: event.trigger,
          status: 'completed',
          ...(event.beforePercent !== undefined ? { beforePercent: event.beforePercent } : {}),
          ...(event.afterPercent !== undefined ? { afterPercent: event.afterPercent } : {}),
          ...(event.beforeTokens !== undefined ? { beforeTokens: event.beforeTokens } : {}),
          ...(event.afterTokens !== undefined ? { afterTokens: event.afterTokens } : {}),
          ...(event.contextWindow !== undefined ? { contextWindow: event.contextWindow } : {}),
          createdAt: event.createdAt
        }
        if (existingIdx >= 0) stream.blocks[existingIdx] = completedBlock
        else stream.blocks.push(completedBlock)
        persistTurnDraft(
          ctx.runId,
          event.messageId,
          dropTransientCompactionBlocks(stream.blocks),
          false,
          ctx.executionGeneration,
          stream.userDelivery
        )
      } else if (event.phase === 'aborted' && existingIdx >= 0) {
        const existing = stream.blocks[existingIdx]
        if (existing.type === 'compaction' && existing.status !== 'completed') {
          stream.blocks.splice(existingIdx, 1)
        }
      }
      break
    }
    case 'tool_result': {
      if (event.parentToolCallId) break
      const stream = resolveStreamForEvent(event.messageId, ctx)
      if (stream) {
        const isError = event.failed ?? (event.result.startsWith('工具执行失败') || event.result.startsWith('权限拒绝:'))
        const blockIdx = stream.blocks.reduce((found, block, index) =>
          block.type === 'tool' && block.toolCallId === event.toolCallId ? index : found, -1)
        if (blockIdx !== -1 && stream.blocks[blockIdx].type === 'tool') {
          const block = stream.blocks[blockIdx]
          // 重建前明确丢弃旧消费事实，避免 error/无字段时残留。
          const { subagentNotificationIds: _discardedReceipt, ...baseBlock } = block
          void _discardedReceipt
          // 仅 task_wait 非 error 结果接纳 IDs；其他工具/error 不携带。
          const subagentNotificationIds = event.toolName === 'task_wait' && !isError && event.subagentNotificationIds?.length
            ? [...event.subagentNotificationIds]
            : undefined
          stream.blocks[blockIdx] = {
            ...baseBlock,
            status: isError ? 'error' : 'success',
            ...(!isError ? { arguments: sanitizeToolInput(block.toolName, block.arguments, 'success') } : {}),
            result: event.result,
            ...(event.processOutcome ? { processOutcome: { ...event.processOutcome } } : {}),
            ...(event.resultImages?.length ? { resultImages: event.resultImages.map(image => ({ ...image })) } : {}),
            ...(event.evidence?.length ? { evidence: structuredClone(event.evidence) } : {}),
            ...(event.artifactId ? { artifactId: event.artifactId } : {}),
            ...(event.truncationMeta ? { truncationMeta: event.truncationMeta } : {}),
            ...(subagentNotificationIds ? { subagentNotificationIds } : {})
          }
        }
        // 工具结果边界：turnDraft 是执行中唯一事实源（fsync via RunStore）
        persistTurnDraft(ctx.runId, event.messageId, dropTransientCompactionBlocks(stream.blocks), false, ctx.executionGeneration)
      }
      // 异步调度：让 tool_result 当前的 EventBus 调用栈（含其他订阅者、IPC 转发）
      // 先全部跑完，避免 manifest 读盘阻塞下一个 thinking_delta 的处理。
      scheduleLiveDiffUpdate(sessionId, event.messageId, ctx, event.toolName)
      break
    }
    case 'message_end': {
      const stream = resolveStreamForEvent(event.messageId, ctx)
      if (stream) {
        stampThinkingDuration(stream)
        activeStreams.delete(event.messageId)
        cancelLiveDiffStatsTimer(event.messageId, true)

        // cancel 期间残留的"权限拒绝"工具块与未完成压缩占位均不应进入持久化历史
        const blocks = dropTransientCompactionBlocks(
          stream.cancelled
            ? dropPermissionDeniedResidualBlocks(stream.blocks)
            : stream.blocks
        )

        // 原地续跑在产生任何实质内容前即被中断：不追加新的空壳助手消息，保留原中断锚点。
        const continuationParentId = stream.continuationParentId ?? ctx.continuationParentId
        if (event.interrupted && continuationParentId && !hasSubstantiveContinuationOutput(blocks)) {
          clearTurnDraftAfterFinalize(ctx.runId)
          break
        }

        // 所有权转移协议：
        // turnDraft(active) → SessionStore 幂等追加成功 → message_finalized → clear turnDraft
        // 不得在 SessionStore 成功前标 finalized / clear
        try {
          finalizeAssistantTurn(
            sessionId,
            ctx.runId,
            event.messageId,
            blocks,
            event.interrupted,
            ctx.executionGeneration,
            stream.turnStartedAt,
            stream.userDelivery
          )
        } catch (err) {
          console.error('[message_end] finalize 失败，保留 turnDraft:', err)
          if (ctx.runId) {
            try {
              getRunCoordinator().commitTerminal({
                runId: ctx.runId,
                status: 'interrupted',
                reason: err instanceof Error ? err.message : 'finalize_failed'
              })
            } catch { /* ignore */ }
          }
        }
      }
      break
    }
    case 'error': {
      console.error(
        `[agent:error] session=${sessionId} message=${event.messageId} error=${redactSecrets(event.error).slice(0, 400)}`
      )
      // 终态错误：必须保留本轮已成功产出（正文/工具），再附加错误说明后落盘。
      // 禁止只存 error 字符串并丢掉 blocks（用户会感觉「保护把回复弄没了」）。
      const stream = resolveStreamForEvent(event.messageId, ctx)
      if (stream) {
        // 错误也是封存边界：未收口的思考块同样要写入耗时，否则落盘后显示 0s
        stampThinkingDuration(stream)
        activeStreams.delete(event.messageId)
        cancelLiveDiffStatsTimer(event.messageId, true)
        let blocks = dropTransientCompactionBlocks(
          stream.cancelled
            ? dropPermissionDeniedResidualBlocks(stream.blocks)
            : [...stream.blocks]
        )

        // attempt_failed 可能已清空内存块；用 turnDraft（工具边界已 fsync）回补
        if (blocks.length === 0 && ctx.runId) {
          const draft = getRunCoordinator().getSnapshot(ctx.runId)?.turnDraft
          if (draft?.blocks?.length) {
            blocks = draft.blocks
          }
        }

        const finalBlocks = appendTerminalErrorToBlocks(blocks, event.error)
        try {
          finalizeAssistantTurn(
            sessionId,
            ctx.runId,
            event.messageId,
            finalBlocks,
            true,
            ctx.executionGeneration,
            stream.turnStartedAt,
            stream.userDelivery
          )
        } catch (err) {
          console.error('[error] finalize 失败，保留完整草稿:', err)
        }
      } else {
        if (ctx.runId && getRunCoordinator().getSnapshot(ctx.runId)?.turnDraft?.messageId === event.messageId) break
        const turnStartedAt = ctx.runId
          ? getRunCoordinator().getSnapshot(ctx.runId)?.turnStartedAt ?? Date.now()
          : Date.now()
        saveErrorMessage(sessionId, event.messageId, event.error, turnStartedAt)
      }
      break
    }
    case 'attempt_failed': {
      console.warn(
        `[agent:retry] session=${sessionId} message=${event.messageId} attempt=${event.attemptId} ` +
          `error=${redactSecrets(event.error).slice(0, 300)}`
      )
      // 失败 attempt：只丢掉本 attempt 末尾未完成输出，保留已完成的 tool 轮次
      const stream = resolveStreamForEvent(event.messageId, ctx)
      if (stream) {
        stream.blocks = retainCommittedBlocksForRetry(stream.blocks)
      }
      break
    }
  }
}

/** 过滤仅在流式期间展示的 running 压缩占位，避免崩溃/中断落盘脏态 */
function dropTransientCompactionBlocks(blocks: readonly MessageBlock[]): MessageBlock[] {
  return blocks.filter(block => !(block.type === 'compaction' && block.status !== 'completed'))
}

/**
 * 将当前未封存思考块写入 durationMs，并清除 thinkingStartedAt。
 * 在 text / tool / message_end 边界调用，保证落盘后重启仍能显示耗时。
 */
function stampThinkingDuration(stream: StreamAccumulator, now: number = Date.now()): void {
  if (stream.thinkingStartedAt == null) return
  for (let i = stream.blocks.length - 1; i >= 0; i--) {
    const block = stream.blocks[i]
    if (block.type !== 'thinking') continue
    if (block.durationMs == null) {
      stream.blocks[i] = {
        ...block,
        durationMs: Math.max(0, now - stream.thinkingStartedAt)
      }
    }
    break
  }
  stream.thinkingStartedAt = undefined
}

/**
 * 工具执行完成后实时点亮前端的占位信号
 *
 * 只读 checkpoint manifest 的文件清单，不计算 LCS（重活留给 message_end 后的
 * get-message-diffs 路径，避免在事件循环里阻塞。Renderer 收到 phase: 'live'
 * 会进入 loading skeleton 状态，不渲染 +X -Y 中间值。
 *
 * 竞态保护：本函数被 setImmediate 异步调度。若在排队期间 message_end 已经
 * 把累积器从 activeStreams 删除，说明 renderer 这边的 loadMessageDiffs 已经
 * 拿到 final 数据写入了 messageDiffs；此时再 emit 一个 live 占位会把真实
 * 数据压回骨架，且没有后续 final 来恢复。直接跳过即可。
 */
function emitLiveDiffUpdate(sessionId: string, messageId: string, ctx: MessageContext): void {
  if (!activeStreams.has(messageId)) return

  try {
    const manifest = readManifest(ctx.sessionsDir, sessionId, messageId)
    if (!manifest || manifest.status !== 'active') return

    const reviews = manifest.fileReviews ?? {}
    const liveDiffs: Array<{ filePath: string; status: 'added' | 'modified' | 'deleted' }> = [
      ...manifest.modifiedFiles.map(filePath => ({ filePath, status: 'modified' as const })),
      ...manifest.createdFiles.map(filePath => ({ filePath, status: 'added' as const })),
      ...manifest.deletedFiles.map(filePath => ({ filePath, status: 'deleted' as const }))
    ]

    if (liveDiffs.length === 0) return

    ctx.eventBus.emit({
      type: 'diff_update',
      messageId,
      phase: 'live',
      diffs: liveDiffs,
      reviews
    })

      // 在独立 Worker 线程中防抖计算逐文件增删行数，零阻塞主线程地刷新运行中净改动计数。
    if (isDiffWorkerBundleAvailable()) {
      cancelLiveDiffStatsTimer(messageId)
      const generation = (liveDiffStatsGenerations.get(messageId) ?? 0) + 1
      liveDiffStatsGenerations.set(messageId, generation)
      const timer = setTimeout(() => {
        liveDiffStatsTimers.delete(messageId)
        if (!activeStreams.has(messageId) || liveDiffStatsGenerations.get(messageId) !== generation) return
        void computeLiveDiffStatsAsync(ctx.sessionsDir, ctx.workspaceRoot, sessionId, messageId)
          .then(stats => {
            if (
              !activeStreams.has(messageId) ||
              liveDiffStatsGenerations.get(messageId) !== generation ||
              stats.diffs.length === 0
            ) return
            ctx.eventBus.emit({
              type: 'diff_update',
              messageId,
              phase: 'live',
              diffs: stats.diffs,
              reviews: stats.reviews
            })
          })
          .catch(() => {
            // 后台统计失败不打断主流程，终态 loadMessageDiffs 会补齐权威数据
          })
      }, 250)
      liveDiffStatsTimers.set(messageId, timer)
    }
  } catch (err) {
    console.error('实时 diff 占位更新失败:', err)
  }
}

/**
 * 异步调度 emitLiveDiffUpdate。
 *
 * 用 setImmediate 把 manifest 读盘 + emit 推到下一个事件循环 tick，让 tool_result
 * 当前的 EventBus 监听器链（forwardEventToRenderer、本累积器等）先全部跑完。
 * 这样后续 thinking_delta 不会被 IO/emit 同步阻塞。
 *
 * 同时埋点 tool_result → diff_update 之间的间隔，便于排查阻塞回归。
 */
/** 明确不修改工作区文件的只读/规划工具：其 tool_result 不必触发 manifest 读盘与 DiffWorker 重算 */
const READ_ONLY_DIFF_SKIP_TOOLS = new Set<string>([
  'read', 'grep', 'glob', 'code_context', 'web_search', 'web_fetch',
  'memory_search', 'memory_read', 'memory_manage', 'history_read', 'archive_read',
  'subagent_read', 'task_wait', 'agent_list', 'model_list', 'load_tools',
  'learning_context', 'learning_assess', 'learning_checkpoint', 'present_evidence',
  'todo_write', 'switch_mode',
  'browser_open', 'browser_observe', 'browser_act', 'browser_capture', 'browser_close'
])

function scheduleLiveDiffUpdate(
  sessionId: string,
  messageId: string,
  ctx: MessageContext,
  toolName?: string
): void {
  if (toolName && READ_ONLY_DIFF_SKIP_TOOLS.has(toolName)) return
  const t0 = performance.now()
  setImmediate(() => {
    emitLiveDiffUpdate(sessionId, messageId, ctx)
    const dt = performance.now() - t0
    if (dt > 50) {
      console.warn(`[perf] tool_result → diff_update: ${dt.toFixed(1)}ms (>50ms)`)
    } else {
      console.debug(`[perf] tool_result → diff_update: ${dt.toFixed(1)}ms`)
    }
  })
}

/** 保存完整的 assistant 消息到会话存储（blocks 为事实源，content/toolCalls 为投影） */
function saveAssistantMessage(
  sessionId: string,
  messageId: string,
  blocks: MessageBlock[],
  interrupted?: boolean,
  turnStartedAt?: number,
  turnEndedAt: number = Date.now(),
  userDelivery?: UserDeliveryFacts
): AppendMessageResult {
  const sessionStore = getSessionStore()
  const projected = projectAssistantFieldsFromBlocks(blocks)
  const assistantMessage: SessionMessageAppend = {
    id: messageId,
    ...(userDelivery ? { userDelivery } : {}),
    role: 'assistant',
    content: projected.content,
    toolCalls: projected.toolCalls,
    blocks: projected.blocks.length > 0 ? projected.blocks : undefined,
    messageSchemaVersion: MESSAGE_SCHEMA_VERSION_BLOCKS_SOURCE,
    timestamp: Date.now(),
    ...(interrupted ? { interrupted: true } : {}),
    ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
    ...(turnStartedAt !== undefined ? { turnEndedAt } : {})
  }
  return sessionStore.appendMessageFast(sessionId, assistantMessage)
}

/**
 * 终态前收敛残留 running 工具块：message_end / error 之后不会有该工具的结果事件，
 * 原样落盘会让重启后的 UI 把「已中断」渲染成永久执行中（计划审阅卡一直转圈）。
 * running 块先尝试精确结算（子代理真实结果），回落通用文案。
 */
function settleRunningBlocks(
  sessionId: string,
  runId: string | undefined,
  messageId: string,
  blocks: MessageBlock[]
): MessageBlock[] {
  return blocks.map((block): MessageBlock => {
    if (block.type !== 'tool' || block.status !== 'running') return block
    if (!runId) return { ...block, status: 'error', result: '工具执行被中断' }
    const settled = settleSubagentToolCall(
      { sessionStore: getSessionStore(), runCoordinator: getRunCoordinator() },
      {
        sessionId,
        parentRunId: runId,
        parentMessageId: messageId,
        toolCallId: block.toolCallId,
        toolName: block.toolName,
        args: block.arguments
      }
    )
    if (settled === null) return { ...block, status: 'error', result: '工具执行被中断' }
    return { ...block, status: settled.status, result: settled.result }
  })
}

/**
 * 所有权转移：SessionStore 成功后才标 finalized 并清草稿。
 * 失败时保留 draft，由调用方将 run 标为 interrupted。
 */
function finalizeAssistantTurn(
  sessionId: string,
  runId: string | undefined,
  messageId: string,
  blocks: MessageBlock[],
  interrupted?: boolean,
  executionGeneration?: number,
  turnStartedAt?: number,
  userDelivery?: UserDeliveryFacts
): void {
  if (runId && executionGeneration != null &&
      !getRunCoordinator().isExecutionCurrent(runId, executionGeneration)) return
  // 终态统一收口：SessionStore 消息与 turnDraft receipt 都只写无 running 态的 blocks
  const settledBlocks = settleRunningBlocks(sessionId, runId, messageId, blocks)
  const turnEndedAt = Date.now()
  const resolvedTurnStartedAt =
    turnStartedAt ??
    (runId ? getRunCoordinator().getSnapshot(runId)?.turnStartedAt : undefined)

  // 1) 确保草稿仍为 active（未 finalized）；若仅 snapshot.json 短暂被占用，继续向 SessionStore 持久化正式回复
  let draftSnapshotLocked = false
  if (runId) {
    try {
      persistTurnDraft(runId, messageId, settledBlocks, false, executionGeneration, userDelivery)
    } catch (err) {
      if (!(err instanceof RunSnapshotWriteError)) throw err
      draftSnapshotLocked = true
      console.warn(`[finalizeAssistantTurn] snapshot.json 被占用，跳过前置草稿替换并继续落盘正式消息 runId=${runId}:`, err)
    }
  }
  // 草稿提交会同步通知订阅者；重入失效后不得转交正式消息。
  if (runId && executionGeneration != null &&
      !getRunCoordinator().isExecutionCurrent(runId, executionGeneration)) return

  // 2) SessionStore 幂等追加
  const appendResult = saveAssistantMessage(
    sessionId,
    messageId,
    settledBlocks,
    interrupted,
    resolvedTurnStartedAt,
    turnEndedAt,
    userDelivery
  )
  if (!appendResult.ok) {
    throw new Error(`SessionStore 追加失败: ${appendResult.error}`)
  }

  // 3) 写 message_finalized receipt（turnDraft.finalized=true）并清草稿；正式消息已落盘，不再因 snapshot 占用转成中断
  if (runId) {
    if (!draftSnapshotLocked) {
      try {
        persistTurnDraft(runId, messageId, settledBlocks, true, executionGeneration, userDelivery)
      } catch (err) {
        if (!(err instanceof RunSnapshotWriteError)) throw err
        console.warn(`[finalizeAssistantTurn] 正式消息已写入，暂缓 finalized 草稿替换 runId=${runId}:`, err)
      }
    }
    // 4) 清除草稿
    if (executionGeneration == null || getRunCoordinator().isExecutionCurrent(runId, executionGeneration)) {
      clearTurnDraftAfterFinalize(runId)
    }
  }
}

/**
 * 工具边界：把当前 blocks 写入 RunSnapshot.turnDraft（fsync）。
 * 执行中唯一事实源；SessionStore 仅在 finalize 后接手。
 * generation 失效后拒绝写入，防止 lingering continuation 覆盖。
 */
function persistTurnDraft(
  runId: string | undefined,
  messageId: string,
  blocks: MessageBlock[],
  finalized = false,
  executionGeneration?: number,
  userDelivery?: UserDeliveryFacts,
  continuationParentId?: string
): import('../../../shared/run/types').RunSnapshot | null {
  if (!runId) return null
  const coord = getRunCoordinator()
  if (
    executionGeneration != null &&
    !coord.isExecutionCurrent(runId, executionGeneration)
  ) {
    console.warn(
      `[persistTurnDraft] generation 已失效，拒绝写入 runId=${runId} gen=${executionGeneration}`
    )
    return null
  }
  // 落盘失败必须抛出，不得吞掉后继续宣称可恢复
  return coord.upsertTurnDraft(runId, {
    messageId,
    blocks: dropTransientCompactionBlocks(blocks),
    continuationParentId: continuationParentId ?? activeStreams.get(messageId)?.continuationParentId,
    userDelivery: userDelivery ?? activeStreams.get(messageId)?.userDelivery,
    finalized
  })
}

/** SessionStore 写入成功后清除草稿，完成所有权转移 */
function clearTurnDraftAfterFinalize(runId: string | undefined): void {
  if (!runId) return
  try {
    getRunCoordinator().clearTurnDraft(runId)
  } catch {
    /* ignore */
  }
}

/**
 * 兜底过滤：剔除"权限拒绝: 用户拒绝"残留 tool 块。
 * 只剔除用户拒绝产生的条目，保留模式策略引发的拒绝。
 */
function dropPermissionDeniedResidualBlocks(blocks: MessageBlock[]): MessageBlock[] {
  return blocks.filter(b => {
    if (b.type !== 'tool') return true
    const result = b.result ?? ''
    return !(result.startsWith('权限拒绝:') && result.includes('用户拒绝'))
  })
}

/**
 * 运行状态落盘失败时直接向 SessionStore 写入中止提示，避免依赖已被锁定的 RunStore。
 * 保留流中已有内容，并把未完成的 running 工具块收敛为 error。
 */
export function persistLocalFailureNotice(
  sessionId: string,
  messageId: string,
  error: string,
  ctx: Pick<MessageContext, 'runId' | 'executionGeneration'>
): void {
  const stream = activeStreams.get(messageId)
  if (stream) {
    stampThinkingDuration(stream)
    activeStreams.delete(messageId)
    cancelLiveDiffStatsTimer(messageId, true)
    const blocks = stream.cancelled
      ? dropPermissionDeniedResidualBlocks(stream.blocks)
      : [...stream.blocks]
    const finalBlocks = appendTerminalErrorToBlocks(blocks, error)
    const result = saveAssistantMessage(
      sessionId,
      messageId,
      finalBlocks,
      true,
      stream.turnStartedAt,
      Date.now(),
      stream.userDelivery
    )
    if (!result.ok) {
      throw new Error(`本地失败提示落盘失败: ${result.error}`)
    }
    clearTurnDraftAfterFinalize(ctx.runId)
    return
  }
  const turnStartedAt = ctx.runId
    ? (() => {
        try {
          return getRunCoordinator().getSnapshot(ctx.runId)?.turnStartedAt ?? Date.now()
        } catch {
          return Date.now()
        }
      })()
    : Date.now()
  saveErrorMessage(sessionId, messageId, error, turnStartedAt)
}

/** 保存错误消息到会话存储 */
function saveErrorMessage(
  sessionId: string,
  messageId: string,
  error: string,
  turnStartedAt?: number,
  turnEndedAt: number = Date.now()
): void {
  const sessionStore = getSessionStore()
  // 落盘即人话：协议前缀（ModelFailure:/ContextBudgetExceeded:）不进持久化，
  // 与 blocks 路径的翻译落盘保持同一不变量
  const errorMessage: SessionMessageAppend = {
    id: messageId,
    role: 'assistant',
    content: formatTerminalErrorMessage(error),
    timestamp: Date.now(),
    ...(turnStartedAt !== undefined ? { turnStartedAt, turnEndedAt } : {})
  }
  const result = sessionStore.appendMessageFast(sessionId, errorMessage)
  if (!result.ok) {
    throw new Error(`错误消息持久化失败: ${result.error}`)
  }
}
