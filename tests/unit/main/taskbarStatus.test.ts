import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createRunCoordinator } from '../../../src/runtime/run'
import {
  computeTaskbarIndicator,
  TaskbarStatusController,
  type TaskbarWindowLike
} from '../../../src/main/taskbarStatus'

interface MockWindow extends TaskbarWindowLike {
  focused: boolean
  destroyed: boolean
  progressCalls: Array<{ progress: number; options?: { mode: string } }>
  flashCalls: boolean[]
  emit(event: 'focus' | 'closed'): void
}

function createMockWindow(focused = false): MockWindow {
  const listeners: Record<'focus' | 'closed', Set<() => void>> = {
    focus: new Set(),
    closed: new Set()
  }
  const win: MockWindow = {
    focused,
    destroyed: false,
    progressCalls: [],
    flashCalls: [],
    isDestroyed() {
      return this.destroyed
    },
    isFocused() {
      return this.focused
    },
    setProgressBar(progress, options) {
      this.progressCalls.push({ progress, options })
    },
    flashFrame(flag) {
      this.flashCalls.push(flag)
    },
    on(event, listener) {
      listeners[event].add(listener)
    },
    removeListener(event, listener) {
      listeners[event].delete(listener)
    },
    emit(event) {
      for (const fn of [...listeners[event]]) fn()
    }
  }
  return win
}

const tempRoots: string[] = []
afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('TaskbarStatusController 与 RunCoordinator 权威聚合', () => {
  it('computeTaskbarIndicator 区分待审批、运行中与闲置态', () => {
    expect(computeTaskbarIndicator({ runningCount: 0, waitingUserCount: 0 })).toEqual({ progress: -1, mode: 'none' })
    expect(computeTaskbarIndicator({ runningCount: 3, waitingUserCount: 0 })).toEqual({ progress: 2, mode: 'indeterminate' })
    expect(computeTaskbarIndicator({ runningCount: 2, waitingUserCount: 1 })).toEqual({ progress: 1, mode: 'paused' })
  })

  it('超过 64 个子 run 后仍从 RunCoordinator 权威聚合运行与待审批数，不丢状态', () => {
    const root = mkdtempSync(join(tmpdir(), 'nova-taskbar-runs-'))
    tempRoots.push(root)
    const coord = createRunCoordinator(root)

    // 创建 70 个子 run，其中 65 个完成、3 个运行中、2 个待审批
    const runIds: string[] = []
    for (let i = 0; i < 70; i++) {
      const snap = coord.startRun({
        kind: 'agent',
        sessionId: `sess_sub_${i}`,
        workspaceId: root
      })
      coord.markRunning(snap.runId, `msg_${i}`)
      runIds.push(snap.runId)
    }

    for (let i = 0; i < 65; i++) {
      coord.commitTerminal({ runId: runIds[i]!, status: i % 2 === 0 ? 'completed' : 'failed', reason: 'done' })
    }
    for (let i = 65; i < 67; i++) {
      coord.addInteraction({
        runId: runIds[i]!,
        sessionId: `sess_sub_${i}`,
        messageId: `msg_${i}`,
        interactionId: `int_${i}`,
        type: 'permission',
        status: 'pending',
        createdAt: Date.now(),
        payload: { requestId: `req_${i}`, toolName: 'bash' }
      })
    }

    expect(coord.getActiveRunSummary()).toEqual({ runningCount: 3, waitingUserCount: 2 })

    // 取消 2 个待审批后只剩 3 个运行中
    for (let i = 65; i < 67; i++) {
      coord.commitTerminal({ runId: runIds[i]!, status: 'cancelled', reason: 'user' })
    }
    expect(coord.getActiveRunSummary()).toEqual({ runningCount: 3, waitingUserCount: 0 })

    // 全部结束后归零
    for (let i = 67; i < 70; i++) {
      coord.commitTerminal({ runId: runIds[i]!, status: 'completed', reason: 'done' })
    }
    expect(coord.getActiveRunSummary()).toEqual({ runningCount: 0, waitingUserCount: 0 })
  })

  it('失焦出现待审批时设置暂停进度并闪烁，聚焦即停闪，闲置或关闭时清除', () => {
    const win = createMockWindow(false)
    const controller = new TaskbarStatusController()
    controller.bindWindow(win)

    // 运行中：不确定进度条，不闪烁
    controller.sync({ runningCount: 1, waitingUserCount: 0 }, { e2e: false })
    expect(win.progressCalls.at(-1)).toEqual({ progress: 2, options: { mode: 'indeterminate' } })
    expect(win.flashCalls).toEqual([])

    // 失焦进入待审批：切换暂停进度条并闪烁
    controller.sync({ runningCount: 0, waitingUserCount: 1 }, { hasNewWaiting: true, e2e: false })
    expect(win.progressCalls.at(-1)).toEqual({ progress: 1, options: { mode: 'paused' } })
    expect(win.flashCalls).toEqual([true])

    // 聚焦窗口：停止闪烁，保留待审批进度条直到审批完成
    win.focused = true
    win.emit('focus')
    expect(win.flashCalls).toEqual([true, false])

    // E2E 模式下失焦新增待审批也不触发真闪烁
    win.focused = false
    controller.sync({ runningCount: 0, waitingUserCount: 2 }, { hasNewWaiting: true, e2e: true })
    expect(win.flashCalls).toEqual([true, false])

    // 回到闲置：清除进度条
    controller.sync({ runningCount: 0, waitingUserCount: 0 }, { e2e: false })
    expect(win.progressCalls.at(-1)).toEqual({ progress: -1, options: undefined })

    // 重新进入运行后触发关闭：安全解绑且不再向已销毁窗口写入
    controller.sync({ runningCount: 1, waitingUserCount: 0 }, { e2e: false })
    const countBeforeDestroy = win.progressCalls.length
    win.destroyed = true
    win.emit('closed')
    controller.sync({ runningCount: 0, waitingUserCount: 1 }, { hasNewWaiting: true, e2e: false })
    expect(win.progressCalls.length).toBe(countBeforeDestroy)
  })
})
