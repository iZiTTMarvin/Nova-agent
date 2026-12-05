/**
 * RunCoordinator 共享类型
 *
 * 权威运行快照：主进程是唯一事实源；Renderer 只消费 snapshot + 带 sequence 的事件。
 */

/** 所有用户轮次都由同一个 AgentLoop 执行。 */
export type RunKind = 'agent'

/** 停止策略截断原因（runtime AgentTurnOutcome.incomplete 的类型唯一来源） */
export type StopPolicyReason = 'breaker' | 'max_rounds' | 'empty_args' | 'no_progress'

/** 轮次被截断的完整原因：停止策略截断，或宿主 deadline 到期 */
export type TurnTruncationReason = StopPolicyReason | 'deadline'

/** 持久化边界校验：未知字符串不得冒充截断原因 */
export function isTurnTruncationReason(value: unknown): value is TurnTruncationReason {
  return (
    value === 'breaker' ||
    value === 'max_rounds' ||
    value === 'empty_args' ||
    value === 'no_progress' ||
    value === 'deadline'
  )
}

/**
 * Run 状态机（允许的主要转换）：
 * queued → running
 * running → waiting_user | retrying | cancelling | completed | failed
 * waiting_user → running | cancelling | interrupted
 * retrying → running | cancelling | failed
 * cancelling → cancelled | failed
 * process_exit → interrupted
 * interrupted → resuming → running
 */
export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting_user'
  | 'retrying'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'resuming'

/** 硬终态：不可再转换（interrupted 可 → resuming，故单独处理） */
export const HARD_TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'completed',
  'failed',
  'cancelled'
])

/** 含 interrupted 的广义终态（进程视角已结束） */
export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  ...HARD_TERMINAL_RUN_STATUSES,
  'interrupted'
])

export function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status)
}

export function isHardTerminalRunStatus(status: RunStatus): boolean {
  return HARD_TERMINAL_RUN_STATUSES.has(status)
}

/** Interaction 类型 */
export type InteractionType =
  | 'permission'
  | 'askQuestion'
  | 'planApproval'

/** Interaction 生命周期状态 */
export type InteractionStatus =
  | 'pending'
  | 'submitting'
  | 'answered'
  | 'dismissed'
  | 'cancelled'

/** 工具调用在 turn 内的提交阶段（对账用） */
export type ToolCommitPhase =
  | 'prepared'
  | 'executing'
  | 'committed'
  | 'failed'

/** 当前模型 attempt 摘要（投影到 snapshot） */
export interface RunAttemptInfo {
  attemptId: string
  providerAttempt: number
  totalAttempts: number
  modelId?: string
}

/** 进度摘要（可选，供 UI 文案） */
export interface RunProgress {
  /** 人类可读短文案，如「等待你的授权」 */
  label?: string
  /** 已完成工具数 / 轮次等粗粒度计数 */
  toolRound?: number
  /** 额外键值，不放敏感内容 */
  extras?: Record<string, string | number | boolean>
}

/** 挂起交互（持久化到 RunStore） */
export interface PendingInteraction {
  interactionId: string
  runId: string
  sessionId: string
  messageId: string
  type: InteractionType
  status: InteractionStatus
  /** 创建时间 */
  createdAt: number
  /** 可选过期策略时间戳；普通 ask/permission 默认不设（禁止一律自动 timeout） */
  expiresAt?: number
  /** 类型相关载荷（权限参数、问题列表等）；不含密钥 */
  payload: Record<string, unknown>
  /** 乐观并发版本：每次状态变更 +1，回答命令需携带期望 version */
  version: number
}

/** 工具调用对账记录 */
export interface ToolCommitRecord {
  toolCallId: string
  toolName: string
  phase: ToolCommitPhase
  /** 是否声明为幂等（非幂等工具中断后不自动重放） */
  idempotent: boolean
  updatedAt: number
  /** 关联 checkpoint / 文件副作用时可选 */
  checkpointRef?: string
}

/**
 * 执行中 assistant 草稿：工具边界的唯一事实源。
 * 终态 finalize 后写入 SessionStore，再从 snapshot 清除。
 */
