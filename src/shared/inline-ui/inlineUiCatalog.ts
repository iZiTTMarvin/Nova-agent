/**
 * openui 内联组件同源目录：组件名、分类、提示词签名与命名参数槽位的唯一定义源。
 * 解析器白名单、命名参数归一、诊断统计与系统提示词共用此表，避免多处手工同步漂移。
 */

export type InlineUiComponentCategory = 'Layout' | 'Content' | 'Data' | 'Teaching' | 'Input'

export interface InlineUiComponentDescriptor {
  readonly name: string
  readonly category: InlineUiComponentCategory
  readonly signature: string
  readonly paramSlots: Readonly<Record<string, number>>
}

export interface InlineUiFunctionDescriptor {
  readonly name: string
  readonly signature: string
}

export interface InlineUiActionDescriptor {
  readonly name: string
  readonly signature: string
}

export const INLINE_UI_COMPONENT_CATALOG = [
  // Layout
  {
    name: 'Col',
    category: 'Layout',
    signature: 'Col(children)',
    paramSlots: { children: 0, items: 0 }
  },
  {
    name: 'Row',
    category: 'Layout',
    signature: 'Row(children)',
    paramSlots: { children: 0, items: 0 }
  },
  {
    name: 'Grid',
    category: 'Layout',
    signature: 'Grid(children, columns?)',
    paramSlots: { children: 0, items: 0, columns: 1, cols: 1 }
  },
  {
    name: 'Card',
    category: 'Layout',
    signature: 'Card(children, title?, "default" | "muted" | "flat")',
    paramSlots: { children: 0, items: 0, body: 0, title: 1, tone: 2, variant: 2 }
  },
  {
    name: 'Tabs',
    category: 'Layout',
    signature: 'Tabs([{label, content}], $tab?)',
    paramSlots: { tabs: 0, items: 0, active: 1, tab: 1, value: 1, selected: 1 }
  },
  {
    name: 'Collapsible',
    category: 'Layout',
    signature: 'Collapsible(title, children, open?)',
    paramSlots: { title: 0, label: 0, children: 1, items: 1, open: 2, defaultOpen: 2 }
  },

  // Content
  {
    name: 'Text',
    category: 'Content',
    signature: 'Text(text, "title" | "body" | "strong" | "muted")',
    paramSlots: { text: 0, content: 0, value: 0, style: 1, variant: 1 }
  },
  {
    name: 'Callout',
    category: 'Content',
    signature: 'Callout(text, tone?, title?)',
    paramSlots: { text: 0, body: 0, content: 0, tone: 1, variant: 1, title: 2 }
  },
  {
    name: 'Badge',
    category: 'Content',
    signature: 'Badge(text, tone?)',
    paramSlots: { text: 0, label: 0, tone: 1, variant: 1 }
  },
  {
    name: 'List',
    category: 'Content',
    signature: 'List(items, ordered?)',
    paramSlots: { items: 0, ordered: 1 }
  },
  {
    name: 'KV',
    category: 'Content',
    signature: 'KV([{label, value}] or {key: value})',
    paramSlots: { items: 0, entries: 0, data: 0 }
  },
  {
    name: 'Code',
    category: 'Content',
    signature: 'Code(code, lang?)',
    paramSlots: { code: 0, content: 0, text: 0, lang: 1, language: 1 }
  },
  {
    name: 'Divider',
    category: 'Content',
    signature: 'Divider()',
    paramSlots: {}
  },

  // Data
  {
    name: 'Stat',
    category: 'Data',
    signature: 'Stat(label, value, tone?, hint?, "default" | "lg" | "hero")',
    paramSlots: { label: 0, title: 0, value: 1, tone: 2, variant: 2, hint: 3, delta: 3, size: 4 }
  },
  {
    name: 'Progress',
    category: 'Data',
    signature: 'Progress(label, value, max?, tone?)',
    paramSlots: { label: 0, title: 0, value: 1, max: 2, tone: 3 }
  },
  {
    name: 'Table',
    category: 'Data',
    signature: 'Table(headers, rows, highlightRow or {highlight?, filter?, sortable?})',
    paramSlots: { headers: 0, columns: 0, rows: 1, data: 1, options: 2 }
  },
  {
    name: 'Bars',
    category: 'Data',
    signature: 'Bars([{label, value}], unit?)',
    paramSlots: { items: 0, data: 0, unit: 1 }
  },
  {
    name: 'Chart',
    category: 'Data',
    signature:
      'Chart("bar" | "hbar" | "line" | "area", [{label, value}] or {labels, series: [{name, values}]}, unit?, {stacked?}), Chart("pie" | "donut", [{label, value}], unit?)',
    paramSlots: { kind: 0, type: 0, data: 1, items: 1, unit: 2, options: 3 }
  },
  {
    name: 'Plot',
    category: 'Data',
    signature: 'Plot(series or [{name, expr, area?}], [xMin, xMax], [yMin, yMax]?, unit?)',
    paramSlots: { series: 0, data: 0, xRange: 1, x: 1, domain: 1, yRange: 2, y: 2, unit: 3 }
  },

  // Teaching
  {
    name: 'Flow',
    category: 'Teaching',
    signature: 'Flow([{title, detail}], $step?, "row" | "col")',
    paramSlots: { items: 0, steps: 0, step: 1, active: 1, direction: 2, layout: 2, orient: 2 }
  },
  {
    name: 'Architecture',
    category: 'Teaching',
    signature: 'Architecture(layers, $module?)',
    paramSlots: { layers: 0, module: 1, active: 1, selected: 1, node: 1 }
  },
  {
    name: 'Diagram',
    category: 'Teaching',
    signature:
      'Diagram({nodes: [{id, label, sub?, tag?, tier?, detail?, meta?, file?, ask?}], edges: [{from, to, label?, style?}], zones?: [{label, nodeIds}]}, $node?)',
    paramSlots: { spec: 0, active: 1, node: 1, selected: 1 }
  },
  {
    name: 'Steps',
    category: 'Teaching',
    signature: 'Steps([{title, detail}], $step?)',
    paramSlots: { items: 0, steps: 0, step: 1, active: 1 }
  },
  {
    name: 'Walkthrough',
    category: 'Teaching',
    signature: 'Walkthrough(phases, $step?)',
    paramSlots: { phases: 0, steps: 0, step: 1, active: 1 }
  },
  {
    name: 'Flashcard',
    category: 'Teaching',
    signature: 'Flashcard(front, back)',
    paramSlots: { front: 0, question: 0, back: 1, answer: 1 }
  },
  {
    name: 'Quiz',
    category: 'Teaching',
    signature: 'Quiz([{q, options, answer, explain?, hint?, code?, lang?, multi?}], title?, {mode?: "paged" | "list"}?)',
    paramSlots: { questions: 0, items: 0, title: 1, options: 2, mode: 2 }
  },
  {
    name: 'Svg',
    category: 'Teaching',
    signature: 'Svg(shapes, viewBox?, label?, $active?)',
    paramSlots: { shapes: 0, items: 0, children: 0, viewBox: 1, label: 2, title: 2, active: 3, selected: 3 }
  },
  {
    name: 'CodeTrace',
    category: 'Teaching',
    signature: 'CodeTrace(src, [{line, note?, vars?, stack?, out?}], title?, lang?)',
    paramSlots: { code: 0, src: 0, steps: 1, trace: 1, title: 2, lang: 3, language: 3 }
  },
  {
    name: 'Compare',
    category: 'Teaching',
    signature: 'Compare(left, right, title?)',
    paramSlots: { left: 0, right: 1, title: 2 }
  },

  // Input
  {
    name: 'Slider',
    category: 'Input',
    signature: 'Slider($n, label, min, max, step?, unit?)',
    paramSlots: { value: 0, var: 0, bind: 0, target: 0, label: 1, min: 2, max: 3, step: 4, unit: 5 }
  },
  {
    name: 'Choice',
    category: 'Input',
    signature: 'Choice($s, options, label?)',
    paramSlots: { value: 0, var: 0, bind: 0, options: 1, items: 1, label: 2 }
  },
  {
    name: 'Select',
    category: 'Input',
    signature: 'Select($s, options, label?)',
    paramSlots: { value: 0, var: 0, bind: 0, options: 1, items: 1, label: 2 }
  },
  {
    name: 'Switch',
    category: 'Input',
    signature: 'Switch($b, label)',
    paramSlots: { value: 0, var: 0, bind: 0, checked: 0, label: 1 }
  },
  {
    name: 'Input',
    category: 'Input',
    signature: 'Input($s, label, placeholder?)',
    paramSlots: { value: 0, var: 0, bind: 0, label: 1, placeholder: 2 }
  },
  {
    name: 'Button',
    category: 'Input',
    signature: 'Button(label, action or [actions], "primary" | "secondary")',
    paramSlots: { label: 0, text: 0, action: 1, actions: 1, onClick: 1, tone: 2, variant: 2 }
  }
] as const satisfies readonly InlineUiComponentDescriptor[]

