import { app, BrowserWindow, Menu, shell, dialog } from 'electron'
// registerSchemesAsPrivileged 必须在 app.whenReady 之前调用，放模块顶层最早执行
import { registerPrivilegedSchemes } from './protocol/privilegedSchemes'
import { registerNovaImageHandler } from './protocol/novaImageProtocol'
import { registerWindowHandler, watchWindowMaximizeState } from './ipc/windowHandler'
import { resolveAppIconPath, resolveAppUserModelId } from './appIcon'
import { join } from 'path'
import { spawn } from 'child_process'
import { registerIpcHandlers } from './ipc/registerHandlers'
import { runStartupStorageGc } from './ipc/storageHandler'
import { cleanupStaleAtomicTmpFiles } from '../runtime/storage/atomicFile'
import { registerAgentHandler } from './ipc/agentHandler'
import { registerLearningHandler } from './ipc/learningHandler'
import { shutdownLearningDatabase } from './learning/LearningDbHost'
import { shutdownLearningKnowledge } from './learning/LearningKnowledgeHost'
import { shutdownPythonSandbox } from './learning/PythonSandboxHost'
import { migrateTavilyApiKeyFromSettings } from './services/tavilyCredentialStore'
import { setTrustedMainWindowContext } from './ipc/secureIpc'
import {
  buildMainWindowCsp,
  isAllowedExternalUrl,
  isAllowedMainWindowNavigation
} from './security/navigationPolicy'
import { createModelClient } from './services/createModelClient'
import { loadModelConfig, loadLlmRegistry } from '../runtime/model/config'
import { resolveActiveModelConfig } from '../shared/config/llmRegistry'
import { resolveCacheProfile } from '../runtime/model/cacheProfile'
import { findRipgrep, setRgAvailable } from '../runtime/tools/find-rg'
import { bindSkillServiceWindow, warmSkillCatalog } from './services/SkillServiceHost'
import { getModelClient, setModelClient } from './services/ModelClientHost'
import { closeMemoryService } from './services/MemoryServiceHost'
import { closeAllCodeGraphs } from './services/CodeGraphHost'
import { closeAllMcpHosts } from './services/McpServiceHost'
import { closeDiffWorker } from './services/DiffWorkerHost'
import { disposeSharedQuickJsCodeRuntime } from '../runtime/code-mode'
import { flushCurrentSessionOnQuit } from './services/MemoryConsolidationHost'
import { shutdownMemoryExtractHost } from './services/MemoryExtractHost'
import { shutdownMemoryMaintenanceHost } from './services/MemoryMaintenanceHost'
import { getWorkspaceService } from './services/WorkspaceService'
import { closeAllSessionIndexes } from '../runtime/sessions/SessionIndexHost'
import { getSessionStore } from './services/SessionStoreHost'
import { processRegistry } from '../runtime/process'
import { ProcessChangeNotifier } from './services/ProcessChangeNotifier'
import { PROCESS_CHANGED } from '../shared/ipc/channels'
import { installMainLoopLagMonitor } from './diagnostics/mainLoopLagMonitor'
import { getMainWindow, setMainWindow } from './mainWindowRef'
import { syncTaskbarWindow } from './services/RunCoordinatorHost'
import { bindWindowStartup } from './windowStartup'
import { bindWebviewPolicy, getBrowserSessionHost } from './browser'
import { initMainLogger, mainLog } from './logger'
import { initAutoUpdater } from './updater'
import { bindRegistryApiKeyCrypto } from '../runtime/model/registryCrypto'
import { decryptApiKeyFromDisk, encryptApiKeyForDisk } from './services/apiKeyStorage'
import {
  interruptActiveSubagentsOnShutdown,
  markSubagentsShuttingDown
} from './services/SubagentLifecycleHost'
import { resetChromiumDiskCaches, markChromiumCachesClean, clearChromiumCachesCleanMarker } from './cacheReset'

/** 退出流程是否已进入同步落盘阶段（可重入守卫） */
let quitInProgress = false
let requestedExitCode = 0

/** 渲染进程崩溃自动恢复次数上限（防循环崩溃） */
const MAX_RENDER_RELOAD_ATTEMPTS = 3
let renderReloadAttempts = 0

/** 获取主窗口实例 */
export { getMainWindow } from './mainWindowRef'

// 注册 nova-image:// scheme 属性。必须在 app.whenReady 之前执行，
// 否则 registerSchemesAsPrivileged 静默失败，图片无法加载。
registerPrivilegedSchemes()

// Windows 的冷启动 GPU 栅格化会等待着色器编译；CPU 栅格化仍保留 GPU 合成与 WebGL。
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-gpu-rasterization')
}

