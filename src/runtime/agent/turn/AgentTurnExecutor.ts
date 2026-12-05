import type { ContentBlock } from '../../model/types'
import type { AgentLoop } from '../AgentLoop'
import type { SubagentProfileSnapshot } from '../../../shared/subagents'
import {
  isTerminalRunStatus,
  type CommitTerminalParams,
  type RunSnapshot,
  type SubagentRunDispatch
} from '../../../shared/run/types'
import type { ToolInvocationRef } from '../../tools/types'
import { RunSnapshotWriteError } from '../../run/RunStore'
import { encodeLocalPersistenceError } from '../../../shared/session/terminalErrorBlocks'
import type { RunCoordinator } from '../../run/RunCoordinator'
import type { RunExecutionRegistry } from '../../run/RunExecutionRegistry'
import {
  formatBudgetExhaustedReason,
  type RunTreeBudgetLimit
} from '../../run/RunTreeBudgetLedger'
import type { RunRequestBudgetGuard } from '../stream/streamTypes'
import type { AgentTurnRoute } from './resolveAgentTurnRoute'
import type { AgentTurnOutcome } from './turnOutcome'

interface RunTerminalPort {
  getSnapshot(runId: string): Pick<RunSnapshot, 'status'> | null
  commitTerminal(params: CommitTerminalParams): void
}

/** start/resume 后的异常只能把仍非终态的 run 收敛为 interrupted。 */
export function interruptAgentTurnAfterFailure(
  coordinator: RunTerminalPort,
  runId: string | null,
  error: unknown
): boolean {
  if (!runId) return false
  const snapshot = coordinator.getSnapshot(runId)
  if (!snapshot || isTerminalRunStatus(snapshot.status)) return false
  coordinator.commitTerminal({
    runId,
    status: 'interrupted',
    reason: error instanceof Error ? error.message : String(error || 'run_setup_failed')
  })
  return true
}

/** AgentTurnOutcome 到 durable terminal 的唯一通用对账。 */
export function reconcileAgentTurnTerminal(
  coordinator: RunTerminalPort,
  runId: string,
  outcome: AgentTurnOutcome
): void {
  const snapshot = coordinator.getSnapshot(runId)
  if (!snapshot) return
  if (
    isTerminalRunStatus(snapshot.status) ||
    snapshot.status === 'waiting_user'
  ) {
    return
  }
  if (outcome.status === 'failed') {
    coordinator.commitTerminal({
      runId,
      status: 'failed',
      reason: outcome.error.message
    })
    return
  }
  if (outcome.status === 'interrupted') {
    coordinator.commitTerminal({ runId, status: 'interrupted', reason: outcome.reason })
    return
  }
  coordinator.commitTerminal({
    runId,
    status:
      outcome.status === 'cancelled' || snapshot.status === 'cancelling'
        ? 'cancelled'
        : 'completed',
    // incomplete 故意落入 completed：轮次确实结束了，incomplete 是轮次级语义
    // （停止策略截断），不扩展 durable run 状态枚举；截断原因单独落字段，
    // 供子代理结果投影层如实报告。cancelled 分支不携带（取消优先于截断）。
    ...(outcome.status === 'incomplete' ? { incompleteReason: outcome.reason } : {})
  })
}

export interface AgentTurnRunRefs {
  runId: string
  resourceOwnerRunId: string
  executionGeneration: number
}

export interface AgentTurnExecutionContext extends AgentTurnRunRefs {
  snapshot: RunSnapshot
}

