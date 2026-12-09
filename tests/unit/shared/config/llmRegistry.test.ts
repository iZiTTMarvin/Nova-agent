import { describe, it, expect } from 'vitest'
import {
  migrateV1ToV2,
  resolveModelConfig,
  resolveModelReference,
  resolveActiveModelConfig,
  validateLlmRegistry,
  createProviderFromPreset,
  mergeFetchedModelEntries,
  groupSelectableModels,
  resolveActiveModelAfterSave,
  removeProviderFromRegistry,
  resolveModelReasoningEffort,
  resolveBackgroundModelConfig,
  resolveBackgroundModelRef,
  getModelDirectory,
  PRESET_PROVIDERS
} from '../../../../src/shared/config/llmRegistry'
import type { LlmRegistry, ModelConfig, ProviderConfig } from '../../../../src/shared/config'

describe('llmRegistry', () => {
  const v1: ModelConfig = {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    modelId: 'deepseek-chat',
    contextWindow: 64000
  }

  it('migrateV1ToV2 保留主模型字段', () => {
    const registry = migrateV1ToV2(v1)
    expect(registry.version).toBe(2)
    expect(registry.providers).toHaveLength(1)
    const cfg = resolveActiveModelConfig(registry)
    expect(cfg).toEqual({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test',
      modelId: 'deepseek-chat',
      contextWindow: 64000,
      routeRef: registry.activeModel
    })
  })

  it('migrateV1ToV2 将 fallbacks 转为独立服务商', () => {
    const withFb: ModelConfig = {
      ...v1,
      fallbacks: [
        {
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-fb',
          modelId: 'gpt-4o-mini'
        }
      ]
    }
    const registry = migrateV1ToV2(withFb)
    expect(registry.providers.length).toBeGreaterThanOrEqual(2)
    expect(registry.fallbacks).toHaveLength(1)
  })

  it('createProviderFromPreset 填充预设模型', () => {
    const provider = createProviderFromPreset('glm', 'key-123')
    expect(provider.baseUrl).toBe(PRESET_PROVIDERS.glm.baseUrl)
    expect(provider.apiKey).toBe('key-123')
    expect(provider.models.length).toBeGreaterThan(0)
  })

  it('deepseek 预设模型显式 supportsVision: false', () => {
    const provider = createProviderFromPreset('deepseek', 'key')
    expect(provider.models.every(m => m.supportsVision === false)).toBe(true)
    const registry = validateLlmRegistry({
      version: 2,
      providers: [provider],
      activeModel: {
        providerId: provider.id,
        modelEntryId: provider.models[0].id
      }
    })
    expect(registry.valid).toBe(true)
    if (registry.valid) {
      const cfg = resolveActiveModelConfig(registry.registry)
      expect(cfg?.supportsVision).toBe(false)
    }
  })

  it('resolveModelConfig 在缺 key 时返回 null', () => {
    const provider = createProviderFromPreset('deepseek', '')
    const registry = validateLlmRegistry({
      version: 2,
      providers: [provider],
      activeModel: {
        providerId: provider.id,
        modelEntryId: provider.models[0].id
      }
    })
    expect(registry.valid).toBe(true)
    if (registry.valid) {
      expect(resolveActiveModelConfig(registry.registry)).toBeNull()
    }
  })

  it('resolveModelReference 区分 disabled、missing 与 retired', () => {
    const provider = createProviderFromPreset('deepseek', 'key')
    const ref = { providerId: provider.id, modelEntryId: provider.models[0]!.id }
    const disabled = {
      version: 2 as const,
      providers: [{ ...provider, enabled: false }],
      activeModel: ref
    }
    expect(resolveModelReference(disabled, ref).status).toBe('provider_disabled')

    const missing = {
      version: 2 as const,
      providers: [provider],
      activeModel: { providerId: provider.id, modelEntryId: 'missing' }
    }
    expect(resolveModelReference(missing, missing.activeModel).status).toBe('model_missing')

    const retired = {
      version: 2 as const,
      providers: [{ ...provider, models: [{ ...provider.models[0]!, retired: true }] }],
      activeModel: ref
    }
    expect(resolveModelReference(retired, ref).status).toBe('model_retired')
  })

  it('validateLlmRegistry 拒绝非 boolean 的 retired 字段', () => {
    const provider = createProviderFromPreset('deepseek', 'key')
    const result = validateLlmRegistry({
      version: 2 as const,
      providers: [{
        ...provider,
        models: [{ ...provider.models[0]!, retired: 'true' }]
      }],
      activeModel: { providerId: provider.id, modelEntryId: provider.models[0]!.id }
    })
    expect(result).toEqual(expect.objectContaining({ valid: false }))
  })

  it('mergeFetchedModelEntries 去重合并', () => {
    const provider = createProviderFromPreset('minimax', 'key')
    const existingId = provider.models[0].modelId
    const merged = mergeFetchedModelEntries(provider, [existingId, 'new-model-x'])
    expect(merged).toHaveLength(provider.models.length + 1)
    expect(merged.some(m => m.modelId === 'new-model-x')).toBe(true)
  })

  it('groupSelectableModels 只分组实际可用的服务商', () => {
    const p1 = createProviderFromPreset('glm', 'key1')
    const p2 = createProviderFromPreset('deepseek', 'key2')
    p2.baseUrl = ''
    const registry = {
      version: 2 as const,
      providers: [p1, p2],
      activeModel: { providerId: p1.id, modelEntryId: p1.models[0].id }
    }
    const groups = groupSelectableModels(registry)
    expect(groups.map((group) => group.providerId)).toEqual([p1.id])
  })

  it('resolveModelConfig 合并 provider 级 toolDialect', () => {
    const provider = createProviderFromPreset('glm', 'key')
    provider.toolDialect = 'xml'
    const ref = { providerId: provider.id, modelEntryId: provider.models[0].id }
    const registry = {
      version: 2 as const,
      providers: [provider],
      activeModel: ref
    }
    const cfg = resolveModelConfig(registry, ref)
    expect(cfg?.toolDialect).toBe('xml')
  })

  it('resolveModelConfig 透传 entry 级 reasoningEffort（非 auto）', () => {
    const provider = createProviderFromPreset('deepseek', 'key')
    provider.models[0].reasoningEffort = 'high'
    const ref = { providerId: provider.id, modelEntryId: provider.models[0].id }
    const registry = {
      version: 2 as const,
      providers: [provider],
      activeModel: ref
    }
    const cfg = resolveModelConfig(registry, ref)
    expect(cfg?.reasoningEffort).toBe('high')
  })

  it('resolveModelConfig 在 reasoningEffort=auto 时不带该字段', () => {
    const provider = createProviderFromPreset('deepseek', 'key')
    provider.models[0].reasoningEffort = 'auto'
    const ref = { providerId: provider.id, modelEntryId: provider.models[0].id }
    const registry = {
      version: 2 as const,
      providers: [provider],
      activeModel: ref
    }
    const cfg = resolveModelConfig(registry, ref)
    expect(cfg?.reasoningEffort).toBeUndefined()
  })

  it('validateLlmRegistry 保留并规范化 reasoningEffort（非 auto）', () => {
    const provider = createProviderFromPreset('glm', 'key')
    provider.models[0].reasoningEffort = 'medium'
    const raw = {
      version: 2 as const,
      providers: [provider],
      activeModel: { providerId: provider.id, modelEntryId: provider.models[0].id }
    }
    const result = validateLlmRegistry(raw)
    expect(result.valid).toBe(true)
    if (result.valid) {
      expect(result.registry.providers[0].models[0].reasoningEffort).toBe('high')
    }
  })

  it('validateLlmRegistry 在 reasoningEffort=auto 时剥离该字段', () => {
    const provider = createProviderFromPreset('glm', 'key')
    provider.models[0].reasoningEffort = 'auto'
    const raw = {
      version: 2 as const,
      providers: [provider],
      activeModel: { providerId: provider.id, modelEntryId: provider.models[0].id }
    }
    const result = validateLlmRegistry(raw)
    expect(result.valid).toBe(true)
    if (result.valid) {
      expect(result.registry.providers[0].models[0].reasoningEffort).toBeUndefined()
    }
  })

  it('resolveModelReasoningEffort 返回模型默认强度，不支持时归一为 auto', () => {
    const provider = createProviderFromPreset('deepseek', 'key')
    provider.models[0].reasoningEffort = 'high'
    expect(resolveModelReasoningEffort(provider.models[0])).toBe('high')
  })

  it('已知不支持的模型档位会归一为 auto，不进入运行配置', () => {
    const provider = createProviderFromPreset('glm', 'key')
    provider.models = [{
      id: 'glm53',
      modelId: 'glm-5.3',
      reasoningEffort: 'medium'
    }]
    const registry = {
      version: 2 as const,
      providers: [provider],
      activeModel: { providerId: provider.id, modelEntryId: 'glm53' }
    }

    expect(resolveModelReasoningEffort(provider.models[0])).toBe('auto')
    const resolved = resolveModelReference(registry)
    expect(resolved.status).toBe('available')
    if (resolved.status === 'available') {
      expect(resolved.config.reasoningEffort).toBeUndefined()
    }
  })

  it('validateLlmRegistry 会剥离已知不支持的 reasoningEffort', () => {
    const provider = createProviderFromPreset('glm', 'key')
    provider.models = [{
      id: 'glm53',
      modelId: 'glm-5.3',
      reasoningEffort: 'medium'
    }]
    const result = validateLlmRegistry({
      version: 2,
      providers: [provider],
      activeModel: { providerId: provider.id, modelEntryId: 'glm53' }
    })

    expect(result.valid).toBe(true)
    if (result.valid) {
      expect(result.registry.providers[0].models[0].reasoningEffort).toBeUndefined()
    }
  })
})

