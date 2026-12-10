/**
 * permissionHandler — 权限规则持久化 IPC（PRD §5.2）
 *
 * 注册 permission:list / upsert / delete 命令，委托给 PermissionService。
 *
 * 安全约束（PRD §5.2.5）：
 * - 项目级规则的 projectPath 必须是当前打开的项目路径，否则拒绝（防恶意项目静默写规则）。
 * - 当前项目路径从 main 进程全局状态读取，不接受 renderer 传入的任意路径。
 */
import { handle } from './secureIpc'
import { dirname } from 'path'
import { statSync } from 'fs'
import {
  grantSessionPermission,
  hydrateSessionWhitelist
} from '../../runtime/permissions/PermissionManager'
import { getSessionStore } from '../services/SessionStoreHost'
import {
  addSessionPathGrant,
  canonicalizeTargetPath,
  canonicalWorkspaceKey
} from '../../runtime/permissions/pathAccess'
import { assertCanGrantSessionPath } from '../agent/interaction'
import { resolveRegisteredWorkspaceRoot } from '../services/workspaceScope'
import {
  PERMISSION_LIST,
  PERMISSION_UPSERT,
  PERMISSION_DELETE,
  PERMISSION_GRANT_SESSION_SCOPE,
  PERMISSION_GRANT_SESSION_PATH,
  PERMISSION_INSPECT_LEGACY,
  PERMISSION_IMPORT_LEGACY
} from '../../shared/ipc/channels'
import {
  listPermissionRules,
  upsertPermissionRule,
  deletePermissionRule,
  inspectLegacyProjectPermissions,
  importLegacyProjectPermissions
} from '../../runtime/permissions/PermissionService'
import { isWorkspaceTrusted } from '../../runtime/workspace'
import type { PermissionRule } from '../../runtime/permissions/PermissionRule'
import type {
  PermissionRuleDto,
  PermissionListParams,
  PermissionUpsertParams,
  PathAccessKind
} from '../../shared/permissions/types'
import { getWorkspaceService } from '../services/WorkspaceService'

function getCurrentProjectPath(): string | null {
  return getWorkspaceService().getState().currentProjectPath
}

function resolveOptionalRegisteredProjectPath(requested: unknown): string | null {
  const roots = getWorkspaceService().getRegisteredWorkspaceRoots()
  if (requested === null) return null
  if (requested === undefined) {
    const current = getCurrentProjectPath()
    if (!current) return null
    return resolveRegisteredWorkspaceRoot(roots, current)
  }
  if (typeof requested !== 'string' || requested.trim().length === 0) {
    throw new Error('权限请求 projectPath 参数无效')
  }
  const registered = resolveRegisteredWorkspaceRoot(roots, requested.trim())
  if (!registered) {
    throw new Error('项目目录未在 Nova 中打开')
  }
  return registered
}

function resolveRequiredCurrentProjectPath(requested: unknown): string {
  const roots = getWorkspaceService().getRegisteredWorkspaceRoots()
  const currentRaw = getCurrentProjectPath()
  if (!currentRaw) {
    throw new Error('当前没有打开的项目，无法创建项目级权限规则')
  }
  const current = resolveRegisteredWorkspaceRoot(roots, currentRaw)
  if (!current) {
    throw new Error('当前项目目录不可用，无法创建项目级权限规则')
  }
  if (requested !== undefined) {
    if (typeof requested !== 'string' || requested.trim().length === 0) {
      throw new Error('权限请求 projectPath 参数无效')
    }
    const requestedRegistered = resolveRegisteredWorkspaceRoot(roots, requested.trim())
    if (!requestedRegistered || canonicalWorkspaceKey(requestedRegistered) !== canonicalWorkspaceKey(current)) {
      throw new Error('项目级权限规则只能为当前打开的项目创建（安全约束）')
    }
  }
  return current
}

/** runtime PermissionRule → IPC dto */
function toDto(rule: PermissionRule): PermissionRuleDto {
  return { ...rule }
}

function readStringField(input: unknown, field: string): string {
  if (typeof input !== 'object' || input === null) {
    throw new Error('权限请求参数无效')
  }
  const value = (input as Record<string, unknown>)[field]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`权限请求缺少 ${field}`)
  }
  return value
}

