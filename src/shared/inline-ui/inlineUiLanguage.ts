/**
 * openui 内联组件语言：解析 + 纯求值。
 *
 * 模型以 ```openui 围栏产出一份小型声明式脚本：$变量声明交互状态，name = expr
 * 定义值或组件，root 是渲染入口。求值是纯函数，永不抛异常：类型不对、除以 0、
 * 环引用、未定义引用、超出预算一律得到 null，渲染层显示为「—」或不渲染。
 * 动作（@Set/@Reset/@AskNova）只在 Button 第二参数位生成描述，点击时才另行求值。
 */
import { compileSafeMath, evaluateSafeMath } from './inlineUiSafeMath'
import {
  INLINE_UI_ACTIONS,
  INLINE_UI_COMPONENTS,
  INLINE_UI_FUNCTIONS,
  INLINE_UI_PARAM_SLOTS,
  type InlineUiComponentName,
  type InlineUiFunctionName
} from './inlineUiCatalog'

export { INLINE_UI_ACTIONS, INLINE_UI_COMPONENTS, INLINE_UI_FUNCTIONS }

export type InlineUiPrimitive = number | string | boolean
export type InlineUiVars = Readonly<Record<string, InlineUiPrimitive>>

/** 容得下一份十几步、每步带源码摘录的 Walkthrough；解析是线性的，流式重解析的成本可以忽略 */
export const MAX_INLINE_UI_CODE_CHARS = 24_000

type ComponentName = InlineUiComponentName
type FunctionName = InlineUiFunctionName
const COMPONENT_SET: ReadonlySet<string> = new Set(INLINE_UI_COMPONENTS)
const FUNCTION_SET: ReadonlySet<string> = new Set(INLINE_UI_FUNCTIONS)

export type Expr =
  | { kind: 'lit'; value: unknown }
  | { kind: 'var'; name: string }
  | { kind: 'ref'; name: string }
  | { kind: 'get'; target: Expr; key: string }
  | { kind: 'index'; target: Expr; index: Expr }
  | { kind: 'unary'; op: '!' | '-'; arg: Expr }
  | { kind: 'binary'; op: BinaryOp; left: Expr; right: Expr }
  | { kind: 'cond'; cond: Expr; then: Expr; otherwise: Expr }
  | { kind: 'array'; items: Expr[] }
  | { kind: 'object'; entries: { key: string; value: Expr }[] }
  | { kind: 'component'; name: string; args: Expr[] }
  | { kind: 'call'; name: string; args: Expr[] }

type BinaryOp = '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||'

export type InlineUiAction =
  | { kind: 'set'; variable: string; value: Expr }
  | { kind: 'reset' }
  | { kind: 'ask'; label: Expr; prompt: Expr }

export interface InlineUiAsk {
  readonly label: string
  readonly prompt: string
}

/** 一次点击的结果：变量按动作顺序依次更新，最多附带一次追问 */
export interface InlineUiActionOutcome {
  readonly vars: InlineUiVars
  readonly ask: InlineUiAsk | null
}

export type InlineUiTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

/** 交互控件绑定的变量；Tabs 可绑数字（下标）或字符串（标签） */
export interface InlineUiBinding {
  readonly variable: string
  readonly kind: 'number' | 'string'
}

export interface InlineUiFlowItem {
  readonly title: string
  readonly detail: string | null
}

export interface InlineUiArchitectureLayer {
  readonly title: string
  readonly relation: string | null
  readonly nodes: InlineUiWalkStep[]
}

export interface InlineUiWalkStep {
  readonly title: string
  /** 所在层与源码位置，如「Agent · agent.ts:454」 */
  readonly meta: string | null
  readonly detail: string | null
  /** 这一步之后数据的样子 */
  readonly data: { label: string; value: string }[] | null
  readonly code: string | null
  /** 源码摘录的出处，作为折叠标题 */
  readonly file: string | null
  /** 「深入讲讲这一步」要发出的追问；为空时不显示按钮 */
  readonly ask: string | null
}

export interface InlineUiWalkPhase {
  readonly title: string
  readonly summary: string | null
  /** 进出这一阶段的数据，写成「a → b」 */
  readonly io: string | null
  readonly steps: InlineUiWalkStep[]
}

export interface InlineUiTableCell {
  readonly text: string
  readonly badge?: string
  readonly tone?: InlineUiTone
  readonly delta?: string
  readonly deltaSign?: 1 | -1 | 0
  readonly bar?: number
  readonly max?: number
  readonly spark?: readonly number[]
}

export type InlineUiDiagramTier = 'primary' | 'secondary' | 'muted'

export interface InlineUiDiagramNode {
  readonly id: string
  readonly label: string
  readonly sub: string | null
  readonly tag: string | null
  readonly tier: InlineUiDiagramTier
  readonly detail: string | null
  readonly meta: string | null
  readonly file: string | null
  readonly ask: string | null
}

export interface InlineUiDiagramEdge {
  readonly from: string
  readonly to: string
  readonly label: string | null
  readonly style: 'solid' | 'dashed'
}

export interface InlineUiDiagramZone {
  readonly label: string
  readonly nodeIds: readonly string[]
}

export interface InlineUiPlotSeries {
  readonly name: string
  readonly expr: string
  readonly area: boolean
  readonly points: readonly (readonly [number, number | null])[]
  readonly breaks?: readonly number[]
}

export interface InlineUiCompareMediaSide {
  readonly src: string
  readonly label: string | null
  readonly caption: string | null
}

export interface InlineUiComparePlanSide {
  readonly title: string
  readonly summary: string | null
  readonly badge: string | null
  readonly tone: InlineUiTone
  readonly items: readonly { label: string | null; value: string }[]
}

export interface InlineUiQuizQuestion {
  readonly question: string
  readonly options: readonly string[]
  readonly answers: readonly number[]
  readonly multi: boolean
  readonly explain: string | null
  readonly hint: string | null
  readonly code: string | null
  readonly language: string | null
}

export const INLINE_UI_SVG_COLORS = [
  'none', 'ink', 'muted', 'faint', 'surface', 'card', 'accent',
  'info', 'success', 'warning', 'danger',
  'accent-soft', 'info-soft', 'success-soft', 'warning-soft', 'danger-soft',
  'series1', 'series2', 'series3', 'series4', 'series5', 'series6'
] as const

export type InlineUiSvgColor = (typeof INLINE_UI_SVG_COLORS)[number]

export interface InlineUiSvgShapeMeta {
  readonly id: string | null
  readonly label: string | null
  readonly tip: string | null
  readonly ask: string | null
  readonly active: boolean
}

export type InlineUiSvgShape =
  | ({
      readonly type: 'rect'
      readonly x: number
      readonly y: number
      readonly w: number
      readonly h: number
      readonly rx: number
      readonly fill: InlineUiSvgColor
      readonly stroke: InlineUiSvgColor
      readonly strokeWidth: number
      readonly opacity: number
    } & InlineUiSvgShapeMeta)
  | ({
      readonly type: 'circle'
      readonly cx: number
      readonly cy: number
      readonly r: number
      readonly fill: InlineUiSvgColor
      readonly stroke: InlineUiSvgColor
      readonly strokeWidth: number
      readonly opacity: number
    } & InlineUiSvgShapeMeta)
  | ({
      readonly type: 'ellipse'
      readonly cx: number
      readonly cy: number
      readonly rx: number
      readonly ry: number
      readonly fill: InlineUiSvgColor
      readonly stroke: InlineUiSvgColor
      readonly strokeWidth: number
      readonly opacity: number
    } & InlineUiSvgShapeMeta)
  | ({
      readonly type: 'line'
      readonly x1: number
      readonly y1: number
      readonly x2: number
      readonly y2: number
      readonly stroke: InlineUiSvgColor
      readonly strokeWidth: number
      readonly dashed: boolean
      readonly arrow: boolean
      readonly arrowStart?: boolean
      readonly opacity: number
    } & InlineUiSvgShapeMeta)
  | ({
      readonly type: 'path'
      readonly d: string
      readonly fill: InlineUiSvgColor
      readonly stroke: InlineUiSvgColor
      readonly strokeWidth: number
      readonly dashed: boolean
      readonly arrow: boolean
      readonly arrowStart?: boolean
      readonly opacity: number
    } & InlineUiSvgShapeMeta)
  | ({
      readonly type: 'polyline' | 'polygon'
      readonly points: string
      readonly fill: InlineUiSvgColor
      readonly stroke: InlineUiSvgColor
      readonly strokeWidth: number
      readonly dashed: boolean
      readonly arrow?: boolean
      readonly arrowStart?: boolean
      readonly opacity: number
    } & InlineUiSvgShapeMeta)
  | ({
      readonly type: 'text'
      readonly x: number
      readonly y: number
      readonly text: string
      readonly size: number
      readonly anchor: 'start' | 'middle' | 'end'
      readonly weight: 'normal' | 'medium' | 'semibold'
      readonly fill: InlineUiSvgColor
      readonly opacity: number
    } & InlineUiSvgShapeMeta)
  | ({
      readonly type: 'group'
      readonly transform: string | null
      readonly opacity: number
      readonly items: readonly InlineUiSvgShape[]
    } & InlineUiSvgShapeMeta)

export interface InlineUiCodeTraceVar {
  readonly name: string
  readonly value: string
  readonly changed: boolean
  readonly isNew?: boolean
  readonly prevValue?: string | null
}

export interface InlineUiCodeTraceStep {
  readonly line: number
  readonly endLine: number | null
  readonly note: string | null
  readonly vars: readonly InlineUiCodeTraceVar[]
  readonly stack: readonly string[]
  readonly out: string | null
}

export type InlineUiNode =
  | { type: 'col' | 'row'; children: InlineUiNode[] }
  | { type: 'grid'; children: InlineUiNode[]; columns: number }
  | { type: 'card'; children: InlineUiNode[]; title: string | null; tone?: 'default' | 'muted' | 'flat' }
  | { type: 'collapsible'; children: InlineUiNode[]; title: string; defaultOpen: boolean }
  | { type: 'tabs'; tabs: { label: string; children: InlineUiNode[] }[]; binding: InlineUiBinding | null; active: number | null }
  | { type: 'text'; text: string; style: 'title' | 'body' | 'muted' | 'strong' }
  | { type: 'callout'; text: string; title: string | null; tone: InlineUiTone }
  | { type: 'code'; code: string; language: string | null }
  | { type: 'list'; items: string[]; ordered: boolean }
  | { type: 'kv'; items: { label: string; value: string }[] }
  | { type: 'badge'; text: string; tone: InlineUiTone }
  | { type: 'divider' }
  | { type: 'stat'; label: string; value: string; tone: InlineUiTone; hint: string | null; size?: 'default' | 'lg' | 'hero' }
  | { type: 'progress'; label: string | null; value: number | null; max: number; display: string; tone: InlineUiTone }
  | {
      type: 'table'
      headers: string[]
      rows: string[][]
      highlight: number | null
      richCells?: (InlineUiTableCell | null)[][]
      sortable?: boolean
      filteredEmpty?: boolean
    }
  | { type: 'bars'; items: { label: string; value: number | null; display: string }[]; unit: string | null }
  | { type: 'chart'; kind: 'bar' | 'hbar' | 'line' | 'area'; labels: string[]; series: { name: string; values: (number | null)[] }[]; unit: string | null; stacked?: boolean }
  | { type: 'pie'; items: { label: string; value: number; display: string }[]; donut: boolean; unit: string | null }
  | {
      type: 'plot'
      xMin: number
      xMax: number
      yMin: number
      yMax: number
      series: InlineUiPlotSeries[]
      unit: string | null
    }
  | { type: 'architecture'; layers: InlineUiArchitectureLayer[]; current: { variable: string; value: number | null } | null }
  | {
      type: 'diagram'
      nodes: InlineUiDiagramNode[]
      edges: InlineUiDiagramEdge[]
      zones: InlineUiDiagramZone[]
      selected: { variable: string; kind: 'number' | 'string'; index: number | null } | null
    }
  | { type: 'flow'; items: InlineUiFlowItem[]; current: { variable: string; value: number | null } | null; direction: 'row' | 'col' }
  | { type: 'steps'; steps: InlineUiFlowItem[]; current: { variable: string; value: number | null } | null }
  /** current 是跨阶段的全局步骤下标 */
  | { type: 'walkthrough'; phases: InlineUiWalkPhase[]; current: { variable: string; value: number | null } | null }
  | { type: 'flashcard'; front: string; back: string }
  | { type: 'quiz'; title: string | null; items: InlineUiQuizQuestion[]; mode: 'paged' | 'list' }
  | {
      type: 'svg'
      viewBox: { x: number; y: number; w: number; h: number }
      label: string | null
      shapes: InlineUiSvgShape[]
      binding: InlineUiBinding | null
      active: string | number | null
    }
  | {
      type: 'codetrace'
      title: string | null
      code: string
      language: string | null
      steps: InlineUiCodeTraceStep[]
    }
  | { type: 'compare'; title: string | null; left: InlineUiComparePlanSide; right: InlineUiComparePlanSide }
  | { type: 'compare-media'; title: string | null; before: InlineUiCompareMediaSide; after: InlineUiCompareMediaSide }
  | { type: 'slider'; variable: string; label: string | null; min: number | null; max: number | null; step: number; unit: string | null; value: number | null; valid: boolean }
  | { type: 'choice' | 'select'; variable: string; options: string[]; label: string | null; value: string | null }
  | { type: 'switch'; variable: string; label: string; value: boolean | null }
  | { type: 'input'; variable: string; label: string; placeholder: string | null; value: string | null }
  | { type: 'button'; label: string; variant: 'primary' | 'secondary'; actions: InlineUiAction[]; preview: string | null }

export interface InlineUiProgram {
  /** $变量名 → 初始值；值的类型即变量类型，之后不可变 */
  readonly declarations: ReadonlyMap<string, InlineUiPrimitive>
  /** 名字 → 定义表达式；同名以最后一条为准 */
  readonly definitions: ReadonlyMap<string, Expr>
}

export type InlineUiRecoveryKind =
  | 'smart_quotes'
  | 'fullwidth_punctuation'
  | 'trailing_semicolon'
  | 'stray_fence'

