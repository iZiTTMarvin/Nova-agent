/**
 * Nova 全局设置持久化（~/.nova/settings.json）
 *
 * 第三方 skill 来源开关等应用级配置
 * PRD §5.6：扩展为完整用户偏好 schema，含默认模式、bash shell、字体、主题等。
 *
 * 设计要点：
 * - NovaSettings 与 NovaSettingsDto 结构对齐（dto 即 schema）。
 * - 加载时做默认值填充：旧版本单字段 settings.json 会安全升级到完整 schema。
 * - 保存时做 schema 校验：非法值拒绝（如负数字号、未知 theme）。
 * - 迁移函数独立，失败不阻塞启动（回退默认值）。
 */
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { isAbsolute, join } from 'path'
import { homedir } from 'os'
import { atomicWriteFileSync } from '../storage/atomicFile'
import { isInputQueueMode } from '../../shared/session/inputQueue'
import type { Mode, PermissionMode } from '../../shared/session/types'
import type { NovaSettingsDto } from '../../shared/settings/types'
import type { ThirdPartySkillSources } from '../../shared/skills/types'
import { normalizeSkillId } from '../../shared/skills/identity'

/** 应用级设置字段（与 NovaSettingsDto 完全对齐） */
export type NovaSettings = NovaSettingsDto

/** 当前 settings schema 版本（用于未来迁移） */
const CURRENT_SETTINGS_VERSION = 4

/** 默认值：所有字段的兜底 */
export const DEFAULT_NOVA_SETTINGS: NovaSettings = {
  thirdPartySkillSources: { agents: false, claude: false },
  defaultMode: 'default',
  runningEnterAction: 'steer',
  pilotSkillIds: [],
  pilotSkillGuideSeen: false,
  pilotEntryGuideDismissed: false,
  defaultPermissionMode: 'auto',
  defaultShell: '',
  persistentShellSessions: true,
  maxToolRounds: null,
  editorFontSize: 13,
  editorFontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
  theme: 'system',
  streamSmoothness: 'smooth',
  diffAutoExpand: false,
  lastProjectPath: null,
  defaultWorkspacePath: null,
  snapshotRetentionDays: 30,
  webSearchTavilyApiKey: undefined,
  notificationsEnabled: true,
  notifyOnlyWhenUnfocused: true,
  codeIndexEnabled: false,
  memoryEnabled: false,
  memorySearchLimit: 10,
  memoryScoreFloor: 0.15,
  memoryReconcileOnSearch: false,
  memoryCaptureEnabled: true,
  memoryEpisodicSummaryEnabled: true,
  memoryAutoExtractEnabled: false,
  runTreeBudget: null
}

/** 返回 ~/.nova 目录路径 */
export function getNovaHomeDir(): string {
  return join(homedir(), '.nova')
}

/**
 * 解析「默认工作区」的生效路径：配置为空时回落 ~/.nova/workspace。
 * 只负责解析，不创建目录、不建会话。
 */
export function resolveDefaultWorkspacePath(settings?: NovaSettings): string {
  const configured = settings?.defaultWorkspacePath?.trim()
  return configured || join(getNovaHomeDir(), 'workspace')
}

function getSettingsPath(): string {
  return join(getNovaHomeDir(), 'settings.json')
}

/**
 * 把任意未知结构的磁盘数据迁移 + 默认值填充为完整 NovaSettings。
 *
 * 迁移逻辑：
 * - 无 settingsVersion 视为 v0。
 * - v0 → v1：补全所有新增字段为默认值。
 * - 逐字段用默认值兜底（即便 v1 也可能有字段缺失，防御性填充）。
 */
