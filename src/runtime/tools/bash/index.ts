/**
 * bash 工具入口 — ToolExecutor 实现
 *
 * 与原有 bashTool.ts 的区别：
 * 1. 使用 `spawn(shell, args)` 替代 `exec(command)`，可控制 shell 类型
 * 2. 使用 `OutputAccumulator` 替代 `stdoutBuffer += chunk`，支持流式截断与临时文件溢出
 * 3. 前台等待有让出边界（默认 120s）：到点进程仍存活则登记为持久会话（processRegistry）
 *    并返回 ref，由 shell_session 工具续操作，而不是强制终止
 * 4. 新增 `workdir` 参数（相对路径），无需再写 `cd xxx && ...`
 * 5. 渐进式终止：Unix SIGTERM→3s→SIGKILL，Windows taskkill
 * 6. 工具描述按 shell 平台动态生成（参见 prompt.ts）
 * 7. 默认执行后端可替换：通过 `BashOperations` 接口注入（便于测试 / 远程执行）
 */
import { resolve } from 'path'
import { existsSync } from 'fs'
import { canonicalizeExistingPath, isPathWithinRoot } from '../../permissions/pathAccess'
import { readFile } from 'fs/promises'
import type { ChildProcess } from 'child_process'
import type { ToolExecutor, ToolContext, ToolResult } from '../types'
import {
  snapshotWorkspace,
  snapshotMtimes,
  diffSnapshots,
  isUnreadablePath,
  readFileSnapshot,
  type WorkspaceSnapshot,
  type MtimeSnapshot
} from '../../checkpoints/snapshot'
import { join } from 'path'
import { getShellConfig, getShellEnv, killProcessTree, spawnShell, waitForChildProcess } from './shell'
import { OutputAccumulator } from './output-accumulator'
import { renderBashDescription } from './prompt'
import { OutputSink, resolveAvailableArchiveTools } from '../OutputSink'
import { sha256File, buildArtifactRef } from '../../artifacts/artifactRef'
import { processRegistry, ProcessSessionError } from '../../process'
import { StreamOutputSanitizer } from './outputSanitizer'
import { resolveOutputEncoding } from './consoleCodePage'
import type { BashOperations, BashToolParams } from './types'
import { resolveToolArg } from '../toolArgResolver'
import { isDestructiveBashCommand } from './classifyCommand'
import { assertSideEffectAllowed } from '../types'
import { acquireWorkspaceWriteLock, isWorkspaceTrusted } from '../../workspace'

export { getShellConfig } from './shell'

/** 前台等待边界：到点进程仍存活则登记为持久会话并返回 ref。模型不可见的时间旋钮一律不给。 */
const DEFAULT_YIELD_AFTER_MS = 120_000
// 宿主级覆盖（E2E / 运维），与 NOVA_STALL_DEBUG 等既有旋钮同类；不设置则用默认边界。
const envYieldMs = Number(process.env['NOVA_BASH_YIELD_BOUNDARY_MS'])
let yieldAfterMs =
  Number.isFinite(envYieldMs) && envYieldMs > 0 ? envYieldMs : DEFAULT_YIELD_AFTER_MS
let persistentShellEnabled = true

/**
 * 部署级开关（~/.nova/settings.json 的 persistentShellSessions）：关闭后退回旧语义——
 * 边界到点强制终止。删除条件：量化门数据与 E2E 稳定运行一个完整发布周期后移除开关。
 */
export function setPersistentShellEnabled(enabled: boolean): void {
  persistentShellEnabled = enabled
}

/** 前台实时终端流式输出节流间隔（ms）与单次调用屏幕缓冲上限（字节） */
export const LIVE_TOOL_OUTPUT_THROTTLE_MS = 150
export const MAX_LIVE_TOOL_OUTPUT_BYTES = 64 * 1024

function trimTailToUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return { text, truncated: false }
  let start = buf.length - maxBytes
  // 跳过 UTF-8 续字节（10xxxxxx），避免截断在多字节字符中间
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++
  return { text: buf.subarray(start).toString('utf8'), truncated: true }
}

/** 仅供测试注入让出边界，避免真等 120 秒；恢复默认也调用它传入 120_000。 */
export function setBashYieldBoundaryForTests(ms: number): void {
  yieldAfterMs = ms
}

/**
 * 注入默认执行后端（用于测试 / 自定义环境）。
 * 传入 null 恢复为内建 spawn 后端。
 */
let defaultOperations: BashOperations | null = null

/**
 * 工具描述懒缓存。第一次访问 `bashTool.description` 时渲染，后续命中缓存。
 * `setBashEnvironment()` 会清空缓存让自定义 shellPath 生效。
 */
let descriptionCache: string | null = null

export function setBashOperations(ops: BashOperations | null): void {
  defaultOperations = ops
  descriptionCache = null
}

/** 清空描述缓存（在 shellPath / binDirs 变化时调用）。 */
export function invalidateBashDescriptionCache(): void {
  descriptionCache = null
}

/**
 * bash 工具 — 在工作区中执行 shell 命令
 *
 * 工具描述按 `ShellConfig.name + platform` 渲染，懒加载到 `description` getter。
 */
