/**
 * 工作区写冲突辅助单测：结构化结果识别 + lease acquire。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  WORKSPACE_CONFLICT_PREFIX,
  isWorkspaceConflictResult,
  workspaceConflictResult,
  acquireWriterLeaseOrConflict
} from '../../../../src/runtime/workspace/conflict'
import { writerLeaseRegistry } from '../../../../src/runtime/workspace/WriterLease'

describe('workspace conflict helpers', () => {
  const context = { workingDir: '/ws', readState: new Map() }
  const target = '/ws/file'
  const acquireAs = (ownerRunId: string) => acquireWriterLeaseOrConflict({ ...context, runId: ownerRunId }, target)

  beforeEach(() => {
    writerLeaseRegistry.resetForTests()
  })
  afterEach(() => {
    writerLeaseRegistry.resetForTests()
  })

  it('workspaceConflictResult 产出带前缀的结构化冲突', () => {
    const r = workspaceConflictResult('lease_timeout')
    expect(r.success).toBe(false)
    expect(r.output.startsWith(WORKSPACE_CONFLICT_PREFIX)).toBe(true)
    expect(isWorkspaceConflictResult(r)).toBe(true)
  })

  it('isWorkspaceConflictResult 对普通失败返回 false', () => {
    expect(isWorkspaceConflictResult({ success: false, output: '', error: 'x' })).toBe(false)
  })

  it('acquireWriterLeaseOrConflict 缺 runId/workspaceRoot 时放行', async () => {
    const r = await acquireWriterLeaseOrConflict(context, target)
    expect(r).toBeNull()
  })

  it('拿到租约返回 null', async () => {
    const r = await acquireAs('runA')
    expect(r).toBeNull()
  })

  it('父子路径同树互斥，共享 owner 的同步子代理可继续写入', async () => {
    await acquireAs('parentRun')
    const same = await acquireWriterLeaseOrConflict({
      ...context, runId: 'syncChild', resourceOwnerRunId: 'parentRun'
    }, target)
    expect(same).toBeNull()
    const other = await acquireWriterLeaseOrConflict({
      ...context, runId: 'backgroundChild', treeRootRunId: 'parentRun'
    }, target)
    expect(other?.output).toContain('same_tree_busy')
  })

  it('abortSignal 触发时返回 null（让 agent 自然退出，不喂冲突）', async () => {
    await acquireAs('runA')
    const ac = new AbortController()
    const p = acquireWriterLeaseOrConflict({ ...context, runId: 'runB', abortSignal: ac.signal }, target)
    ac.abort()
    const r = await p
    expect(r).toBeNull()
  })
})