function migrateAndFill(raw: unknown): NovaSettings {
  const obj = (raw ?? {}) as Record<string, unknown>
  const result: NovaSettings = { ...DEFAULT_NOVA_SETTINGS }
  const version = typeof obj.settingsVersion === 'number' ? obj.settingsVersion : 0

  // 逐字段安全填充：只在类型合法时采用磁盘值，否则用默认值
  // 旧版 loadThirdPartySkills 布尔值不迁移：第三方技能改为按来源逐项同意，升级后默认关闭。
  const sources = normalizeThirdPartySkillSources(obj.thirdPartySkillSources)
  if (sources) result.thirdPartySkillSources = sources
  result.pilotSkillIds = normalizePilotSkillIds(obj.pilotSkillIds)
  result.pilotSkillGuideSeen = obj.pilotSkillGuideSeen === true
  result.pilotEntryGuideDismissed = obj.pilotEntryGuideDismissed === true
  // 旧 Mode 含 auto：迁为 default，并保留其自动权限语义；旧 compose 归一为 pilot。
  let migratedAutoMode = false
  if (obj.defaultMode === 'auto') {
    result.defaultMode = 'default'
    migratedAutoMode = true
  } else if (obj.defaultMode === 'plan' || obj.defaultMode === 'default' || obj.defaultMode === 'pilot') {
    result.defaultMode = obj.defaultMode as Mode
  } else if (obj.defaultMode === 'compose') {
    result.defaultMode = 'pilot'
  }
  if (
    obj.defaultPermissionMode === 'request_approval' ||
    obj.defaultPermissionMode === 'auto' ||
    obj.defaultPermissionMode === 'full_access'
  ) {
    result.defaultPermissionMode = obj.defaultPermissionMode as PermissionMode
  } else if (obj.permissionPolicy === 'ask') {
    result.defaultPermissionMode = 'request_approval'
  } else if (obj.permissionPolicy === 'auto') {
    result.defaultPermissionMode = 'auto'
  } else if (migratedAutoMode) {
    result.defaultPermissionMode = 'auto'
  }
  if (isInputQueueMode(obj.runningEnterAction)) {
    result.runningEnterAction = obj.runningEnterAction
  } else if (obj.runningEnterAction !== undefined) {
    console.warn('[novaSettings] runningEnterAction 无效，使用默认值')
  }
  if (typeof obj.defaultShell === 'string') {
    result.defaultShell = obj.defaultShell
  }
  if (typeof obj.persistentShellSessions === 'boolean') {
    result.persistentShellSessions = obj.persistentShellSessions
  }
  // v3 → v4：maxToolRounds 从「够数就停」改为「默认不限制，死循环由循环检测兜底」。
  // 磁盘上的 v3 旧值（绝大多数是默认 100）一律迁为 null；v4 起用户显式设置才保留。
  if (version >= CURRENT_SETTINGS_VERSION) {
    if (obj.maxToolRounds === null) {
      result.maxToolRounds = null
    } else if (
      typeof obj.maxToolRounds === 'number' &&
      Number.isInteger(obj.maxToolRounds) &&
      obj.maxToolRounds >= 1 &&
      obj.maxToolRounds <= 1000
    ) {
      result.maxToolRounds = obj.maxToolRounds
    }
  }
  if (typeof obj.editorFontSize === 'number' && Number.isInteger(obj.editorFontSize) && obj.editorFontSize >= 8 && obj.editorFontSize <= 32) {
    result.editorFontSize = obj.editorFontSize
  }
  if (typeof obj.editorFontFamily === 'string' && obj.editorFontFamily.trim()) {
    result.editorFontFamily = obj.editorFontFamily
  }
  if (obj.theme === 'light' || obj.theme === 'dark' || obj.theme === 'system') {
    result.theme = obj.theme
  }
  if (obj.streamSmoothness === 'smooth' || obj.streamSmoothness === 'instant') {
    result.streamSmoothness = obj.streamSmoothness
  }
  if (typeof obj.diffAutoExpand === 'boolean') {
    result.diffAutoExpand = obj.diffAutoExpand
  }
  if (typeof obj.lastProjectPath === 'string') {
    result.lastProjectPath = obj.lastProjectPath
  }
  if (
    typeof obj.defaultWorkspacePath === 'string' &&
    obj.defaultWorkspacePath.trim() &&
    isAbsolute(obj.defaultWorkspacePath.trim())
  ) {
    result.defaultWorkspacePath = obj.defaultWorkspacePath.trim()
  }
  if (
    typeof obj.snapshotRetentionDays === 'number' &&
    Number.isInteger(obj.snapshotRetentionDays) &&
    obj.snapshotRetentionDays >= 0 &&
    obj.snapshotRetentionDays <= 365
  ) {
    result.snapshotRetentionDays = obj.snapshotRetentionDays
  }
  if (typeof obj.webSearchTavilyApiKey === 'string') {
    result.webSearchTavilyApiKey = obj.webSearchTavilyApiKey
  }
  if (typeof obj.notificationsEnabled === 'boolean') {
    result.notificationsEnabled = obj.notificationsEnabled
  }
  if (typeof obj.notifyOnlyWhenUnfocused === 'boolean') {
    result.notifyOnlyWhenUnfocused = obj.notifyOnlyWhenUnfocused
  }
  if (typeof obj.codeIndexEnabled === 'boolean') {
    result.codeIndexEnabled = obj.codeIndexEnabled
  }
  if (typeof obj.memoryEnabled === 'boolean') {
    result.memoryEnabled = obj.memoryEnabled
  }
  if (
    typeof obj.memorySearchLimit === 'number' &&
    Number.isInteger(obj.memorySearchLimit) &&
    obj.memorySearchLimit >= 1
  ) {
    result.memorySearchLimit = obj.memorySearchLimit
  }
  if (
    typeof obj.memoryScoreFloor === 'number' &&
    obj.memoryScoreFloor >= 0 &&
    obj.memoryScoreFloor <= 1
  ) {
    result.memoryScoreFloor = obj.memoryScoreFloor
  }
  if (typeof obj.memoryReconcileOnSearch === 'boolean') {
    result.memoryReconcileOnSearch = obj.memoryReconcileOnSearch
  }
  if (typeof obj.memoryCaptureEnabled === 'boolean') {
    result.memoryCaptureEnabled = obj.memoryCaptureEnabled
  }
  if (typeof obj.memoryEpisodicSummaryEnabled === 'boolean') {
    result.memoryEpisodicSummaryEnabled = obj.memoryEpisodicSummaryEnabled
  }
  // memoryAutoMergeEnabled 已从 schema 移除；旧 settings.json 中的该字段
  // 在此被显式忽略（migrateAndFill 只按已知字段名填充，未知字段自然丢弃）。
  // v3 → v4：自动提炼开关从 memoryExtractEnabled 改名为 memoryAutoExtractEnabled。
  // 0.1.4 老用户开过这项的话，升级后沿用原值，避免自动提炼静默停止。
  if (version < CURRENT_SETTINGS_VERSION && typeof obj.memoryExtractEnabled === 'boolean') {
    result.memoryAutoExtractEnabled = obj.memoryExtractEnabled
  }
  if (typeof obj.memoryAutoExtractEnabled === 'boolean') {
    result.memoryAutoExtractEnabled = obj.memoryAutoExtractEnabled
  }
  const budget = normalizeRunTreeBudget(obj.runTreeBudget)
  if (budget !== undefined) {
    result.runTreeBudget = budget
  }

  return result
}