describe('resolveActiveModelAfterSave', () => {
  it('首次配置（activeModel 为空）应锚定到本次保存的服务商', () => {
    const saving = createProviderFromPreset('glm', 'key')
    const nextProviders = [saving]
    const result = resolveActiveModelAfterSave(
      { providerId: '', modelEntryId: '' },
      saving,
      nextProviders
    )
    expect(result).toEqual({ providerId: saving.id, modelEntryId: saving.models[0]!.id })
  })

  it('当前 activeModel 指向已被删除的 provider 时，应锚定到本次保存的服务商', () => {
    const saving = createProviderFromPreset('glm', 'key')
    const nextProviders = [saving]
    const result = resolveActiveModelAfterSave(
      { providerId: 'custom-deleted', modelEntryId: 'm-old' },
      saving,
      nextProviders
    )
    expect(result).toEqual({ providerId: saving.id, modelEntryId: saving.models[0]!.id })
  })

  it('当前 activeModel 指向其他仍有效的 provider 时，应保持不变', () => {
    const saving = createProviderFromPreset('glm', 'key')
    const other = createProviderFromPreset('deepseek', 'key2')
    const nextProviders = [other, saving]
    const currentActive = { providerId: other.id, modelEntryId: other.models[0]!.id }
    const result = resolveActiveModelAfterSave(currentActive, saving, nextProviders)
    expect(result).toBe(currentActive)
  })

  it('当前 activeModel 正指向本次保存的服务商（含 preset 占位 id）时，应更新到 toSave.id + 首个模型', () => {
    // 渲染层首次选中预设时落进 draft 的占位 id 为 `preset-<id>`，保存后 toSave.id 沿用占位 id
    const saving: ProviderConfig = {
      ...createProviderFromPreset('glm', 'key'),
      id: 'preset-glm',
      presetId: 'glm'
    }
    const nextProviders = [saving]
    const result = resolveActiveModelAfterSave(
      { providerId: 'preset-glm', modelEntryId: 'stale' },
      saving,
      nextProviders
    )
    expect(result).toEqual({ providerId: 'preset-glm', modelEntryId: saving.models[0]!.id })
  })
})

