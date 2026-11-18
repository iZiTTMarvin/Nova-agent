// @vitest-environment jsdom

import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InspectorPanel } from '../../../../src/renderer/features/inspector/InspectorPanel'
import {
  INSPECTOR_WIDTH_DEFAULT,
  resetLayoutStoreForTests,
  useLayoutStore
} from '../../../../src/renderer/stores/useLayoutStore'
import { useWorkspaceStore } from '../../../../src/renderer/stores/useWorkspaceStore'
import { act, renderDom, waitFor } from '../../../unit/renderer/renderDom'

vi.mock('../../../../src/renderer/components/Icons', () => ({
  CloseIcon: () => null,
  FileDiffIcon: () => null,
  UserCheckIcon: () => null,
  FolderIcon: () => null,
  GlobeIcon: () => null,
  PlanIcon: () => null,
  PlusIcon: () => null,
  PanelRightIcon: () => null
}))

vi.mock('../../../../src/renderer/features/inspector/ReviewTab', () => ({
  ReviewTab: () => <div data-testid="review-tab" />
}))

vi.mock('../../../../src/renderer/features/inspector/FilesTab', () => ({
  FilesTab: () => <div data-testid="files-tab" />
}))

vi.mock('../../../../src/renderer/features/inspector/PlanInspectorView', () => ({
  PlanInspectorView: () => <div data-testid="plan-inspector" />
}))

vi.mock('../../../../src/renderer/features/session-status/SessionStatusPanel', () => ({
  SessionStatusPanel: ({ sessionId }: { sessionId: string }) => <div data-testid="status-inspector">{sessionId}</div>
}))

vi.mock('../../../../src/renderer/features/browser/BrowserPanel', () => ({
  BrowserPanel: () => <div data-testid="browser-panel" />
}))

/** 受控 rAF：队列手动 flush，用于断言“每帧最多写一次宽度” */
function installControllableRaf() {
  const queue = new Map<number, FrameRequestCallback>()
  let nextId = 1
  const raf = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++
    queue.set(id, cb)
    return id
  })
  const cancel = vi.fn((id: number) => {
    queue.delete(id)
  })
  vi.stubGlobal('requestAnimationFrame', raf)
  vi.stubGlobal('cancelAnimationFrame', cancel)
  return {
    cancel,
    flush() {
      const pending = [...queue.values()]
      queue.clear()
      for (const cb of pending) cb(0)
    },
    pendingCount: () => queue.size
  }
}