export interface AgentTurnExecutorInput {
  readonly agentLoop: AgentLoop
  readonly task: string | ContentBlock[]
  readonly route: AgentTurnRoute
  readonly sessionId: string
  readonly workingDirectory: string
  readonly isolation: 'shared' | 'readonly'
  readonly invocationRef?: ToolInvocationRef
  readonly profile?: SubagentProfileSnapshot
  readonly runId?: string
  readonly resourceOwnerRunId?: string
  readonly treeRootRunId?: string
  readonly writeScope?: readonly string[]
  readonly resourceOwnerGeneration?: number
  readonly runRefs?: AgentTurnRunRefs
  readonly userMessageId?: string
  readonly continueFromHistory?: true
  /** 任务文本不同于落盘用户原文时为 true，由 AgentLoop 记入投递事实。 */
  readonly recordDeliveredInput?: boolean
  readonly dispatch?: SubagentRunDispatch
  /** 可选的任务树共享预算上限；仅根 run 传入配置，子代理通过血缘上溯共享同一账本。 */
  readonly budgetLimit?: RunTreeBudgetLimit | null
  readonly onStarted?: (context: AgentTurnExecutionContext) => void
  readonly resolveOutcome?: (
    outcome: AgentTurnOutcome,
    context: AgentTurnExecutionContext
  ) => AgentTurnOutcome | Promise<AgentTurnOutcome>
  readonly afterOutcome?: (
    outcome: AgentTurnOutcome,
    context: AgentTurnExecutionContext
  ) => void | Promise<void>
  readonly onCleanup?: (context: AgentTurnExecutionContext) => void | Promise<void>
  /** 句柄注销后触发；自身抛错只吞 console.error，不影响 settled/注销。 */
  readonly onUnregistered?: (context: AgentTurnExecutionContext) => void | Promise<void>
}

export interface AgentTurnExecutorResult extends AgentTurnExecutionContext {
  outcome: AgentTurnOutcome
}

/**
 * 普通 turn 与 delegated turn 共用的 run 执行生命周期。
 * 它不决定 profile、消息持久化、事件展示或子代理产品语义。
 */
export class AgentTurnExecutor {
  constructor(
    private readonly runCoordinator: RunCoordinator,
    private readonly executionRegistry: RunExecutionRegistry
  ) {}

