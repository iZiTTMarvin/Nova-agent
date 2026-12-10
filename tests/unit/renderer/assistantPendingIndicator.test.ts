// @vitest-environment jsdom

import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AssistantPendingIndicator,
  NOVA_LEARNING_WORKING_MESSAGES,
  NOVA_WORKING_MESSAGES,
  describeRunPhase,
  pickNonRepeatingWorkingMessage
} from '../../../src/renderer/features/chat/AssistantPendingIndicator'
import {
  NOVA_WORKING_ORB_CYCLE_SEC,
  resolveNovaOrbPhase
} from '../../../src/renderer/features/chat/NovaWorkingOrb'
import { makeRunSnapshot } from './runSnapshotFixture'
import { act, renderDom } from './renderDom'

describe('AssistantPendingIndicator', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('工作文案保持 10 条，并保证下一条不会和上一条重复', () => {
    expect(NOVA_WORKING_MESSAGES).toHaveLength(10)
    expect(NOVA_WORKING_MESSAGES.join('\n')).not.toMatch(/进程已暂停/)

    for (const previous of NOVA_WORKING_MESSAGES) {
      expect(pickNonRepeatingWorkingMessage(previous, () => 0)).not.toBe(previous)
      expect(pickNonRepeatingWorkingMessage(previous, () => 0.999999)).not.toBe(previous)
    }
  })

  it('不同实例各自拥有文案轮播状态', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)

    const first = renderDom(React.createElement(AssistantPendingIndicator))
    const second = renderDom(React.createElement(AssistantPendingIndicator))
    expect(first.container.querySelector('.nova-working-indicator__copy')?.textContent)
      .toBe(NOVA_WORKING_MESSAGES[0])
    expect(second.container.querySelector('.nova-working-indicator__copy')?.textContent)
      .toBe(NOVA_WORKING_MESSAGES[0])

    second.unmount()
    first.unmount()
  })

  it('阶段文案来自运行快照：执行中的工具优先于思考，新一轮未建立运行时为发送中', () => {
    const running = makeRunSnapshot({ sessionId: 's1' })
    expect(describeRunPhase(running)).toBe('正在思考')
    expect(describeRunPhase({
      ...running,
      toolCommits: [{ toolCallId: 't1', toolName: 'bash', phase: 'executing', idempotent: false, updatedAt: 1 }]
    })).toBe('正在执行 bash')
    expect(describeRunPhase({
      ...running,
      toolCommits: [
        { toolCallId: 't1', toolName: 'read', phase: 'executing', idempotent: true, updatedAt: 1 },
        { toolCallId: 't2', toolName: 'grep', phase: 'executing', idempotent: true, updatedAt: 1 },
        { toolCallId: 't0', toolName: 'ls', phase: 'committed', idempotent: true, updatedAt: 1 }
      ]
    })).toBe('正在执行 2 个工具')
    expect(describeRunPhase({ ...running, status: 'retrying' })).toBe('正在重试')
    expect(describeRunPhase({ ...running, status: 'completed' })).toBe('正在发送')
    expect(describeRunPhase(null)).toBe('正在发送')
  })

  it('视觉层轮播工作文案，读屏只播报阶段文案，思考球挂载画布并在卸载时释放动画帧', () => {
    const cancelRaf = vi.spyOn(window, 'cancelAnimationFrame')
    const renderer = renderDom(React.createElement(AssistantPendingIndicator, { label: '正在执行 bash' }))
    const pending = renderer.container.querySelector('.assistant-pending')
    const orb = renderer.container.querySelector('.nova-working-orb')
    const canvas = orb?.querySelector('canvas.nova-working-orb__canvas')
    const label = pending?.querySelector('.assistant-pending__label')
    const copy = () => renderer.container.querySelector('.nova-working-indicator__copy')

    expect(orb?.getAttribute('data-phase')).toBe('orb')
    expect(orb?.getAttribute('aria-hidden')).toBe('true')
    expect(canvas).not.toBeNull()
    expect(label?.textContent).toBe('正在执行 bash')
    expect(label?.getAttribute('role')).toBe('status')
    expect(pending?.getAttribute('aria-live')).toBeNull()
    expect(copy()?.getAttribute('aria-hidden')).toBe('true')

    const firstCopy = copy()?.textContent
    expect(NOVA_WORKING_MESSAGES).toContain(firstCopy)
    act(() => vi.advanceTimersByTime(4600))
    expect(copy()?.textContent).not.toBe(firstCopy)

    renderer.unmount()
    expect(cancelRaf).toHaveBeenCalled()
  })

  it('思考球时间轴按 圆球滚动 → N → O → V → A → 五角星 → 圆球 循环衔接', () => {
    expect(resolveNovaOrbPhase(0)).toBe('orb')
    expect(resolveNovaOrbPhase(6.0)).toBe('orb')
    expect(resolveNovaOrbPhase(7.3)).toBe('N')
    expect(resolveNovaOrbPhase(8.4)).toBe('O')
    expect(resolveNovaOrbPhase(9.5)).toBe('V')
    expect(resolveNovaOrbPhase(10.6)).toBe('A')
    expect(resolveNovaOrbPhase(12.2)).toBe('star')
    expect(resolveNovaOrbPhase(NOVA_WORKING_ORB_CYCLE_SEC + 0.1)).toBe('orb')
  })

  it('超过 15 秒后展示运行时钟', () => {
    const now = Date.now()
    const renderer = renderDom(
      React.createElement(AssistantPendingIndicator, { turnStartedAt: now - 16_000 })
    )

    const clock = renderer.container.querySelector('.nova-working-indicator__clock')
    expect(clock).not.toBeNull()
    expect(clock?.textContent).toMatch(/16 秒/)

    renderer.unmount()
  })

  it('学习表面轮播学习专属提示文案，不混用开发态文案', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const renderer = renderDom(
      React.createElement(AssistantPendingIndicator, { surface: 'learn' })
    )
    const copy = renderer.container.querySelector('.nova-working-indicator__copy')?.textContent
    expect(NOVA_LEARNING_WORKING_MESSAGES).toContain(copy)
    expect(NOVA_WORKING_MESSAGES).not.toContain(copy)
    renderer.unmount()
  })

  it('运行未满 15 秒时不展示运行时钟', () => {
    const now = Date.now()
    const renderer = renderDom(
      React.createElement(AssistantPendingIndicator, { turnStartedAt: now - 5_000 })
    )

    expect(renderer.container.querySelector('.nova-working-indicator__clock')).toBeNull()

    renderer.unmount()
  })
})
