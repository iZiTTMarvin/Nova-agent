/**
 * 主进程 RunCoordinator 单例宿主
 *
 * 与 Electron app 路径绑定；runtime 层本身不依赖 Electron。
 */
import { app, BrowserWindow } from 'electron'
import { join } from 'path'
import {
  createRunCoordinator,
  RunExecutionRegistry,
  type RunCoordinator
} from '../../runtime/run'
import type { RunEventRecord, RunSnapshot } from '../../shared/run/types'
import { toRendererRunSnapshot } from '../../shared/run/rendererProjection'
import { SnapshotBroadcastCoalescer } from './runSnapshotBroadcast'
import { initNotifications, notifyOnSnapshot } from '../notifications'
import { taskbarStatusController } from '../taskbarStatus'

let coordinator: RunCoordinator | null = null
let executionRegistry: RunExecutionRegistry | null = null
let getMainWindowRef: (() => BrowserWindow | null) | null = null
const destroyGuardedContents = new WeakSet<BrowserWindow['webContents']>()

const snapshotBroadcast = new SnapshotBroadcastCoalescer((snapshot, event) => {
  const win = getMainWindowRef?.()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
    snapshotBroadcast.cancel()
    return
  }
  win.webContents.send('run:snapshot', {
    snapshot: toRendererRunSnapshot(snapshot),
    event: {
      sequence: event.sequence,
      type: event.type,
      at: event.at
    }
  })
})

function guardWindowLifetime(win: BrowserWindow): void {
  const contents = win.webContents
  if (destroyGuardedContents.has(contents)) return
  destroyGuardedContents.add(contents)
  contents.once('destroyed', () => {
    snapshotBroadcast.cancel()
  })
  win.once('closed', () => {
    snapshotBroadcast.cancel()
  })
}

function broadcastSnapshot(snapshot: RunSnapshot, event: RunEventRecord): void {
  const trigger = notifyOnSnapshot(snapshot)
  const win = getMainWindowRef?.() ?? null
  if (coordinator) {
    taskbarStatusController.sync(coordinator.getActiveRunSummary(), {
      win,
      hasNewWaiting: trigger?.kind === 'pendingInteraction'
    })
  }
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
    snapshotBroadcast.cancel()
    return
  }
  guardWindowLifetime(win)
  snapshotBroadcast.push(snapshot, event)
}

/** 供窗口创建与重建时绑定任务栏进度控制器，同步当前权威活跃状态。 */
export function syncTaskbarWindow(win: BrowserWindow | null): void {
  taskbarStatusController.bindWindow(win, coordinator?.getActiveRunSummary())
}

/**
 * 初始化（应在 registerIpcHandlers / registerAgentHandler 时调用一次）。
 * 只创建 coordinator 并装配通知；启动对账由 reconcileRunCoordinatorOnStartup
 * 在会话控制意图重放之后单独执行。
 */
export function initRunCoordinatorHost(
  getMainWindow: () => BrowserWindow | null,
  lookupSessionTitle?: (sessionId: string) => string | undefined,
  resolveTargetSession?: (sessionId: string) => string
): { coordinator: RunCoordinator } {
  getMainWindowRef = getMainWindow
  initNotifications(getMainWindow, lookupSessionTitle ?? (() => undefined), resolveTargetSession)
  if (!coordinator) {
    const runsRoot = join(app.getPath('userData'), 'runs')
    coordinator = createRunCoordinator(runsRoot, broadcastSnapshot)
  }
  taskbarStatusController.bindWindow(getMainWindow(), coordinator.getActiveRunSummary())
  return { coordinator }
}

let reconciled = false
let protocolTailsConverged = false

/**
 * 启动尾部事件收敛（进程内一次）：把事件领先快照的 run 先收敛进内存。
 * 必须在会话控制意图重放之前执行：意图重放的绑定更新基于旧快照提交会在
 * 事件日志产生重复 sequence 并掩埋已落盘的绑定事实。
 */
export function convergeRunProtocolTailsOnStartup(): void {
  if (protocolTailsConverged) return
  protocolTailsConverged = true
  getRunCoordinator().convergeProtocolTailsOnStartup()
}

/**
 * 启动对账（进程内一次）：扫描未终态 run → interrupted。
 * 必须在尾部收敛与控制意图重放之后执行：停止意图要先把崩溃残留 running
 * 收敛为 cancelled；对账先行会把它标成 interrupted，颠倒用户停止语义。
 */
export function reconcileRunCoordinatorOnStartup(): RunSnapshot[] {
  if (reconciled) return []
  reconciled = true
  const interrupted = getRunCoordinator().reconcileOnStartup()
  if (interrupted.length > 0) {
    console.info(
      `[RunCoordinator] 启动对账：${interrupted.length} 个未终态 run 已标记为 interrupted`
    )
  }
  if (coordinator) {
    taskbarStatusController.sync(coordinator.getActiveRunSummary(), { win: getMainWindowRef?.() ?? null })
  }
  return interrupted
}

export function getRunCoordinator(): RunCoordinator {
  if (!coordinator) {
    throw new Error('RunCoordinator 尚未初始化，请先调用 initRunCoordinatorHost')
  }
  return coordinator
}

/** 进程内执行句柄单例：连接 IPC 取消命令与真实执行。 */
export function getRunExecutionRegistry(): RunExecutionRegistry {
  if (!executionRegistry) {
    executionRegistry = new RunExecutionRegistry()
  }
  return executionRegistry
}

/** 测试用：重置单例 */
export function resetRunCoordinatorHostForTests(): void {
  snapshotBroadcast.cancel()
  taskbarStatusController.resetForTests()
  coordinator = null
  executionRegistry = null
  getMainWindowRef = null
  reconciled = false
  protocolTailsConverged = false
}
