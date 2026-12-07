import { describe, expect, it } from 'vitest'
import {
  MAX_INLINE_UI_CODE_CHARS,
  initialInlineUiVars,
  parseInlineUi,
  parseInlineUiWithDiagnostics,
  renderInlineUi,
  runInlineUiActions,
  type InlineUiNode,
  type InlineUiPrimitive,
  type InlineUiVars
} from '../../../../src/shared/inline-ui/inlineUiLanguage'

const render = (code: string, vars?: InlineUiVars): InlineUiNode | null => {
  const program = parseInlineUi(code)
  if (!program) return null
  return renderInlineUi(program, vars ?? initialInlineUiVars(program))
}

describe('inlineUiLanguage', () => {
  it('末尾半截语句整条跳过，不影响前面的定义', () => {
    const program = parseInlineUi('root = Text("OK")\nbroken = Col([1,')
    expect(program).not.toBeNull()
    expect(program!.definitions.has('broken')).toBe(false)
    const node = renderInlineUi(program!, initialInlineUiVars(program!))
    expect(node).toMatchObject({ type: 'text', text: 'OK' })
  })

  it('允许先引用后定义，定义流入后按定义渲染', () => {
    const node = render('root = Col([a])\na = Text("晚到", "muted")')
    expect(node).toMatchObject({
      type: 'col',
      children: [{ type: 'text', text: '晚到', style: 'muted' }]
    })
  })

  it('环引用不会死循环，环上的引用渲染为空', () => {
    const cyclic = render('a = Col([a])\nroot = a')
    expect(cyclic).toMatchObject({ type: 'col', children: [] })
    const mutual = render('a = b\nb = a\nroot = Text("ok")')
    expect(mutual).toMatchObject({ type: 'text', text: 'ok' })
  })

  it('各项上限生效', () => {
    // 代码长度：整块按代码块显示
    expect(parseInlineUi('x'.repeat(MAX_INLINE_UI_CODE_CHARS + 1))).toBeNull()

    // 语句数：第 101 条起被忽略，引用它的表达式求值为 null →「—」
    const defs = Array.from({ length: 120 }, (_, i) => `v${i} = ${i}`).join('\n')
    const node = render(`root = Text(v110)\n${defs}`)
    expect(node).toMatchObject({ type: 'text', text: '—' })

    // 深度：超过 32 层括号整条语句失败；不经括号的前缀运算符链同样封顶
    const deep = '('.repeat(40) + '1' + ')'.repeat(40)
    expect(render(`root = ${deep}`)).toBeNull()
    expect(render(`root = Text(${'!'.repeat(40)}true)`)).toBeNull()

    // 数组字面量超过 50 只留前 50
    const sixty = Array.from({ length: 60 }, () => 'Text("x")').join(', ')
    const col = render(`root = Col([${sixty}])`)
    expect(col?.type).toBe('col')
    expect((col as { children: unknown[] }).children).toHaveLength(50)

    // 节点数：超过 150 截断后续部分
    const texts = Array.from({ length: 200 }, () => 'Text("x")').join(', ')
    const big = render(`root = Col([${texts}])`)
    const count = (n: InlineUiNode): number =>
      1 + ('children' in n ? n.children.reduce((sum, c) => sum + count(c), 0) : 0)
    expect(count(big!)).toBeLessThanOrEqual(150)

    // Table 20 列 × 50 行（用名字引用让测试代码保持简短）
    const headers = Array.from({ length: 30 }, (_, i) => `"h${i}"`).join(', ')
    const rowRefs = Array.from({ length: 60 }, () => 'h').join(', ')
    const table = render(`h = [${headers}]\nr = [${rowRefs}]\nroot = Table(h, r)`)
    expect(table).toMatchObject({ type: 'table' })
    expect((table as { headers: string[] }).headers).toHaveLength(20)
    expect((table as { rows: string[][] }).rows).toHaveLength(50)

    // Bars 最多 12 项
    const items = Array.from({ length: 20 }, (_, i) => `{ label: "i${i}", value: ${i} }`).join(', ')
    const bars = render(`root = Bars([${items}])`)
    expect((bars as { items: unknown[] }).items).toHaveLength(12)
  })

  it('指数级拼接链能在合理时间内返回且字符串截断到 500', () => {
    const chain = ['a0 = "x"', ...Array.from({ length: 20 }, (_, i) => `a${i + 1} = a${i} + a${i}`)].join('\n')
    const start = Date.now()
    const node = render(`root = Text(a20)\n${chain}`)
    expect(Date.now() - start).toBeLessThan(2000)
    expect(node).toMatchObject({ type: 'text' })
    expect((node as { text: string }).text.length).toBeLessThanOrEqual(500)
  })

  it('除以 0、类型不匹配得到 null 而不是 NaN', () => {
    expect(render('root = Text(1 / 0)')).toMatchObject({ type: 'text', text: '—' })
    expect(render('root = Text(1 % 0)')).toMatchObject({ type: 'text', text: '—' })
    expect(render('root = Text("a" - 1)')).toMatchObject({ type: 'text', text: '—' })
    expect(render('root = Text(1 < "x")')).toMatchObject({ type: 'text', text: '—' })
    expect(render('root = Text(undefined_name)')).toMatchObject({ type: 'text', text: '—' })
  })

  it('&& / || 短路：左侧已定结果时右侧的除零不污染整个条件', () => {
    const guarded = (expr: string) => render(`root = Text(${expr} ? "ok" : "bad")\n$x = 0`)
    expect(guarded('$x != 0 && 10 / $x > 1')).toMatchObject({ type: 'text', text: 'bad' })
    expect(guarded('$x == 0 || 10 / $x > 1')).toMatchObject({ type: 'text', text: 'ok' })
    // 需要右侧时照常求值，右侧不是布尔仍得到 null
    expect(render('root = Text(true && 10 / $x > 1 ? "ok" : "bad")\n$x = 0')).toMatchObject({ type: 'text', text: '—' })
    expect(render('root = Text(1 && true)')).toMatchObject({ type: 'text', text: '—' })
  })

  it('动作在求值阶段不执行，点击时按当前变量求值', () => {
    const code = 'root = Button("加一", @Set($v, $v + 1))\n$v = 1'
    const program = parseInlineUi(code)!
    const vars = initialInlineUiVars(program)
    const node = renderInlineUi(program, vars) as Extract<InlineUiNode, { type: 'button' }>
    expect(node.actions).toMatchObject([{ kind: 'set', variable: 'v' }])
    // 求值阶段只生成描述，变量没有被改写
    expect(vars.v).toBe(1)
    // 点击时按当时变量求值
    const later: InlineUiVars = { v: 5 }
    expect(runInlineUiActions(node.actions, program, later)).toEqual({ vars: { v: 6 }, ask: null })
    // @Set 求值类型与声明类型不符时整次点击无效
    expect(runInlineUiActions(node.actions, program, { v: 's' } as InlineUiVars)).toBeNull()
  })

  it('多个动作按顺序生效，一次点击最多一次追问', () => {
    const code = [
      'root = Button("下一档", [@Set($a, $a + 1), @Set($b, $a * 10), @AskNova("档位", "现在是 " + $a), @AskNova("x", "y")])',
      '$a = 1',
      '$b = 0'
    ].join('\n')
    const program = parseInlineUi(code)!
    const node = renderInlineUi(program, initialInlineUiVars(program)) as Extract<InlineUiNode, { type: 'button' }>
    expect(node.actions.filter(a => a.kind === 'ask')).toHaveLength(1)
    // 后一个动作看到前一个动作的结果，追问文案用更新后的值
    expect(runInlineUiActions(node.actions, program, initialInlineUiVars(program))).toEqual({
      vars: { a: 2, b: 20 },
      ask: { label: '档位', prompt: '现在是 2' }
    })
  })

  it('@AskNova 求值为动作描述，preview 反映当前变量；其他位置的动作求值为 null', () => {
    const node = render('root = Button("问", @AskNova("标题", "值是 " + $v))\n$v = 3') as Extract<InlineUiNode, { type: 'button' }>
    expect(node.actions).toMatchObject([{ kind: 'ask' }])
    expect(node.preview).toBe('值是 3')
    expect(render('root = Text(@Set($v, 1))\n$v = 1')).toMatchObject({ type: 'text', text: '—' })
  })

  it('@Each 的 item / index 只在模板内可见，结果拍平进子节点', () => {
    const node = render([
      'items = [{name: "读", cost: 2}, {name: "写", cost: 5}]',
      'leak = Text(item)',
      'root = Col([Text("总计 " + @Sum(items, item.cost)), @Each(items, Text(index + 1 + ". " + item.name)), leak])'
    ].join('\n'))
    expect(node).toMatchObject({
      type: 'col',
      children: [
        { type: 'text', text: '总计 7' },
        { type: 'text', text: '1. 读' },
        { type: 'text', text: '2. 写' },
        // 具名定义里看不到模板局部变量
        { type: 'text', text: '—' }
      ]
    })
  })

  it('嵌套 @Each 的放大写法受求值预算约束，按时返回', () => {
    const start = Date.now()
    const node = render('r = @Range(1, 50)\nroot = Col(@Each(r, Col(@Each(r, Col(@Each(r, Text(item)))))))')
    expect(Date.now() - start).toBeLessThan(2000)
    expect(node?.type).toBe('col')
  })

  it('下标、长度与格式化函数', () => {
    expect(render('xs = [10, 20, 30]\nroot = Text(xs[1] + "/" + xs[-1] + "/" + xs.length)')).toMatchObject({ text: '20/30/3' })
    expect(render('root = Text(@Percent(0.256, 1))')).toMatchObject({ text: '25.6%' })
    expect(render('root = Text(@Format(1234.5, 2, " ms"))')).toMatchObject({ text: '1,234.50 ms' })
    const bars = render('root = Bars([{label: "a", value: 1234.567}], " ms")') as Extract<InlineUiNode, { type: 'bars' }>
    expect(bars.items[0].display).toBe('1,234.57 ms')
  })

  it('Tabs 绑定字符串变量时按标签选中，未知值回落第一页', () => {
    const code = 'tabs = [{label: "读", content: Text("R")}, {label: "写", content: Text("W")}]\nroot = Tabs(tabs, $view)\n$view = "写"'
    const program = parseInlineUi(code)!
    expect(renderInlineUi(program, initialInlineUiVars(program))).toMatchObject({ type: 'tabs', active: 1, binding: { variable: 'view', kind: 'string' } })
    expect(renderInlineUi(program, { view: '删' })).toMatchObject({ active: 0 })
  })

  it('Slider 校验与变量类型门槛', () => {
    const program = parseInlineUi('$v = 4\n$s = "a"\nroot = Col([Slider($v, "量", 1, 16, 1), Slider($s, "坏", 1, 16)])')!
    const node = renderInlineUi(program, initialInlineUiVars(program)) as { children: InlineUiNode[] }
    expect(node.children[0]).toMatchObject({ type: 'slider', variable: 'v', value: 4, valid: true })
    expect(node.children[1]).toMatchObject({ type: 'slider', valid: false })
    const bad = render('$v = 1\nroot = Slider($v, "量", 16, 1)') as { valid: boolean }
    expect(bad.valid).toBe(false)
  })

  it('Diagram 支持数组与对象两种语法、过滤悬空边并绑定 $node（数字或字符串）', () => {
    const objCode = [
      '$n = "store"',
      'root = Diagram({nodes: [{id: "ui", label: "界面"}, {id: "store", label: "存储", ask: "怎么落盘"}], edges: [{from: "ui", to: "store", label: "invoke"}, {from: "ui", to: "missing"}], zones: [{label: "核心", nodeIds: ["store"]}]}, $n)'
    ].join('\n')
    const objNode = render(objCode) as Extract<InlineUiNode, { type: 'diagram' }>
    expect(objNode).toMatchObject({
      type: 'diagram',
      edges: [{ from: 'ui', to: 'store', label: 'invoke', style: 'solid' }],
      zones: [{ label: '核心', nodeIds: ['store'] }],
      selected: { variable: 'n', kind: 'string', index: 1 }
    })

    const arrCode = [
      '$idx = 1',
      'root = Diagram([{id: "a", label: "A"}, {id: "b", label: "B"}], [{from: "a", to: "b", style: "dashed"}], $idx, [{label: "层", nodes: ["a"]}])'
    ].join('\n')
    const arrNode = render(arrCode) as Extract<InlineUiNode, { type: 'diagram' }>
    expect(arrNode).toMatchObject({
      type: 'diagram',
      edges: [{ from: 'a', to: 'b', style: 'dashed' }],
      zones: [{ label: '层', nodeIds: ['a'] }],
      selected: { variable: 'idx', kind: 'number', index: 1 }
    })
  })

  it('Plot 使用安全数学解析、在断域/除零点产出 null，且随滑块调参保持初始 Y 轴锁定', () => {
    const code = [
      '$k = 1',
      'root = Plot([{name: "wave", expr: "$k * sin(x) + sqrt(x)", area: true}], [-1, 4])'
    ].join('\n')
    const program = parseInlineUi(code)!
    expect(program).not.toBeNull()
    const initial = renderInlineUi(program, initialInlineUiVars(program)) as Extract<InlineUiNode, { type: 'plot' }>
    expect(initial.type).toBe('plot')
    // x < 0 处 sqrt(x) 非法，产出 null 不整条失败；x >= 0 处有限
    expect(initial.series[0].points.some(([, y]) => y === null)).toBe(true)
    expect(initial.series[0].points.some(([x, y]) => x > 1 && y !== null)).toBe(true)

    const updated = renderInlineUi(program, { k: 3 }) as Extract<InlineUiNode, { type: 'plot' }>
    expect(updated.yMin).toBe(initial.yMin)
    expect(updated.yMax).toBe(initial.yMax)
    expect(updated.series[0].area).toBe(true)
  })

  it('Plot 在采样点之间的奇点处标记 breaks 并限制离群极值撑爆自动 Y 轴', () => {
    const pole = render('root = Plot("1/(x-0.01)", [-1, 1])') as Extract<InlineUiNode, { type: 'plot' }>
    expect(pole.type).toBe('plot')
    expect(pole.series[0].points).toHaveLength(161)
    expect(pole.yMax - pole.yMin).toBeLessThan(100)
    const breaks = pole.series[0].breaks ?? []
    expect(breaks.length).toBeGreaterThan(0)
    expect(
      breaks.some(idx => {
        const x0 = pole.series[0].points[idx]?.[0]
        const x1 = pole.series[0].points[idx + 1]?.[0]
        return x0 !== undefined && x1 !== undefined && x0 <= 0.01 && x1 >= 0.01
      })
    ).toBe(true)
  })

  it('Compare 支持方案卡对比，图像模式仅放行安全 nova-image:// 地址', () => {
    const plan = render(
      'root = Compare({title: "方案 A", badge: "推荐", tone: "success", summary: "单写入源", items: [{label: "复杂度", value: "低"}]}, {title: "方案 B", tone: "warning", items: [{label: "复杂度", value: "高"}]}, "对比")'
    ) as Extract<InlineUiNode, { type: 'compare' }>
    expect(plan).toMatchObject({
      type: 'compare',
      title: '对比',
      left: { title: '方案 A', badge: '推荐', tone: 'success' },
      right: { title: '方案 B', tone: 'warning' }
    })

    const mediaOk = render(
      'root = Compare({src: "nova-image://sess-1/0123456789abcdef.png", label: "前"}, {src: "nova-image://sess-1/fedcba9876543210.png", label: "后"})'
    ) as Extract<InlineUiNode, { type: 'compare-media' }>
    expect(mediaOk.type).toBe('compare-media')
    expect(mediaOk.before.src).toBe('nova-image://sess-1/0123456789abcdef.png')

    for (const badSrc of [
      'https://example.com/0123456789abcdef.png',
      'data:image/png;base64,AAAA',
      'file:///tmp/0123456789abcdef.png',
      'nova-image://sess-1/../0123456789abcdef.png',
      'nova-image://sess-1/nonhex.png'
    ]) {
      expect(
        render(`root = Compare({src: "${badSrc}"}, {src: "nova-image://sess-1/fedcba9876543210.png"})`)
      ).toBeNull()
    }
  })

  it('别名组件、Chart hbar/stacked、Card tone、Stat size 与 Table 过滤和富单元格', () => {
    const code = [
      '$q = "cache"',
      'root = Stack([Metric("命中率", "98%", "success", "近 1 小时", "hero"), Card([Table(["组件", "趋势", "变化", "占比"], rows, {filter: $q, sortable: true})], "明暗对比", "muted"), BarChart({labels: ["Q1", "Q2"], series: [{name: "读", values: [10, 20]}, {name: "写", values: [5, 8]}]}, "ms", {stacked: true})])',
      'rows = [["Cache Store", {text: "", spark: [1, 3, 2]}, {delta: "+12%"}, {text: "80%", bar: 80, max: 100}], ["DB Engine", {badge: "慢", tone: "danger"}, {delta: "-3%"}, {text: "20%", bar: 20, max: 100}]]'
    ].join('\n')
    const tree = render(code) as {
      type: string
      children: [
        Extract<InlineUiNode, { type: 'stat' }>,
        Extract<InlineUiNode, { type: 'card' }>,
        Extract<InlineUiNode, { type: 'chart' }>
      ]
    }
    expect(tree.type).toBe('col')
    expect(tree.children[0]).toMatchObject({ type: 'stat', size: 'hero', tone: 'success' })
    expect(tree.children[1]).toMatchObject({ type: 'card', tone: 'muted' })
    const table = tree.children[1].children[0] as Extract<InlineUiNode, { type: 'table' }>
    expect(table.rows).toHaveLength(1)
    expect(table.rows[0][0]).toBe('Cache Store')
    expect(table.richCells?.[0][1]).toMatchObject({ spark: [1, 3, 2] })
    expect(table.richCells?.[0][2]).toMatchObject({ delta: '+12%', deltaSign: 1 })
    expect(table.richCells?.[0][3]).toMatchObject({ bar: 80, max: 100 })
    const hbar = render('root = HBarChart([{label: "A", value: 12}], "ms", {stacked: true})') as Extract<InlineUiNode, { type: 'chart' }>
    expect(hbar).toMatchObject({ type: 'chart', kind: 'hbar', stacked: true })
    expect(tree.children[2]).toMatchObject({ type: 'chart', kind: 'bar', stacked: true })
  })

  it('确定性格式容错只恢复含义明确的标点/引号/尾分号/多余围栏/末尾缺闭括号，并保留精确行号', () => {
    // 1. 中文弯引号与全角标点在字符串外可恢复，直引号内部弯引号原样保留
    const smartRes = parseInlineUiWithDiagnostics(
      'root = Card（[Stat（“延迟”， “称为” + “热路径”）， Text("保留“内部”弯引号")]， “性能总览”）;'
    )
    expect(smartRes.strictOk).toBe(false)
    expect(smartRes.recoveries).toEqual(expect.arrayContaining(['smart_quotes', 'fullwidth_punctuation', 'trailing_semicolon']))
    const smartNode = renderInlineUi(smartRes.program!, initialInlineUiVars(smartRes.program!))
    expect(smartNode).toMatchObject({
      type: 'card',
      title: '性能总览',
      children: [
        { type: 'stat', label: '延迟', value: '称为热路径' },
        { type: 'text', text: '保留“内部”弯引号' }
      ]
    })

    // 2. 意外夹带的 markdown 围栏可恢复，且跳过围栏不偏移后续行号
    const fenceRes = parseInlineUiWithDiagnostics([
      '```openui',
      'a = Text("第一行")',
      'root = Card([a], "标题")',
      '```'
    ].join('\n'))
    expect(fenceRes.strictOk).toBe(false)
    expect(fenceRes.recoveries).toEqual(expect.arrayContaining(['stray_fence']))
    expect(renderInlineUi(fenceRes.program!, initialInlineUiVars(fenceRes.program!))).toMatchObject({
      type: 'card',
      title: '标题'
    })

    // 3. 真正不可恢复的错误报告精确的 1-based 原始行号（含前置空行/注释/多余围栏）
    const brokenRes = parseInlineUiWithDiagnostics([
      '// 注释第 1 行',
      '',
      'a = Text("ok")',
      'root = Card([',
      '  badLowerCase(123)',
      '])'
    ].join('\n'))
    expect(brokenRes.strictOk).toBe(false)
    expect(brokenRes.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ line: 5, statementName: 'root' })
    ]))
    expect(renderInlineUi(brokenRes.program!, initialInlineUiVars(brokenRes.program!))).toBeNull()
  })

  it('本地失败样本重放：独立区分首次严格解析率与容错后不可恢复率', () => {
    const corpus: Array<{ id: string; code: string; expectStrict: boolean; expectRecovered: boolean }> = [
      { id: 'clean-stat', code: 'root = Stat("命中率", "96%", "success")', expectStrict: true, expectRecovered: true },
      { id: 'clean-chart', code: 'root = BarChart({labels: ["A", "B"], series: [{name: "读", values: [10, 20]}]}, "ms")', expectStrict: true, expectRecovered: true },
      { id: 'clean-flow', code: 'root = Flow([{title: "输入"}, {title: "处理"}, {title: "输出"}])', expectStrict: true, expectRecovered: true },
      { id: 'clean-table', code: 'root = Table(["列1", "列2"], [["甲", "1"], ["乙", "2"]])', expectStrict: true, expectRecovered: true },
      { id: 'clean-tabs', code: '$t = 0\nroot = Tabs([{label: "一", body: [Text("A")]}, {label: "二", body: [Text("B")]}], $t)', expectStrict: true, expectRecovered: true },
      { id: 'clean-pie', code: 'root = Chart("pie", [{label: "读", value: 70}, {label: "写", value: 30}], "%")', expectStrict: true, expectRecovered: true },
      { id: 'rec-smart-quote', code: 'root = Stat(“吞吐”， “1200/s”)', expectStrict: false, expectRecovered: true },
      { id: 'rec-fullwidth-colon', code: 'root = Bars([{label：“缓存”， value：88}， {label：“直读”， value：12}]， “%”)', expectStrict: false, expectRecovered: true },
      { id: 'rec-trailing-semi', code: 'a = Text("ok");\nroot = Card([a], "标题");', expectStrict: false, expectRecovered: true },
      { id: 'rec-stray-fence', code: '```openui\nroot = Callout("说明", "提示", "info")\n```', expectStrict: false, expectRecovered: true },
      { id: 'rec-mixed-semi-quote', code: 'root = Flow([{title: “步骤一”}, {title: “步骤二”}]);', expectStrict: false, expectRecovered: true },
      { id: 'rec-fullwidth-parens', code: 'root = Col（[Text（"行一"）， Text（"行二"）]）', expectStrict: false, expectRecovered: true },
      { id: 'rec-single-smart-quotes', code: 'root = Badge(‘完成’， ‘success’);', expectStrict: false, expectRecovered: true },
      { id: 'rec-fence-plus-semi', code: '```openui\n$x = 2;\nroot = Stat("并发", $x + "x");\n```', expectStrict: false, expectRecovered: true },
      { id: 'unrec-unclosed-paren', code: 'root = Card([Stat("P95", "4.2ms")], "延迟"', expectStrict: false, expectRecovered: false },
      { id: 'unrec-mid-stream-comma', code: 'root = Col([Text("A"),', expectStrict: false, expectRecovered: false },
      { id: 'unrec-lowercase-comp', code: 'root = card([Text("A")])', expectStrict: false, expectRecovered: false },
      { id: 'unrec-unclosed-string', code: 'root = Text("没有闭合的字符串)', expectStrict: false, expectRecovered: false },
      { id: 'unrec-unknown-comp', code: 'root = UnknownWidget("x")', expectStrict: true, expectRecovered: false },
      { id: 'unrec-no-root', code: 'helper = Text("缺少 root")', expectStrict: false, expectRecovered: false }
    ]

    let strictPass = 0
    let recoveredPass = 0
    for (const sample of corpus) {
      const res = parseInlineUiWithDiagnostics(sample.code)
      const rendered = res.program ? renderInlineUi(res.program, initialInlineUiVars(res.program)) : null
      const strictRendered = res.strictOk && rendered !== null
      const finalRendered = rendered !== null
      expect(res.strictOk, `${sample.id} strictOk`).toBe(sample.expectStrict)
      expect(finalRendered, `${sample.id} finalRendered`).toBe(sample.expectRecovered)
      if (strictRendered) strictPass += 1
      if (finalRendered) recoveredPass += 1
    }
    // 严格首次渲染率 6/20 (30%) → 容错后成功渲染 14/20 (70%)，6 条真实结构损坏/缺闭括号样本保持不可恢复（不猜测补全）
    expect(strictPass).toBe(6)
    expect(recoveredPass).toBe(14)
  })

  it('支持命名参数语法（含 $var、高亮行、图表堆叠与 Diagram 字段）', () => {
    const tableCode = [
      'root = Table(headers: ["阶段", "耗时"], rows: [["检索", "12ms"], ["重排", "38ms"]], highlightRow: 1)'
    ].join('\n')
    const tableProg = parseInlineUi(tableCode)
    expect(tableProg).not.toBeNull()
    const tableTree = renderInlineUi(tableProg!, initialInlineUiVars(tableProg!))
    expect(tableTree).toEqual(expect.objectContaining({
      type: 'table',
      headers: ['阶段', '耗时'],
      highlight: 1
    }))

    const sliderCode = [
      '$k = 4',
      'root = Col(children: [Slider(var: $k, label: "TopK", min: 1, max: 10, step: 1), Stat(label: "已选", value: $k, tone: "info")])'
    ].join('\n')
    const sliderProg = parseInlineUi(sliderCode)
    expect(sliderProg).not.toBeNull()
    const sliderTree = renderInlineUi(sliderProg!, initialInlineUiVars(sliderProg!))
    expect(sliderTree?.type).toBe('col')

    const diagramCode = [
      'root = Diagram(nodes: [{id: "a", label: "入口", file: "src/a.ts:1-10"}, {id: "b", label: "处理"}], edges: [{from: "a", to: "b", label: "调用"}])'
    ].join('\n')
    const diagramProg = parseInlineUi(diagramCode)
    expect(diagramProg).not.toBeNull()
    const diagramTree = renderInlineUi(diagramProg!, initialInlineUiVars(diagramProg!))
    expect(diagramTree).toEqual(expect.objectContaining({
      type: 'diagram',
      nodes: expect.arrayContaining([
        expect.objectContaining({ id: 'a', file: 'src/a.ts:1-10' })
      ])
    }))
  })

  it('Quiz 支持单选、多选、字母/文本答案归一、代码字段与模式默认值，非法题集返回 null', () => {
    const code = [
      'root = Quiz(questions: [q1, q2, q3, q4, q5, q6], title: "Python 基础测验")',
      'q1 = {q: "输出是什么？", code: "print(len([1, 2, 3]))", lang: "python", options: ["2", "3", "4"], answer: "B", hint: "数元素个数", explain: "列表有 3 个元素"}',
      'q2 = {q: "不可变类型有哪些？", options: ["list", "tuple", "str"], answer: [1, 2], explain: "tuple 和 str 不可变"}',
      'q3 = {q: "字典按什么取值？", options: ["下标", "键名"], answer: "键名"}',
      'q4 = {q: "切片 [1:3] 含右端点吗？", options: ["包含", "不包含"], answer: 1}',
      'q5 = {q: "多选字母串答案", options: ["A项", "B项", "C项", "D项"], answer: "AC"}',
      'q6 = {q: "是非布尔答案", options: ["正确", "错误"], answer: true}'
    ].join('\n')
    const prog = parseInlineUi(code)
    expect(prog).not.toBeNull()
    const tree = renderInlineUi(prog!, initialInlineUiVars(prog!))
    expect(tree?.type).toBe('quiz')
    if (tree?.type === 'quiz') {
      expect(tree.title).toBe('Python 基础测验')
      expect(tree.mode).toBe('paged')
      expect(tree.items).toHaveLength(6)
      expect(tree.items[0]).toEqual(expect.objectContaining({
        answers: [1],
        multi: false,
        code: 'print(len([1, 2, 3]))',
        language: 'python',
        hint: '数元素个数'
      }))
      expect(tree.items[1]).toEqual(expect.objectContaining({
        answers: [1, 2],
        multi: true
      }))
      expect(tree.items[2].answers).toEqual([1])
      expect(tree.items[4]).toEqual(expect.objectContaining({
        answers: [0, 2],
        multi: true
      }))
      expect(tree.items[5].answers).toEqual([0])
    }

    const shortProg = parseInlineUi('root = Quiz([{q: "1+1=?", options: ["1", "2"], answer: 1}])')
    const shortTree = renderInlineUi(shortProg!, initialInlineUiVars(shortProg!))
    expect(shortTree?.type === 'quiz' ? shortTree.mode : null).toBe('list')

    const badProg = parseInlineUi('root = Quiz([{q: "越界答案", options: ["A", "B"], answer: 9}])')
    expect(renderInlineUi(badProg!, initialInlineUiVars(badProg!))).toBeNull()

    const softCard = parseInlineUi('root = Card([Text("内容")], "摘要", "soft")')
    const softTree = renderInlineUi(softCard!, initialInlineUiVars(softCard!))
    expect(softTree?.type === 'card' ? softTree.tone : null).toBe('muted')
  })

  it('Svg 支持 $var + @Sin/@Cos 联动与热点字段，同时过滤非法颜色、路径和 transform', () => {
    const code = [
      '$a = 0',
      'root = Svg([g, badPath, pt], "0 0 200 120", "单位圆", $sel)',
      '$sel = "p0"',
      'g = {type: "group", transform: "translate(100 60) rotate(30)", items: [{type: "circle", cx: 0, cy: 0, r: 40, stroke: "info", fill: "#ff0000"}]}',
      'badPath = {type: "path", d: "M0 0; alert(1)"}',
      'pt = {type: "circle", id: "p0", cx: @Round(100 + 40 * @Cos($a)), cy: @Round(60 - 40 * @Sin($a)), r: 6, fill: "success", label: "动点", tip: "余弦横坐标，正弦纵坐标"}'
    ].join('\n')
    const prog = parseInlineUi(code)
    expect(prog).not.toBeNull()
    const tree = renderInlineUi(prog!, initialInlineUiVars(prog!))
    expect(tree?.type).toBe('svg')
    if (tree?.type === 'svg') {
      expect(tree.viewBox).toEqual({ x: 0, y: 0, w: 200, h: 120 })
      // badPath 被安全过滤，仅剩 g 和 pt
      expect(tree.shapes).toHaveLength(2)
      const group = tree.shapes[0]
      expect(group.type).toBe('group')
      if (group.type === 'group') {
        expect(group.transform).toBe('translate(100 60) rotate(30)')
        const circle = group.items[0]
        // 非白名单 #ff0000 回退到安全默认 token
        expect(circle.type === 'circle' ? circle.fill : null).toBe('info')
      }
      const pt = tree.shapes[1]
      expect(pt.type === 'circle' ? [pt.cx, pt.cy] : null).toEqual([140, 60])
    }

    const badTransform = parseInlineUi('root = Svg([{type: "group", transform: "translate(10) evil(1)", items: [{type: "rect", x: 0, y: 0, w: 10, h: 10}]}])')
    const btTree = renderInlineUi(badTransform!, initialInlineUiVars(badTransform!))
    expect(btTree?.type === 'svg' && btTree.shapes[0]?.type === 'group' ? btTree.shapes[0].transform : 'bad').toBeNull()
  })

  it('CodeTrace 解析源码行号、对象/数组变量与调用栈，空步骤返回 null', () => {
    const code = [
      'src = "total = 0\\nfor x in [2, 5]:\\n    total += x\\nprint(total)"',
      'steps = [{line: 1, note: "初始化", vars: {total: 0}}, {line: 3, note: "累加", vars: "total=2, x=2", stack: ["main()"], out: "2"}]',
      'root = CodeTrace(src, steps, "循环求和", "python")'
    ].join('\n')
    const prog = parseInlineUi(code)
    expect(prog).not.toBeNull()
    const tree = renderInlineUi(prog!, initialInlineUiVars(prog!))
    expect(tree?.type).toBe('codetrace')
    if (tree?.type === 'codetrace') {
      expect(tree.title).toBe('循环求和')
      expect(tree.language).toBe('python')
      expect(tree.steps).toHaveLength(2)
      expect(tree.steps[1]).toEqual(expect.objectContaining({
        line: 3,
        stack: ['main()'],
        out: '2'
      }))
    }

    const emptySteps = parseInlineUi('root = CodeTrace("x = 1", [])')
    expect(renderInlineUi(emptySteps!, initialInlineUiVars(emptySteps!))).toBeNull()
  })
})