/**
 * 启动时自动载入持久化的模型配置以提供免配直接运行体验
 * 使用 runtime/model/config 模块统一管理配置文件的读取逻辑
 */
function loadModelConfigOnStartup(): void {
  try {
    const config = loadModelConfig(app.getPath('userData'))
    if (config) {
      const client = createModelClient(config)
      const profile = resolveCacheProfile(config.baseUrl, config.modelId, {
        cacheProfile: config.cacheProfile,
        cacheStrategy: config.cacheStrategy
      })
      client.setCacheStrategy(profile.marker === 'cache_control' ? 'anthropic' : 'auto')
      setModelClient(client)
      return
    }
    // 无活跃模型时尝试加载注册表（可能全部未配置 key）
    const registry = loadLlmRegistry(app.getPath('userData'))
    if (registry) {
      const active = resolveActiveModelConfig(registry)
      if (active) {
        const client = createModelClient(active)
        const profile = resolveCacheProfile(active.baseUrl, active.modelId, {
          cacheProfile: active.cacheProfile,
          cacheStrategy: active.cacheStrategy
        })
        client.setCacheStrategy(profile.marker === 'cache_control' ? 'anthropic' : 'auto')
        setModelClient(client)
      }
    }
  } catch (err) {
    console.error('启动时加载持久化配置失败:', err)
  }
}

/**
 * 探测 ripgrep 是否可用
 * 尝试执行 rg --version，成功则标记 rgAvailable = true
 */
async function probeRipgrep(): Promise<void> {
  try {
    const rgPath = findRipgrep()
    await new Promise<void>((resolve, reject) => {
      const p = spawn(rgPath, ['--version'], { timeout: 5000 })
      p.on('close', (code) => code === 0 ? resolve() : reject())
      p.on('error', reject)
    })
    setRgAvailable(true)
  } catch {
    setRgAvailable(false)
    console.warn('[nova-agent] ripgrep 未就绪，grep 将降级为 Node.js 基础搜索')
  }
}

let deferredStartupTasksDone = false

/**
 * 首屏就绪后的后台维护，只跑一次。放在页面加载期间会与渲染进程的启动 IPC 争抢主线程。
 * - probeRipgrep：rgAvailable 默认 false，grep 工具自动降级 Node 搜索；
 * - syncTavilyApiKeyFromSettings：仅设置 web_search 环境变量；
 * - 临时文件清理与存储 GC：对账已在窗口诞生前完成；
 * - warmSkillCatalog：扫描启动工作区的技能目录，此前 skill:list 只返回 loading 快照。
 */
function runDeferredStartupTasks(): void {
  if (deferredStartupTasksDone) return
  deferredStartupTasksDone = true
  // 让出一轮事件循环：揭开时排队的 IPC 回复（品牌帧）先发出，再跑同步重活
  setImmediate(() => {
    void probeRipgrep()
    migrateTavilyApiKeyFromSettings()
    cleanupStaleAtomicTmpFiles(app.getPath('userData'))
    runStartupStorageGc()
    warmSkillCatalog()
  })
}

/**
 * 创建应用主窗口
 * 加载 renderer 页面，开发环境使用 dev server，生产环境加载构建产物
 */
