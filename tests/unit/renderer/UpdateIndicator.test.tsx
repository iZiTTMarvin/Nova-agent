// @vitest-environment jsdom

import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SidebarChrome } from '../../../src/renderer/components/Sidebar'
import { resetLayoutStoreForTests, useLayoutStore } from '../../../src/renderer/stores/useLayoutStore'
import { UpdateIndicator } from '../../../src/renderer/features/update/UpdateIndicator'
import type { AppUpdateInfo, AppUpdateSnapshot } from '../../../src/shared/update'
import { act, renderDom } from './renderDom'

const releaseInfo: AppUpdateInfo = {
  version: '0.1.2',
  releaseName: '春季更新',
  releaseDate: '2026-08-28T00:00:00.000Z',
  releaseNotes: [
    {
      version: '0.1.2',
      note: '## 新功能\n\n- 支持 **安全更新**\n- 优化会话体验'
    }
  ]
}

function availableSnapshot(): AppUpdateSnapshot {
  return {
    status: 'available',
    currentVersion: '0.1.1',
    update: releaseInfo
  }
}

function getTrigger(container: HTMLElement): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>('.app-update-indicator__trigger')!
}

describe('UpdateIndicator 应用更新入口', () => {
  const invoke = vi.fn()

  beforeEach(() => {
    resetLayoutStoreForTests()
    invoke.mockReset()
    invoke.mockResolvedValue(false)
    Object.assign(window, {
      api: {
        invoke,
        on: vi.fn(() => () => {}),
        removeAllListeners: vi.fn()
      }
    })
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('只在有更新、下载中、就绪或下载失败时显示入口', () => {
    const hiddenSnapshots: AppUpdateSnapshot[] = [
      { status: 'idle', currentVersion: '0.1.1' },
      { status: 'checking', currentVersion: '0.1.1' },
      { status: 'up-to-date', currentVersion: '0.1.1', checkedAt: '2026-08-28T00:00:00.000Z' },
      { status: 'error', operation: 'check', currentVersion: '0.1.1', message: '网络不可用' }
    ]

    for (const snapshot of hiddenSnapshots) {
      const renderer = renderDom(<UpdateIndicator snapshot={snapshot} />)
      expect(renderer.container.querySelector('.app-update-indicator__trigger')).toBeNull()
      renderer.unmount()
    }

    const renderer = renderDom(<UpdateIndicator snapshot={availableSnapshot()} />)
    const trigger = getTrigger(renderer.container)
    expect(trigger).not.toBeNull()
    expect(trigger.textContent).toBe('更新')
    renderer.unmount()
  })

  it('点击入口打开安全渲染的更新日志，单版本不重复渲染版本副标题且 aria-controls 指向弹窗', async () => {
    const renderer = renderDom(<UpdateIndicator snapshot={availableSnapshot()} />)
    const trigger = getTrigger(renderer.container)

    await act(async () => {
      trigger.click()
    })

    const popover = document.body.querySelector<HTMLElement>('.app-update-popover')
    expect(popover).not.toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(trigger.getAttribute('aria-controls')).toBe(popover?.id)
    expect(popover?.textContent).toContain('v0.1.2 更新日志')
    expect(popover?.querySelector('.app-update-popover__note-version')).toBeNull()
    expect(popover?.textContent).toContain('2026年8月28日')
    expect(popover?.textContent).toContain('安全更新')
    expect(popover?.querySelector('strong')).not.toBeNull()
    expect(popover?.querySelector('script')).toBeNull()
    expect(invoke).not.toHaveBeenCalled()

    renderer.unmount()
  })

  it('available 状态不会自动下载，用户确认后才发起下载', async () => {
    const renderer = renderDom(<UpdateIndicator snapshot={availableSnapshot()} />)
    await act(async () => {
      getTrigger(renderer.container).click()
    })

    const downloadButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.includes('下载更新'))
    expect(downloadButton).toBeDefined()
    expect(invoke).not.toHaveBeenCalled()

    await act(async () => {
      downloadButton?.click()
      await Promise.resolve()
    })

    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith('app:update:download')
    renderer.unmount()
  })

  it('从顶栏向下展开并左对齐触发按钮，窄视口下限制在可见区域内', async () => {
    const originalInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 })
    const renderer = renderDom(<UpdateIndicator snapshot={availableSnapshot()} />)
    const trigger = getTrigger(renderer.container)
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      x: 200,
      y: 7,
      width: 58,
      height: 24,
      top: 7,
      right: 258,
      bottom: 31,
      left: 200,
      toJSON: () => ({})
    })

    await act(async () => {
      trigger.click()
    })

    const popover = document.body.querySelector<HTMLElement>('.app-update-popover')
    expect(popover?.style.top).toBe('37px')
    expect(popover?.style.left).toBe('28px')
    renderer.unmount()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth })
  })

  it('下载中显示百分比标签与进度，ready 状态切换为重启更新动作', async () => {
    const downloading: AppUpdateSnapshot = {
      status: 'downloading',
      currentVersion: '0.1.1',
      update: releaseInfo,
      progress: { percent: 42.4, transferred: 424, total: 1000, bytesPerSecond: 100 }
    }
    const renderer = renderDom(<UpdateIndicator snapshot={downloading} />)
    expect(getTrigger(renderer.container).textContent).toBe('更新 42%')
    await act(async () => {
      getTrigger(renderer.container).click()
    })
    const progress = document.body.querySelector<HTMLElement>('[role="progressbar"]')
    expect(progress?.getAttribute('aria-valuenow')).toBe('42')
    expect(progress?.getAttribute('aria-valuetext')).toBe('42%')
    renderer.unmount()

    const ready: AppUpdateSnapshot = {
      status: 'ready',
      currentVersion: '0.1.1',
      update: releaseInfo
    }
    const readyRenderer = renderDom(<UpdateIndicator snapshot={ready} />)
    expect(getTrigger(readyRenderer.container).textContent).toBe('重启更新')
    await act(async () => {
      getTrigger(readyRenderer.container).click()
    })
    const installButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.includes('立即重启更新'))
    expect(installButton).toBeDefined()
    await act(async () => {
      installButton?.click()
      await Promise.resolve()
    })
    expect(invoke).toHaveBeenCalledWith('app:update:install')
    readyRenderer.unmount()
  })

  it('下载失败支持重试，Escape 与点击外部可关闭弹窗', async () => {
    const failed: AppUpdateSnapshot = {
      status: 'error',
      operation: 'download',
      currentVersion: '0.1.1',
      update: releaseInfo,
      message: '下载连接已中断'
    }
    const renderer = renderDom(<UpdateIndicator snapshot={failed} />)
    const trigger = getTrigger(renderer.container)
    await act(async () => {
      trigger.click()
    })
    expect(document.body.querySelector('.app-update-popover')?.textContent).toContain('下载连接已中断')

    const retryButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent?.includes('重试下载'))
    await act(async () => {
      retryButton?.click()
      await Promise.resolve()
    })
    expect(invoke).toHaveBeenCalledWith('app:update:download')

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.body.querySelector('.app-update-popover')).toBeNull()

    await act(async () => {
      trigger.click()
    })
    expect(document.body.querySelector('.app-update-popover')).not.toBeNull()
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(document.body.querySelector('.app-update-popover')).toBeNull()
    renderer.unmount()
  })

  it('弹窗在侧栏布局变化后仍贴合触发按钮', async () => {
    const renderer = renderDom(<SidebarChrome updateSnapshot={availableSnapshot()} />)
    await act(async () => {
      await Promise.resolve()
    })
    const trigger = getTrigger(renderer.container)
    vi.spyOn(trigger, 'getBoundingClientRect').mockImplementation(() => {
      const left = useLayoutStore.getState().sidebarCollapsed ? 100 : 20
      return {
        x: left,
        y: 7,
        width: 58,
        height: 24,
        top: 7,
        right: left + 58,
        bottom: 31,
        left,
        toJSON: () => ({})
      }
    })

    await act(async () => {
      trigger.click()
    })
    const popover = document.body.querySelector<HTMLElement>('.app-update-popover')
    expect(popover?.style.left).toBe('20px')

    await act(async () => {
      useLayoutStore.getState().toggleSidebar()
      await new Promise<void>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      })
    })
    expect(popover?.style.left).toBe('100px')
    renderer.unmount()
  })

  it('更新入口位于侧栏顶行右侧，折叠后仍保留在常驻 chrome 中', async () => {
    const renderer = renderDom(<SidebarChrome updateSnapshot={availableSnapshot()} />)
    const chrome = renderer.container.querySelector<HTMLElement>('.sidebar-chrome')
    const updateSlot = renderer.container.querySelector<HTMLElement>('.sidebar-topbar__update')
    expect(chrome?.classList.contains('sidebar-chrome--collapsed')).toBe(false)
    expect(updateSlot?.querySelector('.app-update-indicator__trigger')?.textContent).toBe('更新')

    await act(async () => {
      useLayoutStore.getState().toggleSidebar()
    })
    expect(chrome?.classList.contains('sidebar-chrome--collapsed')).toBe(true)
    expect(chrome?.querySelector('.app-update-indicator__trigger')).not.toBeNull()

    renderer.unmount()
  })
})
