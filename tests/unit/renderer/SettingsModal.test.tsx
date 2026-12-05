// @vitest-environment jsdom

import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsModal } from '../../../src/renderer/features/settings/SettingsModal'
import { useSettingsStore, resetSettingsStoreForTests } from '../../../src/renderer/stores/useSettingsStore'
import { GET_APP_UPDATE_STATE } from '../../../src/shared/ipc/channels'
import { createNovaSkillMock } from './_novaSkillMock'
import { renderDom, act, waitFor } from './renderDom'

describe('SettingsModal 设置导航与视觉样式', () => {
  beforeEach(() => {
    resetSettingsStoreForTests()
    sessionStorage.clear()
    Object.defineProperty(window, 'scrollTo', {
      configurable: true,
      value: vi.fn()
    })
    const escapeCss = (value: string): string => value.replace(/[^a-zA-Z0-9_-]/g, '\\$&')
    if (typeof CSS === 'undefined') {
      Object.defineProperty(globalThis, 'CSS', {
        configurable: true,
        value: { escape: escapeCss }
      })
    } else {
      Object.defineProperty(CSS, 'escape', {
        configurable: true,
        value: escapeCss
      })
    }
    if (typeof HTMLDialogElement !== 'undefined') {
      Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
        configurable: true,
        value() {
          this.open = true
        }
      })
      Object.defineProperty(HTMLDialogElement.prototype, 'close', {
        configurable: true,
        value() {
          this.open = false
        }
      })
    }
    global.window.api = {
      invoke: vi.fn((channel: string) => {
        if (channel === 'settings:get') {
          return Promise.resolve({
            defaultMode: 'default',
            defaultPermissionMode: 'request_approval',
            defaultShell: '',
            persistentShellSessions: true,
            maxToolRounds: 100,
            editorFontSize: 13,
            editorFontFamily: 'monospace',
            theme: 'system',
            diffAutoExpand: false
          })
        }
        if (channel === 'load-llm-registry') {
          return Promise.resolve(null)
        }
        if (channel === GET_APP_UPDATE_STATE) {
          return Promise.resolve(null)
        }
        if (channel === 'subagents:list') {
          return Promise.resolve({ items: [], diagnostics: [], tools: [] })
        }
        return Promise.resolve(undefined)
      }),
      on: vi.fn(() => () => {}),
      removeAllListeners: vi.fn()
    } as never
    window.nova = { skill: createNovaSkillMock() } as never
  })

  it('未打开时不渲染任何内容', () => {
    useSettingsStore.setState({ isConfigModalOpen: false })
    const { container, unmount } = renderDom(<SettingsModal />)
    expect(container.innerHTML).toBe('')
    unmount()
  })

  it('打开时渲染「← 返回应用」按钮以及偏好、能力、系统三个分组', async () => {
    useSettingsStore.setState({ isConfigModalOpen: true })
    const { container, unmount } = renderDom(<SettingsModal />)

    const backButton = container.querySelector('.settings-shell__back')
    expect(backButton).not.toBeNull()
    expect(backButton?.textContent).toContain('返回应用')
    expect(container.querySelector('.settings-shell__titlebar')).not.toBeNull()
    expect(container.querySelector('.content-topbar__btn--minimize')).not.toBeNull()
    expect(container.querySelector('.content-topbar__btn--maximize')).not.toBeNull()
    expect(container.querySelector('.content-topbar__btn--close')).not.toBeNull()

    const groupTitles = [...container.querySelectorAll('.settings-nav__group-title')].map(
      el => el.textContent?.trim()
    )
    expect(groupTitles).toEqual(['偏好', '能力', '系统'])

    // 检查联网搜索带有 Beta 徽标
    const betaBadge = container.querySelector('.settings-nav__item-badge')
    expect(betaBadge).not.toBeNull()
    expect(betaBadge?.textContent).toBe('Beta')

    // 检查所有 10 个板块均已渲染为选项
    const itemLabels = [...container.querySelectorAll('.settings-nav__item-label')].map(
      el => el.textContent?.trim()
    )
    expect(itemLabels).toContain('通用')
    expect(itemLabels).toContain('模型')
    expect(itemLabels).toContain('子 Agent')
    expect(itemLabels).toContain('记忆')
    expect(itemLabels).toContain('规则')
    expect(itemLabels).toContain('领航模式')
    expect(itemLabels).toContain('技能')
    expect(itemLabels).toContain('代码索引')
    expect(itemLabels).toContain('联网搜索')
    expect(itemLabels).toContain('权限与能力')
    expect(itemLabels).toContain('数据与存储')

    unmount()
  })

  it('点击导航项切换选中态并更新右侧标题与内容', async () => {
    useSettingsStore.setState({ isConfigModalOpen: true })
    const { container, unmount } = renderDom(<SettingsModal />)

    // 默认通用处于选中态
    let selectedItem = container.querySelector('.settings-nav__item--selected')
    expect(selectedItem?.textContent).toContain('通用')
    expect(container.querySelector('.settings-shell__title')?.textContent).toBe('通用')

    // 查找「模型」按钮并点击
    const modelButton = [...container.querySelectorAll<HTMLButtonElement>('.settings-nav__item')].find(
      btn => btn.textContent?.includes('模型')
    )
    expect(modelButton).toBeDefined()

    await act(async () => {
      modelButton!.click()
    })

    selectedItem = container.querySelector('.settings-nav__item--selected')
    expect(selectedItem?.textContent).toContain('模型')
    expect(container.querySelector('.settings-shell__title')?.textContent).toBe('模型')

    unmount()
  })

  it('支持方向键与键盘导航切换分区', async () => {
    useSettingsStore.setState({ isConfigModalOpen: true })
    const { container, unmount } = renderDom(<SettingsModal />)

    const generalButton = [...container.querySelectorAll<HTMLButtonElement>('.settings-nav__item')].find(
      btn => btn.textContent?.includes('通用')
    )!

    // 按 ArrowDown 键应该切换到下一个条目（模型）
    await act(async () => {
      generalButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })

    expect(container.querySelector('.settings-nav__item--selected')?.textContent).toContain('模型')
    expect(container.querySelector('.settings-shell__title')?.textContent).toBe('模型')

    // 按 End 键应该切换到最后一个条目（诊断）
    await act(async () => {
      generalButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    })

    expect(container.querySelector('.settings-nav__item--selected')?.textContent).toContain('诊断')
    expect(container.querySelector('.settings-shell__title')?.textContent).toBe('诊断')

    unmount()
  })

  it('侧栏搜索按名称、描述与关键词过滤分区，回车进入首个结果', async () => {
    useSettingsStore.setState({ isConfigModalOpen: true })
    const { container, unmount } = renderDom(<SettingsModal />)
    const search = container.querySelector<HTMLInputElement>('.settings-search__input')!
    const type = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, value)
        search.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const labels = () => [...container.querySelectorAll('.settings-nav__item-label')].map(el => el.textContent)

    await type('THEME')
    expect(labels()).toEqual(['通用'])

    await type('Tavily')
    expect(labels()).toEqual(['联网搜索'])
    expect(container.querySelectorAll('.settings-nav__group-title')).toHaveLength(1)
    // 当前分区被过滤掉时，Tab 落点交给首个可见项
    expect(container.querySelector('.settings-nav__item')?.getAttribute('tabindex')).toBe('0')

    await act(async () => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(container.querySelector('.settings-shell__title')?.textContent).toBe('联网搜索')

    await type('不存在的设置项')
    expect(labels()).toEqual([])
    expect(container.textContent).toContain('没有匹配的设置')
    unmount()
  })

  it('点击「返回应用」按钮触发关闭设置', async () => {
    useSettingsStore.setState({ isConfigModalOpen: true })
    const { container, unmount } = renderDom(<SettingsModal />)

    const backButton = container.querySelector<HTMLButtonElement>('.settings-shell__back')!
    await act(async () => {
      backButton.click()
    })

    expect(useSettingsStore.getState().isConfigModalOpen).toBe(false)
    unmount()
  })

  it('嵌套对话框先消费 Escape，第二次才关闭设置壳', async () => {
    useSettingsStore.setState({ isConfigModalOpen: true })
    const { container, unmount } = renderDom(<SettingsModal />)
    const settingsDialog = container.querySelector<HTMLDialogElement>('dialog.settings-shell')!
    const nestedDialog = document.createElement('dialog')
    nestedDialog.open = true
    settingsDialog.appendChild(nestedDialog)
    // 真实按键下子 Dialog 会在冒泡到壳层前先卸载，壳层不能再靠 DOM 现状判断归属。
    nestedDialog.addEventListener('keydown', () => nestedDialog.remove())

    await act(async () => {
      nestedDialog.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true
      }))
    })
    expect(useSettingsStore.getState().isConfigModalOpen).toBe(true)

    nestedDialog.remove()
    await act(async () => {
      settingsDialog.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true
      }))
    })
    expect(useSettingsStore.getState().isConfigModalOpen).toBe(false)
    unmount()
  })

  it('切换分区保活已访问面板，再次进入不重挂载，关闭后整体卸载', async () => {
    useSettingsStore.setState({ isConfigModalOpen: true })
    const invoke = window.api.invoke as ReturnType<typeof vi.fn>
    const { container, unmount } = renderDom(<SettingsModal />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(container.querySelectorAll('.settings-shell__tab')).toHaveLength(1)
    expect(container.querySelector('.settings-shell__tab--enter')).not.toBeNull()
    const settingsGetOnMount = invoke.mock.calls.filter(call => call[0] === 'settings:get').length

    const modelButton = [...container.querySelectorAll<HTMLButtonElement>('.settings-nav__item')].find(
      btn => btn.textContent?.includes('模型')
    )!
    await act(async () => {
      modelButton.click()
      await new Promise<void>(resolve => {
        requestAnimationFrame(() => resolve())
      })
    })

    const tabsAfterSwitch = [...container.querySelectorAll<HTMLElement>('.settings-shell__tab')]
    expect(tabsAfterSwitch).toHaveLength(2)
    expect(tabsAfterSwitch.filter(tab => tab.hidden)).toHaveLength(1)
    expect(container.querySelector('.settings-shell__tab:not([hidden])')?.className).toContain(
      'settings-shell__tab--enter'
    )

    const generalButton = [...container.querySelectorAll<HTMLButtonElement>('.settings-nav__item')].find(
      btn => btn.textContent?.includes('通用')
    )!
    await act(async () => {
      generalButton.click()
    })

    expect(container.querySelectorAll('.settings-shell__tab')).toHaveLength(2)
    expect(invoke.mock.calls.filter(call => call[0] === 'settings:get').length).toBe(settingsGetOnMount)

    await act(async () => {
      container.querySelector<HTMLButtonElement>('.settings-shell__back')!.click()
    })
    expect(container.querySelector('.settings-shell__tab')).toBeNull()
    unmount()
  })

  it('技能分区挂载只读取当前列表，不触发全量扫描', async () => {
    useSettingsStore.setState({ isConfigModalOpen: true, currentProject: 'D:\\workspace' })
    const { container, unmount } = renderDom(<SettingsModal />)
    const skillsButton = [...container.querySelectorAll<HTMLButtonElement>('.settings-nav__item')].find(
      btn => btn.textContent?.includes('技能')
    )!
    await act(async () => {
      skillsButton.click()
      await vi.dynamicImportSettled()
    })
    // 面板按需加载：等它真正挂载后再断言，避免断言落在加载完成之前
    await waitFor(() => vi.mocked(window.nova.skill.list).mock.calls.length > 0)

    expect(window.nova.skill.list).toHaveBeenCalled()
    expect(window.nova.skill.reload).not.toHaveBeenCalled()
    unmount()
  })

  it('openPilotSettings 唤起并切到领航模式分区', async () => {
    useSettingsStore.setState({ isConfigModalOpen: false })
    const { container, unmount } = renderDom(<SettingsModal />)

    await act(async () => {
      useSettingsStore.getState().openPilotSettings()
    })

    const selectedItem = container.querySelector('.settings-nav__item--selected')
    expect(selectedItem?.textContent).toContain('领航模式')
    expect(container.querySelector('.settings-shell__title')?.textContent).toBe('领航模式')
    unmount()
  })
})
