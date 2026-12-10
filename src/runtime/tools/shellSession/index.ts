/**
 * shell_session 工具 — 操作 bash 让出后的持久进程会话。
 *
 * bash 前台等待到边界后把进程登记进 processRegistry 并返回 ref；本工具按 ref
 * 续操作：read 游标式读取（有界等待新输出）、write 写 stdin、interrupt 尽力中断、
 * stop 终止并收终态。进程生命周期归 processRegistry，本工具只发起请求与组装结果。
 */
import type { ToolContext, ToolExecutor, ToolResult } from '../types'
import { processRegistry, ProcessSessionError, type ReadPage } from '../../process'
import { recordSessionBoundary, claimSpillArtifact } from '../bash'
import { assertSideEffectAllowed } from '../types'
import { acquireWorkspaceWriteLock } from '../../workspace'

/** read 有界等待：输出静默该时长即返回（输出到达后重新计静默） */
const READ_SILENCE_MS = 2_000
/** read 有界等待硬上限 */
const READ_MAX_MS = 30_000
let readSilenceMs = READ_SILENCE_MS
let readMaxMs = READ_MAX_MS

/** 仅供测试注入等待参数 */
export function setShellSessionWaitForTests(opts: { silenceMs?: number; maxMs?: number }): void {
  if (opts.silenceMs !== undefined) readSilenceMs = opts.silenceMs
  if (opts.maxMs !== undefined) readMaxMs = opts.maxMs
}

const ACTIONS = new Set(['list', 'read', 'write', 'interrupt', 'stop'])

export const shellSessionTool: ToolExecutor = {
  name: 'shell_session',
  description:
    'Work with persistent process sessions started or handed off by bash: list lists sessions belonging to the current chat session; read reads new output (advancing the cursor); write writes input to the process stdin (content must carry its own trailing newline); interrupt sends an interrupt signal on a best-effort basis (returns an explicit notice when unsupported on Windows); stop terminates the process and collects the final output.',
  executionMode: 'sequential',
  maxResultSizeChars: 50_000,
  // list 与 read 仅观察后台进程状态/输出；write/interrupt/stop 都是实质动作
  isProgressNeutral: args => args.action === 'read' || args.action === 'list',
  parameters: {
    type: 'object',
    properties: {
      ref: { type: 'string', description: 'Process session reference returned by bash (required for read/write/interrupt/stop; omit for list)' },
      action: {
        type: 'string',
        enum: ['list', 'read', 'write', 'interrupt', 'stop'],
        description: 'The action to perform'
      },
      input: {
        type: 'string',
        description: 'Content written to the process stdin by the write action; must carry its own trailing newline to be received by line-buffered programs'
      }
    },
    required: ['action']
  },

  async execute(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    if (!context.sessionId) {
      return { success: false, output: '', error: '缺少会话身份，无法操作进程会话' }
    }
    const action = typeof args.action === 'string' ? args.action : ''
    if (!ACTIONS.has(action)) {
      return {
        success: false,
        output: '',
        error: `未知的 action: ${action || '(空)'}，可选 list / read / write / interrupt / stop`
      }
    }
    if (action === 'list') {
      return executeList(context)
    }
    const ref = typeof args.ref === 'string' ? args.ref : ''
    if (!ref) {
      return { success: false, output: '', error: '缺少 ref 参数（bash 返回的 processHandle.ref）' }
    }
    try {
      if (action === 'read') return await executeRead(ref, context)
      if (action === 'write') return await executeWrite(ref, args.input, context)
      if (action === 'interrupt') return await executeInterrupt(ref, context)
      return await executeStop(ref, context)
    } catch (e) {
      if (e instanceof ProcessSessionError) {
        return { success: false, output: '', error: e.message }
      }
      throw e
    }
  }
}

function executeList(context: ToolContext): ToolResult {
  const rows = processRegistry.listForSession(context.sessionId!)
  if (rows.length === 0) {
    return { success: true, output: '当前会话暂无后台进程会话。' }
  }
  const lines = rows.map((row) => {
    const status = row.state === 'running'
      ? '运行中'
      : `已退出（退出码: ${row.exitCode !== null ? row.exitCode : '未知'}${row.stoppedByUser ? '，已手动停止' : ''}）`
    const started = new Date(row.startedAt).toISOString()
    return `- ${row.ref} | ${status} | 启动于 ${started} | 命令: ${row.command}`
  })
  return {
    success: true,
    output: `当前会话共有 ${rows.length} 个进程会话：\n${lines.join('\n')}`
  }
}

/** 会话边界记账失败只降级（基线不滚动、下次重记），不阻断动作结果交付 */
async function recordBoundaryQuietly(ref: string, context: ToolContext): Promise<void> {
  try {
    await recordSessionBoundary(ref, context)
  } catch (e) {
    console.error('shell_session 会话边界 checkpoint 记账失败:', e)
  }
}

interface PageView {
  page: ReadPage
  state: 'running' | 'exited'
  exitCode: number | null
  /** 追加在输出尾部的提示（quiet / cap / 幂等终态） */
  notice: string | null
}

