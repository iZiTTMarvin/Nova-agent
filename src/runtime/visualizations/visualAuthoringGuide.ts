/**
 * 学习会话可视化写法说明：openui 内联交互组件语言。
 * 文本属于稳定系统提示；示例由 openui 解析器验证。
 */

const OPENUI_REFERENCE = `## Inline widget (\`\`\`openui block inside your reply)
Embed an interactive widget in the final reply. Write \`root = …\` first, define parts top-down for streaming.

Syntax
- One statement per line (continues while brackets stay open); // starts a comment.
- \`name = expr\` defines a value/component (forward refs allowed); \`root\` renders. \`$name = literal\` declares typed live state.
- Expressions: numbers, "strings" (\\n break), true/false/null, [arrays], {key: value}, names, $vars, a.b, a[i], list.length, + - * / %, == != < <= > >=, && || !, cond ? a : b. Mistakes evaluate to "—".

Components (positional args; ? = optional; tone = "neutral" | "info" | "success" | "warning" | "danger")
- Layout: Col(children), Row(children), Grid(children, columns?), Card(children, title?, "default" | "muted" | "flat"), Tabs([{label, content}], $tab?), Collapsible(title, children, open?)
- Content: Text(text, "title" | "body" | "strong" | "muted"), Callout(text, tone?, title?), Badge(text, tone?), List(items, ordered?), KV([{label, value}] or {key: value}), Code(code, lang?), Divider()
- Data: Stat(label, value, tone?, hint?, "default" | "lg" | "hero"), Progress(label, value, max?, tone?), Table(headers, rows, highlightRow or {highlight?, filter?, sortable?}), Bars([{label, value}], unit?), Chart("bar" | "hbar" | "line" | "area", [{label, value}] or {labels, series: [{name, values}]}, unit?, {stacked?}), Chart("pie" | "donut", [{label, value}], unit?), Plot(series or [{name, expr, area?}], [xMin, xMax], [yMin, yMax]?, unit?)
- Teaching: Flow([{title, detail}], $step?, "row" | "col"), Architecture(layers, $module?), Diagram({nodes: [{id, label, sub?, tag?, tier?, detail?, meta?, file?, ask?}], edges: [{from, to, label?, style?}], zones?: [{label, nodeIds}]}, $node?), Steps([{title, detail}], $step?), Walkthrough(phases, $step?), Flashcard(front, back), Compare(left, right, title?)
- Input: Slider($n, label, min, max, step?, unit?), Choice($s, options, label?), Select($s, options, label?), Switch($b, label), Input($s, label, placeholder?), Button(label, action or [actions], "primary" | "secondary")
- Rich formats: Table cells support {text, badge?, tone?, delta?, bar?, max?, spark?}. Text, Callout, List, KV, Card titles and Diagram/Walkthrough details render inline \`code\`, **bold** and $math$. Compare accepts {title, summary?, badge?, tone?, items} cards or existing session \`nova-image://\` media objects {src, label?, caption?} (never external URLs, \`data:\` or base64).
- Architecture: <= 5 layers x 5 nodes {title, meta?, detail?, data?, code?, file?, ask?}. Walkthrough: 3-5 phases <= 6 steps. code only for implementation/source requests; file may attach real workspace path[:start-end] for on-demand source preview.

Functions: @Round / @Floor / @Ceil(x, digits?), @Abs(x), @Sqrt(x), @Pow(x, y), @Min / @Max(list or numbers), @Clamp(x, lo, hi), @Sum / @Avg(list, itemExpr?), @Len(x), @Range(start, end, step?) (inclusive), @Each(list, itemExpr), @Filter(list, cond), @Join(list, sep?), @Format(x, digits?, unit?), @Percent(ratio, digits?). Inside @Each / @Filter / @Sum / @Avg use \`item\` and \`index\`.
Actions (Button only): @Set($v, expr), @Reset(), @AskNova(label, prompt) — sends prompt as next user question (explicit follow-ups only).

Rules
- Place widgets in the final answer after tool calls (<= 150 nodes, lists <= 50). No HTML, links, colors or base64 images.
- Chat column ~736px: Row holds 2-3 controls or Stat items; stack large visuals in Col or Tabs; Table <= 4-5 concise columns.
- Use real names and verified numbers; point out what to inspect without repeating contents. Act on "[界面状态]" updates silently.`

interface OpenUiExample {
  readonly title: string
  readonly code: string
}

const OPENUI_EXAMPLES: readonly OpenUiExample[] = [
  {
    title: 'Parameter simulator',
    code: [
      'root = Col([Row([Slider($n, "并发数", 1, 32, 1), Stat("估算吞吐", @Format(qps, 0, " req/s"), "info", null, "lg")]), ask])',
      '$n = 8',
      'qps = @Round($n * 1000 / (12 + $n * 0.4))',
      'ask = Button("分析瓶颈", @AskNova("瓶颈", "并发 " + $n + " 时瓶颈在哪？"), "secondary")'
    ].join('\n')
  },
  {
    title: 'Interactive diagram with zones',
    code: [
      'root = Diagram({nodes: [ui, bridge, store], edges: [e1, e2], zones: [{label: "渲染层", nodeIds: ["ui"]}]}, $node)',
      '$node = 0',
      'ui = {id: "ui", tag: "UI", label: "界面组件", sub: "发起交互请求", tier: "primary", detail: "收集用户操作并发送类型化命令", ask: "界面如何监听回执？"}',
      'bridge = {id: "bridge", label: "类型化桥接", detail: "校验参数并转发至主进程"}',
      'store = {id: "store", label: "会话存储", sub: "单一写入源", detail: "序列化落盘并广播状态变更"}',
      'e1 = {from: "ui", to: "bridge", label: "invoke"}',
      'e2 = {from: "bridge", to: "store", label: "persist"}'
    ].join('\n')
  },
  {
    title: 'Option comparison and chart tabs',
    code: [
      'root = Tabs([{label: "方案对比", content: Compare(optA, optB, "写入一致性方案")}, {label: "延迟对比", content: Chart("hbar", metrics, "ms")}])',
      'optA = {title: "单一写入源", badge: "推荐", tone: "success", summary: "状态统一由主存储提交", items: [{label: "一致性", value: "崩溃恢复零分叉"}]}',
      'optB = {title: "多端直写", tone: "warning", summary: "各自更新本地副本", items: [{label: "一致性", value: "异常中断易冲突"}]}',
      'metrics = [{label: "直读数据库", value: 38}, {label: "命中缓存", value: 4}]'
    ].join('\n')
  },
  {
    title: 'Phased walkthrough',
    code: [
      'root = Walkthrough([prepare, loop], $step)',
      '$step = 0',
      'prepare = {title: "准备输入", io: "问题 → 上下文", steps: [initHistory]}',
      'initHistory = {title: "整理对话历史", detail: "把系统提示和用户问题装配为模型输入", ask: "为什么要控制历史预算？"}',
      'loop = {title: "模型往返", steps: [callModel, runTool]}',
      'callModel = {title: "请求模型", detail: "发送当前上下文并接收增量回复或工具调用"}',
      'runTool = {title: "执行工具", detail: "执行只读工具并把结果追加回消息流"}'
    ].join('\n')
  }
]

function renderExamples(): string {
  return OPENUI_EXAMPLES
    .map(example => `Example — ${example.title}:\n\`\`\`openui\n${example.code}\n\`\`\``)
    .join('\n\n')
}

/** 学习会话系统提示里的稳定写法说明：全部通过 openui 内联组件交付可视化 */
export function renderLearnVisualGuide(): string {
  return `${OPENUI_REFERENCE}\n\n${renderExamples()}`
}
