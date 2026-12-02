import { describe, it, expect } from 'vitest'
import { performance } from 'node:perf_hooks'
import { lineDiff, renderLineDiff, computeFirstChangedLine, generateUnifiedPatch, extractSnippet } from '../../../../src/runtime/tools/editDiff'
import type { ResolvedEdit } from '../../../../src/runtime/tools/editTool'

describe('editDiff', () => {
  describe('lineDiff', () => {
    it('无变更时全部为空格', () => {
      const diff = lineDiff('a\nb\nc', 'a\nb\nc')
      expect(diff.every(d => d.op === ' ')).toBe(true)
    })

    it('检测添加行', () => {
      const diff = lineDiff('a\nc', 'a\nb\nc')
      const added = diff.filter(d => d.op === '+')
      expect(added).toHaveLength(1)
      expect(added[0].line).toBe('b')
    })

    it('检测删除行', () => {
      const diff = lineDiff('a\nb\nc', 'a\nc')
      const removed = diff.filter(d => d.op === '-')
      expect(removed).toHaveLength(1)
      expect(removed[0].line).toBe('b')
    })

    it('检测修改行', () => {
      const diff = lineDiff('a\nb\nc', 'a\nB\nc')
      const removed = diff.filter(d => d.op === '-')
      const added = diff.filter(d => d.op === '+')
      expect(removed).toHaveLength(1)
      expect(added).toHaveLength(1)
    })
  })

  describe('renderLineDiff', () => {
    it('输出 git diff 风格', () => {
      const diff = lineDiff('a\nb', 'a\nc')
      const rendered = renderLineDiff(diff)
      expect(rendered).toContain(' a')
      expect(rendered).toContain('-b')
      expect(rendered).toContain('+c')
    })
  })

  describe('computeFirstChangedLine', () => {
    it('第一行变更返回 1', () => {
      expect(computeFirstChangedLine('a', 'b')).toBe(1)
    })

    it('第三行变更返回 3', () => {
      expect(computeFirstChangedLine('a\nb\nc', 'a\nb\nd')).toBe(3)
    })

    it('无变更返回 1', () => {
      expect(computeFirstChangedLine('a\nb', 'a\nb')).toBe(1)
    })
  })

  describe('generateUnifiedPatch', () => {
    it('生成标准 unified diff header', () => {
      const patch = generateUnifiedPatch('test.ts', lineDiff('a\nb\nc', 'a\nB\nc'))
      expect(patch).toContain('--- a/test.ts')
      expect(patch).toContain('+++ b/test.ts')
      expect(patch).toContain('@@')
    })

    it('无变更返回空字符串', () => {
      const patch = generateUnifiedPatch('test.ts', lineDiff('a\nb', 'a\nb'))
      expect(patch).toBe('')
    })
  })

  describe('extractSnippet', () => {
    it('提取编辑点周围行', () => {
      const newContent = 'line1\nline2\nline3\nLINE4\nline5\nline6\nline7'
      const resolved: ResolvedEdit[] = [{
        index: 0,
        originalOldText: 'line4',
        actualOldText: 'line4',
        actualNewText: 'LINE4',
        startOffset: 18,
      }]
      const snippet = extractSnippet(newContent, resolved, 2)
      expect(snippet).toContain('line2')
      expect(snippet).toContain('LINE4')
      expect(snippet).toContain('line6')
    })
  })

  describe('大文件与多 hunk', () => {
    // 按 unified patch 的 hunk 头把补丁打回原文，验证行号与计数自洽。
    function applyPatch(patch: string, original: string): string {
      const lines = original.split('\n')
      const hunks = patch.split('\n').filter(l => l.startsWith('@@'))
      const bodies = patch.split(/^@@.*@@$/m).slice(1)
      const out: string[] = []
      let cursor = 0
      hunks.forEach((header, index) => {
        const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(header)
        if (!match) throw new Error(`无法解析 hunk 头: ${header}`)
        const oldStart = Number(match[1]) - 1
        const oldCount = Number(match[2])
        while (cursor < oldStart) out.push(lines[cursor++])
        const body = bodies[index].replace(/^\n/, '').split('\n')
        let consumed = 0
        for (const row of body) {
          if (row.startsWith(' ')) { out.push(lines[cursor++]); consumed++ }
          else if (row.startsWith('-')) {
            expect(lines[cursor]).toBe(row.slice(1))
            cursor++
            consumed++
          } else if (row.startsWith('+')) { out.push(row.slice(1)) }
        }
        expect(consumed).toBe(oldCount)
      })
      while (cursor < lines.length) out.push(lines[cursor++])
      return out.join('\n')
    }

    function makeFile(lines: number): string {
      return Array.from({ length: lines }, (_, i) => `const value${i} = compute(${i}, 'item-${i}');`).join('\n')
    }

    it('4000 行只改一行：只产出该行增删，patch 可打回原文', () => {
      const original = makeFile(4000)
      const edited = original.replace("compute(250, 'item-250')", "compute(250, 'item-250-changed')")
      const diff = lineDiff(original, edited)

      expect(diff.filter(d => d.op === '-')).toHaveLength(1)
      expect(diff.filter(d => d.op === '+')).toHaveLength(1)
      expect(diff.filter(d => d.op === ' ')).toHaveLength(3999)
      expect(applyPatch(generateUnifiedPatch('big.ts', diff), original)).toBe(edited)
    })

    it('12000 行只改一行：耗时不随行数平方增长', () => {
      const original = makeFile(12000)
      const edited = original.replace("compute(6000, 'item-6000')", "compute(6000, 'item-6000-changed')")
      const started = performance.now()
      const diff = lineDiff(original, edited)
      const patch = generateUnifiedPatch('huge.ts', diff)
      const elapsed = performance.now() - started

      expect(diff.filter(d => d.op !== ' ')).toHaveLength(2)
      expect(applyPatch(patch, original)).toBe(edited)
      // 全量二维表实现在本机约 4.5s、堆增上 GB；这里只拦住平方级回退，留足机器差异余量。
      expect(elapsed).toBeLessThan(1000)
    })

    it('多处分散变更：每个 hunk 行号独立正确，补丁可打回原文', () => {
      const original = makeFile(300)
      const edited = original
        .replace("compute(0, 'item-0')", "compute(0, 'first')")
        .replace("compute(40, 'item-40')", "compute(40, 'middle')")
        .replace("compute(120, 'item-120')", "compute(120, 'another')")
        .replace("compute(299, 'item-299')", "compute(299, 'last')")
      const diff = lineDiff(original, edited)
      const patch = generateUnifiedPatch('scattered.ts', diff)
      expect(patch.split('\n').filter(l => l.startsWith('@@'))).toHaveLength(4)
      expect(applyPatch(patch, original)).toBe(edited)
    })

    it('首行删除与末行追加同时发生时上下文不偏移', () => {
      const original = 'head\na\nb\ntail'
      const edited = 'a\nb\ntail\nappended'
      const diff = lineDiff(original, edited)
      expect(applyPatch(generateUnifiedPatch('edges.ts', diff), original)).toBe(edited)
    })

    it('中段规模超闸门时退化为整块替换，差异仍可完整还原两侧', () => {
      const original = Array.from({ length: 2100 }, (_, i) => `old-${i}`).join('\n')
      const edited = Array.from({ length: 2100 }, (_, i) => `new-${i}`).join('\n')
      const diff = lineDiff(original, edited)
      expect(diff.filter(d => d.op === '-')).toHaveLength(2100)
      expect(diff.filter(d => d.op === '+')).toHaveLength(2100)
      expect(diff.filter(d => d.op === '-').map(d => d.line).join('\n')).toBe(original)
      expect(diff.filter(d => d.op === '+').map(d => d.line).join('\n')).toBe(edited)
      expect(applyPatch(generateUnifiedPatch('gate.ts', diff), original)).toBe(edited)
    })
  })
})
