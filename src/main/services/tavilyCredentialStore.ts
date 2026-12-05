/**
 * 主进程 Tavily 凭据存储 Owner。
 *
 * 复用 Electron safeStorage 加密边界将 Tavily API Key 落盘于 ~/.nova/tavily-credential.json，
 * 并经 runtime 内存端口交付给 web_search，不写入 process.env，也不把明文留在 settings.json。
 * 加密不可用时保留现有配置并明确报告原因；迁移先读回解密验证一致才清理旧字段。
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'fs'
import { join } from 'path'
import { safeStorage } from 'electron'
import { mainLog } from '../logger'
import {
  getNovaHomeDir,
  loadNovaSettings,
  saveNovaSettings
} from '../../runtime/settings/novaSettings'
import { setRuntimeTavilyApiKey } from '../../runtime/settings/syncTavilyApiKey'
import { atomicWriteFileSync } from '../../runtime/storage/atomicFile'

const ENCRYPTED_PREFIX = 'enc:'
const CREDENTIAL_FILENAME = 'tavily-credential.json'

export interface SafeStoragePort {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface TavilyCredentialStoreOptions {
  novaHomeDir?: string
  cryptoPort?: SafeStoragePort
  loadLegacySettingsKey?: () => string | undefined
  clearLegacySettingsKey?: () => void
}

export type TavilyCredentialLoadResult =
  | { ok: true; apiKey: string | undefined }
  | { ok: false; error: string }

export type TavilyCredentialSaveResult =
  | { ok: true; apiKey: string | undefined }
  | { ok: false; error: string }

export type TavilyMigrationResult =
  | { status: 'noop'; apiKey: string | undefined }
  | { status: 'migrated'; apiKey: string }
  | { status: 'failed'; reason: string; apiKey: string | undefined }

interface PersistedTavilyCredential {
  version: 1
  encryptedApiKey: string
}

const defaultCryptoPort: SafeStoragePort = {
  isEncryptionAvailable: () => Boolean(safeStorage?.isEncryptionAvailable?.()),
  encryptString: (plain) => safeStorage.encryptString(plain),
  decryptString: (buf) => safeStorage.decryptString(buf)
}

function resolveCredentialPath(options?: TavilyCredentialStoreOptions): {
  dir: string
  filePath: string
} {
  const dir = options?.novaHomeDir ?? getNovaHomeDir()
  return { dir, filePath: join(dir, CREDENTIAL_FILENAME) }
}

function getCrypto(options?: TavilyCredentialStoreOptions): SafeStoragePort {
  return options?.cryptoPort ?? defaultCryptoPort
}

export function loadTavilyApiKeyFromSecureStore(
  options?: TavilyCredentialStoreOptions
): TavilyCredentialLoadResult {
  const { filePath } = resolveCredentialPath(options)
  if (!existsSync(filePath)) {
    return { ok: true, apiKey: undefined }
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf-8'))
  } catch {
    return { ok: false, error: '安全凭据文件格式损坏，无法读取 Tavily API Key' }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '安全凭据文件结构无效，无法读取 Tavily API Key' }
  }
  const obj = raw as Partial<PersistedTavilyCredential>
  if (obj.version !== 1 || typeof obj.encryptedApiKey !== 'string' || !obj.encryptedApiKey.startsWith(ENCRYPTED_PREFIX)) {
    return { ok: false, error: '安全凭据文件缺少有效加密载荷' }
  }

  const cryptoPort = getCrypto(options)
  if (!cryptoPort.isEncryptionAvailable()) {
    return { ok: false, error: '系统安全凭据存储（safeStorage）当前不可用，无法解密已保存的 Tavily API Key' }
  }
  try {
    const buf = Buffer.from(obj.encryptedApiKey.slice(ENCRYPTED_PREFIX.length), 'base64')
    const decrypted = cryptoPort.decryptString(buf).trim()
    return { ok: true, apiKey: decrypted || undefined }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, error: `解密 Tavily API Key 失败: ${detail}` }
  }
}

export function saveTavilyApiKeyToSecureStore(
  rawApiKey: string | undefined,
  options?: TavilyCredentialStoreOptions
): TavilyCredentialSaveResult {
  const { dir, filePath } = resolveCredentialPath(options)
  const trimmed = rawApiKey?.trim() ?? ''

  if (!trimmed) {
    try {
      if (existsSync(filePath)) {
        unlinkSync(filePath)
      }
      return { ok: true, apiKey: undefined }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      return { ok: false, error: `清除 Tavily API Key 失败: ${detail}` }
    }
  }

  const cryptoPort = getCrypto(options)
  if (!cryptoPort.isEncryptionAvailable()) {
    return {
      ok: false,
      error: '系统安全凭据存储（safeStorage）当前不可用，无法安全保存 Tavily API Key，已保留原有配置'
    }
  }

  let encryptedPayload: string
  try {
    encryptedPayload = ENCRYPTED_PREFIX + cryptoPort.encryptString(trimmed).toString('base64')
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, error: `加密 Tavily API Key 失败，已保留原有配置: ${detail}` }
  }

  try {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    const payload: PersistedTavilyCredential = {
      version: 1,
      encryptedApiKey: encryptedPayload
    }
    atomicWriteFileSync(filePath, JSON.stringify(payload, null, 2), 'utf-8')
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, error: `写入安全凭据文件失败，已保留原有配置: ${detail}` }
  }

  // 写入后强制读回解密核对一致，防止损坏落盘导致凭据丢失
  const verify = loadTavilyApiKeyFromSecureStore(options)
  if (!verify.ok || verify.apiKey !== trimmed) {
    return {
      ok: false,
      error: verify.ok
        ? '写入后的 Tavily API Key 读回校验不一致，已拒绝完成迁移'
        : `写入后的 Tavily API Key 读回校验失败: ${verify.error}`
    }
  }

  return { ok: true, apiKey: trimmed }
}

/**
 * 读取当前桌面生效的 Tavily Key（安全存储优先，未完成迁移的旧明文仅做内存兜底），
 * 并同步到 runtime 内存端口。
 */