export interface TurnDraft {
  /** 无新增用户消息的续跑，固定在开始时的分支叶子。 */
  continuationParentId?: string
  userDelivery?: import('../session/types').UserDeliveryFacts
  messageId: string
  attemptId: string
  /** 有序消息块（与 MessageBlock 同构的可序列化结构） */
  blocks: import('../session/types').MessageBlock[]
  /** 是否已幂等写入 SessionStore */
  finalized: boolean
  updatedAt: number
}

/** Interaction 命令回执（跨进程幂等） */
export interface InteractionCommandAck {
  commandId: string
  interactionId: string
  at: number
  /** 精简结果：ok + code，完整 interaction 可从 pendingInteractions 重建 */
  ok: boolean
  code?: string
  message?: string
}

/** 终态 hook outbox 状态：无 handler / 失败时保持 pending，不得假标 delivered */
export type TerminalOutboxStatus = 'pending' | 'delivering' | 'delivered' | 'failed'

/** 终态 hook 持久化 outbox 条目 */
export interface TerminalOutboxEntry {
  key: string
  runId: string
  terminalTransitionId: string
  hookName: string
  status: TerminalOutboxStatus
  at: number
  /** handler 失败时的错误摘要；可重试 */
  lastError?: string
  /** handler 去重用的稳定幂等键 */
  idempotencyKey?: string
}

/** 权威 Run 快照 */
export interface RunSnapshot {
  runId: string
  kind: RunKind
  workspaceId: string
  sessionId: string
  messageId: string
  status: RunStatus
  /** 单调递增事件序号；丢事件后用 snapshot 自愈 */
  sequence: number
  pendingInteractions: PendingInteraction[]
  currentAttempt: RunAttemptInfo | null
  progress: RunProgress | null
  lastHeartbeatAt: number
  createdAt: number
  updatedAt: number
  /** 终态原因（取消 / 失败文案等） */
  terminalReason?: string
  /** status 为 completed 但轮次被停止策略截断时携带：任务未被声称完成 */
  incompleteReason?: TurnTruncationReason
  /** 本轮工具对账 */
  toolCommits?: ToolCommitRecord[]
  /** turn_started 是否已原子落盘 */
  turnStartedAt?: number
  /** 终态提交去重 id（terminalTransitionId） */
  terminalTransitionId?: string
  /** 执行中消息草稿（工具边界 fsync） */
  turnDraft?: TurnDraft | null
  /** 已处理的 interaction command 回执（跨重启幂等） */
  commandAcks?: InteractionCommandAck[]
  /** 终态 hook durable outbox */
  terminalOutbox?: TerminalOutboxEntry[]
  /**
   * 当前执行 generation（权威 fencing）。
   * 副作用入口必须校验 isExecutionCurrent(runId, generation)；
   * grace 超时 / 强制中断后递增或清零，使旧 continuation 失效。
   */
  executionGeneration?: number
  /** 子 run 的版本化派遣关联；仅 SubagentExecutionService 写入。 */
  dispatch?: SubagentRunDispatch
  /** 源 run 投递控制（绑定/暂停/失效），终态后仍可更新，不是执行状态。 */
  deliveryBinding?: SubagentDeliveryBinding
  /** 空闲接力预约：仅内部接力父 run 携带，随 queued run 同次提交且此后冻结。 */
  relayTrigger?: SubagentRelayTrigger
}

/** append-only 事件（落盘 events.jsonl） */
export interface RunEventRecord {
  sequence: number
  runId: string
  type: string
  at: number
  payload?: Record<string, unknown>
}

interface StartRunBase {
  runId?: string
  workspaceId: string
  sessionId: string
  messageId?: string
  dispatch?: SubagentRunDispatch
  /** 内部接力预约：与 queued run 同次持久提交；仅接力入场携带。 */
  relayTrigger?: SubagentRelayTrigger
}

/** 启动 Run 的参数。 */
export type StartRunParams = StartRunBase & { kind: RunKind }

/** 终态提交参数 */
export interface CommitTerminalParams {
  runId: string
  status: 'completed' | 'failed' | 'cancelled' | 'interrupted'
  reason?: string
  /** status 为 completed 且轮次被停止策略截断时携带；其余终态一律不携带 */
  incompleteReason?: TurnTruncationReason
  /** 外部传入的 transition id；缺省由 coordinator 生成 */
  terminalTransitionId?: string
}