export const bashTool: ToolExecutor = {
  name: 'bash',
  /**
   * 工具描述：懒缓存。AgentLoop 每轮都会拉取工具定义，
   * 缓存可避免每次都重跑 Shell 发现（existsSync）。
   * `setBashEnvironment()` 会清空缓存，让自定义 shellPath 生效。
   */
  get description(): string {
    if (descriptionCache === null) {
      descriptionCache = renderBashDescription(getShellConfig().name, process.platform)
    }
    return descriptionCache
  },
  executionMode: 'sequential',
  maxResultSizeChars: 50 * 1024,
  parameters: {
    type: 'object',
    properties: {
      // 模型残留传 timeout 会被静默忽略：validateAndRepairToolArgs 只遍历
      // args 与 schema.properties 的交集键，未声明的键不参与校验也不报错。
      command: {
        type: 'string',
        description: 'The shell command to execute'
      },
      workdir: {
        type: 'string',
        description: 'Working directory relative to workingDir (optional); when omitted, runs in workingDir.'
      },
      description: {
        type: 'string',
        description: 'A short 5-10 word description (optional) to help the UI display the command.'
      },
      background: {
        type: 'boolean',
        description: 'Start the command immediately in the background and return a shell_session ref without waiting.'
      }
    },
    required: ['command']
  },

  async execute(
    args: Record<string, unknown>,
    context: ToolContext
  ): Promise<ToolResult> {
    const params = parseBashParams(args)
    if ('error' in params) {
      return { success: false, output: '', error: params.error }
    }

    const { command, workdir, background } = params
    let cwd: string
    try {
      cwd = resolveWorkdir(context.workingDir, workdir)
    } catch (e) {
      return { success: false, output: '', error: (e as Error).message }
    }

    if (background) {
      if (!persistentShellEnabled) {
        return { success: false, output: '', error: '当前配置已关闭持久终端会话，无法以 background 模式启动后台命令' }
      }
      if (!context.sessionId || !context.runId) {
        return { success: false, output: '', error: '缺少会话或运行身份，无法启动后台进程会话' }
      }
    }

    const shellConfig = getShellConfig(context.shellPath)
    const env = getShellEnv(context.binDirs ?? [], {
      workspaceTrusted: isWorkspaceTrusted(context.workspaceRoot ?? context.workingDir)
    })
    const outputEncoding = await resolveOutputEncoding(shellConfig.name)
    if (context.abortSignal?.aborted) {
      return { success: false, output: '', error: '命令已被用户取消' }
    }

    const destructive = isDestructiveBashCommand(command)
    const lock = destructive ? await acquireWorkspaceWriteLock(context) : undefined
    if (lock?.conflict) return lock.conflict
    try {
      if (destructive) assertSideEffectAllowed(context, 'bash')

      // 显式后台命令在启动后即归进程登记表并释放整仓锁，不拍全仓快照，避免把并发磁盘变化伪造为本轮可撤销范围。
      const beforeSnapshot = !background && context.checkpointManager
        ? await snapshotWorkspace(context.workingDir, {
            abortSignal: context.abortSignal,
            includeContent: destructive
          })
        : null
      // 取消后的执行前快照不完整，且用户已放弃该命令：不再启动进程
      if (context.abortSignal?.aborted) {
        return { success: false, output: '', error: '命令已被用户取消' }
      }

      // 大输出优先落到会话 artifact 目录，便于 ArtifactStore 认领
      const targetDir = !background && context.artifactStore && context.sessionId
        ? context.artifactStore.getArtifactsDir(context.sessionId)
        : undefined
      const accumulator = new OutputAccumulator({ targetDir, encoding: outputEncoding })

      // 终止原因追踪
      let terminationReason: 'timeout' | 'cancelled' | null = null
      let exitCode: number | null = null
      const capturedChildRef: { child: ChildProcess | null } = { child: null }
      let execError: Error | null = null

      // 内部 AbortController：把"用户取消"和"边界强制终止"统一编码为 abort 事件
      const internalController = new AbortController()
      const userSignal = context.abortSignal
      const onUserAbort = () => {
        terminationReason = 'cancelled'
        internalController.abort()
      }

      if (userSignal) {
        if (userSignal.aborted) {
          onUserAbort()
        } else {
          userSignal.addEventListener('abort', onUserAbort, { once: true })
        }
      }

      // 显式后台启动路径：起进程拿到 child 后立即登记并返回 ref，不等待前台让出边界
      if (background) {
        const sanitizer = new StreamOutputSanitizer(outputEncoding)
        let backlog = ''
        let sessionTarget: ReturnType<typeof processRegistry.register> | null = null
        let resolveChildReady!: (cp: ChildProcess | null) => void
        const childReadyPromise = new Promise<ChildProcess | null>(resolve => {
          resolveChildReady = resolve
        })
        let yieldedBg = false
        const ops: BashOperations = defaultOperations ?? createLocalBashOperations(shellConfig)

        try {
          const execPromise = ops.exec(command, cwd, {
            onData: (chunk) => {
              const text = sanitizer.push(chunk)
              if (sessionTarget) sessionTarget.append(text)
              else backlog += text
            },
            signal: internalController.signal,
            env,
            onChild: (cp) => {
              capturedChildRef.child = cp
              resolveChildReady(cp)
            }
          })
          void execPromise.catch(() => {})

          const startup = await Promise.race([
            childReadyPromise.then(cp => ({ kind: 'child' as const, cp })),
            execPromise.then(
              r => ({ kind: 'early_exit' as const, exitCode: r.exitCode }),
              err => ({ kind: 'error' as const, err: err instanceof Error ? err : new Error(String(err)) })
            )
          ])

          if (userSignal?.aborted || internalController.signal.aborted) {
            internalController.abort()
            await execPromise.catch(() => null)
            return { success: false, output: '', error: '命令已被用户取消' }
          }

          if (startup.kind === 'error') {
            return { success: false, output: backlog, error: `命令执行失败: ${startup.err.message}` }
          }

          const cp = capturedChildRef.child
          if (!cp) {
            return { success: false, output: backlog, error: '当前执行后端未提供后台进程句柄，无法以 background 模式启动' }
          }

          try {
            // 先取出注册前已到达的缓冲作为 seedOutput，避免进程已退出时 register 内 settle 后 append 被丢弃
            const seedOutput = backlog
            backlog = ''
            const handle = processRegistry.register({
              owner: { sessionId: context.sessionId!, runId: context.runId! },
              source: (context.resourceOwnerRunId !== undefined && context.resourceOwnerRunId !== context.runId)
                ? 'subagent-run'
                : 'main-run',
              command,
              workdir: cwd,
              destructive,
              seedOutput,
              killTree: () => killProcessTree(cp),
              writeStdin: async (data) => { cp.stdin?.write(data) },
              interrupt: process.platform === 'win32'
                ? undefined
                : (() => { try { return cp.kill('SIGINT') } catch { return false } }),
              flushPendingOutput: () => sanitizer.flush(),
              child: cp,
              checkpointBaseline: null
            })

            sessionTarget = handle
            if (backlog.length > 0) {
              handle.append(backlog)
              backlog = ''
            }
            if (startup.kind === 'early_exit') {
              handle.settle(startup.exitCode)
            } else {
              void execPromise.then(r => {
                if (r.exitCode !== null || cp.exitCode !== null || cp.signalCode !== null) {
                  handle.settle(r.exitCode)
                }
              }).catch(() => {})
            }
            yieldedBg = true

            const { page, state, exitCode: sessionExitCode } =
              processRegistry.readPage(handle.ref, context.sessionId!)
            let output = page.text
            if (output.length === 0) output = '(尚无输出)'
            if (page.hasMore) {
              output += '\n[输出未读完，继续用 shell_session 的 read 动作读取]'
            }
            let artifactId: string | undefined
            if (page.spill) {
              const claimed = await claimSpillArtifact(page.spill, context)
              artifactId = claimed.artifactId
              if (claimed.line) output += `\n${claimed.line}`
            }
            const backgroundUndoNotice = context.checkpointManager
              ? '（后台命令产生的磁盘改动不会自动归入本轮可撤销清单）'
              : ''
            output += state === 'running'
              ? `\n[后台进程已启动 ref: ${handle.ref} —— 用 shell_session 的 list 查看列表，read 读取输出，write 写入输入（自带换行），stop 终止]${backgroundUndoNotice}`
              : `\n[后台进程已退出 ref: ${handle.ref}，退出码: ${
                  sessionExitCode !== null ? sessionExitCode : '（未报告退出码）'
                }，可用 shell_session read 收取剩余输出]${backgroundUndoNotice}`

            return {
              success: true,
              output,
              processOutcome: state === 'exited'
                ? { state, exitCode: sessionExitCode }
                : { state },
              processHandle: { ref: handle.ref, state },
              ...(state === 'exited' && sessionExitCode !== null ? { exitCode: sessionExitCode } : {}),
              ...(artifactId ? { artifactId } : {})
            }
          } catch (e) {
            if (!(e instanceof ProcessSessionError)) throw e
            internalController.abort()
            await execPromise.catch(() => null)
            return { success: false, output: backlog, error: e.message }
          }
        } finally {
          userSignal?.removeEventListener('abort', onUserAbort)
          if (!yieldedBg) {
            const cp = capturedChildRef.child
            if (cp && cp.exitCode === null && cp.signalCode === null) {
              void killProcessTree(cp).catch(error => console.error('bash 进程终止失败:', error))
            }
          }
        }
      }

      // 前台运行期间将净化后的终端输出节流推送到瞬态事件总线（最多 64 KiB/次，绝不落会话盘）
      const liveBus = context.eventBus
      const liveRef = context.invocationRef
      const liveSanitizer = liveBus && liveRef ? new StreamOutputSanitizer(outputEncoding) : null
      let pendingLiveDelta = ''
      let liveTruncated = false
      let liveFlushTimer: ReturnType<typeof setTimeout> | null = null
      let liveActive = Boolean(liveBus && liveRef)

      const flushLiveDelta = () => {
        if (liveFlushTimer !== null) {
          clearTimeout(liveFlushTimer)
          liveFlushTimer = null
        }
        if (!liveActive || !liveBus || !liveRef || pendingLiveDelta.length === 0) return
        const capped = trimTailToUtf8Bytes(pendingLiveDelta, MAX_LIVE_TOOL_OUTPUT_BYTES)
        const truncated = liveTruncated || capped.truncated
        pendingLiveDelta = ''
        liveTruncated = false
        liveBus.emit({
          type: 'tool_output_delta',
          messageId: liveRef.messageId,
          toolCallId: liveRef.toolCallId,
          toolName: 'bash',
          delta: capped.text,
          ...(truncated ? { truncated: true } : {}),
          sessionId: liveRef.sessionId
        })
      }

      const stopLiveOutput = () => {
        liveActive = false
        pendingLiveDelta = ''
        liveTruncated = false
        if (liveFlushTimer !== null) {
          clearTimeout(liveFlushTimer)
          liveFlushTimer = null
        }
      }

      // 输出喂送可切换：前台阶段进 accumulator 与瞬态流式缓冲；让出后改喂持久会话
      let feed: (chunk: Buffer) => void = (chunk) => {
        accumulator.append(chunk)
        if (!liveActive || !liveSanitizer) return
        const clean = liveSanitizer.push(chunk)
        if (!clean) return
        pendingLiveDelta += clean
        if (Buffer.byteLength(pendingLiveDelta, 'utf8') > MAX_LIVE_TOOL_OUTPUT_BYTES) {
          const capped = trimTailToUtf8Bytes(pendingLiveDelta, MAX_LIVE_TOOL_OUTPUT_BYTES)
          pendingLiveDelta = capped.text
          liveTruncated = true
        }
        if (liveFlushTimer === null) {
          liveFlushTimer = setTimeout(flushLiveDelta, LIVE_TOOL_OUTPUT_THROTTLE_MS)
        }
      }

      let yieldTimer: ReturnType<typeof setTimeout> | null = null
      const yieldPromise = new Promise<'yield'>(resolve => {
        yieldTimer = setTimeout(() => resolve('yield'), yieldAfterMs)
      })
      // 让出后的进程由 registry 与清理路径负责，finally 的兜底杀树守卫据此跳过
      let yielded = false

      // 选择执行后端
      const ops: BashOperations = defaultOperations ?? createLocalBashOperations(shellConfig)

      try {
        const execPromise = ops.exec(command, cwd, {
          onData: (chunk) => feed(chunk),
          signal: internalController.signal,
          env,
          onChild: (cp) => { capturedChildRef.child = cp }
        })
        // 让出路径在竞速胜出后可能先去做别的 await，原 promise 的拒绝若恰落在
        // 那个窗口会无人消费；先挂一个中性 catch，派生链各自另行处理。
        void execPromise.catch(() => {})

        // 与让出边界竞速：先退出走原收尾；到点仍存活则登记为持久会话
        const outcome = await Promise.race([
          execPromise.then(r => ({ kind: 'exit' as const, exitCode: r.exitCode })),
          yieldPromise.then(() => ({ kind: 'yield' as const }))
        ])

        if (outcome.kind === 'yield') {
          if (yieldTimer) {
            clearTimeout(yieldTimer)
            yieldTimer = null
          }
          const cp = capturedChildRef.child

          if (cp && (cp.exitCode !== null || cp.signalCode !== null)) {
            // 边界竞态：定时器触发时进程恰好已退出 → 不注册，按 exit 分支同一收尾内联交付
            const r = await execPromise.catch(() => null)
            exitCode = r?.exitCode ?? null
          } else if (internalController.signal.aborted || !persistentShellEnabled || !cp || !context.sessionId || !context.runId) {
            // 不登记：用户已取消（杀树进行中）/ 开关关闭 / 后端未暴露 child / 缺归属身份——退回边界强制终止
            if (terminationReason === null) terminationReason = 'timeout'
            internalController.abort()
            await execPromise.catch(() => null)
          } else {
            stopLiveOutput()
            // 登记为持久会话。先同步切换喂送目标再收尾 accumulator：
            // closeTempFile 的 await 窗口内到达的输出进 backlog，绝不丢弃
            const sanitizer = new StreamOutputSanitizer(outputEncoding)
            let backlog = ''
            let sessionTarget: ReturnType<typeof processRegistry.register> | null = null
            feed = (chunk) => {
              const text = sanitizer.push(chunk)
              if (sessionTarget) sessionTarget.append(text)
              else backlog += text
            }
            accumulator.finish()
            const preYieldSnapshot = accumulator.snapshot()
            const seed = StreamOutputSanitizer.sanitize(preYieldSnapshot.content)
            // 预让出窗口的溢出文件随之关闭；未认领的残留由启动 GC 按 nova-bash- 前缀清扫
            await accumulator.closeTempFile()

            try {
              // 让出前仍在整仓锁内：仅把让出前可归因的改动记入本 run 的可撤销记录；
              // 转入后台释放整仓锁后不再持有全仓快照基线，避免将其他 run 的文件改动错记进本轮撤销清单。
              await recordCheckpoint(beforeSnapshot, context)

              const handle = processRegistry.register({
                owner: { sessionId: context.sessionId, runId: context.runId },
                source: (context.resourceOwnerRunId !== undefined && context.resourceOwnerRunId !== context.runId)
                  ? 'subagent-run'
                  : 'main-run',
                command,
                workdir: cwd,
                destructive,
                seedOutput: seed,
                killTree: () => killProcessTree(cp),
                writeStdin: async (data) => { cp.stdin?.write(data) },
                interrupt: process.platform === 'win32'
                  ? undefined
                  : (() => { try { return cp.kill('SIGINT') } catch { return false } }),
                // 终结前排空净化器滞留的无尾换行行（REPL 提示符），由 registry 在 settle 前入账
                flushPendingOutput: () => sanitizer.flush(),
                child: cp,
                checkpointBaseline: null
              })

              sessionTarget = handle
              if (backlog.length > 0) {
                handle.append(backlog)
                backlog = ''
              }
              // 执行后端拒绝不证明进程退出；失败路径由 child close 确认。
              void execPromise.then(r => {
                if (r.exitCode !== null || cp.exitCode !== null || cp.signalCode !== null) {
                  handle.settle(r.exitCode)
                }
              }).catch(() => {})
              yielded = true

              const sessionId = context.sessionId
              const { page, state, exitCode: sessionExitCode } =
                processRegistry.readPage(handle.ref, sessionId)

              let output = page.text
              if (output.length === 0) output = '(尚无输出)'
              if (page.hasMore) {
                output += '\n[输出未读完，继续用 shell_session 的 read 动作读取]'
              }
              let artifactId: string | undefined
              if (page.spill) {
                const claimed = await claimSpillArtifact(page.spill, context)
                artifactId = claimed.artifactId
                if (claimed.line) output += `\n${claimed.line}`
              }
              // 让出前就已超阈值的输出同样按既有溢出管道认领，全文不因转会话而丢失
              if (preYieldSnapshot.truncated && preYieldSnapshot.fullOutputPath) {
                const preClaimed = await claimSpillArtifact(
                  { path: preYieldSnapshot.fullOutputPath, totalBytes: preYieldSnapshot.totalBytes },
                  context
                )
                artifactId = artifactId ?? preClaimed.artifactId
                if (preClaimed.line) output += `\n${preClaimed.line}`
              }
              const backgroundUndoNotice = context.checkpointManager
                ? '（让出前的文件改动已纳入可撤销记录；转入后台后产生的磁盘改动不再自动归入本轮可撤销清单）'
                : ''
              output += state === 'running'
                ? `\n[进程仍在运行 ref: ${handle.ref} —— 用 shell_session 工具的 read 继续观察输出，write 写入输入（自带换行），stop 终止]${backgroundUndoNotice}`
                : `\n[进程已退出 ref: ${handle.ref}，可用 shell_session read 收取剩余输出]${backgroundUndoNotice}`

              return {
                success: true,
                output,
                processOutcome: state === 'exited'
                  ? { state, exitCode: sessionExitCode }
                  : { state },
                processHandle: { ref: handle.ref, state },
                ...(state === 'exited' && sessionExitCode !== null ? { exitCode: sessionExitCode } : {}),
                ...(artifactId ? { artifactId } : {})
              }
            } catch (e) {
              if (!(e instanceof ProcessSessionError)) throw e
              // 容量超限：明确报错，不静默淘汰已登记的会话；退回边界终止语义收尾
              terminationReason = 'timeout'
              internalController.abort()
              await execPromise.catch(() => null)
              await recordCheckpoint(beforeSnapshot, context)
              const { output, artifactId, truncationMeta } = await buildOutputWithArtifact(
                preYieldSnapshot,
                context
              )
              return {
                success: false,
                output,
                error: e.message,
                ...(artifactId ? { artifactId } : {}),
                ...(truncationMeta ? { truncationMeta } : {})
              }
            }
          }
        } else {
          exitCode = outcome.exitCode
        }
      } catch (err) {
        // 兜底：exec 后端本身报错（如 spawn ENOENT）
        execError = err instanceof Error ? err : new Error(String(err))
      } finally {
        stopLiveOutput()
        userSignal?.removeEventListener('abort', onUserAbort)
        if (yieldTimer) {
          clearTimeout(yieldTimer)
          yieldTimer = null
        }
        // 兜底杀进程：后端未必响应 abort；让出后的进程归 registry 管，此处不得杀
        if (!yielded) {
          const cp = capturedChildRef.child
          if (cp && cp.exitCode === null && cp.signalCode === null) {
            void killProcessTree(cp).catch(error => console.error('bash 进程终止失败:', error))
          }
        }
      }

      // 区分"exec 后端抛错"和"边界终止/取消"——后者通过 internalController.signal 走 kill 路径，
      // spawn 自身会因 signal abort 而 reject（错误信息 "The operation was aborted"），
      // 我们需要把它映射回 terminationReason 对应的用户提示。
      if (execError) {
        const aborted = internalController.signal.aborted
        if (aborted) {
          // signal abort 路径 → 维持 terminationReason（'timeout' 或 'cancelled'）
          // exit code 用 null（进程未正常退出）
          accumulator.finish()
          const snapshot = accumulator.snapshot()
          await accumulator.closeTempFile()
          await recordCheckpoint(beforeSnapshot, context)
          return composeResult(null, terminationReason, yieldAfterMs, snapshot, context)
        }
        // 非 abort 错误：spawn ENOENT 等
        accumulator.finish()
        await recordCheckpoint(beforeSnapshot, context)
        return { success: false, output: '', error: `命令执行失败: ${execError.message}` }
      }

      accumulator.finish()
      const snapshot = accumulator.snapshot()
      await accumulator.closeTempFile()

      await recordCheckpoint(beforeSnapshot, context)

      return composeResult(exitCode, terminationReason, yieldAfterMs, snapshot, context)
    } finally {
      lock?.release?.()
    }
  }
}

