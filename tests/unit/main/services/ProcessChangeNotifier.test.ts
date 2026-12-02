import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProcessChangeNotifier } from '../../../../src/main/services/ProcessChangeNotifier'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('ProcessChangeNotifier', () => {
  it('同会话 100ms 内多次变更合并为一次通知', () => {
    const sent: string[] = []
    const notifier = new ProcessChangeNotifier(sessionId => sent.push(sessionId))
    notifier.notify('sess-A')
    notifier.notify('sess-A')
    vi.advanceTimersByTime(99)
    expect(sent).toEqual([])
    vi.advanceTimersByTime(1)
    expect(sent).toEqual(['sess-A'])
    notifier.notify('sess-A')
    vi.advanceTimersByTime(100)
    expect(sent).toEqual(['sess-A', 'sess-A'])
    notifier.dispose()
  })

  it('尾沿合并：窗口内的新变更重置计时，最后一次变更后 100ms 才发', () => {
    const sent: string[] = []
    const notifier = new ProcessChangeNotifier(sessionId => sent.push(sessionId))
    notifier.notify('sess-A')
    vi.advanceTimersByTime(60)
    notifier.notify('sess-A')
    vi.advanceTimersByTime(60)
    expect(sent).toEqual([])
    vi.advanceTimersByTime(40)
    expect(sent).toEqual(['sess-A'])
    notifier.dispose()
  })

  it('不同会话互不合并', () => {
    const sent: string[] = []
    const notifier = new ProcessChangeNotifier(sessionId => sent.push(sessionId))
    notifier.notify('sess-A')
    notifier.notify('sess-B')
    vi.advanceTimersByTime(100)
    expect(sent.sort()).toEqual(['sess-A', 'sess-B'])
    notifier.dispose()
  })

  it('dispose 清空待发通知，退出路径不再广播', () => {
    const sent: string[] = []
    const notifier = new ProcessChangeNotifier(sessionId => sent.push(sessionId))
    notifier.notify('sess-A')
    notifier.dispose()
    vi.advanceTimersByTime(500)
    expect(sent).toEqual([])
  })
})