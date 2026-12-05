import type { SessionUsageSnapshot } from '../../../shared/session/usage'
import type { BrowserWindow } from 'electron'
import type { AgentEvent, RecoveryState } from '../../../runtime/agent'
import type { RendererRecoveryState } from '../../../shared/ipc/types'
import { sanitizeToolOutput } from '../../../shared/tool-input-sanitizer'
import {
  flushMainDeltaCoalescer,
  pushMainTextDelta,
  pushMainThinkingDelta
} from './mainDeltaCoalescer'

/** 截断 recovering.snapshot，只向渲染端发送 UI 所需字段 */
function toRendererRecoveryState(state: RecoveryState): RendererRecoveryState {
  switch (state.kind) {
    case 'continuing':
      return { kind: 'continuing' }
    case 'retrying':
      return {
        kind: 'retrying',
        attempt: state.attempt,
        lastError: state.lastError,
        maxAttempts: state.maxAttempts
      }
    case 'recovering':
      return { kind: 'recovering', fromMessageId: state.fromMessageId }
    case 'failed':
      return { kind: 'failed', error: state.error }
  }
}

/** 将 AgentEvent 映射到 IPC 事件 channel 并推送到 renderer */
export function forwardEventToRenderer(
  mainWindow: BrowserWindow | null,
  event: AgentEvent,
  sessionUsage?: SessionUsageSnapshot
): void {
  if (!mainWindow || mainWindow.isDestroyed()) return

  const webContents = mainWindow.webContents
  if (webContents.isDestroyed()) return

  // 轮次边界：先 flush 合帧缓冲，避免 delta 与终态事件错位
  const flushBeforeSend =
    event.type === 'message_start' ||
    event.type === 'tool_call_start' ||
    event.type === 'tool_call' ||
    event.type === 'compaction_status' ||
    event.type === 'message_end' ||
    event.type === 'error' ||
    event.type === 'attempt_failed'

  if (flushBeforeSend) {
    flushMainDeltaCoalescer(mainWindow)
  }

  switch (event.type) {
    case 'message_start':
      webContents.send('agent:message-start', { messageId: event.messageId, sessionId: event.sessionId })
      break
    case 'thinking_delta':
      pushMainThinkingDelta(mainWindow, event.messageId, event.delta, event.sessionId)
      break
    case 'text_delta':
      pushMainTextDelta(mainWindow, event.messageId, event.delta, event.sessionId)
      break
    case 'tool_call_start':
      webContents.send('agent:tool-call-start', { messageId: event.messageId, toolCallId: event.toolCallId, toolName: event.toolName, sessionId: event.sessionId })
      break
    case 'tool_call_delta':
      webContents.send('agent:tool-call-delta', { messageId: event.messageId, toolCallId: event.toolCallId, argumentsDelta: event.argumentsDelta, sessionId: event.sessionId })
      break
    case 'tool_call':
      webContents.send('agent:tool-call', {
        messageId: event.messageId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
        sessionId: event.sessionId,
        ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {})
      })
      break
    case 'tool_output_delta':
      webContents.send('agent:tool-output-delta', {
        messageId: event.messageId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        delta: event.delta,
        ...(event.truncated ? { truncated: true } : {}),
        sessionId: event.sessionId
      })
      break
    case 'tool_result':
      webContents.send('agent:tool-result', {
        messageId: event.messageId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        result: sanitizeToolOutput(event.toolName, event.result, event.failed),
        sessionId: event.sessionId,
        ...(event.failed !== undefined ? { failed: event.failed } : {}),
        ...(event.evidence?.length ? { evidence: event.evidence } : {}),
        ...(event.artifactId ? { artifactId: event.artifactId } : {}),
        ...(event.truncationMeta ? { truncationMeta: event.truncationMeta } : {}),
        ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
        ...(event.processHandle ? { processHandle: event.processHandle } : {})
      })
      break
    case 'permission_request':
      webContents.send('agent:permission-request', {
        messageId: event.messageId,
        requestId: event.requestId,
        toolName: event.toolName,
        args: event.args,
        riskLevel: event.riskLevel,
        reason: event.reason,
        commands: event.commands,
        toolCallIds: event.toolCallIds,
        sessionId: event.sessionId,
        ...(event.parentSessionId ? { parentSessionId: event.parentSessionId } : {}),
        ...(event.externalPaths ? { externalPaths: event.externalPaths } : {}),
        ...(event.pathAccess ? { pathAccess: event.pathAccess } : {})
      })
      break
    case 'diff_update':
      webContents.send('agent:diff-update', {
        messageId: event.messageId,
        phase: event.phase,
        diffs: event.diffs,
        reviews: event.reviews,
        sessionId: event.sessionId
      })
      break
    case 'todos_updated':
      webContents.send('agent:todos-updated', {
        sessionId: event.sessionId,
        todos: event.todos,
        view: event.view,
        ...(event.meta ? { meta: event.meta } : {})
      })
      break
    case 'ask_question_request':
      webContents.send('agent:ask-question-request', {
        requestId: event.requestId,
        questions: event.questions,
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        ...(event.messageId ? { messageId: event.messageId } : {}),
        ...(event.runId ? { runId: event.runId } : {}),
        ...(event.interactionId ? { interactionId: event.interactionId } : {}),
        ...(event.version !== undefined ? { version: event.version } : {})
      })
      break
    case 'ask_question_resolved':
      webContents.send('agent:ask-question-resolved', {
        requestId: event.requestId
      })
      break
    case 'usage':
      if (!sessionUsage) throw new Error('Usage must be persisted before publication')
      webContents.send('agent:usage', {
        messageId: event.messageId,
        snapshot: sessionUsage,
        sessionId: event.sessionId
      })
      break
    case 'repair_diagnostic':
      // headless 遥测专用事件：桌面端主进程不消费，也不转发给 renderer。
      // 发射方（toolBatchExecutor / runAgentLoop）在桌面与 headless 共用，
      // 事件开销仅几个字段，桌面端忽略即可。
      break
    case 'context_breakdown':
      webContents.send('agent:context-breakdown', {
        sessionId: event.sessionId,
        messageId: event.messageId,
        breakdown: event.breakdown,
        totalEstimated: event.totalEstimated,
        promptTokensActual: event.promptTokensActual,
        ...(event.budget ? { budget: event.budget } : {}),
        capturedAt: event.capturedAt,
        contextLimit: event.contextLimit
      })
      break
    case 'compaction_status':
      webContents.send('agent:compaction-status', {
        sessionId: event.sessionId,
        messageId: event.messageId,
        compactionId: event.compactionId,
        phase: event.phase,
        trigger: event.trigger,
        ...(event.beforePercent !== undefined ? { beforePercent: event.beforePercent } : {}),
        ...(event.afterPercent !== undefined ? { afterPercent: event.afterPercent } : {}),
        ...(event.beforeTokens !== undefined ? { beforeTokens: event.beforeTokens } : {}),
        ...(event.afterTokens !== undefined ? { afterTokens: event.afterTokens } : {}),
        ...(event.contextWindow !== undefined ? { contextWindow: event.contextWindow } : {}),
        createdAt: event.createdAt
      })
      break
    case 'cache_diagnostic':
      webContents.send('agent:cache-diagnostic', { messageId: event.messageId, diagnostic: event.diagnostic, sessionId: event.sessionId })
      break
    case 'error':
      webContents.send('agent:error', { messageId: event.messageId, error: event.error, sessionId: event.sessionId })
      break
    case 'hook_error':
      webContents.send('agent:hook-error', {
        messageId: event.messageId,
        hookEvent: event.hookEvent,
        error: event.error,
        sessionId: event.sessionId
      })
      break
    case 'recovery_state':
      webContents.send('agent:recovery-state', {
        messageId: event.messageId,
        state: toRendererRecoveryState(event.state),
        sessionId: event.sessionId
      })
      break
    case 'model_switched':
      webContents.send('agent:model-switched', {
        messageId: event.messageId,
        modelId: event.modelId,
        fallbackIndex: event.fallbackIndex,
        reason: event.reason,
        sessionId: event.sessionId
      })
      break
    case 'attempt_failed':
      webContents.send('agent:attempt-failed', {
        messageId: event.messageId,
        attemptId: event.attemptId,
        error: event.error,
        sessionId: event.sessionId
      })
      break
    case 'message_end':
      webContents.send('agent:message-end', {
        messageId: event.messageId,
        sessionId: event.sessionId,
        ...(event.interrupted ? { interrupted: true } : {})
      })
      break
  }
}
