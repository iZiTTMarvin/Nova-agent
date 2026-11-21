import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  pendingAskQuestions,
  dismissPendingAskQuestionsForRun,
  type PendingAskQuestionEntry
} from '../../../src/main/agent/interaction/askQuestionWaiters'
import { EventBus } from '../../../src/runtime/agent/EventBus'

function makeEntry(sessionId: string, runId: string): {
  entry: PendingAskQuestionEntry
  resolved: Promise<AskQuestionAnswer[]>
} {
  let resolve!: (a: AskQuestionAnswer[]) => void
  const resolved = new Promise<AskQuestionAnswer[]>((r) => {
    resolve = r
  })
  return {
    entry: { sessionId, runId, executionGeneration: 1, resolve, eventBus: new EventBus() },
    resolved
  }
}

type AskQuestionAnswer = unknown[]

describe('askQuestion 按 run 释放', () => {
  beforeEach(() => {
    pendingAskQuestions.clear()
  })
  afterEach(() => {
    pendingAskQuestions.clear()
  })

  it('按 run dismiss 只清该 run 的挂起提问', async () => {
    const a = makeEntry('sessionA', 'runA')
    const b = makeEntry('sessionA', 'runB')
    pendingAskQuestions.set('reqA', a.entry)
    pendingAskQuestions.set('reqB', b.entry)

    dismissPendingAskQuestionsForRun('runA')
    expect(pendingAskQuestions.has('reqA')).toBe(false)
    expect(pendingAskQuestions.has('reqB')).toBe(true)
    const aResult = await a.resolved
    expect(aResult).toEqual([])
  })

})
