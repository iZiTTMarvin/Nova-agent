/**
 * 系统通知集成层：snapshot 差异检测与策略门禁在 shared 纯函数里，
 * 这里只负责 Electron Notification 展示、点击聚焦与跳转路由。
 * E2E 环境注入 NOVA_E2E=1 抑制，防止测试弹真通知。
 */
import { BrowserWindow, Notification } from 'electron'
import { isTerminalRunStatus, type RunSnapshot } from '../shared/run/types'
import {
  detectRunNotificationTrigger,
  describeRunNotification,
  shouldShowNotification,
  type RunNotificationTrigger
} from '../shared/notifications/runNotificationCopy'
import { loadNovaSettings } from '../runtime/settings/novaSettings'

/** 每个 run 的上一份快照；仅在进程内存，重启即清零 */
const lastSnapshots = new Map<string, RunSnapshot>()

let getMainWindowRef: (() => BrowserWindow | null) | null = null
let sessionTitleLookup: ((sessionId: string) => string | undefined) | null = null
let targetSessionResolver: ((sessionId: string) => string) | null = null

export function initNotifications(
  getMainWindow: () => BrowserWindow | null,
  lookupSessionTitle: (sessionId: string) => string | undefined,
  resolveTargetSession?: (sessionId: string) => string
): void {
  getMainWindowRef = getMainWindow
  sessionTitleLookup = lookupSessionTitle
  targetSessionResolver = resolveTargetSession ?? null
}

/**
 * snapshot 广播钩子：由 RunCoordinatorHost 在广播前调用。
 * 返回本次检测到的触发器（供任务栏等辅助提示复核）；通知成败不影响广播路径。
 */
export function notifyOnSnapshot(snapshot: RunSnapshot): RunNotificationTrigger | null {
  const prev = lastSnapshots.get(snapshot.runId) ?? null
  lastSnapshots.set(snapshot.runId, snapshot)
  // 有界清理：优先淘汰已进入终态的历史快照，不驱逐仍在运行或等待审批的活跃 run
  if (lastSnapshots.size > 64) {
    for (const [key, cached] of lastSnapshots.entries()) {
      if (lastSnapshots.size <= 64) break
      if (key !== snapshot.runId && isTerminalRunStatus(cached.status)) {
        lastSnapshots.delete(key)
      }
    }
  }

  let trigger: RunNotificationTrigger | null = null
  try {
    trigger = detectRunNotificationTrigger(prev, snapshot)
    if (!trigger) return null
    const win = getMainWindowRef?.() ?? null
    const settings = loadNovaSettings()
    const isSubagent = Boolean(
      snapshot.dispatch || snapshot.sessionId.startsWith('sess_sub_')
    )
    const allowed = shouldShowNotification({
      enabled: settings.notificationsEnabled,
      supported: Notification.isSupported(),
      windowFocused: win?.isFocused() ?? false,
      onlyWhenUnfocused: settings.notifyOnlyWhenUnfocused,
      e2e: process.env.NOVA_E2E === '1',
      isSubagent,
      triggerKind: trigger.kind
    })
    if (!allowed) return trigger

    const targetSessionId = targetSessionResolver?.(snapshot.sessionId) ?? snapshot.sessionId
    const copy = describeRunNotification(trigger, snapshot, sessionTitleLookup?.(targetSessionId))
    const notification = new Notification({ title: copy.title, body: copy.body })
    notification.on('click', () => {
      const target = getMainWindowRef?.() ?? null
      if (!target || target.isDestroyed()) return
      if (target.isMinimized()) target.restore()
      target.focus()
      // 跳转到对应父会话（子代理审批也回到所属主会话）
      if (!target.webContents.isDestroyed()) {
        target.webContents.send('notifications:navigate', { sessionId: targetSessionId })
      }
    })
    notification.show()
  } catch {
    // 通知失败不影响主路径
  }
  return trigger
}

export function resetNotificationsForTests(): void {
  lastSnapshots.clear()
  getMainWindowRef = null
  sessionTitleLookup = null
  targetSessionResolver = null
}
