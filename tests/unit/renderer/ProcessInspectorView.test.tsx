// @vitest-environment jsdom
import React, { Profiler } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProcessLogView, ProcessSummary } from '../../../src/shared/process'
import { ProcessInspectorView } from '../../../src/renderer/features/background-tasks/ProcessInspectorView'
import { useBackgroundTaskStore } from '../../../src/renderer/features/background-tasks/useBackgroundTaskStore'
import { resetLayoutStoreForTests, useLayoutStore } from '../../../src/renderer/stores/useLayoutStore'
import { useWorkspaceStore } from '../../../src/renderer/stores/useWorkspaceStore'
import { act, renderDom, waitFor } from './renderDom'

const invoke = vi.fn()
const handlers = new Map<string, (data: unknown) => void>()
const on = vi.fn((channel: string, callback: (data: unknown) => void) => {
  handlers.set(channel, callback)
  return () => { handlers.delete(channel) }
})

const summary: ProcessSummary = {
  ref: 'psn_a',
  command: 'node -e "setInterval(() => console.log(\'tick\'), 300)"\necho second-line',
  state: 'running',
  exitCode: null,
  stoppedByUser: false,
  destructive: false,
  startedAt: 1_000,
  endedAt: null
}

function logView(overrides: Partial<ProcessLogView> = {}): ProcessLogView {
  return { state: 'running', exitCode: null, stoppedByUser: false, text: 'tick\ntick\n', endOffset: 10, droppedEarly: false, released: false, ...overrides }
}

