import { describe, expect, it } from 'vitest'
import { encodeModelFailureError, type ModelFailureKind } from '../../../../src/shared/model/failureKinds'
import { canResumeSession, selectLatestEffectiveRunOnActiveBranch } from '../../../../src/shared/run/canResume'
import type { RunSnapshot } from '../../../../src/shared/run/types'

function run(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: 'current', sessionId: 'session', workspaceId: '/workspace', messageId: 'a',
    kind: 'agent', status: 'completed', pendingInteractions: [], currentAttempt: null,
    progress: null, sequence: 1, createdAt: 1, updatedAt: 1, lastHeartbeatAt: 1,
    ...overrides
  }
}

function canResume(latest: RunSnapshot, overrides: Partial<Parameters<typeof canResumeSession>[0]> = {}) {
  return canResumeSession({
    sessionMode: 'default',
    latestEffectiveRunOnActiveBranch: latest,
    hasUndeliveredCompletedSubagents: false,
    hasPendingGoalConfirmation: false,
    ...overrides
  })
}

describe('会话续跑资格', () => {
  it.each([
    ['network', true], ['rate_limit', true], ['timeout', true], ['provider_unavailable', true],
    ['auth', false], ['provider_billing', false]
  ] satisfies [ModelFailureKind, boolean][])('按模型失败分类 %s 判断', (kind, expected) => {
    expect(canResume(run({ status: 'failed', terminalReason: encodeModelFailureError(kind, 'fault') }))).toBe(expected)
  })

  it('停止、中断、截断和剩余交付都可继续，学习与待确认交互优先阻断', () => {
    expect(canResume(run({ status: 'cancelled' }))).toBe(true)
    expect(canResume(run({ status: 'interrupted' }))).toBe(true)
    expect(canResume(run({ incompleteReason: 'max_rounds' }))).toBe(true)
    expect(canResume(run())).toBe(false)
    expect(canResume(run(), { hasUndeliveredCompletedSubagents: true })).toBe(true)
    expect(canResume(run({ status: 'interrupted' }), { sessionMode: 'learn' })).toBe(false)
    expect(canResume(run(), { hasUndeliveredCompletedSubagents: true, hasPendingGoalConfirmation: true })).toBe(false)
    const pending: RunSnapshot['pendingInteractions'][number] = {
      interactionId: 'permission', type: 'permission', status: 'pending',
      runId: 'current', sessionId: 'session', messageId: 'a', version: 1,
      payload: {}, createdAt: 1
    }
    expect(canResume(run({ status: 'interrupted', pendingInteractions: [pending] }))).toBe(false)
  })

  it('只在激活分支选择最新执行过的轮次', () => {
    const queued = run({
      status: 'queued', runId: 'relay', messageId: 'relay-input', createdAt: 3,
      relayTrigger: {
        version: 1, requestId: 'relay', receiveMessageId: 'relay-input', originUserMessageId: 'user',
        anchorMessageId: 'a', items: [], createdAt: 3
      }
    })
    const previous = run({ status: 'interrupted' })
    const sibling = run({ runId: 'sibling', messageId: 'b', createdAt: 2 })
    const runs = [queued, sibling, previous]
    expect(selectLatestEffectiveRunOnActiveBranch(runs, new Set(['a', 'relay-input']))).toBe(previous)
    expect(selectLatestEffectiveRunOnActiveBranch(runs, new Set(['b']))).toBe(sibling)
  })
})
