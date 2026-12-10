// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionStatusPanel, type SessionStatusPanelProps } from '../../../src/renderer/features/session-status/SessionStatusPanel'
import { buildStatusDiffTurns } from '../../../src/renderer/features/session-status/statusModel'
import { useTodoStore } from '../../../src/renderer/features/todo/useTodoStore'
import { useSubagentProjectionStore } from '../../../src/renderer/features/subagents/projection'
import { useBackgroundTaskStore } from '../../../src/renderer/features/background-tasks/useBackgroundTaskStore'
import { resetChatStoreForTests, useChatStore } from '../../../src/renderer/stores/useChatStore'
import { resetLayoutStoreForTests, useLayoutStore } from '../../../src/renderer/stores/useLayoutStore'
import { resetAgentStoreForTests, useAgentStore } from '../../../src/renderer/stores/useAgentStore'
import { useRunStore } from '../../../src/renderer/stores/useRunStore'
import type { TodoItem } from '../../../src/shared/todo/types'
import type { ExtendedMessage } from '../../../src/renderer/stores/types'
import { act, renderDom } from './renderDom'
import { makeRunSnapshot, publishRunSnapshot } from './runSnapshotFixture'

const invoke = vi.fn()
const cancel = vi.fn().mockResolvedValue(undefined)
const plan = { path: '.nova/plans/test.md', title: '番茄钟', updatedAt: 1, content: '# 番茄钟\n## 做完你能做什么\n1. 打开计时器\n2. 开始倒计时\n## 我决定不做的\n不做账号' }
const todos: TodoItem[] = [{ content: '打开计时器', status: 'completed', priority: 'medium' }, { content: '开始倒计时', status: 'in_progress', priority: 'medium' }]
function message(id: string, sessionId = 'sess_1'): ExtendedMessage { return { id, sessionId, role: 'assistant', content: '', timestamp: 1, _revision: 1 } }
function click(element: Element) { act(() => element.dispatchEvent(new MouseEvent('click', { bubbles: true }))) }
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }) }
function panel(props?: Partial<SessionStatusPanelProps>) { return renderDom(<SessionStatusPanel sessionId="sess_1" {...props} />) }
function button(container: HTMLElement, text: string) { const result = [...container.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent === text); if (!result) throw new Error(`按钮不存在：${text}`); return result }