describe('removeProviderFromRegistry', () => {
  function twoProviders(): { registry: LlmRegistry; a: ProviderConfig; b: ProviderConfig } {
    const a = createProviderFromPreset('glm', 'key-a')
    const b = createProviderFromPreset('deepseek', 'key-b')
    return {
      a,
      b,
      registry: {
        version: 2,
        providers: [a, b],
        activeModel: { providerId: a.id, modelEntryId: a.models[0]!.id },
        backgroundModel: { providerId: a.id, modelEntryId: a.models[1]!.id },
        fallbacks: [
          { providerId: a.id, modelEntryId: a.models[0]!.id },
          { providerId: b.id, modelEntryId: b.models[0]!.id }
        ]
      }
    }
  }

  it('删除活跃模型所在服务商后，活跃模型改指向剩余服务商，失效的后台模型与降级项被清理', () => {
    const { registry, a, b } = twoProviders()
    const next = removeProviderFromRegistry(registry, a.id)

    expect(next.providers).toEqual([b])
    expect(next.activeModel).toEqual({ providerId: b.id, modelEntryId: b.models[0]!.id })
    expect(next.backgroundModel).toBeUndefined()
    expect(next.fallbacks).toEqual([{ providerId: b.id, modelEntryId: b.models[0]!.id }])
  })

  it('删除无关服务商时保持活跃模型与后台模型不变', () => {
    const { registry, a, b } = twoProviders()
    const next = removeProviderFromRegistry(registry, b.id)

    expect(next.activeModel).toEqual(registry.activeModel)
    expect(next.backgroundModel).toEqual(registry.backgroundModel)
    expect(next.providers).toEqual([a])
  })
})

