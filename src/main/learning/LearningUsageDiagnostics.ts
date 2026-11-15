import { app } from 'electron'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { atomicWriteFileSync } from '../../runtime/storage/atomicFile'
import type { LearningUsageDiagnostics } from '../../shared/learning/usage'

const EMPTY_USAGE: LearningUsageDiagnostics = {
  crossSessionRepeatSelections: 0,
  postCompactionRepeatSelections: 0
}
const compactedSessions = new Set<string>()
const recordedSelectionCommands = new Set<string>()
let writeQueue: Promise<void> = Promise.resolve()

function rememberBounded(set: Set<string>, key: string, limit: number): boolean {
  if (set.has(key)) return false
  set.add(key)
  if (set.size > limit) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  return true
}

function usagePath(): string {
  return join(app.getPath('userData'), 'learning', 'usage-diagnostics.json')
}

function readCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

export function readLearningUsageDiagnostics(): LearningUsageDiagnostics {
  try {
    const raw = JSON.parse(readFileSync(usagePath(), 'utf8')) as Record<string, unknown>
    return {
      crossSessionRepeatSelections: readCount(raw.crossSessionRepeatSelections),
      postCompactionRepeatSelections: readCount(raw.postCompactionRepeatSelections)
    }
  } catch {
    return EMPTY_USAGE
  }
}

export function noteLearningCompaction(sessionId: string): void {
  compactedSessions.delete(sessionId)
  rememberBounded(compactedSessions, sessionId, 200)
}

/** 只持久化计数；sessionId 与 nodeId 不落盘，也不进入诊断包正文。 */
export async function recordLearningTopicSelection(input: {
  sessionId: string
  commandId: string
  completedInCurrentSession: boolean
  completedInOtherSession: boolean
  hasTerminalSelectionResult: boolean
}): Promise<void> {
  if (input.hasTerminalSelectionResult || !rememberBounded(recordedSelectionCommands, input.commandId, 2_000)) return
  const postCompaction = input.completedInCurrentSession && compactedSessions.delete(input.sessionId)
  if (!input.completedInOtherSession && !postCompaction) return
  const operation = writeQueue.then(() => {
    const current = readLearningUsageDiagnostics()
    atomicWriteFileSync(usagePath(), JSON.stringify({
      crossSessionRepeatSelections: Math.min(1_000_000,
        current.crossSessionRepeatSelections + (input.completedInOtherSession ? 1 : 0)),
      postCompactionRepeatSelections: Math.min(1_000_000,
        current.postCompactionRepeatSelections + (postCompaction ? 1 : 0))
    }), 'utf8')
  })
  writeQueue = operation.catch(() => undefined)
  return operation
}
