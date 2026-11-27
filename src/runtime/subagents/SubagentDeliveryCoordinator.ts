import { isUnstartedRelayReservation as isQueuedReservation } from '../../shared/run/canResume'
import { isDetachedSubagentDispatch } from './subagentRecovery'
import { getSessionActiveMessages } from '../sessions/tree'
import type { UndeliveredSubagentResult } from '../../shared/subagents/recovery'
import { randomUUID } from 'crypto'
import {
  deriveSubagentNotificationId,
  isTerminalRunStatus,
  SUBAGENT_RELAY_TRIGGER_VERSION,
  type RunSnapshot,
  type SubagentRelayTrigger
} from '../../shared/run/types'
import { RUNTIME_INPUT_VERSION, type SubagentNotificationInput } from '../../shared/session/types'
import type { ChatMessage } from '../model/types'
import type { RunCoordinator } from '../run'
import type { SessionStore } from '../sessions'
import {
  MAX_SUBAGENT_SUMMARY_CHARS,
  projectSubagentExecutionResult
} from './resultProjection'
import { describeIncompleteReason, statusLabel } from './resultText'

const MAX_BATCH_ITEMS = 8
const MAX_BATCH_CHARS = 8_000
const MAX_TURN_BATCHES = 3

/** 同一用户派遣链上的自动接力上限；耗尽后由用户继续。 */
export const MAX_RELAY_TURNS_PER_CHAIN = 3

export interface RuntimeInputPersistencePort {
  persist(
    messageId: string,
    input: SubagentNotificationInput
  ): { inputId: string } | Promise<{ inputId: string }>
}

export interface ActiveSubagentDeliveryReceiver {
  receive(input: { messageId: string; afterStep: number }): Promise<readonly ChatMessage[]>
}

/** 空闲接力的接纳结果：runId 即预约 id，重复接纳返回同一预约。 */
export interface SubagentRelayAdmission {
  readonly relayRunId: string
}

export interface SubagentDeliveryCoordinatorDeps {
  readonly runCoordinator: Pick<RunCoordinator,
    | 'getSnapshot' | 'listDispatchSnapshots' | 'listRelayTriggerSnapshots'
    | 'listSnapshotsForSession' | 'updateDeliveryBinding' | 'startRun' | 'commitTerminal'>
  readonly sessionStore: Pick<SessionStore, 'findRuntimeInputFact' | 'findSubagentNotificationReceipt' | 'load' | 'appendMessageFast' | 'getControlIntent'>
  readonly isRunExecutionActive: (runId: string) => boolean
  /** 空闲会话收到新通知时的回调，用于触发自动接力。 */
  readonly onIdleRelayAvailable?: (sessionId: string) => void
  /** 返回 true 时关闭新接力接纳（应用退出等）；已持久预约不受影响。 */
  readonly isRelayAdmissionClosed?: () => boolean
}

/** srcRunId 的投递分类：接收凭据 / 被接力预约占用 / 不再接纳 / 可投递。 */
type SourceClassification = 'received' | 'reserved' | 'suppressed' | 'eligible'

/** 由 (childRunId, submissionId) 派生用户直连补充通知的确定性 ID，与终态通知前缀隔离。 */
export function deriveUserSteerNotificationId(childRunId: string, submissionId: string): string {
  return `steer_ntf_${childRunId}_${submissionId}`
}

export interface UserSteerNoticeInput {
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly childRunId: string
  readonly submissionId: string
  readonly content: string
}

interface PendingUserSteerNotice {
  readonly notificationId: string
  readonly sourceRunId: string
  readonly childSessionId: string
  readonly nickname: string
  readonly userMessage: string
  readonly content: string
}

/** 从终态派遣事实派生通知候选；内存索引可丢弃，接收凭据仍在会话消息中。 */
export class SubagentDeliveryCoordinator {
  private readonly pendingBySession = new Map<string, Set<string>>()
  /** 进程内待投递的用户直连补充通知；重启丢失可接受（终态完成通知仍持久）。 */
  private readonly pendingUserSteersBySession = new Map<string, PendingUserSteerNotice[]>()
  private readonly drains = new Map<string, { recheck: boolean; promise: Promise<readonly ChatMessage[]> }>()
  /** 每会话的接力预约 runId；持久快照是权威，索引只是热缓存。 */
  private readonly reservationsBySession = new Map<string, Set<string>>()
  /** 构造期只建索引，不回放唤醒回调，避免在依赖的提交栈内重入。 */
  private acceptLiveCallbacks = false

