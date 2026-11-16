import { describe, expect, it } from 'vitest'
import {
  isVisualizationThemeTokenValue,
  parseVisualizationTheme,
  VISUALIZATION_THEME_TOKENS,
  type VisualizationTheme
} from '../../../../src/shared/visualization'

function theme(overrides: Partial<VisualizationTheme['tokens']> = {}): VisualizationTheme {
  const tokens = Object.fromEntries(VISUALIZATION_THEME_TOKENS.map(name => [name, '#123456'])) as VisualizationTheme['tokens']
  return { scheme: 'dark', tokens: { ...tokens, ...overrides } }
}

describe('主题投影', () => {
  it('接受颜色函数、字体栈与长度字面值', () => {
    const value = theme({
      fg: 'rgba(0, 0, 0, 0.12)',
      accent: 'oklch(0.7 0.1 250 / 50%)',
      'font-sans': '-apple-system, "Segoe UI", "微软雅黑", sans-serif',
      radius: '8px'
    })
    expect(parseVisualizationTheme(value)).toEqual(value)
    expect(isVisualizationThemeTokenValue(value.tokens['font-sans'])).toBe(true)
  })

  it.each([
    ['闭合声明', 'red; } body { display: none'],
    ['闭合标签', '</style><script>alert(1)</script>'],
    ['远程地址', 'url(https://example.com/x.png)'],
    ['CSS 转义', '\\3c script'],
    ['空值', '']
  ])('拒绝含%s的 token', (_label, token) => {
    expect(parseVisualizationTheme(theme({ bg: token }))).toBeNull()
  })

  it('缺少 token 或配色方案非法时整份拒绝', () => {
    const { bg: _bg, ...partial } = theme().tokens
    expect(parseVisualizationTheme({ scheme: 'dark', tokens: partial })).toBeNull()
    expect(parseVisualizationTheme({ ...theme(), scheme: 'sepia' })).toBeNull()
  })
})