/** 兼容导出：让老测试 / 外部代码可以拿到动态描述。 */
export function getBashDescription(context: { shellPath?: string } = {}): string {
  const cfg = getShellConfig(context.shellPath)
  return renderBashDescription(cfg.name, process.platform)
}

// ── 内部工具 ──────────────────────────────────────────

function parseBashParams(args: Record<string, unknown>):
  | { error: string }
  | { command: string; workdir: string | undefined; background: boolean } {
  // 参数名别名兼容：command 可能被模型写成 cmd / shell / run
  const command = resolveToolArg(args, 'command') ?? ''
  if (!command.trim()) {
    return { error: '缺少 command 参数' }
  }
  if (args.background !== undefined && typeof args.background !== 'boolean') {
    return { error: 'background 参数必须为布尔值' }
  }
  const workdir = typeof args.workdir === 'string' && args.workdir.length > 0
    ? args.workdir
    : undefined
  return { command, workdir, background: args.background === true }
}

function resolveWorkdir(workingDir: string, workdir: string | undefined): string {
  if (!workdir) return workingDir
  const workspaceReal = canonicalizeExistingPath(workingDir)
  if (!workspaceReal.ok) {
    throw new Error(`工作区路径无法解析`)
  }
  const resolved = resolve(workingDir, workdir)
  const resolvedReal = canonicalizeExistingPath(resolved)
  if (!resolvedReal.ok) {
    throw new Error(`workdir "${workdir}" 不存在或无法解析`)
  }
  if (!isPathWithinRoot(workspaceReal.path, resolvedReal.path)) {
    throw new Error(`workdir "${workdir}" 逃逸工作区边界，已拒绝执行`)
  }
  return resolvedReal.path
}