function normalizeRunTreeBudget(value: unknown): NovaSettings['runTreeBudget'] | undefined {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const rec = value as Record<string, unknown>
  const out: NonNullable<NovaSettings['runTreeBudget']> = {}
  for (const key of ['maxTotalTokens', 'maxRequests', 'maxSteps', 'maxConcurrentInflight'] as const) {
    const raw = rec[key]
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
      out[key] = raw
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

function normalizeThirdPartySkillSources(value: unknown): ThirdPartySkillSources | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  return { agents: record.agents === true, claude: record.claude === true }
}

function normalizePilotSkillIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids = value.map(normalizeSkillId).filter((id): id is string => id !== null)
  return [...new Set(ids)]
}

/**
 * 校验 patch 的字段合法性。返回错误消息列表（空表示全部合法）。
 * 用于 saveNovaSettings 拒绝非法值。
 */
function validatePatch(patch: Partial<NovaSettings>): string[] {
  const errors: string[] = []
  if ('pilotSkillIds' in patch && !Array.isArray(patch.pilotSkillIds)) {
    errors.push('pilotSkillIds 必须是数组')
  }
  if ('pilotSkillGuideSeen' in patch && typeof patch.pilotSkillGuideSeen !== 'boolean') {
    errors.push('pilotSkillGuideSeen 必须是布尔值')
  }
  if ('pilotEntryGuideDismissed' in patch && typeof patch.pilotEntryGuideDismissed !== 'boolean') {
    errors.push('pilotEntryGuideDismissed 必须是布尔值')
  }
  if ('thirdPartySkillSources' in patch && patch.thirdPartySkillSources !== undefined) {
    const value = patch.thirdPartySkillSources as unknown as Record<string, unknown> | null
    if (!value || typeof value.agents !== 'boolean' || typeof value.claude !== 'boolean') {
      errors.push('thirdPartySkillSources 必须包含布尔值 agents 与 claude')
    }
  }
  if (patch.runningEnterAction !== undefined && !isInputQueueMode(patch.runningEnterAction)) {
    errors.push('runningEnterAction 必须是 steer 或 queue')
  }
  if ('defaultMode' in patch && patch.defaultMode !== undefined) {
    if (!['plan', 'default', 'pilot'].includes(patch.defaultMode)) {
      errors.push('defaultMode 必须是 plan / default / pilot 之一')
    }
  }
  if ('defaultPermissionMode' in patch && patch.defaultPermissionMode !== undefined) {
    if (!['request_approval', 'auto', 'full_access'].includes(patch.defaultPermissionMode)) {
      errors.push('defaultPermissionMode 必须是 request_approval / auto / full_access 之一')
    }
  }
  if ('persistentShellSessions' in patch && patch.persistentShellSessions !== undefined) {
    if (typeof patch.persistentShellSessions !== 'boolean') {
      errors.push('persistentShellSessions 必须是布尔值')
    }
  }
  if ('maxToolRounds' in patch && patch.maxToolRounds !== undefined && patch.maxToolRounds !== null) {
    if (
      typeof patch.maxToolRounds !== 'number' ||
      !Number.isInteger(patch.maxToolRounds) ||
      patch.maxToolRounds < 1 ||
      patch.maxToolRounds > 1000
    ) {
      errors.push('maxToolRounds 必须是 null（不限制）或 1~1000 之间的整数')
    }
  }
  if ('editorFontSize' in patch && patch.editorFontSize !== undefined) {
    if (typeof patch.editorFontSize !== 'number' || !Number.isInteger(patch.editorFontSize) || patch.editorFontSize < 8 || patch.editorFontSize > 32) {
      errors.push('editorFontSize 必须是 8~32 之间的整数')
    }
  }
  if ('theme' in patch && patch.theme !== undefined) {
    if (!['light', 'dark', 'system'].includes(patch.theme)) {
      errors.push('theme 必须是 light / dark / system 之一')
    }
  }
  if ('streamSmoothness' in patch && patch.streamSmoothness !== undefined) {
    if (!['smooth', 'instant'].includes(patch.streamSmoothness)) {
      errors.push('streamSmoothness 必须是 smooth / instant 之一')
    }
  }
  if ('defaultShell' in patch && patch.defaultShell !== undefined && typeof patch.defaultShell !== 'string') {
    errors.push('defaultShell 必须是字符串')
  }
  if ('defaultWorkspacePath' in patch && patch.defaultWorkspacePath !== undefined) {
    if (
      patch.defaultWorkspacePath !== null &&
      (
        typeof patch.defaultWorkspacePath !== 'string' ||
        !patch.defaultWorkspacePath.trim() ||
        !isAbsolute(patch.defaultWorkspacePath.trim())
      )
    ) {
      errors.push('defaultWorkspacePath 必须是绝对路径字符串或 null')
    }
  }
  if ('editorFontFamily' in patch && patch.editorFontFamily !== undefined && typeof patch.editorFontFamily !== 'string') {
    errors.push('editorFontFamily 必须是字符串')
  }
  if ('snapshotRetentionDays' in patch && patch.snapshotRetentionDays !== undefined) {
    if (
      typeof patch.snapshotRetentionDays !== 'number' ||
      !Number.isInteger(patch.snapshotRetentionDays) ||
      patch.snapshotRetentionDays < 0 ||
      patch.snapshotRetentionDays > 365
    ) {
      errors.push('snapshotRetentionDays 必须是 0~365 之间的整数（0 表示关闭自动 GC）')
    }
  }
  if ('webSearchTavilyApiKey' in patch && patch.webSearchTavilyApiKey !== undefined) {
    if (typeof patch.webSearchTavilyApiKey !== 'string') {
      errors.push('webSearchTavilyApiKey 必须是字符串')
    }
  }
  if ('codeIndexEnabled' in patch && patch.codeIndexEnabled !== undefined) {
    if (typeof patch.codeIndexEnabled !== 'boolean') {
      errors.push('codeIndexEnabled 必须是布尔值')
    }
  }
  if ('memoryEnabled' in patch && patch.memoryEnabled !== undefined) {
    if (typeof patch.memoryEnabled !== 'boolean') {
      errors.push('memoryEnabled 必须是布尔值')
    }
  }
  if ('memorySearchLimit' in patch && patch.memorySearchLimit !== undefined) {
    if (
      typeof patch.memorySearchLimit !== 'number' ||
      !Number.isInteger(patch.memorySearchLimit) ||
      patch.memorySearchLimit < 1
    ) {
      errors.push('memorySearchLimit 必须是正整数')
    }
  }
  if ('memoryScoreFloor' in patch && patch.memoryScoreFloor !== undefined) {
    if (
      typeof patch.memoryScoreFloor !== 'number' ||
      patch.memoryScoreFloor < 0 ||
      patch.memoryScoreFloor > 1
    ) {
      errors.push('memoryScoreFloor 必须是 0~1 之间的数')
    }
  }
  if ('memoryReconcileOnSearch' in patch && patch.memoryReconcileOnSearch !== undefined) {
    if (typeof patch.memoryReconcileOnSearch !== 'boolean') {
      errors.push('memoryReconcileOnSearch 必须是布尔值')
    }
  }
  if ('memoryCaptureEnabled' in patch && patch.memoryCaptureEnabled !== undefined) {
    if (typeof patch.memoryCaptureEnabled !== 'boolean') {
      errors.push('memoryCaptureEnabled 必须是布尔值')
    }
  }
  if ('memoryEpisodicSummaryEnabled' in patch && patch.memoryEpisodicSummaryEnabled !== undefined) {
    if (typeof patch.memoryEpisodicSummaryEnabled !== 'boolean') {
      errors.push('memoryEpisodicSummaryEnabled 必须是布尔值')
    }
  }
  if ('memoryAutoExtractEnabled' in patch && patch.memoryAutoExtractEnabled !== undefined) {
    if (typeof patch.memoryAutoExtractEnabled !== 'boolean') {
      errors.push('memoryAutoExtractEnabled 必须是布尔值')
    }
  }
  if ('runTreeBudget' in patch && patch.runTreeBudget !== undefined && patch.runTreeBudget !== null) {
    if (typeof patch.runTreeBudget !== 'object' || Array.isArray(patch.runTreeBudget)) {
      errors.push('runTreeBudget 必须是对象或 null')
    } else {
      const rec = patch.runTreeBudget as Record<string, unknown>
      for (const key of ['maxTotalTokens', 'maxRequests', 'maxSteps', 'maxConcurrentInflight'] as const) {
        const val = rec[key]
        if (val !== undefined && (typeof val !== 'number' || !Number.isInteger(val) || val < 1)) {
          errors.push(`runTreeBudget.${key} 必须是正整数`)
        }
      }
    }
  }
  return errors
}