function createMainWindow(): void {
  const iconPath = resolveAppIconPath()
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 650,
    frame: false,
    ...(process.platform === 'win32' ? { opacity: 0 } : {}),
    ...(process.platform === 'win32' ? { skipTaskbar: true } : {}),
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: true
    },
    title: 'Nova Agent',
    show: false
  })
  setMainWindow(win)

  const browserHost = getBrowserSessionHost()
  if (browserHost) {
    bindWebviewPolicy(win, browserHost)
  }

  watchWindowMaximizeState(win)
  bindSkillServiceWindow(win)
  bindWindowStartup(win)
  syncTaskbarWindow(win)

  win.on('closed', () => {
    syncTaskbarWindow(null)
    setMainWindow(null)
  })

  const contents = win.webContents
  const rendererHtmlPath = join(__dirname, '../renderer/index.html')
  const navigationContext = {
    devRendererUrl: process.env.ELECTRON_RENDERER_URL,
    rendererHtmlPath
  }
  setTrustedMainWindowContext(navigationContext)

  // 开发态通过 onHeadersReceived 为主窗口主文档施加 CSP，按 webContentsId 隔离，不影响浏览器 guest。
  if (navigationContext.devRendererUrl) {
    const mainContentsId = contents.id
    const devCsp = buildMainWindowCsp({ devRendererUrl: navigationContext.devRendererUrl })
    contents.session.webRequest.onHeadersReceived((details, callback) => {
      if (details.webContentsId === mainContentsId && details.resourceType === 'mainFrame') {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': [devCsp]
          }
        })
        return
      }
      callback({ responseHeaders: details.responseHeaders })
    })
  }

  // 导航安全：永不在应用内开新窗口；仅 http(s) 外链走系统浏览器
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  const guardMainNavigation = (event: Electron.Event, navigationUrl: string): void => {
    if (isAllowedMainWindowNavigation(navigationUrl, navigationContext)) {
      return
    }
    event.preventDefault()
    if (isAllowedExternalUrl(navigationUrl)) {
      void shell.openExternal(navigationUrl)
    } else {
      mainLog.warn(`[main-navigation] 拒绝未授权主窗口导航: ${navigationUrl}`)
    }
  }

  contents.on('will-navigate', guardMainNavigation)
  contents.on('will-redirect', guardMainNavigation)

  // 渲染进程崩溃自愈：记日志 + reload（带上限防循环）
  contents.on('render-process-gone', (_event, details) => {
    mainLog.error('[render-process-gone]', details)
    // 崩溃可能源于缓存损坏：作废干净退出标记，下次启动重建缓存
    clearChromiumCachesCleanMarker(app.getPath('userData'))
    if (renderReloadAttempts >= MAX_RENDER_RELOAD_ATTEMPTS) {
      void dialog.showMessageBox(win, {
        type: 'error',
        title: 'Nova Agent',
        message: '界面多次崩溃，请重启应用。',
        buttons: ['确定']
      })
      return
    }
    renderReloadAttempts++
    if (!contents.isDestroyed()) {
      contents.reload()
    }
  })

  contents.on('did-finish-load', () => {
    renderReloadAttempts = 0
  })

  const startupTheme = process.argv.find(a => a.startsWith('--theme='))?.split('=')[1]
  if (process.env.ELECTRON_RENDERER_URL) {
    const url = new URL(process.env.ELECTRON_RENDERER_URL)
    if (startupTheme) url.searchParams.set('theme', startupTheme)
    win.loadURL(url.toString())
  } else {
    win.loadFile(
      join(__dirname, '../renderer/index.html'),
      startupTheme ? { query: { theme: startupTheme } } : undefined
    )
  }

  // 开发模式下自动打开开发者工具（修复 F12 打不开的问题）
  if (process.env.NODE_ENV === 'development') {
    win.webContents.openDevTools({ mode: 'right' })
  }
}

/**
 * 主进程装配入口：仅由持有单实例锁的实例调用
 */
