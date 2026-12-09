/**
 * incrementalMarkdown 单元测试
 */
import { describe, expect, it } from 'vitest'
import {
  advanceIncrementalMarkdownBoundary,
  findOpenFenceStart
} from '../../../src/renderer/features/chat/incrementalMarkdown'

describe('incrementalMarkdown', () => {
  it('未闭合 fence 时不把 fence 内内容封口', () => {
    const content = '# Title\n\n```ts\nconst x = 1\n'
    const boundary = advanceIncrementalMarkdownBoundary(content, false, 0)
    expect(findOpenFenceStart(content)).toBeGreaterThanOrEqual(0)
    expect(content.slice(boundary.sealedEndOffset)).toContain('```ts')
    expect(content.slice(0, boundary.sealedEndOffset)).not.toContain('```ts')
  })

  it('空行边界后封口 prefix，tail 只含未完成块', () => {
    const content = '第一段文字。\n\n第二段还在写'
    const boundary = advanceIncrementalMarkdownBoundary(content, false, 0)
    expect(boundary.sealedEndOffset).toBeGreaterThan(0)
    expect(content.slice(0, boundary.sealedEndOffset)).toContain('第一段')
    expect(content.slice(boundary.sealedEndOffset)).toContain('第二段')
  })

  it('isFinal 时全部封口', () => {
    const content = 'a\n\nb\n\nc'
    const boundary = advanceIncrementalMarkdownBoundary(content, true, 0)
    expect(content.slice(boundary.sealedEndOffset)).toBe('')
    expect(boundary.sealedEndOffset).toBe(content.length)
  })

  it('100k 流式增长时每步 tail 长度不随全文线性上升', () => {
    const paragraph = '这是一段用于压力测试的 Markdown 正文。\n\n'
    let content = ''
    let sealedEnd = 0
    const reparseSamples: number[] = []

    while (content.length < 100_000) {
      content += paragraph
      const boundary = advanceIncrementalMarkdownBoundary(content, false, sealedEnd)
      sealedEnd = boundary.sealedEndOffset
      reparseSamples.push(content.length - sealedEnd)
    }

    const mid = Math.floor(reparseSamples.length / 2)
    const late = reparseSamples.slice(mid)
    const lateMax = Math.max(...late)
    expect(content.length).toBeGreaterThanOrEqual(100_000)
    expect(lateMax).toBeLessThan(content.length * 0.15)
    expect(lateMax).toBeLessThan(20_000)
  })

  it('sealedEnd 只前进不回退', () => {
    const a = 'AAA\n\nBBB'
    const s1 = advanceIncrementalMarkdownBoundary(a, false, 0)
    const s2 = advanceIncrementalMarkdownBoundary(a + ' 继续', false, s1.sealedEndOffset)
    expect(s2.sealedEndOffset).toBeGreaterThanOrEqual(s1.sealedEndOffset)
  })

  it('长未闭合 fence 流式时 scannedBytes 近似总输入（不平方）', () => {
    const prefix = 'intro\n\n```ts\n'
    let content = prefix
    let sealedEnd = 0
    let prevLen = 0
    let openFence = -1
    let totalScanned = 0

    while (content.length < 100_000) {
      content += 'const line = 1\n'
      const boundary = advanceIncrementalMarkdownBoundary(content, false, sealedEnd, prevLen, openFence)
      sealedEnd = boundary.sealedEndOffset
      prevLen = content.length
      openFence = boundary.openFenceStart
      totalScanned += boundary.scannedBytes
    }

    expect(content.length).toBeGreaterThanOrEqual(100_000)
    expect(openFence).toBeGreaterThanOrEqual(0)
    expect(totalScanned).toBeLessThan(content.length * 2.5)
    expect(totalScanned).toBeGreaterThan(content.length * 0.5)
  })

  it('闭合 fence 内部的空行不构成封口边界（多段代码不被切断）', () => {
    const content = [
      '前文。',
      '',
      '```typescript',
      'const a = 1',
      '',
      'const b = 2',
      '```',
      '',
      '后文。'
    ].join('\n')
    const boundary = advanceIncrementalMarkdownBoundary(content, false, 0)
    expect(boundary.sealedEndOffset).toBe(content.indexOf('后文。'))
    const sealed = content.slice(0, boundary.sealedEndOffset)
    expect(sealed).toContain('const a = 1')
    expect(sealed).toContain('const b = 2')
  })

  it('流式推进时含空行的闭合 fence 不会中途封口出残段', () => {
    const frames = [
      '前文。\n\n```typescript\nconst a = 1\n',
      '前文。\n\n```typescript\nconst a = 1\n\nconst b = 2\n',
      '前文。\n\n```typescript\nconst a = 1\n\nconst b = 2\n```\n',
      '前文。\n\n```typescript\nconst a = 1\n\nconst b = 2\n```\n\n后文。'
    ]
    const parts: string[] = []
    let sealedEnd = 0
    for (const frame of frames) {
      const boundary = advanceIncrementalMarkdownBoundary(frame, false, sealedEnd)
      if (boundary.sealedEndOffset > sealedEnd) {
        parts.push(frame.slice(sealedEnd, boundary.sealedEndOffset))
        sealedEnd = boundary.sealedEndOffset
      }
      if (frame.includes('```') && !frame.includes('```typescript\nconst a = 1\n\nconst b = 2\n```')) {
        expect(boundary.sealedEndOffset).toBeLessThanOrEqual(frame.indexOf('```typescript'))
      }
    }
    expect(parts.some(p => p.includes('const a = 1') && !p.includes('```'))).toBe(false)
    expect(parts[parts.length - 1]).toContain('const b = 2')
  })

  it('长流式段落与代码块混合推进不重扫已封口前缀', () => {
    const paragraph = '一段已封口的 Markdown 内容。\n\n'
    let content = ''
    let sealedEnd = 0
    let prevLen = 0
    let openFence = -1
    let boundaryScanned = 0

    for (let i = 0; i < 120; i++) {
      content += i === 60 ? '```ts\nconst x = 1\n\nconst y = 2\n```\n\n' : paragraph
      const isFinal = i === 119
      const boundary = advanceIncrementalMarkdownBoundary(content, isFinal, sealedEnd, prevLen, openFence)
      sealedEnd = boundary.sealedEndOffset
      prevLen = content.length
      openFence = boundary.openFenceStart
      boundaryScanned += boundary.scannedBytes
    }

    expect(sealedEnd).toBe(content.length)
    expect(boundaryScanned).toBeLessThan(content.length * 2.5)
  })
})