async function recordCheckpoint(
  beforeSnapshot: WorkspaceSnapshot | null,
  context: ToolContext
): Promise<void> {
  if (!beforeSnapshot || !context.checkpointManager) return
  try {
    const afterMtimes = await snapshotMtimes(context.workingDir)
    await recordCheckpointChanges(beforeSnapshot, afterMtimes, context)
  } catch (e) {
    console.error('bash 快照对比失败:', e)
  }
}

/** 把 baseline 与当前 mtimes 之间的改动喂给 checkpoint */
export async function recordCheckpointChanges(
  baseline: WorkspaceSnapshot,
  mtimes: MtimeSnapshot,
  context: ToolContext
): Promise<void> {
  const checkpointManager = context.checkpointManager
  if (!checkpointManager) return
  const changes = diffSnapshots(baseline, mtimes)

  const deletedSet = new Set(changes.deleted)
  const addedSet = new Set(changes.added)
  const modifiedSet = new Set(
    changes.modified.filter(relPath => !deletedSet.has(relPath) && !addedSet.has(relPath))
  )
  for (const relPath of modifiedSet) {
    const entry = baseline.files.get(relPath)
    if (entry) {
      // 内容未知时只登记跳过，不写空备份
      if (entry.content === undefined) {
        checkpointManager.recordBashSkippedFile(join(context.workingDir, relPath), entry.size)
      } else if (!await hasSameBytes(join(context.workingDir, relPath), entry.content)) {
        checkpointManager.recordBashChange(
          join(context.workingDir, relPath),
          entry.content,
          false
        )
      }
    }
  }
  for (const relPath of addedSet) {
    checkpointManager.recordBashChange(
      join(context.workingDir, relPath),
      Buffer.alloc(0),
      true
    )
  }
  for (const relPath of deletedSet) {
    const entry = baseline.files.get(relPath)
    if (entry) {
      // 内容未知时只登记跳过，不写空备份
      if (entry.content === undefined) {
        checkpointManager.recordBashSkippedFile(join(context.workingDir, relPath), entry.size)
      } else {
        checkpointManager.recordBashChange(
          join(context.workingDir, relPath),
          entry.content,
          false,
          true
        )
      }
    }
  }
}