beforeEach(() => {
  vi.clearAllMocks()
  resetChatStoreForTests(); resetLayoutStoreForTests(); resetAgentStoreForTests()
  useRunStore.getState().resetForTests()
  useTodoStore.getState().reset(); useSubagentProjectionStore.getState().resetForTests()
  useBackgroundTaskStore.setState({ bySession: {} })
  useChatStore.setState({ currentSessionId: 'sess_1' })
  useAgentStore.setState({ cancelExecution: cancel })
  invoke.mockImplementation(async channel => channel === 'workspace:read-active-plan' ? plan : channel === 'process:list' ? [] : channel === 'get-message-diffs' ? { diffs: [], reviews: {} } : undefined)
  Object.assign(window, { api: { invoke, on: vi.fn(() => () => {}) } })
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const computed = window.getComputedStyle.bind(window)
  vi.stubGlobal('getComputedStyle', (element: Element) => {
    const style = computed(element)
    if (element.classList.contains('session-status-rail')) style.setProperty('--status-wide', '1')
    return style
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('会话状态入口', () => {
  it('任务原序保留，完成勾选；手动收起后常规更新不强行弹开，仅更新内容并给出提示点', async () => {
    useTodoStore.getState().setSessionTodos('sess_1', todos, { runId: 'run-1', archivedReason: 'interrupted' })
    const slot = document.createElement('div')
    document.body.appendChild(slot)
    const view = panel({ headerSlot: slot }); await flush()
    expect([...view.container.querySelectorAll('.session-status__task-text')].map(element => element.textContent)).toEqual(['打开计时器', '开始倒计时'])
    expect(view.container.querySelector('[data-status="completed"] [aria-label="已完成"]')).not.toBeNull()
    expect(view.container.querySelector('[data-testid="todo-archived-note"]')?.textContent).toContain('上一轮未完成（已中断）')
    // 没有归属此清单的活跃回合时，清单里残留的「进行中」不再转圈
    expect(view.container.querySelector('.session-status__tasks')?.getAttribute('data-live')).toBe('false')
    expect(view.container.querySelector('[data-status="in_progress"] [aria-label="未完成"]')).not.toBeNull()
    click(view.container.querySelector('.session-status__collapse')!)
    act(() => useChatStore.setState({ messages: [message('text-only')] }))
    await flush()
    expect(view.container.querySelector('.session-status')?.getAttribute('data-expanded')).toBe('false')
    act(() => useTodoStore.getState().setSessionTodos('sess_1', todos.map(todo => ({ ...todo, status: 'completed' }))))
    await flush()
    // 手动收起后普通任务状态变化不再强行弹开，改为顶栏提示点
    expect(view.container.querySelector('.session-status')?.getAttribute('data-expanded')).toBe('false')
    expect(slot.querySelector('.session-status__topbar-dot')).not.toBeNull()
    expect(view.container.querySelectorAll('[data-status="completed"]')).toHaveLength(2)
    view.unmount()
    slot.remove()
  })

  it('Inspector 打开期间浮层自动收起且新任务只更新内容，关闭后恢复；取消项不伪装全部完成', async () => {
    useTodoStore.getState().setSessionTodos('sess_1', todos)
    const view = panel(); await flush()
    act(() => useLayoutStore.getState().openFiles())
    act(() => useTodoStore.getState().setSessionTodos('sess_1', [{ ...todos[0], status: 'cancelled' }]))
    expect(view.container.querySelector('.session-status')?.getAttribute('data-expanded')).toBe('false')
    expect(view.container.querySelector('.session-status')?.getAttribute('data-tiny')).toBe('true')
    expect(view.container.querySelector('.session-status')?.getAttribute('data-complete')).toBeNull()
    expect(view.container.querySelector('.session-status .status-sprite')?.getAttribute('data-complete')).toBe('false')
    act(() => useLayoutStore.getState().closeInspector())
    expect(view.container.querySelector('.session-status')?.getAttribute('data-expanded')).toBe('true')
    view.unmount()
  })

  it('宽窗打开 Inspector 后（即使剩余聊天区暂窄），点状态入口仍收起右栏并切回浮层', async () => {
    const slot = document.createElement('div')
    document.body.appendChild(slot)
    useTodoStore.getState().setSessionTodos('sess_1', todos)
    useLayoutStore.getState().openFiles()
    // 模拟 1280px 窗口开 420px 右栏后聊天区暂窄为 620px，但关闭右栏后为 1040px (>= 680)
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.querySelector('.session-status-rail')) {
        return { width: useLayoutStore.getState().inspectorOpen ? 620 : 1040 } as DOMRect
      }
      return { width: 0 } as DOMRect
    })
    const view = panel({ headerSlot: slot }); await flush()
    const topbarBtn = slot.querySelector<HTMLButtonElement>('.session-status__topbar-capsule')!
    expect(view.container.querySelector('.session-status')?.getAttribute('data-expanded')).toBe('false')

    click(topbarBtn)
    expect(useLayoutStore.getState().inspectorOpen).toBe(false)
    expect(useLayoutStore.getState().inspectorSurface).toBe('standard')
    rectSpy.mockRestore()
    view.unmount()
    slot.remove()
  })

  it('真正窄窗下点击状态入口降级进检查器，再次点击退出而不复活原侧栏', async () => {
    const computed = getComputedStyle
    vi.stubGlobal('getComputedStyle', (element: Element) => {
      const style = computed(element)
      style.setProperty('--status-wide', '0')
      return style
    })
    useTodoStore.getState().setSessionTodos('sess_1', todos)
    useLayoutStore.getState().openFiles()
    const view = panel(); await flush()
    click(view.container.querySelector('.session-status__trigger')!)
    expect(useLayoutStore.getState()).toMatchObject({ inspectorOpen: true, inspectorSurface: 'status', statusSessionId: 'sess_1' })
    expect(view.container.querySelector('.session-status')?.getAttribute('data-expanded')).toBe('false')
    click(view.container.querySelector('.session-status__trigger')!)
    expect(useLayoutStore.getState()).toMatchObject({ inspectorOpen: false, inspectorSurface: 'standard', statusSessionId: null })
    view.unmount()
  })

  it('后台入口指向精确子会话，不切换父会话焦点', async () => {
    useSubagentProjectionStore.getState().hydrateParent('sess_1', [{ childSessionId: 'child-1', childRunId: 'run-child', parentSessionId: 'sess_1', parentToolCallId: 'task-1', profile: { profileId: 'inspector', name: '核验者', permissionCeiling: 'read_only' }, status: 'running', execution: 'background_read_only', artifactCount: 0, nickname: '柠檬', title: '核验页面' }])
    const view = panel(); await flush()
    click(view.container.querySelector('.subagent-roster-row')!)
    expect(useLayoutStore.getState()).toMatchObject({ inspectorSurface: 'subagent', subagentTarget: { parentSessionId: 'sess_1', childSessionId: 'child-1' } })
    expect(useChatStore.getState().currentSessionId).toBe('sess_1')
    view.unmount()
  })

  it('胶囊挂载到顶栏槽位并可开合空态浮窗、同步展开回调与 Escape 收起；前置完成项可折叠展开', async () => {
    invoke.mockImplementation(async () => undefined)
    const slot = document.createElement('div')
    document.body.appendChild(slot)
    const changes: Array<[string, boolean]> = []
    const view = panel({ headerSlot: slot, onExpandedChange: (id, exp) => changes.push([id, exp]) }); await flush()
    const topbarBtn = () => slot.querySelector<HTMLButtonElement>('.session-status__topbar-capsule')
    expect(topbarBtn()).not.toBeNull()
    expect(view.container.querySelector('.session-status')).toBeNull()
    click(topbarBtn()!)
    expect(view.container.querySelector('.session-status')?.getAttribute('data-expanded')).toBe('true')
    expect(changes.at(-1)).toEqual(['sess_1', true])

    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(view.container.querySelector('.session-status')).toBeNull()
    expect(changes.at(-1)).toEqual(['sess_1', false])

    act(() => useTodoStore.getState().setSessionTodos('sess_1', [
      { content: '步骤 1', status: 'completed', priority: 'medium' },
      { content: '步骤 2', status: 'completed', priority: 'medium' },
      { content: '步骤 3', status: 'completed', priority: 'medium' },
      { content: '步骤 4', status: 'in_progress', priority: 'medium' },
      { content: '步骤 5', status: 'pending', priority: 'medium' }
    ]))
    expect(topbarBtn()?.textContent).toBe('')
    expect(view.container.querySelector('.session-status')?.textContent).toContain('3/5')
    expect(view.container.querySelector('.session-status')?.getAttribute('data-expanded')).toBe('true')
    const fold = view.container.querySelector<HTMLButtonElement>('.session-status__fold-toggle')
    expect(fold?.textContent).toContain('已完成 2 项')
    expect([...view.container.querySelectorAll('.session-status__task-text')].map(el => el.textContent)).toEqual(['步骤 3', '步骤 4', '步骤 5'])
    click(fold!)
    expect([...view.container.querySelectorAll('.session-status__task-text')].map(el => el.textContent)).toEqual(['步骤 1', '步骤 2', '步骤 3', '步骤 4', '步骤 5'])
    view.unmount()
    slot.remove()
  })

  it('顶栏入口永远静态：空会话/任务/全部完成/子代理/改动下按钮一致且只有图标', async () => {
    const slot = document.createElement('div')
    document.body.appendChild(slot)
    const view = panel({ headerSlot: slot }); await flush()
    const snapshots: string[] = []
    const capture = () => {
      const btn = slot.querySelector<HTMLButtonElement>('.session-status__topbar-capsule')!
      expect(btn.textContent).toBe('')
      expect(btn.querySelectorAll('.status-sprite')).toHaveLength(1)
      expect(btn.children).toHaveLength(1)
      snapshots.push(btn.outerHTML
        .replace(/data-active="[^"]*"/, '')
        .replace(/aria-expanded="[^"]*"/, '')
        .replace(/aria-label="[^"]*"/, '')
        .replace(/title="[^"]*"/, ''))
    }
    capture()
    act(() => useTodoStore.getState().setSessionTodos('sess_1', todos)); await flush()
    capture()
    act(() => useTodoStore.getState().setSessionTodos('sess_1', todos.map(todo => ({ ...todo, status: 'completed' })))); await flush()
    capture()
    act(() => useSubagentProjectionStore.getState().hydrateParent('sess_1', [{ childSessionId: 'child-1', childRunId: 'run-child', parentSessionId: 'sess_1', parentToolCallId: 'task-1', profile: { profileId: 'inspector', name: '核验者', permissionCeiling: 'read_only' }, status: 'running', execution: 'background_read_only', artifactCount: 0, nickname: '柠檬', title: '核验页面' }])); await flush()
    capture()
    act(() => {
      publishRunSnapshot(makeRunSnapshot({ messageId: 'msg_live' }))
      useChatStore.setState({ messages: [message('msg_live')], currentGeneratingMessageId: 'msg_live' })
      useChatStore.getState().handleDiffUpdate('msg_live', 'live', [{ filePath: 'a.txt', status: 'added' }], {})
    }); await flush()
    capture()
    expect(new Set(snapshots).size).toBe(1)
    view.unmount()
    slot.remove()
  })

  it('运行中且存在实时文件改动占位时，头部图标不旋转，入口行代替旧文件改动分区', async () => {
    act(() => {
      publishRunSnapshot(makeRunSnapshot({ messageId: 'msg_live' }))
      useChatStore.setState({
        messages: [message('msg_live')],
        currentGeneratingMessageId: 'msg_live'
      })
      useChatStore.getState().handleDiffUpdate(
        'msg_live',
        'live',
        [{ filePath: 'DATA', status: 'added' }, { filePath: 'out.txt', status: 'added' }],
        {}
      )
    })
    const view = panel(); await flush()
    expect(view.container.querySelector('.status-sprite')?.getAttribute('data-running')).toBeNull()
    expect([...view.container.querySelectorAll('.session-status__entry')].map(el => el.textContent)).toEqual(['变更审查', '文件', '浏览器'])
    expect(view.container.textContent).not.toContain('文件改动')
    expect(view.container.textContent).not.toContain('审阅这轮改动')
    expect(view.container.textContent).not.toContain('正在读取差异')
    view.unmount()
  })

  it('入口行始终存在且顺序固定；空会话手动打开只有入口行；分区顺序进度→子代理→计划', async () => {
    invoke.mockImplementation(async () => undefined)
    const slot = document.createElement('div')
    document.body.appendChild(slot)
    const view = panel({ headerSlot: slot }); await flush()
    click(slot.querySelector<HTMLButtonElement>('.session-status__topbar-capsule')!)
    const sectionLabels = () => [...view.container.querySelectorAll('.session-status__section')].map(el => el.getAttribute('aria-label'))
    expect(sectionLabels()).toEqual(['总览入口'])
    expect([...view.container.querySelectorAll('.session-status__entry')].map(el => el.textContent)).toEqual(['变更审查', '文件', '浏览器'])

    act(() => useTodoStore.getState().setSessionTodos('sess_1', todos)); await flush()
    expect(sectionLabels()).toEqual(['总览入口', '任务清单'])
    expect(view.container.querySelector('[aria-label="任务清单"] .overview-section__count')?.textContent).toBe('1/2')

    act(() => useSubagentProjectionStore.getState().hydrateParent('sess_1', [{ childSessionId: 'child-1', childRunId: 'run-child', parentSessionId: 'sess_1', parentToolCallId: 'task-1', profile: { profileId: 'inspector', name: '核验者', permissionCeiling: 'read_only' }, status: 'running', execution: 'background_read_only', artifactCount: 0, nickname: '柠檬', title: '核验页面' }])); await flush()
    invoke.mockImplementation(async (channel: string) => channel === 'workspace:read-active-plan' ? plan : undefined)
    act(() => useChatStore.setState({ messages: [{ ...message('save'), blocks: [{ type: 'tool', toolName: 'save_plan', toolCallId: 'plan-1', arguments: { title: '番茄钟' }, status: 'success' }] }] })); await flush()
    expect(sectionLabels()).toEqual(['总览入口', '任务清单', '子代理', '计划'])
    view.unmount()
    slot.remove()
  })

  it('入口行点击在右栏打开详情：文件/浏览器/变更审查（净改动数字与锚点轮次）', async () => {
    vi.useFakeTimers()
    try {
      invoke.mockImplementation(async (channel: string) => {
        if (channel === 'process:list') return []
        if (channel === 'workspace:read-active-plan') return undefined
        if (channel === 'get-session-diffs') return { diffs: [{ filePath: 'a.ts', status: 'modified', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, content: '-a\n+b' }] }], reviews: {}, skippedFiles: [{ path: 'big.dat', reason: 'oversized', bytes: 100 }], messageIdByFile: { 'a.ts': 'm1' } }
        return { diffs: [], reviews: {} }
      })
      act(() => useChatStore.setState({ messages: [message('m1')], messageDiffs: { m1: { diffs: [{ filePath: 'a.ts', status: 'modified', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, content: '-a\n+b' }] }], reviews: {} } } }))
      const view = panel(); await flush()
      await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
      const reviewEntry = view.container.querySelector<HTMLButtonElement>('.session-status__entry')!
      expect(reviewEntry.getAttribute('aria-label')).toBe('变更审查,1 个文件,新增 1 行,删除 1 行')
      expect(reviewEntry.getAttribute('title')).toContain('另有 1 个文件因过大或被排除未生成快照')
      expect(reviewEntry.textContent).toContain('+1')
      expect(reviewEntry.textContent).toContain('−1')
      click(reviewEntry)
      expect(useLayoutStore.getState()).toMatchObject({ inspectorOpen: true, inspectorSurface: 'standard', inspectorTab: 'review', reviewTarget: { messageId: 'm1' } })

      act(() => useLayoutStore.getState().closeInspector())
      const entries = [...view.container.querySelectorAll<HTMLButtonElement>('.session-status__entry')]
      click(entries[1])
      expect(useLayoutStore.getState()).toMatchObject({ inspectorOpen: true, inspectorTab: 'files' })
      act(() => useLayoutStore.getState().closeInspector())
      click([...view.container.querySelectorAll<HTMLButtonElement>('.session-status__entry')][2])
      expect(useLayoutStore.getState()).toMatchObject({ inspectorOpen: true, inspectorTab: 'browser' })
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('保存新计划刷新已打开浮窗，旧格式仍可从计划入口阅读全文', async () => {
    const view = panel(); await flush()
    invoke.mockImplementation(async channel => channel === 'process:list' ? [] : channel === 'workspace:read-active-plan' ? { ...plan, title: '新方案', content: '# 旧格式\n原有技术表格', updatedAt: 2 } : { diffs: [], reviews: {} })
    act(() => useChatStore.setState({ messages: [{ ...message('save'), blocks: [{ type: 'tool', toolName: 'save_plan', toolCallId: 'new-plan', arguments: { title: '新方案' }, status: 'success' }] }] }))
    await flush()
    click(button(view.container, '新方案'))
    expect(useLayoutStore.getState()).toMatchObject({ inspectorSurface: 'plan', planTarget: { sessionId: 'sess_1', toolCallId: 'new-plan' } })
    view.unmount()
  })

  it('切会话后旧计划的在途读取不覆盖当前内容', async () => {
    const resolves: Array<(value: typeof plan) => void> = []
    invoke.mockImplementation(channel => channel === 'workspace:read-active-plan' ? new Promise<typeof plan>(done => resolves.push(done)) : channel === 'process:list' ? Promise.resolve([]) : Promise.resolve({ diffs: [], reviews: {} }))
    const view = panel()
    act(() => useChatStore.setState({ currentSessionId: 'other' }))
    view.render(<SessionStatusPanel key="other" sessionId="other" />)
    await act(async () => { resolves[1]({ ...plan, title: '新会话计划' }); await Promise.resolve(); await Promise.resolve() })
    await act(async () => { resolves[0]({ ...plan, title: '旧会话计划' }); await Promise.resolve(); await Promise.resolve() })
    expect(view.container.textContent).toContain('新会话计划')
    expect(view.container.textContent).not.toContain('旧会话计划')
    view.unmount()
  })

  it('轮次与会话分离，保留跳过快照的警示；不把多轮变更相加', () => {
    const first = { filePath: 'a.ts', status: 'modified' as const, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, content: '-a\n+b' }] }
    const turns = buildStatusDiffTurns([message('a'), message('b'), message('other', 'sess_2')], 'sess_1', { a: { diffs: [first], reviews: {} }, b: { diffs: [], reviews: {}, skippedFiles: [{ path: 'large.dat', bytes: 100, reason: 'oversized' }] }, other: { diffs: [first], reviews: {} } }, {})
    expect(turns.map(turn => turn.messageId)).toEqual(['b', 'a'])
    expect(turns[1]).toMatchObject({ added: 1, removed: 1 })
    expect(turns[0].cache?.skippedFiles?.[0].path).toBe('large.dat')
  })

  it('后台任务：仅运行中计入内容；ref 集合变化才唤醒，状态变化不唤醒；分区位于子代理与计划之间', async () => {
    const running = { ref: 'psn_a', command: 'node server.js', state: 'running' as const, exitCode: null, stoppedByUser: false, destructive: false, startedAt: 1, endedAt: null }
    const exited = { ...running, state: 'exited' as const, exitCode: 0, endedAt: 2 }
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'process:list') return useBackgroundTaskStore.getState().bySession.sess_1 ?? []
      if (channel === 'workspace:read-active-plan') return undefined
      return { diffs: [], reviews: {} }
    })
    act(() => useBackgroundTaskStore.setState({ bySession: { sess_1: [exited] } }))
    const view = panel(); await flush()
    expect(view.container.querySelector('.session-status-rail')?.getAttribute('data-empty')).toBe('true')

    act(() => useBackgroundTaskStore.setState({ bySession: { sess_1: [running] } }))
    await flush()
    expect(view.container.querySelector('.session-status')?.getAttribute('data-expanded')).toBe('true')
    expect(view.container.querySelector('[aria-label="后台任务"]')).not.toBeNull()

    click(view.container.querySelector('.session-status__collapse')!)
    act(() => useBackgroundTaskStore.setState({ bySession: { sess_1: [exited] } }))
    await flush()
    expect(view.container.querySelector('.session-status-rail')?.getAttribute('data-expanded')).toBe('false')

    // 手动收起后新后台任务到达不强行弹开，保持用户收起偏好
    act(() => useBackgroundTaskStore.setState({ bySession: { sess_1: [exited, { ...running, ref: 'psn_b' }] } }))
    await flush()
    expect(view.container.querySelector('.session-status')?.getAttribute('data-expanded')).toBe('false')

    act(() => useTodoStore.getState().setSessionTodos('sess_1', todos))
    act(() => useSubagentProjectionStore.getState().hydrateParent('sess_1', [{ childSessionId: 'child-1', childRunId: 'run-child', parentSessionId: 'sess_1', parentToolCallId: 'task-1', profile: { profileId: 'inspector', name: '核验者', permissionCeiling: 'read_only' }, status: 'running', execution: 'background_read_only', artifactCount: 0, nickname: '柠檬', title: '核验页面' }]))
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'process:list') return useBackgroundTaskStore.getState().bySession.sess_1 ?? []
      if (channel === 'workspace:read-active-plan') return plan
      return { diffs: [], reviews: {} }
    })
    act(() => useChatStore.setState({ messages: [{ ...message('save'), blocks: [{ type: 'tool', toolName: 'save_plan', toolCallId: 'plan-1', arguments: { title: '番茄钟' }, status: 'success' }] }] }))
    await flush()
    expect([...view.container.querySelectorAll('.session-status__section')].map(el => el.getAttribute('aria-label')))
      .toEqual(['总览入口', '任务清单', '子代理', '后台任务', '计划'])
    view.unmount()
  })

  it('无改动会话点击变更审查可正常打开审阅页签（浮层与窄屏均生效）', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'process:list') return []
      if (channel === 'workspace:read-active-plan') return undefined
      if (channel === 'get-session-diffs') return { diffs: [], reviews: {}, skippedFiles: [], messageIdByFile: {} }
      return { diffs: [], reviews: {} }
    })
    const slot = document.createElement('div')
    document.body.appendChild(slot)
    const view = panel({ headerSlot: slot }); await flush()
    click(slot.querySelector<HTMLButtonElement>('.session-status__topbar-capsule')!)
    click(view.container.querySelector<HTMLButtonElement>('.session-status__entry')!)
    expect(useLayoutStore.getState()).toMatchObject({
      inspectorOpen: true,
      inspectorSurface: 'standard',
      inspectorTab: 'review',
      reviewTarget: null
    })
    view.unmount()
    slot.remove()

    useLayoutStore.getState().openStatus('sess_1')
    const narrow = panel({ surface: 'inspector' }); await flush()
    click(narrow.container.querySelector<HTMLButtonElement>('.session-status__entry')!)
    expect(useLayoutStore.getState()).toMatchObject({
      inspectorOpen: true,
      inspectorSurface: 'standard',
      inspectorTab: 'review',
      statusSessionId: null
    })
    narrow.unmount()
  })

  it('仅有运行中后台任务的会话冷挂载时也能主动拉取列表并自动展开', async () => {
    const running = { ref: 'psn_cold', command: 'node worker.js', state: 'running' as const, exitCode: null, stoppedByUser: false, destructive: false, startedAt: 1, endedAt: null }
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'process:list') return [running]
      if (channel === 'workspace:read-active-plan') return undefined
      return { diffs: [], reviews: {} }
    })
    const view = panel(); await flush()
    expect(invoke).toHaveBeenCalledWith('process:list', { sessionId: 'sess_1' })
    expect(view.container.querySelector('.session-status')?.getAttribute('data-expanded')).toBe('true')
    expect(view.container.querySelector('[aria-label="后台任务"]')).not.toBeNull()
    view.unmount()
  })
})
