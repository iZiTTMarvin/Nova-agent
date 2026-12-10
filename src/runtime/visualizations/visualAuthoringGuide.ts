/**
 * 学习会话可视化写法说明：openui 内联交互组件语言。
 * 文本属于稳定系统提示；组件签名由同源目录生成，示例由 openui 解析器验证。
 */
import { renderInlineUiComponentLines } from '../../shared/inline-ui/inlineUiCatalog'

const OPENUI_REFERENCE = `## Inline widget (\`\`\`openui block inside your reply)
Embed an interactive widget in the final reply. Write \`root = …\` first, define parts top-down for streaming.

Syntax
- One stmt/line (continues while brackets open); // comment.
- \`name = expr\` defines value/component (forward refs ok); \`root\` renders. \`$name = literal\` declares typed state.
- Expr: nums, "strings" (\\n break), bool/null, [arrays], {k: v}, names, $vars, a.b, a[i], list.length, + - * / %, == != < <= > >=, && || !, cond ? a : b. Errors → "—".

Components (positional args; ? = optional; tone = "neutral"|"info"|"success"|"warning"|"danger")
${renderInlineUiComponentLines()}
- Rich text: Text/Callout/List/KV/Card title/Quiz/Diagram/Walkthrough render \`code\`, **bold**, $math$. Table cells accept {text, badge?, tone?, delta?, bar?, max?, spark?}. Compare accepts cards or session \`nova-image://\` {src, label?, caption?}.
- Quiz: <= 20 items; 0-based answer (or array/"AC"); optional code/lang.
- Svg: shapes [rect|circle|ellipse|line|path|polyline|polygon|text|group] + label/tip/ask/id/active; colors: none/ink/muted/faint/surface/card/accent/info/success/warning/danger/-soft/series1..6.
- CodeTrace: <= 80 steps {line, note?, vars?, stack?, out?}.
- Architecture: <= 5x5 nodes {title, meta?, detail?, data?, code?, file?, ask?}. Walkthrough: 3-5 phases <= 6 steps. code only for implementation/source requests; file attaches path[:start-end] for on-demand source preview.

Functions: @Round/@Floor/@Ceil(x, digits?), @Abs(x), @Sqrt(x), @Pow(x, y), @Sin(rad), @Cos(rad), @Min/@Max(list or nums), @Clamp(x, lo, hi), @Sum/@Avg(list, itemExpr?), @Len(x), @Range(start, end, step?), @Each(list, itemExpr), @Filter(list, cond), @Join(list, sep?), @Format(x, digits?, unit?), @Percent(ratio, digits?). Use \`item\`/\`index\` in @Each/@Filter/@Sum/@Avg.
Actions (Button): @Set($v, expr), @Reset(), @AskNova(label, prompt).

Rules
- Final answer only (<= 2 blocks, <= 150 nodes, lists <= 50). One Quiz block max; define every referenced id before closing fence; no draft repeats, HTML, links, hex colors or base64.
- ~736px column: Row holds 2-3 controls/Stats; stack large visuals in Col/Tabs; Table <= 4-5 cols.
- Use real names/numbers; point out what to inspect. Act on "[界面状态]" silently.`

interface OpenUiExample {
  readonly title: string
  readonly code: string
}

const OPENUI_EXAMPLES: readonly OpenUiExample[] = [
  {
    title: 'Slider-driven simulator and Svg',
    code: [
      'root = Col([Row([Slider($i, "窗口起点", 0, 1, 1), Stat("窗口和", vals[$i] + vals[$i + 1], "info")]), Svg([b0, b1, b2, win], "0 0 280 90", "滑动窗口")])',
      '$i = 0',
      'vals = [2, 5, 7]',
      'b0 = {type: "rect", x: 20, y: 24, w: 68, h: 40, rx: 8, fill: "surface", stroke: "muted", label: "2"}',
      'b1 = {type: "rect", x: 100, y: 24, w: 68, h: 40, rx: 8, fill: "surface", stroke: "muted", label: "5"}',
      'b2 = {type: "rect", x: 180, y: 24, w: 68, h: 40, rx: 8, fill: "surface", stroke: "muted", label: "7"}',
      'win = {type: "rect", x: 14 + $i * 80, y: 16, w: 160, h: 56, rx: 10, fill: "info-soft", stroke: "info", strokeWidth: 2, tip: "覆盖 [" + $i + ".." + ($i + 1) + "]"}'
    ].join('\n')
  },
  {
    title: 'Interactive diagram',
    code: [
      'root = Diagram({nodes: [ui, store], edges: [{from: "ui", to: "store", label: "invoke"}], zones: [{label: "渲染层", nodeIds: ["ui"]}]}, $node)',
      '$node = 0',
      'ui = {id: "ui", tag: "UI", label: "界面", tier: "primary", detail: "发起类型化命令", ask: "界面如何收回执？"}',
      'store = {id: "store", label: "存储", sub: "单一写入源", detail: "落盘并广播变更"}'
    ].join('\n')
  },
  {
    title: 'Compare and walkthrough',
    code: [
      'root = Tabs([{label: "对比", content: Compare(a, b)}, {label: "步骤", content: Walkthrough([loop], $step)}])',
      '$step = 0',
      'a = {title: "单一写入源", badge: "推荐", tone: "success", items: [{label: "一致性", value: "零分叉"}]}',
      'b = {title: "多端直写", tone: "warning", items: [{label: "一致性", value: "易冲突"}]}',
      'loop = {title: "主循环", steps: [{title: "请求模型", detail: "接收增量回复"}, {title: "执行工具", detail: "回灌结果"}]}'
    ].join('\n')
  },
  {
    title: 'Self-check quiz',
    code: [
      'root = Quiz([q1, q2], "状态归属自测")',
      'q1 = {q: "为何可变状态只留一个写入 Owner？", options: ["少建文件", "防状态分叉", "提帧率"], answer: 1, explain: "单一写入源让状态迁移唯一。"}',
      'q2 = {q: "渲染层负责哪些？", options: ["展示投影", "直写数据库", "发操作命令"], answer: [0, 2], multi: true, explain: "渲染层只读投影并发命令。"}'
    ].join('\n')
  },
  {
    title: 'Step-by-step code trace',
    code: [
      'root = CodeTrace(src, [s1, s2], "累加过程", "python")',
      'src = "acc = 0\\nfor x in [2, 5]:\\n    acc += x"',
      's1 = {line: 1, note: "初始化累加器", vars: {acc: 0}}',
      's2 = {line: 3, note: "首轮累加入账", vars: {acc: 2, x: 2}}'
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
