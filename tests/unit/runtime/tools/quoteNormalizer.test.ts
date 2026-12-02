import { describe, it, expect } from 'vitest'
import { normalizeQuotes, findActualString, resolveEdits } from '../../../../src/runtime/tools/editTool'

describe('quoteNormalizer', () => {
  describe('normalizeQuotes', () => {
    it('弯双引号转直引号', () => {
      expect(normalizeQuotes('\u201Chello\u201D')).toBe('"hello"')
    })

    it('弯单引号转直引号', () => {
      expect(normalizeQuotes('\u2018hello\u2019')).toBe("'hello'")
    })

    it('混合引号', () => {
      expect(normalizeQuotes('\u201Ca\u201D and \u2018b\u2019')).toBe('"a" and \'b\'')
    })

    it('直引号不变', () => {
      expect(normalizeQuotes('"hello"')).toBe('"hello"')
    })
  })

  describe('findActualString', () => {
    it('精确匹配优先', () => {
      const result = findActualString('say "hello"', '"hello"')
      expect(result).toBe('"hello"')
    })

    it('弯引号归一化匹配', () => {
      const result = findActualString('say \u201Chello\u201D', '"hello"')
      expect(result).toBe('\u201Chello\u201D')
    })

    it('未找到返回 null', () => {
      const result = findActualString('no match here', 'xyz')
      expect(result).toBeNull()
    })

    it('弯单引号匹配', () => {
      const result = findActualString("it\u2019s fine", "it's fine")
      expect(result).toBe('it\u2019s fine')
    })
  })

  describe('弯引号容错只用于定位', () => {
    it('newText 里的代码直引号原样写入，不被改成弯引号', () => {
      const file = '// 他说\u201C你好\u201D\nconst s = "old"\n'
      const resolved = resolveEdits(file, [{
        oldText: '// 他说"你好"\nconst s = "old"',
        newText: '// 他说"你好"\nconst s = "xyz"',
      }], 'a.ts')
      expect(resolved[0].matchedVia).toBe('quote')
      expect(resolved[0].actualNewText).toBe('// 他说"你好"\nconst s = "xyz"')
    })

    it('模型写什么就落什么，工具不做引号风格改写', () => {
      const resolved = resolveEdits('say \u201Cold\u201D', [{
        oldText: 'say "old"',
        newText: 'say "new"',
      }], 'a.ts')
      expect(resolved[0].actualNewText).toBe('say "new"')
    })

    it('精确匹配时 newText 同样逐字保留', () => {
      const resolved = resolveEdits('const s = "old"', [{
        oldText: 'const s = "old"',
        newText: 'const s = "new"',
      }], 'a.ts')
      expect(resolved[0].actualNewText).toBe('const s = "new"')
    })
  })
})
