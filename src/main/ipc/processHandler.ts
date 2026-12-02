import { PROCESS_LIST, PROCESS_PEEK, PROCESS_STOP } from '../../shared/ipc/channels'
import type { ProcessLogView, ProcessSessionState, ProcessSummary } from '../../shared/process'
import { processRegistry } from '../../runtime/process'
import { handle } from './secureIpc'

function readParams(params: unknown): { sessionId: string; ref?: string } {
  if (typeof params !== 'object' || params === null) {
    throw new Error('参数必须是对象')
  }
  const { sessionId, ref } = params as { sessionId?: unknown; ref?: unknown }
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('sessionId 必须是非空字符串')
  }
  if (ref !== undefined && (typeof ref !== 'string' || ref.length === 0)) {
    throw new Error('ref 必须是非空字符串')
  }
  return { sessionId, ...(typeof ref === 'string' ? { ref } : {}) }
}

function readRef(params: unknown): { sessionId: string; ref: string } {
  const parsed = readParams(params)
  if (!parsed.ref) throw new Error('ref 必须是非空字符串')
  return { sessionId: parsed.sessionId, ref: parsed.ref }
}

/** 会话总览的后台任务 IPC：列表 / 只读日志 / 终止；围栏与错误语义由登记表统一裁决。 */
export function registerProcessHandler(): void {
  handle(PROCESS_LIST, async (_event, params: unknown): Promise<readonly ProcessSummary[]> => {
    return processRegistry.listForSession(readParams(params).sessionId)
  })

  handle(PROCESS_PEEK, async (_event, params: unknown): Promise<ProcessLogView> => {
    const { sessionId, ref } = readRef(params)
    return processRegistry.peek(ref, sessionId)
  })

  handle(PROCESS_STOP, async (_event, params: unknown): Promise<{ state: ProcessSessionState; exitCode: number | null }> => {
    const { sessionId, ref } = readRef(params)
    // 仅终止：checkpoint 记账仍归工具调用链（UI 停止无活动消息事务可安全复用）
    return processRegistry.terminate(ref, sessionId)
  })
}