/** Interaction 回答命令（exactly-once） */
export interface InteractionAnswerCommand {
  interactionId: string
  /** 客户端唯一命令 id，主进程幂等去重 */
  commandId: string
  /** 期望的 interaction.version；不匹配则拒绝 */
  expectedVersion: number
  /** answered / dismissed */
  outcome: 'answered' | 'dismissed'
  /** 类型相关答案载荷 */
  payload?: Record<string, unknown>
}

/** 回答命令结果 */
export type InteractionAnswerResult =
  | {
      ok: true
      interaction: PendingInteraction
      snapshot: RunSnapshot
      /** true=首次生效，可调用内存 resolver；false=重复命令 */
      firstApplied: boolean
      duplicate?: boolean
    }
  | {
      ok: false
      code: 'already_answered' | 'run_ended' | 'not_found' | 'version_mismatch' | 'duplicate_command' | 'identity_mismatch'
      message: string
      snapshot?: RunSnapshot
      firstApplied: boolean
      duplicate?: boolean
    }

/** 每次子 run 的版本化派遣关联；SubagentExecutionService 是唯一写入方。 */
export const SUBAGENT_RUN_DISPATCH_VERSION = 1

export type SubagentRunDispatchCallKind = 'task' | 'batch_task' | 'task_followup' | 'skill_fork' | 'direct_resume' | 'direct_followup'

export interface SubagentRunDispatch {
  readonly version: 1
  readonly callKind: SubagentRunDispatchCallKind
  readonly parentSessionId: string
  readonly parentRunId: string
  readonly parentMessageId: string
  readonly parentToolCallId?: string
  readonly execution: 'sync' | 'background_read_only' | 'background_write'
  readonly writeScope?: readonly string[]
  readonly topParentSessionId: string
  readonly originUserMessageId?: string
  /** 显式恢复来源；仅 resume 时携带。 */
  readonly sourceChildRunId?: string
}

/**
 * 失败关闭的 dispatch decoder。
 * raw == null → undefined；损坏/格式错误 → throw。
 */
export function decodeSubagentRunDispatch(
  raw: unknown
): SubagentRunDispatch | undefined {
  if (raw == null) return undefined
  if (typeof raw !== 'object') throw new Error('dispatch: not an object')
  const d = raw as Record<string, unknown>
  if (typeof d.version !== 'number' || d.version !== 1) {
    throw new Error(`dispatch: unsupported version ${d.version}`)
  }
  const required: Array<keyof SubagentRunDispatch> = [
    'callKind',
    'parentSessionId',
    'parentRunId',
    'parentMessageId',
    'execution',
    'topParentSessionId'
  ]
  for (const key of required) {
    const v = d[key]
    if (typeof v !== 'string' || v.trim() === '') {
      throw new Error(`dispatch: missing or empty required field "${String(key)}"`)
    }
  }
  const callKind = d.callKind as string
  if (
    callKind !== 'task' &&
    callKind !== 'batch_task' &&
    callKind !== 'task_followup' &&
    callKind !== 'skill_fork' &&
    callKind !== 'direct_resume' &&
    callKind !== 'direct_followup'
  ) {
    throw new Error(`dispatch: invalid callKind "${callKind}"`)
  }
  const execution = d.execution as string
  if (execution !== 'sync' && execution !== 'background_read_only' && execution !== 'background_write') {
    throw new Error(`dispatch: invalid execution "${execution}"`)
  }
  const writeScope: unknown = d.writeScope
  const requiresWriteScope = execution === 'background_write' && callKind !== 'direct_followup'
  if ((writeScope !== undefined || requiresWriteScope) && !isSubagentWriteScope(writeScope)) {
    throw new Error('dispatch: invalid writeScope')
  }
  const strFields: Array<keyof SubagentRunDispatch> = [
    'parentToolCallId',
    'originUserMessageId',
    'sourceChildRunId'
  ]
  for (const key of strFields) {
    const v = d[key]
    if (v !== undefined && v !== null && typeof v !== 'string') {
      throw new Error(`dispatch: "${String(key)}" must be a string if present`)
    }
  }
  return {
    version: 1,
    callKind: callKind as SubagentRunDispatch['callKind'],
    parentSessionId: d.parentSessionId as string,
    parentRunId: d.parentRunId as string,
    parentMessageId: d.parentMessageId as string,
    parentToolCallId: d.parentToolCallId as string | undefined,
    execution,
    ...(isSubagentWriteScope(writeScope) ? { writeScope } : {}),
    topParentSessionId: d.topParentSessionId as string,
    originUserMessageId: d.originUserMessageId as string | undefined,
    sourceChildRunId: d.sourceChildRunId as string | undefined
  }
}

