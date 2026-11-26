/**
 * processHandler — IPC 边界校验与登记表真实语义闭环。
 * secureIpc 替换为注册捕获；登记表用真实单例（伪造 child，绝不真 spawn）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProcessLogView, ProcessSummary } from '../../../src/shared/process'
import { processRegistry } from '../../../src/runtime/process'
import { ProcessSessionError, type RegisterProcessInput } from '../../../src/runtime/process/types'

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, params: unknown) => Promise<unknown>>()
}))

vi.mock('../../../src/main/ipc/secureIpc', () => ({
  handle: (channel: string, fn: (event: unknown, params: unknown) => Promise<unknown>) => {
    handlers.set(channel, fn)
  }
}))

import { registerProcessHandler } from '../../../src/main/ipc/processHandler'

registerProcessHandler()

function invoke<T>(channel: string, params: unknown): Promise<T> {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`handler ${channel} 未注册`)
  return fn({}, params) as Promise<T>
}

function fakeChild(exitCode: number | null = null) {
  const listeners: { close: Array<() => void>; error: Array<() => void> } = { close: [], error: [] }
  return {
    exitCode,
    signalCode: null as string | null,
    once(event: 'close' | 'error', listener: () => void) { listeners[event].push(listener) },
    emitClose(code: number | null) {
      this.exitCode = code
      for (const l of listeners.close.splice(0)) l()
    }
  }
}

function register(sessionId: string, overrides: Partial<RegisterProcessInput> = {}) {
  const child = fakeChild()
  return processRegistry.register({
    owner: { sessionId, runId: 'run-1' },
    source: 'main-run',
    command: 'npm run dev',
    workdir: 'D:/ws',
    destructive: false,
    seedOutput: '',
    killTree: async () => { child.emitClose(0) },
    writeStdin: async () => {},
    child,
    checkpointBaseline: null,
    ...overrides
  })
}

beforeEach(() => { processRegistry.resetForTests() })
afterEach(() => { processRegistry.resetForTests() })

describe('processHandler IPC', () => {
  it('process:list 只返回本会话记录，透传 destructive 与时间戳', async () => {
    const a = register('sess-A', { destructive: true })
    register('sess-A')
    register('sess-B')
    const rows = await invoke<readonly ProcessSummary[]>('process:list', { sessionId: 'sess-A' })
    expect(rows).toHaveLength(2)
    expect(rows.every(row => row.command === 'npm run dev')).toBe(true)
    expect(rows.some(row => row.ref === a.ref && row.destructive === true)).toBe(true)
    expect(rows.every(row => typeof row.startedAt === 'number' && row.endedAt === null)).toBe(true)
  })

  it('process:peek 返回只读日志快照，不消费未读', async () => {
    const h = register('sess-A')
    h.append('server ready\n')
    const view = await invoke<ProcessLogView>('process:peek', { sessionId: 'sess-A', ref: h.ref })
    expect(view).toMatchObject({ state: 'running', exitCode: null, text: 'server ready\n', released: false })
    expect(processRegistry.readPage(h.ref, 'sess-A').page.text).toBe('server ready\n')
  })

  it('process:stop 终止后记录仍在列表且可读输出', async () => {
    const h = register('sess-A')
    h.append('final log\n')
    const result = await invoke<{ state: string; exitCode: number | null }>('process:stop', { sessionId: 'sess-A', ref: h.ref })
    expect(result).toEqual({ state: 'exited', exitCode: 0 })
    const rows = await invoke<readonly ProcessSummary[]>('process:list', { sessionId: 'sess-A' })
    expect(rows.map(row => row.ref)).toEqual([h.ref])
    expect(rows[0]).toMatchObject({ state: 'exited', exitCode: 0 })
    expect(typeof rows[0]!.endedAt).toBe('number')
    expect(processRegistry.peek(h.ref, 'sess-A').text).toBe('final log\n')
  })

  it('参数校验：非对象/缺 sessionId/缺 ref 一律拒绝', async () => {
    await expect(invoke('process:list', null)).rejects.toThrow('参数必须是对象')
    await expect(invoke('process:list', {})).rejects.toThrow('sessionId')
    await expect(invoke('process:list', { sessionId: '' })).rejects.toThrow('sessionId')
    await expect(invoke('process:peek', { sessionId: 'sess-A' })).rejects.toThrow('ref')
    await expect(invoke('process:stop', { sessionId: 'sess-A', ref: 42 })).rejects.toThrow('ref')
  })

  it('围栏：未知 ref 与越权会话沿用登记表错误码', async () => {
    const h = register('sess-A')
    await expect(invoke('process:peek', { sessionId: 'sess-A', ref: 'psn_aaaaaaaaaaaa' })).rejects.toBeInstanceOf(ProcessSessionError)
    await expect(invoke('process:peek', { sessionId: 'sess-B', ref: h.ref })).rejects.toMatchObject({ code: 'not-authorized' })
    await expect(invoke('process:stop', { sessionId: 'sess-B', ref: h.ref })).rejects.toMatchObject({ code: 'not-authorized' })
    expect(processRegistry.describe(h.ref, 'sess-A').state).toBe('running')
  })
})