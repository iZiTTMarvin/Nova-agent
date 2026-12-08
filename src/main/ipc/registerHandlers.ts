import { app } from 'electron'
import { join } from 'path'
import { ImageStore } from '../../runtime/storage/ImageStore'
import { handle } from './secureIpc'
import { PING } from '../../shared/ipc/channels'
import { registerConfigHandler } from './configHandler'
import { registerModeHandler } from './modeHandler'
import { registerSessionHandler } from './sessionHandler'
import { registerSkillHandler } from './skillHandler'
import { registerSettingsHandler } from './settingsHandler'
import { registerRulesHandler } from './rulesHandler'
import { registerSubagentsHandler } from './subagentsHandler'
import { registerWorkspaceHandler } from './workspaceHandler'
import { registerGitHandler } from './gitHandler'
import { registerPermissionHandler } from './permissionHandler'
import { registerUpdaterHandler } from './updaterHandler'
import { registerStorageHandler } from './storageHandler'
import { registerMemoryHandler } from './memoryHandler'
import { registerFsHandler } from './fsHandler'
import { isBrowserTestIpcEnabled, registerBrowserHandler } from './browserHandler'
import { initBrowserSessionHost, getBrowserSessionHost } from '../browser'
import { registerEvidenceHandler } from './evidenceHandler'
import { registerImageHandler } from './imageHandler'
import { registerRunHandler } from './runHandler'
import { registerCodeIndexHandler } from './codeIndexHandler'
import { registerSubagentProjectionHandler } from './subagentProjectionHandler'
import { registerProcessHandler } from './processHandler'
import { registerPlanFileHandler } from './planFileHandler'
import { initWorkspaceService } from '../services/WorkspaceService'
import { disposeIdleLoopForSession } from '../agent/turn'
import { getRunCoordinator, initRunCoordinatorHost, convergeRunProtocolTailsOnStartup, reconcileRunCoordinatorOnStartup } from '../services/RunCoordinatorHost'
import { getSubagentLifecycleCoordinator } from '../services/SubagentLifecycleHost'
import { getSubagentDeliveryCoordinator } from '../services/SubagentDeliveryCoordinatorHost'
import { initSubagentProjectionServiceHost } from '../services/SubagentProjectionServiceHost'
import { scheduleMemoryReconcileForWorkspace, setMemoryWorkspaceRootsProvider } from '../services/MemoryServiceHost'
import { closeWorkspaceMcpHost } from '../services/McpServiceHost'
import {
  closeCodeGraphForWorkspace,
  ensureCodeGraphForWorkspace,
  scheduleCodeGraphStartupGc
} from '../services/CodeGraphHost'
import {
  drainAndSchedulePersist,
  cleanupObservationCaptureSession
} from '../services/MemoryConsolidationHost'
import {
  extractOnSessionLeave,
  initializeMemoryExtractHost,
  clearMemoryExtractSession,
  isMemoryExtractEnabled
} from '../services/MemoryExtractHost'
import { getSessionStore } from '../services/SessionStoreHost'
import { alignSkillsToWorkspace } from '../services/SkillServiceHost'
import { recoverInterruptedTurnDraftsOnStartup } from '../../runtime/sessions/turnDraftRecovery'
import { settleSubagentToolCall } from '../../runtime/subagents/toolSettlement'
import { getMainWindow } from '../mainWindowRef'
import { registerDevDiagnosticsHandlers } from './devDiagnosticsHandler'
import { registerDiagnosticsHandler } from './diagnosticsHandler'
import { initializeNovaSettingsForFirstRun, loadNovaSettings } from '../../runtime/settings/novaSettings'
import { initializeMemoryMaintenanceHost } from '../services/MemoryMaintenanceHost'

/**
 * 注册所有主进程与渲染进程的 IPC 命令通信处理器
 * 统一分发并代理各类具体功能处理器
 *
 * 返回 ImageStore 实例：主进程入口需复用它注册 nova-image:// 协议 handler
 * （协议 handler 必须在 createMainWindow 之前注册，与 IPC handler 共用同一落盘实例）。
 * async：控制意图重放先于 run 对账，需在窗口诞生前 await 完成。
 */