  constructor(private readonly deps: SubagentDeliveryCoordinatorDeps) {
    for (const snapshot of deps.runCoordinator.listDispatchSnapshots()) {
      this.noteTerminal(snapshot)
    }
    this.acceptLiveCallbacks = true
  }

  noteTerminal(snapshot: RunSnapshot): void {
    if (!isSubagentNotificationEligible(snapshot)) return
    const sessionId = snapshot.dispatch!.parentSessionId
    let pending = this.pendingBySession.get(sessionId)
    if (!pending) {
      pending = new Set()
      this.pendingBySession.set(sessionId, pending)
    }
    pending.add(snapshot.runId)
    const drain = this.drains.get(sessionId)
    if (drain) drain.recheck = true
  }

  /**
   * 登记用户直连运行中子代理的补充消息，供父会话在下一个安全边界或下一次回合开始时吸收。
   * 刻意不触发空闲唤醒回调：父会话空闲时不主动唤醒。
   */
  noteUserSteerAccepted(input: UserSteerNoticeInput): string {
    const notificationId = deriveUserSteerNotificationId(input.childRunId, input.submissionId)
    if (this.deps.sessionStore.findRuntimeInputFact(input.parentSessionId, notificationId)) {
      return notificationId
    }
    let queue = this.pendingUserSteersBySession.get(input.parentSessionId)
    if (queue?.some(item => item.notificationId === notificationId)) {
      return notificationId
    }
    const child = this.deps.sessionStore.load(input.childSessionId)
    const nickname =
      child?.kind === 'subagent'
        ? child.subagent.presentation?.nickname ?? child.subagent.profile.name
        : '子代理'
    const userMessage = input.content.trim() || '（附图片）'
    const content = `[用户直接补充] 用户直接向子代理「${nickname}」(会话 ${input.childSessionId})补充了指令:${userMessage}。无需重复转达;如与你的计划冲突,请用 task_steer 纠正。`
    if (!queue) {
      queue = []
      this.pendingUserSteersBySession.set(input.parentSessionId, queue)
    }
    queue.push({
      notificationId,
      sourceRunId: input.childRunId,
      childSessionId: input.childSessionId,
      nickname,
      userMessage,
      content
    })
    const drain = this.drains.get(input.parentSessionId)
    if (drain) drain.recheck = true
    return notificationId
  }

  noteExecutionSettled(runId: string): void {
    const snapshot = this.deps.runCoordinator.getSnapshot(runId)
    if (!snapshot || !isSubagentNotificationEligible(snapshot) || !snapshot.dispatch) return
    this.noteTerminal(snapshot)
    const sessionId = snapshot.dispatch.parentSessionId
    if (this.acceptLiveCallbacks && !this.drains.has(sessionId) && !this.deps.isRunExecutionActive(runId)) {
      queueMicrotask(() => this.deps.onIdleRelayAvailable?.(sessionId))
    }
  }

