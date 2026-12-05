/**
 * MemoryConsolidationHost — working buffer drain 与 episodic 落盘调度
 *
 * 防竞态铁律：所有触发点先同步 drainWorkingBuffer 拿快照，再 setImmediate/同步写盘。
 * 落盘门控：memoryCaptureEnabled && memoryEpisodicSummaryEnabled（且 memoryEnabled）；
 * learn 会话整体排除（MemorySessionExclusion）。
 */
import { computeWorkspaceHash } from '../../runtime/memory/MemoryPaths'
import { consolidateObservations } from '../../runtime/memory/MemoryConsolidator'
import { MEMORY_TOOL_NAMES } from '../../runtime/memory/memoryTools'
import {
  getObservationCaptureForSession,
  hasObservationCaptureForSession,
  removeObservationCaptureForSession,
  type MemoryObservation
} from '../../runtime/memory/ObservationCapture'
import { loadNovaSettings } from '../../runtime/settings/novaSettings'
import { getMemoryService } from './MemoryServiceHost'
import { isMemoryExcludedSession } from './MemorySessionExclusion'

/**
 * episodic 落盘开关：开启记忆即启用。
 * 子开关默认全 true，由 memoryEnabled 一键统控。
 */
export function isEpisodicPersistEnabled(): boolean {
  return loadNovaSettings().memoryEnabled
}

/** 将 observation 快照巩固并写入 episodic/summary.md */
export function persistObservationsSnapshot(
  scopeId: string,
  observations: readonly MemoryObservation[]
): void {
  if (observations.length === 0) {
    return
  }
  const markdown = consolidateObservations(observations)
  if (!markdown.trim()) {
    return
  }
  getMemoryService().appendEpisodicSummary(scopeId, markdown)
}

const MAX_EXTRACT_OBSERVATION_STASH = 60
const extractObservationsBySession = new Map<string, { scopeId: string; items: MemoryObservation[] }>()

function stashObservationsForExtract(
  sessionId: string,
  scopeId: string,
  observations: readonly MemoryObservation[]
): void {
  const usable = observations.filter(obs => !MEMORY_TOOL_NAMES.has(obs.toolName))
  if (usable.length === 0) return
  const existing = extractObservationsBySession.get(sessionId)
  // 项目切换时隔离旧工作区观察，不跨项目混入提炼
  const base = existing && existing.scopeId === scopeId ? existing.items : []
  const seen = new Set(base.map(obs => obs.id))
  const merged = [...base]
  for (const obs of usable) {
    if (seen.has(obs.id)) continue
    seen.add(obs.id)
    merged.push(obs)
  }
  const bounded = merged.length > MAX_EXTRACT_OBSERVATION_STASH
    ? merged.slice(-MAX_EXTRACT_OBSERVATION_STASH)
    : merged
  extractObservationsBySession.set(sessionId, { scopeId, items: bounded })
}

/**
 * 读取当前会话待提炼的观察快照（仅限同一工作区 scopeId，合并已巩固暂存与未 drain 缓冲）。
 * 不提前清空，待提炼成功后由 MemoryExtractHost 显式消费。
 */
export function peekObservationsForExtract(
  sessionId: string,
  workspaceRoot: string
): MemoryObservation[] {
  if (isMemoryExcludedSession(sessionId) || !workspaceRoot.trim()) return []
  const scopeId = computeWorkspaceHash(workspaceRoot)
  const stashed = extractObservationsBySession.get(sessionId)
  const fromStash = stashed && stashed.scopeId === scopeId ? stashed.items : []
  const liveCapture = hasObservationCaptureForSession(sessionId)
    ? getObservationCaptureForSession(sessionId)
    : null
  const liveWorkspace = liveCapture?.getWorkspaceRoot()
  const live = liveCapture && (!liveWorkspace || computeWorkspaceHash(liveWorkspace) === scopeId)
    ? liveCapture.drainForExtract(sessionId)
    : []
  const seenIds = new Set<string>()
  const seenFingerprints = new Set<string>()
  const merged: MemoryObservation[] = []
  for (const obs of [...fromStash, ...live]) {
    if (MEMORY_TOOL_NAMES.has(obs.toolName)) continue
    if (seenIds.has(obs.id) || (obs.fingerprint && seenFingerprints.has(obs.fingerprint))) continue
    seenIds.add(obs.id)
    if (obs.fingerprint) seenFingerprints.add(obs.fingerprint)
    merged.push(obs)
  }
  return merged.length > MAX_EXTRACT_OBSERVATION_STASH
    ? merged.slice(-MAX_EXTRACT_OBSERVATION_STASH)
    : merged
}

