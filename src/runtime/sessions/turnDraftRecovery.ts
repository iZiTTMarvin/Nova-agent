import type { RunCoordinator } from '../run/RunCoordinator'
import type { SessionStore } from './SessionStore'
import { MESSAGE_SCHEMA_VERSION_BLOCKS_SOURCE } from './messageProjection'
import { isTerminalRunStatus, type RunSnapshot } from '../../shared/run/types'
import type { MessageBlock } from '../../shared/session/types'

/**
 * 续跑轮次是否已产生除恢复标记之外的实质内容。
 * 仅有 turn_aborted / interrupted_subagents 时说明续跑尚未拿到任何模型输出或新事实，
 * 再次中断不应追加空壳助手消息，避免堆叠重复中断行与污染对话历史。
 */
export function hasSubstantiveContinuationOutput(blocks: readonly MessageBlock[]): boolean {
  return blocks.some(block => {
    if (block.type === 'text' || block.type === 'thinking') {
      return block.content.trim().length > 0
    }
    if (block.type === 'runtime_input') {
      return block.inputKind !== 'turn_aborted' && block.inputKind !== 'interrupted_subagents'
    }
    if (block.type === 'compaction') {
      return block.status === 'completed'
    }
    return true
  })
}

/** 结算接口的输入类型（由 sessions 端口层定义，不依赖 subagents）。 */
export interface InterruptedToolSettlementInput {
  readonly sessionId: string
  readonly parentRunId: string
  readonly parentMessageId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly args: unknown
}

/** 结算接口的输出类型。 */
export interface InterruptedToolSettlement {
  readonly status: 'success' | 'error'
  readonly result: string
}

/**
 * 结算一个 running tool block。
 * 返回 null 表示该 block 不是子代理工具调用（回落通用文案）。
 * 由调用方注入，不得由 sessions 层直接 import subagents。
 */
export type SettleInterruptedToolBlock = (
  input: InterruptedToolSettlementInput
) => InterruptedToolSettlement | null

/** 将终态 run 遗留草稿交还会话事实源，成功落盘后才清除草稿。 */
export function recoverSessionTurnDrafts(
  sessionId: string,
  store: SessionStore,
  coordinator: RunCoordinator,
  settle?: SettleInterruptedToolBlock
): void {
  for (const snapshot of coordinator.listSnapshotsForSession(sessionId)) {
    const draft = snapshot.turnDraft
    if (!isTerminalRunStatus(snapshot.status) || !draft) continue
    if (draft.messageId !== snapshot.messageId) {
      // 崩溃窗口（原地续跑改绑消息后、首个草稿落盘前再次终止）会留下身份不一致的残留草稿。
      // 它无法安全归档进会话树，但绝不能让每次发送都抛错把整个会话锁死：
      // 留证隔离后清草稿放行新发送。正常身份一致的草稿仍走下方完整恢复。
      console.warn(
        `[turnDraftRecovery] 草稿身份不一致，隔离留证后放行 session=${sessionId} run=${snapshot.runId}` +
        ` draftMessage=${draft.messageId} runMessage=${snapshot.messageId}`
      )
      coordinator.quarantineTurnDraft(snapshot.runId, {
        reason: 'draft_identity_mismatch',
        sessionId,
        runId: snapshot.runId,
        runMessageId: snapshot.messageId,
        draftMessageId: draft.messageId,
        status: snapshot.status,
        quarantinedAt: Date.now(),
        draft
      })
      coordinator.clearTurnDraft(snapshot.runId)
      continue
    }
    const anchorId = draft.continuationParentId ?? draft.userDelivery?.userMessageId ?? resolveFallbackUserMessageId(sessionId, store)
    if (!anchorId) {
      // 坐标永久缺失时重试无意义：丢弃孤儿草稿解除会话阻断，避免每次打开/发送都报错
      console.warn(
        `[turnDraftRecovery] 草稿缺少用户消息坐标且无法定位锚点，丢弃孤儿草稿 session=${sessionId} run=${snapshot.runId}`
      )
      coordinator.clearTurnDraft(snapshot.runId)
      continue
    }
    const settledBlocks = draft.blocks
      .filter(block => !(block.type === 'compaction' && block.status !== 'completed'))
      .map(block => {
      if (block.type !== 'tool' || block.status !== 'running') return block
      if (!settle) return { ...block, status: 'error' as const, result: '工具执行被中断' }
      try {
        const result = settle({
          sessionId,
          parentRunId: snapshot.runId,
          parentMessageId: draft.messageId,
          toolCallId: block.toolCallId,
          toolName: block.toolName,
          args: block.arguments
        })
        if (result === null) return { ...block, status: 'error' as const, result: '工具执行被中断' }
        return { ...block, status: result.status, result: result.result } as typeof block
      } catch (err) {
        console.error(`[turnDraftRecovery] settle 异常 toolCallId=${block.toolCallId}，回落通用文案:`, err)
        return { ...block, status: 'error' as const, result: '工具执行被中断' }
      }
    })
    if (draft.continuationParentId !== undefined && !hasSubstantiveContinuationOutput(settledBlocks)) {
      coordinator.clearTurnDraft(snapshot.runId)
      continue
    }
    store.recoverAssistantMessage(sessionId, {
      id: draft.messageId,
      role: 'assistant',
      content: '',
      blocks: settledBlocks,
      messageSchemaVersion: MESSAGE_SCHEMA_VERSION_BLOCKS_SOURCE,
      userDelivery: draft.userDelivery,
      timestamp: snapshot.turnStartedAt ?? snapshot.createdAt,
      turnStartedAt: snapshot.turnStartedAt ?? snapshot.createdAt,
      turnEndedAt: draft.updatedAt,
      interrupted: true
    }, anchorId, draft.continuationParentId !== undefined)
    coordinator.clearTurnDraft(snapshot.runId)
  }
}