  createActiveTurnReceiver(input: {
    readonly sessionId: string
    readonly runId: () => string
    readonly persistence: RuntimeInputPersistencePort
  }): ActiveSubagentDeliveryReceiver {
    let acceptedBatches = 0
    const acceptedIds = new Set<string>()

    return {
      receive: boundary => this.runSessionDrain(input.sessionId, async () => {
        if (acceptedBatches >= MAX_TURN_BATCHES) return []
        const runId = input.runId()
        if (!runId) return []
        const userSteers = this.selectPendingUserSteers(input.sessionId, acceptedIds)
        const candidates = this.selectCandidates(input.sessionId, runId, acceptedIds)
        const selected = candidates.length > 0 ? buildBatch(candidates, this.deps.sessionStore) : []
        if (userSteers.length === 0 && selected.length === 0) return []

        let nextOrder = this.nextOrder(runId, boundary.messageId, boundary.afterStep)
        const messages: ChatMessage[] = []

        for (const notice of userSteers) {
          const block: SubagentNotificationInput = {
            type: 'runtime_input',
            version: RUNTIME_INPUT_VERSION,
            inputKind: 'subagent_notification',
            notificationId: notice.notificationId,
            sourceRunId: notice.sourceRunId,
            subject: 'user_steer',
            childSessionId: notice.childSessionId,
            nickname: notice.nickname,
            userMessage: notice.userMessage,
            afterStep: boundary.afterStep,
            order: nextOrder++,
            content: notice.content
          }
          const receipt = await input.persistence.persist(boundary.messageId, block)
          if (receipt.inputId !== block.notificationId) {
            throw new Error('runtime_input persistence receipt does not match notification')
          }
          acceptedIds.add(notice.notificationId)
          this.removePendingUserSteer(input.sessionId, notice.notificationId)
          messages.push({
            role: 'user',
            content: block.content,
            contextInstruction: true,
            origin: {
              messageId: boundary.messageId,
              step: Math.max(0, boundary.afterStep),
              runtimeInputId: block.notificationId
            }
          })
        }

        for (const item of selected) {
          const block: SubagentNotificationInput = {
            type: 'runtime_input',
            version: 1,
            inputKind: 'subagent_notification',
            notificationId: item.notificationId,
            sourceRunId: item.snapshot.runId,
            afterStep: boundary.afterStep,
            order: nextOrder++,
            content: item.content
          }
          const receipt = await input.persistence.persist(boundary.messageId, block)
          if (receipt.inputId !== block.notificationId) {
            throw new Error('runtime_input persistence receipt does not match notification')
          }
          acceptedIds.add(item.notificationId)
          this.removePending(input.sessionId, item.snapshot.runId)
          messages.push({
            role: 'user',
            content: block.content,
            contextInstruction: true,
            origin: {
              messageId: boundary.messageId,
              step: Math.max(0, boundary.afterStep),
              runtimeInputId: block.notificationId
            }
          })
        }
        acceptedBatches += 1
        return messages
      })
    }
  }

  /**
   * 空闲会话接纳一次自动接力：先持久 queued 预约（冻结通知集合），再补绑与补接力消息。
   * 全同步短临界区，不发起 run 执行（执行由主进程接管）。
   */
  admitIdleRelay(sessionId: string, triggerMode: 'automatic' | 'user' = 'automatic'): SubagentRelayAdmission | null {
    if (this.deps.isRelayAdmissionClosed?.()) return null
    // 会话存在控制意图（停止/分支失效化/删除）时冻结接力入场：
    // 意图窗口内接纳的预约会逃出冻结集合，也无法再被失效化覆盖
    if (this.deps.sessionStore.getControlIntent(sessionId)) return null
    const session = this.deps.sessionStore.load(sessionId)
    if (session?.kind !== 'primary' || session.mode === 'learn') return null
    const live = this.findLiveReservation(sessionId)
    if (live) return this.materializeReservation(live)
    const requested = triggerMode === 'user' ? this.listUndeliveredCompletedResults(sessionId) : null
    const candidates = this.selectRelayCandidates(sessionId).filter(run => !requested || requested.has(run.runId))
    if (candidates.length === 0) return null
    const originUserMessageId =
      candidates[0].dispatch!.originUserMessageId ?? candidates[0].dispatch!.parentMessageId
    // 预算从已持久 trigger 派生：同一发起用户消息链上最多 MAX_RELAY_TURNS_PER_CHAIN 次接力
    if (triggerMode === 'automatic' && this.isRelayBudgetExhausted(sessionId, originUserMessageId)) {
      console.info(
        `[SubagentDeliveryCoordinator] 接力预算耗尽等待用户继续 session=${sessionId} origin=${originUserMessageId}`
      )
      return null
    }

    const sameChain = candidates.filter(
      snapshot =>
        (snapshot.dispatch!.originUserMessageId ?? snapshot.dispatch!.parentMessageId) ===
        originUserMessageId
    )
    const batch = buildBatch(sameChain, this.deps.sessionStore)
    if (batch.length === 0) return null

    const relayRunId = randomUUID()
    const trigger: SubagentRelayTrigger = {
      version: SUBAGENT_RELAY_TRIGGER_VERSION,
      requestId: relayRunId,
      receiveMessageId: `msg_relay_${relayRunId}`,
      originUserMessageId,
      anchorMessageId: session.currentLeafId ?? null,
      items: batch.map(item => ({
        notificationId: item.notificationId,
        sourceRunId: item.snapshot.runId,
        content: item.content
      })),
      createdAt: Date.now()
    }
    const snapshot = this.deps.runCoordinator.startRun({
      kind: 'agent',
      workspaceId: session.workspaceRoot,
      sessionId,
      runId: relayRunId,
      messageId: trigger.receiveMessageId,
      relayTrigger: trigger
    })
    this.addReservation(sessionId, snapshot.runId)
    return this.materializeReservation(snapshot)
  }

