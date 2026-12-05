/**
 * workspaceHandler — 工作区单一事实源 IPC（PRD §5.1）
 *
 * 注册所有 workspace:* 命令并负责把 workspace:changed 事件推给 renderer。
 * 所有命令都委托给 WorkspaceService，handler 本身无业务逻辑。
 */
import { BrowserWindow, shell } from 'electron'
import { existsSync, statSync } from 'fs'
import { handle } from './secureIpc'
import {
  WORKSPACE_GET,
  WORKSPACE_SEARCH_FILES,
  WORKSPACE_SELECT_PROJECT,
  WORKSPACE_CREATE_SESSION,
  WORKSPACE_DELETE_SESSION,
  WORKSPACE_RENAME_SESSION,
  WORKSPACE_SET_SESSION_PINNED,
  WORKSPACE_SELECT_SESSION,
  WORKSPACE_SET_MODE,
  WORKSPACE_SET_PERMISSION_MODE,
  WORKSPACE_SET_REASONING_EFFORT,
  WORKSPACE_SET_SESSION_MODEL,
  WORKSPACE_READ_ACTIVE_PLAN,
  WORKSPACE_OPEN_DIRECTORY,
  WORKSPACE_SWITCH_BRANCH,
  WORKSPACE_BUMP_MESSAGES_REVISION,
  WORKSPACE_SELECT_DEFAULT,
  WORKSPACE_GET_TRUST,
  WORKSPACE_SET_TRUST,
  WORKSPACE_CHANGED
} from '../../shared/ipc/channels'
import type {
  GetWorkspaceTrustParams,
  SetWorkspaceTrustParams,
  WorkspaceState
} from '../../shared/workspace/types'
import { searchWorkspaceFiles } from '../services/fileSearchService'
import { getWorkspaceService } from '../services/WorkspaceService'
import { closeWorkspaceMcpHost } from '../services/McpServiceHost'
import { refreshSkillsAfterMutation } from '../services/SkillServiceHost'
import {
  isWithinRegisteredWorkspace,
  resolveRegisteredWorkspaceRoot
} from '../services/workspaceScope'
import { canonicalizeTargetPath } from '../../runtime/permissions/pathAccess'
import { loadWorkspaceMcpConfig } from '../../runtime/mcp'
import {
  approveWorkspaceMcpConfig,
  getWorkspaceTrustStatus,
  isWorkspaceMcpConfigApproved,
  revokeWorkspaceTrust,
  trustWorkspace
} from '../../runtime/workspace'

function getTrustWithPendingMcp(workspaceRoot: string) {
  const status = getWorkspaceTrustStatus(workspaceRoot)
  if (!status.trusted || !status.workspaceRoot || !status.detectedProjectConfigs.includes('.nova/mcp.json')) return status
  const config = loadWorkspaceMcpConfig({ workspaceRoot: status.workspaceRoot, trustedWorkspace: true })
  if (config.servers.length === 0 || isWorkspaceMcpConfigApproved(status.workspaceRoot, config.fingerprint)) return status
  return { ...status, pendingMcpConfigFingerprint: config.fingerprint }
}