async function executeRead(ref: string, context: ToolContext): Promise<ToolResult> {
  const sessionId = context.sessionId!
  let view: PageView
  const first = processRegistry.readPage(ref, sessionId)
  if (first.page.text.length > 0 || first.page.hasMore) {
    view = { ...first, notice: null }
  } else if (first.state === 'running') {
    const outcome = await processRegistry.waitForOutput(ref, sessionId, {
      silenceMs: readSilenceMs,
      maxMs: readMaxMs,
      abortSignal: context.abortSignal
    })
    const next = processRegistry.readPage(ref, sessionId)
    if (outcome === 'quiet') {
      view = { ...next, notice: null }
    } else if (outcome === 'cap') {
      view = { ...next, notice: '[等待已达上限，继续 read 可再次等待]' }
    } else {
      // data / settled：直接交付增量（settled 后 readPage 已含终态）
      view = { ...next, notice: null }
    }
  } else {
    // 已退出且无未读：幂等终态，返回同一 exitCode，绝不退化为未知 ref 错误
    view = { ...first, notice: '(无更多输出，会话已结束)' }
  }

  await recordBoundaryQuietly(ref, context)

  let output = view.page.text
  if (output.length === 0) {
    output = view.state === 'exited' ? '(无更多输出，会话已结束)' : '(暂无新输出)'
  }
  if (view.notice) output += `\n${view.notice}`
  if (view.page.hasMore) output += '\n[输出未读完，继续 read]'
  const spill = view.page.spill
    ? await claimSpillArtifact(view.page.spill, context)
    : { line: null }
  if (spill.line) output += `\n${spill.line}`
  output +=
    view.state === 'running'
      ? `\n[进程仍在运行 ref: ${ref}]`
      : `\n[会话已结束，退出码: ${
          view.exitCode !== null ? view.exitCode : '（未报告退出码）'
        }]`
  return {
    success: true,
    output,
    processOutcome: view.state === 'exited'
      ? { state: 'exited', exitCode: view.exitCode }
      : { state: 'running' },
    processHandle: { ref, state: view.state },
    ...(view.state === 'exited' && view.exitCode !== null ? { exitCode: view.exitCode } : {}),
    ...(spill.artifactId ? { artifactId: spill.artifactId } : {})
  }
}

async function executeWrite(
  ref: string,
  rawInput: unknown,
  context: ToolContext
): Promise<ToolResult> {
  const sessionId = context.sessionId!
  const lock = processRegistry.describe(ref, sessionId).destructive
    ? await acquireWorkspaceWriteLock(context) : undefined
  if (lock?.conflict) return lock.conflict
  try {
    assertSideEffectAllowed(context, 'shell_session')
    const input = typeof rawInput === 'string' ? rawInput : ''
    const { state } = await processRegistry.writeInput(ref, sessionId, input)
    await recordBoundaryQuietly(ref, context)
    return {
      success: true,
      output: `已写入 ${input.length} 字节；进程当前${state === 'running' ? '仍在运行' : '已退出'}`
    }
  } finally {
    lock?.release?.()
  }
}

async function executeInterrupt(ref: string, context: ToolContext): Promise<ToolResult> {
  const sessionId = context.sessionId!
  let state: 'running' | 'exited'
  try {
    ;({ state } = processRegistry.interrupt(ref, sessionId))
  } catch (e) {
    if (e instanceof ProcessSessionError && e.code === 'unsupported-on-windows') {
      return {
        success: false,
        output: '',
        error: '当前平台不支持 interrupt（pipe 后端无法产生 Ctrl-C），请改用 stop 终止会话'
      }
    }
    throw e
  }
  await recordBoundaryQuietly(ref, context)
  return {
    success: true,
    output: `已向进程发送中断信号，进程当前${state === 'running' ? '仍在运行' : '已退出'}`,
    processOutcome: state === 'exited' ? { state, exitCode: null } : { state },
    processHandle: { ref, state }
  }
}

async function executeStop(ref: string, context: ToolContext): Promise<ToolResult> {
  const sessionId = context.sessionId!
  // 终止前的改动入账：先记账再杀进程，杀树期间的最后一批写入也能进 checkpoint
  await recordBoundaryQuietly(ref, context)
  const { page, exitCode, alreadyExited } = await processRegistry.stopSession(ref, sessionId)

  let output = page.text
  if (output.length === 0) output = '(无更多输出)'
  if (page.hasMore) output += '\n[输出未读完，继续 read]'
  const spill = page.spill
    ? await claimSpillArtifact(page.spill, context)
    : { line: null }
  if (spill.line) output += `\n${spill.line}`
  const alreadyNote = alreadyExited ? '（此前已结束）' : ''
  output +=
    exitCode !== null
      ? `\n[会话已终止${alreadyNote}，退出码: ${exitCode}]`
      : `\n[会话已终止${alreadyNote}（未报告退出码）]`
  return {
    success: true,
    output,
    processOutcome: { state: 'exited', exitCode },
    processHandle: { ref, state: 'exited' },
    ...(exitCode !== null ? { exitCode } : {}),
    ...(spill.artifactId ? { artifactId: spill.artifactId } : {})
  }
}
