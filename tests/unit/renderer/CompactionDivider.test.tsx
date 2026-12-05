/**
 * @vitest-environment jsdom
 */
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, describe, expect, it } from 'vitest'
import { CompactionDivider } from '../../../src/renderer/features/chat/CompactionDivider'
import { resetChatStoreForTests, useChatStore } from '../../../src/renderer/stores/useChatStore'

describe('CompactionDivider 与 streamSlice 压缩状态收敛', () => {
  beforeEach(() => {
    resetChatStoreForTests()
    document.body.innerHTML = ''
  })

  it('running 态渲染呼吸标与文案，completed 态原地切换为压缩比例', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    act(() => {
      root.render(
        <CompactionDivider
          block={{
            type: 'compaction',
            compactionId: 'c1',
            trigger: 'threshold',
            status: 'running',
            beforePercent: 81,
            beforeTokens: 162_000,
            contextWindow: 200_000,
            createdAt: 1000
          }}
        />
      )
    })

    const divider = container.querySelector('[data-testid="compaction-divider"]')
    expect(divider?.getAttribute('data-status')).toBe('running')
    expect(divider?.textContent).toContain('正在压缩上下文')
    expect(divider?.querySelector('.compaction-divider__breath-core')).not.toBeNull()

    act(() => {
      root.render(
        <CompactionDivider
          block={{
            type: 'compaction',
            compactionId: 'c1',
            trigger: 'threshold',
            status: 'completed',
            beforePercent: 81,
            afterPercent: 27,
            beforeTokens: 162_000,
            afterTokens: 54_000,
            contextWindow: 200_000,
            createdAt: 1000
          }}
        />
      )
    })

    expect(divider?.getAttribute('data-status')).toBe('completed')
    expect(divider?.textContent).toContain('上下文已压缩')
    expect(divider?.textContent).toContain('81% → 27%')
    expect(divider?.querySelector('.compaction-divider__breath-core')).toBeNull()

    act(() => {
      root.unmount()
    })
  })

  it('streamSlice 按 compactionId 原地推进 started → completed，aborted 清理瞬态块', () => {
    useChatStore.setState({ currentSessionId: 's1' })
    const store = useChatStore.getState()
    store.handleMessageStart('m1')
    store.applyStreamDeltas([{ kind: 'text', messageId: 'm1', delta: '前序说明' }])

    store.handleCompactionStatus({
      sessionId: 's1',
      messageId: 'm1',
      compactionId: 'c-auto',
      phase: 'started',
      trigger: 'threshold',
      beforePercent: 79,
      createdAt: 100
    })
    let blocks = useChatStore.getState().messages[0]?.blocks ?? []
    expect(blocks.map(b => b.type)).toEqual(['text', 'compaction'])
    expect(blocks[1]).toMatchObject({ type: 'compaction', compactionId: 'c-auto', status: 'running' })

    store.handleCompactionStatus({
      sessionId: 's1',
      messageId: 'm1',
      compactionId: 'c-auto',
      phase: 'completed',
      trigger: 'threshold',
      beforePercent: 79,
      afterPercent: 26,
      createdAt: 100
    })
    blocks = useChatStore.getState().messages[0]?.blocks ?? []
    expect(blocks).toHaveLength(2)
    expect(blocks[1]).toMatchObject({
      type: 'compaction',
      compactionId: 'c-auto',
      status: 'completed',
      beforePercent: 79,
      afterPercent: 26
    })

    // 第二次压缩若 aborted，只移除未完成块，不影响已完成块
    store.handleCompactionStatus({
      sessionId: 's1',
      messageId: 'm1',
      compactionId: 'c-abort',
      phase: 'started',
      trigger: 'overflow',
      createdAt: 200
    })
    expect(useChatStore.getState().messages[0]?.blocks).toHaveLength(3)
    store.handleCompactionStatus({
      sessionId: 's1',
      messageId: 'm1',
      compactionId: 'c-abort',
      phase: 'aborted',
      trigger: 'overflow',
      createdAt: 200
    })
    expect(useChatStore.getState().messages[0]?.blocks).toHaveLength(2)
  })
})
