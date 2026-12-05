/**
 * PermissionService — 权限规则持久化服务
 *
 * 持久化策略：
 * - 全局规则：~/.nova/permissions.json
 * - 项目规则：~/.nova/project-permissions/<canonicalWorkspaceKeySha256>.json
 *
 * 仓库内 `<projectPath>/.nova/permissions.json` 不再自动生效；
 * 项目记录始终存储在 Nova 用户配置目录并按规范化真实路径隔离。
 */
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { isAbsolute, join, parse } from 'path'
import {
  computePermissionRuleId,
  createPermissionRule,
  type PermissionBehavior,
  type PermissionRule
} from './PermissionRule'
import type {
  LegacyPermissionImportResult,
  LegacyPermissionInspectItem,
  LegacyPermissionInspectResult
} from '../../shared/permissions/types'
import { atomicWriteFileSync } from '../storage/atomicFile'
import { getNovaHomeDir } from '../settings/novaSettings'
import {
  canonicalizeTargetPath,
  canonicalWorkspaceKey,
  deriveWorkspaceKeyHash
} from './pathAccess'

export interface PermissionStorageOptions {
  novaHomeDir?: string
}

function resolveNovaHomeDir(options?: PermissionStorageOptions): string {
  return options?.novaHomeDir ?? getNovaHomeDir()
}

function resolveGlobalFile(options?: PermissionStorageOptions): { dir: string; filePath: string } {
  const dir = resolveNovaHomeDir(options)
  return { dir, filePath: join(dir, 'permissions.json') }
}

function stripTrailingSeparator(normalizedPath: string): string {
  const root = parse(normalizedPath).root
  let current = normalizedPath
  while (current.length > root.length && (current.endsWith('/') || current.endsWith('\\'))) {
    current = current.slice(0, -1)
  }
  return current
}

/** 规范化绝对项目路径；非绝对或空路径返回 null */
export function canonicalizePermissionProjectPath(projectPath: string | null | undefined): string | null {
  if (typeof projectPath !== 'string') return null
  const trimmed = projectPath.trim()
  if (!trimmed || !isAbsolute(trimmed)) return null
  const canon = canonicalizeTargetPath(trimmed)
  if (!canon.ok) return null
  return stripTrailingSeparator(canon.path)
}

/** 计算指定项目在用户配置目录下的权限文件路径 */
export function resolveProjectPermissionFilePath(
  projectPath: string,
  options?: PermissionStorageOptions
): string | null {
  const canonicalProject = canonicalizePermissionProjectPath(projectPath)
  if (!canonicalProject) return null
  const dir = join(resolveNovaHomeDir(options), 'project-permissions')
  return join(dir, `${deriveWorkspaceKeyHash(canonicalProject)}.json`)
}

function readOptionalNonEmptyString(
  record: Record<string, unknown>,
  field: 'commandPrefix' | 'commandRegex' | 'filePath' | 'description'
): { ok: true; value?: string } | { ok: false } {
  const raw = record[field]
  if (raw === undefined) return { ok: true }
  if (typeof raw !== 'string') return { ok: false }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false }
  return { ok: true, value: trimmed }
}

function parsePersistedRule(
  raw: unknown,
  expectedScope: 'global' | 'project',
  expectedProjectPath?: string
): PermissionRule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const candidate = raw as Record<string, unknown>

  if (typeof candidate.toolName !== 'string' || candidate.toolName.trim().length === 0) {
    return null
  }
  const toolName = candidate.toolName.trim()

  if (candidate.behavior !== 'allow' && candidate.behavior !== 'deny') {
    return null
  }
  const behavior: PermissionBehavior = candidate.behavior

  if (candidate.scope !== expectedScope) {
    return null
  }

  if (candidate.id !== undefined && (typeof candidate.id !== 'string' || candidate.id.trim().length === 0)) {
    return null
  }

  let boundProjectPath: string | undefined
  if (expectedScope === 'project') {
    if (!expectedProjectPath) return null
    if (candidate.projectPath !== undefined) {
      if (typeof candidate.projectPath !== 'string' || !isAbsolute(candidate.projectPath.trim())) {
        return null
      }
      if (canonicalWorkspaceKey(candidate.projectPath) !== canonicalWorkspaceKey(expectedProjectPath)) {
        return null
      }
    }
    boundProjectPath = expectedProjectPath
  } else if (candidate.projectPath !== undefined) {
    return null
  }

  const commandPrefix = readOptionalNonEmptyString(candidate, 'commandPrefix')
  const commandRegex = readOptionalNonEmptyString(candidate, 'commandRegex')
  const filePath = readOptionalNonEmptyString(candidate, 'filePath')
  const description = readOptionalNonEmptyString(candidate, 'description')
  if (!commandPrefix.ok || !commandRegex.ok || !filePath.ok || !description.ok) {
    return null
  }

  const createdAt =
    typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt)
      ? candidate.createdAt
      : 0

  const id = computePermissionRuleId(expectedScope, toolName, behavior, {
    commandPrefix: commandPrefix.value,
    commandRegex: commandRegex.value,
    filePath: filePath.value
  })

  return {
    id,
    toolName,
    behavior,
    scope: expectedScope,
    ...(boundProjectPath ? { projectPath: boundProjectPath } : {}),
    ...(commandPrefix.value ? { commandPrefix: commandPrefix.value } : {}),
    ...(commandRegex.value ? { commandRegex: commandRegex.value } : {}),
    ...(filePath.value ? { filePath: filePath.value } : {}),
    ...(description.value ? { description: description.value } : {}),
    createdAt
  }
}

