import { parentPort } from 'worker_threads'
import { buildMessageDiffState } from './diffState'
import { buildSessionDiffState } from './sessionDiffState'
import { countEntryChanges } from '../../shared/diff/compute'
import type { DiffEntry, DiffReviewStatus, MessageDiffsState, SessionMessageDiffsState } from '../../shared/diff/types'

export interface LiveDiffFileStat {
  filePath: string
  status: DiffEntry['status']
  added: number
  removed: number
}

export interface LiveDiffStatsResult {
  diffs: LiveDiffFileStat[]
  reviews: Record<string, DiffReviewStatus>
}

export type DiffWorkerRequest =
  | {
      id: number
      op: 'message_diffs'
      sessionsDir: string
      workspaceRoot: string
      sessionId: string
      messageId: string
    }
  | {
      id: number
      op: 'session_diffs'
      sessionsDir: string
      workspaceRoot: string
      sessionId: string
    }
  | {
      id: number
      op: 'live_diff_stats'
      sessionsDir: string
      workspaceRoot: string
      sessionId: string
      messageId: string
    }

export type DiffWorkerResponse =
  | { id: number; ok: true; result: MessageDiffsState | SessionMessageDiffsState | LiveDiffStatsResult }
  | { id: number; ok: false; error: string }

/** 在独立线程计算消息/会话 diff 与轻量实时增删行，避免同步读盘和 LCS 阻塞 Electron 主事件循环。 */
export function computeLiveDiffStatsSync(
  sessionsDir: string,
  workspaceRoot: string,
  sessionId: string,
  messageId: string
): LiveDiffStatsResult {
  const state = buildMessageDiffState(sessionsDir, workspaceRoot, sessionId, messageId)
  const diffs: LiveDiffFileStat[] = state.diffs.map(entry => {
    const counts = countEntryChanges(entry)
    return {
      filePath: entry.filePath,
      status: entry.status,
      added: counts.additions,
      removed: counts.deletions
    }
  })
  return { diffs, reviews: state.reviews }
}

if (parentPort) {
  const port = parentPort
  port.on('message', (req: DiffWorkerRequest) => {
    try {
      let result: MessageDiffsState | SessionMessageDiffsState | LiveDiffStatsResult
      if (req.op === 'message_diffs') {
        result = buildMessageDiffState(req.sessionsDir, req.workspaceRoot, req.sessionId, req.messageId)
      } else if (req.op === 'session_diffs') {
        result = buildSessionDiffState(req.sessionsDir, req.workspaceRoot, req.sessionId)
      } else {
        result = computeLiveDiffStatsSync(req.sessionsDir, req.workspaceRoot, req.sessionId, req.messageId)
      }
      const response: DiffWorkerResponse = { id: req.id, ok: true, result }
      port.postMessage(response)
    } catch (err) {
      const response: DiffWorkerResponse = {
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      }
      port.postMessage(response)
    }
  })
}
