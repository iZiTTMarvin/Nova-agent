/**
 * WorkspaceTrustStore — 工作区信任状态持久化 Owner
 *
 * 新工作区默认以受限态运行（fail-closed）；信任记录持久化在 ~/.nova/trusted-workspaces.json，
 * 键为规范化路径（消除 Windows 盘符大小写、尾斜杠与符号链接差异）。
 * 信任状态独立于工具权限规则：信任动作本身不授予任何工具许可。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'fs'
import { isAbsolute, join, parse } from 'path'
import type { WorkspaceTrustStatus } from '../../shared/workspace/types'
import { getNovaHomeDir } from '../settings/novaSettings'
import { atomicWriteFileSync } from '../storage/atomicFile'
import { canonicalizeTargetPath, canonicalWorkspaceKey } from '../permissions/pathAccess'

export interface WorkspaceTrustStorageOptions {
  novaHomeDir?: string
}

interface PersistedTrustEntry {
  canonicalPath: string
  trustedAt: number
  mcpConfigFingerprint?: string
}

const MCP_CONFIG_FINGERPRINT = /^[a-f0-9]{64}$/

interface PersistedTrustFile {
  version: 1
  trusted: Record<string, PersistedTrustEntry>
}

function resolveTrustFile(options?: WorkspaceTrustStorageOptions): { dir: string; filePath: string } {
  const dir = options?.novaHomeDir ?? getNovaHomeDir()
  return { dir, filePath: join(dir, 'trusted-workspaces.json') }
}

function stripTrailingSeparator(normalizedPath: string): string {
  const root = parse(normalizedPath).root
  let current = normalizedPath
  while (current.length > root.length && (current.endsWith('/') || current.endsWith('\\'))) {
    current = current.slice(0, -1)
  }
  return current
}

function canonicalizeRoot(workspaceRoot: string | null | undefined): string | null {
  if (typeof workspaceRoot !== 'string') return null
  const trimmed = workspaceRoot.trim()
  if (!trimmed || !isAbsolute(trimmed)) return null
  const canon = canonicalizeTargetPath(trimmed)
  if (!canon.ok) return null
  return stripTrailingSeparator(canon.path)
}

function readTrustFile(options?: WorkspaceTrustStorageOptions): PersistedTrustFile {
  const { filePath } = resolveTrustFile(options)
  if (!existsSync(filePath)) {
    return { version: 1, trusted: {} }
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { version: 1, trusted: {} }
    }
    const obj = raw as Record<string, unknown>
    if (obj.version !== 1 || !obj.trusted || typeof obj.trusted !== 'object' || Array.isArray(obj.trusted)) {
      return { version: 1, trusted: {} }
    }
    const entries: Record<string, PersistedTrustEntry> = {}
    for (const [key, value] of Object.entries(obj.trusted as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const item = value as Record<string, unknown>
      if (typeof item.canonicalPath !== 'string' || !isAbsolute(item.canonicalPath)) continue
      const trustedAt =
        typeof item.trustedAt === 'number' && Number.isFinite(item.trustedAt)
          ? item.trustedAt
          : 0
      const canonical = canonicalizeRoot(item.canonicalPath)
      if (!canonical) continue
      const normalizedKey = canonicalWorkspaceKey(canonical)
      if (key !== normalizedKey) continue
      const fingerprint = item.mcpConfigFingerprint
      entries[normalizedKey] = {
        canonicalPath: canonical,
        trustedAt,
        ...(typeof fingerprint === 'string' && MCP_CONFIG_FINGERPRINT.test(fingerprint)
          ? { mcpConfigFingerprint: fingerprint }
          : {})
      }
    }
    return { version: 1, trusted: entries }
  } catch {
    return { version: 1, trusted: {} }
  }
}

function writeTrustFile(data: PersistedTrustFile, options?: WorkspaceTrustStorageOptions): void {
  const { dir, filePath } = resolveTrustFile(options)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  atomicWriteFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8')
}

function hasDirectoryEntries(dirPath: string): boolean {
  try {
    if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) return false
    return readdirSync(dirPath).length > 0
  } catch {
    return false
  }
}

/** 探测工作区内受限态拦截的项目可执行配置（只读探测，不执行不导入） */
export function detectWorkspaceExecutableConfigs(workspaceRoot: string | null | undefined): string[] {
  const canonical = canonicalizeRoot(workspaceRoot)
  if (!canonical) return []
  const detected: string[] = []
  if (hasDirectoryEntries(join(canonical, '.nova', 'skills'))) {
    detected.push('.nova/skills')
  }
  if (existsSync(join(canonical, '.nova', 'permissions.json'))) {
    detected.push('.nova/permissions.json')
  }
  if (existsSync(join(canonical, '.nova', 'mcp.json'))) {
    detected.push('.nova/mcp.json')
  }
  if (existsSync(join(canonical, '.nova', 'hooks.json'))) {
    detected.push('.nova/hooks.json')
  }
  if (hasDirectoryEntries(join(canonical, '.nova', 'rules'))) {
    detected.push('.nova/rules')
  }
  return detected
}

