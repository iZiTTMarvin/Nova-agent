// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderDom, waitFor, type DomRenderResult } from '../../../unit/renderer/renderDom'
import { InlineUiBlock } from '../../../../src/renderer/features/inline-ui/InlineUiBlock'
import { splitStatDisplay } from '../../../../src/renderer/features/inline-ui/InlineUiComponents'
import { readInlineUiUsage, recordInlineUiShown } from '../../../../src/renderer/features/inline-ui/inlineUiDiagnostics'
import type { InlineUiNode } from '../../../../src/shared/inline-ui/inlineUiLanguage'
import { InlineUiHostProvider, InlineUiScope, type InlineUiScopeValue } from '../../../../src/renderer/features/inline-ui/InlineUiScope'
import { claimInterfaceState } from '../../../../src/renderer/lib/interfaceStateOutbox'
import { MarkdownRenderer } from '../../../../src/renderer/features/chat/MarkdownRenderer'
import { VisualizationMessageContext } from '../../../../src/renderer/features/visualization/VisualizationMessageContext'
import type { VisualizationSubmitOutcome } from '../../../../src/renderer/features/visualization/visualizationMessages'
import { parseLearningAction } from '../../../../src/shared/learning/command'

const CODE = 'root = Card([Stat("吞吐", $v + "x"), Button("加一", @Set($v, $v + 1)), Button("复原", @Reset(), "secondary")], "吞吐估算")\n$v = 2'
const ASK_CODE = 'root = Button("问", @AskNova("瓶颈", "现在卡在哪？"))'
const SLIDER_CODE = 'root = Slider($v, "并发", 1, 16, 1)\n$v = 4'

const scopeOf = (blockKey: string): InlineUiScopeValue => ({ sessionId: blockKey.split(':')[0], blockKey })

const wrap = (
  blockKey: string,
  code = CODE,
  interactive = true,
  submitter?: (text: string, kind: string) => Promise<VisualizationSubmitOutcome>
) => {
  const scope = scopeOf(blockKey)
  return (
    <VisualizationMessageContext.Provider value={submitter ?? (async () => ({ status: 'sent' as const }))}>
      <InlineUiScope.Provider value={scope}>
        <InlineUiBlock scope={scope} code={code} interactive={interactive} fallback={<div data-testid="fallback">FALLBACK</div>} />
      </InlineUiScope.Provider>
    </VisualizationMessageContext.Provider>
  )
}

