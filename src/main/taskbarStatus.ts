/**
 * Windows 任务栏活动与待审批状态控制器
 *
 * 读取 RunCoordinator 的权威活跃 run 聚合（不受通知快照缓存上限限制）：
 * - 存在待审批/待回答交互：显示暂停态琥珀色进度条，失焦且出现新等待时闪烁任务栏；
 * - 存在运行中后台任务：显示不确定进度条；
 * - 全部闲置或窗口关闭：清除进度条与闪烁，聚焦时立即停止闪烁。
 */
import type { BrowserWindow } from 'electron'

export interface ActiveRunSummary {
  runningCount: number
  waitingUserCount: number
}

export interface TaskbarIndicator {
  progress: number
  mode: 'none' | 'indeterminate' | 'paused'
}

export function computeTaskbarIndicator(summary: ActiveRunSummary): TaskbarIndicator {
  if (summary.waitingUserCount > 0) {
    return { progress: 1, mode: 'paused' }
  }
  if (summary.runningCount > 0) {
    return { progress: 2, mode: 'indeterminate' }
  }
  return { progress: -1, mode: 'none' }
}

/** 最小可测窗口接口，与 Electron BrowserWindow 兼容 */
export interface TaskbarWindowLike {
  isDestroyed(): boolean
  isFocused(): boolean
  setProgressBar(progress: number, options?: { mode: 'none' | 'normal' | 'indeterminate' | 'error' | 'paused' }): void
  flashFrame(flag: boolean): void
  on(event: 'focus' | 'closed', listener: () => void): unknown
  removeListener?(event: 'focus' | 'closed', listener: () => void): unknown
}

export class TaskbarStatusController {
  private boundWindow: TaskbarWindowLike | null = null
  private lastIndicator: TaskbarIndicator | null = null
  private lastWaitingCount = 0
  private flashing = false
  private onFocus: (() => void) | null = null
  private onClosed: (() => void) | null = null

  bindWindow(win: TaskbarWindowLike | null, currentSummary?: ActiveRunSummary): void {
    if (this.boundWindow === win) {
      if (currentSummary) this.sync(currentSummary)
      return
    }
    this.unbindWindow()
    this.boundWindow = win
    this.lastIndicator = null
    this.flashing = false
    if (!win || win.isDestroyed()) return

    this.onFocus = () => {
      this.stopFlashing()
    }
    this.onClosed = () => {
      this.unbindWindow()
    }
    win.on('focus', this.onFocus)
    win.on('closed', this.onClosed)

    if (currentSummary) {
      this.sync(currentSummary)
    }
  }

  sync(
    summary: ActiveRunSummary,
    options?: {
      win?: TaskbarWindowLike | null
      hasNewWaiting?: boolean
      e2e?: boolean
    }
  ): void {
    if (options && 'win' in options && options.win !== undefined) {
      if (options.win !== this.boundWindow) {
        this.bindWindow(options.win)
      }
    }

    const win = this.boundWindow
    const prevWaiting = this.lastWaitingCount
    this.lastWaitingCount = summary.waitingUserCount

    if (!win || win.isDestroyed()) {
      this.lastIndicator = null
      this.flashing = false
      return
    }

    const next = computeTaskbarIndicator(summary)
    if (
      !this.lastIndicator ||
      this.lastIndicator.progress !== next.progress ||
      this.lastIndicator.mode !== next.mode
    ) {
      try {
        if (next.mode === 'none') {
          win.setProgressBar(-1)
        } else {
          win.setProgressBar(next.progress, { mode: next.mode })
        }
        this.lastIndicator = next
      } catch {
        // 平台或窗口状态不支持时不阻断主路径
      }
    }

    if (summary.waitingUserCount <= 0) {
      this.stopFlashing()
      return
    }

    const isE2e = options?.e2e ?? (process.env.NOVA_E2E === '1')
    const waitingIncreased = summary.waitingUserCount > prevWaiting
    if (!isE2e && (options?.hasNewWaiting || waitingIncreased) && !win.isFocused()) {
      try {
        win.flashFrame(true)
        this.flashing = true
      } catch {
        // 忽略平台不支持
      }
    }
  }

  clear(): void {
    const win = this.boundWindow
    if (win && !win.isDestroyed()) {
      try {
        win.setProgressBar(-1)
        if (this.flashing) win.flashFrame(false)
      } catch {
        // 窗口关闭边界忽略
      }
    }
    this.lastIndicator = null
    this.lastWaitingCount = 0
    this.flashing = false
  }

  resetForTests(): void {
    this.unbindWindow()
    this.lastWaitingCount = 0
  }

  private stopFlashing(): void {
    const win = this.boundWindow
    if (!this.flashing) return
    this.flashing = false
    if (win && !win.isDestroyed()) {
      try {
        win.flashFrame(false)
      } catch {
        // 忽略
      }
    }
  }

  private unbindWindow(): void {
    const win = this.boundWindow
    if (win) {
      if (!win.isDestroyed()) {
        try {
          if (this.lastIndicator && this.lastIndicator.mode !== 'none') {
            win.setProgressBar(-1)
          }
          if (this.flashing) {
            win.flashFrame(false)
          }
        } catch {
          // 忽略
        }
      }
      if (this.onFocus && win.removeListener) win.removeListener('focus', this.onFocus)
      if (this.onClosed && win.removeListener) win.removeListener('closed', this.onClosed)
    }
    this.boundWindow = null
    this.onFocus = null
    this.onClosed = null
    this.lastIndicator = null
    this.flashing = false
  }
}

export const taskbarStatusController = new TaskbarStatusController()

export function bindTaskbarWindow(win: BrowserWindow | null, currentSummary?: ActiveRunSummary): void {
  taskbarStatusController.bindWindow(win, currentSummary)
}
