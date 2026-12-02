// @vitest-environment jsdom

import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelSelector } from '../../../src/renderer/features/chat/model-selector'
import { resetSettingsStoreForTests, useSettingsStore } from '../../../src/renderer/stores/useSettingsStore'
import { resetWorkspaceStoreForTests, useWorkspaceStore } from '../../../src/renderer/stores/useWorkspaceStore'
import { createProviderFromPreset, type LlmRegistry, type ProviderConfig } from '../../../src/shared/config/llmRegistry'
import { act, renderDom } from './renderDom'

vi.mock('@astryxdesign/core/Popover', () => ({
  Popover: ({ children, content, isOpen, onOpenChange }: {
    children: React.ReactNode
    content: React.ReactNode
    isOpen?: boolean
    onOpenChange?: (open: boolean) => void
  }) => (
    <div>
      <div onClick={() => onOpenChange?.(!isOpen)}>{children}</div>
      {isOpen ? content : null}
    </div>
  )
}))

function registryWithModels(): LlmRegistry {
  const glm = createProviderFromPreset('glm', 'glm-key')
  glm.id = 'glm'
  glm.models = [{ id: 'glm-53', modelId: 'glm-5.3', displayName: 'GLM-5.3' }]

  const minimax = createProviderFromPreset('minimax', 'minimax-key')
  minimax.id = 'minimax'
  minimax.models = [
    { id: 'm3', modelId: 'MiniMax-M3', displayName: 'MiniMax-M3' },
    { id: 'm3-fast', modelId: 'MiniMax-M3-fast', displayName: 'MiniMax-M3-fast' }
  ]

  return {
    version: 2,
    providers: [glm, minimax],
    activeModel: { providerId: 'glm', modelEntryId: 'glm-53' }
  }
}

function customProvider(id: string, name: string, modelEntryId: string): ProviderConfig {
  return {
    id,
    name,
    baseUrl: 'https://example.com/v1',
    apiKey: 'key',
    enabled: true,
    models: [{ id: modelEntryId, modelId: 'kimi-k3.1-pro', displayName: 'kimi-k3.1-pro' }]
  }
}

function findRow(container: HTMLElement, name: string): HTMLButtonElement {
  const row = [...container.querySelectorAll<HTMLButtonElement>('.ms-list .ms-row[role="option"]')]
    .find(candidate => candidate.querySelector('.ms-row__name')?.textContent === name)
  if (!row) throw new Error(`model row not found: ${name}`)
  return row
}

function openPopover(container: HTMLElement) {
  act(() => {
    container.querySelector<HTMLButtonElement>('.model-selector__trigger')!.click()
  })
}

function openProviderFlyout(container: HTMLElement) {
  act(() => {
    container.querySelector<HTMLButtonElement>('.ms-chip')!.click()
  })
}