/** mtime 变了但字节未变（touch、格式化无改动、git checkout 同内容）不算改动 */
async function hasSameBytes(fullPath: string, original: Buffer): Promise<boolean> {
  try {
    return (await readFile(fullPath)).equals(original)
  } catch {
    return false
  }
}

/** 与 checkpoints/snapshot.ts 的 MAX_SNAPSHOT_FILE_SIZE 同取舍：超大文件只记 mtime 不读内容 */
const CONTENT_SNAPSHOT_MAX_BYTES = 10 * 1024 * 1024

/**
 * 会话边界的滚动基线：为变化过或此前未知的文件重读内容（>10MB 只记 mtime），
 * 删除已删文件条目，其余原样保留（保留原 content 才能支撑后续回退备份）。
 * 本次扫描未知的路径保留旧条目并沿用未知标记，避免下次误判新增或删除。
 */
export async function refreshCheckpointBaseline(
  baseline: WorkspaceSnapshot,
  current: MtimeSnapshot,
  workingDir: string
): Promise<WorkspaceSnapshot> {
  const next: WorkspaceSnapshot = { files: new Map(), unreadable: new Set(current.unreadable) }
  for (const [relPath, entry] of baseline.files) {
    const mtimeMs = current.mtimes.get(relPath)
    if (mtimeMs === entry.mtimeMs || (mtimeMs === undefined && isUnreadablePath(current.unreadable, relPath))) {
      next.files.set(relPath, entry)
    }
  }
  for (const relPath of current.mtimes.keys()) {
    if (next.files.has(relPath)) continue
    const entry = await readFileSnapshot(join(workingDir, relPath), size => size <= CONTENT_SNAPSHOT_MAX_BYTES)
    if (entry === 'unreadable') next.unreadable.add(relPath)
    else if (entry !== 'missing') next.files.set(relPath, entry)
  }
  return next
}

