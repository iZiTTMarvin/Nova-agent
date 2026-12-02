import { SubagentScheduler } from '../../runtime/subagents'
import { BATCH_MAX_ITEMS } from '../../shared/subagents'

let scheduler: SubagentScheduler | null = null

/** 进程级唯一 scheduler；所有普通 task 与 Workflow consumer 共享同一组 permit。 */
export function getSubagentScheduler(): SubagentScheduler {
  if (!scheduler) {
    scheduler = new SubagentScheduler({
      globalLimit: BATCH_MAX_ITEMS,
      // 整批子项在派发前已被持久接纳，名额必须容得下一整批；
      // 否则最后一项会排在自己的兄弟项后面直到 wait_timeout，与「已接纳」矛盾。
      perRootLimit: BATCH_MAX_ITEMS,
      maxQueued: 16,
      waitTimeoutMs: 30_000
    })
  }
  return scheduler
}

export function resetSubagentSchedulerForTests(): void {
  scheduler = null
}