describe('InspectorPanel', () => {
  beforeEach(() => {
    resetLayoutStoreForTests()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('开合通过外壳宽度过渡：关闭为 0 且对读屏隐藏，打开为面板宽度', () => {
    const renderer = renderDom(<InspectorPanel />)
    const aside = renderer.container.querySelector<HTMLElement>('.inspector-panel')
    expect(aside).not.toBeNull()
    expect(aside?.style.width).toBe('0px')
    expect(aside?.getAttribute('aria-hidden')).toBe('true')

    act(() => {
      useLayoutStore.getState().toggleInspector()
    })
    const openWidth = useLayoutStore.getState().inspectorWidth
    expect(aside?.style.width).toBe(`${openWidth}px`)
    expect(aside?.getAttribute('aria-hidden')).toBe('false')
    renderer.unmount()
  })

  it('收起时内容保留到宽度过渡播完才卸载，过渡中途重新展开不会卸载', async () => {
    let finish: () => void = () => {}
    const finished = new Promise<void>(resolve => {
      finish = resolve
    })
    const original = HTMLElement.prototype.getAnimations
    HTMLElement.prototype.getAnimations = () => [{ finished } as unknown as Animation]
    try {
      const renderer = renderDom(<InspectorPanel />)
      act(() => {
        useLayoutStore.getState().toggleInspector()
      })
      expect(renderer.container.querySelector('.inspector-launcher')).not.toBeNull()

      act(() => {
        useLayoutStore.getState().toggleInspector()
      })
      // 过渡尚未结束：面板已标记关闭，但内容仍在
      expect(renderer.container.querySelector('.inspector-launcher')).not.toBeNull()

      // 中途重新展开：旧的收起过渡播完也不能把内容卸掉
      act(() => {
        useLayoutStore.getState().toggleInspector()
      })
      await act(async () => {
        finish()
        await finished
      })
      expect(renderer.container.querySelector('.inspector-launcher')).not.toBeNull()

      act(() => {
        useLayoutStore.getState().toggleInspector()
      })
      await act(async () => {
        await finished
      })
      expect(renderer.container.querySelector('.inspector-launcher')).toBeNull()
      renderer.unmount()
    } finally {
      HTMLElement.prototype.getAnimations = original
    }
  })

  it('宽度过渡开始/结束成对通知：播完、反向打断与卸载都会结束会话', async () => {
    let finish: () => void = () => {}
    let finished = Promise.resolve()
    const nextTransition = (): void => {
      finished = new Promise<void>(resolve => { finish = resolve })
    }
    const original = HTMLElement.prototype.getAnimations
    HTMLElement.prototype.getAnimations = () => [{ finished } as unknown as Animation]
    try {
      const events: Array<number | null> = []
      const renderer = renderDom(<InspectorPanel onSlideChange={delta => events.push(delta)} />)
      const aside = renderer.container.querySelector<HTMLElement>('.inspector-panel')!
      let renderedWidth = 0
      vi.spyOn(aside, 'getBoundingClientRect').mockImplementation(() => ({ width: renderedWidth }) as DOMRect)
      const width = useLayoutStore.getState().inspectorWidth

      nextTransition()
      act(() => {
        useLayoutStore.getState().toggleInspector()
      })
      expect(events).toEqual([-width])
      await act(async () => {
        finish()
        await finished
      })
      expect(events).toEqual([-width, null])

      // 收起途中反向展开：先结束旧会话，再按当前帧宽度开启新会话
      renderedWidth = width
      nextTransition()
      act(() => {
        useLayoutStore.getState().toggleInspector()
      })
      renderedWidth = width / 2
      act(() => {
        useLayoutStore.getState().toggleInspector()
      })
      expect(events).toEqual([-width, null, width, null, -width / 2])

      // 卸载结束进行中的会话；之后过渡完成不再重复通知
      renderer.unmount()
      await act(async () => {
        finish()
        await finished
      })
      expect(events).toEqual([-width, null, width, null, -width / 2, null])
    } finally {
      HTMLElement.prototype.getAnimations = original
    }
  })

  it('顶栏标签：首页只有启动器，打开视图出现标签，× 关闭后切到邻近标签，全部关闭回启动器', () => {
    const renderer = renderDom(<InspectorPanel />)
    act(() => {
      useLayoutStore.getState().toggleInspector()
    })
    expect(renderer.container.querySelector('[role="tab"]')).toBeNull()
    expect(renderer.container.querySelector('.inspector-launcher')).not.toBeNull()

    act(() => {
      useLayoutStore.getState().setInspectorTab('files')
      useLayoutStore.getState().setInspectorTab('review')
    })
    const tabNames = () =>
      Array.from(renderer.container.querySelectorAll('[role="tab"]')).map(tab => tab.textContent)
    expect(tabNames()).toEqual(['工作区文件', '审阅'])
    expect(renderer.container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('审阅')

    act(() => {
      renderer.container.querySelector<HTMLButtonElement>('[aria-label="关闭审阅"]')?.click()
    })
    expect(tabNames()).toEqual(['工作区文件'])
    expect(useLayoutStore.getState().inspectorTab).toBe('files')

    act(() => {
      renderer.container.querySelector<HTMLButtonElement>('[aria-label="关闭工作区文件"]')?.click()
    })
    expect(renderer.container.querySelector('.inspector-launcher')).not.toBeNull()
    expect(useLayoutStore.getState().inspectorOpen).toBe(true)
    renderer.unmount()
  })

  it('面板顶栏不内嵌开合按钮：开合由钉在玻璃体右上角的常驻实例承担', () => {
    const renderer = renderDom(<InspectorPanel />)
    act(() => {
      useLayoutStore.getState().toggleInspector()
    })
    const aside = renderer.container.querySelector<HTMLElement>('.inspector-panel')!
    // 常驻按钮在壳层渲染，面板内不得再出现第二实例
    expect(aside.querySelector('[aria-label="审阅、文件与浏览面板"]')).toBeNull()
    renderer.unmount()
  })

  it('已被弹层消费的 Escape 不会同时收起面板，下一次 Escape 才关闭', () => {
    const renderer = renderDom(<InspectorPanel />)
    act(() => {
      useLayoutStore.getState().toggleInspector()
    })

    act(() => {
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      event.preventDefault()
      window.dispatchEvent(event)
    })
    expect(useLayoutStore.getState().inspectorOpen).toBe(true)

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(useLayoutStore.getState().inspectorOpen).toBe(false)
    renderer.unmount()
  })

  it('计划 surface 使用同一个面板壳且不并列显示标准 tabs', () => {
    const renderer = renderDom(<InspectorPanel />)
    act(() => {
      useLayoutStore.getState().openPlan({ sessionId: 's1', messageId: 'm1', toolCallId: 'p1' })
    })

    expect(renderer.container.querySelector('[data-testid="plan-inspector"]')).not.toBeNull()
    expect(renderer.container.querySelector('.inspector-panel__tabs')).toBeNull()
    expect(renderer.container.querySelectorAll('.inspector-panel')).toHaveLength(1)
    renderer.unmount()
  })

  it('切换会话退出旧状态详情并恢复原标准视图，返回也不复活旧目标', async () => {
    useWorkspaceStore.setState({ currentSessionId: 's1', currentMode: 'default' })
    const renderer = renderDom(<InspectorPanel />)
    act(() => {
      useLayoutStore.getState().openFiles()
      useLayoutStore.getState().openStatus('s1')
    })
    await waitFor(() => renderer.container.querySelector('[data-testid="status-inspector"]')?.textContent === 's1')
    act(() => useWorkspaceStore.setState({ currentSessionId: 's2' }))
    expect(useLayoutStore.getState()).toMatchObject({
      inspectorSurface: 'standard', statusSessionId: null, detailReturnState: null,
      inspectorOpen: true, inspectorTab: 'files'
    })
    expect(renderer.container.querySelector('[data-testid="files-tab"]')).not.toBeNull()
    act(() => useWorkspaceStore.setState({ currentSessionId: 's1' }))
    expect(renderer.container.querySelector('[data-testid="status-inspector"]')).toBeNull()
    renderer.unmount()
    useWorkspaceStore.setState({ currentSessionId: null })
  })

  it('拖拽期间外壳与内层宽度按帧合并实时同步且不写 store；松手一次性提交最后位置', () => {
    const raf = installControllableRaf()
    const renderer = renderDom(<InspectorPanel />)
    act(() => {
      useLayoutStore.getState().toggleInspector()
    })
    const aside = renderer.container.querySelector<HTMLElement>('.inspector-panel')
    const inner = renderer.container.querySelector<HTMLElement>('.inspector-panel__inner')
    const handle = aside?.querySelector<HTMLElement>('.inspector-panel__resize')
    expect(aside).not.toBeNull()
    expect(handle).not.toBeNull()
    const startWidth = useLayoutStore.getState().inspectorWidth

    // 开始拖拽（右侧面板：左移增大宽度）
    act(() => {
      handle!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 800 }))
    })
    // 同一帧内多次 mousemove：只调度一个 rAF，帧执行前外壳保持已提交宽度
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 760 }))
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 730 }))
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 700 }))
    })
    expect(raf.pendingCount()).toBe(1)
    expect(aside!.style.width).toBe(`${startWidth}px`)

    // 帧执行：一次写消费最新 clientX，内层同步跟随变化而非死锁在一帧
    act(() => {
      raf.flush()
    })
    expect(aside!.style.width).toBe(`${startWidth + 100}px`)
    expect(useLayoutStore.getState().inspectorWidth).toBe(startWidth)
    expect(inner!.style.width).toBe(`${startWidth + 100}px`)

    // 待执行帧存在时 mouseup：先消费最后位置再提交，不落后一帧
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 750 }))
      window.dispatchEvent(new MouseEvent('mouseup'))
    })
    expect(raf.cancel).toHaveBeenCalled()
    expect(useLayoutStore.getState().inspectorWidth).toBe(startWidth + 50)
    expect(aside!.style.width).toBe(`${startWidth + 50}px`)
    expect(inner!.style.width).toBe(`${startWidth + 50}px`)
    renderer.unmount()
  })

  it('拖拽达到边界时宽度仍被 clamp 在最小/最大值内，浏览器页签下限更宽', () => {
    installControllableRaf()
    const renderer = renderDom(<InspectorPanel />)
    act(() => {
      useLayoutStore.getState().toggleInspector()
    })
    const aside = renderer.container.querySelector<HTMLElement>('.inspector-panel')
    const handle = aside?.querySelector<HTMLElement>('.inspector-panel__resize')
    act(() => {
      handle!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 800 }))
    })
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: -2000 }))
      window.dispatchEvent(new MouseEvent('mouseup'))
    })
    const finalWidth = useLayoutStore.getState().inspectorWidth
    expect(finalWidth).toBe(720)

    act(() => {
      handle!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 800 }))
    })
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 2000 }))
      window.dispatchEvent(new MouseEvent('mouseup'))
    })
    expect(useLayoutStore.getState().inspectorWidth).toBe(320)

    // 浏览器页签激活时拖拽下限抬到 360
    act(() => {
      useLayoutStore.getState().openBrowserPane(false)
    })
    act(() => {
      handle!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 800 }))
    })
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 2000 }))
      window.dispatchEvent(new MouseEvent('mouseup'))
    })
    expect(useLayoutStore.getState().inspectorWidth).toBe(360)
    renderer.unmount()
  })

  it('拖拽开始/结束通知成对触发，卸载路径同样结束会话并取消待执行帧', () => {
    const raf = installControllableRaf()
    const events: boolean[] = []
    const renderer = renderDom(
      <InspectorPanel onDragSessionChange={(active) => events.push(active)} />
    )
    act(() => {
      useLayoutStore.getState().toggleInspector()
    })
    const aside = renderer.container.querySelector<HTMLElement>('.inspector-panel')
    const handle = aside?.querySelector<HTMLElement>('.inspector-panel__resize')

    act(() => {
      handle!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 800 }))
    })
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup'))
    })
    expect(events).toEqual([true, false])

    // 拖拽中卸载：待执行帧被取消，会话以结束通知收尾
    events.length = 0
    act(() => {
      handle!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 800 }))
    })
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 700 }))
    })
    expect(raf.pendingCount()).toBe(1)
    renderer.unmount()
    expect(raf.cancel).toHaveBeenCalled()
    expect(raf.pendingCount()).toBe(0)
    // 第二次会话同样成对：开始通知在 mousedown，结束通知在卸载清理
    expect(events).toEqual([true, false])
  })

  it('4px 移动死区、双击恢复默认宽度、Escape 原位回滚与边缘吸附折叠', () => {
    const raf = installControllableRaf()
    const renderer = renderDom(<InspectorPanel />)
    act(() => {
      useLayoutStore.getState().toggleInspector()
    })
    const aside = renderer.container.querySelector<HTMLElement>('.inspector-panel')!
    const handle = aside.querySelector<HTMLElement>('.inspector-panel__resize')!
    const startWidth = useLayoutStore.getState().inspectorWidth

    // 1. 4px 死区内微颤不触发 rAF 改宽
    act(() => {
      handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 800 }))
    })
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 797 }))
      window.dispatchEvent(new MouseEvent('mouseup'))
    })
    expect(raf.pendingCount()).toBe(0)
    expect(useLayoutStore.getState().inspectorWidth).toBe(startWidth)

    // 2. 拖拽途中按 Escape 回滚至拖拽前宽度，且不关闭 Inspector
    act(() => {
      handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 800 }))
    })
    expect(document.documentElement.getAttribute('data-pane-dragging')).toBe('true')
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 700 }))
      raf.flush()
    })
    expect(aside.style.width).toBe(`${startWidth + 100}px`)
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(document.documentElement.getAttribute('data-pane-dragging')).toBeNull()
    expect(aside.style.width).toBe(`${startWidth}px`)
    expect(useLayoutStore.getState().inspectorWidth).toBe(startWidth)
    expect(useLayoutStore.getState().inspectorOpen).toBe(true)

    // 3. 改宽后双击分割条恢复默认宽度 420px
    act(() => {
      useLayoutStore.getState().setInspectorWidth(560)
    })
    expect(useLayoutStore.getState().inspectorWidth).toBe(560)
    act(() => {
      handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(useLayoutStore.getState().inspectorWidth).toBe(INSPECTOR_WIDTH_DEFAULT)
    expect(aside.style.width).toBe(`${INSPECTOR_WIDTH_DEFAULT}px`)

    // 4. 向右拖过折叠阈值（< 180px）松手自动折叠面板，且保留折叠前正常宽度
    act(() => {
      handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 800 }))
    })
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1120 }))
      window.dispatchEvent(new MouseEvent('mouseup'))
    })
    expect(useLayoutStore.getState().inspectorOpen).toBe(false)
    expect(useLayoutStore.getState().inspectorWidth).toBe(INSPECTOR_WIDTH_DEFAULT)

    renderer.unmount()
  })
})