/** 清理单个或全部会话的待提炼观察暂存（提炼完成、退出记忆或测试重置时调用）。 */
export function clearObservationsForExtract(sessionId?: string): void {
  if (sessionId === undefined) {
    extractObservationsBySession.clear()
    return
  }
  extractObservationsBySession.delete(sessionId)
}

/**
 * 同步 drain 快照；落盘开关开时 setImmediate 写盘（fire-and-forget）。
 * 开关关时仅 drain 丢弃，不写盘。
 */
export function drainAndSchedulePersist(sessionId: string, workspaceRoot: string): void {
  if (isMemoryExcludedSession(sessionId)) {
    return
  }
  const capture = getObservationCaptureForSession(sessionId)
  const snapshot = capture.drainWorkingBuffer(sessionId)
  if (snapshot.length === 0) {
    return
  }
  if (!isEpisodicPersistEnabled()) {
    return
  }

  const scopeId = computeWorkspaceHash(workspaceRoot)
  stashObservationsForExtract(sessionId, scopeId, snapshot)
  setImmediate(() => {
    try {
      if (isMemoryExcludedSession(sessionId) || !isEpisodicPersistEnabled()) return
      persistObservationsSnapshot(scopeId, snapshot)
    } catch (err) {
      console.error(`[MemoryConsolidation] session ${sessionId} 落盘失败:`, err)
    }
  })
}

/** 应用退出路径：同步 drain + 同步写盘（setImmediate 不保证执行） */
export function drainAndPersistSync(sessionId: string, workspaceRoot: string): void {
  if (isMemoryExcludedSession(sessionId)) {
    return
  }
  const capture = getObservationCaptureForSession(sessionId)
  const snapshot = capture.drainWorkingBuffer(sessionId)
  if (snapshot.length === 0 || !isEpisodicPersistEnabled()) {
    return
  }
  const scopeId = computeWorkspaceHash(workspaceRoot)
  stashObservationsForExtract(sessionId, scopeId, snapshot)
  try {
    persistObservationsSnapshot(scopeId, snapshot)
  } catch (err) {
    console.error(`[MemoryConsolidation] 退出落盘失败 session=${sessionId}:`, err)
  }
}

/** 仅 drain 清空 buffer，不写盘 */
export function drainSessionBufferOnly(sessionId: string): void {
  getObservationCaptureForSession(sessionId).drainWorkingBuffer(sessionId)
}

/** buffer 超限：同步 drain 后 fire-and-forget 落盘 */
export function handleBufferOverflow(sessionId: string, workspaceRoot: string): void {
  if (isMemoryExcludedSession(sessionId)) {
    return
  }
  const capture = getObservationCaptureForSession(sessionId)
  const snapshot = capture.drainWorkingBuffer(sessionId)
  if (snapshot.length === 0) {
    return
  }
  if (!isEpisodicPersistEnabled()) {
    return
  }
  const scopeId = computeWorkspaceHash(workspaceRoot)
  stashObservationsForExtract(sessionId, scopeId, snapshot)
  setImmediate(() => {
    try {
      if (isMemoryExcludedSession(sessionId) || !isEpisodicPersistEnabled()) return
      persistObservationsSnapshot(scopeId, snapshot)
    } catch (err) {
      console.error(`[MemoryConsolidation] buffer 溢出落盘失败:`, err)
    }
  })
}

/** 会话采集收尾：清 buffer/pending 并移除注册表 */
export function cleanupObservationCaptureSession(sessionId: string): void {
  const capture = getObservationCaptureForSession(sessionId)
  capture.clearSession(sessionId)
  removeObservationCaptureForSession(sessionId)
  clearObservationsForExtract(sessionId)
}

/**
 * 为会话准备 ObservationCapture（含 buffer 溢出回调）。
 * agentHandler 在 memoryCaptureEnabled 时调用。
 */
export function ensureObservationCaptureForSession(
  sessionId: string,
  workspaceRoot: string
): void {
  if (isMemoryExcludedSession(sessionId)) {
    return
  }
  const capture = getObservationCaptureForSession(sessionId)
  capture.setWorkspaceRoot(workspaceRoot)
  capture.setOnBufferOverflow(() => {
    handleBufferOverflow(sessionId, workspaceRoot)
  })
}

/** 退出前巩固当前会话 working buffer */
export function flushCurrentSessionOnQuit(
  sessionId: string | null,
  workspaceRoot: string | null
): void {
  if (!sessionId || !workspaceRoot?.trim()) {
    return
  }
  drainAndPersistSync(sessionId, workspaceRoot)
}
