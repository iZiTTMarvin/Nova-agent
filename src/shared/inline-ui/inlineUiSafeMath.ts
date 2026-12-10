/**
 * Plot 组件用的纯安全数学表达式解析与求值（零 eval / 零 Function）。
 * 支持常量（pi, e）、自变量 x、已声明数值变量 $name、四则/幂运算、括号及白名单数学函数。
 */

const MAX_TOKENS = 256
const MAX_AST_DEPTH = 32

export type SafeMathAst =
  | { kind: 'num'; value: number }
  | { kind: 'x' }
  | { kind: 'var'; name: string }
  | { kind: 'neg'; arg: SafeMathAst }
  | { kind: 'bin'; op: '+' | '-' | '*' | '/' | '%' | '^'; left: SafeMathAst; right: SafeMathAst }
  | { kind: 'call'; fn: string; args: SafeMathAst[] }

const CONSTANTS: Readonly<Record<string, number>> = {
  pi: Math.PI,
  PI: Math.PI,
  e: Math.E,
  E: Math.E
}

const FUNCTIONS: Readonly<Record<string, (...args: number[]) => number>> = {
  sin: x => Math.sin(x),
  cos: x => Math.cos(x),
  tan: x => Math.tan(x),
  asin: x => Math.asin(x),
  acos: x => Math.acos(x),
  atan: x => Math.atan(x),
  sinh: x => Math.sinh(x),
  cosh: x => Math.cosh(x),
  tanh: x => Math.tanh(x),
  sqrt: x => Math.sqrt(x),
  cbrt: x => Math.cbrt(x),
  abs: x => Math.abs(x),
  exp: x => Math.exp(x),
  ln: x => Math.log(x),
  log: x => Math.log(x),
  log10: x => Math.log10(x),
  log2: x => Math.log2(x),
  floor: x => Math.floor(x),
  ceil: x => Math.ceil(x),
  round: x => Math.round(x),
  sign: x => Math.sign(x),
  pow: (x, y) => x ** y,
  min: (...xs) => (xs.length > 0 ? Math.min(...xs) : NaN),
  max: (...xs) => (xs.length > 0 ? Math.max(...xs) : NaN),
  clamp: (x, lo, hi) => Math.min(hi, Math.max(lo, x))
}

type Tok =
  | { t: 'num'; v: number }
  | { t: 'id'; v: string }
  | { t: 'var'; v: string }
  | { t: 'op'; v: string }

const NUM_RE = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y
const ID_RE = /[A-Za-z_][A-Za-z0-9_]*/y

function tokenizeMath(source: string): Tok[] | null {
  const tokens: Tok[] = []
  let i = 0
  while (i < source.length) {
    if (tokens.length >= MAX_TOKENS) return null
    const ch = source[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1
      continue
    }
    if (ch === '$') {
      ID_RE.lastIndex = i + 1
      const m = ID_RE.exec(source)
      if (!m) return null
      tokens.push({ t: 'var', v: m[0] })
      i = ID_RE.lastIndex
      continue
    }
    NUM_RE.lastIndex = i
    const n = NUM_RE.exec(source)
    if (n) {
      const value = Number(n[0])
      if (!Number.isFinite(value)) return null
      tokens.push({ t: 'num', v: value })
      i = NUM_RE.lastIndex
      continue
    }
    ID_RE.lastIndex = i
    const id = ID_RE.exec(source)
    if (id) {
      tokens.push({ t: 'id', v: id[0] })
      i = ID_RE.lastIndex
      continue
    }
    if ('+-*/%^(),'.includes(ch)) {
      tokens.push({ t: 'op', v: ch })
      i += 1
      continue
    }
    return null
  }
  return tokens
}

class SafeMathParser {
  private pos = 0
  private depth = 0
  constructor(private readonly tokens: readonly Tok[]) {}

  parse(): SafeMathAst | null {
    if (this.tokens.length === 0) return null
    const ast = this.additive()
    return this.pos === this.tokens.length ? ast : null
  }

  private enter(): void {
    this.depth += 1
    if (this.depth > MAX_AST_DEPTH) throw new Error('depth')
  }

  private peek(): Tok | undefined {
    return this.tokens[this.pos]
  }

  private op(v: string): boolean {
    const tok = this.peek()
    if (tok?.t === 'op' && tok.v === v) {
      this.pos += 1
      return true
    }
    return false
  }

