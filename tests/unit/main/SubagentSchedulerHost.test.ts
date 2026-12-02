/**
 * 装配后的子代理名额必须与批次上限一致：整批已接纳项不能互相排队到超时。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { getSubagentScheduler, resetSubagentSchedulerForTests } from '../../../src/main/services/SubagentSchedulerHost'
import { BATCH_MAX_ITEMS } from '../../../src/shared/subagents'

afterEach(() => {
  resetSubagentSchedulerForTests()
})

describe('SubagentSchedulerHost 名额与批次上限', () => {
  it('一整批同一根的子项全部立即拿到名额，不进入排队', async () => {
    const scheduler = getSubagentScheduler()
    const permits = []
    for (let i = 0; i < BATCH_MAX_ITEMS; i++) {
      const result = await scheduler.acquire({
        runId: `run_batch_${i}`,
        capacityKey: 'root_batch',
        requestKey: `req_${i}`,
        wait: true
      })
      expect(result.ok).toBe(true)
      if (result.ok) permits.push(result.permit)
    }
    expect(scheduler.snapshot().queued).toBe(0)
    expect(scheduler.snapshot().activeGlobal).toBe(BATCH_MAX_ITEMS)
    for (const permit of permits) permit.release()
  })

  it('超出整批的请求仍按立即拒绝语义处理，不静默排队', async () => {
    const scheduler = getSubagentScheduler()
    for (let i = 0; i < BATCH_MAX_ITEMS; i++) {
      const result = await scheduler.acquire({
        runId: `run_full_${i}`,
        capacityKey: 'root_full',
        requestKey: `req_full_${i}`
      })
      expect(result.ok).toBe(true)
    }
    const overflow = await scheduler.acquire({
      runId: 'run_overflow',
      capacityKey: 'root_full',
      requestKey: 'req_overflow'
    })
    expect(overflow.ok).toBe(false)
    if (!overflow.ok) expect(overflow.code).toMatch(/_limit$/)
    expect(scheduler.snapshot().queued).toBe(0)
  })
})