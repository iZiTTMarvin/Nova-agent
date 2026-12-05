// @vitest-environment jsdom

import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ModeSwitch } from '../../../src/renderer/features/mode-switch/ModeSwitch'
import { createComposerSkillTrigger } from '../../../src/renderer/features/skills/composerSkillTrigger'
import type { ChatComposerTrigger } from '@astryxdesign/core/Chat'
import { useSettingsStore } from '../../../src/renderer/stores/useSettingsStore'
import { act, renderDom, waitFor } from './renderDom'

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(element =>
    element.textContent?.includes(label)
  )
  if (!button) throw new Error(`button not found: ${label}`)
  return button
}

describe('ModeSwitch 工作流菜单', () => {
  let dismissPilotEntryGuide: ReturnType<typeof vi.fn>

  beforeEach(() => {
    dismissPilotEntryGuide = vi.fn()
    useSettingsStore.setState({ currentMode: 'default', dismissPilotEntryGuide })
    vi.clearAllMocks()
  })

  it('默认模式显示常驻模式入口且不挂载 active-mode-chip；从模式菜单选择计划后显示中文标签', async () => {
    const originalSetMode = useSettingsStore.getState().setMode
    const setMode = vi.fn(async () => {
      useSettingsStore.setState({ currentMode: 'plan' })
    })
    useSettingsStore.setState({ setMode })

    try {
      const renderer = renderDom(<ModeSwitch />)
      expect(renderer.container.querySelector('[data-testid="active-mode-chip"]')).toBeNull()
      const modeTrigger = renderer.container.querySelector<HTMLButtonElement>('[data-testid="mode-switch-trigger"]')
      expect(modeTrigger).not.toBeNull()
      expect(modeTrigger?.textContent).toContain('默认')
      act(() => {
        modeTrigger?.click()
      })
      await waitFor(() => Array.from(renderer.container.querySelectorAll('[role="option"]')).some(button => button.textContent?.includes('计划模式') ?? false))
      await act(async () => {
        findButton(renderer.container, '计划模式').click()
        await Promise.resolve()
      })

      expect(setMode).toHaveBeenCalledWith('plan')
      expect(useSettingsStore.getState().currentMode).toBe('plan')
      expect(renderer.container.querySelector('[data-testid="active-mode-chip"]')).not.toBeNull()
      expect(renderer.container.querySelector('.mode-switch__chip-label')?.textContent).toBe('计划')
      renderer.unmount()
    } finally {
      useSettingsStore.setState({ setMode: originalSetMode })
    }
  })

  it('＋内引用文件复用文件 Trigger 的 Token 结果，打开菜单本身不选中内容', async () => {
    const fileTrigger: ChatComposerTrigger = {
      character: '@',
      searchSource: {
        bootstrap: () => [],
        search: () => [{ id: 'file:src/a.ts', label: 'src/a.ts' }]
      },
      onSelect: () => ({ value: '@src/a.ts', label: '@src/a.ts', variant: 'blue' })
    }
    let inserted: unknown = null
    const onSelectTriggerItem = vi.fn((trigger: ChatComposerTrigger, item: Parameters<ChatComposerTrigger['onSelect']>[0]) => {
      inserted = trigger.onSelect(item)
    })
    const renderer = renderDom(<ModeSwitch fileTrigger={fileTrigger} onSelectTriggerItem={onSelectTriggerItem} />)

    act(() => renderer.container.querySelector<HTMLButtonElement>('[aria-label="添加"]')!.click())
    await waitFor(() => Array.from(renderer.container.querySelectorAll('button')).some(button => button.textContent?.includes('引用文件') ?? false))
    expect(onSelectTriggerItem).not.toHaveBeenCalled()
    act(() => findButton(renderer.container, '引用文件').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })))
    await waitFor(() => Array.from(renderer.container.querySelectorAll('button')).some(button => button.textContent === 'src/a.ts'))
    act(() => findButton(renderer.container, 'src/a.ts').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })))

    expect(onSelectTriggerItem).toHaveBeenCalledWith(fileTrigger, expect.objectContaining({ id: 'file:src/a.ts' }))
    expect(inserted).toEqual({ value: '@src/a.ts', label: '@src/a.ts', variant: 'blue' })
    renderer.unmount()
  })

  it('＋内的 plan 与斜杠入口调用同一个计划模式动作，不生成技能芯片', async () => {
    const onSelectPlan = vi.fn()
    const skillTrigger = createComposerSkillTrigger(() => [], { onSelectPlan })
    const onSelectTriggerItem = (trigger: ChatComposerTrigger, item: Parameters<ChatComposerTrigger['onSelect']>[0]) => {
      expect(trigger.onSelect(item)).toBe('')
    }
    const renderer = renderDom(<ModeSwitch skillTrigger={skillTrigger} onSelectTriggerItem={onSelectTriggerItem} />)

    act(() => renderer.container.querySelector<HTMLButtonElement>('[aria-label="添加"]')!.click())
    await waitFor(() => Array.from(renderer.container.querySelectorAll('button')).some(button => button.textContent?.includes('技能与命令') ?? false))
    act(() => findButton(renderer.container, '技能与命令').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })))
    await waitFor(() => Array.from(renderer.container.querySelectorAll('[role="option"]')).some(button => button.textContent?.includes('plan') ?? false))
    act(() => findButton(renderer.container, '/plan').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })))

    expect(onSelectPlan).toHaveBeenCalledTimes(1)
    renderer.unmount()
  })

  it('明确退出领航后关闭普通模式中的后续推荐', async () => {
    const originalSetMode = useSettingsStore.getState().setMode
    const setMode = vi.fn(async (mode: 'default' | 'plan' | 'pilot') => {
      useSettingsStore.setState({ currentMode: mode })
    })
    useSettingsStore.setState({ currentMode: 'pilot', setMode })

    try {
      const renderer = renderDom(<ModeSwitch />)
      await act(async () => {
        renderer.container.querySelector<HTMLButtonElement>('[aria-label="退出 领航"]')?.click()
        await Promise.resolve()
      })

      expect(setMode).toHaveBeenCalledWith('default')
      expect(dismissPilotEntryGuide).toHaveBeenCalledTimes(1)
      renderer.unmount()
    } finally {
      useSettingsStore.setState({ setMode: originalSetMode })
    }
  })

  it('计划标签可通过关闭按钮返回默认模式', async () => {
    const originalSetMode = useSettingsStore.getState().setMode
    const setMode = vi.fn(async (mode: 'default' | 'plan' | 'pilot') => {
      useSettingsStore.setState({ currentMode: mode })
    })
    useSettingsStore.setState({ currentMode: 'plan', setMode })

    try {
      const renderer = renderDom(<ModeSwitch />)
      expect(renderer.container.querySelector('[data-testid="active-mode-chip"]')).not.toBeNull()
      await act(async () => {
        renderer.container.querySelector<HTMLButtonElement>('[aria-label="退出 计划"]')?.click()
        await Promise.resolve()
      })

      expect(setMode).toHaveBeenCalledWith('default')
      expect(dismissPilotEntryGuide).not.toHaveBeenCalled()
      expect(useSettingsStore.getState().currentMode).toBe('default')
      expect(renderer.container.querySelectorAll('[data-testid="active-mode-chip"]')).toHaveLength(0)
      renderer.unmount()
    } finally {
      useSettingsStore.setState({ setMode: originalSetMode })
    }
  })
})