  private expectOp(v: string): void {
    if (!this.op(v)) throw new Error('syntax')
  }

  private additive(): SafeMathAst {
    this.enter()
    try {
      let left = this.multiplicative()
      for (;;) {
        if (this.op('+')) left = { kind: 'bin', op: '+', left, right: this.multiplicative() }
        else if (this.op('-')) left = { kind: 'bin', op: '-', left, right: this.multiplicative() }
        else return left
      }
    } finally {
      this.depth -= 1
    }
  }

  private multiplicative(): SafeMathAst {
    let left = this.unary()
    for (;;) {
      if (this.op('*')) left = { kind: 'bin', op: '*', left, right: this.unary() }
      else if (this.op('/')) left = { kind: 'bin', op: '/', left, right: this.unary() }
      else if (this.op('%')) left = { kind: 'bin', op: '%', left, right: this.unary() }
      else return left
    }
  }

  private unary(): SafeMathAst {
    this.enter()
    try {
      if (this.op('+')) return this.unary()
      if (this.op('-')) return { kind: 'neg', arg: this.unary() }
      return this.power()
    } finally {
      this.depth -= 1
    }
  }

  private power(): SafeMathAst {
    const base = this.primary()
    if (this.op('^')) return { kind: 'bin', op: '^', left: base, right: this.unary() }
    return base
  }

  private primary(): SafeMathAst {
    const tok = this.peek()
    if (!tok) throw new Error('eof')
    if (tok.t === 'num') {
      this.pos += 1
      return { kind: 'num', value: tok.v }
    }
    if (tok.t === 'var') {
      this.pos += 1
      return { kind: 'var', name: tok.v }
    }
    if (tok.t === 'id') {
      this.pos += 1
      if (this.op('(')) {
        const fn = tok.v.toLowerCase()
        if (!Object.hasOwn(FUNCTIONS, fn)) throw new Error('unknown-fn')
        const args: SafeMathAst[] = []
        if (!this.op(')')) {
          for (;;) {
            args.push(this.additive())
            if (this.op(')')) break
            this.expectOp(',')
            if (args.length >= 4) throw new Error('args')
          }
        }
        return { kind: 'call', fn, args }
      }
      if (tok.v === 'x') return { kind: 'x' }
      if (Object.hasOwn(CONSTANTS, tok.v)) return { kind: 'num', value: CONSTANTS[tok.v] }
      throw new Error('unknown-id')
    }
    if (this.op('(')) {
      const inner = this.additive()
      this.expectOp(')')
      return inner
    }
    throw new Error('unexpected')
  }
}

export function compileSafeMath(source: string): SafeMathAst | null {
  if (!source || source.length > 500) return null
  const tokens = tokenizeMath(source)
  if (!tokens) return null
  try {
    return new SafeMathParser(tokens).parse()
  } catch {
    return null
  }
}

export function evaluateSafeMath(
  ast: SafeMathAst,
  x: number,
  vars: Readonly<Record<string, unknown>>
): number | null {
  const result = evalAst(ast, x, vars)
  return typeof result === 'number' && Number.isFinite(result) ? result : null
}

function evalAst(ast: SafeMathAst, x: number, vars: Readonly<Record<string, unknown>>): number {
  switch (ast.kind) {
    case 'num':
      return ast.value
    case 'x':
      return x
    case 'var': {
      const v = Object.hasOwn(vars, ast.name) ? vars[ast.name] : undefined
      return typeof v === 'number' && Number.isFinite(v) ? v : NaN
    }
    case 'neg':
      return -evalAst(ast.arg, x, vars)
    case 'bin': {
      const left = evalAst(ast.left, x, vars)
      const right = evalAst(ast.right, x, vars)
      switch (ast.op) {
        case '+': return left + right
        case '-': return left - right
        case '*': return left * right
        case '/': return right === 0 ? NaN : left / right
        case '%': return right === 0 ? NaN : left % right
        case '^': return left ** right
      }
    }
    case 'call': {
      const fn = FUNCTIONS[ast.fn]
      if (!fn) return NaN
      const evaluated = ast.args.map(arg => evalAst(arg, x, vars))
      return evaluated.some(Number.isNaN) ? NaN : fn(...evaluated)
    }
  }
}