  async execute(input: AgentTurnExecutorInput): Promise<AgentTurnExecutorResult> {
    let context: AgentTurnExecutionContext | null = null
    let resolveSettled = (): void => {}
    let registered = false
    let startedRunId: string | null = null

    try {
      const snapshot = this.runCoordinator.startRun({
        kind: 'agent',
        workspaceId: input.workingDirectory,
        sessionId: input.sessionId,
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.dispatch ? { dispatch: input.dispatch } : {})
      })
      if (
        snapshot.sessionId !== input.sessionId ||
        snapshot.workspaceId !== input.workingDirectory
      ) {
        throw new Error(`run ${snapshot.runId} 的 session/workspace identity 冲突`)
      }
      if (isTerminalRunStatus(snapshot.status)) {
        throw new Error(`run ${snapshot.runId} 已进入终态 ${snapshot.status}`)
      }

      startedRunId = snapshot.runId
      const resourceOwnerRunId = input.resourceOwnerRunId ?? snapshot.runId
      const executionGeneration = Math.max(
        Date.now(),
        (snapshot.executionGeneration ?? 0) + 1
      )
      context = {
        snapshot,
        runId: snapshot.runId,
        resourceOwnerRunId,
        executionGeneration
      }
      if (input.runRefs) {
        input.runRefs.runId = context.runId
        input.runRefs.resourceOwnerRunId = context.resourceOwnerRunId
        input.runRefs.executionGeneration = context.executionGeneration
      }

      input.agentLoop.setExecutionIdentity({
        runId: context.runId,
        resourceOwnerRunId: context.resourceOwnerRunId,
        ...(input.treeRootRunId ? { treeRootRunId: input.treeRootRunId } : {}),
        ...(input.writeScope ? { writeScope: input.writeScope } : {})
      })
      if (input.budgetLimit) {
        this.runCoordinator.configureRunTreeBudget(context.runId, input.budgetLimit)
      }
      const budgetGuard: RunRequestBudgetGuard = {
        reserve: ({ runId, requestId, estimatedTokens, steps }) => {
          const targetRunId = runId || context!.runId
          const result = this.runCoordinator.reserveRunBudget(targetRunId, {
            requestId,
            estimatedTokens,
            steps
          })
          if (!result.allowed) {
            return {
              allowed: false,
              reason: formatBudgetExhaustedReason(result.reason, result.snapshot)
            }
          }
          return { allowed: true }
        },
        settle: ({ runId, requestId, actualTokens, steps }) => {
          this.runCoordinator.settleRunBudget(runId || context!.runId, requestId, {
            actualTokens,
            steps
          })
        },
        release: ({ runId, requestId }) => {
          this.runCoordinator.releaseRunBudget(runId || context!.runId, requestId)
        }
      }
      input.agentLoop.setRequestBudgetGuard(budgetGuard)
      input.agentLoop.setExecutionFence(() => {
        if (
          !this.runCoordinator.isExecutionCurrent(
            context!.runId,
            context!.executionGeneration
          )
        ) {
          return false
        }
        if (context!.resourceOwnerRunId === context!.runId) return true
        return (
          input.resourceOwnerGeneration !== undefined &&
          this.runCoordinator.isExecutionCurrent(
            context!.resourceOwnerRunId,
            input.resourceOwnerGeneration
          )
        )
      })

      const settled = new Promise<void>((resolve) => {
        resolveSettled = resolve
      })
      this.executionRegistry.register({
        runId: context.runId,
        generation: context.executionGeneration,
        kind: snapshot.kind,
        abort: () => input.agentLoop.cancel(),
        settled
      })
      registered = true
      this.runCoordinator.bindExecutionGeneration(
        context.runId,
        context.executionGeneration
      )
      input.onStarted?.(context)
      if (this.runCoordinator.getSnapshot(context.runId)?.status !== 'running') {
        this.runCoordinator.markRunning(context.runId)
      }

      const rawOutcome = await input.agentLoop.sendMessage(input.task, input.route, {
        userMessageId: input.userMessageId,
        ...(input.continueFromHistory ? { continueFromHistory: true } : {}),
        ...(input.recordDeliveredInput ? { recordDeliveredInput: true } : {})
      })
      const outcome = input.resolveOutcome
        ? await input.resolveOutcome(rawOutcome, context)
        : rawOutcome
      await input.afterOutcome?.(outcome, context)

      try {
        reconcileAgentTurnTerminal(this.runCoordinator, context.runId, outcome)
      } catch (error) {
        console.error('[AgentTurnExecutor] terminal 提交失败:', error)
      }
      return { ...context, outcome }
    } catch (error) {
      const normalizedError =
        error instanceof RunSnapshotWriteError
          ? new Error(encodeLocalPersistenceError(error))
          : error
      try {
        interruptAgentTurnAfterFailure(this.runCoordinator, startedRunId, normalizedError)
      } catch (terminalError) {
        console.error('[AgentTurnExecutor] 异常收敛提交失败:', terminalError)
      }
      throw normalizedError
    } finally {
      // 收尾完成前不得 settled/注销：Registry 以句柄存在表达「尚未完整收尾」，
      // live drain 见到空 Registry 即代表终态已提交、资源已释放、结果可安全读取；
      // 先到的 terminal snapshot 不构成收尾完成。onCleanup 抛错也必须照常 settled
      // 并继续 onUnregistered，避免 grace 后句柄永久滞留或唤醒丢失。
      try {
        if (context) await input.onCleanup?.(context)
      } catch (error) {
        console.error('[AgentTurnExecutor] onCleanup 回调失败:', error)
      } finally {
        resolveSettled()
        if (registered && context) {
          this.executionRegistry.unregister(
            context.runId,
            context.executionGeneration
          )
        }
        // 句柄注销后才触发：投递协调器需要看见 isRunExecutionActive=false
        try {
          if (context) await input.onUnregistered?.(context)
        } catch (error) {
          console.error('[AgentTurnExecutor] onUnregistered 回调失败:', error)
        }
      }
    }
  }
}
