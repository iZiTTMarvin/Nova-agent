/**
 * 写者租约接入工具的单测：edit / write 在租约被其它 run 持有时返回 WORKSPACE_CONFLICT。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, utimesSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ChildProcess } from 'child_process'
import { editTool, createReadState } from '../../../../src/runtime/tools/editTool'
import { readTool } from '../../../../src/runtime/tools/readTool'
import { writeTool, createWriteTool } from '../../../../src/runtime/tools/writeTool'
import {
  bashTool,
  setBashOperations,
  setBashYieldBoundaryForTests,
  setPersistentShellEnabled
} from '../../../../src/runtime/tools/bash'
import type { BashOperations } from '../../../../src/runtime/tools/bash/types'
import { shellSessionTool } from '../../../../src/runtime/tools/shellSession'
import { processRegistry } from '../../../../src/runtime/process'
import { CheckpointManager } from '../../../../src/runtime/checkpoints/CheckpointManager'
import {
  createDefaultReviewRestoreIo,
  executeReviewRestore,
  planReviewReject
} from '../../../../src/runtime/checkpoints/reviewRestore'
import { writerLeaseRegistry } from '../../../../src/runtime/workspace/WriterLease'
import type { ToolContext } from '../../../../src/runtime/tools/types'

const TMP = join(process.cwd(), '.test-workspace-lease')

describe('写者租约接入 edit / write', () => {
  let readState = createReadState()

  beforeEach(() => {
    mkdirSync(TMP, { recursive: true })
    readState = createReadState()
    writerLeaseRegistry.resetForTests()
  })

  afterEach(() => {
    setBashOperations(null)
    setBashYieldBoundaryForTests(120_000)
    setPersistentShellEnabled(true)
    processRegistry.resetForTests()
    rmSync(TMP, { recursive: true, force: true })
    writerLeaseRegistry.resetForTests()
  })

  function createContext(
    runId: string,
    resourceOwnerRunId = runId,
    isolatedReadState = readState
  ): ToolContext {
    return {
      workingDir: TMP,
      workspaceRoot: TMP,
      runId,
      resourceOwnerRunId,
      readState: isolatedReadState
    }
  }

  function lock(path: string, ownerRunId: string) {
    return writerLeaseRegistry.acquire({ scope: { kind: 'path', workspaceRoot: TMP, targetPath: join(TMP, path) },
      ownerRunId, treeRootRunId: ownerRunId })
  }

  it('write：同一 run 持有租约后写通过（幂等）', async () => {
    await lock('ok.txt', 'runA')
    const result = await writeTool.execute(
      { path: 'ok.txt', content: 'hello' },
      createContext('runA')
    )
    expect(result.success).toBe(true)
  })

  it('write：同一 run 持有租约后另一 run 写会等待（验证接入路径不抛错）', async () => {
    // runA 持有租约，runB 的写会进入等待队列；此处不等待超时，
    // 只验证：runA 写通过 + runB 的写 Promise 处于 pending（未 reject、未 resolve）
    await lock('blocked.txt', 'runA')
    const aResult = await writeTool.execute(
      { path: 'ok.txt', content: 'hello' },
      createContext('runA')
    )
    expect(aResult.success).toBe(true)

    // runB 发起写（会等待租约），用 Promise.race 探测它确实在等待而非立即失败
    const bPromise = writeTool.execute(
      { path: 'blocked.txt', content: 'x' },
      createContext('runB')
    )
    const settled = await Promise.race([
      bPromise.then(() => 'settled'),
      new Promise<'pending'>(r => setTimeout(() => r('pending'), 200))
    ])
    expect(settled).toBe('pending')
    // 释放 runA 让 runB 完成，避免泄露
    writerLeaseRegistry.release('runA')
    await bPromise
  })

  it('edit：同一 run 持有租约后编辑通过', async () => {
    writeFileSync(join(TMP, 'e.ts'), 'original\n')
    await readTool.execute({ path: 'e.ts' }, createContext('runA'))
    await lock('e.ts', 'runA')
    const result = await editTool.execute(
      { filePath: 'e.ts', edits: [{ oldText: 'original', newText: 'changed' }] },
      createContext('runA')
    )
    expect(result.success).toBe(true)
  })

  it('父持有 root 租约后 child 读同文件并以 root Owner 写入，不发生父子自锁', async () => {
    const parent = createContext('run-parent')
    const child = createContext(
      'run-child',
      'run-parent',
      createReadState()
    )
    await lock('shared.txt', 'run-parent')
    expect((await writeTool.execute(
      { path: 'shared.txt', content: 'from parent' },
      parent
    )).success).toBe(true)

    expect((await readTool.execute({ path: 'shared.txt' }, child)).success).toBe(true)
    const childWrite = writeTool.execute(
      { path: 'child.txt', content: 'from child' },
      child
    )
    const settled = await Promise.race([
      childWrite,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 200))
    ])
    expect(settled).not.toBe('timeout')
    expect(settled).toEqual(expect.objectContaining({ success: true }))
  })

  it('后台写子代理越界时保留原文件，父代理不能写入预留范围', async () => {
    const outside = join(TMP, 'outside.txt')
    const inside = join(TMP, 'owned.txt')
    writeFileSync(outside, 'intact')
    expect(writerLeaseRegistry.reserve({
      workspaceRoot: TMP, ownerRunId: 'child', treeRootRunId: 'parent', paths: [inside]
    })).toEqual([])
    const result = await writeTool.execute({ path: 'outside.txt', content: 'changed' },
      { ...createContext('child'), treeRootRunId: 'parent', writeScope: [inside] })
    expect(result.output).toContain('out_of_scope')
    expect(readFileSync(outside, 'utf8')).toBe('intact')
    const blocked = await writeTool.execute({ path: 'owned.txt', content: 'changed' }, createContext('parent'))
    expect(blocked.output).toContain('scope_reserved')
  })

  it('无 runId / workspaceRoot 时放行（向后兼容）', async () => {
    const result = await writeTool.execute(
      { path: 'compat.txt', content: 'x' },
      { workingDir: TMP, readState }
    )
    expect(result.success).toBe(true)
  })

  it('Shell 整仓写锁与 edit/write 单文件写入交错互斥，连续失败或取消后可再次写入', async () => {
    let releaseFileWrite!: () => void
    let enteredWrite!: () => void
    const enteredPromise = new Promise<void>(r => { enteredWrite = r })
    let shouldFail = false
    const slowWriteTool = createWriteTool({
      operations: {
        mkdir: async () => {},
        writeFile: async (absPath, content) => {
          enteredWrite()
          await new Promise<void>(r => { releaseFileWrite = r })
          if (shouldFail) throw new Error('disk busy')
          writeFileSync(absPath, content, 'utf8')
        }
      }
    })

    // 1. write 临界区内持有短锁，整仓 workspace 锁必须等待其退出
    const writePromise = slowWriteTool.execute(
      { path: 'slow.txt', content: 'v1' },
      createContext('run-write')
    )
    await enteredPromise

    const wsLockPromise = writerLeaseRegistry.acquire({
      scope: { kind: 'workspace', workspaceRoot: TMP },
      ownerRunId: 'run-shell',
      treeRootRunId: 'run-shell'
    })
    const blocked = await Promise.race([
      wsLockPromise.then(() => 'acquired'),
      new Promise<'pending'>(r => setTimeout(() => r('pending'), 40))
    ])
    expect(blocked).toBe('pending')

    // 让首次写入失败：短锁必须被释放，整仓锁立刻获得
    shouldFail = true
    releaseFileWrite()
    const failedRes = await writePromise
    expect(failedRes.success).toBe(false)

    const wsLock = await wsLockPromise
    expect(wsLock.ok).toBe(true)
    if (!wsLock.ok) return

    // 2. 整仓锁持有期间取消一次 write，释放整仓锁后再次写入必须成功
    const cancelAc = new AbortController()
    const cancelledWrite = writeTool.execute(
      { path: 'after-cancel.txt', content: 'nope' },
      { ...createContext('run-retry'), abortSignal: cancelAc.signal }
    )
    cancelAc.abort()
    await cancelledWrite

    wsLock.release?.()
    const retryOk = await writeTool.execute(
      { path: 'after-cancel.txt', content: 'recovered' },
      createContext('run-retry')
    )
    expect(retryOk.success).toBe(true)
    expect(readFileSync(join(TMP, 'after-cancel.txt'), 'utf8')).toBe('recovered')
  })

  it('后台 Shell 让出后 B 可正常编辑，撤销 A 只回滚让出前改动且不改 B 的文件，前台 Shell 仍完整可撤销', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'nova-bg-undo-ws-'))
    const cpDir = mkdtempSync(join(tmpdir(), 'nova-bg-undo-cp-'))
    try {
      const fileA = join(wsDir, 'a-before.txt')
      const fileB = join(wsDir, 'b-other.txt')
      const fileFg = join(wsDir, 'fg-shell.txt')
      writeFileSync(fileA, 'a-original', 'utf8')
      writeFileSync(fileB, 'b-original', 'utf8')
      writeFileSync(fileFg, 'fg-original', 'utf8')
      utimesSync(fileA, 1, 1)
      utimesSync(fileB, 1, 1)
      utimesSync(fileFg, 1, 1)

      const cpA = new CheckpointManager({ checkpointDir: cpDir, sessionId: 'sess-A', workspaceRoot: wsDir })

      class FakeBgChild {
        exitCode: number | null = null
        signalCode: string | null = null
        readonly pid: number | undefined = undefined
        readonly stdin = { write: () => {} }
        private readonly listeners: Record<'close' | 'error', Array<() => void>> = { close: [], error: [] }
        once(event: 'close' | 'error', listener: () => void): void { this.listeners[event].push(listener) }
        kill(): boolean { return false }
        emitClose(code: number | null): void {
          this.exitCode = code
          for (const fn of this.listeners.close.splice(0)) fn()
        }
      }

      let bgChild: FakeBgChild | null = null
      let finishBg!: (r: { exitCode: number | null }) => void
      const ops: BashOperations = {
        exec(command, _cwd, options) {
          if (command === 'node bg-write.js') {
            bgChild = new FakeBgChild()
            options.onChild?.(bgChild as unknown as ChildProcess)
            // 让出前修改 a-before.txt
            writeFileSync(fileA, 'a-modified-before-yield', 'utf8')
            utimesSync(fileA, 2, 2)
            return new Promise(resolve => { finishBg = resolve })
          }
          // 前台写命令
          writeFileSync(fileFg, 'fg-modified', 'utf8')
          utimesSync(fileFg, 2, 2)
          return Promise.resolve({ exitCode: 0 })
        }
      }
      setBashOperations(ops)
      setBashYieldBoundaryForTests(30)
      setPersistentShellEnabled(true)

      // 1. Shell A 运行写命令并让出到后台
      cpA.beginMessage('msg-A')
      const ctxA: ToolContext = {
        workingDir: wsDir,
        workspaceRoot: wsDir,
        runId: 'run-A',
        resourceOwnerRunId: 'run-A',
        readState: createReadState(),
        sessionId: 'sess-A',
        checkpointManager: cpA
      }
      const yieldRes = await bashTool.execute({ command: 'node bg-write.js' }, ctxA)
      expect(yieldRes.success).toBe(true)
      expect(yieldRes.processHandle?.state).toBe('running')
      expect(yieldRes.output).toContain('不再自动归入本轮可撤销清单')

      // 2. Shell A 让出后已释放整仓锁，run B 可以正常读取并编辑 b-other.txt
      const ctxB = {
        workingDir: wsDir,
        workspaceRoot: wsDir,
        runId: 'run-B',
        resourceOwnerRunId: 'run-B',
        readState: createReadState(),
        sessionId: 'sess-B'
      }
      await readTool.execute({ path: 'b-other.txt' }, ctxB)
      const writeBRes = await writeTool.execute(
        { path: 'b-other.txt', content: 'b-edited-by-run-B' },
        ctxB
      )
      expect(writeBRes.success).toBe(true)
      expect(readFileSync(fileB, 'utf8')).toBe('b-edited-by-run-B')

      // 3. 查询和停止 Shell A 的后台会话均正常工作，且不把 b-other.txt 记入 A 的撤销记录
      const ref = yieldRes.processHandle!.ref
      const readRes = await shellSessionTool.execute({ ref, action: 'read' }, ctxA)
      expect(readRes.success).toBe(true)

      bgChild!.emitClose(0)
      finishBg({ exitCode: 0 })
      const stopRes = await shellSessionTool.execute({ ref, action: 'stop' }, ctxA)
      expect(stopRes.success).toBe(true)
      cpA.endMessage()

      // 4. 撤销 A 的 checkpoint：manifest 仅含 a-before.txt，不含 b-other.txt；真实恢复后 b-other.txt 完好无损
      const manifestA = cpA.getManifest('msg-A')
      expect(manifestA).not.toBeNull()
      expect(manifestA!.modifiedFiles).toEqual(['a-before.txt'])
      expect(manifestA!.createdFiles).toEqual([])
      expect(manifestA!.deletedFiles).toEqual([])

      const digestOf = (abs: string) => createHash('sha256').update(readFileSync(abs)).digest('hex')
      const restoreIo = createDefaultReviewRestoreIo(cpDir)
      const planA = planReviewReject(
        {
          checkpointRoot: cpDir,
          workspaceRoot: wsDir,
          sessionId: 'sess-A',
          messageId: 'msg-A',
          targets: manifestA!.modifiedFiles.map(filePath => ({
            filePath,
            expectedDigest: digestOf(join(wsDir, filePath))
          })),
          isWithinWorkspace: () => true
        },
        restoreIo
      )
      expect(planA.ok).toBe(true)
      if (planA.ok) executeReviewRestore(planA.plan, restoreIo)
      expect(readFileSync(fileA, 'utf8')).toBe('a-original')
      expect(readFileSync(fileB, 'utf8')).toBe('b-edited-by-run-B')

      // 5. 前台正常退出的 Shell 仍完整可撤销
      setBashYieldBoundaryForTests(2_000)
      cpA.beginMessage('msg-fg')
      const fgRes = await bashTool.execute({ command: 'node fg-write.js' }, ctxA)
      expect(fgRes.success).toBe(true)
      cpA.endMessage()
      expect(readFileSync(fileFg, 'utf8')).toBe('fg-modified')

      const manifestFg = cpA.getManifest('msg-fg')
      expect(manifestFg?.modifiedFiles).toEqual(['fg-shell.txt'])
      const planFg = planReviewReject(
        {
          checkpointRoot: cpDir,
          workspaceRoot: wsDir,
          sessionId: 'sess-A',
          messageId: 'msg-fg',
          targets: manifestFg!.modifiedFiles.map(filePath => ({
            filePath,
            expectedDigest: digestOf(join(wsDir, filePath))
          })),
          isWithinWorkspace: () => true
        },
        restoreIo
      )
      expect(planFg.ok).toBe(true)
      if (planFg.ok) executeReviewRestore(planFg.plan, restoreIo)
      expect(readFileSync(fileFg, 'utf8')).toBe('fg-original')
    } finally {
      rmSync(wsDir, { recursive: true, force: true })
      rmSync(cpDir, { recursive: true, force: true })
    }
  })
})
