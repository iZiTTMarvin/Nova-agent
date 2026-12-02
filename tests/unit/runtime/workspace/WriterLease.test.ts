/**
 * 写者租约单测：acquire / release / 排队 / 超时 / 幂等。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  writerLeaseRegistry,
  DEFAULT_LEASE_TIMEOUT_MS
} from '../../../../src/runtime/workspace/WriterLease'

function acquire(workspaceRoot: string, ownerRunId: string, timeout?: number, abortSignal?: AbortSignal) {
  return writerLeaseRegistry.acquire({
    scope: { kind: 'path', workspaceRoot, targetPath: workspaceRoot },
    ownerRunId, treeRootRunId: ownerRunId, abortSignal
  }, timeout)
}

describe('WorkspaceWriterLeaseRegistry', () => {
  beforeEach(() => {
    writerLeaseRegistry.resetForTests()
  })
  afterEach(() => {
    writerLeaseRegistry.resetForTests()
  })

  it('路径不同可并行，同树的目录重叠立即失败', async () => {
    const pathLock = (targetPath: string, ownerRunId: string) => writerLeaseRegistry.acquire({
      scope: { kind: 'path', workspaceRoot: '/ws', targetPath },
      ownerRunId, treeRootRunId: 'tree'
    })
    await expect(pathLock('/ws/src', 'writer')).resolves.toEqual({ ok: true })
    await expect(pathLock('/ws/docs/a', 'parent')).resolves.toEqual({ ok: true })
    await expect(pathLock('/ws/src/a', 'parent')).resolves.toMatchObject({ reason: 'same_tree_busy', holderRunId: 'writer' })
  })

  it('全仓锁只与全仓锁排队，单次归还不释放该 run 的路径锁或预留', async () => {
    await acquire('/ws', 'path-owner')
    const workspaceLock = (ownerRunId: string) => writerLeaseRegistry.acquire({
      scope: { kind: 'workspace', workspaceRoot: '/ws' }, ownerRunId, treeRootRunId: 'tree'
    })
    const first = await workspaceLock('path-owner')
    const next = workspaceLock('next')
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error('expected workspace lease')
    first.release?.()
    const granted = await next
    expect(granted.ok).toBe(true)
    if (granted.ok) granted.release?.()
    expect(writerLeaseRegistry.holder('/ws')).toBe('path-owner')

    const reservation = { workspaceRoot: '/other', ownerRunId: 'child', treeRootRunId: 'tree', paths: ['/other/src'] }
    expect(writerLeaseRegistry.reserve(reservation)).toEqual([])
    writerLeaseRegistry.release('child')
    await expect(writerLeaseRegistry.acquire({
      scope: { kind: 'path', workspaceRoot: '/other', targetPath: '/other/src/file' },
      ownerRunId: 'parent', treeRootRunId: 'tree'
    })).resolves.toMatchObject({ reason: 'scope_reserved', holderRunId: 'child', path: '/other/src' })
    expect(writerLeaseRegistry.reserve({ ...reservation, ownerRunId: 'second', paths: ['/other/src/file'] })).toEqual(['/other/src'])
    const acrossTrees = writerLeaseRegistry.acquire({
      scope: { kind: 'path', workspaceRoot: '/other', targetPath: '/other/src/file' },
      ownerRunId: 'other', treeRootRunId: 'other'
    })
    writerLeaseRegistry.releaseReservation('child')
    await expect(acrossTrees).resolves.toEqual({ ok: true })
  })

  it('无持租者时立即获取租约', async () => {
    const r = await acquire('/ws', 'runA')
    expect(r.ok).toBe(true)
    expect(writerLeaseRegistry.holder('/ws')).toBe('runA')
  })

  it('同一 run 重复 acquire 幂等', async () => {
    await acquire('/ws', 'runA')
    const r = await acquire('/ws', 'runA')
    expect(r.ok).toBe(true)
    expect(writerLeaseRegistry.holder('/ws')).toBe('runA')
  })

  it('不同工作区互不阻塞', async () => {
    await acquire('/ws1', 'runA')
    const r = await acquire('/ws2', 'runB')
    expect(r.ok).toBe(true)
    expect(writerLeaseRegistry.holder('/ws1')).toBe('runA')
    expect(writerLeaseRegistry.holder('/ws2')).toBe('runB')
  })

  it('其他 run 的 acquire 等待，release 后按 FIFO 唤醒', async () => {
    await acquire('/ws', 'runA')
    const bp = acquire('/ws', 'runB')
    const cp = acquire('/ws', 'runC')

    // 此时仍由 runA 持租
    expect(writerLeaseRegistry.holder('/ws')).toBe('runA')

    writerLeaseRegistry.release('runA')
    const b = await bp
    expect(b.ok).toBe(true)
    expect(writerLeaseRegistry.holder('/ws')).toBe('runB')

    writerLeaseRegistry.release('runB')
    const c = await cp
    expect(c.ok).toBe(true)
    expect(writerLeaseRegistry.holder('/ws')).toBe('runC')
  })

  it('超时未拿到租约返回冲突结果', async () => {
    await acquire('/ws', 'runA', DEFAULT_LEASE_TIMEOUT_MS)
    const r = await acquire('/ws', 'runB', 50)
    expect(r.ok).toBe(false)
    if (!r.ok && r.reason !== 'aborted') {
      expect(r.reason).toBe('timeout')
      expect(r.holderRunId).toBe('runA')
    }
  })

  it('release 一个不持租的 run 不影响其它', async () => {
    await acquire('/ws', 'runA')
    writerLeaseRegistry.release('runX') // 不持任何租约
    expect(writerLeaseRegistry.holder('/ws')).toBe('runA')
  })

  it('release 后队列中的等待者若已超时仍能正确流转', async () => {
    await acquire('/ws', 'runA')
    // runB 短超时，会先超时
    const bp = acquire('/ws', 'runB', 30)
    // runC 长超时
    const cp = acquire('/ws', 'runC', 5000)
    // 等 runB 超时
    const b = await bp
    expect(b.ok).toBe(false)
    // 释放 runA，runC 应拿到
    writerLeaseRegistry.release('runA')
    const c = await cp
    expect(c.ok).toBe(true)
    expect(writerLeaseRegistry.holder('/ws')).toBe('runC')
  })

  it('release 清理该 run 在等待队列里的残留 waiter，避免授予已死 run 造成永久死锁', async () => {
    // 场景：A 持租 → B 排队等待 → 取消 B（release B）→ A 释放 →
    // 租约不应授予已死的 B，而应由后续真正排队的 C 拿到（或无人时回到空闲）。
    await acquire('/ws', 'runA')
    const bp = acquire('/ws', 'runB', 60_000)
    // B 还在排队时被取消
    writerLeaseRegistry.release('runB')
    const b = await bp
    expect(b.ok).toBe(false)
    if (!b.ok) expect(b.reason).toBe('aborted')

    // A 释放后，因 B 已被清出队列，租约应回到空闲（不授予已死的 B）
    writerLeaseRegistry.release('runA')
    expect(writerLeaseRegistry.holder('/ws')).toBeNull()

    // 后续新 run 可立即获取，不存在死锁
    const r = await acquire('/ws', 'runC')
    expect(r.ok).toBe(true)
    expect(writerLeaseRegistry.holder('/ws')).toBe('runC')
  })

  it('abortSignal 触发时排队中的 acquire 立即返回 aborted 并出队', async () => {
    await acquire('/ws', 'runA')
    const ac = new AbortController()
    const bp = acquire('/ws', 'runB', 60_000, ac.signal)
    // 触发取消
    ac.abort()
    const b = await bp
    expect(b.ok).toBe(false)
    if (!b.ok) expect(b.reason).toBe('aborted')

    // B 已出队：A 释放后租约回到空闲，不授予已取消的 B
    writerLeaseRegistry.release('runA')
    expect(writerLeaseRegistry.holder('/ws')).toBeNull()
  })
})
