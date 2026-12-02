import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { SUBAGENT_HUES, type SubagentAssignedHue } from '../../../src/shared/subagents/presentation'

const paletteCss = readFileSync(
  new URL('../../../src/renderer/features/subagents/subagentPalette.css', import.meta.url),
  'utf8'
)
const chipCss = readFileSync(
  new URL('../../../src/renderer/features/subagents/SubagentNameChip.css', import.meta.url),
  'utf8'
)
const glyphCss = readFileSync(
  new URL('../../../src/renderer/features/subagents/SubagentStatusGlyph.css', import.meta.url),
  'utf8'
)

interface LightDarkHexPair {
  light: string
  dark: string
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

function parsePalettePairs(
  css: string
): Map<string, { fg?: LightDarkHexPair; bg?: LightDarkHexPair }> {
  const cleaned = stripCssComments(css)
  const result = new Map<string, { fg?: LightDarkHexPair; bg?: LightDarkHexPair }>()
  const pattern =
    /--subagent-hue-([a-z]+)-(fg|bg)\s*:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)\s*;/g

  for (const match of cleaned.matchAll(pattern)) {
    const [, hue, slot, light, dark] = match
    const entry = result.get(hue) ?? {}
    if (slot === 'fg') entry.fg = { light, dark }
    else entry.bg = { light, dark }
    result.set(hue, entry)
  }
  return result
}

function srgbChannelToLinear(channel255: number): number {
  const normalized = channel255 / 255
  return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
}

function relativeLuminance(hex: string): number {
  const r = Number.parseInt(hex.slice(1, 3), 16)
  const g = Number.parseInt(hex.slice(3, 5), 16)
  const b = Number.parseInt(hex.slice(5, 7), 16)
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  )
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex)
  const l2 = relativeLuminance(bgHex)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

describe('subagentPalette.css 对比度与样式约束', () => {
  it('覆盖全部 9 个固定色相，且浅色与深色主题下的 fg/bg 对比度均不低于 4.5:1', () => {
    const pairs = parsePalettePairs(paletteCss)
    expect([...pairs.keys()].sort()).toEqual([...SUBAGENT_HUES].sort())

    for (const hue of SUBAGENT_HUES) {
      const entry = pairs.get(hue)
      expect(entry?.fg, `${hue} 缺少 fg light-dark 声明`).toBeDefined()
      expect(entry?.bg, `${hue} 缺少 bg light-dark 声明`).toBeDefined()

      const lightRatio = contrastRatio(entry!.fg!.light, entry!.bg!.light)
      const darkRatio = contrastRatio(entry!.fg!.dark, entry!.bg!.dark)

      expect(
        lightRatio,
        `${hue} 浅色主题对比度不足 (${entry!.fg!.light} on ${entry!.bg!.light} = ${lightRatio.toFixed(2)})`
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        darkRatio,
        `${hue} 深色主题对比度不足 (${entry!.fg!.dark} on ${entry!.bg!.dark} = ${darkRatio.toFixed(2)})`
      ).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('名字胶囊样式覆盖全部 9 个色相与 neutral，且不含禁用的旧 token 与修饰属性', () => {
    const cleanedChip = stripCssComments(chipCss)
    const cleanedPalette = stripCssComments(paletteCss)
    const cleanedGlyph = stripCssComments(glyphCss)

    for (const hue of [...SUBAGENT_HUES, 'neutral'] as Array<SubagentAssignedHue | 'neutral'>) {
      expect(cleanedChip).toContain(`[data-hue='${hue}']`)
    }

    for (const css of [cleanedPalette, cleanedChip, cleanedGlyph]) {
      expect(css).not.toContain('!important')
      expect(css).not.toContain('backdrop-filter')
      expect(css).not.toContain('--bg-sand')
      expect(css).not.toContain('--border-cream')
      expect(css).not.toContain('--accent-running')
    }
  })
})
