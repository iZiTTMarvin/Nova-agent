import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// 输入区外壳规则抽到了 composerShell.css（开发与学习两个表面共用），契约对两个文件合并检查；
// composerShell 在前，保证独立规则先于 ChatPanel.css 里的冻结态复合选择器被匹配
const css =
  readFileSync(
    new URL('../../../src/renderer/features/chat/composerShell.css', import.meta.url),
    'utf8'
  ) +
  readFileSync(
    new URL('../../../src/renderer/features/chat/ChatPanel.css', import.meta.url),
    'utf8'
  )

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
}

describe('chat panel layout contracts', () => {
  it('keeps composer docked in document flow below the message stream', () => {
    expect(rule('.chat-panel')).toMatch(/display:\s*flex/)
    expect(rule('.chat-panel')).toMatch(/flex-direction:\s*column/)
    expect(rule('.chat-messages')).toMatch(/flex:\s*1/)
    const composerRule = rule('.chat-panel__composer-area')
    expect(composerRule).not.toMatch(/position:\s*absolute/)
    expect(composerRule).toMatch(/flex-shrink:\s*0/)
    expect(composerRule).toMatch(/background:\s*transparent/)
    expect(composerRule).toMatch(/pointer-events:\s*none/)
  })

  it('keeps empty state composer centered in document flow', () => {
    const emptyComposerRule = rule('.chat-panel__composer-area--empty')
    expect(emptyComposerRule).toMatch(/position:\s*relative/)
    expect(emptyComposerRule).toMatch(/flex:\s*1\s+1\s+auto/)
    expect(emptyComposerRule).toMatch(/justify-content:\s*center/)
  })

  it('scroll-to-bottom floats above composer without claiming document flow', () => {
    const scrollRule = rule('.chat-scroll-to-bottom')
    expect(scrollRule).toMatch(/position:\s*absolute/)
    expect(scrollRule).toMatch(/bottom:\s*100%/)
    expect(scrollRule).toMatch(/background:\s*var\(--bg-card\)/)
    expect(scrollRule).toMatch(/box-shadow:/)
    expect(rule('.chat-panel__composer-inner')).toMatch(/position:\s*relative/)
    expect(rule('.chat-panel__composer-inner')).toMatch(/pointer-events:\s*none/)
  })

  it('locks message flow and composer to centered reading column with responsive gutters', () => {
    expect(rule('.chat-workspace')).toMatch(/container:\s*session-workspace\s*\/\s*inline-size/)

    const messagesRule = rule('.chat-messages')
    expect(messagesRule).toMatch(/background-color:\s*var\(--surface-glass\)/)

    const flowInner = rule('.chat-messages__flow-inner')
    expect(flowInner).toMatch(/max-width:\s*var\(--chat-content-max-width\)/)
    expect(flowInner).toMatch(/margin-inline:\s*auto/)
    expect(flowInner).toMatch(/background-color:\s*var\(--surface-glass\)/)
    expect(flowInner).toMatch(/--status-shift:\s*round\(\s*nearest,[\s\S]*?1px\s*\)/)
    expect(flowInner).toMatch(/isolation:\s*isolate/)
    // 默认收起静止态不挂 transform，避免常驻合成层引起残影与文字发虚
    expect(flowInner).not.toMatch(/transform:/)
    expect(flowInner).not.toMatch(/transition:[\s\S]*?max-width/)

    // 展开态、收起过渡态与动画门控统一用 GPU transform 驱动，拖拽面板时禁用过渡
    expect(css).toMatch(/\.chat-workspace\[data-status-expanded="true"\]\s*:is\([\s\S]*?\.chat-messages__flow-inner[\s\S]*?\.chat-panel__composer-inner[\s\S]*?\)\s*\{[^}]*transform:\s*translate3d\(calc\(-1\s*\*\s*var\(--status-shift,\s*0px\)\),\s*0,\s*0\)/)
    expect(css).toMatch(/\.chat-workspace\[data-status-expanded="false"\]\[data-status-motion="true"\]\s*:is\([\s\S]*?\.chat-messages__flow-inner[\s\S]*?\)\s*\{[^}]*transform:\s*translate3d\(0,\s*0,\s*0\)/)
    expect(css).toMatch(/\.chat-workspace\[data-status-motion="true"\]\s*:is\([\s\S]*?\.chat-messages__flow-inner[\s\S]*?\)\s*\{[^}]*transition:\s*transform\s+\d+ms/)

    const virtualList = rule('.chat-messages__virtual')
    expect(virtualList).toMatch(/max-width:\s*var\(--chat-content-max-width\)/)
    expect(virtualList).toMatch(/margin-inline:\s*auto/)

    const composerInner = rule('.chat-panel__composer-inner')
    expect(composerInner).toMatch(/max-width:\s*var\(--chat-content-max-width\)/)
    expect(composerInner).toMatch(/margin-inline:\s*auto/)
    expect(composerInner).toMatch(/--status-shift:\s*round\(\s*nearest,[\s\S]*?1px\s*\)/)
    expect(composerInner).not.toMatch(/transform:/)
    expect(composerInner).not.toMatch(/transition:[\s\S]*?max-width/)

    const memoryNotice = rule('.chat-memory-notice')
    expect(memoryNotice).toMatch(/max-width:\s*var\(--chat-content-max-width\)/)
    expect(memoryNotice).toMatch(/margin-inline:\s*auto/)
    expect(memoryNotice).toMatch(/--status-shift:\s*round\(\s*nearest,[\s\S]*?1px\s*\)/)
  })

  it('keeps reading columns responsive without hard width freezes', () => {
    const flowInner = rule('.chat-messages__flow-inner')
    const composerInner = rule('.chat-panel__composer-inner')
    expect(flowInner).toMatch(/width:\s*100%/)
    expect(composerInner).toMatch(/width:\s*100%/)
    expect(css).not.toContain('.chat-panel--reading-width-frozen')
  })

  it('pins the reading-width handle to the column edge without stealing layout', () => {
    const handle = rule('.chat-width-handle')
    // 绝对定位热区：不占文档流、纵贯面板、命中即 col-resize
    expect(handle).toMatch(/position:\s*absolute/)
    expect(handle).toMatch(/top:\s*0/)
    expect(handle).toMatch(/bottom:\s*0/)
    expect(handle).toMatch(/cursor:\s*col-resize/)
    // 右缘锚定阅读柱左缘外侧；柱宽变量变化时手柄位置跟随
    expect(handle).toMatch(/right:\s*calc\(50%\s*\+\s*var\(--chat-content-max-width\)\s*\/\s*2/)
    expect(handle).toMatch(/--status-shift:\s*round\(\s*nearest,[\s\S]*?1px\s*\)/)
    // 热区自身不可见；可见部分是指针 Y 处的渐隐指示条，只在 hover/拖拽中出现
    expect(handle).not.toMatch(/background:\s*var\(--color-overlay-hover\)/)
    const indicator = rule('.chat-width-handle::after')
    expect(indicator).toMatch(/top:\s*clamp\([\s\S]*?var\(--chat-handle-y/)
    expect(indicator).toMatch(/background:\s*linear-gradient\(/)
    expect(indicator).toMatch(/pointer-events:\s*none/)
    expect(indicator).toMatch(/opacity:\s*0/)
    expect(rule('.chat-width-handle--active::after')).toMatch(/opacity:\s*1/)
  })
})