/**
 * 旧版本遗留草稿可能缺少投递坐标：中断轮次的 assistant 消息未落盘时，
 * 会话叶子即发起该轮的用户消息，可作为归档锚点。
 */
function resolveFallbackUserMessageId(sessionId: string, store: SessionStore): string | null {
  const session = store.load(sessionId)
  if (!session) return null
  const leaf = session.messages.find(message => message.id === session.currentLeafId)
  return leaf?.role === 'user' ? leaf.id : null
}

/**
 * 启动时批量归档所有终态且存在未移交草稿的 run 快照。
 * 入参为终态且 turnDraft 未 finalized 的 run 快照序列。
 * 归档顺序按会话树"子在父前"（通过 session metadata 的 lineage.depth：
 *   primary=0, subagent=lineage.depth，同一 depth 按 sessionId 稳定排序）。
 * loadMetadata 失败的会话按 depth=0 处理（其恢复大概率失败并被既有 try/catch 隔离）。
 * 单会话失败保留草稿并隔离，不阻断其他会话归档。
 */
export function recoverInterruptedTurnDraftsOnStartup(
  runs: ReadonlyArray<RunSnapshot>,
  store: SessionStore,
  coordinator: RunCoordinator,
  settle?: SettleInterruptedToolBlock
): void {
  const seen = new Set<string>()
  const toRecover: Array<{ sessionId: string; depth: number }> = []
  for (const snapshot of runs) {
    const draft = snapshot.turnDraft
    if (!draft || draft.finalized) continue
    if (seen.has(snapshot.sessionId)) continue
    seen.add(snapshot.sessionId)
    const meta = store.loadMetadata(snapshot.sessionId)
    const depth = meta?.kind === 'subagent' && meta.subagent?.lineage?.depth != null
      ? meta.subagent.lineage.depth
      : 0
    toRecover.push({ sessionId: snapshot.sessionId, depth })
  }
  // 按 depth 降序归档：子在父前
  toRecover.sort((a, b) => b.depth - a.depth || a.sessionId.localeCompare(b.sessionId))
  for (const { sessionId } of toRecover) {
    try {
      recoverSessionTurnDrafts(sessionId, store, coordinator, settle)
    } catch (err) {
      console.error(
        `[turnDraftRecovery] 启动归档失败 session=${sessionId}，已保留草稿:`,
        err
      )
    }
  }
}
