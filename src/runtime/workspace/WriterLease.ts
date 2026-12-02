import { resolve, relative, isAbsolute, sep } from 'node:path'

export type WriteLockScope =
  | { readonly kind: 'path'; readonly workspaceRoot: string; readonly targetPath: string }
  | { readonly kind: 'workspace'; readonly workspaceRoot: string }

export interface WriteLockRequest {
  readonly scope: WriteLockScope
  readonly ownerRunId: string
  readonly treeRootRunId: string
  readonly abortSignal?: AbortSignal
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
  private readonly locks = new Set<WriteLockRequest>()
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
    return [...this.locks].find(lock => normalize(lock.scope.workspaceRoot) === root)?.ownerRunId ??
      [...this.reservations.values()].find(item => normalize(item.workspaceRoot) === root)?.ownerRunId ?? null
  }

  release(ownerRunId: string): void {
    for (const waiter of this.waiters) {
      if (waiter.request.ownerRunId === ownerRunId) waiter.finish({ ok: false, reason: 'aborted' })
    }
    for (const lock of this.locks) {
      if (lock.ownerRunId === ownerRunId) this.locks.delete(lock)
    }
    this.drain()
  }

  resetForTests(): void {
    for (const waiter of this.waiters) waiter.finish({ ok: false, reason: 'aborted' })
    this.locks.clear()
    this.reservations.clear()
  }

  private findConflict(request: WriteLockRequest): Extract<AcquireResult, { holderRunId: string }> | undefined {
    const { scope, ownerRunId, treeRootRunId } = request
    let blocked: ReturnType<WorkspaceWriterLeaseRegistry['findConflict']>
    if (scope.kind === 'path') {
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
    }
    for (const held of this.locks) {
      if (held.ownerRunId === ownerRunId) continue
      const other = held.scope
      if (scope.kind === 'workspace' && other.kind === 'workspace' &&
          normalize(scope.workspaceRoot) === normalize(other.workspaceRoot)) {
        return { ok: false, reason: 'timeout', holderRunId: held.ownerRunId }
      }
      if (scope.kind !== 'path' || other.kind !== 'path' || !overlapWritePaths(scope.targetPath, other.targetPath)) continue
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
    return blocked
  }

  private grant(request: WriteLockRequest): AcquireResult {
    const { scope } = request
    if (scope.kind === 'path') {
      if (![...this.locks].some(lock => lock.ownerRunId === request.ownerRunId &&
          lock.scope.kind === 'path' && normalize(lock.scope.targetPath) === normalize(scope.targetPath))) {
        this.locks.add(request)
      }
      return { ok: true }
    }
    const lock = { ...request }
    this.locks.add(lock)
    return { ok: true, release: () => {
      if (this.locks.delete(lock)) this.drain()
    } }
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