  settleRelayReservation(runId: string, status: 'cancelled' | 'failed', reason: string): void {
    const snapshot = this.deps.runCoordinator.getSnapshot(runId)
    if (!snapshot || isTerminalRunStatus(snapshot.status)) return
    this.deps.runCoordinator.commitTerminal({ runId, status, reason })

    // 未执行即取消（用户取代 / 会话删除）恢复通知资格；已执行或 failed 保留绑定，
    // 只等用户继续时重新投递，不自动再接纳。
    if (status === 'cancelled' && !snapshot.turnStartedAt && snapshot.relayTrigger) {
      for (const item of snapshot.relayTrigger.items) {
        if (this.deps.runCoordinator.getSnapshot(item.sourceRunId)?.deliveryBinding?.boundRunId !== runId) {
          continue
        }
        this.deps.runCoordinator.updateDeliveryBinding(item.sourceRunId, {
          boundRunId: undefined,
          boundSessionId: undefined
        })
      }
    }
    this.removeReservation(snapshot.sessionId, runId)
  }

  /** 用户消息取代同会话全部未执行的接力预约。 */
  supersedeQueuedRelayReservations(sessionId: string): void {
    for (const snapshot of this.queuedReservations(sessionId)) {
      this.settleRelayReservation(snapshot.runId, 'cancelled', 'superseded_by_user_message')
    }
  }

  /** 会话删除前结算其未执行的接力预约。 */
  settleQueuedRelayReservationsForSessions(sessionIds: Iterable<string>): void {
    for (const sessionId of sessionIds) {
      for (const snapshot of this.queuedReservations(sessionId)) {
        this.settleRelayReservation(snapshot.runId, 'cancelled', 'session_deleted')
      }
    }
  }

  /**
   * 启动对账：补齐预约绑定与接力消息，并解绑指向「不存在」或「未执行即取消」run 的源绑定。
   * 返回仍有有效预约的会话 id。
   */
  reconcileDeliveryOnStartup(): string[] {
    const awaiting = new Set<string>()
    for (const snapshot of this.deps.runCoordinator.listRelayTriggerSnapshots()) {
      if (!isQueuedReservation(snapshot)) continue
      this.addReservation(snapshot.sessionId, snapshot.runId)
      if (this.materializeReservation(snapshot)) awaiting.add(snapshot.sessionId)
    }
    for (const snapshot of this.deps.runCoordinator.listDispatchSnapshots()) {
      try {
        this.releaseStaleBinding(snapshot)
      } catch (err) {
        console.error(
          `[SubagentDeliveryCoordinator] 解绑失效投递绑定失败 runId=${snapshot.runId}:`,
          err
        )
      }
    }
    return [...awaiting]
  }

  /** 待处理通知或有效预约所在的会话。 */
  listSessionsAwaitingRelay(): string[] {
    const sessions = new Set<string>()
    for (const [sessionId, pending] of this.pendingBySession) {
      if (pending.size > 0) sessions.add(sessionId)
    }
    for (const sessionId of [...this.reservationsBySession.keys()]) {
      if (this.findLiveReservation(sessionId)) sessions.add(sessionId)
    }
    return [...sessions]
  }