const clickButton = (container: HTMLElement, label: string): void => {
  const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(label))
  expect(button, `未找到按钮 ${label}`).toBeTruthy()
  act(() => { button!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
}

describe('InlineUiBlock', () => {
  let view: DomRenderResult | null = null
  afterEach(() => { view?.unmount(); view = null; vi.restoreAllMocks() })

  it('同作用域、同代码卸载再挂载后变量恢复', () => {
    view = renderDom(wrap('s1:m1:0'))
    clickButton(view.container, '加一')
    expect(view.container.textContent).toContain('3x')
    view.unmount()
    view = renderDom(wrap('s1:m1:0'))
    expect(view.container.textContent).toContain('3x')
  })

  it('本机使用记录按组件类型计数，同一块重渲染不重复累计', () => {
    const before = readInlineUiUsage().card?.shown ?? 0
    view = renderDom(wrap('usage:m1:0'))
    expect(readInlineUiUsage().card?.shown).toBe(before + 1)
    view.render(wrap('usage:m1:0'))
    expect(readInlineUiUsage().card?.shown).toBe(before + 1)
  })

  it('饼图可读取，整棵组件树只写一次聚合计数', () => {
    const beforePie = readInlineUiUsage().pie?.shown ?? 0
    const beforeStat = readInlineUiUsage().stat?.shown ?? 0
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const tree: InlineUiNode = {
      type: 'col',
      children: [
        { type: 'pie', items: [{ label: '甲', value: 1, display: '1' }], donut: false, unit: null },
        { type: 'stat', label: '一', value: '1', tone: 'neutral', hint: null },
        { type: 'stat', label: '二', value: '2', tone: 'neutral', hint: null }
      ]
    }
    recordInlineUiShown('usage:aggregate:0', tree)
    expect(readInlineUiUsage().pie?.shown).toBe(beforePie + 1)
    expect(readInlineUiUsage().stat?.shown).toBe(beforeStat + 2)
    expect(setItem).toHaveBeenCalledTimes(1)
  })

  it('作用域不同时互不影响', () => {
    const a = scopeOf('s2:m1:0')
    const b = scopeOf('s2:m2:0')
    view = renderDom(
      <VisualizationMessageContext.Provider value={async () => ({ status: 'sent' as const })}>
        <InlineUiBlock scope={a} code={CODE} interactive={true} fallback={null} />
        <InlineUiBlock scope={b} code={CODE} interactive={true} fallback={null} />
      </VisualizationMessageContext.Provider>
    )
    clickButton(view.container, '加一')
    const stats = view.container.querySelectorAll('.inline-ui__stat-value')
    expect(stats[0].textContent).toBe('3x')
    expect(stats[1].textContent).toBe('2x')
  })

  it('流式中控件禁用、不读写状态；切到可交互时原地换用已保存的值且不重播入场动画', () => {
    view = renderDom(wrap('s3:m1:0'))
    clickButton(view.container, '加一')
    view.unmount()
    view = renderDom(wrap('s3:m1:0', CODE, false))
    // 流式尾部始终按初始值渲染
    expect(view.container.textContent).toContain('2x')
    const disabled = Array.from(view.container.querySelectorAll('button')).find(b => b.textContent?.includes('加一'))
    expect(disabled?.disabled || disabled?.getAttribute('aria-disabled') === 'true').toBe(true)
    expect(view.container.querySelector('.inline-ui--animate')).not.toBeNull()
    view.render(wrap('s3:m1:0', CODE, true))
    expect(view.container.textContent).toContain('3x')
    // 同一实例原地切换：动画类保持不变，不会再挂一次触发重播
    const root = view.container.querySelector('.inline-ui')
    expect(root?.getAttribute('data-interactive')).toBe('true')
    view.unmount()
    // 回合结束后重挂：流式期间出现过的块直接显示终态
    view = renderDom(wrap('s3:m1:0', CODE, true))
    expect(view.container.querySelector('.inline-ui--animate')).toBeNull()
  })

  it('最终解析失败时隐藏脚本并提供带位置的修复出口', async () => {
    const sent: string[] = []
    const submitter = async (text: string): Promise<VisualizationSubmitOutcome> => {
      sent.push(text)
      return { status: 'sent' as const }
    }
    const invalid = 'root = Flow([{title: "未闭合"}'
    view = renderDom(wrap('s4:m1:0', invalid, false, submitter))
    expect(view.container.querySelector('.inline-ui--pending')).not.toBeNull()
    expect(view.container.querySelector('[data-testid="fallback"]')).toBeNull()
    view.render(wrap('s4:m1:0', invalid, true, submitter))
    expect(view.container.querySelector('[data-testid="fallback"]')).toBeNull()
    expect(view.container.querySelector('.inline-ui--failed')?.textContent).toContain('第 1 行')
    const source = view.container.querySelector('.inline-ui__failure-source')
    expect(source?.hasAttribute('open')).toBe(false)
    expect(readInlineUiUsage().flow?.failed).toBeGreaterThan(0)
    clickButton(view.container, '让 Nova 重画')
    await waitFor(() => sent.length === 1)
    expect(sent[0]).toContain('第 1 行')
    expect(sent[0]).toContain('括号或字符串没有闭合')
    expect(sent[0]).toContain(invalid)
  })

  it('重画被拒绝后可重试，回执未返回时连续点击只提交一次', async () => {
    const submit = vi.fn<(text: string) => Promise<VisualizationSubmitOutcome>>()
    const code = 'root = Card([Text("未闭合")'
    view = renderDom(wrap('retry:message:0', code, true, submit))

    for (let attempt = 1; attempt <= 2; attempt++) {
      let complete!: (outcome: VisualizationSubmitOutcome) => void
      submit.mockReturnValue(new Promise(resolve => { complete = resolve }))
      const button = view.container.querySelector<HTMLButtonElement>('button')!
      await act(async () => { button.click(); button.click() })
      expect(submit).toHaveBeenCalledTimes(attempt)
      expect(button.disabled || button.getAttribute('aria-disabled') === 'true').toBe(true)
      await act(async () => complete({ status: 'blocked', notice: '暂时不能重画' }))
      expect(view.container.textContent).toContain('暂时不能重画')
    }
    const button = view.container.querySelector<HTMLButtonElement>('button')!
    submit.mockResolvedValueOnce({ status: 'unknown', notice: '结果未知，请查看对话' })
    await act(async () => button.click())
    expect(view.container.textContent).toContain('结果未知，请查看对话')
    expect(button.disabled || button.getAttribute('aria-disabled') === 'true').toBe(true)
    expect(submit).toHaveBeenCalledTimes(3)
  })

  it('同一段正文的多个组件中，修复消息准确携带损坏脚本', async () => {
    const sent: string[] = []
    const invalid = 'root = Card([Text("第二个组件")'
    view = renderDom(
      <VisualizationMessageContext.Provider value={async text => { sent.push(text); return { status: 'sent' } }}>
        <InlineUiScope.Provider value={scopeOf('repair:message:0')}>
          <MarkdownRenderer content={`\`\`\`openui\nroot = Text("第一个组件")\n\`\`\`\n\n\`\`\`openui\n${invalid}\n\`\`\``} />
        </InlineUiScope.Provider>
      </VisualizationMessageContext.Provider>
    )
    await waitFor(() => view!.container.querySelector('.inline-ui--failed') !== null)
    clickButton(view.container, '让 Nova 重画')
    await waitFor(() => sent.length === 1)
    expect(sent[0]).toContain(invalid)
    expect(sent[0]).not.toContain('第 1 个小组件')
  })

  it('长脚本的修复消息仍在学习命令预算内并保留脚本开头', async () => {
    const invalid = `root = Card([\n// ${'x'.repeat(9_000)}`
    const sent: string[] = []
    view = renderDom(wrap('long-repair:m:0', invalid, true, async text => {
      parseLearningAction({ type: 'message', text })
      sent.push(text)
      return { status: 'sent' }
    }))
    clickButton(view.container, '让 Nova 重画')
    await waitFor(() => sent.length === 1)
    expect(sent[0]).toContain('root = Card([')
    expect(sent[0]).toContain('\n…\n```')
  })

  it('滑块在流式中禁用', () => {
    view = renderDom(wrap('s1:m9:0', SLIDER_CODE, false))
    expect(view.container.querySelector('[aria-disabled="true"], [disabled]')).not.toBeNull()
  })

  it('用户改过的值记入待回传状态，复原后报告为已恢复初始值；发送失败可放回', () => {
    view = renderDom(wrap('s5:m1:0'))
    clickButton(view.container, '加一')
    const claim = claimInterfaceState('s5')
    expect(claim?.report).toEqual({ widgets: [{ title: '吞吐估算', values: [{ label: 'v', value: '3' }] }] })
    // 取走后为空；发送被拒时放回
    expect(claimInterfaceState('s5')).toBeNull()
    claim!.release()
    clickButton(view.container, '复原')
    expect(view.container.textContent).toContain('2x')
    expect(claimInterfaceState('s5')?.report).toEqual({ widgets: [{ title: '吞吐估算', values: [] }] })
  })

  it('@AskNova 经 Context 提交器发送，返回 blocked 时显示提示', async () => {
    const sent: string[] = []
    const submitter = async (text: string): Promise<VisualizationSubmitOutcome> => {
      sent.push(text)
      return { status: 'blocked', notice: '请先回答当前问题' }
    }
    view = renderDom(wrap('s1:m1:1', ASK_CODE, true, submitter))
    const button = Array.from(view.container.querySelectorAll('button')).find(b => b.textContent?.includes('问'))
    expect(button).toBeTruthy()
    await act(async () => { button!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await waitFor(() =>
      view!.container.querySelector('.inline-ui__notice[role="status"]')?.textContent?.includes('请先回答当前问题') === true
    )
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('【可视化】瓶颈：explore')
    expect(sent[0]).toContain('现在卡在哪？')
  })

  it('Walkthrough 流式中阶段与步骤按书写顺序长出，详情跟随最新写完的一步', () => {
    const head = [
      'root = Walkthrough([prep, loop], $step)',
      '$step = 0',
      'prep = {title: "装配", summary: "拼消息", io: "query → messages", steps: [s1, s2]}',
      's1 = {title: "初始化", detail: "放入系统指令"}'
    ].join('\n')
    view = renderDom(wrap('s6:m1:0', `${head}\ns2 = {title: "附工具", det`, false))
    // 半截语句被跳过：只有一个阶段、详情是已写完的第 1 步
    expect(view.container.querySelectorAll('.inline-ui__walk-phase')).toHaveLength(1)
    expect(view.container.querySelector('.inline-ui__walk-detail-title')?.textContent).toBe('初始化')

    const more = `${head}\ns2 = {title: "附工具", detail: "带上工具清单"}\nloop = {title: "往返", steps: [s3]}\ns3 = {title: "请求模型"}`
    view.render(wrap('s6:m1:0', more, false))
    expect(view.container.querySelectorAll('.inline-ui__walk-phase')).toHaveLength(2)
    expect(view.container.querySelector('.inline-ui__walk-detail-title')?.textContent).toBe('请求模型')
    expect(view.container.querySelector('.inline-ui__walk-position')?.textContent).toBe('第 3 / 3 步')
  })

  it('Walkthrough 完成后从 $step 开始，翻页跨阶段并回传当前步骤；「深入讲讲」发出该步追问', async () => {
    const code = [
      'root = Walkthrough([prep, loop], $step)',
      '$step = 0',
      'prep = {title: "装配", steps: [s1, s2]}',
      's1 = {title: "初始化", detail: "放入系统指令"}',
      's2 = {title: "附工具"}',
      'loop = {title: "往返", steps: [s3]}',
      's3 = {title: "请求模型", ask: "返回 tool_calls 时怎么继续？"}'
    ].join('\n')
    const sent: string[] = []
    view = renderDom(wrap('s7:m1:0', code, true, async text => { sent.push(text); return { status: 'sent' as const } }))
    const detailTitle = (): string | null | undefined => view!.container.querySelector('.inline-ui__walk-detail-title')?.textContent
    expect(detailTitle()).toBe('初始化')
    clickButton(view.container, '下一步')
    expect(detailTitle()).toBe('附工具')
    // 下一步落在下一阶段时按钮改称「下一阶段」
    clickButton(view.container, '下一阶段')
    expect(detailTitle()).toBe('请求模型')
    expect(view.container.querySelector('.inline-ui__walk-kicker')?.textContent).toBe('阶段 2 / 2')
    expect(view.container.querySelector('.inline-ui__walk-phase[data-state="done"]')).not.toBeNull()
    expect(claimInterfaceState('s7')?.report).toEqual({
      widgets: [{ title: '交互组件', values: [{ label: '当前步骤', value: '第 3 步：请求模型' }] }]
    })

    const ask = Array.from(view.container.querySelectorAll('button')).find(b => b.textContent?.includes('深入讲讲这一步'))
    await act(async () => { ask!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('【可视化】请求模型：explore')
    expect(sent[0]).toContain('返回 tool_calls 时怎么继续？')
  })

  it('没有作用域时经 MarkdownRenderer 渲染为普通代码块', () => {
    view = renderDom(<MarkdownRenderer content={'```openui\nroot = Text("hi")\n```'} />)
    expect(view.container.querySelector('.md-code-block')).not.toBeNull()
    expect(view.container.querySelector('.md-code-block__lang')?.textContent).toBe('openui')
    expect(view.container.querySelector('.inline-ui')).toBeNull()
  })

  it('Diagram 渲染节点连线与分区，点击切换详情并发起追问', async () => {
    const sent: string[] = []
    const code = [
      '$node = 0',
      'root = Diagram({nodes: [{id: "ui", tag: "UI", label: "界面", detail: "发起点击"}, {id: "store", tag: "IO", label: "存储", detail: "写入 `SessionStore`", ask: "如何保证幂等？"}], edges: [{from: "ui", to: "store", label: "invoke"}], zones: [{label: "后端", nodeIds: ["store"]}]}, $node)'
    ].join('\n')
    view = renderDom(wrap('s7:diag:0', code, true, async text => {
      sent.push(text)
      return { status: 'sent' }
    }))
    expect(view.container.querySelectorAll('.inline-ui__diagram-node')).toHaveLength(2)
    expect(view.container.querySelector('.inline-ui__diagram-edge-label')?.textContent).toBe('invoke')
    expect(view.container.querySelector('.inline-ui__diagram-inspector')?.textContent).toContain('发起点击')

    const storeNode = view.container.querySelector('[role="button"][aria-label="存储"]')!
    expect(storeNode).toBeTruthy()
    act(() => { storeNode.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(view.container.querySelector('.inline-ui__diagram-inspector')?.textContent).toContain('SessionStore')

    clickButton(view.container, '深入讲讲这个节点')
    await waitFor(() => sent.length === 1)
    expect(sent[0]).toContain('如何保证幂等？')
  })

  it('Table 数值列右对齐、三态列排序并渲染富单元格与行内富文本', () => {
    const code = [
      'root = Col([Text("启用 **Cache** 与 `LRU` 并满足 $O(1)$ 查询"), Table(["模块", "耗时ms", "变化", "趋势", "负载"], rows)])',
      'rows = [["DB", "120 ms", {delta: "+20%", tone: "danger"}, {spark: [1, 3, 5]}, {text: "80%", bar: 80, max: 100}], ["Cache", "8 ms", {delta: "-90%"}, {spark: [5, 2, 1]}, {text: "20%", bar: 20, max: 100}]]'
    ].join('\n')
    view = renderDom(wrap('s7:tbl:0', code))
    expect(view.container.querySelector('strong')?.textContent).toBe('Cache')
    expect(view.container.querySelector('.inline-ui__inline-code')?.textContent).toBe('LRU')
    expect(view.container.querySelector('.math-inline')).not.toBeNull()
    expect(view.container.querySelectorAll('.inline-ui__cell--num').length).toBeGreaterThanOrEqual(2)
    expect(view.container.querySelector('.inline-ui__cell-spark svg polyline')).not.toBeNull()
    expect(view.container.querySelector('.inline-ui__cell-bar-fill')).not.toBeNull()
    expect(view.container.querySelector('.inline-ui__cell-delta--up')).not.toBeNull()

    const bodyFirstCell = () => view!.container.querySelector('tbody tr td')?.textContent
    expect(bodyFirstCell()).toBe('DB')
    const latencyBtn = Array.from(view.container.querySelectorAll('.inline-ui__th-btn')).find(b => b.textContent?.includes('耗时ms'))!
    act(() => { latencyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(bodyFirstCell()).toBe('Cache')
    act(() => { latencyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(bodyFirstCell()).toBe('DB')
    act(() => { latencyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(bodyFirstCell()).toBe('DB')
  })

  it('Compare 支持 nova-image:// 滑块对比与并排切换', () => {
    const code = 'root = Compare({src: "nova-image://s1/0123456789abcdef.png", label: "优化前"}, {src: "nova-image://s1/fedcba9876543210.png", label: "优化后"}, "布局调整")'
    view = renderDom(wrap('s7:cmp:0', code))
    const range = view.container.querySelector('input[type="range"][aria-label="前后对比滑块"]') as HTMLInputElement | null
    expect(range).not.toBeNull()
    const imgs = view.container.querySelectorAll('.inline-ui__compare-img')
    expect(imgs).toHaveLength(2)
    clickButton(view.container, '并排对比')
    expect(view.container.querySelector('.inline-ui__compare-sidegrid')).not.toBeNull()
  })

const installDialogDomStubs = (): void => {
  Object.defineProperty(window, 'scrollTo', { configurable: true, value: vi.fn() })
  const escapeCss = (value: string): string => value.replace(/[^a-zA-Z0-9_-]/g, '\\$&')
  if (typeof CSS === 'undefined') {
    Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { escape: escapeCss } })
  } else if (typeof CSS.escape !== 'function') {
    Object.defineProperty(CSS, 'escape', { configurable: true, value: escapeCss })
  }
  if (typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal !== 'function') {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.open = true }
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) { this.open = false }
    })
  }
}

  it('点击放大查看打开弹窗后操作变量，关闭弹窗仍与内联视图保持同步', () => {
    installDialogDomStubs()
    const code = [
      '$node = 0',
      'root = Diagram([{id: "a", label: "节点A", detail: "详情A"}, {id: "b", label: "节点B", detail: "详情B"}], [{from: "a", to: "b"}], $node)'
    ].join('\n')
    view = renderDom(wrap('s7:modal:0', code))
    const expandBtn = view.container.querySelector('button[aria-label="放大查看"]') as HTMLButtonElement | null
    expect(expandBtn).not.toBeNull()
    act(() => { expandBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    const dialog = view.container.querySelector('dialog')
    expect(dialog).not.toBeNull()

    const modalNodeB = dialog!.querySelector('[role="button"][aria-label="节点B"]')!
    expect(modalNodeB).toBeTruthy()
    act(() => { modalNodeB.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(dialog!.querySelector('.inline-ui__diagram-inspector')?.textContent).toContain('详情B')

    const closeBtn = dialog!.querySelector('button[aria-label="关闭"]') as HTMLButtonElement
    act(() => { closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(view.container.querySelector('dialog')).toBeNull()
    expect(view.container.querySelector('.inline-ui__diagram-inspector')?.textContent).toContain('详情B')
  })

  it('环形图悬停后数据项减少不会越界崩溃', () => {
    const code = [
      '$showB = true',
      'root = Col([Switch($showB, "包含B"), Chart("donut", $showB ? [{label: "甲", value: 60}, {label: "乙", value: 40}] : [{label: "甲", value: 60}])])'
    ].join('\n')
    view = renderDom(wrap('s7:donut:0', code))
    const rows = view.container.querySelectorAll('.inline-ui__pie-row')
    expect(rows).toHaveLength(2)
    act(() => { rows[1].dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
    expect(view.container.querySelector('.inline-ui__pie-center-sub')?.textContent).toBe('乙')

    const toggle = view.container.querySelector('[role="switch"]') as HTMLElement
    expect(toggle).toBeTruthy()
    act(() => { toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(view.container.querySelector('.inline-ui--failed')).toBeNull()
    expect(view.container.querySelectorAll('.inline-ui__pie-row')).toHaveLength(1)
  })

  it('多系列面积图支持 stacked 累加轮廓，不再与非堆叠路径完全相同', () => {
    const stackedCode = 'root = Chart("area", {labels: ["P1", "P2", "P3"], series: [{name: "A", values: [20, 20, 20]}, {name: "B", values: [30, 30, 30]}]}, null, {stacked: true})'
    const overlapCode = 'root = Chart("area", {labels: ["P1", "P2", "P3"], series: [{name: "A", values: [20, 20, 20]}, {name: "B", values: [30, 30, 30]}]}, null, {stacked: false})'
    view = renderDom(wrap('s7:area-stacked:0', stackedCode))
    const stackedPaths = Array.from(view.container.querySelectorAll('.inline-ui__chart-svg path')).map(el => el.getAttribute('d'))
    view.unmount()

    view = renderDom(wrap('s7:area-overlap:0', overlapCode))
    const overlapPaths = Array.from(view.container.querySelectorAll('.inline-ui__chart-svg path')).map(el => el.getAttribute('d'))
    expect(stackedPaths.length).toBeGreaterThanOrEqual(4)
    expect(stackedPaths).not.toEqual(overlapPaths)
  })

  it('Plot("1/(x-0.01)", [-1, 1]) 在奇点两侧断开，不拉出单一连续伪线', () => {
    view = renderDom(wrap('s7:plot-pole:0', 'root = Plot("1/(x-0.01)", [-1, 1])'))
    const strokes = view.container.querySelectorAll('.inline-ui__plot svg path[fill="none"]')
    expect(strokes.length).toBeGreaterThanOrEqual(2)
  })

  it('未绑定变量的 Tabs、Diagram、Table 排序与 Compare 切换在弹窗与内联之间共享状态', () => {
    installDialogDomStubs()
    const code = [
      'diag = Diagram({nodes: [{id: "a", label: "甲", detail: "详情甲"}, {id: "b", label: "乙", detail: "详情乙"}], edges: [{from: "a", to: "b"}]})',
      'tbl = Table(["名", "耗时"], [["慢节点", "90 ms"], ["快节点", "10 ms"]])',
      'cmp = Compare({src: "nova-image://s1/0123456789abcdef.png", label: "前"}, {src: "nova-image://s1/fedcba9876543210.png", label: "后"})',
      'root = Tabs([{label: "图表页", content: Col([diag, tbl])}, {label: "图像页", content: cmp}])'
    ].join('\n')
    view = renderDom(wrap('s7:shared-modal:0', code))
    const expandBtn = view.container.querySelector('button[aria-label="放大查看"]') as HTMLButtonElement
    act(() => { expandBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    const dialog = view.container.querySelector('dialog')!
    expect(dialog).not.toBeNull()

    const modalNodeB = dialog.querySelector('[role="button"][aria-label="乙"]')!
    act(() => { modalNodeB.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    const modalSort = Array.from(dialog.querySelectorAll('.inline-ui__th-btn')).find(b => b.textContent?.includes('耗时'))!
    act(() => { modalSort.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    const modalTab2 = Array.from(dialog.querySelectorAll('[role="tab"]')).find(t => t.textContent?.includes('图像页'))!
    act(() => { modalTab2.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    clickButton(dialog, '并排对比')

    const closeBtn = dialog.querySelector('button[aria-label="关闭"]') as HTMLButtonElement
    act(() => { closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    const inlineTab2 = Array.from(view.container.querySelectorAll('[role="tab"]')).find(t => t.textContent?.includes('图像页'))!
    expect(inlineTab2.getAttribute('aria-selected')).toBe('true')
    expect(view.container.querySelector('.inline-ui__compare-sidegrid')).not.toBeNull()

    const inlineTab1 = Array.from(view.container.querySelectorAll('[role="tab"]')).find(t => t.textContent?.includes('图表页'))!
    act(() => { inlineTab1.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(view.container.querySelector('.inline-ui__diagram-inspector')?.textContent).toContain('详情乙')
    expect(view.container.querySelector('tbody tr td')?.textContent).toBe('快节点')
  })

  it('Stat 仅拆分真实单位，纯数字、小数、日期与比值不被误拆', () => {
    for (const raw of ['123', '0.5', '-1,920', '2026-11-16', '1/4', '']) {
      expect(splitStatDisplay(raw)).toBeNull()
    }
    expect(splitStatDisplay('480 msg/s')).toEqual({ num: '480', unit: ' msg/s' })
    expect(splitStatDisplay('98%')).toEqual({ num: '98', unit: '%' })
    expect(splitStatDisplay('3x')).toEqual({ num: '3', unit: 'x' })
    expect(splitStatDisplay('4 台')).toEqual({ num: '4', unit: ' 台' })

    view = renderDom(wrap('s7:stat-split:0', 'root = Row([Stat("纯数", "123"), Stat("小数", "0.5"), Stat("带宽", "480 msg/s")])'))
    const stats = view.container.querySelectorAll('.inline-ui__stat')
    expect(stats[0].querySelector('.inline-ui__stat-unit')).toBeNull()
    expect(stats[0].querySelector('.inline-ui__stat-num')?.textContent).toBe('123')
    expect(stats[1].querySelector('.inline-ui__stat-unit')).toBeNull()
    expect(stats[1].querySelector('.inline-ui__stat-num')?.textContent).toBe('0.5')
    expect(stats[2].querySelector('.inline-ui__stat-num')?.textContent).toBe('480')
    expect(stats[2].querySelector('.inline-ui__stat-unit')?.textContent).toBe(' msg/s')
  })

  it('流式禁用态下 Compare、Table 排序、未绑定 Tabs、Collapsible 与 Flashcard 均不可操作', () => {
    const code = [
      'cmp = Compare({src: "nova-image://s1/0123456789abcdef.png", label: "前"}, {src: "nova-image://s1/fedcba9876543210.png", label: "后"})',
      'tbl = Table(["项", "值"], [["B", "2"], ["A", "1"]])',
      'tabs = Tabs([{label: "一", content: Collapsible("折叠", [Flashcard("正面", "背面")], true)}, {label: "二", content: Text("次页")}])',
      'root = Col([cmp, tbl, tabs])'
    ].join('\n')
    view = renderDom(wrap('s7:stream-disabled:0', code, false))

    const range = view.container.querySelector('input[type="range"][aria-label="前后对比滑块"]') as HTMLInputElement
    const cmpToggle = view.container.querySelector('.inline-ui__compare-toggle') as HTMLButtonElement
    const sortBtn = Array.from(view.container.querySelectorAll('.inline-ui__th-btn')).find(b => b.textContent?.includes('值')) as HTMLButtonElement
    const tabBtns = Array.from(view.container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[]
    const colHead = view.container.querySelector('.inline-ui__collapsible-head') as HTMLButtonElement
    const flash = view.container.querySelector('.inline-ui__flashcard') as HTMLButtonElement

    for (const el of [range, cmpToggle, sortBtn, ...tabBtns, colHead, flash]) {
      expect(el).not.toBeNull()
      expect(el.disabled).toBe(true)
    }

    act(() => {
      cmpToggle.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      sortBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      tabBtns[1].dispatchEvent(new MouseEvent('click', { bubbles: true }))
      colHead.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      flash.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(view.container.querySelector('.inline-ui__compare-sidegrid')).toBeNull()
    expect(view.container.querySelector('tbody tr td')?.textContent).toBe('B')
    expect(tabBtns[0].getAttribute('aria-selected')).toBe('true')
    expect(view.container.querySelector('.inline-ui__collapsible-body')).not.toBeNull()
    expect(flash.getAttribute('aria-pressed')).toBe('false')
  })

  it('Bars 与 Pie 带单位时只显示一次单位，不重复拼接', () => {
    const code = 'root = Col([Bars([{label: "延迟", value: 38}], "ms"), Chart("pie", [{label: "缓存", value: 38}], "ms")])'
    view = renderDom(wrap('s7:unit-once:0', code))
    expect(view.container.querySelector('.inline-ui__bars-value')?.textContent).toBe('38ms')
    expect(view.container.querySelector('.inline-ui__pie-val')?.textContent).toBe('38ms')
  })

  it('Diagram 对 8 步长链路采用紧凑蛇形折行并声明 1:1 固有宽高，不拉伸窄图', () => {
    const snakeCode = [
      'nodes = [{id: "n0", tag: "入口", label: "用户输入", sub: "CLI 读一行"}, {id: "n1", tag: "装配", label: "系统提示词"}, {id: "n2", label: "历史裁剪"}, {id: "n3", label: "请求模型"}, {id: "n4", label: "解析返回"}, {id: "n5", label: "执行工具"}, {id: "n6", label: "写回结果"}, {id: "n7", tag: "终态", label: "最终输出"}]',
      'edges = [{from: "n0", to: "n1", label: "装配"}, {from: "n1", to: "n2"}, {from: "n2", to: "n3"}, {from: "n3", to: "n4"}, {from: "n4", to: "n5"}, {from: "n5", to: "n6"}, {from: "n6", to: "n7"}, {from: "n6", to: "n3", label: "循环"}]',
      'root = Diagram({nodes: nodes, edges: edges})'
    ].join('\n')
    view = renderDom(wrap('s7:diag-snake:0', snakeCode))
    const svg = view.container.querySelector('.inline-ui__diagram-svg') as SVGSVGElement
    expect(svg).not.toBeNull()
    const w = Number(svg.getAttribute('width'))
    const h = Number(svg.getAttribute('height'))
    expect(w).toBeGreaterThan(400)
    expect(w).toBeLessThanOrEqual(760)
    expect(h).toBeLessThanOrEqual(280)

    const rects = Array.from(svg.querySelectorAll('rect.inline-ui__diagram-box')).map(el => ({
      x: Number(el.getAttribute('x')),
      y: Number(el.getAttribute('y')),
      w: Number(el.getAttribute('width')),
      h: Number(el.getAttribute('height'))
    }))
    expect(rects).toHaveLength(8)
    const distinctRows = new Set(rects.map(r => Math.round(r.y + r.h / 2)))
    expect(distinctRows.size).toBe(2)
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]
        const b = rects[j]
        const overlaps = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
        expect(overlaps).toBe(false)
      }
    }
    view.unmount()

    const compactCode = 'root = Diagram({nodes: [{id: "a", label: "步骤一"}, {id: "b", label: "步骤二"}], edges: [{from: "a", to: "b"}]})'
    view = renderDom(wrap('s7:diag-compact:0', compactCode))
    const compactSvg = view.container.querySelector('.inline-ui__diagram-svg') as SVGSVGElement
    const compactW = Number(compactSvg.getAttribute('width'))
    expect(compactW).toBeGreaterThan(0)
    expect(compactW).toBeLessThan(400)
  })

  it('精确报告多行脚本的出错行号，且容错或失败都不影响同条消息的其余 Markdown 正文', () => {
    const md = [
      '前导说明段落依然正常展示。',
      '',
      '```openui',
      'root = Stat(“吞吐”， “1200/s”);',
      '```',
      '',
      '```openui',
      '// 第 1 行注释',
      '',
      'a = Text("正常")',
      'root = Card([',
      '  badLower(1)',
      '])',
      '```',
      '',
      '尾部总结段落不受影响。'
    ].join('\n')

    view = renderDom(
      <VisualizationMessageContext.Provider value={async () => ({ status: 'sent' as const })}>
        <InlineUiScope.Provider value={scopeOf('s8:iso:0')}>
          <MarkdownRenderer content={md} isStreaming={false} />
        </InlineUiScope.Provider>
      </VisualizationMessageContext.Provider>
    )

    expect(view.container.textContent).toContain('前导说明段落依然正常展示。')
    expect(view.container.textContent).toContain('1200/s')
    expect(view.container.textContent).toContain('第 5 行')
    expect(view.container.textContent).toContain('尾部总结段落不受影响。')
  })

  it('Quiz 支持单选即时判分、多选提交、卸载重挂持久化、状态待发箱同步与错题一键追问', async () => {
    const sent: string[] = []
    const submitter = async (text: string): Promise<VisualizationSubmitOutcome> => {
      sent.push(text)
      return { status: 'sent' as const }
    }
    const quizCode = [
      'root = Quiz([q1, q2], "Python 切片练习")',
      'q1 = {q: "`a[1:3]` 结果是？", code: "a = [10, 20, 30, 40]\\nprint(a[1:3])", lang: "python", options: ["[10, 20]", "[20, 30]", "[20, 30, 40]"], answer: 1, hint: "左闭右开", explain: "索引 1 到 2，不含 3"}',
      'q2 = {q: "哪些是不可变对象？", options: ["list", "tuple", "str"], answer: [1, 2], multi: true, explain: "tuple 与 str 不可变"}'
    ].join('\n')

    view = renderDom(wrap('quiz-s1:m1:0', quizCode, true, submitter))
    // 内联代码段已启用语法高亮
    expect(view.container.querySelector('.inline-ui__code .diff-token--number')).not.toBeNull()

    // 展开提示并故意选错第 1 题
    clickButton(view.container, '查看提示')
    expect(view.container.textContent).toContain('左闭右开')
    clickButton(view.container, '[10, 20]')
    expect(view.container.textContent).toContain('正确答案：B')
    expect(view.container.textContent).toContain('索引 1 到 2，不含 3')

    // 第 2 题多选：先勾选两项，未点提交前不判分；点提交后判对
    clickButton(view.container, 'tuple')
    clickButton(view.container, 'str')
    expect(view.container.textContent).not.toContain('tuple 与 str 不可变')
    clickButton(view.container, '提交本题')
    expect(view.container.textContent).toContain('tuple 与 str 不可变')
    expect(view.container.textContent).toContain('正确 1 / 2')

    // 状态待发箱收到作答摘要
    const outbox = claimInterfaceState('quiz-s1')
    expect(outbox?.report).toEqual({
      widgets: [{
        title: 'Python 切片练习',
        values: [
          { label: '作答进度', value: '2/2' },
          { label: '答对', value: '1/2' },
          { label: '错题', value: '第 1 题' }
        ]
      }]
    })

    // 卸载重挂（模拟虚拟列表滚出再滚回）：答题状态持久化恢复
    view.unmount()
    view = renderDom(wrap('quiz-s1:m1:0', quizCode, true, submitter))
    expect(view.container.textContent).toContain('正确 1 / 2')
    expect(view.container.textContent).toContain('正确答案：B')

    // 流式态禁用且不露出已存作答
    view.unmount()
    view = renderDom(wrap('quiz-s1:m1:0', quizCode, false, submitter))
    expect(view.container.textContent).not.toContain('正确答案：B')
    view.render(wrap('quiz-s1:m1:0', quizCode, true, submitter))
    expect(view.container.textContent).toContain('正确答案：B')

    // 点击「让 Nova 讲错题」携带错题摘要发送追问
    clickButton(view.container, '让 Nova 讲错题（1 题）')
    await waitFor(() => sent.length === 1)
    expect(sent[0]).toContain('Python 切片练习')
    expect(sent[0]).toContain('第 1 题')
    expect(sent[0]).toContain('正确答案是 B')

    // 点击「重练错题」只清空答错的第 1 题，已答对的第 2 题保留绿色完成态
    clickButton(view.container, '重练错题（1 题）')
    expect(view.container.textContent).toContain('正确 1 / 1')
    expect(view.container.textContent).not.toContain('正确答案：B')
    expect(view.container.textContent).toContain('tuple 与 str 不可变')

    // 点击「重新作答」清空全部进度与待发箱
    clickButton(view.container, '重新作答')
    expect(view.container.textContent).not.toContain('tuple 与 str 不可变')
    expect(claimInterfaceState('quiz-s1')?.report).toEqual({
      widgets: [{ title: 'Python 切片练习', values: [] }]
    })

    // 多选漏选时明确标识「漏选」
    clickButton(view.container, 'tuple')
    clickButton(view.container, '提交本题')
    expect(view.container.querySelector('.inline-ui__quiz-option.is-missed')?.textContent).toContain('漏选')
  })

  it('Svg 支持点击热点切换 $var 与详情说明，并触发追问', async () => {
    const sent: string[] = []
    const submitter = async (text: string): Promise<VisualizationSubmitOutcome> => {
      sent.push(text)
      return { status: 'sent' as const }
    }
    const svgCode = [
      '$sel = "a"',
      'root = Svg([n1, n2], "0 0 240 100", "链表节点", $sel)',
      'n1 = {type: "rect", id: "a", x: 10, y: 20, w: 80, h: 40, rx: 8, fill: "info-soft", stroke: "info", label: "头节点", tip: "指向下一个元素"}',
      'n2 = {type: "rect", id: "b", x: 130, y: 20, w: 80, h: 40, rx: 8, fill: "surface", stroke: "muted", label: "尾节点", tip: "next 为 None", ask: "尾节点插入复杂度是多少？"}'
    ].join('\n')
    view = renderDom(wrap('svg-s1:m1:0', svgCode, true, submitter))
    expect(view.container.textContent).toContain('指向下一个元素')
    const target = view.container.querySelector('[aria-label="尾节点"]')
    expect(target).not.toBeNull()
    act(() => { target!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(view.container.textContent).toContain('next 为 None')
    clickButton(view.container, '深入讲讲')
    await waitFor(() => sent.length === 1)
    expect(sent[0]).toContain('尾节点插入复杂度是多少？')
  })

  it('CodeTrace 支持步进切换、变量变更对比、标准输出累积与卸载重挂持久化', () => {
    const traceCode = [
      'src = "total = 0\\nfor x in [2, 5]:\\n    total += x\\nprint(total)"',
      'steps = [{line: 1, note: "初始化 total", vars: {total: 0}}, {line: 3, note: "加上 2", vars: {total: 2, x: 2}}, {line: 4, note: "打印结果", vars: {total: 7, x: 5}, out: "7"}]',
      'root = CodeTrace(src, steps, "求和追踪", "python")'
    ].join('\n')
    view = renderDom(wrap('trace-s1:m1:0', traceCode, true))
    expect(view.container.textContent).toContain('第 1 / 3 步')
    expect(view.container.textContent).toContain('初始化 total')
    expect(view.container.querySelector('.inline-ui__trace-code .diff-token--keyword')).not.toBeNull()

    clickButton(view.container, '下一步')
    expect(view.container.textContent).toContain('第 2 / 3 步')
    expect(view.container.textContent).toContain('0 → ')
    expect(view.container.textContent).toContain('新增')

    clickButton(view.container, '下一步')
    expect(view.container.textContent).toContain('第 3 / 3 步')
    expect(view.container.querySelector('.inline-ui__trace-out-pre')?.textContent).toBe('7')

    // 卸载重挂后仍停在第 3 步
    view.unmount()
    view = renderDom(wrap('trace-s1:m1:0', traceCode, true))
    expect(view.container.textContent).toContain('第 3 / 3 步')
    view.unmount()

    // 递归入栈时不同栈帧的同名参数 n 不得误标为「3 → 2」变量变更
    const recTrace = [
      'src = "def dfs(n):\\n    if n == 0: return 0\\n    return dfs(n - 1)"',
      'steps = [{line: 2, vars: {n: 3}, stack: ["dfs(n=3)"]}, {line: 2, vars: {n: 2}, stack: ["dfs(n=3)", "dfs(n=2)"]}]',
      'root = CodeTrace(src, steps, "递归栈帧", "python")'
    ].join('\n')
    view = renderDom(wrap('trace-rec:m1:0', recTrace, true))
    clickButton(view.container, '下一步')
    expect(view.container.textContent).toContain('第 2 / 2 步')
    expect(view.container.textContent).not.toContain('3 → ')
  })

  it('学习宿主下 Python Code 块支持运行与输出展示，非学习宿主不暴露运行入口', async () => {
    const invoke = vi.fn().mockResolvedValue({
      ok: true,
      stdout: '42\n',
      stderr: '',
      steps: [],
      durationMs: 18,
      truncatedSteps: false
    })
    const prevApi = window.api
    ;(window as unknown as { api?: { invoke: typeof invoke } }).api = { invoke }
    const pyCode = 'root = Code("print(6 * 7)", "python")'
    try {
      // 非学习宿主不显示运行按钮
      view = renderDom(wrap('py-nonhost:m1:0', pyCode, true))
      expect(Array.from(view.container.querySelectorAll('button')).some(b => b.textContent?.includes('运行'))).toBe(false)
      view.unmount()

      // 学习宿主显示运行按钮并调用 learning:run-python
      view = renderDom(
        <InlineUiHostProvider value={true}>
          {wrap('py-host:m1:0', pyCode, true)}
        </InlineUiHostProvider>
      )
      clickButton(view.container, '运行')
      await waitFor(() => invoke.mock.calls.length === 1)
      expect(invoke).toHaveBeenCalledWith('learning:run-python', {
        sessionId: 'py-host',
        code: 'print(6 * 7)',
        trace: false,
        maxSteps: undefined
      })
      await waitFor(() => view!.container.textContent?.includes('42') === true)
      expect(view.container.textContent).toContain('18ms')
      view.unmount()

      // Quiz 内嵌 Python 代码块作答前隐藏运行按钮（防剧透），提交后解锁离线验证
      const quizPy = [
        'root = Quiz([q1], "运行验证")',
        'q1 = {q: "输出？", code: "print(6 * 7)", lang: "python", options: ["42", "13"], answer: 0, explain: "6*7=42"}'
      ].join('\n')
      view = renderDom(
        <InlineUiHostProvider value={true}>
          {wrap('py-quiz-host:m1:0', quizPy, true)}
        </InlineUiHostProvider>
      )
      expect(Array.from(view.container.querySelectorAll('button')).some(b => b.textContent?.includes('运行'))).toBe(false)
      clickButton(view.container, '42')
      expect(Array.from(view.container.querySelectorAll('button')).some(b => b.textContent?.includes('运行'))).toBe(true)
    } finally {
      ;(window as unknown as { api?: typeof prevApi }).api = prevApi
    }
  })

  it('学习宿主下 Python CodeTrace 支持编辑实跑、错误行号展示与还原原代码', async () => {
    const invoke = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        stdout: '9\n',
        stderr: '',
        steps: [
          { line: 1, endLine: null, note: null, vars: [{ name: 'n', value: '9', changed: false }], stack: ['<module>'], out: null },
          { line: 2, endLine: null, note: null, vars: [{ name: 'n', value: '9', changed: false }], stack: ['<module>'], out: '9' }
        ],
        durationMs: 24,
        truncatedSteps: false
      })
      .mockResolvedValueOnce({
        ok: false,
        stdout: '',
        stderr: '',
        error: 'ZeroDivisionError: division by zero',
        errorLine: 1,
        steps: [],
        durationMs: 11
      })
    const prevApi = window.api
    ;(window as unknown as { api?: { invoke: typeof invoke } }).api = { invoke }
    const traceCode = [
      'src = "n = 3\\nprint(n)"',
      'steps = [{line: 1, note: "原始步骤", vars: {n: 3}}]',
      'root = CodeTrace(src, steps, "实跑测试", "python")'
    ].join('\n')
    try {
      view = renderDom(
        <InlineUiHostProvider value={true}>
          {wrap('py-trace:m1:0', traceCode, true)}
        </InlineUiHostProvider>
      )
      clickButton(view.container, '编辑并实跑')
      const editor = view.container.querySelector('textarea')
      expect(editor).not.toBeNull()
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        setter.call(editor, 'n = 9\nprint(n)')
        editor!.dispatchEvent(new Event('input', { bubbles: true }))
      })
      clickButton(view.container, '运行并更新追踪')
      await waitFor(() => view!.container.textContent?.includes('CPython 实跑') === true)
      expect(view.container.textContent).toContain('24ms')
      expect(view.container.textContent).toContain('第 1 / 2 步')

      // 再次编辑为出错代码，展示精确行号错误
      clickButton(view.container, '编辑并实跑')
      const editor2 = view.container.querySelector('textarea')!
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        setter.call(editor2, '1 / 0')
        editor2.dispatchEvent(new Event('input', { bubbles: true }))
      })
      clickButton(view.container, '运行并更新追踪')
      await waitFor(() => view!.container.textContent?.includes('ZeroDivisionError') === true)
      expect(view.container.textContent).toContain('第 1 行')

      // 卸载重挂后实跑结果与报错仍在，不丢失
      view.unmount()
      view = renderDom(
        <InlineUiHostProvider value={true}>
          {wrap('py-trace:m1:0', traceCode, true)}
        </InlineUiHostProvider>
      )
      expect(view.container.textContent).toContain('ZeroDivisionError')
      expect(view.container.textContent).toContain('让 Nova 帮看报错')

      // 还原原代码恢复 AI 原始追踪
      clickButton(view.container, '还原原代码')
      expect(view.container.textContent).toContain('原始步骤')
      expect(view.container.textContent).not.toContain('CPython 实跑')
    } finally {
      ;(window as unknown as { api?: typeof prevApi }).api = prevApi
    }
  })
})