/**
 * 会话边界记账：记录 baseline 以来的改动并滚动基线存回 registry。
 * bash 让出路径的初始基线经 register 入参存入；之后每次 shell_session 调用都走这里。
 * 边界扫描记录的是已发生的改动，不响应取消。
 */
export async function recordSessionBoundary(ref: string, context: ToolContext): Promise<void> {
  const sessionId = context.sessionId ?? ''
  const baseline = processRegistry.getCheckpointBaseline(ref, sessionId)
  if (!baseline) return
  const mtimes = await snapshotMtimes(context.workingDir)
  await recordCheckpointChanges(baseline, mtimes, context)
  const next = await refreshCheckpointBaseline(baseline, mtimes, context.workingDir)
  processRegistry.updateCheckpointBaseline(ref, sessionId, next)
}

async function composeResult(
  exitCode: number | null,
  terminationReason: 'timeout' | 'cancelled' | null,
  boundaryMs: number,
  snapshot: ReturnType<OutputAccumulator['snapshot']>,
  context?: ToolContext
): Promise<ToolResult> {
  const { output: outputWithPath, artifactId, truncationMeta } = await buildOutputWithArtifact(
    snapshot,
    context
  )

  if (terminationReason === 'timeout') {
    return {
      success: false,
      output: outputWithPath,
      error: `命令执行超时（${Math.round(boundaryMs / 1000)} 秒），已强制终止`,
      processOutcome: { state: 'unconfirmed' },
      ...(exitCode !== null ? { exitCode } : {}),
      ...(artifactId ? { artifactId } : {}),
      ...(truncationMeta ? { truncationMeta } : {})
    }
  }
  if (terminationReason === 'cancelled') {
    return {
      success: false,
      output: outputWithPath,
      error: '命令已被用户取消',
      processOutcome: { state: 'unconfirmed' },
      ...(exitCode !== null ? { exitCode } : {}),
      ...(artifactId ? { artifactId } : {}),
      ...(truncationMeta ? { truncationMeta } : {})
    }
  }
  if (exitCode === null) {
    return {
      success: false,
      output: outputWithPath,
      error: '命令未正常退出（可能因信号终止）',
      processOutcome: { state: 'unconfirmed' },
      ...(artifactId ? { artifactId } : {}),
      ...(truncationMeta ? { truncationMeta } : {})
    }
  }
  if (exitCode !== 0) {
    // 命令已正常跑完，只是返回了非零退出码。这不等于"工具故障"——
    // grep/findstr 无匹配、where 未找到、构建报错等都属于业务结果，模型需要
    // 拿到完整 stdout/stderr 才能判断是正常结果还是真错误。
    //
    // 历史问题：这里曾返回 success:false，上层 toolBatchExecutor 在失败分支会丢弃
    // output、只把 "命令退出码: N" 喂给模型，导致模型看不到任何输出而盲目重试。
    // 现在统一按"工具执行成功、命令退出码非零"处理：保留完整输出 + 退出码标注，
    // 由模型自行判断。真正的工具故障（超时 / 取消 / 信号终止 / spawn 失败）仍走
    // success:false 分支。
    return {
      success: true,
      output: prependExitCodeNotice(outputWithPath, exitCode),
      processOutcome: { state: 'exited', exitCode },
      exitCode,
      ...(artifactId ? { artifactId } : {}),
      ...(truncationMeta ? { truncationMeta } : {})
    }
  }
  return {
    success: true,
    output: outputWithPath || '(命令执行成功，无输出)',
    processOutcome: { state: 'exited', exitCode },
    exitCode,
    ...(artifactId ? { artifactId } : {}),
    ...(truncationMeta ? { truncationMeta } : {})
  }
}