function typeSearch(container: HTMLElement, value: string) {
  const input = container.querySelector<HTMLInputElement>('.ms-search input')!
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('ModelSelector', () => {
  const setActiveModel = vi.fn(async () => {})
  const setSessionModel = vi.fn(async () => {})

  beforeEach(() => {
    resetSettingsStoreForTests()
    resetWorkspaceStoreForTests()
    vi.clearAllMocks()
    useSettingsStore.setState({ setActiveModel })
    useWorkspaceStore.setState({ setSessionModel })
  })

  it('弹窗扁平展示当前服务商模型，思考强度合并于底部且触发器带档位后缀', () => {
    useSettingsStore.setState({ llmRegistry: registryWithModels() })
    useWorkspaceStore.setState({
      currentSessionId: 'session-1',
      activeModelRef: { providerId: 'glm', modelEntryId: 'glm-53' }
    })

    const renderer = renderDom(<ModelSelector />)
    openPopover(renderer.container)

    expect(renderer.container.querySelector('.model-selector__label')?.textContent).toBe('GLM-5.3')
    expect(renderer.container.querySelector('.model-selector__effort')?.textContent).toBe('· Max')
    const rows = [...renderer.container.querySelectorAll('.ms-list .ms-row[role="option"]')]
    expect(rows.map(row => row.querySelector('.ms-row__name')?.textContent)).toEqual(['GLM-5.3'])
    expect(renderer.container.querySelector('.effort-panel__value')?.textContent).toBe('Max')
    expect(renderer.container.querySelector('[role="slider"]')?.getAttribute('aria-valuemax')).toBe('2')
    renderer.unmount()
  })

  it('有会话时模型写入会话覆盖，而不是改成全局 activeModel', async () => {
    useSettingsStore.setState({ llmRegistry: registryWithModels() })
    useWorkspaceStore.setState({
      currentSessionId: 'session-1',
      activeModelRef: { providerId: 'glm', modelEntryId: 'glm-53' }
    })

    const renderer = renderDom(<ModelSelector />)
    openPopover(renderer.container)
    openProviderFlyout(renderer.container)
    act(() => {
      renderer.container.querySelectorAll<HTMLButtonElement>('.ms-fly .ms-row')[1]!.click()
    })
    await act(async () => {
      findRow(renderer.container, 'MiniMax-M3').click()
      await Promise.resolve()
    })

    expect(setSessionModel).toHaveBeenCalledWith({ providerId: 'minimax', modelEntryId: 'm3' })
    expect(setActiveModel).not.toHaveBeenCalled()
    renderer.unmount()
  })

  it('无会话时模型选择写入全局最近选择，且弹窗不出现思考强度', async () => {
    useSettingsStore.setState({ llmRegistry: registryWithModels() })
    useWorkspaceStore.setState({ currentSessionId: null, activeModelRef: null })

    const renderer = renderDom(<ModelSelector />)
    openPopover(renderer.container)
    expect(renderer.container.querySelector('.effort-panel')).toBeNull()
    expect(renderer.container.querySelector('.model-selector__effort')).toBeNull()
    openProviderFlyout(renderer.container)
    act(() => {
      renderer.container.querySelectorAll<HTMLButtonElement>('.ms-fly .ms-row')[1]!.click()
    })
    await act(async () => {
      findRow(renderer.container, 'MiniMax-M3').click()
      await Promise.resolve()
    })

    expect(setActiveModel).toHaveBeenCalledWith('minimax', 'm3')
    expect(setSessionModel).not.toHaveBeenCalled()
    renderer.unmount()
  })

  it('连按 Esc 先收二级列表再关弹窗，不吞按键', () => {
    useSettingsStore.setState({ llmRegistry: registryWithModels() })
    useWorkspaceStore.setState({
      currentSessionId: 'session-1',
      activeModelRef: { providerId: 'glm', modelEntryId: 'glm-53' }
    })

    const renderer = renderDom(<ModelSelector />)
    openPopover(renderer.container)
    openProviderFlyout(renderer.container)
    expect(renderer.container.querySelector('.ms-fly')).not.toBeNull()

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(renderer.container.querySelector('.ms-panel')).toBeNull()
    renderer.unmount()
  })

  it('跨服务商搜索同名模型靠服务商小标区分，选中同时切换服务商与模型', async () => {
    useSettingsStore.setState({
      llmRegistry: {
        version: 2,
        providers: [customProvider('p1', 'Kimi 官方', 'k-a'), customProvider('p2', 'Kimi 中转', 'k-b')],
        activeModel: { providerId: 'p1', modelEntryId: 'k-a' }
      }
    })
    useWorkspaceStore.setState({
      currentSessionId: 'session-1',
      activeModelRef: { providerId: 'p1', modelEntryId: 'k-a' }
    })

    const renderer = renderDom(<ModelSelector />)
    openPopover(renderer.container)
    typeSearch(renderer.container, 'kimi')

    const rows = [...renderer.container.querySelectorAll<HTMLButtonElement>('.ms-list .ms-row[role="option"]')]
    expect(rows).toHaveLength(2)
    expect(rows.map(row => row.querySelector('.ms-row__meta')?.textContent)).toEqual(['Kimi 官方', 'Kimi 中转'])
    expect(renderer.container.querySelector('.ms-chip__name')?.textContent).toBe('全部服务商')

    await act(async () => {
      rows[1]!.click()
      await Promise.resolve()
    })

    expect(setSessionModel).toHaveBeenCalledWith({ providerId: 'p2', modelEntryId: 'k-b' })
    expect(renderer.container.querySelector<HTMLInputElement>('.ms-search input')?.value).toBe('')
    expect([...renderer.container.querySelectorAll('.ms-list .ms-row[role="option"]')]).toHaveLength(1)
    renderer.unmount()
  })
})