import type { LiveDiffStatsResult } from '../../runtime/checkpoints/diffWorker'
import type { MessageDiffsState, SessionMessageDiffsState } from '../../shared/diff/types'

/**
 * 异步调度 checkpoint diff 计算。
 *
 * diff 核心已切换为前缀/后缀裁剪 + Myers O((N+M)·D) 算法，常规文件耗时在毫秒级；
 * 通过 setImmediate 错开当前事件循环帧直接复用主进程 V8 隔离区，避免额外常驻
 * worker_threads 线程在主进程内占据数十 MiB 私有虚拟内存。
 */
class DiffWorkerHost {
  private closing = false
  private diffModulesPromise: Promise<{
    buildMessageDiffState: typeof import('../../runtime/checkpoints/diffState').buildMessageDiffState
    buildSessionDiffState: typeof import('../../runtime/checkpoints/sessionDiffState').buildSessionDiffState
    computeLiveDiffStatsSync: typeof import('../../runtime/checkpoints/diffWorker').computeLiveDiffStatsSync
  }> | null = null

  private loadDiffModules() {
    this.diffModulesPromise ??= Promise.all([
      import('../../runtime/checkpoints/diffState'),
      import('../../runtime/checkpoints/sessionDiffState'),
      import('../../runtime/checkpoints/diffWorker')
    ]).then(([diffState, sessionDiffState, diffWorker]) => ({
      buildMessageDiffState: diffState.buildMessageDiffState,
      buildSessionDiffState: sessionDiffState.buildSessionDiffState,
      computeLiveDiffStatsSync: diffWorker.computeLiveDiffStatsSync
    }))
    return this.diffModulesPromise
  }

  hasWorkerBundle(): boolean {
    return !this.closing
  }

  private schedule<T>(compute: () => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(new Error('Diff worker is shutting down'))
    }
    return new Promise<T>((resolve, reject) => {
      setImmediate(() => {
        if (this.closing) {
          reject(new Error('Diff worker is shutting down'))
          return
        }
        compute().then(resolve, err => reject(err instanceof Error ? err : new Error(String(err))))
      })
    })
  }

  computeMessageDiffs(
    sessionsDir: string,
    workspaceRoot: string,
    sessionId: string,
    messageId: string
  ): Promise<MessageDiffsState> {
    return this.schedule(async () => {
      const { buildMessageDiffState } = await this.loadDiffModules()
      if (this.closing) throw new Error('Diff worker is shutting down')
      return buildMessageDiffState(sessionsDir, workspaceRoot, sessionId, messageId)
    })
  }

  computeSessionDiffs(
    sessionsDir: string,
    workspaceRoot: string,
    sessionId: string
  ): Promise<SessionMessageDiffsState> {
    return this.schedule(async () => {
      const { buildSessionDiffState } = await this.loadDiffModules()
      if (this.closing) throw new Error('Diff worker is shutting down')
      return buildSessionDiffState(sessionsDir, workspaceRoot, sessionId)
    })
  }

  computeLiveDiffStats(
    sessionsDir: string,
    workspaceRoot: string,
    sessionId: string,
    messageId: string
  ): Promise<LiveDiffStatsResult> {
    return this.schedule(async () => {
      const { computeLiveDiffStatsSync } = await this.loadDiffModules()
      if (this.closing) throw new Error('Diff worker is shutting down')
      return computeLiveDiffStatsSync(sessionsDir, workspaceRoot, sessionId, messageId)
    })
  }

  async close(): Promise<void> {
    this.closing = true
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
