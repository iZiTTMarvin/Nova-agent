import { existsSync } from 'fs'
import { join } from 'path'
import { Worker } from 'worker_threads'
import type {
  DiffWorkerRequest,
  DiffWorkerResponse,
  LiveDiffStatsResult
} from '../../runtime/checkpoints/diffWorker'
import type { MessageDiffsState, SessionMessageDiffsState } from '../../shared/diff/types'

type DiffWorkerPayload =
  | {
      op: 'message_diffs'
      sessionsDir: string
      workspaceRoot: string
      sessionId: string
      messageId: string
    }
  | {
      op: 'session_diffs'
      sessionsDir: string
      workspaceRoot: string
      sessionId: string
    }
  | {
      op: 'live_diff_stats'
      sessionsDir: string
      workspaceRoot: string
      sessionId: string
      messageId: string
    }

interface PendingCall {
  owner: Worker
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

class DiffWorkerHost {
  private worker: Worker | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingCall>()
  private closing = false

  private resolveWorkerPath(): string | null {
    const candidate = join(__dirname, 'diffWorker.js')
    return existsSync(candidate) ? candidate : null
  }

  /** 是否存在构建后的独立 Worker（生产/Electron 构建为 true，Vitest 源码直跑时回退异步进程内执行） */
  hasWorkerBundle(): boolean {
    return this.resolveWorkerPath() !== null
  }

  private rejectPendingForWorker(owner: Worker, failure: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.owner !== owner) continue
      this.pending.delete(id)
      entry.reject(failure)
    }
  }

  private ensureWorker(): Worker | null {
    if (this.closing) return null
    if (this.worker) return this.worker
    const workerPath = this.resolveWorkerPath()
    if (!workerPath) return null

    const worker = new Worker(workerPath)
    let settled = false
    const handleWorkerDown = (err?: Error, logError = true) => {
      if (this.worker === worker) this.worker = null
      if (settled) return
      settled = true
      const failure = err ?? new Error('Diff worker exited unexpectedly')
      if (logError && !this.closing) {
        console.error('[DiffWorkerHost] worker 异常退出:', failure)
      }
      this.rejectPendingForWorker(worker, failure)
    }

    worker.on('message', (msg: DiffWorkerResponse) => {
      const entry = this.pending.get(msg.id)
      if (!entry || entry.owner !== worker) return
      this.pending.delete(msg.id)
      if (msg.ok) {
        entry.resolve(msg.result)
      } else {
        entry.reject(new Error(msg.error))
      }
    })
    worker.on('error', err => handleWorkerDown(err, true))
    worker.on('exit', code => {
      handleWorkerDown(
        new Error(`Diff worker exited with code ${code}`),
        code !== 0
      )
    })
    this.worker = worker
    return worker
  }

  private dispatch<T>(
    payload: DiffWorkerPayload,
    fallback: () => Promise<T>
  ): Promise<T> {
    if (this.closing) {
      return Promise.reject(new Error('Diff worker is shutting down'))
    }
    const worker = this.ensureWorker()
    if (!worker) {
      return new Promise<T>((resolve, reject) => {
        setImmediate(() => {
          if (this.closing) {
            reject(new Error('Diff worker is shutting down'))
            return
          }
          void fallback().then(resolve, reject)
        })
      })
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        owner: worker,
        resolve: value => resolve(value as T),
        reject
      })
      try {
        worker.postMessage({ ...payload, id })
      } catch (err) {
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  computeMessageDiffs(
    sessionsDir: string,
    workspaceRoot: string,
    sessionId: string,
    messageId: string
  ): Promise<MessageDiffsState> {
    return this.dispatch(
      { op: 'message_diffs', sessionsDir, workspaceRoot, sessionId, messageId },
      async () => {
        const { buildMessageDiffState } = await import('../../runtime/checkpoints/diffState')
        return buildMessageDiffState(sessionsDir, workspaceRoot, sessionId, messageId)
      }
    )
  }

  computeSessionDiffs(
    sessionsDir: string,
    workspaceRoot: string,
    sessionId: string
  ): Promise<SessionMessageDiffsState> {
    return this.dispatch(
      { op: 'session_diffs', sessionsDir, workspaceRoot, sessionId },
      async () => {
        const { buildSessionDiffState } = await import('../../runtime/checkpoints/sessionDiffState')
        return buildSessionDiffState(sessionsDir, workspaceRoot, sessionId)
      }
    )
  }

  computeLiveDiffStats(
    sessionsDir: string,
    workspaceRoot: string,
    sessionId: string,
    messageId: string
  ): Promise<LiveDiffStatsResult> {
    return this.dispatch(
      { op: 'live_diff_stats', sessionsDir, workspaceRoot, sessionId, messageId },
      async () => {
        const { computeLiveDiffStatsSync } = await import('../../runtime/checkpoints/diffWorker')
        return computeLiveDiffStatsSync(sessionsDir, workspaceRoot, sessionId, messageId)
      }
    )
  }

  async close(): Promise<void> {
    this.closing = true
    const worker = this.worker
    this.worker = null
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      entry.reject(new Error('Diff worker shutting down'))
    }
    if (worker) {
      await worker.terminate()
    }
  }
}

const host = new DiffWorkerHost()

export function isDiffWorkerBundleAvailable(): boolean {
  return host.hasWorkerBundle()
}

export function computeMessageDiffsAsync(
  sessionsDir: string,
  workspaceRoot: string,
  sessionId: string,
  messageId: string
): Promise<MessageDiffsState> {
  return host.computeMessageDiffs(sessionsDir, workspaceRoot, sessionId, messageId)
}

export function computeSessionDiffsAsync(
  sessionsDir: string,
  workspaceRoot: string,
  sessionId: string
): Promise<SessionMessageDiffsState> {
  return host.computeSessionDiffs(sessionsDir, workspaceRoot, sessionId)
}

export function computeLiveDiffStatsAsync(
  sessionsDir: string,
  workspaceRoot: string,
  sessionId: string,
  messageId: string
): Promise<LiveDiffStatsResult> {
  return host.computeLiveDiffStats(sessionsDir, workspaceRoot, sessionId, messageId)
}

export function closeDiffWorker(): Promise<void> {
  return host.close()
}