export async function registerIpcHandlers(): Promise<ImageStore> {
  // ping/pong 基础连通测试
  handle(PING, async () => {
    return 'pong'
  })

  // 开发环境诊断（event-loop lag 等）
  registerDevDiagnosticsHandlers()
  // 诊断包导出（日志脱敏打包，供用户反馈问题）
  registerDiagnosticsHandler()
  registerUpdaterHandler()

  // 注册模型配置存取 IPC
  registerConfigHandler()

  // 注册运行模式切换 IPC
  registerModeHandler()

  // 注册会话管理与回退操作 IPC（必须在 workspaceHandler 之前，初始化 SessionStore）
  registerSessionHandler()
  // 须在任何会话创建前判定，否则全新安装首个会话会让自己被当成老用户
  initializeNovaSettingsForFirstRun({ hasHistorySessions: () => getSessionStore().list().length > 0 })
  initializeMemoryExtractHost()

  // 注册技能管理 IPC
  registerSkillHandler(getMainWindow)

  // 设置 / 规则 / 子代理 IPC
  registerSettingsHandler(getMainWindow)
  registerRulesHandler()
  registerSubagentsHandler()

  // ── 工作区单一事实源（PRD §5.1） ──
  // SessionStore 已由 registerSessionHandler 初始化，这里构建 WorkspaceService 并注册其 IPC。
  // 启动时从磁盘加载会话列表，让 renderer 首屏即可拿到 availableSessions。
  const workspaceService = initWorkspaceService({
    disposeIdleLoopForSession,
    getSessionStore,
    getMainWindow,
    getRunCoordinator,
    onSessionLeaving: (sessionId, workspaceRoot) => {
      getBrowserSessionHost()?.revokeSession(sessionId)
      if (isMemoryExtractEnabled()) {
        extractOnSessionLeave(sessionId, workspaceRoot)
      } else {
        drainAndSchedulePersist(sessionId, workspaceRoot)
      }
    },
    onSessionCaptureCleanup: (sessionId) => {
      cleanupObservationCaptureSession(sessionId)
    },
    onSessionDeleted: (sessionId) => {
      getBrowserSessionHost()?.disposeSession(sessionId)
      clearMemoryExtractSession(sessionId)
    },
    settleQueuedRelayReservations: (sessionIds) => {
      getSubagentDeliveryCoordinator().settleQueuedRelayReservationsForSessions(sessionIds)
    },
    invalidateBranchDelivery: (sessionId, discardedAnchorMessageIds) => {
      getSubagentLifecycleCoordinator().invalidateBranchDelivery(sessionId, discardedAnchorMessageIds)
    }
  })
  registerCodeIndexHandler(workspaceService, getSessionStore, getMainWindow)
  setMemoryWorkspaceRootsProvider(() => {
    const state = workspaceService.getState()
    return [...new Set([state.currentProjectPath, ...state.availableSessions.map(session => session.workspaceRoot)].filter((root): root is string => !!root))]
  })
  initializeMemoryMaintenanceHost()
  workspaceService.subscribeWorkspaceRootChanges(({ previousRoot, nextRoot }) => {
    alignSkillsToWorkspace(nextRoot)
    scheduleMemoryReconcileForWorkspace(nextRoot)
    if (previousRoot && previousRoot !== nextRoot) {
      void closeCodeGraphForWorkspace(previousRoot).catch((error) => {
        console.error('[CodeGraphHost] 旧工作区释放失败:', error)
      })
      const hasActiveRunInPreviousRoot = getRunCoordinator().listActiveRuns().some((run) => {
        const meta = getSessionStore().loadMetadata(run.sessionId)
        return meta?.workspaceRoot === previousRoot
      })
      if (!hasActiveRunInPreviousRoot) {
        void closeWorkspaceMcpHost(previousRoot).catch((error) => {
          console.error('[McpServiceHost] 旧工作区 MCP 连接释放失败:', error)
        })
      }
    }
    if (!nextRoot) return
    const currentSessionId = workspaceService.getState().currentSessionId
    const currentSession = currentSessionId
      ? getSessionStore().loadMetadata(currentSessionId)
      : null
    if (currentSession?.codeIndexEnabled === true) {
      ensureCodeGraphForWorkspace(nextRoot)
    }
  })
  workspaceService.initOnStartup()
  const startupState = workspaceService.getState()
  const startupSession = startupState.currentSessionId
    ? getSessionStore().loadMetadata(startupState.currentSessionId)
    : null
  // 全局设置只影响新会话；当前会话快照仍启用时也必须维护它正在使用的缓存。
  scheduleCodeGraphStartupGc(
    loadNovaSettings().codeIndexEnabled || startupSession?.codeIndexEnabled === true,
    startupState.currentProjectPath
  )
  registerWorkspaceHandler(getMainWindow)
  // Git 上下文（Composer 分支 chip）：依赖已初始化的 WorkspaceService
  registerGitHandler()
  // 打开 active plan 文件（复用 WorkspaceService 的路径边界校验）
  registerPlanFileHandler()

  // 存储治理 IPC（WS3 后端）
  registerStorageHandler()

  // 权限持久化规则（PRD §5.2）
  registerPermissionHandler()

  // RunCoordinator：权威运行快照 / Interaction Inbox / 启动对账
  // 通知用会话标题查询：SessionStore 摘要不含消息内容；子代理待审批跳转回顶层主会话
  const resolveNotificationTargetSession = (sessionId: string): string => {
    const store = getSessionStore()
    const visited = new Set<string>([sessionId])
    let current = sessionId
    for (;;) {
      const parent = store.loadMetadata(current)?.subagent?.lineage.parentSessionId
      if (!parent || visited.has(parent)) return current
      visited.add(parent)
      current = parent
    }
  }
  const { coordinator } = initRunCoordinatorHost(
    getMainWindow,
    sessionId => getSessionStore().loadMetadata(sessionId)?.title,
    resolveNotificationTargetSession
  )
  // 尾部事件收敛 → 控制意图重放 → run 对账：意图重放基于已含尾部事件的最新快照提交，
  // 否则旧快照序号会在事件日志产生重复并掩埋已落盘的绑定事实；重放又要先于对账，
  // 停止意图先把崩溃残留 running 收敛为 cancelled，对账才把剩余非终态标为 interrupted。
  convergeRunProtocolTailsOnStartup()
  try {
    const replay = await getSubagentLifecycleCoordinator().replayControlIntents()
    if (replay.retained.length > 0) {
      console.error(
        `[subagent] 启动控制意图重放未完成，保留 ${replay.retained.length} 条待下次启动:`,
        replay.retained
      )
    }
  } catch (err) {
    // 意图记录损坏等枚举失败：显式上报，不清除意图；下次启动仍会重放
    console.error('[subagent] 启动控制意图重放失败，意图已保留:', err)
  }
  reconcileRunCoordinatorOnStartup()
  // 用 listRecoverableTurnDraftRuns 枚举所有终态遗留草稿，注入精确结算闭包
  const recoverableRuns = coordinator.listRecoverableTurnDraftRuns()
  const settle = (input: Parameters<typeof settleSubagentToolCall>[1]) =>
    settleSubagentToolCall({ sessionStore: getSessionStore(), runCoordinator: coordinator }, input)
  recoverInterruptedTurnDraftsOnStartup(recoverableRuns, getSessionStore(), coordinator, settle)
  registerRunHandler()
  initSubagentProjectionServiceHost()
  registerSubagentProjectionHandler()
  registerProcessHandler()

  // 跨会话记忆浏览/编辑 IPC
  registerMemoryHandler()

  // 当前项目只读文件浏览（Inspector 文件 tab）
  registerFsHandler()

  // 浏览器宿主先于 IPC 登记装配；未挂页面时仍可 fail closed。
  const browserHost = initBrowserSessionHost()
  registerBrowserHandler({
    getPort: () => getBrowserSessionHost() ?? browserHost,
    getHost: () => getBrowserSessionHost() ?? browserHost,
    enableTestIpc: isBrowserTestIpcEnabled(process.env, app.isPackaged)
  })

  // 图片落盘 IPC + nova-image:// 协议 handler 共用同一 ImageStore 实例。
  // 落盘目录与会话目录同级（sessions/{sessionId}/images/），随会话删除自然清理。
  const imageStore = new ImageStore(join(app.getPath('userData'), 'sessions'))
  registerImageHandler(() => imageStore)
  registerEvidenceHandler()

  return imageStore
}
