import type { RunRequestBudgetGuard } from './streamTypes'

/** 连续协议重试共用一个流，每次实际发送仍各占一笔请求预算。 */
export function createModelRequestBudget(
  guard: RunRequestBudgetGuard,
  input: Parameters<RunRequestBudgetGuard['reserve']>[0]
) {
  let requestId: string | undefined
  let dispatched = false
  let dispatchIndex = 0

  const reserve = (): string | undefined => {
    const id = dispatchIndex === 0 ? input.requestId : `${input.requestId}:${dispatchIndex}`
    const permit = guard.reserve({ ...input, requestId: id })
    if (!permit.allowed) return permit.reason
    requestId = id
    return undefined
  }

  const finish = (actualTokens?: number): void => {
    if (requestId === undefined) return
    const attempt = { runId: input.runId, requestId }
    requestId = undefined
    if (dispatched || actualTokens !== undefined) {
      guard.settle({ ...attempt, actualTokens: actualTokens ?? input.estimatedTokens ?? 0 })
    } else {
      guard.release(attempt)
    }
    dispatched = false
  }

  const beforeDispatch = (): string | undefined => {
    if (dispatched) {
      // 兼容协议的流内重试只发生在上一次请求已被拒绝后。
      finish(0)
      dispatchIndex += 1
      const error = reserve()
      if (error) return error
    }
    dispatched = true
    return undefined
  }

  return { reserve, beforeDispatch, finish }
}