let peek: ProcessLogView | Error = logView()
function click(element: Element) { act(() => element.dispatchEvent(new MouseEvent('click', { bubbles: true }))) }
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }) }
function button(container: HTMLElement, text: string) {
  const result = [...container.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent === text)
  if (!result) throw new Error(`按钮不存在：${text}`)
  return result
}

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  resetLayoutStoreForTests()
  useWorkspaceStore.setState({ currentSessionId: 'sess_1' })
  useBackgroundTaskStore.setState({ bySession: { sess_1: [summary] } })
  peek = logView()
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'process:peek') {
      if (peek instanceof Error) throw peek
      return peek
    }
    if (channel === 'process:list') return useBackgroundTaskStore.getState().bySession.sess_1 ?? []
    return undefined
  })
  Object.assign(window, { api: { invoke, on } })
  act(() => useLayoutStore.getState().openProcess({ sessionId: 'sess_1', ref: 'psn_a' }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('后台任务详情面', () => {
  it('openProcess 记录返回态，closeInspector 恢复原表面与开合', () => {
    resetLayoutStoreForTests()
    act(() => useLayoutStore.getState().openFiles())
    act(() => useLayoutStore.getState().openProcess({ sessionId: 'sess_1', ref: 'psn_a' }))
    expect(useLayoutStore.getState().inspectorSurface).toBe('process')
    act(() => useLayoutStore.getState().closeInspector())
    const restored = useLayoutStore.getState()
    expect(restored.inspectorSurface).toBe('standard')
    expect(restored.inspectorTab).toBe('files')
    expect(restored.inspectorOpen).toBe(true)
    expect(restored.processTarget).toBeNull()

    resetLayoutStoreForTests()
    act(() => useLayoutStore.getState().openProcess({ sessionId: 'sess_1', ref: 'psn_a' }))
    act(() => useLayoutStore.getState().closeInspector())
    expect(useLayoutStore.getState().inspectorOpen).toBe(false)
  })

  it('运行中详情：命令首行折叠空白、完整命令在 title，副行显示已运行时长，日志可选中', async () => {
    const view = renderDom(<ProcessInspectorView />)
    await waitFor(() => view.container.querySelector('.process-inspector__log')?.textContent === 'tick\ntick\n')
    const command = view.container.querySelector('.process-inspector__command')!
    expect(command.textContent).toBe('node -e "setInterval(() => console.log(\'tick\'), 300)"')
    expect(command.getAttribute('title')).toBe(summary.command)
    expect(view.container.querySelector('.process-inspector__subline')!.textContent).toContain('运行中 · 已运行')
    const log = view.container.querySelector('.process-inspector__log')!
    expect(log.getAttribute('role')).toBe('log')
    expect(log.hasAttribute('aria-live')).toBe(false)
    expect(log.textContent).toBe('tick\ntick\n')
    expect(invoke).toHaveBeenCalledWith('process:peek', { sessionId: 'sess_1', ref: 'psn_a' })
    view.unmount()
  })

  it('副行与符号：用户终止按已停止（即使退出码非 0），自然退出按退出码', async () => {
    peek = logView({ state: 'exited', exitCode: 1, stoppedByUser: true })
    useBackgroundTaskStore.setState({ bySession: { sess_1: [{ ...summary, state: 'exited', exitCode: 1, stoppedByUser: true, endedAt: 5_000 }] } })
    const view = renderDom(<ProcessInspectorView />)
    await waitFor(() => view.container.querySelector('.process-inspector__subline')?.textContent?.includes('已停止 · 用时'))
    expect(view.container.querySelectorAll('.process-symbol--stopped')).toHaveLength(1)
    view.unmount()

    peek = logView({ state: 'exited', exitCode: 2 })
    useBackgroundTaskStore.setState({ bySession: { sess_1: [{ ...summary, state: 'exited', exitCode: 2, endedAt: 5_000 }] } })
    const second = renderDom(<ProcessInspectorView />)
    await waitFor(() => second.container.querySelector('.process-inspector__subline')?.textContent?.includes('已退出,退出码 2'))
    expect(second.container.querySelectorAll('.process-symbol--error')).toHaveLength(1)
    second.unmount()
  })

  it('endOffset 与 state 未变时不产生新提交；变化后立即刷新', async () => {
    peek = logView({ state: 'exited', exitCode: 0 })
    useBackgroundTaskStore.setState({ bySession: { sess_1: [{ ...summary, state: 'exited', exitCode: 0, endedAt: 5_000 }] } })
    const commits: string[] = []
    const view = renderDom(
      <Profiler id="process" onRender={(_id, phase) => { commits.push(phase) }}>
        <ProcessInspectorView />
      </Profiler>
    )
    await waitFor(() => view.container.querySelector('.process-inspector__log')?.textContent === 'tick\ntick\n')
    const before = commits.length
    await act(async () => { handlers.get('process:changed')?.({ sessionId: 'sess_1' }) })
    await flush()
    expect(commits.length).toBe(before)

    peek = logView({ state: 'exited', exitCode: 0, text: 'tick\ntick\ndone\n', endOffset: 15 })
    await act(async () => { handlers.get('process:changed')?.({ sessionId: 'sess_1' }) })
    await flush()
    expect(view.container.querySelector('.process-inspector__log')!.textContent).toBe('tick\ntick\ndone\n')

    // endOffset 与 state 不变但输出已释放时，仍应刷新为已释放提示
    peek = logView({ state: 'exited', exitCode: 0, text: '', endOffset: 15, released: true })
    await act(async () => { handlers.get('process:changed')?.({ sessionId: 'sess_1' }) })
    await flush()
    expect(view.container.textContent).toContain('该进程已退出,输出已由主代理读取,界面不再保留')
    view.unmount()
  })

  it('四种提示：更早省略 / 已释放 / 暂无输出 / 记录不存在', async () => {
    peek = logView({ droppedEarly: true })
    const dropped = renderDom(<ProcessInspectorView />)
    await waitFor(() => dropped.container.textContent!.includes('仅显示最近输出,更早内容已省略'))
    dropped.unmount()

    peek = logView({ state: 'exited', exitCode: 0, text: '', released: true })
    const released = renderDom(<ProcessInspectorView />)
    await waitFor(() => released.container.textContent!.includes('该进程已退出,输出已由主代理读取,界面不再保留'))
    released.unmount()

    peek = logView({ text: '' })
    const empty = renderDom(<ProcessInspectorView />)
    await waitFor(() => empty.container.textContent!.includes('暂无输出'))
    empty.unmount()

    peek = new Error('未知的进程会话引用')
    const gone = renderDom(<ProcessInspectorView />)
    await waitFor(() => gone.container.textContent!.includes('该后台任务已不存在'))
    expect(gone.container.querySelector('[aria-label="返回"]')).not.toBeNull()
    gone.unmount()
  })

  it('停止：普通任务一次点击；危险任务二次确认且 2 秒未确认回落', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const view = renderDom(<ProcessInspectorView />)
    await waitFor(() => view.container.querySelector('.process-inspector__stop') !== null)
    click(button(view.container, '停止'))
    await flush()
    expect(invoke).toHaveBeenCalledWith('process:stop', { sessionId: 'sess_1', ref: 'psn_a' })
    view.unmount()

    invoke.mockClear()
    useBackgroundTaskStore.setState({ bySession: { sess_1: [{ ...summary, destructive: true }] } })
    const dangerous = renderDom(<ProcessInspectorView />)
    await waitFor(() => dangerous.container.querySelector('.process-inspector__stop') !== null)
    click(button(dangerous.container, '停止'))
    expect(invoke).not.toHaveBeenCalledWith('process:stop', expect.anything())
    expect(button(dangerous.container, '确认停止')).toBeTruthy()
    act(() => { vi.advanceTimersByTime(2100) })
    expect(button(dangerous.container, '停止')).toBeTruthy()
    click(button(dangerous.container, '停止'))
    click(button(dangerous.container, '确认停止'))
    await flush()
    expect(invoke).toHaveBeenCalledWith('process:stop', { sessionId: 'sess_1', ref: 'psn_a' })
    dangerous.unmount()
  })

  it('贴底跟随与回到底部：向上滚动后不再跟随，点击回到底部恢复', async () => {
    const view = renderDom(<ProcessInspectorView />)
    await waitFor(() => view.container.querySelector('.process-inspector__log')?.textContent === 'tick\ntick\n')
    const log = view.container.querySelector<HTMLPreElement>('.process-inspector__log')!
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 200 })
    log.scrollTop = 100
    act(() => log.dispatchEvent(new Event('scroll')))
    expect(view.container.querySelector('.process-inspector__jump')).not.toBeNull()

    peek = logView({ text: 'tick\ntick\nmore\n', endOffset: 15 })
    await act(async () => { handlers.get('process:changed')?.({ sessionId: 'sess_1' }) })
    await flush()
    expect(log.scrollTop).toBe(100)

    click(button(view.container, '回到底部'))
    expect(log.scrollTop).toBe(1000)
    expect(view.container.querySelector('.process-inspector__jump')).toBeNull()

    peek = logView({ text: 'tick\ntick\nmore\nfinal\n', endOffset: 21 })
    await act(async () => { handlers.get('process:changed')?.({ sessionId: 'sess_1' }) })
    await flush()
    expect(log.scrollTop).toBe(1000)
    view.unmount()
  })

  it('卸载后停止轮询，不再发起 peek', async () => {
    vi.useFakeTimers()
    const view = renderDom(<ProcessInspectorView />)
    await waitFor(() => view.container.querySelector('.process-inspector__log')?.textContent === 'tick\ntick\n')
    const callsBefore = invoke.mock.calls.filter(call => call[0] === 'process:peek').length
    view.unmount()
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(invoke.mock.calls.filter(call => call[0] === 'process:peek').length).toBe(callsBefore)
  })

  it('目标会话与当前会话不一致时显示不存在提示；store 尚未拉回列表前不误报不存在', async () => {
    act(() => useWorkspaceStore.setState({ currentSessionId: 'sess_2' }))
    const view = renderDom(<ProcessInspectorView />)
    await flush()
    expect(view.container.textContent).toContain('该后台任务已不存在')
    view.unmount()

    let resolveList!: (rows: ProcessSummary[]) => void
    act(() => {
      useWorkspaceStore.setState({ currentSessionId: 'sess_1' })
      useBackgroundTaskStore.setState({ bySession: {} })
    })
    invoke.mockImplementation((channel: string) => {
      if (channel === 'process:list') return new Promise<ProcessSummary[]>(resolve => { resolveList = resolve })
      if (channel === 'process:peek') return Promise.resolve(logView())
      return Promise.resolve(undefined)
    })
    const loadingView = renderDom(<ProcessInspectorView />)
    await flush()
    expect(loadingView.container.textContent).not.toContain('该后台任务已不存在')
    await act(async () => { resolveList([]); await Promise.resolve(); await Promise.resolve() })
    expect(loadingView.container.textContent).toContain('该后台任务已不存在')
    loadingView.unmount()
  })
})