/** 读取设置；文件不存在或解析失败时返回默认值（迁移 + 填充后） */
export function loadNovaSettings(): NovaSettings {
  const path = getSettingsPath()
  if (!existsSync(path)) {
    return { ...DEFAULT_NOVA_SETTINGS }
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8'))
    return migrateAndFill(raw)
  } catch {
    // 解析失败：回退默认值，不阻塞启动
    return { ...DEFAULT_NOVA_SETTINGS }
  }
}

/**
 * 首次运行初始化：全新安装落盘领航默认模式并开启记忆。
 * 无设置文件但有历史会话的用户保持原默认值。
 */
export function initializeNovaSettingsForFirstRun(options: { hasHistorySessions: () => boolean }): void {
  // 先查设置文件：常规启动到此即返回，不触发会话目录扫描
  if (existsSync(getSettingsPath()) || options.hasHistorySessions()) return
  saveNovaSettings({ defaultMode: 'pilot', memoryEnabled: true })
}

/**
 * 合并写入设置。
 * 保存前校验 patch 字段合法性，非法值抛错（含具体字段提示）。
 * 写盘时附带 settingsVersion，供未来迁移识别。
 */
export function saveNovaSettings(patch: Partial<NovaSettings>): NovaSettings {
  const errors = validatePatch(patch)
  if (errors.length > 0) {
    throw new Error(`设置校验失败：${errors.join('；')}`)
  }

  const dir = getNovaHomeDir()
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  const current = loadNovaSettings()
  const next: NovaSettings & { settingsVersion?: number } = {
    ...current,
    ...patch,
    pilotSkillIds: normalizePilotSkillIds(patch.pilotSkillIds ?? current.pilotSkillIds),
    settingsVersion: CURRENT_SETTINGS_VERSION
  }
  // 与会话、模型配置一致走原子写：写一半崩溃不该让用户的全部设置静默消失
  atomicWriteFileSync(getSettingsPath(), JSON.stringify(next, null, 2), 'utf-8')
  // 返回不含 settingsVersion 的纯净 dto
  const { settingsVersion: _drop, ...dto } = next
  return dto as NovaSettings
}