  hasUndeliveredCompletedResults(sessionId: string): boolean {
    return this.listUndeliveredCompletedResults(sessionId).size > 0
  }

  listUndeliveredCompletedResults(sessionId: string): ReadonlyMap<string, UndeliveredSubagentResult> {
    const results = new Map<string, UndeliveredSubagentResult>()
    const session = this.deps.sessionStore.load(sessionId)
    if (!session) return results
    const activeIds = new Set(getSessionActiveMessages(session).map(message => message.id))
    for (const runId of this.pendingBySession.get(sessionId) ?? []) {
      const run = this.deps.runCoordinator.getSnapshot(runId)
      if (!run || run.status !== 'completed' || run.incompleteReason ||
          !isSubagentNotificationEligible(run)) continue
      const child = this.deps.sessionStore.load(run.sessionId)
      if (!child || !child.messages.some(message => message.id === run.messageId && message.role === 'assistant')) continue
      const dispatch = run.dispatch!
      const origin = dispatch.originUserMessageId ?? dispatch.parentMessageId
      if (!activeIds.has(origin)) continue
      const id = deriveSubagentNotificationId(runId, run.terminalTransitionId!)
      const receivingRun = run.deliveryBinding?.boundRunId
        ? this.deps.runCoordinator.getSnapshot(run.deliveryBinding.boundRunId)
        : null
      if (receivingRun && isQueuedReservation(receivingRun)) {
        results.set(runId, 'restart_leftover')
      } else if (this.classifySource(sessionId, run, id) === 'eligible') {
        results.set(runId, this.isRelayBudgetExhausted(sessionId, origin)
          ? 'relay_budget_exhausted'
          : 'restart_leftover')
      }
    }
    return results
  }

  private isRelayBudgetExhausted(sessionId: string, originUserMessageId: string): boolean {
    return this.deps.runCoordinator.listSnapshotsForSession(sessionId)
      .filter(snapshot => snapshot.relayTrigger?.originUserMessageId === originUserMessageId).length
      >= MAX_RELAY_TURNS_PER_CHAIN
  }

  private async runSessionDrain(
    sessionId: string,
    work: () => Promise<readonly ChatMessage[]>
  ): Promise<readonly ChatMessage[]> {
    const active = this.drains.get(sessionId)
    if (active) {
      active.recheck = true
      await active.promise
      return []
    }

    const state = {
      recheck: false,
      promise: Promise.resolve<readonly ChatMessage[]>([])
    }
    state.promise = (async () => {
      do {
        state.recheck = false
        const received = await work()
        if (received.length > 0) return received
      } while (state.recheck)
      return []
    })()
    this.drains.set(sessionId, state)
    try {
      return await state.promise
    } finally {
      if (this.drains.get(sessionId) === state) this.drains.delete(sessionId)
    }
  }

  private selectCandidates(
    sessionId: string,
    runId: string,
    acceptedIds: ReadonlySet<string>
  ): RunSnapshot[] {
    const result: RunSnapshot[] = []
    this.scanPending(sessionId, acceptedIds, runId, ({ snapshot, sourceRunId, classification }) => {
      if (classification === 'received') {
        this.deps.runCoordinator.updateDeliveryBinding(sourceRunId, {
          boundRunId: snapshot.deliveryBinding?.boundRunId ?? runId,
          boundSessionId: sessionId
        })
        this.removePending(sessionId, sourceRunId)
        return
      }
      if (classification === 'suppressed' || classification === 'reserved') {
        // reserved：接力预约占用中，保留 pending 等接管或用户取代
        if (classification === 'suppressed') this.removePending(sessionId, sourceRunId)
        return
      }
      this.releaseStaleBinding(snapshot)
      result.push(snapshot)
    })
    return sortCandidates(result)
  }

  private selectRelayCandidates(sessionId: string): RunSnapshot[] {
    const result: RunSnapshot[] = []
    // idle relay 不传 receivingRunId：只通过正式 SessionStore receipt 消重。
    this.scanPending(sessionId, EMPTY_ACCEPTED_IDS, undefined, ({ sourceRunId, classification, snapshot }) => {
      if (classification === 'received') {
        this.removePending(sessionId, sourceRunId)
        return
      }
      if (classification === 'suppressed' || classification === 'reserved') {
        if (classification === 'suppressed') this.removePending(sessionId, sourceRunId)
        return
      }
      this.releaseStaleBinding(snapshot)
      result.push(snapshot)
    })
    return sortCandidates(result)
  }

