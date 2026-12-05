import { describe, expect, it } from 'vitest'
import { renderLearnVisualGuide } from '../../../../src/runtime/visualizations/visualAuthoringGuide'
import { getLearnCoachRoleMaterial } from '../../../../src/runtime/learning/teaching/coachRoleMaterial'
import {
  INLINE_UI_ACTIONS,
  INLINE_UI_COMPONENTS,
  INLINE_UI_FUNCTIONS,
  initialInlineUiVars,
  parseInlineUi,
  renderInlineUi
} from '../../../../src/shared/inline-ui/inlineUiLanguage'

const openUiBlocks = (text: string): string[] =>
  [...text.matchAll(/```openui\n([\s\S]*?)\n```/g)].map(match => match[1])

const section = (text: string, from: string, to: string): string => {
  const start = text.indexOf(from)
  const end = text.indexOf(to, start)
  expect(start, `缺少段落 ${from}`).toBeGreaterThanOrEqual(0)
  return text.slice(start, end)
}

describe('visualAuthoringGuide', () => {
  it('写法说明列出的组件与函数和解析器实现一致', () => {
    const reference = renderLearnVisualGuide()
    const components = new Set(
      [...section(reference, 'Components', 'Functions:').matchAll(/\b([A-Z][A-Za-z]*)\(/g)].map(m => m[1])
    )
    expect([...components].sort()).toEqual([...INLINE_UI_COMPONENTS].sort())
    const functions = new Set(
      [...section(reference, 'Functions:', 'Rules').matchAll(/@([A-Z][A-Za-z]*)/g)].map(m => m[1])
    )
    expect([...functions].sort()).toEqual([...INLINE_UI_FUNCTIONS, ...INLINE_UI_ACTIONS].sort())
  })

  it('每个 openui 示例都能被解析器完整渲染，没有落空的引用', () => {
    const examples = openUiBlocks(renderLearnVisualGuide())
    expect(examples.length).toBeGreaterThanOrEqual(4)
    for (const code of examples) {
      const program = parseInlineUi(code)
      expect(program, code).not.toBeNull()
      const tree = renderInlineUi(program!, initialInlineUiVars(program!))
      expect(tree, code).not.toBeNull()
      expect(JSON.stringify(tree), code).not.toContain('"—"')
    }
  })

  it('概念示例不默认嵌入源码，实现字段仍按需保留，且已收口为精简 openui 指南', () => {
    const guide = renderLearnVisualGuide()
    for (const example of openUiBlocks(guide)) {
      expect(example).not.toContain('code:')
      expect(example).not.toContain('file:')
    }
    expect(guide).toContain('code only for implementation/source requests')
    expect(guide).toContain('on-demand source preview')
    expect(guide).not.toContain('present_visualization')
    expect(guide).not.toContain('~~~draft')
    expect(guide.length).toBeLessThan(6000)
  })

  it('学习系统提示包含可视化讲解与可视化写法段落，不再提及旧工具', () => {
    const material = getLearnCoachRoleMaterial()
    for (const heading of ['可视化讲解', '可视化写法']) {
      expect(material).toContain(`【${heading}】`)
    }
    expect(material).toContain(renderLearnVisualGuide())
    expect(material).not.toContain('present_visualization')
  })
})