export interface InlineUiParseError {
  readonly line: number
  readonly reason: string
  readonly statementName?: string
}

export interface InlineUiParseResult {
  readonly program: InlineUiProgram | null
  readonly strictOk: boolean
  readonly recoveries: readonly InlineUiRecoveryKind[]
  readonly errors: readonly InlineUiParseError[]
}

const MAX_STATEMENTS = 100
const MAX_EXPR_DEPTH = 32
const MAX_EVAL_DEPTH = 200
const MAX_EVAL_STEPS = 50_000
const MAX_ARRAY_ITEMS = 50
const MAX_NODES = 150
const MAX_TEXT_CHARS = 500
const MAX_CODE_CHARS = 2000
const MAX_TABLE_COLS = 20
const MAX_TABLE_ROWS = 50
const MAX_LIST_ITEMS = 12
const MAX_TABS = 6
const MAX_SERIES = 6
const MAX_ACTIONS = 8
const MAX_SLIDER_STEPS = 10000
const MAX_WALK_PHASES = 6
const MAX_WALK_PHASE_STEPS = 8
const MAX_WALK_DATA_ROWS = 8
const MAX_ARCHITECTURE_LAYERS = 5
const MAX_ARCHITECTURE_LAYER_NODES = 5
const MAX_DIAGRAM_NODES = 24
const MAX_DIAGRAM_EDGES = 36
const MAX_DIAGRAM_ZONES = 6
const MAX_QUIZ_ITEMS = 20
const MAX_QUIZ_OPTIONS = 8
const MAX_SVG_SHAPES = 120
const MAX_SVG_GROUP_DEPTH = 4
const MAX_TRACE_STEPS = 80
const MAX_TRACE_VARS = 16
const MAX_TRACE_STACK = 10
const PLOT_SAMPLES = 160
const MAX_PLOT_SERIES = 4
const ASK_LABEL_CHARS = 40
const ASK_PROMPT_CHARS = 500

const NUMBER_FORMAT = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })

/* ---------- 语句切分与解析 ---------- */

interface LocatedStatement {
  readonly text: string
  readonly startLine: number
}

