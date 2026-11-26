// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProcessSummary } from '../../../src/shared/process'
import { ProcessSection } from '../../../src/renderer/features/background-tasks/ProcessSection'
import { useBackgroundTaskStore } from '../../../src/renderer/features/background-tasks/useBackgroundTaskStore'
import { resetLayoutStoreForTests, useLayoutStore } from '../../../src/renderer/stores/useLayoutStore'
import { act, renderDom, waitFor } from './renderDom'

const invoke = vi.fn()
function row(ref: string, overrides: Partial<ProcessSummary> = {}): ProcessSummary {
  return { ref, command: `cmd-${ref}`, state: 'exited', exitCode: 0, stoppedByUser: false, destructive: false, startedAt: 1_000, endedAt: 2_000, ...overrides }
}
function click(element: Element) { act(() => element.dispatchEvent(new MouseEvent('click', { bubbles: true }))) }
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }) }
function button(container: HTMLElement, text: string) {
  const result = [...container.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent === text)
  if (!result) throw new Error(`按钮不存在：${text}`)
  return result
}

beforeEach(() => {
  vi.clearAllMocks()
  resetLayoutStoreForTests()
  useBackgroundTaskStore.setState({ bySession: {} })
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'process:list') return useBackgroundTaskStore.getState().bySession.sess_1 ?? []
    return undefined
  })
  Object.assign(window, { api: { invoke, on: vi.fn(() => () => {}) } })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('后台任务 store', () => {
  it('丢弃过期响应，会话之间互不覆盖', async () => {
    const calls: { sessionId: string; resolve: (rows: ProcessSummary[]) => void }[] = []
    invoke.mockImplementation((channel: string, payload: { sessionId: string }) => {
      if (channel === 'process:list') return new Promise(resolve => calls.push({ sessionId: payload.sessionId, resolve }))
      return Promise.resolve(undefined)
    })
    const first = useBackgroundTaskStore.getState().refresh('sess_1')
    const second = useBackgroundTaskStore.getState().refresh('sess_1')
    const other = useBackgroundTaskStore.getState().refresh('sess_2')
    calls.find(call => call.sessionId === 'sess_2')!.resolve([row('psn_other')])
    await other
    calls[1].resolve([row('psn_new')])
    await second
    calls[0].resolve([row('psn_old')])
    await first
    expect(useBackgroundTaskStore.getState().bySession.sess_1.map(item => item.ref)).toEqual(['psn_new'])
    expect(useBackgroundTaskStore.getState().bySession.sess_2.map(item => item.ref)).toEqual(['psn_other'])
  })

  it('刷新失败保留旧数据并记录错误', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    useBackgroundTaskStore.setState({ bySession: { sess_1: [row('psn_keep')] } })
    invoke.mockRejectedValueOnce(new Error('ipc down'))
    await useBackgroundTaskStore.getState().refresh('sess_1')
    expect(useBackgroundTaskStore.getState().bySession.sess_1.map(item => item.ref)).toEqual(['psn_keep'])
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
  })
})