  private scanPending(
    sessionId: string,
    acceptedIds: ReadonlySet<string>,
    receivingRunId: string | undefined,
    visit: (input: {
      snapshot: RunSnapshot
      sourceRunId: string
      classification: SourceClassification
    }) => void
  ): void {
    const pending = this.pendingBySession.get(sessionId)
    if (!pending || pending.size === 0) return
    for (const sourceRunId of [...pending]) {
      const snapshot = this.deps.runCoordinator.getSnapshot(sourceRunId)
      if (!snapshot || !isSubagentNotificationEligible(snapshot)) {
        this.removePending(sessionId, sourceRunId)
        continue
      }
      if (this.deps.isRunExecutionActive(sourceRunId)) continue
      const notificationId = deriveSubagentNotificationId(sourceRunId, snapshot.terminalTransitionId!)
      if (acceptedIds.has(notificationId)) continue
      visit({
        snapshot,
        sourceRunId,
        classification: this.classifySource(sessionId, snapshot, notificationId, receivingRunId)
      })
    }
  }

  /**
   * 读当前接收 run 的 turnDraft tool blocks：仅 task_wait success 且字段包含目标 ID 才算 receipt。
   * 必须是已经由 RunCoordinator fsync 成功后的 snapshot。
   */
  private findTurnDraftReceipt(receivingRunId: string, notificationId: string): boolean {
    const snapshot = this.deps.runCoordinator.getSnapshot(receivingRunId)
    if (!snapshot?.turnDraft?.blocks) return false
    for (const block of snapshot.turnDraft.blocks) {
      if (block.type !== 'tool') continue
      if (block.toolName !== 'task_wait') continue
      if (block.status !== 'success') continue
      if (block.subagentNotificationIds?.includes(notificationId)) return true
    }
    return false
  }

  /** 纯读分类，不写状态；绑定目标丢失留给调用方解绑后重新接纳。 */
  private classifySource(
    sessionId: string,
    sourceSnapshot: RunSnapshot,
    notificationId: string,
    receivingRunId?: string
  ): SourceClassification {
    if (this.deps.sessionStore.findRuntimeInputFact(sessionId, notificationId)) return 'received'
    // active 路径：当前接收 run 的已持久 turnDraft receipt 也视为已消费。
    if (receivingRunId && this.findTurnDraftReceipt(receivingRunId, notificationId)) return 'received'
    if (this.deps.sessionStore.findSubagentNotificationReceipt(sessionId, notificationId)) return 'received'
    const binding = sourceSnapshot.deliveryBinding
    const boundRunId = binding?.boundRunId
    if (!boundRunId) {
      return binding?.boundSessionId && binding.boundSessionId !== sessionId
        ? 'suppressed'
        : 'eligible'
    }
    const bound = this.deps.runCoordinator.getSnapshot(boundRunId)
    if (!bound) return 'eligible'
    if (!isTerminalRunStatus(bound.status)) return 'reserved'
    if (bound.turnStartedAt) return 'suppressed'
    return bound.status === 'cancelled' ? 'eligible' : 'suppressed'
  }

  /** 解绑指向「不存在」或「未执行即取消」run 的源绑定，其余情况不动。 */
  private releaseStaleBinding(snapshot: RunSnapshot): void {
    const boundRunId = snapshot.deliveryBinding?.boundRunId
    if (!boundRunId) return
    const bound = this.deps.runCoordinator.getSnapshot(boundRunId)
    if (bound && !(bound.status === 'cancelled' && !bound.turnStartedAt)) return
    this.deps.runCoordinator.updateDeliveryBinding(snapshot.runId, {
      boundRunId: undefined,
      boundSessionId: undefined
    })
  }