const STRAY_FENCE_LINE = /^\s*```(?:openui|text)?\s*$/i

/** 逐行扫描：保留原始 1-based 行号；括号（字符串内的不算）未闭合时语句跨行延续；// 行与空行跳过 */
function splitStatementsWithLines(code: string): {
  statements: LocatedStatement[]
  hadStrayFence: boolean
} {
  const statements: LocatedStatement[] = []
  let buffer = ''
  let bufferStartLine = 1
  let depth = 0
  let hadStrayFence = false

  const scanDepth = (line: string): number => {
    let quote: string | null = null
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]
      if (quote !== null) {
        if (ch === '\\') i += 1
        else if (
          ch === quote ||
          (quote === '“' && (ch === '”' || ch === '"')) ||
          (quote === '‘' && (ch === '’' || ch === "'"))
        ) {
          quote = null
        }
        continue
      }
      if (ch === '"' || ch === "'" || ch === '“' || ch === '‘') { quote = ch; continue }
      if (ch === '/' && line[i + 1] === '/') break
      if (ch === '(' || ch === '[' || ch === '{' || ch === '（') depth += 1
      else if (ch === ')' || ch === ']' || ch === '}' || ch === '）') depth -= 1
    }
    return depth
  }

  const lines = code.split('\n')
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!
    const lineNo = idx + 1
    const trimmed = line.trim()
    if (buffer === '' && STRAY_FENCE_LINE.test(trimmed)) {
      hadStrayFence = true
      continue
    }
    if (buffer === '' && (trimmed === '' || trimmed.startsWith('//'))) continue
    if (buffer === '') bufferStartLine = lineNo
    buffer += `${line}\n`
    if (scanDepth(line) <= 0 && buffer.trim() !== '') {
      statements.push({ text: buffer, startLine: bufferStartLine })
      buffer = ''
      depth = 0
    }
  }
  // 末尾没写完的半截语句照常进入解析，解析失败被整条跳过
  if (buffer.trim() !== '') statements.push({ text: buffer, startLine: bufferStartLine })
  return { statements: statements.slice(0, MAX_STATEMENTS), hadStrayFence }
}

type Token =
  | { t: 'num'; v: number; lineOffset: number }
  | { t: 'str'; v: string; lineOffset: number }
  | { t: 'id'; v: string; lineOffset: number }
  | { t: 'var'; v: string; lineOffset: number }
  | { t: 'at'; v: string; lineOffset: number }
  | { t: 'op'; v: string; lineOffset: number }

const IDENT = /[A-Za-z_][A-Za-z0-9_]*/y
const NUMBER = /\d+(?:\.\d+)?/y
const STRING_ESCAPES: Record<string, string> = { n: '\n', t: '\t', '\\': '\\', '"': '"', "'": "'" }

type TokenizeResult =
  | { ok: true; tokens: Token[] }
  | { ok: false; lineOffset: number; reason: string }

function tokenizeDetailed(text: string): TokenizeResult {
  const tokens: Token[] = []
  let i = 0
  let lineOffset = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\n') { lineOffset += 1; i += 1; continue }
    if (ch === ' ' || ch === '\t' || ch === '\r') { i += 1; continue }
    if (ch === '/' && text[i + 1] === '/') {
      // 语句内部也允许 // 注释到行尾
      while (i < text.length && text[i] !== '\n') i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      const startLineOffset = lineOffset
      let value = ''
      i += 1
      let closed = false
      while (i < text.length) {
        const c = text[i]
        if (c === '\\') {
          const esc = STRING_ESCAPES[text[i + 1]] ?? text[i + 1]
          if (esc === undefined) return { ok: false, lineOffset, reason: '字符串转义不完整' }
          value += esc
          i += 2
          continue
        }
        if (c === quote) { closed = true; i += 1; break }
        if (c === '\n') return { ok: false, lineOffset: startLineOffset, reason: '括号或字符串没有闭合' }
        value += c
        i += 1
      }
      if (!closed) return { ok: false, lineOffset: startLineOffset, reason: '括号或字符串没有闭合' }
      tokens.push({ t: 'str', v: value, lineOffset: startLineOffset })
      continue
    }
    if (ch === '$' || ch === '@') {
      IDENT.lastIndex = i + 1
      const match = IDENT.exec(text)
      if (!match) return { ok: false, lineOffset, reason: `非法标识符前缀「${ch}」` }
      tokens.push({ t: ch === '$' ? 'var' : 'at', v: match[0], lineOffset })
      i = IDENT.lastIndex
      continue
    }
    IDENT.lastIndex = i
    const ident = IDENT.exec(text)
    if (ident) {
      tokens.push({ t: 'id', v: ident[0], lineOffset })
      i = IDENT.lastIndex
      continue
    }
    NUMBER.lastIndex = i
    const num = NUMBER.exec(text)
    if (num) {
      tokens.push({ t: 'num', v: Number(num[0]), lineOffset })
      i = NUMBER.lastIndex
      continue
    }
    const two = text.slice(i, i + 2)
    if (two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||') {
      tokens.push({ t: 'op', v: two, lineOffset })
      i += 2
      continue
    }
    if ('()[]{},:?.+-*/%<>!'.includes(ch)) {
      tokens.push({ t: 'op', v: ch, lineOffset })
      i += 1
      continue
    }
    return { ok: false, lineOffset, reason: `包含无法识别的符号「${ch}」` }
  }
  return { ok: true, tokens }
}

class ExprParseFailure extends Error {
  constructor(
    readonly lineOffset: number,
    readonly reason: string
  ) {
    super(reason)
  }
}

/**
 * 递归下降解析器；失败抛带精确相对行号的 ExprParseFailure。
 * 嵌套深度在 ternary 与 unary 两个递归入口统一计数：括号、数组、参数都经 ternary，
 * 连续前缀运算符经 unary，二者都封顶才能挡住 `!!!!…` 这类不经过括号的深链。
 */
class ExprParser {
  private pos = 0
  private depth = 0
  constructor(private readonly tokens: Token[]) {}

  parse(): Expr {
    const expr = this.ternary()
    if (this.pos !== this.tokens.length) {
      const leftover = this.tokens[this.pos]!
      throw new ExprParseFailure(leftover.lineOffset, `存在多余的语法片段「${String(leftover.v)}」`)
    }
    return expr
  }

  private currentLineOffset(): number {
    return this.tokens[this.pos]?.lineOffset ?? this.tokens.at(-1)?.lineOffset ?? 0
  }

  private enter(): void {
    this.depth += 1
    if (this.depth > MAX_EXPR_DEPTH) {
      throw new ExprParseFailure(this.currentLineOffset(), '表达式嵌套层数超过上限')
    }
  }

  private peek(): Token | undefined { return this.tokens[this.pos] }

  private op(v: string): boolean {
    const tok = this.tokens[this.pos]
    if (tok?.t === 'op' && tok.v === v) { this.pos += 1; return true }
    return false
  }

  private expectOp(v: string): void {
    if (!this.op(v)) {
      const expectedLabel = v === ')' || v === ']' || v === '}' ? '括号或字符串没有闭合' : `缺少符号「${v}」`
      throw new ExprParseFailure(this.currentLineOffset(), expectedLabel)
    }
  }

  private ternary(): Expr {
    this.enter()
    try {
      const cond = this.binary(0)
      if (!this.op('?')) return cond
      const then = this.ternary()
      this.expectOp(':')
      return { kind: 'cond', cond, then, otherwise: this.ternary() }
    } finally {
      this.depth -= 1
    }
  }

  private static readonly LEVELS: string[][] = [
    ['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/', '%']
  ]

  private binary(level: number): Expr {
    if (level >= ExprParser.LEVELS.length) return this.unary()
    let left = this.binary(level + 1)
    for (;;) {
      const tok = this.peek()
      if (!tok || tok.t !== 'op' || !ExprParser.LEVELS[level].includes(tok.v)) return left
      this.pos += 1
      left = { kind: 'binary', op: tok.v as BinaryOp, left, right: this.binary(level + 1) }
    }
  }

  private unary(): Expr {
    this.enter()
    try {
      if (this.op('!')) return { kind: 'unary', op: '!', arg: this.unary() }
      if (this.op('-')) return { kind: 'unary', op: '-', arg: this.unary() }
      return this.postfix()
    } finally {
      this.depth -= 1
    }
  }

  private postfix(): Expr {
    let expr = this.primary()
    for (;;) {
      if (this.op('.')) {
        const tok = this.peek()
        if (!tok || tok.t !== 'id') throw new ExprParseFailure(this.currentLineOffset(), '属性访问后缺少字段名')
        this.pos += 1
        expr = { kind: 'get', target: expr, key: tok.v }
        continue
      }
      if (this.op('[')) {
        const index = this.ternary()
        this.expectOp(']')
        expr = { kind: 'index', target: expr, index }
        continue
      }
      return expr
    }
  }

  private list(close: string): Expr[] {
    const items: Expr[] = []
    if (this.op(close)) return items
    for (;;) {
      items.push(this.ternary())
      if (this.op(close)) return items
      if (!this.peek()) throw new ExprParseFailure(this.currentLineOffset(), '括号或字符串没有闭合')
      this.expectOp(',')
      // 允许尾逗号
      if (this.op(close)) return items
    }
  }

  private componentArgs(componentName: string): Expr[] {
    const entries: Array<{ name?: string; expr: Expr; lineOffset: number }> = []
    if (this.op(')')) return []
    for (;;) {
      const tok = this.peek()
      const next = this.tokens[this.pos + 1]
      if (tok && tok.t === 'id' && next && next.t === 'op' && next.v === ':') {
        this.pos += 2
        entries.push({ name: tok.v, expr: this.ternary(), lineOffset: tok.lineOffset })
      } else {
        entries.push({ expr: this.ternary(), lineOffset: this.currentLineOffset() })
      }
      if (this.op(')')) break
      if (!this.peek()) throw new ExprParseFailure(this.currentLineOffset(), '括号或字符串没有闭合')
      this.expectOp(',')
      if (this.op(')')) break
    }
    return normalizeComponentCallArgs(componentName, entries)
  }

  private primary(): Expr {
    const tok = this.peek()
    if (!tok) throw new ExprParseFailure(this.currentLineOffset(), '表达式不完整')
    if (tok.t === 'num') { this.pos += 1; return { kind: 'lit', value: tok.v } }
    if (tok.t === 'str') { this.pos += 1; return { kind: 'lit', value: tok.v } }
    if (tok.t === 'var') { this.pos += 1; return { kind: 'var', name: tok.v } }
    if (tok.t === 'at') {
      this.pos += 1
      this.expectOp('(')
      return { kind: 'call', name: tok.v, args: this.list(')') }
    }
    if (tok.t === 'id') {
      if (tok.v === 'true' || tok.v === 'false') { this.pos += 1; return { kind: 'lit', value: tok.v === 'true' } }
      if (tok.v === 'null') { this.pos += 1; return { kind: 'lit', value: null } }
      const name = tok.v
      this.pos += 1
      // 组件调用要求首字母大写的标识符紧跟 (
      if (this.peek()?.t === 'op' && this.peek()?.v === '(') {
        if (!/^[A-Z]/.test(name)) {
          throw new ExprParseFailure(tok.lineOffset, `组件名「${name}」首字母必须大写`)
        }
        this.pos += 1
        return { kind: 'component', name, args: this.componentArgs(name) }
      }
      return { kind: 'ref', name }
    }
    if (this.op('(')) {
      const inner = this.ternary()
      this.expectOp(')')
      return inner
    }
    if (this.op('[')) {
      return { kind: 'array', items: this.list(']').slice(0, MAX_ARRAY_ITEMS) }
    }
    if (this.op('{')) {
      const entries: { key: string; value: Expr }[] = []
      if (!this.op('}')) {
        for (;;) {
          const key = this.peek()
          if (key?.t === 'id' || key?.t === 'str') { this.pos += 1 }
          else throw new ExprParseFailure(this.currentLineOffset(), '对象字面量缺少合法键名')
          this.expectOp(':')
          entries.push({ key: key.v as string, value: this.ternary() })
          if (this.op('}')) break
          if (!this.peek()) throw new ExprParseFailure(this.currentLineOffset(), '括号或字符串没有闭合')
          this.expectOp(',')
          if (this.op('}')) break
        }
      }
      return { kind: 'object', entries }
    }
    throw new ExprParseFailure(tok.lineOffset, `无法解析的语法标记「${String(tok.v)}」`)
  }
}

const ASSIGN = /^\s*(\$?)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]*)$/

/**
 * 仅对含义完全确定的表面格式错误做局部归一化：
 * - 字符串外的全角中文标点（，：（））
 * - 字符串外的弯引号定界符（“” ‘’），正常直引号字符串内部的弯引号原样保留
 * - 语句末尾多余的分号（;）
 */
function normalizeUnambiguousSyntax(rhs: string): {
  text: string
  applied: InlineUiRecoveryKind[]
} {
  const applied = new Set<InlineUiRecoveryKind>()
  let out = ''
  let quote: '"' | "'" | '“' | '‘' | null = null
  for (let i = 0; i < rhs.length; i += 1) {
    const ch = rhs[i]!
    if (quote !== null) {
      if (ch === '\\' && i + 1 < rhs.length) {
        out += ch + rhs[i + 1]!
        i += 1
        continue
      }
      if (quote === '“' && (ch === '”' || ch === '"')) {
        out += '"'
        quote = null
        continue
      }
      if (quote === '‘' && (ch === '’' || ch === "'")) {
        out += "'"
        quote = null
        continue
      }
      if (ch === quote) {
        out += ch
        quote = null
        continue
      }
      out += ch
      continue
    }
    if (ch === '/' && rhs[i + 1] === '/') {
      const nl = rhs.indexOf('\n', i)
      if (nl === -1) {
        out += rhs.slice(i)
        break
      }
      out += rhs.slice(i, nl + 1)
      i = nl
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      continue
    }
    if (ch === '“') {
      quote = '“'
      out += '"'
      applied.add('smart_quotes')
      continue
    }
    if (ch === '‘') {
      quote = '‘'
      out += "'"
      applied.add('smart_quotes')
      continue
    }
    if (ch === '，') { out += ','; applied.add('fullwidth_punctuation'); continue }
    if (ch === '：') { out += ':'; applied.add('fullwidth_punctuation'); continue }
    if (ch === '（') { out += '('; applied.add('fullwidth_punctuation'); continue }
    if (ch === '）') { out += ')'; applied.add('fullwidth_punctuation'); continue }
    out += ch
  }

  // 仅剥离语句最末尾（注释与空白之前）的孤立分号
  const trimmedEnd = out.replace(/;+(\s*)$/, '$1')
  if (trimmedEnd !== out) {
    applied.add('trailing_semicolon')
    out = trimmedEnd
  }

  return { text: out, applied: [...applied] }
}

function parseTokensExpr(tokens: Token[]): { ok: true; expr: Expr } | { ok: false; lineOffset: number; reason: string } {
  if (tokens.length === 0) return { ok: false, lineOffset: 0, reason: '缺少赋值表达式' }
  try {
    return { ok: true, expr: new ExprParser(tokens).parse() }
  } catch (err) {
    if (err instanceof ExprParseFailure) {
      return { ok: false, lineOffset: err.lineOffset, reason: err.reason }
    }
    return { ok: false, lineOffset: 0, reason: '语法解析失败' }
  }
}

export function parseInlineUiWithDiagnostics(code: string): InlineUiParseResult {
  if (code.length > MAX_INLINE_UI_CODE_CHARS) {
    return {
      program: null,
      strictOk: false,
      recoveries: [],
      errors: [{ line: 1, reason: '脚本超过长度上限' }]
    }
  }

  const declarations = new Map<string, InlineUiPrimitive>()
  const definitions = new Map<string, Expr>()
  const strictDeclarations = new Map<string, InlineUiPrimitive>()
  const strictDefinitions = new Map<string, Expr>()
  const recoveries = new Set<InlineUiRecoveryKind>()
  const errors: InlineUiParseError[] = []

  const { statements, hadStrayFence } = splitStatementsWithLines(code)
  if (hadStrayFence) recoveries.add('stray_fence')

  let strictFailedCount = 0

  for (const statement of statements) {
    const match = ASSIGN.exec(statement.text)
    if (!match) {
      strictFailedCount += 1
      errors.push({ line: statement.startLine, reason: '语句缺少「名称 = 表达式」赋值结构' })
      continue
    }
    const [, dollar, name, rhs] = match
    const assignPrefix = statement.text.slice(0, statement.text.length - rhs.length)
    const rhsBaseOffset = (assignPrefix.match(/\n/g) ?? []).length

    // 1. 严格首次解析
    let strictExpr: Expr | null = null
    let failureLineOffset = 0
    let failureReason = '语法解析失败'
    const strictLex = tokenizeDetailed(rhs)
    if (strictLex.ok) {
      const strictParsed = parseTokensExpr(strictLex.tokens)
      if (strictParsed.ok) {
        strictExpr = strictParsed.expr
      } else {
        failureLineOffset = strictParsed.lineOffset
        failureReason = strictParsed.reason
      }
    } else {
      failureLineOffset = strictLex.lineOffset
      failureReason = strictLex.reason
    }

    let expr: Expr | null = strictExpr
    if (strictExpr === null) {
      strictFailedCount += 1
      // 2. 确定性格式容错恢复（仅对含义确定的标点/引号/尾分号/多余围栏做局部归一化，不猜测补括号）
      const normalized = normalizeUnambiguousSyntax(rhs)
      if (normalized.applied.length > 0) {
        const lexAttempt = tokenizeDetailed(normalized.text)
        if (lexAttempt.ok) {
          const parsedAttempt = parseTokensExpr(lexAttempt.tokens)
          if (parsedAttempt.ok) {
            expr = parsedAttempt.expr
            for (const kind of normalized.applied) recoveries.add(kind)
          }
        }
      }
    }

    if (!expr) {
      errors.push({
        line: statement.startLine + rhsBaseOffset + failureLineOffset,
        reason: failureReason,
        statementName: name
      })
      continue
    }

    const storeInto = (
      declMap: Map<string, InlineUiPrimitive>,
      defMap: Map<string, Expr>
    ) => {
      if (dollar === '$') {
        if (expr.kind === 'lit' && (typeof expr.value === 'number' || typeof expr.value === 'string' || typeof expr.value === 'boolean')) {
          declMap.set(name, expr.value)
        } else if (expr.kind === 'unary' && expr.op === '-' && expr.arg.kind === 'lit' && typeof expr.arg.value === 'number') {
          declMap.set(name, -expr.arg.value)
        }
        return
      }
      defMap.set(name, expr)
    }

    storeInto(declarations, definitions)
    if (strictExpr !== null) {
      storeInto(strictDeclarations, strictDefinitions)
    }
  }

  return {
    program: { declarations, definitions },
    strictOk: !hadStrayFence && strictFailedCount === 0 && strictDefinitions.has('root'),
    recoveries: [...recoveries],
    errors
  }
}

export function parseInlineUi(code: string): InlineUiProgram | null {
  return parseInlineUiWithDiagnostics(code).program
}

/* ---------- 求值 ---------- */

/** 渲染产物的品牌：作者对象无法伪造，children 过滤只认它 */
const nodeBrand = new WeakSet<object>()
const brand = <T extends InlineUiNode>(node: T): T => { nodeBrand.add(node); return node }
const isNode = (v: unknown): v is InlineUiNode =>
  typeof v === 'object' && v !== null && nodeBrand.has(v as object)

interface EvalBudget {
  steps: number
  depth: number
}

interface EvalCtx {
  readonly program: InlineUiProgram
  readonly vars: InlineUiVars
  /** 单次求值内按名字缓存结果，挡住 a=b+b 链式引用的指数级重复 */
  readonly memo: Map<string, unknown>
  /** 正在展开的名字集合，命中即环引用 */
  readonly expanding: Set<string>
  /** 整次求值共享的步数与深度预算；@Each 嵌套等放大写法超出后一律得 null */
  readonly budget: EvalBudget
  /** @Each / @Filter 模板内的 item 与 index；只在模板表达式本身可见，具名定义里看不到 */
  readonly locals: ReadonlyMap<string, unknown> | null
}

const createCtx = (program: InlineUiProgram, vars: InlineUiVars): EvalCtx => ({
  program, vars, memo: new Map(), expanding: new Set(), budget: { steps: 0, depth: 0 }, locals: null
})

const truncTo = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s)
const trunc = (s: string): string => truncTo(s, MAX_TEXT_CHARS)

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !isNode(v)

const isPrimitiveOrNull = (v: unknown): v is InlineUiPrimitive | null =>
  v === null || typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean'

const formatNumber = (n: number): string => (Number.isFinite(n) ? NUMBER_FORMAT.format(n) : '—')

/** 任意求值结果转显示文字：非基本值与 null 都是「—」 */
export const inlineUiText = (v: unknown): string => {
  if (typeof v === 'string') return trunc(v)
  if (typeof v === 'number') return trunc(formatNumber(v))
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  return '—'
}
const text = inlineUiText

const optionalText = (v: unknown): string | null => (v === null || v === undefined ? null : text(v))

const finite = (n: number): number | null => (Number.isFinite(n) ? n : null)

const numberOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null

function evalExpr(expr: Expr, ctx: EvalCtx): unknown {
  const { budget } = ctx
  budget.steps += 1
  if (budget.steps > MAX_EVAL_STEPS || budget.depth >= MAX_EVAL_DEPTH) return null
  budget.depth += 1
  try {
    return evalExprInner(expr, ctx)
  } finally {
    budget.depth -= 1
  }
}

function evalExprInner(expr: Expr, ctx: EvalCtx): unknown {
  switch (expr.kind) {
    case 'lit': return expr.value
    case 'var':
      return ctx.program.declarations.has(expr.name) ? (ctx.vars[expr.name] ?? null) : null
    case 'ref': return evalRef(expr.name, ctx)
    case 'get': {
      const target = evalExpr(expr.target, ctx)
      if (isRecord(target)) return Object.hasOwn(target, expr.key) ? target[expr.key] : null
      if (expr.key === 'length' && (Array.isArray(target) || typeof target === 'string')) return target.length
      return null
    }
    case 'index': {
      const target = evalExpr(expr.target, ctx)
      const index = evalExpr(expr.index, ctx)
      if (Array.isArray(target) && typeof index === 'number' && Number.isInteger(index)) {
        const i = index < 0 ? target.length + index : index
        return i >= 0 && i < target.length ? target[i] : null
      }
      if (isRecord(target) && typeof index === 'string') return Object.hasOwn(target, index) ? target[index] : null
      return null
    }
    case 'unary': {
      const arg = evalExpr(expr.arg, ctx)
      if (expr.op === '!') return typeof arg === 'boolean' ? !arg : null
      return typeof arg === 'number' ? finite(-arg) : null
    }
    case 'cond': {
      const cond = evalExpr(expr.cond, ctx)
      if (typeof cond !== 'boolean') return null
      return evalExpr(cond ? expr.then : expr.otherwise, ctx)
    }
    case 'binary': return evalBinary(expr.op, expr.left, expr.right, ctx)
    case 'array': return expr.items.map(item => evalExpr(item, ctx))
    case 'object': {
      // 无原型对象：作者写的 __proto__ 只是普通键，属性读取也不会落到原型链上
      const out: Record<string, unknown> = Object.create(null)
      for (const { key, value } of expr.entries) out[key] = evalExpr(value, ctx)
      return out
    }
    case 'component': return evalComponent(expr.name, expr.args, ctx)
    case 'call': return evalCall(expr.name, expr.args, ctx)
  }
}

function evalRef(name: string, ctx: EvalCtx): unknown {
  if (ctx.locals?.has(name)) return ctx.locals.get(name)
  if (ctx.memo.has(name)) return ctx.memo.get(name)
  if (ctx.expanding.has(name)) return null
  const def = ctx.program.definitions.get(name)
  if (!def) { ctx.memo.set(name, null); return null }
  ctx.expanding.add(name)
  // 具名定义总在无局部变量的上下文里求值，memo 因此与调用位置无关
  const value = evalExpr(def, ctx.locals ? { ...ctx, locals: null } : ctx)
  ctx.expanding.delete(name)
  ctx.memo.set(name, value)
  return value
}

function evalBinary(op: BinaryOp, leftExpr: Expr, rightExpr: Expr, ctx: EvalCtx): unknown {
  if (op === '&&' || op === '||') return evalLogical(op, leftExpr, rightExpr, ctx)
  const left = evalExpr(leftExpr, ctx)
  const right = evalExpr(rightExpr, ctx)
  switch (op) {
    case '+':
      if (typeof left === 'string' || typeof right === 'string') return trunc(text(left) + text(right))
      return typeof left === 'number' && typeof right === 'number' ? finite(left + right) : null
    case '-':
      return typeof left === 'number' && typeof right === 'number' ? finite(left - right) : null
    case '*':
      return typeof left === 'number' && typeof right === 'number' ? finite(left * right) : null
    case '/':
      return typeof left === 'number' && typeof right === 'number' && right !== 0 ? finite(left / right) : null
    case '%':
      return typeof left === 'number' && typeof right === 'number' && right !== 0 ? finite(left % right) : null
    case '<': case '<=': case '>': case '>=':
      if (typeof left !== 'number' || typeof right !== 'number') return null
      if (op === '<') return left < right
      if (op === '<=') return left <= right
      if (op === '>') return left > right
      return left >= right
    case '==': case '!=':
      if (!isPrimitiveOrNull(left) || !isPrimitiveOrNull(right)) return false
      return op === '==' ? left === right : left !== right
  }
}

/** 短路求值：左侧已决定结果时不求右侧，`$x != 0 && 10 / $x > 1` 这类保护写法才成立 */
function evalLogical(op: '&&' | '||', leftExpr: Expr, rightExpr: Expr, ctx: EvalCtx): boolean | null {
  const left = evalExpr(leftExpr, ctx)
  if (typeof left !== 'boolean') return null
  if (op === '&&' ? !left : left) return left
  const right = evalExpr(rightExpr, ctx)
  return typeof right === 'boolean' ? right : null
}

/** 以 item / index 为局部变量逐项求模板；模板与列表都受总预算约束 */
function mapTemplate(list: unknown[], template: Expr, ctx: EvalCtx): unknown[] {
  const out: unknown[] = []
  for (let i = 0; i < list.length && out.length < MAX_ARRAY_ITEMS; i += 1) {
    const locals = new Map<string, unknown>([['item', list[i]], ['index', i]])
    out.push(evalExpr(template, { ...ctx, locals }))
  }
  return out
}

/** 数值列表：可传数组，也可传若干数字参数；任一项不是有限数字即 null */
function numericList(args: Expr[], ctx: EvalCtx): number[] | null {
  const values = args.length === 1 ? evalExpr(args[0], ctx) : args.map(arg => evalExpr(arg, ctx))
  const list = Array.isArray(values) ? values : [values]
  if (list.length === 0 || list.some(v => numberOrNull(v) === null)) return null
  return list as number[]
}

/** 可选第二参数是逐项取值模板，如 @Sum(items, item.cost) */
function projectedNumbers(args: Expr[], ctx: EvalCtx): number[] | null {
  const list = evalArg(args, 0, ctx)
  if (!Array.isArray(list)) return null
  const values = args.length > 1 ? mapTemplate(list, args[1], ctx) : list.slice(0, MAX_ARRAY_ITEMS)
  return values.every(v => numberOrNull(v) !== null) ? (values as number[]) : null
}

function evalCall(rawName: string, args: Expr[], ctx: EvalCtx): unknown {
  // 动作只在 Button 第二参数位由 evalComponent 单独处理；其他位置与未知函数都求值为 null
  if (!FUNCTION_SET.has(rawName)) return null
  const name = rawName as FunctionName
  const num = (i: number): number | null => numberOrNull(evalArg(args, i, ctx))
  switch (name) {
    case 'Round': case 'Floor': case 'Ceil': {
      const x = num(0)
      if (x === null) return null
      const digitsArg = num(1)
      const digits = digitsArg === null ? 0 : Math.min(6, Math.max(0, Math.trunc(digitsArg)))
      const factor = 10 ** digits
      const fn = name === 'Round' ? Math.round : name === 'Floor' ? Math.floor : Math.ceil
      return finite(fn(x * factor) / factor)
    }
    case 'Abs': { const x = num(0); return x === null ? null : finite(Math.abs(x)) }
    case 'Sqrt': { const x = num(0); return x === null || x < 0 ? null : finite(Math.sqrt(x)) }
    case 'Pow': {
      const [x, y] = [num(0), num(1)]
      return x === null || y === null ? null : finite(x ** y)
    }
    case 'Sin': { const x = num(0); return x === null ? null : finite(Math.sin(x)) }
    case 'Cos': { const x = num(0); return x === null ? null : finite(Math.cos(x)) }
    case 'Min': case 'Max': {
      const list = numericList(args, ctx)
      return list === null ? null : finite(name === 'Min' ? Math.min(...list) : Math.max(...list))
    }
    case 'Clamp': {
      const [x, lo, hi] = [num(0), num(1), num(2)]
      return x === null || lo === null || hi === null ? null : finite(Math.min(hi, Math.max(lo, x)))
    }
    case 'Sum': case 'Avg': {
      const list = projectedNumbers(args, ctx)
      if (list === null) return null
      const sum = list.reduce((acc, v) => acc + v, 0)
      if (name === 'Sum') return finite(sum)
      return list.length === 0 ? null : finite(sum / list.length)
    }
    case 'Len': {
      const v = evalArg(args, 0, ctx)
      return Array.isArray(v) || typeof v === 'string' ? v.length : null
    }
    case 'Range': {
      const [start, end] = [num(0), num(1)]
      const stepArg = args.length > 2 ? num(2) : 1
      if (start === null || end === null || stepArg === null || stepArg <= 0) return null
      const out: number[] = []
      const dir = end >= start ? 1 : -1
      for (let v = start; dir > 0 ? v <= end + 1e-9 : v >= end - 1e-9; v += dir * stepArg) {
        out.push(Number(v.toFixed(6)))
        if (out.length >= MAX_ARRAY_ITEMS) break
      }
      return out
    }
    case 'Each': {
      const list = evalArg(args, 0, ctx)
      return Array.isArray(list) && args[1] ? mapTemplate(list, args[1], ctx) : null
    }
    case 'Filter': {
      const list = evalArg(args, 0, ctx)
      if (!Array.isArray(list) || !args[1]) return null
      const keep = mapTemplate(list, args[1], ctx)
      return list.slice(0, keep.length).filter((_, i) => keep[i] === true)
    }
    case 'Join': {
      const list = evalArg(args, 0, ctx)
      if (!Array.isArray(list)) return null
      const sep = evalArg(args, 1, ctx)
      return trunc(list.map(text).join(typeof sep === 'string' ? sep : '、'))
    }
    case 'Format': {
      const x = num(0)
      if (x === null) return null
      const digits = num(1)
      const unit = evalArg(args, 2, ctx)
      const formatted = digits === null
        ? formatNumber(x)
        : new Intl.NumberFormat('zh-CN', {
          minimumFractionDigits: Math.min(6, Math.max(0, Math.trunc(digits))),
          maximumFractionDigits: Math.min(6, Math.max(0, Math.trunc(digits)))
        }).format(x)
      return trunc(formatted + (typeof unit === 'string' ? unit : ''))
    }
    case 'Percent': {
      const x = num(0)
      if (x === null) return null
      const digitsArg = num(1)
      const digits = digitsArg === null ? 0 : Math.min(4, Math.max(0, Math.trunc(digitsArg)))
      return `${new Intl.NumberFormat('zh-CN', { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(x * 100)}%`
    }
    default: {
      const exhaustive: never = name
      return exhaustive
    }
  }
}

const evalArg = (args: Expr[], i: number, ctx: EvalCtx): unknown =>
  i < args.length ? evalExpr(args[i], ctx) : null

/** 子节点：单个节点、节点数组，或数组里再嵌一层数组（@Each 的结果）都拍平成列表 */
const nodeChildren = (v: unknown): InlineUiNode[] => {
  if (isNode(v)) return [v]
  if (!Array.isArray(v)) return []
  const out: InlineUiNode[] = []
  for (const item of v) {
    if (isNode(item)) out.push(item)
    else if (Array.isArray(item)) out.push(...item.filter(isNode))
  }
  return out
}

const enumOr = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback

const TONES = ['neutral', 'info', 'success', 'warning', 'danger'] as const

/** 控件的第一个参数必须直接写 $变量，且声明类型与控件要求一致 */
function boundVariable(arg: Expr | undefined, program: InlineUiProgram, type: 'number' | 'string' | 'boolean'): string | null {
  if (arg?.kind !== 'var') return null
  return typeof program.declarations.get(arg.name) === type ? arg.name : null
}

function flowItems(v: unknown): InlineUiFlowItem[] | null {
  if (!Array.isArray(v)) return null
  return v.slice(0, MAX_LIST_ITEMS).map(item => {
    if (isRecord(item)) {
      return {
        title: text(item.title ?? item.label ?? null),
        detail: optionalText(item.detail ?? item.description ?? item.desc ?? item.text ?? null)
      }
    }
    return { title: text(item), detail: null }
  })
}

function currentStep(arg: Expr | undefined, ctx: EvalCtx): { variable: string; value: number | null } | null {
  const variable = boundVariable(arg, ctx.program, 'number')
  if (variable === null) return null
  const value = ctx.vars[variable]
  return { variable, value: typeof value === 'number' ? value : null }
}

const optionalPlain = (v: unknown, max = MAX_TEXT_CHARS): string | null =>
  typeof v === 'string' || typeof v === 'number' ? truncTo(text(v), max) || null : null

function walkStep(item: unknown): InlineUiWalkStep | null {
  if (!isRecord(item)) return null
  const data = item.data === undefined || item.data === null ? null : kvItems(item.data)
  return {
    title: text(item.title ?? item.label ?? null),
    meta: optionalPlain(item.meta),
    detail: optionalPlain(item.detail ?? item.description ?? item.desc ?? item.text),
    data: data && data.length > 0 ? data.slice(0, MAX_WALK_DATA_ROWS) : null,
    code: typeof item.code === 'string' && item.code !== '' ? truncTo(item.code, MAX_CODE_CHARS) : null,
    file: optionalPlain(item.file, 120),
    ask: optionalPlain(item.ask, ASK_PROMPT_CHARS)
  }
}

/**
 * 阶段与步骤允许先引用后定义：尚未写出的名字求值为 null，在这里滤掉，
 * 流式期间阶段条和步骤因此按书写顺序逐个长出来。
 */
function walkPhases(v: unknown): InlineUiWalkPhase[] | null {
  if (!Array.isArray(v)) return null
  const phases: InlineUiWalkPhase[] = []
  for (const item of v) {
    if (phases.length >= MAX_WALK_PHASES) break
    if (!isRecord(item) || !Array.isArray(item.steps)) continue
    const steps = item.steps.map(walkStep).filter((s): s is InlineUiWalkStep => s !== null).slice(0, MAX_WALK_PHASE_STEPS)
    if (steps.length === 0) continue
    phases.push({ title: text(item.title ?? null), summary: optionalPlain(item.summary), io: optionalPlain(item.io, 200), steps })
  }
  return phases
}

function architectureLayers(v: unknown): InlineUiArchitectureLayer[] | null {
  if (!Array.isArray(v)) return null
  const layers: InlineUiArchitectureLayer[] = []
  for (const item of v) {
    if (layers.length >= MAX_ARCHITECTURE_LAYERS) break
    if (!isRecord(item) || !Array.isArray(item.nodes)) continue
    const nodes = item.nodes.map(walkStep).filter((s): s is InlineUiWalkStep => s !== null).slice(0, MAX_ARCHITECTURE_LAYER_NODES)
    if (nodes.length === 0) continue
    layers.push({ title: text(item.title ?? null), relation: optionalPlain(item.relation, 120), nodes })
  }
  return layers
}

/** 追问的显示名取步骤标题，长度与 @AskNova 的上限一致 */
export const walkAskLabel = (step: InlineUiWalkStep): string => step.title.slice(0, ASK_LABEL_CHARS)

function chartSeries(data: unknown): { labels: string[]; series: { name: string; values: (number | null)[] }[] } | null {
  // 单系列：[{label, value}]
  if (Array.isArray(data)) {
    const items = data.slice(0, MAX_ARRAY_ITEMS).filter(isRecord)
    if (items.length === 0) return null
    return {
      labels: items.map(item => text(item.label ?? null)),
      series: [{ name: '', values: items.map(item => numberOrNull(item.value)) }]
    }
  }
  // 多系列：{labels: [...], series: [{name, values}]}
  if (!isRecord(data) || !Array.isArray(data.labels) || !Array.isArray(data.series)) return null
  const labels = data.labels.slice(0, MAX_ARRAY_ITEMS).map(text)
  const series = data.series.slice(0, MAX_SERIES).filter(isRecord).map(s => ({
    name: text(s.name ?? null),
    values: labels.map((_, i) => (Array.isArray(s.values) ? numberOrNull(s.values[i]) : null))
  }))
  return series.length > 0 && labels.length > 0 ? { labels, series } : null
}

function kvItems(v: unknown): { label: string; value: string }[] | null {
  if (Array.isArray(v)) {
    return v.slice(0, MAX_TABLE_ROWS).flatMap(item => {
      if (isRecord(item)) return [{ label: text(item.label ?? item.key ?? null), value: text(item.value ?? null) }]
      if (Array.isArray(item) && item.length >= 2) return [{ label: text(item[0]), value: text(item[1]) }]
      return []
    })
  }
  if (isRecord(v)) return Object.keys(v).slice(0, MAX_TABLE_ROWS).map(key => ({ label: trunc(key), value: text(v[key]) }))
  return null
}

function buttonActions(arg: Expr | undefined, program: InlineUiProgram): InlineUiAction[] {
  if (!arg) return []
  const calls = arg.kind === 'array' ? arg.items : [arg]
  const actions: InlineUiAction[] = []
  let hasAsk = false
  for (const call of calls.slice(0, MAX_ACTIONS)) {
    if (call.kind !== 'call') continue
    if (call.name === 'Set' && call.args[0]?.kind === 'var' && program.declarations.has(call.args[0].name) && call.args[1]) {
      actions.push({ kind: 'set', variable: call.args[0].name, value: call.args[1] })
    } else if (call.name === 'Reset') {
      actions.push({ kind: 'reset' })
    } else if (call.name === 'AskNova' && call.args[0] && call.args[1] && !hasAsk) {
      // 一次点击最多发起一次追问
      hasAsk = true
      actions.push({ kind: 'ask', label: call.args[0], prompt: call.args[1] })
    }
  }
  return actions
}

const NOVA_IMAGE_SESSION_RE = /^[A-Za-z0-9_-]{1,128}$/
const NOVA_IMAGE_FILE_RE = /^\/[a-f0-9]{16,64}\.(?:png|jpe?g|gif|webp)$/i

function safeNovaImageSrc(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length > 260 ||
    value.includes('..') ||
    value.includes('/.') ||
    value.includes('\\') ||
    value.includes('%') ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes('@')
  ) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  if (
    parsed.protocol !== 'nova-image:' ||
    !NOVA_IMAGE_SESSION_RE.test(parsed.hostname) ||
    !NOVA_IMAGE_FILE_RE.test(parsed.pathname) ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.search ||
    parsed.hash
  ) {
    return null
  }
  return value
}

function parseTableCell(raw: unknown): { plain: string; rich: InlineUiTableCell | null } {
  if (!isRecord(raw)) return { plain: text(raw), rich: null }
  const spark = Array.isArray(raw.spark)
    ? raw.spark.slice(0, 24).map(numberOrNull).filter((n): n is number => n !== null)
    : undefined
  const bar = numberOrNull(raw.bar)
  const max = numberOrNull(raw.max)
  const badge = optionalPlain(raw.badge, 40) ?? undefined
  const tone = raw.tone !== undefined ? enumOr(raw.tone, TONES, 'neutral') : undefined
  const deltaRaw = raw.delta
  let delta: string | undefined
  let deltaSign: 1 | -1 | 0 | undefined
  if (typeof deltaRaw === 'number' && Number.isFinite(deltaRaw)) {
    delta = `${deltaRaw > 0 ? '+' : ''}${formatNumber(deltaRaw)}`
    deltaSign = deltaRaw > 0 ? 1 : deltaRaw < 0 ? -1 : 0
  } else if (typeof deltaRaw === 'string' && deltaRaw.trim()) {
    delta = truncTo(deltaRaw.trim(), 40)
    deltaSign = delta.startsWith('+') ? 1 : delta.startsWith('-') ? -1 : 0
  }
  const baseText =
    raw.text !== undefined
      ? text(raw.text)
      : raw.value !== undefined
        ? text(raw.value)
        : raw.label !== undefined
          ? text(raw.label)
          : badge ?? delta ?? (bar !== null ? formatNumber(bar) : '—')
  const rich: InlineUiTableCell = {
    text: baseText,
    ...(badge !== undefined ? { badge } : {}),
    ...(tone !== undefined ? { tone } : {}),
    ...(delta !== undefined ? { delta, deltaSign } : {}),
    ...(bar !== null ? { bar, max: max !== null && max > 0 ? max : 100 } : {}),
    ...(spark && spark.length >= 2 ? { spark } : {})
  }
  const hasRich = Boolean(rich.badge || rich.delta || rich.bar !== undefined || rich.spark)
  return { plain: baseText, rich: hasRich ? rich : null }
}

function evalDiagramComponent(args: Expr[], ctx: EvalCtx): InlineUiNode | null {
  const evalArgLocal = (i: number): unknown => evalArg(args, i, ctx)
  const firstArg = evalArgLocal(0)
  const objectForm = isRecord(firstArg) && Array.isArray(firstArg.nodes)
  const rawNodes = objectForm ? firstArg.nodes : firstArg
  const rawEdges = objectForm ? firstArg.edges : evalArgLocal(1)
  if (!Array.isArray(rawNodes)) return null
  const seenIds = new Set<string>()
  const nodes: InlineUiDiagramNode[] = []
  for (const item of rawNodes) {
    if (nodes.length >= MAX_DIAGRAM_NODES) break
    if (typeof item === 'string') {
      const id = truncTo(item, 64)
      if (!id || seenIds.has(id)) continue
      seenIds.add(id)
      nodes.push({ id, label: id, sub: null, tag: null, tier: 'secondary', detail: null, meta: null, file: null, ask: null })
      continue
    }
    if (!isRecord(item)) continue
    const labelRaw = item.label ?? item.title ?? item.id ?? null
    const id = optionalPlain(item.id ?? labelRaw, 64)
    if (!id || seenIds.has(id)) continue
    seenIds.add(id)
    nodes.push({
      id,
      label: trunc(text(labelRaw ?? id)),
      sub: optionalPlain(item.sub ?? item.subtitle, 120),
      tag: optionalPlain(item.tag ?? item.badge, 32),
      tier: enumOr(item.tier, ['primary', 'secondary', 'muted'] as const, 'secondary'),
      detail: optionalPlain(item.detail ?? item.description ?? item.desc ?? item.text),
      meta: optionalPlain(item.meta, 120),
      file: optionalPlain(item.file, 120),
      ask: optionalPlain(item.ask, ASK_PROMPT_CHARS)
    })
  }
  if (nodes.length === 0) return null

  const edges: InlineUiDiagramEdge[] = []
  if (Array.isArray(rawEdges)) {
    for (const item of rawEdges) {
      if (edges.length >= MAX_DIAGRAM_EDGES) break
      if (!isRecord(item)) continue
      const from = optionalPlain(item.from ?? item.source, 64)
      const to = optionalPlain(item.to ?? item.target, 64)
      if (!from || !to || !seenIds.has(from) || !seenIds.has(to)) continue
      edges.push({
        from,
        to,
        label: optionalPlain(item.label ?? item.text, 64),
        style: enumOr(item.style, ['solid', 'dashed'] as const, 'solid')
      })
    }
  }

  let selected: { variable: string; kind: 'number' | 'string'; index: number | null } | null = null
  const selectedExpr = objectForm ? args[1] : args[2]
  if (selectedExpr?.kind === 'var') {
    const numVar = boundVariable(selectedExpr, ctx.program, 'number')
    const strVar = numVar === null ? boundVariable(selectedExpr, ctx.program, 'string') : null
    if (numVar !== null) {
      const val = ctx.vars[numVar]
      const index = typeof val === 'number' && Number.isInteger(val) && val >= 0 && val < nodes.length ? val : 0
      selected = { variable: numVar, kind: 'number', index }
    } else if (strVar !== null) {
      const val = ctx.vars[strVar]
      const found = typeof val === 'string' ? nodes.findIndex(n => n.id === val || n.label === val) : -1
      selected = { variable: strVar, kind: 'string', index: found >= 0 ? found : 0 }
    }
  }

  const rawZones = objectForm
    ? firstArg.zones
    : evalArgLocal(selectedExpr?.kind === 'var' ? 3 : 2)
  const zones: InlineUiDiagramZone[] = []
  if (Array.isArray(rawZones)) {
    for (const item of rawZones) {
      if (zones.length >= MAX_DIAGRAM_ZONES) break
      const rawZoneIds = isRecord(item) ? (item.nodeIds ?? item.nodes) : null
      if (!isRecord(item) || !Array.isArray(rawZoneIds)) continue
      const nodeIds = rawZoneIds
        .map(id => optionalPlain(id, 64))
        .filter((id): id is string => id !== null && seenIds.has(id))
      if (nodeIds.length === 0) continue
      zones.push({ label: text(item.label ?? item.title ?? null), nodeIds })
    }
  }

  return brand({ type: 'diagram', nodes, edges, zones, selected })
}

function evalPlotComponent(args: Expr[], ctx: EvalCtx): InlineUiNode | null {
  const evalArgLocal = (i: number): unknown => evalArg(args, i, ctx)
  const rawSeries = evalArgLocal(0)
  const specs: { name: string; expr: string; area: boolean }[] = []
  if (typeof rawSeries === 'string') {
    specs.push({ name: rawSeries, expr: rawSeries, area: false })
  } else if (isRecord(rawSeries) && typeof rawSeries.expr === 'string') {
    specs.push({
      name: text(rawSeries.name ?? rawSeries.label ?? rawSeries.expr),
      expr: rawSeries.expr,
      area: rawSeries.area === true
    })
  } else if (Array.isArray(rawSeries)) {
    for (const item of rawSeries.slice(0, MAX_PLOT_SERIES)) {
      if (typeof item === 'string') specs.push({ name: item, expr: item, area: false })
      else if (isRecord(item) && typeof item.expr === 'string') {
        specs.push({
          name: text(item.name ?? item.label ?? item.expr),
          expr: item.expr,
          area: item.area === true
        })
      }
    }
  }
  if (specs.length === 0) return null

  const rawRange = evalArgLocal(1)
  let xMin = -5
  let xMax = 5
  if (Array.isArray(rawRange) && rawRange.length >= 2) {
    const a = numberOrNull(rawRange[0])
    const b = numberOrNull(rawRange[1])
    if (a !== null && b !== null && a < b) {
      xMin = a
      xMax = b
    }
  }

  const third = args.length > 2 ? evalArgLocal(2) : null
  let lockedRange: readonly [number, number] | null = null
  let unit: string | null = optionalText(args.length > 3 ? evalArgLocal(3) : null)
  if (Array.isArray(third) && third.length >= 2) {
    const a = numberOrNull(third[0])
    const b = numberOrNull(third[1])
    if (a !== null && b !== null && a < b) lockedRange = [a, b]
  } else if (third !== null && third !== undefined) {
    unit = optionalText(third)
  }

  const compiled = specs.flatMap(spec => {
    const ast = compileSafeMath(spec.expr)
    return ast ? [{ ...spec, ast }] : []
  })
  if (compiled.length === 0) return null

  const xs = Array.from({ length: PLOT_SAMPLES + 1 }, (_, i) => xMin + ((xMax - xMin) * i) / PLOT_SAMPLES)
  const baseVars = initialInlineUiVars(ctx.program)
  const initYs: number[] = []
  let initMin = Infinity
  let initMax = -Infinity
  let curMin = Infinity
  let curMax = -Infinity

  const sampled = compiled.map(item => {
    const points = xs.map(x => {
      if (!lockedRange) {
        const iy = evaluateSafeMath(item.ast, x, baseVars)
        if (iy !== null) {
          initYs.push(iy)
          if (iy < initMin) initMin = iy
          if (iy > initMax) initMax = iy
        }
      }
      const cy = evaluateSafeMath(item.ast, x, ctx.vars)
      if (cy !== null) {
        if (cy < curMin) curMin = cy
        if (cy > curMax) curMax = cy
      }
      return [x, cy] as const
    })
    return { item, points }
  })

  let yMin: number
  let yMax: number
  if (lockedRange) {
    ;[yMin, yMax] = lockedRange
  } else {
    if (!Number.isFinite(initMin) || !Number.isFinite(initMax)) {
      initMin = Number.isFinite(curMin) ? curMin : -1
      initMax = Number.isFinite(curMax) ? curMax : 1
    } else if (initYs.length >= 20) {
      const sorted = [...initYs].sort((a, b) => a - b)
      const p05 = sorted[Math.floor(sorted.length * 0.05)]
      const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]
      const pSpan = p95 - p05
      if (pSpan > 1e-9 && initMax - initMin > pSpan * 3.5) {
        initMin = Math.max(initMin, p05 - pSpan * 0.5)
        initMax = Math.min(initMax, p95 + pSpan * 0.5)
      }
    }
    const span = initMax - initMin
    const pad = span < 1e-6 ? 2 : span * 0.25
    yMin = initMin - pad
    yMax = initMax + pad
  }
  if (yMax <= yMin) {
    yMin -= 1
    yMax += 1
  }

  const spanY = Math.max(1e-9, yMax - yMin)
  const series: InlineUiPlotSeries[] = sampled.map(({ item, points }) => {
    const breaks: number[] = []
    for (let i = 0; i < points.length - 1; i += 1) {
      const [x0, y0] = points[i]
      const [x1, y1] = points[i + 1]
      if (y0 === null || y1 === null) continue
      const xm = (x0 + x1) * 0.5
      const ym = evaluateSafeMath(item.ast, xm, ctx.vars)
      if (ym === null) {
        breaks.push(i)
        continue
      }
      const dy = Math.abs(y1 - y0)
      const oppSign = (y0 < 0 && y1 > 0) || (y0 > 0 && y1 < 0)
      if (dy > spanY * 0.2 || oppSign) {
        const yq1 = evaluateSafeMath(item.ast, x0 + (x1 - x0) * 0.25, ctx.vars)
        const yq3 = evaluateSafeMath(item.ast, x0 + (x1 - x0) * 0.75, ctx.vars)
        const lo = Math.min(y0, y1)
        const hi = Math.max(y0, y1)
        const tol = Math.max(1e-6, dy * 0.05)
        const diverges =
          yq1 === null ||
          yq3 === null ||
          ym < lo - tol ||
          ym > hi + tol ||
          yq1 < lo - tol ||
          yq1 > hi + tol ||
          yq3 < lo - tol ||
          yq3 > hi + tol
        const stepJump = dy > spanY * 0.35 && Math.max(Math.abs(ym - y0), Math.abs(y1 - ym)) > dy * 0.92
        if ((diverges && (dy > spanY * 0.2 || (oppSign && dy > spanY * 0.05))) || stepJump) {
          breaks.push(i)
        }
      }
    }
    return {
      name: trunc(item.name),
      expr: truncTo(item.expr, 120),
      area: item.area,
      points,
      ...(breaks.length > 0 ? { breaks } : {})
    }
  })

  return brand({ type: 'plot', xMin, xMax, yMin, yMax, series, unit })
}

function evalCompareComponent(args: Expr[], ctx: EvalCtx): InlineUiNode | null {
  const evalArgLocal = (i: number): unknown => evalArg(args, i, ctx)
  const left = evalArgLocal(0)
  const right = evalArgLocal(1)
  if (!isRecord(left) || !isRecord(right)) return null
  const title = optionalText(args.length > 2 ? evalArgLocal(2) : null)

  if ('src' in left || 'src' in right) {
    const beforeSrc = safeNovaImageSrc(left.src)
    const afterSrc = safeNovaImageSrc(right.src)
    if (!beforeSrc || !afterSrc) return null
    return brand({
      type: 'compare-media',
      title,
      before: {
        src: beforeSrc,
        label: optionalPlain(left.label ?? left.title, 80),
        caption: optionalPlain(left.caption ?? left.detail, 200)
      },
      after: {
        src: afterSrc,
        label: optionalPlain(right.label ?? right.title, 80),
        caption: optionalPlain(right.caption ?? right.detail, 200)
      }
    })
  }

  const parseSide = (side: Record<string, unknown>, fallbackTitle: string): InlineUiComparePlanSide => {
    const rawItems = side.items ?? side.points ?? side.list ?? null
    const items: { label: string | null; value: string }[] = []
    if (Array.isArray(rawItems)) {
      for (const item of rawItems.slice(0, MAX_LIST_ITEMS)) {
        if (isRecord(item)) {
          items.push({ label: optionalPlain(item.label ?? item.key, 80), value: text(item.value ?? item.text ?? null) })
        } else {
          items.push({ label: null, value: text(item) })
        }
      }
    } else if (isRecord(rawItems)) {
      for (const key of Object.keys(rawItems).slice(0, MAX_LIST_ITEMS)) {
        items.push({ label: truncTo(key, 80), value: text(rawItems[key]) })
      }
    }
    return {
      title: text(side.title ?? side.label ?? fallbackTitle),
      summary: optionalPlain(side.summary ?? side.detail ?? side.description),
      badge: optionalPlain(side.badge ?? side.tag, 40),
      tone: enumOr(side.tone, TONES, 'neutral'),
      items
    }
  }

  return brand({
    type: 'compare',
    title,
    left: parseSide(left, '方案 A'),
    right: parseSide(right, '方案 B')
  })
}

function resolveQuizAnswerIndex(raw: unknown, options: readonly string[]): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw < options.length) {
    return raw
  }
  if (typeof raw === 'boolean') {
    const truthy = ['正确', '对', '是', 'true', 'yes']
    const falsy = ['错误', '错', '否', 'false', 'no']
    const targets = raw ? truthy : falsy
    const found = options.findIndex(opt => targets.includes(opt.trim().toLowerCase()))
    return found >= 0 ? found : null
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const exact = options.findIndex(option => option === trimmed)
  if (exact >= 0) return exact
  if (/^[A-Ha-h]$/.test(trimmed)) {
    const idx = trimmed.toUpperCase().charCodeAt(0) - 65
    return idx >= 0 && idx < options.length ? idx : null
  }
  if (/^\d+$/.test(trimmed)) {
    const idx = Number.parseInt(trimmed, 10)
    return idx >= 0 && idx < options.length ? idx : null
  }
  return null
}

function collectQuizAnswerIndices(raw: unknown, options: readonly string[], out: Set<number>): void {
  if (Array.isArray(raw)) {
    for (const candidate of raw) collectQuizAnswerIndices(candidate, options, out)
    return
  }
  const single = resolveQuizAnswerIndex(raw, options)
  if (single !== null) {
    out.add(single)
    return
  }
  if (typeof raw === 'string') {
    const compactLetters = raw.trim()
    if (/^[A-Ha-h]{2,8}$/.test(compactLetters)) {
      for (const ch of compactLetters) {
        const idx = resolveQuizAnswerIndex(ch, options)
        if (idx !== null) out.add(idx)
      }
      return
    }
    const tokens = compactLetters.split(/[,，、;/|\s]+/).filter(Boolean)
    if (tokens.length >= 2) {
      for (const tok of tokens) {
        const idx = resolveQuizAnswerIndex(tok, options)
        if (idx !== null) out.add(idx)
      }
    }
  }
}

function evalQuizComponent(args: Expr[], ctx: EvalCtx): InlineUiNode | null {
  const rawListArg = evalArg(args, 0, ctx)
  const rawList = Array.isArray(rawListArg)
    ? rawListArg
    : isRecord(rawListArg) && Array.isArray(rawListArg.questions)
      ? rawListArg.questions
      : null
  if (!rawList) return null

  const items: InlineUiQuizQuestion[] = []
  for (const entry of rawList.slice(0, MAX_QUIZ_ITEMS)) {
    if (!isRecord(entry)) continue
    const question = optionalPlain(entry.q ?? entry.question ?? entry.prompt, MAX_TEXT_CHARS)
    if (!question) continue
    const rawOptions = Array.isArray(entry.options)
      ? entry.options
      : Array.isArray(entry.choices)
        ? entry.choices
        : null
    if (!rawOptions) continue
    const options: string[] = []
    for (const opt of rawOptions.slice(0, MAX_QUIZ_OPTIONS)) {
      const value = isRecord(opt)
        ? optionalPlain(opt.label ?? opt.text ?? opt.value, MAX_TEXT_CHARS)
        : optionalPlain(opt, MAX_TEXT_CHARS)
      if (value) options.push(value)
    }
    if (options.length < 2) continue

    const rawAnswer = entry.answer ?? entry.answers ?? entry.correct
    const answerSet = new Set<number>()
    collectQuizAnswerIndices(rawAnswer, options, answerSet)
    if (answerSet.size === 0) continue
    const answers = [...answerSet].sort((a, b) => a - b)
    const multi = entry.multi === true || answers.length > 1
    const rawCode = typeof entry.code === 'string' && entry.code.trim().length > 0
      ? truncTo(entry.code, MAX_CODE_CHARS)
      : null
    const rawLang = entry.lang ?? entry.language
    const language = typeof rawLang === 'string' && /^[A-Za-z0-9_+#-]{1,20}$/.test(rawLang) ? rawLang : null

    items.push({
      question,
      options,
      answers,
      multi,
      explain: optionalPlain(entry.explain ?? entry.explanation ?? entry.analysis, MAX_TEXT_CHARS),
      hint: optionalPlain(entry.hint, 240),
      code: rawCode,
      language
    })
  }
  if (items.length === 0) return null

  const title = optionalText(args.length > 1 ? evalArg(args, 1, ctx) : null)
  const rawOpt = args.length > 2 ? evalArg(args, 2, ctx) : null
  const rawMode = isRecord(rawOpt) ? rawOpt.mode : rawOpt
  const defaultMode: 'paged' | 'list' = items.length <= 3 ? 'list' : 'paged'
  const mode = enumOr(rawMode, ['paged', 'list'] as const, defaultMode)

  return brand({ type: 'quiz', title, items, mode })
}

const SVG_COLOR_SET: ReadonlySet<string> = new Set(INLINE_UI_SVG_COLORS)
const SVG_PATH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,+\-\s]{1,1200}$/
const SVG_POINTS_RE = /^[0-9.,+\-\s]{1,800}$/
const SVG_TRANSFORM_FN_RE = /(translate|rotate|scale|skewX|skewY)\(\s*([^)]+)\s*\)/g

function svgColorOr(v: unknown, fallback: InlineUiSvgColor): InlineUiSvgColor {
  if (typeof v === 'string' && SVG_COLOR_SET.has(v)) return v as InlineUiSvgColor
  return fallback
}

function svgOpacity(v: unknown): number {
  const n = numberOrNull(v)
  return n === null ? 1 : Math.min(1, Math.max(0, n))
}

function svgStrokeWidth(v: unknown, fallback: number): number {
  const n = numberOrNull(v)
  return n === null ? fallback : Math.min(16, Math.max(0, n))
}

function sanitizeSvgTransform(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const out: string[] = []
  let consumed = ''
  SVG_TRANSFORM_FN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SVG_TRANSFORM_FN_RE.exec(raw)) !== null) {
    const fn = match[1]!
    const parts = match[2]!.trim().split(/[\s,]+/).map(Number)
    if (parts.length === 0 || parts.some(n => !Number.isFinite(n))) return null
    if (fn === 'translate' && (parts.length < 1 || parts.length > 2)) return null
    if (fn === 'rotate' && parts.length !== 1 && parts.length !== 3) return null
    if (fn === 'scale' && (parts.length < 1 || parts.length > 2)) return null
    if ((fn === 'skewX' || fn === 'skewY') && parts.length !== 1) return null
    out.push(`${fn}(${parts.join(' ')})`)
    consumed += match[0]
  }
  if (out.length === 0) return null
  // 拒绝夹带未知命令或任意字符串的混合值
  const remainder = raw.replace(SVG_TRANSFORM_FN_RE, '').replace(/[\s,]/g, '')
  if (remainder.length > 0 || consumed.length === 0) return null
  return out.join(' ')
}

function parseSvgViewBox(raw: unknown): { x: number; y: number; w: number; h: number } {
  const fallback = { x: 0, y: 0, w: 480, h: 260 }
  let nums: number[] | null = null
  if (typeof raw === 'string') {
    nums = raw.trim().split(/[\s,]+/).map(Number)
  } else if (Array.isArray(raw)) {
    nums = raw.map(v => numberOrNull(v) ?? NaN)
  }
  if (!nums || nums.length !== 4 || nums.some(n => !Number.isFinite(n))) return fallback
  const [x, y, w, h] = nums
  if (w <= 0 || h <= 0) return fallback
  return {
    x: Math.max(-4000, Math.min(4000, x)),
    y: Math.max(-4000, Math.min(4000, y)),
    w: Math.max(20, Math.min(4000, w)),
    h: Math.max(20, Math.min(4000, h))
  }
}

function parseSvgShapes(
  rawList: unknown,
  budget: { remaining: number },
  depth: number
): InlineUiSvgShape[] {
  if (!Array.isArray(rawList) || depth > MAX_SVG_GROUP_DEPTH) return []
  const out: InlineUiSvgShape[] = []
  for (const entry of rawList) {
    if (budget.remaining <= 0) break
    if (!isRecord(entry)) continue
    const rawType = typeof entry.type === 'string' ? entry.type.toLowerCase() : ''
    const meta: InlineUiSvgShapeMeta = {
      id: optionalPlain(entry.id, 64),
      label: optionalPlain(entry.label, 80),
      tip: optionalPlain(entry.tip ?? entry.detail, 240),
      ask: optionalPlain(entry.ask, ASK_PROMPT_CHARS),
      active: entry.active === true
    }

    if (rawType === 'group' || rawType === 'g') {
      budget.remaining -= 1
      const items = parseSvgShapes(entry.items ?? entry.children, budget, depth + 1)
      if (items.length > 0) {
        out.push({
          type: 'group',
          transform: sanitizeSvgTransform(entry.transform),
          opacity: svgOpacity(entry.opacity),
          items,
          ...meta
        })
      }
      continue
    }

    if (rawType === 'rect') {
      const x = numberOrNull(entry.x)
      const y = numberOrNull(entry.y)
      const w = numberOrNull(entry.w ?? entry.width)
      const h = numberOrNull(entry.h ?? entry.height)
      if (x === null || y === null || w === null || h === null || w < 0 || h < 0) continue
      budget.remaining -= 1
      const hasStrokeOnly = entry.fill === undefined && entry.stroke !== undefined
      out.push({
        type: 'rect',
        x, y, w, h,
        rx: Math.max(0, Math.min(200, numberOrNull(entry.rx) ?? 0)),
        fill: svgColorOr(entry.fill, hasStrokeOnly ? 'none' : 'surface'),
        stroke: svgColorOr(entry.stroke, hasStrokeOnly ? 'ink' : 'none'),
        strokeWidth: svgStrokeWidth(entry.strokeWidth ?? entry.sw, 1.5),
        opacity: svgOpacity(entry.opacity),
        ...meta
      })
      continue
    }

    if (rawType === 'circle') {
      const cx = numberOrNull(entry.cx ?? entry.x)
      const cy = numberOrNull(entry.cy ?? entry.y)
      const r = numberOrNull(entry.r)
      if (cx === null || cy === null || r === null || r <= 0) continue
      budget.remaining -= 1
      const hasStrokeOnly = entry.fill === undefined && entry.stroke !== undefined
      out.push({
        type: 'circle',
        cx, cy, r,
        fill: svgColorOr(entry.fill, hasStrokeOnly ? 'none' : 'info'),
        stroke: svgColorOr(entry.stroke, hasStrokeOnly ? 'ink' : 'none'),
        strokeWidth: svgStrokeWidth(entry.strokeWidth ?? entry.sw, 1.5),
        opacity: svgOpacity(entry.opacity),
        ...meta
      })
      continue
    }

    if (rawType === 'ellipse') {
      const cx = numberOrNull(entry.cx ?? entry.x)
      const cy = numberOrNull(entry.cy ?? entry.y)
      const rx = numberOrNull(entry.rx)
      const ry = numberOrNull(entry.ry)
      if (cx === null || cy === null || rx === null || ry === null || rx <= 0 || ry <= 0) continue
      budget.remaining -= 1
      const hasStrokeOnly = entry.fill === undefined && entry.stroke !== undefined
      out.push({
        type: 'ellipse',
        cx, cy, rx, ry,
        fill: svgColorOr(entry.fill, hasStrokeOnly ? 'none' : 'info'),
        stroke: svgColorOr(entry.stroke, hasStrokeOnly ? 'ink' : 'none'),
        strokeWidth: svgStrokeWidth(entry.strokeWidth ?? entry.sw, 1.5),
        opacity: svgOpacity(entry.opacity),
        ...meta
      })
      continue
    }

    if (rawType === 'line') {
      const x1 = numberOrNull(entry.x1)
      const y1 = numberOrNull(entry.y1)
      const x2 = numberOrNull(entry.x2)
      const y2 = numberOrNull(entry.y2)
      if (x1 === null || y1 === null || x2 === null || y2 === null) continue
      budget.remaining -= 1
      out.push({
        type: 'line',
        x1, y1, x2, y2,
        stroke: svgColorOr(entry.stroke, 'ink'),
        strokeWidth: svgStrokeWidth(entry.strokeWidth ?? entry.sw, 1.8),
        dashed: entry.dashed === true,
        arrow: entry.arrow === true,
        arrowStart: entry.arrowStart === true || entry.bothArrows === true,
        opacity: svgOpacity(entry.opacity),
        ...meta
      })
      continue
    }

    if (rawType === 'path') {
      const d = typeof entry.d === 'string' ? entry.d.trim() : ''
      if (!d || !SVG_PATH_RE.test(d)) continue
      budget.remaining -= 1
      out.push({
        type: 'path',
        d,
        fill: svgColorOr(entry.fill, 'none'),
        stroke: svgColorOr(entry.stroke, 'ink'),
        strokeWidth: svgStrokeWidth(entry.strokeWidth ?? entry.sw, 1.8),
        dashed: entry.dashed === true,
        arrow: entry.arrow === true,
        arrowStart: entry.arrowStart === true || entry.bothArrows === true,
        opacity: svgOpacity(entry.opacity),
        ...meta
      })
      continue
    }

    if (rawType === 'polyline' || rawType === 'polygon') {
      const points = typeof entry.points === 'string' ? entry.points.trim() : ''
      if (!points || !SVG_POINTS_RE.test(points)) continue
      budget.remaining -= 1
      const defaultFill: InlineUiSvgColor = rawType === 'polygon' && entry.stroke === undefined ? 'info-soft' : 'none'
      out.push({
        type: rawType,
        points,
        fill: svgColorOr(entry.fill, defaultFill),
        stroke: svgColorOr(entry.stroke, 'ink'),
        strokeWidth: svgStrokeWidth(entry.strokeWidth ?? entry.sw, 1.8),
        dashed: entry.dashed === true,
        arrow: rawType === 'polyline' && entry.arrow === true,
        arrowStart: rawType === 'polyline' && (entry.arrowStart === true || entry.bothArrows === true),
        opacity: svgOpacity(entry.opacity),
        ...meta
      })
      continue
    }

    if (rawType === 'text') {
      const x = numberOrNull(entry.x)
      const y = numberOrNull(entry.y)
      const content = optionalPlain(entry.text ?? entry.label, 120)
      if (x === null || y === null || !content) continue
      budget.remaining -= 1
      const sizeNum = numberOrNull(entry.size)
      out.push({
        type: 'text',
        x, y,
        text: content,
        size: sizeNum === null ? 13 : Math.min(36, Math.max(9, sizeNum)),
        anchor: enumOr(entry.anchor, ['start', 'middle', 'end'] as const, 'middle'),
        weight: enumOr(entry.weight, ['normal', 'medium', 'semibold'] as const, 'normal'),
        fill: svgColorOr(entry.fill, 'ink'),
        opacity: svgOpacity(entry.opacity),
        ...meta
      })
    }
  }
  return out
}

function evalSvgComponent(args: Expr[], ctx: EvalCtx): InlineUiNode | null {
  const shapes = parseSvgShapes(evalArg(args, 0, ctx), { remaining: MAX_SVG_SHAPES }, 0)
  if (shapes.length === 0) return null
  const viewBox = parseSvgViewBox(args.length > 1 ? evalArg(args, 1, ctx) : null)
  const label = optionalText(args.length > 2 ? evalArg(args, 2, ctx) : null)
  const { program, vars } = ctx
  const strVar = args.length > 3 ? boundVariable(args[3], program, 'string') : null
  const numVar = strVar === null && args.length > 3 ? boundVariable(args[3], program, 'number') : null
  let binding: InlineUiBinding | null = null
  let active: string | number | null = null
  if (strVar !== null) {
    binding = { variable: strVar, kind: 'string' }
    const val = vars[strVar]
    active = typeof val === 'string' ? val : null
  } else if (numVar !== null) {
    binding = { variable: numVar, kind: 'number' }
    const val = vars[numVar]
    active = typeof val === 'number' ? val : null
  }
  return brand({ type: 'svg', viewBox, label, shapes, binding, active })
}

function evalCodeTraceComponent(args: Expr[], ctx: EvalCtx): InlineUiNode | null {
  const rawCode = evalArg(args, 0, ctx)
  const code = typeof rawCode === 'string' ? truncTo(rawCode, MAX_CODE_CHARS) : ''
  if (!code.trim()) return null
  const lineCount = code.split('\n').length

  const rawSteps = evalArg(args, 1, ctx)
  if (!Array.isArray(rawSteps)) return null

  const steps: InlineUiCodeTraceStep[] = []
  for (const entry of rawSteps.slice(0, MAX_TRACE_STEPS)) {
    if (!isRecord(entry)) continue
    const rawLine = numberOrNull(entry.line)
    if (rawLine === null || !Number.isInteger(rawLine) || rawLine < 1) continue
    const line = Math.min(lineCount, Math.max(1, rawLine))
    const rawEnd = numberOrNull(entry.endLine)
    const endLine = rawEnd !== null && Number.isInteger(rawEnd) && rawEnd >= line
      ? Math.min(lineCount, rawEnd)
      : null

    const varsList: InlineUiCodeTraceVar[] = []
    if (Array.isArray(entry.vars)) {
      for (const item of entry.vars.slice(0, MAX_TRACE_VARS)) {
        if (!isRecord(item)) continue
        const name = optionalPlain(item.name ?? item.key, 60)
        if (!name) continue
        const prevValue = typeof item.prevValue === 'string' ? truncTo(item.prevValue, 200) : null
        varsList.push({
          name,
          value: truncTo(text(item.value ?? null), 200),
          changed: item.changed === true,
          ...(item.isNew === true ? { isNew: true } : {}),
          ...(prevValue !== null ? { prevValue } : {})
        })
      }
    } else if (isRecord(entry.vars)) {
      for (const [key, val] of Object.entries(entry.vars).slice(0, MAX_TRACE_VARS)) {
        varsList.push({
          name: truncTo(key, 60),
          value: truncTo(
            typeof val === 'object' && val !== null ? JSON.stringify(val) : text(val),
            200
          ),
          changed: false
        })
      }
    } else if (typeof entry.vars === 'string' && entry.vars.trim().length > 0) {
      for (const pair of entry.vars.split(/[,;]+/).slice(0, MAX_TRACE_VARS)) {
        const eq = pair.indexOf('=')
        if (eq <= 0) continue
        const name = pair.slice(0, eq).trim()
        const val = pair.slice(eq + 1).trim()
        if (!name || !val) continue
        varsList.push({ name: truncTo(name, 60), value: truncTo(val, 200), changed: false })
      }
    }

    const stack: string[] = []
    if (Array.isArray(entry.stack)) {
      for (const frame of entry.stack.slice(0, MAX_TRACE_STACK)) {
        const label = optionalPlain(frame, 80)
        if (label) stack.push(label)
      }
    }

    steps.push({
      line,
      endLine,
      note: optionalPlain(entry.note ?? entry.detail ?? entry.explain, MAX_TEXT_CHARS),
      vars: varsList,
      stack,
      out: optionalPlain(entry.out ?? entry.stdout ?? entry.output, MAX_TEXT_CHARS)
    })
  }
  if (steps.length === 0) return null

  const title = optionalText(args.length > 2 ? evalArg(args, 2, ctx) : null)
  const rawLang = args.length > 3 ? evalArg(args, 3, ctx) : null
  const language = typeof rawLang === 'string' && /^[A-Za-z0-9_+#-]{1,20}$/.test(rawLang) ? rawLang : null
  return brand({ type: 'codetrace', title, code, language, steps })
}

const CHART_ALIAS_NAMES = new Set(['BarChart', 'HBarChart', 'LineChart', 'AreaChart', 'PieChart', 'DonutChart'])

/** 在 AST 层面将组件调用的「参数名: 值」确定性映射到对应位置，保留 $var 与 @action 未求值形态 */
function normalizeComponentCallArgs(
  componentName: string,
  entries: ReadonlyArray<{ name?: string; expr: Expr; lineOffset: number }>
): Expr[] {
  if (!entries.some(entry => entry.name !== undefined)) {
    return entries.map(entry => entry.expr)
  }

  const slotMap = INLINE_UI_PARAM_SLOTS[componentName]
  if (!slotMap) {
    const firstNamed = entries.find(entry => entry.name !== undefined)!
    throw new ExprParseFailure(firstNamed.lineOffset, `组件「${componentName}」不支持命名参数「${firstNamed.name}」`)
  }

  const slots: Array<Expr | undefined> = []
  let nextPositional = 0
  const tableOptionEntries: Array<{ key: string; value: Expr }> = []
  const chartOptionEntries: Array<{ key: string; value: Expr }> = []
  const diagramSpecEntries: Array<{ key: string; value: Expr }> = []

  for (const entry of entries) {
    if (entry.name === undefined) {
      while (slots[nextPositional] !== undefined) nextPositional += 1
      slots[nextPositional] = entry.expr
      nextPositional += 1
      continue
    }

    const key = entry.name
    if (componentName === 'Table' && (key === 'highlightRow' || key === 'highlight' || key === 'filter' || key === 'sortable')) {
      tableOptionEntries.push({ key: key === 'highlightRow' ? 'highlight' : key, value: entry.expr })
      continue
    }
    if ((componentName === 'Chart' || CHART_ALIAS_NAMES.has(componentName)) && key === 'stacked') {
      chartOptionEntries.push({ key: 'stacked', value: entry.expr })
      continue
    }
    if (componentName === 'Diagram' && (key === 'nodes' || key === 'edges' || key === 'zones')) {
      diagramSpecEntries.push({ key, value: entry.expr })
      continue
    }

    const idx = slotMap[key]
    if (idx === undefined) {
      throw new ExprParseFailure(entry.lineOffset, `组件「${componentName}」不支持参数名「${key}」`)
    }
    slots[idx] = entry.expr
  }

  if (tableOptionEntries.length > 0 && slots[2] === undefined) {
    slots[2] = { kind: 'object', entries: tableOptionEntries }
  }
  if (chartOptionEntries.length > 0) {
    const optIdx = componentName === 'Chart' ? 3 : 2
    if (slots[optIdx] === undefined) {
      slots[optIdx] = { kind: 'object', entries: chartOptionEntries }
    }
  }
  if (diagramSpecEntries.length > 0 && slots[0] === undefined) {
    slots[0] = { kind: 'object', entries: diagramSpecEntries }
  }

  const out: Expr[] = []
  for (let i = 0; i < slots.length; i++) {
    out.push(slots[i] ?? { kind: 'lit', value: null })
  }
  return out
}

const COMPONENT_ALIASES: Readonly<Record<string, { name: ComponentName; injectArgs?: Expr[] }>> = {
  BarChart: { name: 'Chart', injectArgs: [{ kind: 'lit', value: 'bar' }] },
  HBarChart: { name: 'Chart', injectArgs: [{ kind: 'lit', value: 'hbar' }] },
  LineChart: { name: 'Chart', injectArgs: [{ kind: 'lit', value: 'line' }] },
  AreaChart: { name: 'Chart', injectArgs: [{ kind: 'lit', value: 'area' }] },
  PieChart: { name: 'Chart', injectArgs: [{ kind: 'lit', value: 'pie' }] },
  DonutChart: { name: 'Chart', injectArgs: [{ kind: 'lit', value: 'donut' }] },
  KeyValue: { name: 'KV' },
  Metric: { name: 'Stat' },
  KPI: { name: 'Stat' },
  Alert: { name: 'Callout' },
  Note: { name: 'Callout' },
  Graph: { name: 'Diagram' },
  Stack: { name: 'Col' }
}

function evalComponent(rawName: string, rawArgs: Expr[], ctx: EvalCtx): InlineUiNode | null {
  const alias = Object.hasOwn(COMPONENT_ALIASES, rawName) ? COMPONENT_ALIASES[rawName] : null
  const resolvedName = alias ? alias.name : rawName
  if (!COMPONENT_SET.has(resolvedName)) return null
  const name = resolvedName as ComponentName
  const args = alias?.injectArgs ? [...alias.injectArgs, ...rawArgs] : rawArgs
  const { program, vars } = ctx
  const arg = (i: number): unknown => evalArg(args, i, ctx)
  switch (name) {
    case 'Col': case 'Row':
      return brand({ type: name === 'Col' ? 'col' : 'row', children: nodeChildren(arg(0)) })
    case 'Grid': {
      const columns = numberOrNull(arg(1))
      return brand({ type: 'grid', children: nodeChildren(arg(0)), columns: columns === null ? 2 : Math.min(4, Math.max(1, Math.trunc(columns))) })
    }
    case 'Card': {
      const title = args.length > 1 ? arg(1) : null
      const rawTone = args.length > 2 ? arg(2) : null
      const normalizedTone = rawTone === 'soft' ? 'muted' : rawTone
      const tone = enumOr(normalizedTone, ['default', 'muted', 'flat'] as const, 'default')
      return brand({
        type: 'card',
        children: nodeChildren(arg(0)),
        title: optionalText(title),
        ...(tone !== 'default' ? { tone } : {})
      })
    }
    case 'Collapsible':
      return brand({ type: 'collapsible', title: text(arg(0)), children: nodeChildren(arg(1)), defaultOpen: arg(2) === true })
    case 'Tabs': {
      const list = arg(0)
      if (!Array.isArray(list)) return null
      const tabs = list.slice(0, MAX_TABS).filter(isRecord).map(tab => ({
        label: text(tab.label ?? tab.title ?? null),
        children: nodeChildren(tab.content ?? tab.body ?? tab.children ?? null)
      }))
      if (tabs.length === 0) return null
      const numberVar = boundVariable(args[1], program, 'number')
      const stringVar = numberVar === null ? boundVariable(args[1], program, 'string') : null
      let binding: InlineUiBinding | null = null
      let active: number | null = null
      if (numberVar !== null) {
        binding = { variable: numberVar, kind: 'number' }
        const value = vars[numberVar]
        active = typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < tabs.length ? value : 0
      } else if (stringVar !== null) {
        binding = { variable: stringVar, kind: 'string' }
        const index = tabs.findIndex(tab => tab.label === vars[stringVar])
        active = index >= 0 ? index : 0
      }
      return brand({ type: 'tabs', tabs, binding, active })
    }
    case 'Text':
      return brand({ type: 'text', text: text(arg(0)), style: enumOr(arg(1), ['title', 'body', 'muted', 'strong'] as const, 'body') })
    case 'Callout':
      return brand({ type: 'callout', text: text(arg(0)), tone: enumOr(arg(1), TONES, 'info'), title: optionalText(arg(2)) })
    case 'Code': {
      const code = arg(0)
      const language = arg(1)
      return brand({
        type: 'code',
        code: typeof code === 'string' ? truncTo(code, MAX_CODE_CHARS) : text(code),
        language: typeof language === 'string' && /^[A-Za-z0-9_+#-]{1,20}$/.test(language) ? language : null
      })
    }
    case 'List': {
      const items = arg(0)
      if (!Array.isArray(items)) return null
      return brand({ type: 'list', items: items.slice(0, MAX_TABLE_ROWS).map(text), ordered: arg(1) === true })
    }
    case 'KV': {
      const items = kvItems(arg(0))
      return items === null ? null : brand({ type: 'kv', items })
    }
    case 'Badge':
      return brand({ type: 'badge', text: text(arg(0)), tone: enumOr(arg(1), TONES, 'neutral') })
    case 'Divider':
      return brand({ type: 'divider' })
    case 'Stat': {
      const size = enumOr(args.length > 4 ? arg(4) : null, ['default', 'lg', 'hero'] as const, 'default')
      return brand({
        type: 'stat',
        label: text(arg(0)),
        value: text(arg(1)),
        tone: enumOr(arg(2), TONES, 'neutral'),
        hint: optionalText(arg(3)),
        ...(size !== 'default' ? { size } : {})
      })
    }
    case 'Progress': {
      const value = numberOrNull(arg(1))
      const maxArg = numberOrNull(arg(2))
      const max = maxArg !== null && maxArg > 0 ? maxArg : 100
      return brand({
        type: 'progress',
        label: optionalText(arg(0)),
        value,
        max,
        display: value === null ? '—' : (max === 100 ? `${formatNumber(value)}%` : `${formatNumber(value)} / ${formatNumber(max)}`),
        tone: enumOr(arg(3), TONES, 'info')
      })
    }
    case 'Table': {
      const headers = arg(0)
      const rawRows = arg(1)
      if (!Array.isArray(headers) || !Array.isArray(rawRows)) return null
      const head = headers.slice(0, MAX_TABLE_COLS).map(text)
      const optArg = args.length > 2 ? arg(2) : null
      const opts = isRecord(optArg) ? optArg : null
      const rawHighlight = opts ? numberOrNull(opts.highlight) : numberOrNull(optArg)
      const filterText = opts && typeof opts.filter === 'string' ? opts.filter.trim().toLowerCase() : ''
      const sortable = opts && opts.sortable === false ? false : true

      const slicedRows = rawRows.slice(0, MAX_TABLE_ROWS)
      const parsedRows = slicedRows.map(row =>
        Array.isArray(row) ? row.slice(0, MAX_TABLE_COLS).map(parseTableCell) : []
      )
      const indexed = parsedRows.map((cells, origIndex) => ({
        origIndex,
        plain: cells.map(c => c.plain),
        rich: cells.map(c => c.rich)
      }))
      const visible = filterText
        ? indexed.filter(entry =>
            entry.plain.some(cell => cell.toLowerCase().includes(filterText)) ||
            entry.rich.some(cell =>
              (cell?.badge && cell.badge.toLowerCase().includes(filterText)) ||
              (cell?.delta && cell.delta.toLowerCase().includes(filterText))
            )
          )
        : indexed

      const highlightIndex =
        rawHighlight !== null && Number.isInteger(rawHighlight)
          ? visible.findIndex(entry => entry.origIndex === rawHighlight)
          : -1
      const hasRich = visible.some(entry => entry.rich.some(cell => cell !== null))

      return brand({
        type: 'table',
        headers: head,
        rows: visible.map(entry => entry.plain),
        highlight: highlightIndex >= 0 ? highlightIndex : null,
        ...(hasRich ? { richCells: visible.map(entry => entry.rich) } : {}),
        ...(sortable === false ? { sortable: false } : {}),
        ...(filterText && parsedRows.length > 0 && visible.length === 0 ? { filteredEmpty: true } : {})
      })
    }
    case 'Bars': {
      const items = arg(0)
      if (!Array.isArray(items)) return null
      const unit = optionalText(args.length > 1 ? arg(1) : null)
      return brand({
        type: 'bars',
        items: items.slice(0, MAX_LIST_ITEMS).map(item => {
          const value = isRecord(item) ? numberOrNull(item.value) : null
          return {
            label: isRecord(item) ? text(item.label ?? null) : '—',
            value,
            display: value === null ? '—' : `${formatNumber(value)}${unit ?? ''}`
          }
        }),
        unit
      })
    }
    case 'Chart': {
      const kind = arg(0)
      const unit = optionalText(args.length > 2 ? arg(2) : null)
      if (kind === 'pie' || kind === 'donut') {
        const data = arg(1)
        if (!Array.isArray(data)) return null
        const items = data.slice(0, MAX_LIST_ITEMS).filter(isRecord).flatMap(item => {
          const value = numberOrNull(item.value)
          return value !== null && value >= 0
            ? [{ label: text(item.label ?? null), value, display: `${formatNumber(value)}${unit ?? ''}` }]
            : []
        })
        return items.length === 0 ? null : brand({ type: 'pie', items, donut: kind === 'donut', unit })
      }
      if (kind !== 'bar' && kind !== 'hbar' && kind !== 'line' && kind !== 'area') return null
      const data = chartSeries(arg(1))
      if (data === null) return null
      const options = args.length > 3 ? arg(3) : null
      const stacked = isRecord(options) && options.stacked === true
      return brand({
        type: 'chart',
        kind,
        labels: data.labels,
        series: data.series,
        unit,
        ...(stacked ? { stacked: true } : {})
      })
    }
    case 'Plot':
      return evalPlotComponent(args, ctx)
    case 'Architecture': {
      const layers = architectureLayers(arg(0))
      if (layers === null || layers.length === 0) return null
      return brand({ type: 'architecture', layers, current: currentStep(args[1], ctx) })
    }
    case 'Diagram':
      return evalDiagramComponent(args, ctx)
    case 'Flow': {
      const items = flowItems(arg(0))
      if (items === null) return null
      return brand({ type: 'flow', items, current: currentStep(args[1], ctx), direction: enumOr(arg(2), ['row', 'col'] as const, 'row') })
    }
    case 'Steps': {
      const steps = flowItems(arg(0))
      return steps === null ? null : brand({ type: 'steps', steps, current: currentStep(args[1], ctx) })
    }
    case 'Walkthrough': {
      const phases = walkPhases(arg(0))
      return phases === null || phases.length === 0 ? null : brand({ type: 'walkthrough', phases, current: currentStep(args[1], ctx) })
    }
    case 'Flashcard':
      return brand({ type: 'flashcard', front: text(arg(0)), back: text(arg(1)) })
    case 'Quiz':
      return evalQuizComponent(args, ctx)
    case 'Svg':
      return evalSvgComponent(args, ctx)
    case 'CodeTrace':
      return evalCodeTraceComponent(args, ctx)
    case 'Compare':
      return evalCompareComponent(args, ctx)
    case 'Slider': {
      const variable = boundVariable(args[0], program, 'number')
      const minN = numberOrNull(arg(2))
      const maxN = numberOrNull(arg(3))
      const stepArg = args.length > 4 ? arg(4) : null
      const stepN = stepArg === null ? 1 : (numberOrNull(stepArg) ?? NaN)
      const valid =
        variable !== null &&
        minN !== null && maxN !== null && minN < maxN &&
        Number.isFinite(stepN) && stepN > 0 &&
        (maxN - minN) / stepN <= MAX_SLIDER_STEPS
      const rawValue = variable !== null ? vars[variable] : null
      const value = typeof rawValue === 'number' && minN !== null && maxN !== null
        ? Math.min(maxN, Math.max(minN, rawValue))
        : null
      return brand({
        type: 'slider',
        variable: variable ?? '',
        label: args.length > 1 ? text(arg(1)) : null,
        min: minN, max: maxN,
        step: Number.isFinite(stepN) && stepN > 0 ? stepN : 1,
        unit: optionalText(args.length > 5 ? arg(5) : null),
        value, valid
      })
    }
    case 'Choice': case 'Select': {
      const variable = boundVariable(args[0], program, 'string')
      const options = arg(1)
      return brand({
        type: name === 'Choice' ? 'choice' : 'select',
        variable: variable ?? '',
        options: Array.isArray(options)
          ? options.filter((o): o is string => typeof o === 'string').map(trunc).slice(0, name === 'Choice' ? MAX_LIST_ITEMS : MAX_ARRAY_ITEMS)
          : [],
        label: args.length > 2 ? text(arg(2)) : null,
        value: variable !== null ? (vars[variable] as string | undefined) ?? null : null
      })
    }
    case 'Switch': {
      const variable = boundVariable(args[0], program, 'boolean')
      const value = variable !== null ? vars[variable] : undefined
      return brand({ type: 'switch', variable: variable ?? '', label: text(arg(1)), value: typeof value === 'boolean' ? value : null })
    }
    case 'Input': {
      const variable = boundVariable(args[0], program, 'string')
      const value = variable !== null ? vars[variable] : undefined
      return brand({
        type: 'input',
        variable: variable ?? '',
        label: text(arg(1)),
        placeholder: optionalText(arg(2)),
        value: typeof value === 'string' ? value : null
      })
    }
    case 'Button': {
      const actions = buttonActions(args[1], program)
      const ask = actions.find((a): a is Extract<InlineUiAction, { kind: 'ask' }> => a.kind === 'ask')
      let preview: string | null = null
      if (ask) {
        const prompt = evalExpr(ask.prompt, ctx)
        preview = isPrimitiveOrNull(prompt) && prompt !== null ? text(prompt) : null
      }
      return brand({
        type: 'button',
        label: text(arg(0)),
        actions,
        preview,
        variant: enumOr(arg(2), ['primary', 'secondary'] as const, 'primary')
      })
    }
    default: {
      const exhaustive: never = name
      return exhaustive
    }
  }
}

/* ---------- 对外入口 ---------- */

export function initialInlineUiVars(program: InlineUiProgram): InlineUiVars {
  return { ...Object.fromEntries(program.declarations) }
}

/** 恢复时只采纳声明过且类型一致的变量，其余回退到初始值 */
export function adoptInlineUiVars(program: InlineUiProgram, stored: unknown): InlineUiVars {
  const vars = initialInlineUiVars(program) as Record<string, InlineUiPrimitive>
  if (typeof stored !== 'object' || stored === null) return vars
  for (const [name, initial] of program.declarations) {
    const candidate = (stored as Record<string, unknown>)[name]
    if ((typeof candidate === 'number' || typeof candidate === 'string' || typeof candidate === 'boolean') && typeof candidate === typeof initial) {
      vars[name] = candidate
    }
  }
  return vars
}

/** 子节点所在的容器类型；遍历与剪枝共用 */
export function inlineUiChildren(node: InlineUiNode): InlineUiNode[] {
  switch (node.type) {
    case 'col': case 'row': case 'grid': case 'card': case 'collapsible':
      return node.children
    case 'tabs':
      return node.tabs.flatMap(tab => tab.children)
    default:
      return []
  }
}

/** 超过 150 个节点的树剪掉后续部分；因为 memo 会共享节点，只能在物化时计数 */
function pruneNodes(root: InlineUiNode): InlineUiNode {
  let count = 0
  const visitList = (nodes: InlineUiNode[]): InlineUiNode[] => {
    const out: InlineUiNode[] = []
    for (const child of nodes) {
      const pruned = visit(child)
      if (pruned) out.push(pruned)
    }
    return out
  }
  const visit = (node: InlineUiNode): InlineUiNode | null => {
    if (count >= MAX_NODES) return null
    count += 1
    switch (node.type) {
      case 'col': case 'row': case 'grid': case 'card': case 'collapsible':
        return brand({ ...node, children: visitList(node.children) })
      case 'tabs':
        return brand({ ...node, tabs: node.tabs.map(tab => ({ label: tab.label, children: visitList(tab.children) })) })
      default:
        return node
    }
  }
  return visit(root) ?? root
}

export function renderInlineUi(program: InlineUiProgram, vars: InlineUiVars): InlineUiNode | null {
  const root = evalRef('root', createCtx(program, vars))
  if (!isNode(root)) return null
  return pruneNodes(root)
}

const TEMPLATE_CALL_NAMES = new Set(['Each', 'Filter', 'Sum', 'Avg'])

/**
 * 遍历从 root 可达的表达式，找出未定义的标识符或 $变量。
 * 流式阶段允许半截前向引用渐进显现；回复落定后的编译校验调用此函数拦截残缺脚本。
 */
export function findUnresolvedInlineUiRefs(program: InlineUiProgram): string[] {
  const root = program.definitions.get('root')
  if (!root) return ['root']
  const missing = new Set<string>()
  const visitedDefs = new Set<string>(['root'])

  const walk = (expr: Expr, inTemplate: boolean): void => {
    switch (expr.kind) {
      case 'lit':
        return
      case 'var':
        if (!program.declarations.has(expr.name)) missing.add(`$${expr.name}`)
        return
      case 'ref':
        if (inTemplate && (expr.name === 'item' || expr.name === 'index')) return
        if (!program.definitions.has(expr.name)) {
          missing.add(expr.name)
          return
        }
        if (!visitedDefs.has(expr.name)) {
          visitedDefs.add(expr.name)
          walk(program.definitions.get(expr.name)!, false)
        }
        return
      case 'get':
        walk(expr.target, inTemplate)
        return
      case 'index':
        walk(expr.target, inTemplate)
        walk(expr.index, inTemplate)
        return
      case 'unary':
        walk(expr.arg, inTemplate)
        return
      case 'binary':
        walk(expr.left, inTemplate)
        walk(expr.right, inTemplate)
        return
      case 'cond':
        walk(expr.cond, inTemplate)
        walk(expr.then, inTemplate)
        walk(expr.otherwise, inTemplate)
        return
      case 'array':
        for (const item of expr.items) walk(item, inTemplate)
        return
      case 'object':
        for (const entry of expr.entries) walk(entry.value, inTemplate)
        return
      case 'component':
        for (const arg of expr.args) walk(arg, inTemplate)
        return
      case 'call': {
        const bindsTemplate = TEMPLATE_CALL_NAMES.has(expr.name)
        expr.args.forEach((arg, idx) => walk(arg, inTemplate || (bindsTemplate && idx === 1)))
        return
      }
    }
  }

  walk(root, false)
  return [...missing]
}

/**
 * 点击时才调用：按顺序把动作求值成新的变量表与可选追问。
 * 后一个 @Set 看到前一个 @Set 的结果；类型不符的单个动作被跳过；
 * 没有任何动作生效时返回 null。
 */
export function runInlineUiActions(
  actions: readonly InlineUiAction[],
  program: InlineUiProgram,
  vars: InlineUiVars
): InlineUiActionOutcome | null {
  let current: InlineUiVars = vars
  let ask: InlineUiAsk | null = null
  let applied = false
  for (const action of actions) {
    const ctx = createCtx(program, current)
    if (action.kind === 'reset') {
      current = initialInlineUiVars(program)
      applied = true
      continue
    }
    if (action.kind === 'set') {
      const declared = program.declarations.get(action.variable)
      const value = evalExpr(action.value, ctx)
      if (declared === undefined || !isPrimitiveOrNull(value) || value === null || typeof value !== typeof declared) continue
      current = { ...current, [action.variable]: value }
      applied = true
      continue
    }
    const label = evalExpr(action.label, ctx)
    const prompt = evalExpr(action.prompt, ctx)
    if (!isPrimitiveOrNull(label) || label === null || !isPrimitiveOrNull(prompt) || prompt === null) continue
    ask = {
      label: text(label).slice(0, ASK_LABEL_CHARS),
      prompt: text(prompt).slice(0, ASK_PROMPT_CHARS)
    }
    applied = true
  }
  return applied ? { vars: current, ask } : null
}
