/**
 * 可视化主题与系列色盘的跨层契约。
 */

export type VisualizationColorScheme = 'light' | 'dark'

/** 图表与主题投影可用变量 */
export const VISUALIZATION_THEME_TOKENS = [
  'bg',
  'surface',
  'fg',
  'muted',
  'border',
  'accent',
  'on-accent',
  'success',
  'warning',
  'danger',
  'series-1',
  'series-2',
  'series-3',
  'series-4',
  'series-5',
  'series-6',
  'font-sans',
  'font-mono',
  'radius'
] as const

export type VisualizationThemeToken = (typeof VISUALIZATION_THEME_TOKENS)[number]

export interface VisualizationTheme {
  scheme: VisualizationColorScheme
  tokens: Record<VisualizationThemeToken, string>
}

/** 系列色独立于宿主表面 token，保证图表数据列在深浅色下均可区分 */
export const VISUALIZATION_SERIES_PALETTE: Record<VisualizationColorScheme, readonly string[]> = {
  light: ['#2f6fe4', '#1f9d55', '#d9731a', '#8b5cf6', '#0e93a8', '#d24d8a'],
  dark: ['#7aa7ff', '#6cc58a', '#f0a35e', '#b892f5', '#5ec8d8', '#ec8fb6']
}

/** 颜色、字体栈与长度的字面值；排除可闭合 CSS 声明或 HTML 标签的字符 */
const TOKEN_VALUE_PATTERN = /^[\p{L}\p{N}\s#%(),./"'+_-]{1,200}$/u

export function isVisualizationThemeTokenValue(value: string): boolean {
  return TOKEN_VALUE_PATTERN.test(value)
}

export function parseVisualizationTheme(value: unknown): VisualizationTheme | null {
  if (!isRecord(value) || (value.scheme !== 'light' && value.scheme !== 'dark') || !isRecord(value.tokens)) {
    return null
  }
  const tokens = {} as Record<VisualizationThemeToken, string>
  for (const name of VISUALIZATION_THEME_TOKENS) {
    const token = value.tokens[name]
    if (typeof token !== 'string' || !isVisualizationThemeTokenValue(token)) return null
    tokens[name] = token
  }
  return { scheme: value.scheme, tokens }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
