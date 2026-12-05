import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => ''
  },
  app: { getPath: () => '/tmp/nova-test' }
}))

import {
  loadTavilyApiKeyFromSecureStore,
  migrateTavilyApiKeyFromSettings,
  refreshRuntimeTavilyApiKey,
  saveTavilyApiKeyToSecureStore,
  type SafeStoragePort
} from '../../../src/main/services/tavilyCredentialStore'
import {
  resetRuntimeTavilyApiKeyForTests,
  resolveTavilyApiKey,
  setRuntimeTavilyApiKey
} from '../../../src/runtime/settings/syncTavilyApiKey'
import { createTavilyProvider } from '../../../src/runtime/tools/webSearch/providers/tavily'
import { getShellEnv } from '../../../src/runtime/tools/bash/shell'
import { redactSecrets, REDACTED } from '../../../src/shared/diagnostics/redact'

function createFakeSafeStorage(available = true, corruptDecrypt = false): SafeStoragePort {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) => Buffer.from(`wrapped::${plain}`, 'utf-8'),
    decryptString: (buf: Buffer) => {
      if (corruptDecrypt) return 'corrupted-value'
      const text = buf.toString('utf-8')
      if (!text.startsWith('wrapped::')) throw new Error('bad cipher')
      return text.slice('wrapped::'.length)
    }
  }
}

