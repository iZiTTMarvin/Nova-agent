import type { AgentLoop } from '../../../runtime/agent'
import type { SubagentDeliveryCoordinator } from '../../../runtime/subagents'
import { persistRuntimeInputFact } from '../events'
import { isRetryableRunFailure } from '../../../shared/run/canResume'
import { RuntimeInputHub } from '../../../runtime/agent/turn/RuntimeInputHub'
import { getSessionInputQueue } from '../../services/SessionInputQueueHost'
import { getRunCoordinator } from '../../services/RunCoordinatorHost'
import { flushMainDeltaCoalescer } from '../events/mainDeltaCoalescer'
import type { RunSnapshot } from '../../../shared/run/types'
import type { RuntimeInputBlock } from '../../../shared/session/types'
import type { SubagentLifecycleCoordinator } from '../../../runtime/subagents'

type RecoveryInput = Extract<RuntimeInputBlock, { entryId: string }>
type Children = ReturnType<SubagentLifecycleCoordinator['listRecoverableChildrenForParent']>

export function buildRecoveryInputs(
  run: RunSnapshot | null,
  children: Children,
  continuing: boolean
): RecoveryInput[] {
  const inputs: RecoveryInput[] = []
  const add = (inputKind: RecoveryInput['inputKind'], content: string): void => {
    inputs.push({
      type: 'runtime_input',
      version: 2,
      inputKind,
      entryId: `${inputKind}:${run?.runId ?? 'initial'}`,
      afterStep: -1,
      order: inputs.length,
      content
    })
  }
  if (run) {
    const committed = (run.toolCommits ?? []).filter(tool => tool.phase === 'committed')
    const uncertain = (run.toolCommits ?? []).filter(tool =>
      !tool.idempotent && (tool.phase === 'prepared' || tool.phase === 'executing'))
    const state = run.status === 'cancelled'
      ? '用户主动停止上一轮。运行中的命令或工具可能只执行了一部分。'
      : run.status === 'interrupted'
        ? '上一轮因应用退出而中断。'
        : isRetryableRunFailure(run)
          ? '上一轮因临时模型服务故障中断。'
          : continuing && run.incompleteReason
            ? '上一轮达到执行限制，工作尚未完成。'
            : null
    if (state) {
      add('turn_aborted', [
        '<turn_aborted>',
        state,
        `已提交工具 ${committed.length} 项。已确认的副作用不可重复执行。`,
        `禁止自动重放的未确认非幂等工具：${uncertain.map(tool => tool.toolName).join('、') || '无'}。`,
        '先核查当前状态，再继续未完成的工作。',
        '</turn_aborted>'
      ].join('\n'))
    }
  }

  const groups = [
    {
      children: children.resumeSuggested,
      instruction: '建议原地恢复。仍需完成的子任务使用 task_followup(child_session_id, resume_run_id)，避免重新派遣。'
    },
    {
      children: children.informOnly,
      instruction: '仅告知。以下早先轮次的任务被用户一并停止。只有当前目标仍需要时，才通过 task_followup 原地恢复。'
    }
  ].filter(group => group.children.length > 0)
  if (groups.length) {
    add('interrupted_subagents', [
      '<interrupted_subagents>',
      ...groups.map(group => [group.instruction, ...group.children.map(child => JSON.stringify(child))].join('\n')),
      '</interrupted_subagents>'
    ].join('\n'))
  }
  return inputs
}

export function attachTurnInputReceiver(
  loop: AgentLoop,
  inputs: readonly RuntimeInputBlock[],
  delivery: SubagentDeliveryCoordinator,
  context: Omit<Parameters<typeof persistRuntimeInputFact>[1], 'runId' | 'executionGeneration'> & {
    sessionId: string
    getRunRefs: () => { runId: string; executionGeneration: number }
  },
  resolveImageUrl?: (url: string) => string
): void {
  if (inputs.some(input => input.inputKind === 'interrupted_subagents')) {
    loop.requireToolsForTurn(['task_followup'])
  }
  const { sessionId, getRunRefs, ...eventContext } = context
  const persist = (messageId: string, input: RuntimeInputBlock) => {
    const refs = getRunRefs()
    const receipt = persistRuntimeInputFact({ messageId, input }, { ...eventContext, ...refs })
    if (receipt.status === 'committed' && input.inputKind === 'user_steering') {
      if (input.actor === 'user') {
        const run = getRunCoordinator().getSnapshot(refs.runId)
        if (run?.dispatch?.parentSessionId) {
          delivery.noteUserSteerAccepted({
            parentSessionId: run.dispatch.parentSessionId,
            childSessionId: sessionId,
            childRunId: refs.runId,
            submissionId: input.submissionId,
            content: input.content
          })
        }
      }
      const window = context.getMainWindow()
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        try {
          flushMainDeltaCoalescer(window)
          window.webContents.send('agent:user-steering', { messageId, sessionId, block: input })
        } catch (error) {
          console.error('[RuntimeInput] 广播已接纳的引导失败:', error)
        }
      }
    }
    return receipt
  }
  const receiver = delivery.createActiveTurnReceiver({
    sessionId,
    runId: () => getRunRefs().runId,
    persistence: { persist }
  })
  loop.setRuntimeInputReceiver(new RuntimeInputHub(getSessionInputQueue()).createReceiver({
    sessionId,
    isExecutionCurrent: () => {
      const { runId, executionGeneration } = getRunRefs()
      const coord = getRunCoordinator()
      return coord.isExecutionCurrent(runId, executionGeneration) && coord.getSnapshot(runId)?.status !== 'cancelling'
    },
    persistence: {
      persist,
      nextOrder: ({ messageId, afterStep }) => {
        const draft = getRunCoordinator().getSnapshot(getRunRefs().runId)?.turnDraft
        if (draft?.messageId !== messageId) return 0
        return draft.blocks.reduce((order, block) => block.type === 'runtime_input' && block.afterStep === afterStep
          ? Math.max(order, block.order + 1) : order, 0)
      }
    },
    sources: { recovery: inputs, notifications: receiver.receive },
    resolveImageUrl
  }))
}