  private findLiveReservation(sessionId: string): RunSnapshot | null {
    const indexed = this.reservationsBySession.get(sessionId)
    // 复制后再遍历：惰性清理会写索引，不在迭代中原地删
    for (const runId of [...(indexed ?? [])]) {
      const snapshot = this.deps.runCoordinator.getSnapshot(runId)
      if (snapshot && isQueuedReservation(snapshot)) return snapshot
      this.removeReservation(sessionId, runId)
    }
    // 冷启动 / 跨实例：内存索引为空时回退持久层，复用同一预约而不是另开一个
    const persisted = this.deps.runCoordinator
      .listSnapshotsForSession(sessionId)
      .find(isQueuedReservation)
    if (!persisted) return null
    this.addReservation(sessionId, persisted.runId)
    return persisted
  }

  /**
   * 预约持久化后补齐派生事实：源绑定与携带冻结块的内部接力消息。
   * 两步都幂等，可重试；任一步失败即带原因结算该预约。
   */
  private materializeReservation(snapshot: RunSnapshot): SubagentRelayAdmission | null {
    const trigger = snapshot.relayTrigger
    if (!trigger) return null
    const session = this.deps.sessionStore.load(snapshot.sessionId)
    if (!session) {
      this.settleRelayReservation(snapshot.runId, 'failed', 'relay_session_missing')
      return null
    }

    const items = trigger.items.filter(item => {
      const source = this.deps.runCoordinator.getSnapshot(item.sourceRunId)
      return Boolean(source) && !source!.deliveryBinding?.invalidatedReason
    })
    if (items.length === 0) {
      this.settleRelayReservation(snapshot.runId, 'cancelled', 'relay_items_invalidated')
      return null
    }

    for (const item of items) {
      const source = this.deps.runCoordinator.getSnapshot(item.sourceRunId)
      if (!source || source.deliveryBinding?.boundRunId === snapshot.runId) continue
      this.deps.runCoordinator.updateDeliveryBinding(item.sourceRunId, {
        boundRunId: snapshot.runId,
        boundSessionId: snapshot.sessionId
      })
    }

    const appended = this.deps.sessionStore.appendMessageFast(snapshot.sessionId, {
      id: trigger.receiveMessageId,
      role: 'user',
      content: '',
      blocks: items.map((item, index) => ({
        type: 'runtime_input' as const,
        version: RUNTIME_INPUT_VERSION,
        inputKind: 'subagent_notification' as const,
        notificationId: item.notificationId,
        sourceRunId: item.sourceRunId,
        afterStep: -1,
        order: index,
        content: item.content
      })),
      internalSource: 'runtime_input',
      timestamp: trigger.createdAt
    })
    if (!appended.ok) {
      this.settleRelayReservation(
        snapshot.runId,
        'failed',
        `relay_message_persist_failed: ${appended.error}`
      )
      return null
    }
    return { relayRunId: snapshot.runId }
  }

  private nextOrder(runId: string, messageId: string, afterStep: number): number {
    const draft = this.deps.runCoordinator.getSnapshot(runId)?.turnDraft
    if (!draft || draft.messageId !== messageId) return 0
    let max = -1
    for (const block of draft.blocks) {
      if (block.type === 'runtime_input' && block.afterStep === afterStep) {
        max = Math.max(max, block.order)
      }
    }
    return max + 1
  }

  private removePending(sessionId: string, runId: string): void {
    const pending = this.pendingBySession.get(sessionId)
    if (!pending) return
    pending.delete(runId)
    if (pending.size === 0) this.pendingBySession.delete(sessionId)
  }

  private selectPendingUserSteers(
    sessionId: string,
    acceptedIds: ReadonlySet<string>
  ): PendingUserSteerNotice[] {
    const queue = this.pendingUserSteersBySession.get(sessionId)
    if (!queue || queue.length === 0) return []
    const eligible: PendingUserSteerNotice[] = []
    for (const notice of [...queue]) {
      if (
        acceptedIds.has(notice.notificationId) ||
        this.deps.sessionStore.findRuntimeInputFact(sessionId, notice.notificationId)
      ) {
        this.removePendingUserSteer(sessionId, notice.notificationId)
        continue
      }
      eligible.push(notice)
    }
    return eligible
  }

