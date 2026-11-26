// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSessionNetChanges } from '../../../src/renderer/features/session-status/useSessionNetChanges'
import { resetChatStoreForTests, useChatStore } from '../../../src/renderer/stores/useChatStore'
import type { ExtendedMessage } from '../../../src/renderer/stores/types'
import type { SessionMessageDiffsState } from '../../../src/shared/diff'
import { act, renderDom } from './renderDom'

const invoke = vi.fn()

function message(id: string, sessionId = 'sess_1'): ExtendedMessage {
  return { id, sessionId, role: 'assistant', content: '', timestamp: 1, _revision: 1 }
}

const entry = { filePath: 'a.ts', status: 'modified' as const, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, content: '-a\n+b' }] }

function netState(overrides?: Partial<SessionMessageDiffsState>): SessionMessageDiffsState {
  return { diffs: [entry], reviews: {}, skippedFiles: [], messageIdByFile: { 'a.ts': 'm1' }, ...overrides }
}

function Harness({ sessionId, active }: { sessionId: string; active: boolean }) {
  const view = useSessionNetChanges(sessionId, active)
  return (
    <div
      data-testid="net"
      data-status={view.status}
      data-files={view.fileCount}
      data-added={view.added}
      data-removed={view.removed}
      data-skipped={view.skippedCount}
      data-anchor={view.anchorMessageId ?? ''}
    />
  )
}