export function registerWorkspaceHandler(getMainWindow: () => BrowserWindow | null): void {
  const service = getWorkspaceService()

  // 注入广播：workspace 状态变更时推给所有窗口
  service.setBroadcaster((state: WorkspaceState) => {
    const win = getMainWindow()
    // win 可能为 null（启动早期），此时跳过；renderer 启动后会主动 workspace:get 拉取
    if (win && !win.isDestroyed()) {
      win.webContents.send(WORKSPACE_CHANGED, { state })
    }
  })

  handle(WORKSPACE_GET, async () => {
    return service.getState()
  })

  handle(WORKSPACE_SEARCH_FILES, async (_event, params: { workspaceRoot: string; query: string }) => {
    if (typeof params?.workspaceRoot !== 'string' || typeof params?.query !== 'string') {
      throw new Error('workspace:search-files 参数不合法')
    }
    const rawRoot = params.workspaceRoot.trim()
    if (!rawRoot || !existsSync(rawRoot)) {
      throw new Error('workspace:search-files 的工作区目录不存在')
    }
    const registeredRoot = resolveRegisteredWorkspaceRoot(
      service.getRegisteredWorkspaceRoots(),
      rawRoot
    )
    if (!registeredRoot) {
      throw new Error('workspace:search-files 只能搜索已在 Nova 中打开的项目目录')
    }
    return searchWorkspaceFiles(registeredRoot, params.query)
  })

  handle(WORKSPACE_SELECT_PROJECT, async (_event, params?: { path?: string }) => {
    return await service.selectProject(params ?? {})
  })

  handle(WORKSPACE_CREATE_SESSION, async (_event, params: { workspaceRoot: string; mode?: import('../../shared/session').Mode }) => {
    return service.createSession(params)
  })

  handle(WORKSPACE_DELETE_SESSION, async (_event, params: { sessionId: string }) => {
    return service.deleteSession(params.sessionId)
  })

  handle(WORKSPACE_RENAME_SESSION, async (_event, params: { sessionId: string; title: string }) => {
    return service.renameSession(params)
  })

  handle(WORKSPACE_SET_SESSION_PINNED, async (_event, params: { sessionId: string; pinned: boolean }) => {
    return service.setSessionPinned(params)
  })

  handle(WORKSPACE_SELECT_SESSION, async (_event, params: { sessionId: string }) => {
    return service.selectSession(params.sessionId)
  })

  handle(WORKSPACE_SET_MODE, async (_event, params: { mode: import('../../shared/session').Mode; sessionId?: string }) => {
    return service.setMode({
      mode: params.mode,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      source: 'user'
    })
  })

  handle(WORKSPACE_SET_PERMISSION_MODE, async (_event, params: import('../../shared/workspace/types').SetPermissionModeParams) => {
    return service.setPermissionMode(params)
  })

  handle(WORKSPACE_SET_REASONING_EFFORT, async (_event, params: import('../../shared/workspace/types').SetReasoningEffortParams) => {
    return service.setReasoningEffortOverride(params)
  })

  handle(WORKSPACE_SET_SESSION_MODEL, async (_event, params: import('../../shared/workspace/types').SetSessionModelParams) => {
    return service.setSessionModel(params)
  })

  handle(WORKSPACE_READ_ACTIVE_PLAN, async (_event, params: import('../../shared/workspace/types').ReadActivePlanParams) => {
    return service.readActivePlan(params)
  })

  // 只把已打开项目内的目录交给系统；渲染页传来的路径按真实路径核对
  handle(WORKSPACE_OPEN_DIRECTORY, async (_event, params: { path?: unknown }) => {
    const targetPath = typeof params?.path === 'string' ? params.path.trim() : ''
    if (!targetPath) throw new Error('缺少目录路径')
    const resolved = canonicalizeTargetPath(targetPath)
    if (!resolved.ok || !existsSync(resolved.path)) throw new Error('工作区目录不存在')
    if (!statSync(resolved.path).isDirectory()) throw new Error('只能打开目录，不能打开文件')
    if (!isWithinRegisteredWorkspace(service.getRegisteredWorkspaceRoots(), resolved.path)) {
      throw new Error('只能打开已在 Nova 中打开项目的目录')
    }
    const err = await shell.openPath(resolved.path)
    if (err) throw new Error(`无法打开目录：${err}`)
  })

  handle(WORKSPACE_SWITCH_BRANCH, async (_event, params: { sessionId: string; targetMessageId: string }) => {
    return service.switchBranch(params)
  })

  handle(WORKSPACE_BUMP_MESSAGES_REVISION, async () => {
    return service.bumpMessagesRevision()
  })

  handle(WORKSPACE_SELECT_DEFAULT, async () => {
    return service.selectDefaultWorkspace()
  })

  handle(WORKSPACE_GET_TRUST, async (_event, params?: GetWorkspaceTrustParams) => {
    const requested = params?.workspaceRoot
    if (requested === null) {
      return getWorkspaceTrustStatus(null)
    }
    const target = requested ?? service.getState().currentProjectPath
    if (!target) {
      return getWorkspaceTrustStatus(null)
    }
    const registered = resolveRegisteredWorkspaceRoot(service.getRegisteredWorkspaceRoots(), target)
    if (!registered) {
      throw new Error('工作区目录未在 Nova 中打开')
    }
    return getTrustWithPendingMcp(registered)
  })

  handle(WORKSPACE_SET_TRUST, async (_event, params: SetWorkspaceTrustParams) => {
    if (typeof params?.trusted !== 'boolean') {
      throw new Error('workspace:set-trust 缺少有效的 trusted 布尔参数')
    }
    const target = params.workspaceRoot ?? service.getState().currentProjectPath
    if (!target) {
      throw new Error('当前没有打开的项目，无法变更工作区信任状态')
    }
    const registered = resolveRegisteredWorkspaceRoot(service.getRegisteredWorkspaceRoots(), target)
    if (!registered) {
      throw new Error('工作区目录未在 Nova 中打开')
    }
    if (params.mcpConfigFingerprint !== undefined) {
      const status = getTrustWithPendingMcp(registered)
      if (!params.trusted || typeof params.mcpConfigFingerprint !== 'string'
        || params.mcpConfigFingerprint !== status.pendingMcpConfigFingerprint) {
        throw new Error('MCP 配置已变化或工作区未获信任，请重新核对后确认')
      }
      approveWorkspaceMcpConfig(registered, params.mcpConfigFingerprint)
      return getTrustWithPendingMcp(registered)
    }
    if (params.trusted) trustWorkspace(registered)
    if (!params.trusted) {
      revokeWorkspaceTrust(registered)
      await closeWorkspaceMcpHost(registered)
    }
    try {
      refreshSkillsAfterMutation()
    } catch {
      // 技能目录刷新失败不回滚已提交的信任状态，错误留在技能快照中
    }
    return getTrustWithPendingMcp(registered)
  })
}