export const INLINE_UI_COMPONENTS = INLINE_UI_COMPONENT_CATALOG.map(
  item => item.name
) as readonly (typeof INLINE_UI_COMPONENT_CATALOG)[number]['name'][]

export type InlineUiComponentName = (typeof INLINE_UI_COMPONENTS)[number]

/** 仅用于命名参数归一的图表快捷别名槽位（不进入正式组件列表，避免提示词膨胀） */
export const INLINE_UI_ALIAS_PARAM_SLOTS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  BarChart: { data: 0, items: 0, unit: 1, options: 2 },
  HBarChart: { data: 0, items: 0, unit: 1, options: 2 },
  LineChart: { data: 0, items: 0, unit: 1, options: 2 },
  AreaChart: { data: 0, items: 0, unit: 1, options: 2 },
  PieChart: { data: 0, items: 0, unit: 1, options: 2 },
  DonutChart: { data: 0, items: 0, unit: 1, options: 2 }
}

export const INLINE_UI_PARAM_SLOTS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  ...Object.fromEntries(INLINE_UI_COMPONENT_CATALOG.map(item => [item.name, item.paramSlots])),
  ...INLINE_UI_ALIAS_PARAM_SLOTS
}

export const INLINE_UI_FUNCTIONS = [
  'Round', 'Floor', 'Ceil', 'Abs', 'Sqrt', 'Pow', 'Sin', 'Cos', 'Min', 'Max', 'Clamp',
  'Sum', 'Avg', 'Len', 'Range', 'Each', 'Filter', 'Join', 'Format', 'Percent'
] as const

export type InlineUiFunctionName = (typeof INLINE_UI_FUNCTIONS)[number]

export const INLINE_UI_ACTIONS = ['Set', 'Reset', 'AskNova'] as const

const CATEGORY_ORDER: readonly InlineUiComponentCategory[] = ['Layout', 'Content', 'Data', 'Teaching', 'Input']

export function renderInlineUiComponentLines(): string {
  return CATEGORY_ORDER.map(category => {
    const signatures = INLINE_UI_COMPONENT_CATALOG
      .filter(item => item.category === category)
      .map(item => item.signature)
      .join(', ')
    return `- ${category}: ${signatures}`
  }).join('\n')
}