/** 读取并校验持久化规则文件（文件不存在、格式损坏或结构越界均安全降级） */
function readValidatedRulesFile(
  filePath: string,
  expectedScope: 'global' | 'project',
  expectedProjectPath?: string
): PermissionRule[] {
  if (!existsSync(filePath)) return []
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf-8'))
    if (!Array.isArray(raw)) return []
    const rules: PermissionRule[] = []
    for (const item of raw) {
      const parsed = parsePersistedRule(item, expectedScope, expectedProjectPath)
      if (parsed) rules.push(parsed)
    }
    if (rules.length !== raw.length) {
      console.warn(`[permissions] 已忽略 ${raw.length - rules.length} 条无效或越界权限规则`)
    }
    return rules
  } catch {
    return []
  }
}

function writeRulesFile(filePath: string, dir: string, rules: PermissionRule[]): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  atomicWriteFileSync(filePath, JSON.stringify(rules, null, 2), 'utf-8')
}

/** 列出全局 + 指定项目的所有规则 */
export function listPermissionRules(
  projectPath: string | null,
  options?: PermissionStorageOptions
): PermissionRule[] {
  const globalRules = listGlobalRules(options)
  const projectRules = projectPath ? listProjectRules(projectPath, options) : []
  return [...projectRules, ...globalRules]
}

/** 列出全局规则 */
export function listGlobalRules(options?: PermissionStorageOptions): PermissionRule[] {
  const { filePath } = resolveGlobalFile(options)
  return readValidatedRulesFile(filePath, 'global')
}

/** 列出指定项目的规则（仅来自用户配置目录，绝不读取仓库内旧文件） */
export function listProjectRules(
  projectPath: string,
  options?: PermissionStorageOptions
): PermissionRule[] {
  const canonicalProject = canonicalizePermissionProjectPath(projectPath)
  if (!canonicalProject) return []
  const filePath = resolveProjectPermissionFilePath(canonicalProject, options)
  if (!filePath) return []
  return readValidatedRulesFile(filePath, 'project', canonicalProject)
}

/**
 * 新增/更新一条规则（upsert 语义：相同 id 覆盖）。
 * 项目级规则统一以规范化路径落盘在用户配置目录下。
 */
export function upsertPermissionRule(
  input: {
    toolName: PermissionRule['toolName']
    behavior: PermissionRule['behavior']
    scope: PermissionRule['scope']
    projectPath?: string
    commandPrefix?: string
    commandRegex?: string
    filePath?: string
    description?: string
  },
  options?: PermissionStorageOptions
): PermissionRule {
  if (input.behavior !== 'allow' && input.behavior !== 'deny') {
    throw new Error('权限规则 behavior 只能是 allow 或 deny')
  }
  if (input.scope !== 'global' && input.scope !== 'project') {
    throw new Error('权限规则 scope 只能是 global 或 project')
  }
  if (typeof input.toolName !== 'string' || input.toolName.trim().length === 0) {
    throw new Error('权限规则缺少有效的 toolName')
  }

  let canonicalProject: string | undefined
  if (input.scope === 'project') {
    const resolved = canonicalizePermissionProjectPath(input.projectPath)
    if (!resolved) {
      throw new Error('项目级规则必须提供合法绝对路径的 projectPath')
    }
    canonicalProject = resolved
  }

  const rule = createPermissionRule({
    toolName: input.toolName.trim(),
    behavior: input.behavior,
    scope: input.scope,
    ...(canonicalProject ? { projectPath: canonicalProject } : {}),
    ...(input.commandPrefix?.trim() ? { commandPrefix: input.commandPrefix.trim() } : {}),
    ...(input.commandRegex?.trim() ? { commandRegex: input.commandRegex.trim() } : {}),
    ...(input.filePath?.trim() ? { filePath: input.filePath.trim() } : {}),
    ...(input.description?.trim() ? { description: input.description.trim() } : {})
  })

  if (input.scope === 'project' && canonicalProject) {
    const dir = join(resolveNovaHomeDir(options), 'project-permissions')
    const filePath = join(dir, `${deriveWorkspaceKeyHash(canonicalProject)}.json`)
    const existing = readValidatedRulesFile(filePath, 'project', canonicalProject)
    const next = [...existing.filter(r => r.id !== rule.id), rule]
    writeRulesFile(filePath, dir, next)
    return rule
  }

  const { dir, filePath } = resolveGlobalFile(options)
  const existing = readValidatedRulesFile(filePath, 'global')
  const next = [...existing.filter(r => r.id !== rule.id), rule]
  writeRulesFile(filePath, dir, next)
  return rule
}

