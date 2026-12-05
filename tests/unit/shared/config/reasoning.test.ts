import { describe, expect, it } from 'vitest'
import {
  getReasoningChoices, normalizeReasoningEffort, resolveLowestReasoningEffort,
  resolveReasoningSelection, reasoningSelectionLabel
} from '../../../../src/shared/config/reasoning'

describe('思考选择与真实能力', () => {
  it('GLM 别名不制造虚假档位，默认保留省略参数的语义', () => {
    expect(getReasoningChoices('glm-5.2')).toEqual(['auto', 'none', 'high', 'max'])
    expect(normalizeReasoningEffort('glm-5.2', 'medium')).toBe('high')
    expect(resolveReasoningSelection({ modelId: 'glm-5.2' })).toBe('auto')
    expect(reasoningSelectionLabel('glm-5.2', 'auto')).toBe('默认 · Max')
    expect(resolveReasoningSelection({ modelId: 'glm-5.2', reasoningEffort: 'high' }, 'auto')).toBe('auto')
  })

  it('MiniMax 固定、开关、强度按具体型号区分', () => {
    expect(getReasoningChoices('MiniMax-M2.7')).toEqual(['auto'])
    expect(getReasoningChoices('MiniMax-M3')).toEqual(['auto', 'none', 'enabled'])
    expect(getReasoningChoices('MiniMax-M3.1-Flash')).toEqual(['auto', 'low', 'medium', 'high', 'xhigh', 'max'])
    expect(normalizeReasoningEffort('MiniMax-M3', 'max')).toBe('enabled')
    expect(normalizeReasoningEffort('MiniMax-M3.1-Flash', 'none')).toBeUndefined()
    expect(getReasoningChoices('MiniMax-M3.2')).toBeNull()
  })

  it('未知能力不猜测，不接受关闭或任意强度', () => {
    expect(getReasoningChoices('custom-model')).toBeNull()
    expect(reasoningSelectionLabel('custom-model', 'auto')).toBe('服务商默认')
    expect(normalizeReasoningEffort('custom-model', 'max')).toBeUndefined()
  })

  it('GPT 服务商默认按具体型号表达，关闭能力不外推到强制思考型号', () => {
    expect(reasoningSelectionLabel('gpt-5.4', 'auto')).toBe('默认 · 关闭')
    expect(getReasoningChoices('gpt-5.4')).toContain('none')
    expect(getReasoningChoices('gpt-6-astra')).not.toContain('none')
    expect(reasoningSelectionLabel('gpt-6.1-sol', 'auto')).toBe('默认 · Medium')
  })

  it('resolveLowestReasoningEffort 按模型能力区分可调档、开关、固定与未知模型', () => {
    expect(resolveLowestReasoningEffort('o3', { allowDisable: false })).toBe('low')
    expect(resolveLowestReasoningEffort('gpt-5.4', { allowDisable: false })).toBe('low')
    expect(resolveLowestReasoningEffort('deepseek-v4-pro', { allowDisable: false })).toBe('low')
    expect(resolveLowestReasoningEffort('glm-5.3', { allowDisable: false })).toBe('low')
    expect(resolveLowestReasoningEffort('kimi-k3.1-pro', { allowDisable: false })).toBe('low')
    // glm-5.2 不含 low 档：不允许关闭时回落 auto，允许关闭时选 none
    expect(resolveLowestReasoningEffort('glm-5.2', { allowDisable: false })).toBe('auto')
    expect(resolveLowestReasoningEffort('glm-5.2', { allowDisable: true })).toBe('none')
    // 开关型模型按 allowDisable 决定 none / auto
    expect(resolveLowestReasoningEffort('glm-4.6', { allowDisable: false })).toBe('auto')
    expect(resolveLowestReasoningEffort('glm-4.6', { allowDisable: true })).toBe('none')
    expect(resolveLowestReasoningEffort('kimi-k2.6', { allowDisable: true })).toBe('none')
    // 固定思考与未知模型一律安全回落 auto
    expect(resolveLowestReasoningEffort('MiniMax-M2.7', { allowDisable: true })).toBe('auto')
    expect(resolveLowestReasoningEffort('kimi-k2.7-code', { allowDisable: true })).toBe('auto')
    expect(resolveLowestReasoningEffort('custom-unknown-model', { allowDisable: true })).toBe('auto')
  })
})