  private removePendingUserSteer(sessionId: string, notificationId: string): void {
    const queue = this.pendingUserSteersBySession.get(sessionId)
    if (!queue) return
    const next = queue.filter(item => item.notificationId !== notificationId)
    if (next.length === 0) {
      this.pendingUserSteersBySession.delete(sessionId)
    } else {
      this.pendingUserSteersBySession.set(sessionId, next)
    }
  }

  private queuedReservations(sessionId: string): RunSnapshot[] {
    return this.deps.runCoordinator.listSnapshotsForSession(sessionId).filter(isQueuedReservation)
  }

  private addReservation(sessionId: string, runId: string): void {
    let set = this.reservationsBySession.get(sessionId)
    if (!set) {
      set = new Set()
      this.reservationsBySession.set(sessionId, set)
    }
    set.add(runId)
  }

  private removeReservation(sessionId: string, runId: string): void {
    const set = this.reservationsBySession.get(sessionId)
    if (!set) return
    set.delete(runId)
    if (set.size === 0) this.reservationsBySession.delete(sessionId)
  }
}

const EMPTY_ACCEPTED_IDS: ReadonlySet<string> = new Set()

/** 未执行（无 turnStartedAt）的 queued 接力预约；一旦执行即不再算预约。 */

function sortCandidates(candidates: RunSnapshot[]): RunSnapshot[] {
  return candidates.sort((left, right) =>
    left.updatedAt - right.updatedAt || left.runId.localeCompare(right.runId)
  )
}

/** 通知资格：后台执行、终态且非 interrupted、有 terminalTransitionId、未暂停、未失效。 */
export function isSubagentNotificationEligible(snapshot: RunSnapshot): boolean {
  return Boolean(
    isDetachedSubagentDispatch(snapshot.dispatch) &&
    snapshot.terminalTransitionId &&
    isTerminalRunStatus(snapshot.status) &&
    snapshot.status !== 'interrupted' &&
    !snapshot.deliveryBinding?.paused &&
    !snapshot.deliveryBinding?.invalidatedReason
  )
}

function buildBatch(
  snapshots: readonly RunSnapshot[],
  sessionStore: Pick<SessionStore, 'load'>
): Array<{ snapshot: RunSnapshot; notificationId: string; content: string }> {
  const result: Array<{ snapshot: RunSnapshot; notificationId: string; content: string }> = []
  let remaining = MAX_BATCH_CHARS
  for (const snapshot of snapshots.slice(0, MAX_BATCH_ITEMS)) {
    const childSession = sessionStore.load(snapshot.sessionId)
    if (!childSession) continue
    const notificationId = deriveSubagentNotificationId(snapshot.runId, snapshot.terminalTransitionId!)
    const projected = projectSubagentExecutionResult({ childSession, runSnapshot: snapshot })
    const heading = [
      '[后台子任务通知]',
      `notification_id: ${notificationId}`,
      ...(projected.nickname ? [`nickname: ${projected.nickname}`] : []),
      ...(projected.title ? [`title: ${projected.title}`] : []),
      `child_session_id: ${snapshot.sessionId}`,
      `child_run_id: ${snapshot.runId}`,
      `status: ${statusLabel(projected.status)}${describeIncompleteReason(projected.incompleteReason)}`,
      ...(projected.status === 'failed' || projected.status === 'cancelled'
        ? [`reason: ${(projected.failure?.message ?? snapshot.terminalReason ?? projected.summary).slice(0, 400)}`,
          '如需修正，用 task_followup 向该子会话补充指令，或改由你处理。']
        : []),
      'summary:'
    ].join('\n')
    const truncation = '\n[摘要已截断；使用 subagent_read 读取完整结果]'
    const minimum = heading.length + truncation.length
    if (remaining < minimum) break
    let summary = projected.summary.slice(0, MAX_SUBAGENT_SUMMARY_CHARS)
    let content = `${heading}\n${summary}`
    if (content.length > remaining) {
      const available = Math.max(0, remaining - heading.length - truncation.length - 1)
      summary = summary.slice(0, available)
      content = `${heading}\n${summary}${truncation}`
    }
    result.push({ snapshot, notificationId, content })
    remaining -= content.length
  }
  return result
}