async function bootstrap(): Promise<void> {
  const t0 = performance.now()
  const marks: Array<[string, number]> = []
  const mark = (stage: string) => marks.push([stage, Math.round(performance.now() - t0)])

  await app.whenReady()
  mark('app.whenReady')

  initMainLogger()
  bindRegistryApiKeyCrypto(encryptApiKeyForDisk, decryptApiKeyFromDisk)

  // Windows 任务栏分组与固定快捷方式需要稳定的 AppUserModelId
  if (process.platform === 'win32') {
    app.setAppUserModelId(resolveAppUserModelId())
  }

  // 0. 主进程 event-loop lag 采样（只读观测，dev 下暴露 window.__novaMainLoopLag）
  installMainLoopLagMonitor({ devOnly: true })

  // 1. 移除默认菜单栏，使用自定义标题栏
  Menu.setApplicationMenu(null)

  // 2. 尝试从本地加载模型配置以初始化 modelClient
  //    同步毫秒级；保留在 show 前避免「用户极快点击发送时模型未就绪」窗口。
  loadModelConfigOnStartup()
  mark('modelConfig')

  // 3. 注册所有 renderer → main 的 IPC 处理器（含 WorkspaceService.initOnStartup → store.list）
  //    必须在 createMainWindow 之前完成：renderer mount 即发 workspace:get / window-is-maximized 等
  //    invoke，handler 未注册会 reject；且 initOnStartup 不 broadcast，延后会让侧边栏永久空。
  //    返回 ImageStore 实例：nova-image:// 协议 handler 需复用它读盘。
  //    await：控制意图重放与 run 对账须在窗口诞生前收敛。
  const imageStore = await registerIpcHandlers()
  mark('registerIpcHandlers')

  // 后台任务状态通知：按会话合并后广播"集合已变化"，renderer 重拉 process:list
  const processChangeNotifier = new ProcessChangeNotifier(sessionId => {
    const win = getMainWindow()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send(PROCESS_CHANGED, { sessionId })
  })
  const unsubscribeProcessChanges = processRegistry.subscribe(sessionId => processChangeNotifier.notify(sessionId))

  // 4. 注册 Agent 运行时专属事件与通道（复用 imageStore，用于历史图片 URL→base64 转换）
  registerAgentHandler(getMainWindow, getModelClient, () => imageStore)

  // 4.4. 学习表面 IPC（投影、节点材料与学习命令）；学习数据库按需懒启动
  registerLearningHandler(getMainWindow, getModelClient, () => imageStore)

  // 4.5. 注册窗口控制的 IPC 处理器；首屏就绪后再跑后台维护
  registerWindowHandler(getMainWindow, runDeferredStartupTasks)

  // 4.6. 注册 nova-image:// 协议 handler（必须在 createMainWindow 之前；
  //      scheme 属性已在模块顶层通过 registerSchemesAsPrivileged 注册）
  registerNovaImageHandler(imageStore)
  mark('handlersReady')

  // 5. 创建渲染视窗，内容帧完成后显示窗口。
  createMainWindow()
  mark('createMainWindow')
  console.info(
    `[startup-timing] ${marks.map(([stage, ms]) => `${stage}=${ms}ms`).join(' ')}`
  )

  initAutoUpdater(getMainWindow)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow()
    }
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  app.on('will-quit', (event) => {
    if (quitInProgress) return

    event.preventDefault()
    quitInProgress = true

    void (async () => {
      unsubscribeProcessChanges()
      processChangeNotifier.dispose()
      shutdownMemoryExtractHost()
      shutdownMemoryMaintenanceHost()
      shutdownPythonSandbox()
      try {
        markSubagentsShuttingDown()
        const interrupted = await interruptActiveSubagentsOnShutdown()
        if (interrupted > 0) {
          console.info(`[subagent] 退出前已中断 ${interrupted} 个活跃 child run`)
        }
      } catch {
        // 运行态服务未初始化时无需对账。
      }

      try {
        const ws = getWorkspaceService().getState()
        if (ws.currentSessionId && ws.currentProjectPath) {
          // 退出路径永不跑 LLM 提炼，仅同步 drain + 写盘
          flushCurrentSessionOnQuit(ws.currentSessionId, ws.currentProjectPath)
        }
      } catch {
        // WorkspaceService 未初始化时跳过
      }
      closeMemoryService()
      // 与 Memory 一致：退出前释放全部会话索引 SQLite 句柄，避免残留锁
      closeAllSessionIndexes()
      disposeSharedQuickJsCodeRuntime()
      // Worker 关闭可能需要等待取消边界；will-quit 已被拦截，结束后再真正退出。
      await Promise.allSettled([
        closeAllCodeGraphs(),
        closeAllMcpHosts(),
        closeDiffWorker(),
        processRegistry.terminateAll(),
        shutdownLearningKnowledge().then(shutdownLearningDatabase)
      ])
        .then(([graphs, mcpHosts, diffWorker, processes, learning]) => {
          if (learning.status === 'rejected') console.error('[LearningDbHost] 退出前释放失败:', learning.reason)
          if (graphs.status === 'rejected') {
            console.error('[CodeGraphHost] 退出前释放失败:', graphs.reason)
          }
          if (mcpHosts.status === 'rejected') {
            console.error('[McpServiceHost] 退出前释放失败:', mcpHosts.reason)
          }
          if (diffWorker.status === 'rejected') {
            console.error('[DiffWorkerHost] 退出前释放失败:', diffWorker.reason)
          }
          if (processes.status === 'rejected') {
            console.error('[ProcessRegistry] 退出前终止持久进程失败:', processes.reason)
          }
        })
      try {
        getSessionStore().discardDrafts()
      } catch (error) {
        console.error('[SessionStore] 退出时回收未提交草稿失败:', error)
      }
      // 干净退出标记：让下次启动跳过 Chromium 缓存重建，复用代码缓存加速启动。
      // 仅打包态写入；dev 恒重建，不留标记。
      if (app.isPackaged) {
        markChromiumCachesClean(app.getPath('userData'))
      }
      app.exit(requestedExitCode)
    })()
  })
}

// 单实例锁：并行实例会争用同一 userData 的 Chromium 磁盘缓存，缓存后端损坏
// 曾导致 dev 模式渲染白屏。第二个实例让位，把焦点交给已运行实例的窗口。
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = getMainWindow()
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
  })
  // Chromium 初始化缓存目录前物理重建：dev 每次重建；打包态仅上次异常退出后重建
  resetChromiumDiskCaches(app.getPath('userData'), { packaged: app.isPackaged })
  void bootstrap()
}
