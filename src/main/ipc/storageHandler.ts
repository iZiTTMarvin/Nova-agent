/**
 * 存储治理 IPC handler（WS3 后端）
 *
 * 提供 renderer → main 的存储管理接口：
 * - 获取占用统计
 * - 清理某会话 / 全部快照
 * - 彻底删除会话
 * - 手动运行 GC
 *
 * 设计约束：
 * - 只操作主进程可访问的本地文件系统
 * - 删除类操作返回具体释放字节数，供 UI 展示
 */
import { app } from 'electron'
import { handle } from './secureIpc'
import { clearSessionWhitelist } from '../../runtime/permissions/PermissionManager'
import { clearSessionPathGrants } from '../../runtime/permissions/pathAccess'
import { processRegistry } from '../../runtime/process'
import {
  STORAGE_USAGE,
  STORAGE_PRUNE_SESSION_CHECKPOINTS,
  STORAGE_PRUNE_ALL_CHECKPOINTS,
  STORAGE_DELETE_SESSION,
  STORAGE_RUN_GC
} from '../../shared/ipc/channels'
import {
  getStorageUsageReport,
  pruneSessionCheckpoints,
  pruneAllCheckpoints,
  deleteSessionCompletely,
  runStartupGc
} from '../../runtime/storage/storageService'
import { loadNovaSettings } from '../../runtime/settings/novaSettings'
import { clearMemoryExtractSession } from '../services/MemoryExtractHost'
import { cleanupObservationCaptureSession } from '../services/MemoryConsolidationHost'
import { deleteReadStateForSession } from '../agent/state'
import { disposeIdleLoopForSession } from '../agent/turn'
import { getBrowserSessionHost } from '../browser'

export function registerStorageHandler(): void {
  const appDataPath = app.getPath('userData')

  handle(STORAGE_USAGE, async () => {
    return getStorageUsageReport(appDataPath)
  })

  handle(STORAGE_PRUNE_SESSION_CHECKPOINTS, async (_event, params: { sessionId: string }) => {
    return pruneSessionCheckpoints(appDataPath, params.sessionId)
  })

  handle(STORAGE_PRUNE_ALL_CHECKPOINTS, async () => {
    return pruneAllCheckpoints(appDataPath)
  })

  handle(STORAGE_DELETE_SESSION, async (_event, params: { sessionId: string }) => {
    // 本入口绕过编排删除，持久进程与会话驻留态必须同步释放，避免留下孤儿进程与内存驻留
    await processRegistry.terminateForSession(params.sessionId)
    disposeIdleLoopForSession(params.sessionId)
    deleteReadStateForSession(params.sessionId)
    cleanupObservationCaptureSession(params.sessionId)
    getBrowserSessionHost()?.disposeSession(params.sessionId)
    clearSessionWhitelist(params.sessionId)
    clearSessionPathGrants(params.sessionId)
    const result = deleteSessionCompletely(appDataPath, params.sessionId)
    clearMemoryExtractSession(params.sessionId)
    return result
  })

  handle(STORAGE_RUN_GC, async (_event, params?: { snapshotRetentionDays?: number }) => {
    const days = params?.snapshotRetentionDays ?? loadNovaSettings().snapshotRetentionDays
    return runStartupGc(appDataPath, days)
  })
}

/**
 * 应用启动时静默执行一次 GC。
 * 使用用户设置中的 snapshotRetentionDays，失败仅记录日志不阻塞启动。
 */
export function runStartupStorageGc(): void {
  try {
    const appDataPath = app.getPath('userData')
    const days = loadNovaSettings().snapshotRetentionDays
    const result = runStartupGc(appDataPath, days)
    if (result.freedBytes > 0) {
      console.log(`[StorageGC] 启动清理完成: 释放 ${result.freedBytes} bytes, 影响 ${result.affectedSessions} 个会话`)
    }
  } catch (err) {
    console.error('[StorageGC] 启动清理失败:', err)
  }
}