export function isBackgroundSubagentExecution(execution: SubagentRunDispatch['execution'] | undefined): boolean {
  return execution === 'background_read_only' || execution === 'background_write'
}

export function isSubagentWriteScope(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && Array.from(value).every((item: unknown) => typeof item === 'string' && item.trim() !== '')
}

export const SUBAGENT_DELIVERY_BINDING_VERSION = 1

/**
 * 源 run 的投递控制：绑定的父接收位置/接力 run、暂停、失效原因。
 * 它不是第二份 child 执行状态；pending/已处理从源终态与父接收事实派生。
 */
export interface SubagentDeliveryBinding {
  readonly version: 1
  /** 绑定的父侧接收 run 或接力 run；未绑定时缺省。 */
  readonly boundRunId?: string
  readonly boundSessionId?: string
  /** 用户暂停：不进入自动接力，不删除结果。 */
  readonly paused?: boolean
  /** 失效原因（停止/分支失效/删除）；只影响通知资格，不删除 child 结果。 */
  readonly invalidatedReason?: string
  readonly updatedAt: number
}

/**
 * 失败关闭的 deliveryBinding decoder。
 * raw == null → undefined；损坏/未知版本 → throw。
 */
export function decodeSubagentDeliveryBinding(
  raw: unknown
): SubagentDeliveryBinding | undefined {
  if (raw == null) return undefined
  if (typeof raw !== 'object') throw new Error('deliveryBinding: not an object')
  const d = raw as Record<string, unknown>
  if (typeof d.version !== 'number' || d.version !== SUBAGENT_DELIVERY_BINDING_VERSION) {
    throw new Error(`deliveryBinding: unsupported version ${d.version}`)
  }
  if (typeof d.updatedAt !== 'number') {
    throw new Error('deliveryBinding: updatedAt must be a number')
  }
  const strFields = ['boundRunId', 'boundSessionId', 'invalidatedReason'] as const
  for (const key of strFields) {
    const v = d[key]
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.trim() === '')) {
      throw new Error(`deliveryBinding: "${key}" must be a non-empty string if present`)
    }
  }
  if (d.paused !== undefined && d.paused !== null && typeof d.paused !== 'boolean') {
    throw new Error('deliveryBinding: "paused" must be a boolean if present')
  }
  return {
    version: 1,
    boundRunId: (d.boundRunId ?? undefined) as string | undefined,
    boundSessionId: (d.boundSessionId ?? undefined) as string | undefined,
    paused: (d.paused ?? undefined) as boolean | undefined,
    invalidatedReason: (d.invalidatedReason ?? undefined) as string | undefined,
    updatedAt: d.updatedAt
  }
}

/** 通知 id = childRunId + terminalTransitionId 的稳定组合；空输入拒绝。 */
export function deriveSubagentNotificationId(
  childRunId: string,
  terminalTransitionId: string
): string {
  if (typeof childRunId !== 'string' || childRunId.trim() === '') {
    throw new Error('notificationId: childRunId 必须为非空字符串')
  }
  if (typeof terminalTransitionId !== 'string' || terminalTransitionId.trim() === '') {
    throw new Error('notificationId: terminalTransitionId 必须为非空字符串')
  }
  return `ntf_${childRunId}_${terminalTransitionId}`
}

export const SUBAGENT_RELAY_TRIGGER_VERSION = 1

/** 接力预约的冻结批次项：通知身份与正文一经持久不再重算。 */
export interface SubagentRelayTriggerItem {
  readonly notificationId: string
  readonly sourceRunId: string
  readonly content: string
}