function parsePathAccess(value: unknown): PathAccessKind {
  if (value === 'read' || value === 'write') return value
  throw new Error('权限请求 access 无效')
}

export function registerPermissionHandler(): void {
  handle(PERMISSION_LIST, async (_event, params?: PermissionListParams) => {
    const projectPath = resolveOptionalRegisteredProjectPath(params?.projectPath)
    const rules = listPermissionRules(projectPath)
    return rules.map(toDto)
  })

  handle(PERMISSION_UPSERT, async (_event, params: PermissionUpsertParams) => {
    let projectPath: string | undefined
    if (params.scope === 'project') {
      projectPath = resolveRequiredCurrentProjectPath(params.projectPath)
    }

    const rule = upsertPermissionRule({
      toolName: params.toolName,
      behavior: params.behavior,
      scope: params.scope,
      ...(params.scope === 'project' ? { projectPath } : {}),
      ...(params.commandPrefix !== undefined ? { commandPrefix: params.commandPrefix } : {}),
      ...(params.commandRegex !== undefined ? { commandRegex: params.commandRegex } : {}),
      ...(params.filePath !== undefined ? { filePath: params.filePath } : {}),
      ...(params.description !== undefined ? { description: params.description } : {})
    })
    return toDto(rule)
  })

  handle(PERMISSION_DELETE, async (_event, params) => {
    const ruleId = readStringField(params, 'ruleId')
    const projectPath = resolveOptionalRegisteredProjectPath(
      typeof params === 'object' && params !== null
        ? (params as Record<string, unknown>).projectPath
        : undefined
    )
    const deleted = deletePermissionRule(ruleId, projectPath)
    return { deleted }
  })

  handle(PERMISSION_GRANT_SESSION_SCOPE, async (_event, params: unknown) => {
    const sessionId = readStringField(params, 'sessionId')
    const commandPrefix = readStringField(params, 'commandPrefix')
    const session = getSessionStore().addBashSessionAllowPrefix(sessionId, commandPrefix)
    if (session) {
      hydrateSessionWhitelist(sessionId, session.bashSessionAllowPrefixes)
      return
    }
    grantSessionPermission(sessionId, commandPrefix)
  })

  handle(
    PERMISSION_GRANT_SESSION_PATH,
    async (_event, params: unknown) => {
      const sessionId = readStringField(params, 'sessionId')
      const requestId = readStringField(params, 'requestId')
      const canonicalPath = readStringField(params, 'canonicalPath')
      const access = parsePathAccess(
        typeof params === 'object' && params !== null
          ? (params as Record<string, unknown>).access
          : undefined
      )
      const canonical = canonicalizeTargetPath(canonicalPath)
      if (!canonical.ok) {
        throw new Error(canonical.reason)
      }
      assertCanGrantSessionPath({
        sessionId,
        requestId,
        canonicalPath: canonical.path,
        access
      })
      let root = canonical.path
      try {
        if (!statSync(root).isDirectory()) {
          root = dirname(root)
        }
      } catch {
        root = dirname(root)
      }
      addSessionPathGrant(sessionId, {
        canonicalRoot: root,
        access,
        match: 'subtree',
        origin: 'user'
      })
    }
  )

  handle(PERMISSION_INSPECT_LEGACY, async (_event, params?: PermissionListParams) => {
    const projectPath = resolveOptionalRegisteredProjectPath(params?.projectPath)
    return inspectLegacyProjectPermissions(projectPath)
  })

  handle(PERMISSION_IMPORT_LEGACY, async (_event, params: unknown) => {
    if (typeof params !== 'object' || params === null) {
      throw new Error('导入旧项目权限参数无效')
    }
    const obj = params as Record<string, unknown>
    if (!Array.isArray(obj.selectedRuleIds) || !obj.selectedRuleIds.every(id => typeof id === 'string')) {
      throw new Error('selectedRuleIds 必须为字符串数组')
    }
    const projectPath = resolveOptionalRegisteredProjectPath(obj.projectPath)
    if (!projectPath) {
      throw new Error('当前没有打开的项目，无法导入旧项目权限')
    }
    if (!isWorkspaceTrusted(projectPath)) {
      throw new Error('受限工作区不能导入旧项目权限，请先在设置中信任该工作区')
    }
    return importLegacyProjectPermissions(projectPath, obj.selectedRuleIds)
  })
}
