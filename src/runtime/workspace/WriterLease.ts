import { resolve, relative, isAbsolute, sep } from 'node:path'

export type WriteLockScope =
  | { readonly kind: 'path'; readonly workspaceRoot: string; readonly targetPath: string }
  | { readonly kind: 'workspace'; readonly workspaceRoot: string }

export interface WriteLockRequest {
  readonly scope: WriteLockScope
  readonly ownerRunId: string
  readonly treeRootRunId: string
  readonly abortSignal?: AbortSignal
  /** 为 path 锁同时登记 I/O 级瞬态短锁（由返回的 release 释放，与整仓 workspace 写锁互斥） */
  readonly transientIo?: boolean
}

export interface WriteScopeReservation {
  readonly workspaceRoot: string
  readonly ownerRunId: string
  readonly treeRootRunId: string
  readonly paths: readonly string[]
  readonly ownerName?: string
}

type Blocker = { holderRunId: string; path?: string; ownerName?: string }
export type AcquireResult =
  | { ok: true; release?: () => void }
  | ({ ok: false; reason: 'timeout' | 'same_tree_busy' | 'scope_reserved' } & Blocker)
  | { ok: false; reason: 'aborted' }

interface Waiter {
  request: WriteLockRequest
  finish: (result: AcquireResult) => void
}

export const DEFAULT_LEASE_TIMEOUT_MS = 60_000