/**
 * 空闲自动接力的持久预约：随 queued 父 run 同次提交。
 * 重复接纳复用同一 run（requestId === runId）；预算计数从已持久 trigger 派生。
 */
export interface SubagentRelayTrigger {
  readonly version: 1
  /** 预约 id，与所属 relay run 的 runId 相同。 */
  readonly requestId: string
  /** 接收消息身份：携带冻结 runtime_input 块的内部接力消息 id。 */
  readonly receiveMessageId: string
  /** 发起用户消息 id：接力预算链的归属。 */
  readonly originUserMessageId: string
  /** 入场时的消息锚点（激活叶子），供分支资格对账；无叶子时为 null。 */
  readonly anchorMessageId: string | null
  /** 冻结批次：成员、正文与顺序在首次持久后冻结。 */
  readonly items: readonly SubagentRelayTriggerItem[]
  readonly createdAt: number
}

/**
 * 失败关闭的 relayTrigger decoder。
 * raw == null → undefined；损坏/未知版本 → throw。
 */
export function decodeSubagentRelayTrigger(raw: unknown): SubagentRelayTrigger | undefined {
  if (raw == null) return undefined
  if (typeof raw !== 'object') throw new Error('relayTrigger: not an object')
  const t = raw as Record<string, unknown>
  if (t.version !== SUBAGENT_RELAY_TRIGGER_VERSION) {
    throw new Error(`relayTrigger: unsupported version ${String(t.version)}`)
  }
  for (const key of ['requestId', 'receiveMessageId', 'originUserMessageId'] as const) {
    if (typeof t[key] !== 'string' || (t[key] as string).trim() === '') {
      throw new Error(`relayTrigger: "${key}" must be a non-empty string`)
    }
  }
  if (t.anchorMessageId !== null && typeof t.anchorMessageId !== 'string') {
    throw new Error('relayTrigger: "anchorMessageId" must be a string or null')
  }
  if (!Array.isArray(t.items) || t.items.length === 0) {
    throw new Error('relayTrigger: "items" must be a non-empty array')
  }
  const items: SubagentRelayTriggerItem[] = t.items.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`relayTrigger: item[${index}] is not an object`)
    }
    const it = item as Record<string, unknown>
    for (const key of ['notificationId', 'sourceRunId', 'content'] as const) {
      if (typeof it[key] !== 'string' || (it[key] as string).trim() === '') {
        throw new Error(`relayTrigger: item[${index}]."${key}" must be a non-empty string`)
      }
    }
    return {
      notificationId: it.notificationId as string,
      sourceRunId: it.sourceRunId as string,
      content: it.content as string
    }
  })
  if (typeof t.createdAt !== 'number' || !Number.isFinite(t.createdAt)) {
    throw new Error('relayTrigger: "createdAt" must be a finite number')
  }
  return {
    version: 1,
    requestId: t.requestId as string,
    receiveMessageId: t.receiveMessageId as string,
    originUserMessageId: t.originUserMessageId as string,
    anchorMessageId: (t.anchorMessageId ?? null) as string | null,
    items,
    createdAt: t.createdAt
  }
}

/** 无 dispatch 的旧记录归一化为同步执行。 */
export function resolveDispatchExecution(snapshot: {
  dispatch?: SubagentRunDispatch
}): SubagentRunDispatch['execution'] {
  return snapshot.dispatch?.execution ?? 'sync'
}

/** 允许的状态转换表 */
export const RUN_STATUS_TRANSITIONS: Readonly<Record<RunStatus, ReadonlyArray<RunStatus>>> = {
  queued: ['running', 'cancelling', 'interrupted'],
  running: ['waiting_user', 'retrying', 'cancelling', 'completed', 'failed', 'interrupted'],
  waiting_user: ['running', 'cancelling', 'interrupted'],
  retrying: ['running', 'cancelling', 'failed', 'interrupted'],
  cancelling: ['cancelled', 'failed', 'interrupted'],
  completed: [],
  failed: [],
  cancelled: [],
  interrupted: ['resuming'],
  resuming: ['running', 'cancelling', 'failed', 'interrupted']
}