describe('Tavily 主进程安全凭据存储与 Shell 环境隔离', () => {
  let root: string
  let novaHome: string
  const origTavilyEnv = process.env.TAVILY_API_KEY

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-tavily-cred-'))
    novaHome = path.join(root, 'nova-home')
    delete process.env.TAVILY_API_KEY
    resetRuntimeTavilyApiKeyForTests()
  })

  afterEach(() => {
    resetRuntimeTavilyApiKeyForTests()
    if (origTavilyEnv === undefined) {
      delete process.env.TAVILY_API_KEY
    } else {
      process.env.TAVILY_API_KEY = origTavilyEnv
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('往返保存、重启回读、覆盖、清除均走安全存储且不写 process.env', () => {
    const cryptoPort = createFakeSafeStorage(true)
    const fakeKey1 = 'tvly-fake-initial-key-1111'
    const fakeKey2 = 'tvly-fake-updated-key-2222'

    const saved1 = saveTavilyApiKeyToSecureStore(fakeKey1, { novaHomeDir: novaHome, cryptoPort })
    expect(saved1).toEqual({ ok: true, apiKey: fakeKey1 })

    const rawFile = fs.readFileSync(path.join(novaHome, 'tavily-credential.json'), 'utf-8')
    expect(rawFile).not.toContain(fakeKey1)
    expect(rawFile).toContain('enc:')
    expect(process.env.TAVILY_API_KEY).toBeUndefined()

    // 模拟重启后从安全存储回读
    const loaded1 = loadTavilyApiKeyFromSecureStore({ novaHomeDir: novaHome, cryptoPort })
    expect(loaded1).toEqual({ ok: true, apiKey: fakeKey1 })

    // 覆盖更新
    const saved2 = saveTavilyApiKeyToSecureStore(fakeKey2, { novaHomeDir: novaHome, cryptoPort })
    expect(saved2).toEqual({ ok: true, apiKey: fakeKey2 })
    expect(loadTavilyApiKeyFromSecureStore({ novaHomeDir: novaHome, cryptoPort })).toEqual({
      ok: true,
      apiKey: fakeKey2
    })

    // 清除
    const cleared = saveTavilyApiKeyToSecureStore(undefined, { novaHomeDir: novaHome, cryptoPort })
    expect(cleared).toEqual({ ok: true, apiKey: undefined })
    expect(loadTavilyApiKeyFromSecureStore({ novaHomeDir: novaHome, cryptoPort })).toEqual({
      ok: true,
      apiKey: undefined
    })
  })

  it('加密不可用或读回校验失败时保留原有配置并报告具体原因', () => {
    const unavailable = createFakeSafeStorage(false)
    let legacyValue: string | undefined = 'tvly-fake-legacy-keep-3333'
    let clearedCount = 0

    // 1. 加密不可用：保存拒绝且不落明文
    const saveDenied = saveTavilyApiKeyToSecureStore('tvly-fake-new-key-9999', {
      novaHomeDir: novaHome,
      cryptoPort: unavailable
    })
    expect(saveDenied.ok).toBe(false)
    if (!saveDenied.ok) expect(saveDenied.error).toContain('safeStorage')
    expect(fs.existsSync(path.join(novaHome, 'tavily-credential.json'))).toBe(false)

    // 2. 加密不可用：迁移失败并保留 settings.json 旧字段
    const migUnavailable = migrateTavilyApiKeyFromSettings({
      novaHomeDir: novaHome,
      cryptoPort: unavailable,
      loadLegacySettingsKey: () => legacyValue,
      clearLegacySettingsKey: () => {
        clearedCount += 1
        legacyValue = undefined
      }
    })
    expect(migUnavailable.status).toBe('failed')
    expect(clearedCount).toBe(0)
    expect(legacyValue).toBe('tvly-fake-legacy-keep-3333')

    // 3. 读回校验不一致：不删除旧字段并报错
    const corrupt = createFakeSafeStorage(true, true)
    const migCorrupt = migrateTavilyApiKeyFromSettings({
      novaHomeDir: novaHome,
      cryptoPort: corrupt,
      loadLegacySettingsKey: () => legacyValue,
      clearLegacySettingsKey: () => {
        clearedCount += 1
        legacyValue = undefined
      }
    })
    expect(migCorrupt.status).toBe('failed')
    expect(clearedCount).toBe(0)
    expect(legacyValue).toBe('tvly-fake-legacy-keep-3333')

    // 4. 加密可用且读回一致：迁移成功并移除旧字段
    const okCrypto = createFakeSafeStorage(true)
    const migOk = migrateTavilyApiKeyFromSettings({
      novaHomeDir: novaHome,
      cryptoPort: okCrypto,
      loadLegacySettingsKey: () => legacyValue,
      clearLegacySettingsKey: () => {
        clearedCount += 1
        legacyValue = undefined
      }
    })
    expect(migOk).toEqual({ status: 'migrated', apiKey: 'tvly-fake-legacy-keep-3333' })
    expect(clearedCount).toBe(1)
    expect(legacyValue).toBeUndefined()
    expect(process.env.TAVILY_API_KEY).toBeUndefined()
  })

  it('桌面内存凭据端口可直连本地假搜索服务，同时不泄漏到 Shell 子进程和诊断脱敏', async () => {
    const fakeKey = 'tvly-fake-local-http-4444'
    const receivedAuth: string[] = []
    const server = http.createServer((req, res) => {
      receivedAuth.push(String(req.headers.authorization ?? ''))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          query: 'nova',
          answer: 'ok',
          results: [{ title: 'T', url: 'https://example.test/t', content: 'snippet' }]
        })
      )
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const addr = server.address() as { port: number }
      const cryptoPort = createFakeSafeStorage(true)
      saveTavilyApiKeyToSecureStore(fakeKey, { novaHomeDir: novaHome, cryptoPort })
      refreshRuntimeTavilyApiKey({
        novaHomeDir: novaHome,
        cryptoPort,
        loadLegacySettingsKey: () => undefined
      })

      const provider = createTavilyProvider(`http://127.0.0.1:${addr.port}/search`)
      expect(provider.isAvailable()).toBe(true)
      const result = await provider.search({ query: 'nova' }, new AbortController().signal)
      expect(result.provider).toBe('tavily')
      expect(result.sources).toHaveLength(1)
      expect(receivedAuth).toEqual([`Bearer ${fakeKey}`])
      expect(process.env.TAVILY_API_KEY).toBeUndefined()
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }

    // 诊断脱敏屏蔽 tvly- token
    expect(redactSecrets(`error using ${fakeKey}`)).toBe(`error using ${REDACTED}`)

    // CLI 非托管态仍沿用显式环境变量
    resetRuntimeTavilyApiKeyForTests()
    process.env.TAVILY_API_KEY = 'tvly-fake-cli-env-5555'
    expect(resolveTavilyApiKey()).toBe('tvly-fake-cli-env-5555')

    // 托管态忽略外部 process.env，仅使用主进程注入值
    setRuntimeTavilyApiKey(undefined)
    expect(resolveTavilyApiKey()).toBeUndefined()
  })

  it('Shell 环境变量：受限工作区仅保留白名单，信任工作区保留开发变量但仍不传播 Tavily Key', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/home/dev',
      GH_TOKEN: 'ghp_fake_token',
      NPM_TOKEN: 'npm_fake_token',
      AWS_SECRET_ACCESS_KEY: 'aws_fake_secret',
      TAVILY_API_KEY: 'tvly-fake-should-strip',
      NOVA_INTERNAL_TOKEN: 'internal_secret'
    }

    const restrictedEnv = getShellEnv([], { workspaceTrusted: false, baseEnv })
    expect(restrictedEnv.PATH).toBe('/usr/bin')
    expect(restrictedEnv.HOME).toBe('/home/dev')
    expect(restrictedEnv.GH_TOKEN).toBeUndefined()
    expect(restrictedEnv.NPM_TOKEN).toBeUndefined()
    expect(restrictedEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(restrictedEnv.TAVILY_API_KEY).toBeUndefined()
    expect(restrictedEnv.NOVA_INTERNAL_TOKEN).toBeUndefined()

    const trustedEnv = getShellEnv([], { workspaceTrusted: true, baseEnv })
    expect(trustedEnv.GH_TOKEN).toBe('ghp_fake_token')
    expect(trustedEnv.NPM_TOKEN).toBe('npm_fake_token')
    expect(trustedEnv.TAVILY_API_KEY).toBeUndefined()
    expect(trustedEnv.NOVA_INTERNAL_TOKEN).toBeUndefined()
  })
})
