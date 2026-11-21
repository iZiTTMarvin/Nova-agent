/**
 * 写者租约接入工具的单测：edit / write 在租约被其它 run 持有时返回 WORKSPACE_CONFLICT。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { editTool, createReadState } from '../../../../src/runtime/tools/editTool'
import { readTool } from '../../../../src/runtime/tools/readTool'
import { writeTool } from '../../../../src/runtime/tools/writeTool'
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
})