/**
 * 把会话溢出文件认领为 artifact。文件已不存在（此前认领被搬走 / 已清理）时返回空行；
 * 无 artifactStore 或认领失败时退化为本地路径提示。
 */
export async function claimSpillArtifact(
  spill: { path: string; totalBytes: number },
  context: ToolContext
): Promise<{ artifactId?: string; line: string | null }> {
  if (!existsSync(spill.path)) return { line: null }
  if (!context.artifactStore || !context.sessionId) {
    return { line: `[完整输出已溢出保存: ${spill.path}]` }
  }
  try {
    const sha256 = await sha256File(spill.path)
    const meta = await context.artifactStore.writeFromPath(context.sessionId, spill.path, {
      toolName: 'bash',
      truncated: true
    })
    return {
      artifactId: meta.id,
      line: `[完整输出已溢出保存: ${buildArtifactRef(meta.id, sha256, spill.totalBytes)}（本地文件 ${spill.path}）]`
    }
  } catch {
    return { line: `[完整输出已溢出保存: ${spill.path}]` }
  }
}

/**
 * 构建 bash 输出文本：有 artifactStore 时用 writeFromPath + formatNotice；
 * 否则保持旧的 [Full output saved to: ...] 兜底。
 */
async function buildOutputWithArtifact(
  snapshot: ReturnType<OutputAccumulator['snapshot']>,
  context?: ToolContext
): Promise<{
  output: string
  artifactId?: string
  truncationMeta?: ToolResult['truncationMeta']
}> {
  if (
    snapshot.truncated &&
    snapshot.fullOutputPath &&
    context?.artifactStore &&
    context.sessionId
  ) {
    const sha256 = await sha256File(snapshot.fullOutputPath)
    const meta = await context.artifactStore.writeFromPath(
      context.sessionId,
      snapshot.fullOutputPath,
      { toolName: 'bash', truncated: true }
    )
    const notice = OutputSink.formatNotice({
      totalLines: snapshot.totalLines,
      totalBytes: snapshot.totalBytes,
      shownLines: snapshot.outputLines,
      artifactId: meta.id,
      sha256,
      nextOffset: snapshot.outputLines + 1,
      availableArchiveTools: resolveAvailableArchiveTools(context.availableToolNames)
    })
    const output = snapshot.content.length > 0 ? `${snapshot.content}\n${notice}` : notice
    return {
      output,
      artifactId: meta.id,
      truncationMeta: {
        totalBytes: snapshot.totalBytes,
        totalLines: snapshot.totalLines,
        shownLines: snapshot.outputLines,
        truncated: true
      }
    }
  }

  return {
    output: appendFullOutputPath(snapshot.content, snapshot.fullOutputPath)
  }
}