/** 工作区是否已获显式信任；缺失、非法或损坏记录均 fail-closed 返回 false */
export function isWorkspaceTrusted(
  workspaceRoot: string | null | undefined,
  options?: WorkspaceTrustStorageOptions
): boolean {
  const canonical = canonicalizeRoot(workspaceRoot)
  if (!canonical) return false
  const data = readTrustFile(options)
  return Object.prototype.hasOwnProperty.call(data.trusted, canonicalWorkspaceKey(canonical))
}

export function isWorkspaceMcpConfigApproved(
  workspaceRoot: string,
  fingerprint: string,
  options?: WorkspaceTrustStorageOptions
): boolean {
  const canonical = canonicalizeRoot(workspaceRoot)
  return canonical !== null && MCP_CONFIG_FINGERPRINT.test(fingerprint)
    && readTrustFile(options).trusted[canonicalWorkspaceKey(canonical)]?.mcpConfigFingerprint === fingerprint
}

export function approveWorkspaceMcpConfig(
  workspaceRoot: string,
  fingerprint: string,
  options?: WorkspaceTrustStorageOptions
): void {
  const canonical = canonicalizeRoot(workspaceRoot)
  if (!canonical || !MCP_CONFIG_FINGERPRINT.test(fingerprint)) throw new Error('无效的工作区 MCP 配置')
  const data = readTrustFile(options)
  const key = canonicalWorkspaceKey(canonical)
  const entry = data.trusted[key]
  if (!entry) throw new Error('请先信任工作区')
  data.trusted[key] = { ...entry, mcpConfigFingerprint: fingerprint }
  writeTrustFile(data, options)
}

export function getWorkspaceTrustStatus(
  workspaceRoot: string | null | undefined,
  options?: WorkspaceTrustStorageOptions
): WorkspaceTrustStatus {
  const canonical = canonicalizeRoot(workspaceRoot)
  if (!canonical) {
    return {
      workspaceRoot: null,
      trusted: false,
      trustedAt: null,
      detectedProjectConfigs: []
    }
  }
  const data = readTrustFile(options)
  const entry = data.trusted[canonicalWorkspaceKey(canonical)]
  return {
    workspaceRoot: canonical,
    trusted: Boolean(entry),
    trustedAt: entry?.trustedAt ?? null,
    detectedProjectConfigs: detectWorkspaceExecutableConfigs(canonical)
  }
}

/** 信任指定工作区（仅记录信任态，绝不自动授予工具许可或导入旧权限） */
export function trustWorkspace(
  workspaceRoot: string,
  options?: WorkspaceTrustStorageOptions
): WorkspaceTrustStatus {
  const canonical = canonicalizeRoot(workspaceRoot)
  if (!canonical) {
    throw new Error('信任工作区需要有效的绝对路径')
  }
  const data = readTrustFile(options)
  const key = canonicalWorkspaceKey(canonical)
  if (!data.trusted[key]) {
    data.trusted[key] = { canonicalPath: canonical, trustedAt: Date.now() }
    writeTrustFile(data, options)
  }
  return getWorkspaceTrustStatus(canonical, options)
}

/** 撤销工作区信任，恢复受限态 */
export function revokeWorkspaceTrust(
  workspaceRoot: string,
  options?: WorkspaceTrustStorageOptions
): WorkspaceTrustStatus {
  const canonical = canonicalizeRoot(workspaceRoot)
  if (!canonical) {
    throw new Error('撤销信任需要有效的绝对路径')
  }
  const data = readTrustFile(options)
  const key = canonicalWorkspaceKey(canonical)
  if (Object.prototype.hasOwnProperty.call(data.trusted, key)) {
    delete data.trusted[key]
    writeTrustFile(data, options)
  }
  return getWorkspaceTrustStatus(canonical, options)
}