function read(container: HTMLElement) {
  const el = container.querySelector('[data-testid="net"]')!
  return {
    status: el.getAttribute('data-status'),
    files: Number(el.getAttribute('data-files')),
    added: Number(el.getAttribute('data-added')),
    removed: Number(el.getAttribute('data-removed')),
    skipped: Number(el.getAttribute('data-skipped')),
    anchor: el.getAttribute('data-anchor')
  }
}

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms)
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  resetChatStoreForTests()
  useChatStore.setState({ currentSessionId: 'sess_1' })
  invoke.mockImplementation(async (channel: string) => channel === 'get-session-diffs' ? netState() : undefined)
  Object.assign(window, { api: { invoke, on: vi.fn(() => () => {}) } })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('useSessionNetChanges', () => {
  it('同一文件两轮被改只按会话净差异计一次，不逐轮相加', async () => {
    useChatStore.setState({
      messages: [message('m1'), message('m2')],
      messageDiffs: {
        m1: { diffs: [entry], reviews: {} },
        m2: { diffs: [entry], reviews: {} }
      }
    })
    const view = renderDom(<Harness sessionId="sess_1" active />)
    await advance(300)
    expect(read(view.container)).toMatchObject({ status: 'ready', files: 1, added: 1, removed: 1, anchor: 'm2' })
    view.unmount()
  })

  it('active 为假时不请求；由假变真才发起', async () => {
    const view = renderDom(<Harness sessionId="sess_1" active={false} />)
    await advance(600)
    expect(invoke.mock.calls.filter(([channel]) => channel === 'get-session-diffs')).toHaveLength(0)
    expect(read(view.container).status).toBe('idle')
    view.render(<Harness sessionId="sess_1" active />)
    await advance(300)
    expect(invoke.mock.calls.filter(([channel]) => channel === 'get-session-diffs')).toHaveLength(1)
    expect(read(view.container).status).toBe('ready')
    view.unmount()
  })

  it('首次加载中不产出数字；错误时无数字且下次触发自动重试', async () => {
    let rejectFirst: ((reason: Error) => void) | null = null
    let fail = true
    invoke.mockImplementation((channel: string) => {
      if (channel !== 'get-session-diffs') return Promise.resolve(undefined)
      if (fail) return new Promise<SessionMessageDiffsState>((_, reject) => { rejectFirst = reject })
      return Promise.resolve(netState())
    })
    const view = renderDom(<Harness sessionId="sess_1" active />)
    await advance(300)
    expect(read(view.container)).toMatchObject({ status: 'loading', files: 0, added: 0, removed: 0 })
    await act(async () => {
      rejectFirst!(new Error('读取失败'))
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    })
    expect(read(view.container)).toMatchObject({ status: 'error', files: 0, added: 0, removed: 0 })
    fail = false
    act(() => useChatStore.setState({ messages: [message('m1')], messageDiffs: { m1: { diffs: [entry], reviews: {} } } }))
    await advance(300)
    expect(read(view.container)).toMatchObject({ status: 'ready', files: 1, added: 1, removed: 1 })
    view.unmount()
  })

  it('会话切换丢弃在途过期响应并重置为 idle', async () => {
    const resolves: Array<(value: SessionMessageDiffsState) => void> = []
    invoke.mockImplementation((channel: string) => channel === 'get-session-diffs'
      ? new Promise<SessionMessageDiffsState>(done => resolves.push(done))
      : Promise.resolve(undefined))
    const view = renderDom(<Harness sessionId="sess_1" active />)
    await advance(300)
    expect(resolves).toHaveLength(1)
    view.render(<Harness sessionId="sess_2" active />)
    expect(read(view.container).status).toBe('idle')
    await advance(300)
    expect(resolves).toHaveLength(2)
    await act(async () => {
      resolves[1](netState({ messageIdByFile: { 'b.ts': 'm9' }, diffs: [{ ...entry, filePath: 'b.ts' }] }))
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    })
    await act(async () => {
      resolves[0](netState())
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    })
    expect(read(view.container)).toMatchObject({ status: 'ready', files: 1, anchor: 'm9' })
    view.unmount()
  })

  it('快速连续触发保持单在途：在途期间的新触发等落定后补发一次', async () => {
    const resolves: Array<(value: SessionMessageDiffsState) => void> = []
    let inFlight = 0
    let maxInFlight = 0
    invoke.mockImplementation((channel: string) => {
      if (channel !== 'get-session-diffs') return Promise.resolve(undefined)
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      return new Promise<SessionMessageDiffsState>(done => resolves.push(() => {
        inFlight -= 1
        done(netState())
      }))
    })
    const view = renderDom(<Harness sessionId="sess_1" active />)
    await advance(300)
    expect(resolves).toHaveLength(1)
    act(() => useChatStore.setState({ messages: [message('m1')], messageDiffs: { m1: { diffs: [entry], reviews: {} } } }))
    await advance(300)
    expect(resolves).toHaveLength(1)
    await act(async () => {
      resolves[0](netState())
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    })
    expect(resolves).toHaveLength(2)
    await act(async () => {
      resolves[1](netState())
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    })
    expect(maxInFlight).toBe(1)
    expect(read(view.container).status).toBe('ready')

    // 请求在途期间收起总览，即使期间签名变化也不再补发
    act(() => useChatStore.setState({ messages: [message('m1'), message('m2')], messageDiffs: { m1: { diffs: [entry], reviews: {} }, m2: { diffs: [entry], reviews: {} } } }))
    await advance(300)
    expect(resolves).toHaveLength(3)
    act(() => useChatStore.setState({ messages: [message('m1'), message('m2'), message('m3')], messageDiffs: { m1: { diffs: [entry], reviews: {} }, m2: { diffs: [entry], reviews: {} }, m3: { diffs: [entry], reviews: {} } } }))
    await advance(300)
    view.render(<Harness sessionId="sess_1" active={false} />)
    await act(async () => {
      resolves[2](netState())
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    })
    expect(resolves).toHaveLength(3)
    view.unmount()
  })

  it('没有轮次时锚点取 messageIdByFile 的最后一个值；都没有则为空', async () => {
    invoke.mockImplementation(async (channel: string) => channel === 'get-session-diffs'
      ? netState({ messageIdByFile: { 'a.ts': 'm1', 'b.ts': 'm2' } })
      : undefined)
    const view = renderDom(<Harness sessionId="sess_1" active />)
    await advance(300)
    expect(read(view.container).anchor).toBe('m2')
    invoke.mockImplementation(async (channel: string) => channel === 'get-session-diffs'
      ? netState({ diffs: [], messageIdByFile: {} })
      : undefined)
    view.render(<Harness sessionId="sess_1" active={false} />)
    view.render(<Harness sessionId="sess_1" active />)
    await advance(300)
    expect(read(view.container)).toMatchObject({ status: 'ready', files: 0, anchor: '' })
    view.unmount()
  })
})