describe('后台任务分区', () => {
  it('无记录不渲染；运行中在前由快照顺序决定；命令首行折叠空白、完整命令在 title', async () => {
    const empty = renderDom(<ProcessSection sessionId="sess_1" />)
    await flush()
    expect(empty.container.querySelector('.process-row')).toBeNull()
    empty.unmount()

    useBackgroundTaskStore.setState({
      bySession: {
        sess_1: [
          row('psn_run', { state: 'running', exitCode: null, command: '  node   server.js  \necho second' }),
          row('psn_done')
        ]
      }
    })
    const view = renderDom(<ProcessSection sessionId="sess_1" />)
    await waitFor(() => view.container.querySelectorAll('.process-row').length === 2)
    const commands = [...view.container.querySelectorAll('.process-row__command')]
    expect(commands[0].textContent).toBe('node server.js')
    expect(commands[0].getAttribute('title')).toBe('  node   server.js  \necho second')
    expect(view.container.querySelector('.process-symbol--running')).not.toBeNull()
    expect(view.container.querySelector('.process-symbol--success')).not.toBeNull()
    view.unmount()
  })

  it('状态符号映射：退出码 0 勾、非 0 叉、空横线；用户终止即使退出码非 0 也按已停止', async () => {
    useBackgroundTaskStore.setState({
      bySession: { sess_1: [row('psn_ok'), row('psn_fail', { exitCode: 2 }), row('psn_stop', { exitCode: null }), row('psn_killed', { exitCode: 1, stoppedByUser: true })] }
    })
    const view = renderDom(<ProcessSection sessionId="sess_1" />)
    await waitFor(() => view.container.querySelectorAll('.process-row').length === 4)
    expect(view.container.querySelectorAll('.process-symbol--success')).toHaveLength(1)
    expect(view.container.querySelectorAll('.process-symbol--error')).toHaveLength(1)
    expect(view.container.querySelectorAll('.process-symbol--stopped')).toHaveLength(2)
    view.unmount()
  })

  it('最多 4 行，查看全部原地展开，展开上限 30', async () => {
    const rows = [row('psn_run', { state: 'running', exitCode: null }), ...Array.from({ length: 34 }, (_, index) => row(`psn_${index}`))]
    useBackgroundTaskStore.setState({ bySession: { sess_1: rows } })
    const view = renderDom(<ProcessSection sessionId="sess_1" />)
    await waitFor(() => view.container.querySelectorAll('.process-row').length === 4)
    click(button(view.container, '查看全部 35 个'))
    expect(view.container.querySelectorAll('.process-row')).toHaveLength(30)
    expect(view.container.querySelector('.process-section__more')).toBeNull()
    view.unmount()
  })

  it('停止按钮只在运行中行；点击打开详情用 openProcess', async () => {
    useBackgroundTaskStore.setState({
      bySession: { sess_1: [row('psn_run', { state: 'running', exitCode: null, command: 'node server.js' }), row('psn_done')] }
    })
    const view = renderDom(<ProcessSection sessionId="sess_1" />)
    await waitFor(() => view.container.querySelectorAll('.process-row').length === 2)
    const rows = [...view.container.querySelectorAll('.process-row')]
    expect(rows[0].getAttribute('data-running')).toBe('true')
    expect(rows[1].getAttribute('data-running')).toBeNull()
    const stops = [...view.container.querySelectorAll<HTMLButtonElement>('.process-row__stop')]
    expect(stops).toHaveLength(1)
    expect(stops[0].getAttribute('aria-label')).toBe('停止后台任务:node server.js')
    click(view.container.querySelector('.process-row__main')!)
    expect(useLayoutStore.getState().inspectorSurface).toBe('process')
    expect(useLayoutStore.getState().processTarget).toEqual({ sessionId: 'sess_1', ref: 'psn_run' })
    view.unmount()
  })

  it('destructive 二次确认与 2 秒回落；普通任务一次停止', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    useBackgroundTaskStore.setState({
      bySession: { sess_1: [row('psn_run', { state: 'running', exitCode: null, destructive: true })] }
    })
    const view = renderDom(<ProcessSection sessionId="sess_1" />)
    await waitFor(() => view.container.querySelector('.process-row__stop') !== null)
    click(view.container.querySelector('.process-row__stop')!)
    expect(invoke).not.toHaveBeenCalledWith('process:stop', expect.anything())
    expect(view.container.querySelector('.process-row')?.getAttribute('data-confirming')).toBe('true')
    expect(view.container.querySelector('.process-row__stop')!.textContent).toBe('确认停止')
    act(() => { vi.advanceTimersByTime(2100) })
    expect(view.container.querySelector('.process-row')?.getAttribute('data-confirming')).toBeNull()
    expect(view.container.querySelector('.process-row__stop')!.textContent).toBe('停止')
    click(view.container.querySelector('.process-row__stop')!)
    click(view.container.querySelector('.process-row__stop')!)
    await flush()
    expect(invoke).toHaveBeenCalledWith('process:stop', { sessionId: 'sess_1', ref: 'psn_run' })
    view.unmount()

    useBackgroundTaskStore.setState({
      bySession: { sess_1: [row('psn_safe', { state: 'running', exitCode: null })] }
    })
    const safe = renderDom(<ProcessSection sessionId="sess_1" />)
    await waitFor(() => safe.container.querySelector('.process-row__stop') !== null)
    click(safe.container.querySelector('.process-row__stop')!)
    await flush()
    expect(invoke).toHaveBeenCalledWith('process:stop', { sessionId: 'sess_1', ref: 'psn_safe' })
    safe.unmount()
  })

  it('停止失败显示行内错误，再次点击即重试', async () => {
    useBackgroundTaskStore.setState({
      bySession: { sess_1: [row('psn_run', { state: 'running', exitCode: null })] }
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'process:list') return useBackgroundTaskStore.getState().bySession.sess_1 ?? []
      if (channel === 'process:stop') throw new Error('进程拒绝停止')
      return undefined
    })
    const view = renderDom(<ProcessSection sessionId="sess_1" />)
    await waitFor(() => view.container.querySelector('.process-row__stop') !== null)
    click(view.container.querySelector('.process-row__stop')!)
    await waitFor(() => view.container.querySelector('.process-row__error') !== null)
    expect(view.container.querySelector('.process-row__error')!.textContent).toBe('进程拒绝停止')

    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'process:list') return useBackgroundTaskStore.getState().bySession.sess_1 ?? []
      return undefined
    })
    click(view.container.querySelector('.process-row__stop')!)
    await waitFor(() => view.container.querySelector('.process-row__error') === null)
    view.unmount()
  })
})