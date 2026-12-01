// @vitest-environment jsdom

import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceInitError } from '../../../src/renderer/components/WorkspaceInitError'
import {
  resetWorkspaceStoreForTests,
  useWorkspaceStore
} from '../../../src/renderer/stores/useWorkspaceStore'
import { resetWorkspaceDispatcherForTests } from '../../../src/renderer/stores/workspaceDispatcher'
import { act, renderDom } from './renderDom'

const workspaceState = {
  currentSessionId: null,
  currentProjectPath: null,
  defaultWorkspacePath: '',
  currentMode: 'default',
  reasoningEffortOverride: null,
  activeModelRef: null,
  availableSessions: [],
  messagesRevision: 0
}

describe('首次工作区拉取失败', () => {
  const invoke = vi.fn()
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    resetWorkspaceStoreForTests()
    resetWorkspaceDispatcherForTests()
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    Object.assign(window, {
      api: { invoke, on: vi.fn(() => () => {}), removeAllListeners: vi.fn() }
    })
  })

  it('失败时不标记为就绪，记录原因；重试成功后清掉', async () => {
    invoke.mockRejectedValueOnce(new Error('主进程未响应'))
    await useWorkspaceStore.getState().init()
    expect(useWorkspaceStore.getState().initialized).toBe(false)
    expect(useWorkspaceStore.getState().initError).toBe('主进程未响应')

    invoke.mockResolvedValue({ ...workspaceState, messagesRevision: 1 })
    await useWorkspaceStore.getState().init()
    expect(useWorkspaceStore.getState().initialized).toBe(true)
    expect(useWorkspaceStore.getState().initError).toBeNull()
    expect(invoke).toHaveBeenCalledTimes(2)
    expect(invoke).toHaveBeenLastCalledWith('workspace:get')
    consoleError.mockRestore()
  })

  it('界面显示可重试的初始化错误，成功后消失', async () => {
    invoke.mockResolvedValue({ ...workspaceState, messagesRevision: 1 })
    act(() => {
      useWorkspaceStore.setState({ initialized: false, initError: '主进程未响应' })
    })

    const renderer = renderDom(<WorkspaceInitError />)
    const alert = renderer.container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('工作区加载失败：主进程未响应')

    const retry = Array.from(renderer.container.querySelectorAll('button')).find(button => button.textContent?.includes('重试'))
    expect(retry).toBeDefined()
    await act(async () => { retry!.click() })
    expect(useWorkspaceStore.getState().initError).toBeNull()
    expect(renderer.container.querySelector('[role="alert"]')).toBeNull()
    renderer.unmount()
    consoleError.mockRestore()
  })
})