describe('backgroundModel', () => {
  function provider(id: string, models: Array<{ id: string; modelId: string; retired?: boolean }>, enabled = true): ProviderConfig {
    return { id, name: id, baseUrl: 'https://api.example.com/v1', apiKey: 'key', enabled, models }
  }
  const main = provider('p-main', [{ id: 'm-main', modelId: 'gpt-5.2' }])
  const cheap = provider('p-cheap', [{ id: 'm-cheap', modelId: 'minimax-m2.5' }])
  const base: LlmRegistry = {
    version: 2,
    providers: [main, cheap],
    activeModel: { providerId: 'p-main', modelEntryId: 'm-main' }
  }

  it('未设置时跟随当前模型，思考强度取该模型最低档', () => {
    const config = resolveBackgroundModelConfig(base)
    expect(config?.modelId).toBe('gpt-5.2')
    expect(config?.reasoningEffort).toBe('low')
  })

  it('设置且可用时使用后台模型；不支持 low 时取其最低档', () => {
    const registry = { ...base, backgroundModel: { providerId: 'p-cheap', modelEntryId: 'm-cheap' } }
    expect(resolveBackgroundModelRef(registry)).toEqual(registry.backgroundModel)
    const config = resolveBackgroundModelConfig(registry)
    expect(config?.modelId).toBe('minimax-m2.5')
    expect(config?.reasoningEffort).toBe('auto')
  })

  it('后台模型被停用或退役时回落当前模型', () => {
    const disabled = { ...base, providers: [main, { ...cheap, enabled: false }], backgroundModel: { providerId: 'p-cheap', modelEntryId: 'm-cheap' } }
    expect(resolveBackgroundModelConfig(disabled)?.modelId).toBe('gpt-5.2')
    const retired = { ...base, providers: [main, provider('p-cheap', [{ id: 'm-cheap', modelId: 'minimax-m2.5', retired: true }])], backgroundModel: { providerId: 'p-cheap', modelEntryId: 'm-cheap' } }
    expect(resolveBackgroundModelConfig(retired)?.modelId).toBe('gpt-5.2')
  })

  it('校验保留有效后台模型，丢弃指向已删除模型的引用', () => {
    const kept = validateLlmRegistry({ ...base, backgroundModel: { providerId: 'p-cheap', modelEntryId: 'm-cheap' } })
    expect(kept.valid && kept.registry.backgroundModel).toEqual({ providerId: 'p-cheap', modelEntryId: 'm-cheap' })
    const dropped = validateLlmRegistry({ ...base, backgroundModel: { providerId: 'p-gone', modelEntryId: 'm-gone' } })
    expect(dropped.valid && 'backgroundModel' in dropped.registry).toBe(false)
  })
})

describe('getModelDirectory', () => {
  it('stable sort, bounded, no sensitive fields, unavailable reason consistent', () => {
    const glm = createProviderFromPreset('glm', 'key-glm')
    glm.id = 'glm'
    glm.name = 'GLM'
    const ds = createProviderFromPreset('deepseek', '')
    ds.id = 'deepseek'
    ds.name = 'DeepSeek'
    ds.models[0]!.retired = true
    const registry: LlmRegistry = {
      version: 2,
      providers: [glm, ds],
      activeModel: { providerId: glm.id, modelEntryId: glm.models[0]!.id }
    }
    const dir = getModelDirectory(registry, { limit: 50, maxChars: 20_000 })
    expect(dir.total).toBe(glm.models.length + ds.models.length)
    expect(dir.entries.length).toBeLessThanOrEqual(50)
    const raw = JSON.stringify(dir.entries)
    expect(raw).not.toContain('baseUrl')
    expect(raw).not.toContain('apiKey')
    const unavailable = dir.entries.find(entry => entry.availability === 'unavailable')
    expect(unavailable?.reason).toBe('model_retired')
    expect(unavailable?.supportedEfforts).toBeNull()
    const names = dir.entries.map(entry => entry.providerName)
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)))
  })
})