/** 按 id 删除规则（同时检查全局与项目用户配置存储） */
export function deletePermissionRule(
  ruleId: string,
  projectPath: string | null,
  options?: PermissionStorageOptions
): boolean {
  let removed = false

  const { dir: globalDir, filePath: globalFile } = resolveGlobalFile(options)
  const globalRules = readValidatedRulesFile(globalFile, 'global')
  const filteredGlobal = globalRules.filter(r => r.id !== ruleId)
  if (filteredGlobal.length !== globalRules.length) {
    writeRulesFile(globalFile, globalDir, filteredGlobal)
    removed = true
  }

  const canonicalProject = canonicalizePermissionProjectPath(projectPath)
  if (canonicalProject) {
    const projectDir = join(resolveNovaHomeDir(options), 'project-permissions')
    const projectFile = join(projectDir, `${deriveWorkspaceKeyHash(canonicalProject)}.json`)
    const projectRules = readValidatedRulesFile(projectFile, 'project', canonicalProject)
    const filteredProject = projectRules.filter(r => r.id !== ruleId)
    if (filteredProject.length !== projectRules.length) {
      writeRulesFile(projectFile, projectDir, filteredProject)
      removed = true
    }
  }

  return removed
}

function legacyProjectPermissionFilePath(canonicalProject: string): string {
  return join(canonicalProject, '.nova', 'permissions.json')
}

interface ParsedLegacyCandidate {
  id: string
  toolName: string
  behavior: PermissionBehavior
  commandPrefix?: string
  commandRegex?: string
  filePath?: string
  description?: string
}

/**
 * 校验旧仓库 `.nova/permissions.json` 中的单条记录。
 * 明确拒绝 scope=global 提权、跨项目 projectPath 篡改与结构非法字段。
 */
function parseLegacyRuleCandidate(
  raw: unknown,
  canonicalProject: string
): ParsedLegacyCandidate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const candidate = raw as Record<string, unknown>

  if (typeof candidate.toolName !== 'string' || candidate.toolName.trim().length === 0) {
    return null
  }
  const toolName = candidate.toolName.trim()

  if (candidate.behavior !== 'allow' && candidate.behavior !== 'deny') {
    return null
  }
  const behavior: PermissionBehavior = candidate.behavior

  // 显式拒绝 global 或未知 scope，只允许 project（旧文件缺省 scope 时拒绝以保证严格校验）
  if (candidate.scope !== 'project') {
    return null
  }

  if (candidate.projectPath !== undefined) {
    if (typeof candidate.projectPath !== 'string' || !isAbsolute(candidate.projectPath.trim())) {
      return null
    }
    if (canonicalWorkspaceKey(candidate.projectPath) !== canonicalWorkspaceKey(canonicalProject)) {
      return null
    }
  }

  const commandPrefix = readOptionalNonEmptyString(candidate, 'commandPrefix')
  const commandRegex = readOptionalNonEmptyString(candidate, 'commandRegex')
  const filePath = readOptionalNonEmptyString(candidate, 'filePath')
  const description = readOptionalNonEmptyString(candidate, 'description')
  if (!commandPrefix.ok || !commandRegex.ok || !filePath.ok || !description.ok) {
    return null
  }

  const id = computePermissionRuleId('project', toolName, behavior, {
    commandPrefix: commandPrefix.value,
    commandRegex: commandRegex.value,
    filePath: filePath.value
  })

  return {
    id,
    toolName,
    behavior,
    ...(commandPrefix.value ? { commandPrefix: commandPrefix.value } : {}),
    ...(commandRegex.value ? { commandRegex: commandRegex.value } : {}),
    ...(filePath.value ? { filePath: filePath.value } : {}),
    ...(description.value ? { description: description.value } : {})
  }
}