function normalize(path: string): string {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

export function containsWritePath(parent: string, target: string): boolean {
  const child = relative(normalize(parent), normalize(target))
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

export function overlapWritePaths(a: string, b: string): boolean {
  return containsWritePath(a, b) || containsWritePath(b, a)
}

class WorkspaceWriterLeaseRegistry {
  /** Run 级粘性路径归属（持续到 release(ownerRunId)） */
  private readonly locks = new Set<WriteLockRequest>()
  /** I/O 级瞬态写互斥锁（覆盖整仓 workspace 写命令与单文件写入临界区，工具退出即释放） */
  private readonly ioLocks = new Set<WriteLockRequest>()
  private readonly reservations = new Map<string, WriteScopeReservation>()
  private readonly waiters = new Set<Waiter>()

  acquire(request: WriteLockRequest, timeoutMs = DEFAULT_LEASE_TIMEOUT_MS): Promise<AcquireResult> {
    const { abortSignal } = request
    if (abortSignal?.aborted) return Promise.resolve({ ok: false, reason: 'aborted' })
    const conflict = this.findConflict(request)
    if (!conflict) return Promise.resolve(this.grant(request))
    if (conflict.reason !== 'timeout') return Promise.resolve(conflict)

    return new Promise(resolveResult => {
      const abort = () => waiter.finish({ ok: false, reason: 'aborted' })
      const timer = timeoutMs > 0
        ? setTimeout(() => waiter.finish(this.findConflict(request) ?? conflict), timeoutMs)
        : undefined
      const waiter: Waiter = {
        request,
        finish: result => {
          this.waiters.delete(waiter)
          clearTimeout(timer)
          abortSignal?.removeEventListener('abort', abort)
          resolveResult(result)
        }
      }
      this.waiters.add(waiter)
      abortSignal?.addEventListener('abort', abort, { once: true })
    })
  }

  reserve(reservation: WriteScopeReservation): readonly string[] {
    const occupied = [
      ...[...this.reservations.values()].filter(item => item.ownerRunId !== reservation.ownerRunId)
        .flatMap(item => item.paths),
      ...[...this.locks].flatMap(lock => lock.ownerRunId !== reservation.ownerRunId && lock.scope.kind === 'path'
        ? [lock.scope.targetPath] : [])
    ]
    const overlaps = occupied.filter(path => reservation.paths.some(candidate => overlapWritePaths(path, candidate)))
    if (overlaps.length) return [...new Set(overlaps)]
    this.reservations.set(reservation.ownerRunId, reservation)
    return []
  }

  releaseReservation(ownerRunId: string): void {
    if (this.reservations.delete(ownerRunId)) this.drain()
  }

  holder(workspaceRoot: string): string | null {
    const root = normalize(workspaceRoot)
    return [...this.ioLocks].find(lock => normalize(lock.scope.workspaceRoot) === root)?.ownerRunId ??
      [...this.locks].find(lock => normalize(lock.scope.workspaceRoot) === root)?.ownerRunId ??
      [...this.reservations.values()].find(item => normalize(item.workspaceRoot) === root)?.ownerRunId ?? null
  }

  release(ownerRunId: string): void {
    for (const waiter of this.waiters) {
      if (waiter.request.ownerRunId === ownerRunId) waiter.finish({ ok: false, reason: 'aborted' })
    }
    for (const lock of this.locks) {
      if (lock.ownerRunId === ownerRunId) this.locks.delete(lock)
    }
    for (const lock of this.ioLocks) {
      if (lock.ownerRunId === ownerRunId) this.ioLocks.delete(lock)
    }
    this.drain()
  }

  resetForTests(): void {
    for (const waiter of this.waiters) waiter.finish({ ok: false, reason: 'aborted' })
    this.locks.clear()
    this.ioLocks.clear()
    this.reservations.clear()
  }

  private findConflict(request: WriteLockRequest): Extract<AcquireResult, { holderRunId: string }> | undefined {
    const { scope, ownerRunId, treeRootRunId } = request
    const requestedRoot = normalize(scope.workspaceRoot)
    let blocked: ReturnType<WorkspaceWriterLeaseRegistry['findConflict']>

    if (scope.kind === 'workspace') {
      // 整仓瞬态写锁与同工作区内其他 run 的整仓锁、或正在执行中的单文件 I/O 短锁互斥；
      // 不与已退出写入临界区的 run 级粘性路径归属互斥，避免无冲突兄弟任务互相阻塞或死锁。
      for (const activeIo of this.ioLocks) {
        if (activeIo.ownerRunId === ownerRunId) continue
        if (normalize(activeIo.scope.workspaceRoot) !== requestedRoot) continue
        return {
          ok: false,
          reason: 'timeout',
          holderRunId: activeIo.ownerRunId,
          ...(activeIo.scope.kind === 'path' ? { path: activeIo.scope.targetPath } : {})
        }
      }
      return undefined
    }

    // scope.kind === 'path'
    for (const reservation of this.reservations.values()) {
      if (reservation.ownerRunId === ownerRunId) continue
      const path = reservation.paths.find(path => overlapWritePaths(path, scope.targetPath))
      if (!path) continue
      const conflict = {
        ok: false,
        reason: reservation.treeRootRunId === treeRootRunId ? 'scope_reserved' : 'timeout',
        holderRunId: reservation.ownerRunId, path, ownerName: reservation.ownerName
      } as const
      if (conflict.reason === 'scope_reserved') return conflict
      blocked ??= conflict
    }

    for (const held of this.locks) {
      if (held.ownerRunId === ownerRunId) continue
      const other = held.scope
      if (other.kind !== 'path' || !overlapWritePaths(scope.targetPath, other.targetPath)) continue
      const conflict = {
        ok: false,
        reason: held.treeRootRunId === treeRootRunId ? 'same_tree_busy' : 'timeout',
        holderRunId: held.ownerRunId, path: other.targetPath,
        ownerName: this.reservations.get(held.ownerRunId)?.ownerName ??
          (held.ownerRunId === held.treeRootRunId ? '主代理' : undefined)
      } as const
      if (conflict.reason === 'same_tree_busy') return conflict
      blocked ??= conflict
    }

    // 正在执行中的整仓写命令同样阻塞单文件写入临界区，等其释放后再继续
    for (const activeIo of this.ioLocks) {
      if (activeIo.ownerRunId === ownerRunId) continue
      if (activeIo.scope.kind !== 'workspace') continue
      if (normalize(activeIo.scope.workspaceRoot) !== requestedRoot) continue
      blocked ??= {
        ok: false,
        reason: 'timeout',
        holderRunId: activeIo.ownerRunId
      }
    }

    return blocked
  }

  private grant(request: WriteLockRequest): AcquireResult {
    const { scope } = request
    if (scope.kind === 'path') {
      if (![...this.locks].some(lock => lock.ownerRunId === request.ownerRunId &&
          lock.scope.kind === 'path' && normalize(lock.scope.targetPath) === normalize(scope.targetPath))) {
        this.locks.add(request)
      }
      if (request.transientIo) {
        const ioEntry = { ...request }
        this.ioLocks.add(ioEntry)
        return {
          ok: true,
          release: () => {
            if (this.ioLocks.delete(ioEntry)) this.drain()
          }
        }
      }
      return { ok: true }
    }
    const ioEntry = { ...request }
    this.ioLocks.add(ioEntry)
    return {
      ok: true,
      release: () => {
        if (this.ioLocks.delete(ioEntry)) this.drain()
      }
    }
  }

  private drain(): void {
    for (const waiter of this.waiters) {
      const conflict = this.findConflict(waiter.request)
      if (conflict?.reason === 'timeout') continue
      waiter.finish(conflict ?? this.grant(waiter.request))
    }
  }
}

export const writerLeaseRegistry = new WorkspaceWriterLeaseRegistry()