export function refreshRuntimeTavilyApiKey(
  options?: TavilyCredentialStoreOptions
): { apiKey: string | undefined; warning?: string } {
  const secure = loadTavilyApiKeyFromSecureStore(options)
  if (secure.ok && secure.apiKey) {
    setRuntimeTavilyApiKey(secure.apiKey)
    return { apiKey: secure.apiKey }
  }
  const legacyKey = (options?.loadLegacySettingsKey ?? (() => loadNovaSettings().webSearchTavilyApiKey))()?.trim()
  if (legacyKey) {
    setRuntimeTavilyApiKey(legacyKey)
    return {
      apiKey: legacyKey,
      ...(secure.ok ? {} : { warning: secure.error })
    }
  }
  setRuntimeTavilyApiKey(undefined)
  return {
    apiKey: undefined,
    ...(secure.ok ? {} : { warning: secure.error })
  }
}

/**
 * 启动迁移：若 settings.json 中存在旧明文 webSearchTavilyApiKey，先写入安全存储并读回校验，
 * 校验通过后才从 settings.json 移除旧字段；任一步失败均保留旧字段并报告具体原因。
 */
export function migrateTavilyApiKeyFromSettings(
  options?: TavilyCredentialStoreOptions
): TavilyMigrationResult {
  const readLegacy = options?.loadLegacySettingsKey ?? (() => loadNovaSettings().webSearchTavilyApiKey)
  const clearLegacy =
    options?.clearLegacySettingsKey ??
    (() => {
      saveNovaSettings({ webSearchTavilyApiKey: undefined })
    })

  const legacyKey = readLegacy()?.trim()
  if (!legacyKey) {
    const refreshed = refreshRuntimeTavilyApiKey(options)
    if (refreshed.warning) {
      mainLog.warn(`[tavilyCredential] ${refreshed.warning}`)
    }
    return { status: 'noop', apiKey: refreshed.apiKey }
  }

  const saved = saveTavilyApiKeyToSecureStore(legacyKey, options)
  if (!saved.ok) {
    mainLog.warn(`[tavilyCredential] 迁移旧 Tavily 配置失败，已保留原设置: ${saved.error}`)
    setRuntimeTavilyApiKey(legacyKey)
    return { status: 'failed', reason: saved.error, apiKey: legacyKey }
  }

  try {
    clearLegacy()
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    const reason = `安全存储写入成功，但移除 settings.json 旧字段失败: ${detail}`
    mainLog.warn(`[tavilyCredential] ${reason}`)
    setRuntimeTavilyApiKey(legacyKey)
    return { status: 'failed', reason, apiKey: legacyKey }
  }

  setRuntimeTavilyApiKey(legacyKey)
  return { status: 'migrated', apiKey: legacyKey }
}