/**
 * 只读审阅仓库内旧 `.nova/permissions.json`。
 * 不会写入任何规则，也不改变生效授权。
 */
export function inspectLegacyProjectPermissions(
  projectPath: string | null,
  options?: PermissionStorageOptions
): LegacyPermissionInspectResult {
  const canonicalProject = canonicalizePermissionProjectPath(projectPath)
  if (!canonicalProject) {
    return { exists: false, projectPath: null, items: [], rejectedCount: 0, parseError: null }
  }

  const legacyFile = legacyProjectPermissionFilePath(canonicalProject)
  if (!existsSync(legacyFile)) {
    return { exists: false, projectPath: canonicalProject, items: [], rejectedCount: 0, parseError: null }
  }

  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(readFileSync(legacyFile, 'utf-8'))
  } catch {
    return {
      exists: true,
      projectPath: canonicalProject,
      items: [],
      rejectedCount: 0,
      parseError: '旧项目权限文件 JSON 格式损坏，无法解析'
    }
  }

  if (!Array.isArray(parsedRaw)) {
    return {
      exists: true,
      projectPath: canonicalProject,
      items: [],
      rejectedCount: 0,
      parseError: '旧项目权限文件格式无效（应为规则数组）'
    }
  }

  const existingIds = new Set(listProjectRules(canonicalProject, options).map(rule => rule.id))
  const seenCandidateIds = new Set<string>()
  const items: LegacyPermissionInspectItem[] = []
  let rejectedCount = 0

  for (const rawEntry of parsedRaw) {
    const candidate = parseLegacyRuleCandidate(rawEntry, canonicalProject)
    if (!candidate) {
      rejectedCount += 1
      continue
    }
    if (seenCandidateIds.has(candidate.id)) continue
    seenCandidateIds.add(candidate.id)
    items.push({
      ...candidate,
      alreadyExists: existingIds.has(candidate.id)
    })
  }

  return {
    exists: true,
    projectPath: canonicalProject,
    items,
    rejectedCount,
    parseError: null
  }
}

/**
 * 按用户显式勾选的规则 ID，将旧项目权限导入到用户配置目录的项目作用域。
 * 重复规则跳过；不存在或越界 ID 记入 rejectedIds；旧仓库文件保持原样不自动生效。
 */
export function importLegacyProjectPermissions(
  projectPath: string,
  selectedRuleIds: readonly string[],
  options?: PermissionStorageOptions
): LegacyPermissionImportResult {
  const inspection = inspectLegacyProjectPermissions(projectPath, options)
  if (inspection.parseError) {
    return {
      imported: [],
      skippedDuplicateIds: [],
      rejectedIds: [...selectedRuleIds],
      parseError: inspection.parseError
    }
  }
  if (!inspection.exists || !inspection.projectPath) {
    return {
      imported: [],
      skippedDuplicateIds: [],
      rejectedIds: [...selectedRuleIds],
      parseError: '未找到旧项目权限文件'
    }
  }

  const byId = new Map(inspection.items.map(item => [item.id, item]))
  const existingIds = new Set(listProjectRules(inspection.projectPath, options).map(rule => rule.id))
  const requestedUnique = Array.from(new Set(selectedRuleIds))
  const imported: PermissionRule[] = []
  const skippedDuplicateIds: string[] = []
  const rejectedIds: string[] = []

  for (const ruleId of requestedUnique) {
    const candidate = byId.get(ruleId)
    if (!candidate) {
      rejectedIds.push(ruleId)
      continue
    }
    if (existingIds.has(candidate.id)) {
      skippedDuplicateIds.push(candidate.id)
      continue
    }
    const created = upsertPermissionRule(
      {
        toolName: candidate.toolName,
        behavior: candidate.behavior,
        scope: 'project',
        projectPath: inspection.projectPath,
        ...(candidate.commandPrefix ? { commandPrefix: candidate.commandPrefix } : {}),
        ...(candidate.commandRegex ? { commandRegex: candidate.commandRegex } : {}),
        ...(candidate.filePath ? { filePath: candidate.filePath } : {}),
        ...(candidate.description ? { description: candidate.description } : {})
      },
      options
    )
    existingIds.add(created.id)
    imported.push(created)
  }

  return {
    imported,
    skippedDuplicateIds,
    rejectedIds,
    parseError: null
  }
}
