import React from 'react'
import { InlineMathSpan } from '../chat/MathBlock'

const MAX_TOKENS = 400

function hasRichMarkup(text: string): boolean {
  return text.includes('`') || text.includes('**') || text.includes('$') || text.includes('\\(')
}

function findInlineCodeEnd(text: string, from: number): number {
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === '`') return i
    if (text[i] === '\n') return -1
  }
  return -1
}

function findBoldEnd(text: string, from: number): number {
  for (let i = from; i < text.length - 1; i += 1) {
    if (text[i] === '\n') return -1
    if (text[i] === '*' && text[i + 1] === '*') return i
  }
  return -1
}

function findDollarMathEnd(text: string, openIdx: number): number {
  const afterOpen = text[openIdx + 1]
  if (!afterOpen || afterOpen === '$' || /\s/.test(afterOpen)) return -1
  for (let i = openIdx + 1; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\n') return -1
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '$') {
      if (i === openIdx + 1) return -1
      const beforeClose = text[i - 1]
      const afterClose = text[i + 1] ?? ''
      if (/\s/.test(beforeClose)) return -1
      if (afterClose === '$' || /\d/.test(afterClose)) return -1
      return i
    }
  }
  return -1
}

function findParenMathEnd(text: string, from: number): number {
  for (let i = from; i < text.length - 1; i += 1) {
    if (text[i] === '\n') return -1
    if (text[i] === '\\' && text[i + 1] === ')') return i
  }
  return -1
}

function parseRichNodes(text: string, keyPrefix: string, depth = 0): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let buf = ''
  let i = 0
  let tokenCount = 0

  const flushBuf = (): void => {
    if (buf) {
      out.push(buf)
      buf = ''
    }
  }

  while (i < text.length) {
    if (tokenCount >= MAX_TOKENS) {
      buf += text.slice(i)
      break
    }

    const ch = text[i]
    if (ch === '`' && i + 1 < text.length) {
      const end = findInlineCodeEnd(text, i + 1)
      if (end > i + 1) {
        flushBuf()
        out.push(
          <code key={`${keyPrefix}-c-${tokenCount++}`} className="inline-ui__inline-code">
            {text.slice(i + 1, end)}
          </code>
        )
        i = end + 1
        continue
      }
    }

    if (depth < 2 && ch === '*' && text[i + 1] === '*') {
      const end = findBoldEnd(text, i + 2)
      if (end > i + 2) {
        flushBuf()
        const inner = text.slice(i + 2, end)
        out.push(
          <strong key={`${keyPrefix}-b-${tokenCount++}`}>
            {hasRichMarkup(inner) ? parseRichNodes(inner, `${keyPrefix}-b-${tokenCount}`, depth + 1) : inner}
          </strong>
        )
        i = end + 2
        continue
      }
    }

    if (ch === '\\' && text[i + 1] === '(') {
      const end = findParenMathEnd(text, i + 2)
      if (end > i + 2) {
        flushBuf()
        out.push(
          <InlineMathSpan
            key={`${keyPrefix}-m-${tokenCount++}`}
            source={text.slice(i + 2, end).trim()}
            display={false}
          />
        )
        i = end + 2
        continue
      }
    }

    if (ch === '$' && (i === 0 || text[i - 1] !== '\\')) {
      const end = findDollarMathEnd(text, i)
      if (end > i + 1) {
        flushBuf()
        out.push(
          <InlineMathSpan
            key={`${keyPrefix}-d-${tokenCount++}`}
            source={text.slice(i + 1, end)}
            display={false}
          />
        )
        i = end + 1
        continue
      }
    }

    buf += ch
    i += 1
  }

  flushBuf()
  return out
}

/** 行内轻量富文本：快速直通纯文本，按需渲染行内代码、加粗与 KaTeX 公式。 */
export function renderRichText(text: string): React.ReactNode {
  if (!text || !hasRichMarkup(text)) return text
  const nodes = parseRichNodes(text, 'rt')
  if (nodes.length === 1 && typeof nodes[0] === 'string') return nodes[0]
  return <>{nodes}</>
}
