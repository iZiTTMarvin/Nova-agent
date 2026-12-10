/**
 * 主进程 thinking/text delta IPC 合帧（8~16ms）
 *
 * 减少主进程 → renderer 的 IPC 条数；renderer 侧 streamDeltaBuffer 仍有 16ms 二次聚合。
 * 轮次边界事件（tool_call_start / tool_call / message_end / error / message_start）前强制 flush。
 */

import type { BrowserWindow } from 'electron'

const COALESCE_MS = 16

interface MessageDeltaBucket {
  thinking: string
  text: string
  /** 该消息归属的会话 id（随首条 delta 记录，flush 时透出，供 renderer 区分焦点/后台会话） */
  sessionId?: string
}

interface ToolCallDeltaBucket {
  messageId: string
  toolCallId: string
  argumentsDelta: string
  sessionId?: string
}

interface ToolOutputDeltaBucket {
  messageId: string
  toolCallId: string
  toolName: string
  delta: string
  truncated: boolean
  sessionId?: string
}

let buckets = new Map<string, MessageDeltaBucket>()
let toolCallDeltaBuckets = new Map<string, ToolCallDeltaBucket>()
let toolOutputDeltaBuckets = new Map<string, ToolOutputDeltaBucket>()
let flushTimer: ReturnType<typeof setTimeout> | null = null
let pendingWindow: BrowserWindow | null = null

function getBucket(messageId: string, sessionId?: string): MessageDeltaBucket {
  let bucket = buckets.get(messageId)
  if (!bucket) {
    bucket = { thinking: '', text: '', sessionId }
    buckets.set(messageId, bucket)
  }
  return bucket
}

function canSendToWindow(win: BrowserWindow | null): win is BrowserWindow {
  if (!win || win.isDestroyed()) return false
  if (win.webContents.isDestroyed()) return false
  return true
}

function clearAllBuckets(): void {
  buckets.clear()
  toolCallDeltaBuckets.clear()
  toolOutputDeltaBuckets.clear()
}

function sendCoalescedDeltas(win: BrowserWindow): void {
  if (!canSendToWindow(win)) {
    clearAllBuckets()
    return
  }

  const { webContents } = win
  for (const [messageId, bucket] of buckets) {
    if (bucket.thinking) {
      webContents.send('agent:thinking-delta', { messageId, delta: bucket.thinking, sessionId: bucket.sessionId })
    }
    if (bucket.text) {
      webContents.send('agent:text-delta', { messageId, delta: bucket.text, sessionId: bucket.sessionId })
    }
  }
  for (const bucket of toolCallDeltaBuckets.values()) {
    if (bucket.argumentsDelta) {
      webContents.send('agent:tool-call-delta', {
        messageId: bucket.messageId,
        toolCallId: bucket.toolCallId,
        argumentsDelta: bucket.argumentsDelta,
        sessionId: bucket.sessionId
      })
    }
  }
  for (const bucket of toolOutputDeltaBuckets.values()) {
    if (bucket.delta || bucket.truncated) {
      webContents.send('agent:tool-output-delta', {
        messageId: bucket.messageId,
        toolCallId: bucket.toolCallId,
        toolName: bucket.toolName,
        delta: bucket.delta,
        ...(bucket.truncated ? { truncated: true } : {}),
        sessionId: bucket.sessionId
      })
    }
  }
  clearAllBuckets()
}

function scheduleFlush(win: BrowserWindow): void {
  pendingWindow = win
  if (flushTimer !== null) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    const target = pendingWindow
    pendingWindow = null
    if (target) {
      sendCoalescedDeltas(target)
    }
  }, COALESCE_MS)
  flushTimer.unref?.()
}

/** 立即 flush 所有待发 delta（轮次边界事件前调用） */
export function flushMainDeltaCoalescer(win: BrowserWindow | null): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  pendingWindow = null
  if (win) {
    sendCoalescedDeltas(win)
  } else {
    clearAllBuckets()
  }
}

export function pushMainThinkingDelta(
  win: BrowserWindow | null,
  messageId: string,
  delta: string,
  sessionId?: string
): void {
  if (!delta || !canSendToWindow(win)) return
  getBucket(messageId, sessionId).thinking += delta
  scheduleFlush(win)
}

export function pushMainTextDelta(
  win: BrowserWindow | null,
  messageId: string,
  delta: string,
  sessionId?: string
): void {
  if (!delta || !canSendToWindow(win)) return
  getBucket(messageId, sessionId).text += delta
  scheduleFlush(win)
}

export function pushMainToolCallDelta(
  win: BrowserWindow | null,
  messageId: string,
  toolCallId: string,
  argumentsDelta: string,
  sessionId?: string
): void {
  if (!argumentsDelta || !canSendToWindow(win)) return
  const key = `${messageId}\0${toolCallId}`
  let bucket = toolCallDeltaBuckets.get(key)
  if (!bucket) {
    bucket = { messageId, toolCallId, argumentsDelta: '', sessionId }
    toolCallDeltaBuckets.set(key, bucket)
  }
  bucket.argumentsDelta += argumentsDelta
  scheduleFlush(win)
}

export function pushMainToolOutputDelta(
  win: BrowserWindow | null,
  messageId: string,
  toolCallId: string,
  toolName: string,
  delta: string,
  truncated: boolean | undefined,
  sessionId?: string
): void {
  if ((!delta && !truncated) || !canSendToWindow(win)) return
  const key = `${messageId}\0${toolCallId}`
  let bucket = toolOutputDeltaBuckets.get(key)
  if (!bucket) {
    bucket = { messageId, toolCallId, toolName, delta: '', truncated: false, sessionId }
    toolOutputDeltaBuckets.set(key, bucket)
  }
  if (delta) bucket.delta += delta
  if (truncated) bucket.truncated = true
  scheduleFlush(win)
}

/** 测试重置内部状态 */
export function resetMainDeltaCoalescerForTests(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  pendingWindow = null
  clearAllBuckets()
}