/**
 * 给"退出码非零但已正常跑完"的输出加一行退出码标注。
 *
 * 标注里显式说明"非 0 不一定是错误"，避免模型一看到非零就误判为工具故障、
 * 进而盲目换命令重试。完整 stdout/stderr 原样保留在标注下方。
 */
function prependExitCodeNotice(content: string, exitCode: number): string {
  const marker = `[命令退出码: ${exitCode}（命令已执行完成；非 0 不一定是错误，请阅读下方输出判断）]`
  if (content.length === 0) return `${marker}\n(无输出)`
  return `${marker}\n${content}`
}

function appendFullOutputPath(content: string, path: string | undefined): string {
  if (!path) return content
  const tail = `\n[Full output saved to: ${path}]`
  if (content.length === 0) return tail.trimStart()
  return `${content}${tail}`
}

// ── 默认执行后端 ──────────────────────────────────────

/**
 * 内建的本地 shell 执行后端。
 *
 * 行为约定：
 * - 收到 `signal` abort → 立即调用 `killProcessTree(child.pid)` 杀整棵进程树
 * - 不区分"超时"和"用户取消"——上游通过是否 abort 自行判断
 * - 子进程的所有 stdout/stderr 都喂给 onData
 */
function createLocalBashOperations(shellConfig: ReturnType<typeof getShellConfig>): BashOperations {
  return {
    async exec(command, cwd, options) {
      const env = options.env ?? process.env
      // 取消只交给杀树：spawn 默认 abort 先杀根进程，会使后续杀树丢失后代。
      const child = spawnShell(shellConfig, command, cwd, env)
      options.onChild?.(child)

      let killed = false
      const killTree = () => {
        if (killed) return
        killed = true
        void killProcessTree(child).catch(error => console.error('bash 进程终止失败:', error))
      }

      if (options.signal) {
        if (options.signal.aborted) {
          killTree()
        } else {
          options.signal.addEventListener('abort', killTree, { once: true })
        }
      }

      child.stdout?.on('data', (chunk: Buffer) => options.onData(chunk))
      child.stderr?.on('data', (chunk: Buffer) => options.onData(chunk))

      return new Promise<{ exitCode: number | null }>((resolve, reject) => {
        child.once('error', (err) => {
          if (options.signal) options.signal.removeEventListener('abort', killTree)
          reject(err)
        })

        waitForChildProcess(child)
          .then((code) => {
            if (options.signal) options.signal.removeEventListener('abort', killTree)
            resolve({ exitCode: code })
          })
          .catch((err) => {
            if (options.signal) options.signal.removeEventListener('abort', killTree)
            reject(err)
          })
      })
    }
  }
}

// 重新导出 BashToolParams 方便外部扩展
export type { BashToolParams }

export { isInteractiveEntryCommand } from './interactiveEntry'
