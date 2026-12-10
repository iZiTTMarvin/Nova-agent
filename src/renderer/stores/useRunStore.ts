import { isUnstartedRelayReservation } from '../../shared/run/canResume'
import { create } from 'zustand'
import type { RunSnapshot, PendingInteraction } from '../../shared/run/types'
import { isTerminalRunStatus } from '../../shared/run/types'
import type { AskQuestionRequest } from '../../shared/askQuestion/types'
import { projectPendingPlanReview } from '../../shared/planReview'
import type { PendingPlanReview } from '../../shared/planReview'
import type { PendingPermissionRequest } from './types'
import { useAgentStore } from './useAgentStore'

let refreshWaitingBadgesSeq = 0

export function getWaitingBadgeCountForSnapshot(snapshot: RunSnapshot | null): number {
  if (!snapshot) return 0
  const pendingCount = snapshot.pendingInteractions.filter(
    i => i.status === 'pending' || i.status === 'submitting'
  ).length
  return Math.max(pendingCount, snapshot.status === 'waiting_user' ? 1 : 0)
}

export function areWaitingSessionsEqual(a: WaitingSessionBadge[], b: WaitingSessionBadge[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  const key = (x: WaitingSessionBadge) => `${x.sessionId}\0${x.runId}\0${x.pendingCount}`
  const counts = new Map<string, number>()
  for (const item of a) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1)
  for (const item of b) {
    const count = counts.get(key(item))
    if (!count) return false
    if (count === 1) counts.delete(key(item))
    else counts.set(key(item), count - 1)
  }
  return counts.size === 0
}

export function arePendingPlanReviewsEqual(a: PendingPlanReview | null, b: PendingPlanReview | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.interactionId === b.interactionId && a.commandVersion === b.commandVersion &&
    a.runId === b.runId && a.sessionId === b.sessionId && a.messageId === b.messageId &&
    a.toolCallId === b.toolCallId
}

export function selectPendingPlanReview(snapshot: RunSnapshot | null): PendingPlanReview | null {
  return projectPendingPlanReview(snapshot)
}

export interface WaitingSessionBadge {
  sessionId: string
  runId: string
  pendingCount: number
}

export interface RunningSessionBadge {
  sessionId: string
  runId: string
}

const BACKGROUND_RUNNING_STATUSES = new Set(['running', 'retrying', 'resuming', 'cancelling'])

let cachedSnapshotsRef: Record<string, RunSnapshot> | null = null
let cachedCurrentSessionId: string | null | undefined = undefined
let cachedRunningSessions: RunningSessionBadge[] = []

export function selectBackgroundRunningSessions(
  state: Pick<RunViewState, 'snapshotsByRunId'>,
  currentSessionId: string | null
): RunningSessionBadge[] {
  if (state.snapshotsByRunId === cachedSnapshotsRef && currentSessionId === cachedCurrentSessionId) {
    return cachedRunningSessions
  }
  const map = new Map<string, RunningSessionBadge>()
  for (const snap of Object.values(state.snapshotsByRunId)) {
    if (!snap.dispatch && BACKGROUND_RUNNING_STATUSES.has(snap.status) && snap.sessionId !== currentSessionId) {
      map.set(snap.sessionId, { sessionId: snap.sessionId, runId: snap.runId })
    }
  }
  const next = [...map.values()]
  cachedSnapshotsRef = state.snapshotsByRunId
  cachedCurrentSessionId = currentSessionId
  if (!areRunningSessionsEqual(cachedRunningSessions, next)) {
    cachedRunningSessions = next
  }
  return cachedRunningSessions
}

export function areRunningSessionsEqual(a: RunningSessionBadge[], b: RunningSessionBadge[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].sessionId !== b[i].sessionId || a[i].runId !== b[i].runId) return false
  }
  return true
}

export interface LiveToolOutputEntry {
  text: string
  truncated: boolean
}

export const MAX_LIVE_TOOL_OUTPUT_BYTES = 64 * 1024

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

export function liveToolOutputKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}\0${toolCallId}`
}

export function appendLiveToolOutputBuffer(
  current: LiveToolOutputEntry | undefined,
  delta: string,
  deltaTruncated?: boolean,
  maxBytes = MAX_LIVE_TOOL_OUTPUT_BYTES
): LiveToolOutputEntry {
  const combined = (current?.text ?? '') + delta
  if (combined.length * 3 <= maxBytes) {
    return {
      text: combined,
      truncated: Boolean(current?.truncated || deltaTruncated)
    }
  }
  const encoded = utf8Encoder.encode(combined)
  if (encoded.byteLength <= maxBytes) {
    return {
      text: combined,
      truncated: Boolean(current?.truncated || deltaTruncated)
    }
  }
  let start = encoded.byteLength - maxBytes
  while (start < encoded.byteLength && (encoded[start]! & 0xc0) === 0x80) start++
  return {
    text: utf8Decoder.decode(encoded.subarray(start)),
    truncated: true
  }
}

const MAX_RETAINED_TERMINAL_SNAPSHOTS = 48

function pruneTerminalSnapshots(
  snapshotsByRunId: Record<string, RunSnapshot>,
  activeRunIdBySessionId: Record<string, string>,
  lastSequenceByRunId: Record<string, number>,
  keepRunId: string,
  selectedSessionId: string | null
): {
  snapshotsByRunId: Record<string, RunSnapshot>
  lastSequenceByRunId: Record<string, number>
} {
  const keys = Object.keys(snapshotsByRunId)
  if (keys.length <= MAX_RETAINED_TERMINAL_SNAPSHOTS) {
    return { snapshotsByRunId, lastSequenceByRunId }
  }
  const protectedIds = new Set<string>(Object.values(activeRunIdBySessionId))
  protectedIds.add(keepRunId)
  const evictable: RunSnapshot[] = []
  for (const key of keys) {
    if (protectedIds.has(key)) continue
    const snap = snapshotsByRunId[key]
    if (!snap || !isTerminalRunStatus(snap.status)) continue
    // 保留当前选中会话的历史终态快照，避免恢复/重试横幅依赖的 latestEffectiveRun 被误裁
    if (selectedSessionId && snap.sessionId === selectedSessionId) continue
    evictable.push(snap)
  }
  const excess = keys.length - MAX_RETAINED_TERMINAL_SNAPSHOTS
  if (evictable.length === 0 || excess <= 0) {
    return { snapshotsByRunId, lastSequenceByRunId }
  }
  evictable.sort((a, b) => a.updatedAt - b.updatedAt)
  const toRemove = new Set(evictable.slice(0, excess).map(s => s.runId))
  const nextSnapshots: Record<string, RunSnapshot> = {}
  for (const [id, snap] of Object.entries(snapshotsByRunId)) {
    if (!toRemove.has(id)) nextSnapshots[id] = snap
  }
  const nextSeqs: Record<string, number> = {}
  for (const [id, seq] of Object.entries(lastSequenceByRunId)) {
    if (!toRemove.has(id)) nextSeqs[id] = seq
  }
  return { snapshotsByRunId: nextSnapshots, lastSequenceByRunId: nextSeqs }
}

let cachedChatStoreModule: typeof import('./useChatStore') | null = null
let cachedAgentEventGateModule: typeof import('../lib/agentEventGate') | null = null

async function getChatStoreModule(): Promise<typeof import('./useChatStore')> {
  if (!cachedChatStoreModule) {
    cachedChatStoreModule = await import('./useChatStore')
  }
  return cachedChatStoreModule
}

async function getAgentEventGateModule(): Promise<typeof import('../lib/agentEventGate')> {
  if (!cachedAgentEventGateModule) {
    cachedAgentEventGateModule = await import('../lib/agentEventGate')
  }
  return cachedAgentEventGateModule
}

export interface RunViewState {
  snapshot: RunSnapshot | null
  lastSequence: number
  snapshotsByRunId: Record<string, RunSnapshot>
  activeRunIdBySessionId: Record<string, string>
  lastSequenceByRunId: Record<string, number>
  /** 运行中工具的瞬态终端输出缓冲（按 sessionId + toolCallId 隔离，不落盘） */
  liveToolOutputByKey: Record<string, LiveToolOutputEntry>
  /** 仅由工作区会话选择更新，查询和广播不能改变焦点。 */
  selectedSessionId: string | null
  pullTokenBySessionId: Record<string, number>
  waitingSessions: WaitingSessionBadge[]
  cancelling: boolean
  cancellingSessionId: string | null
  cancelGraceExceeded: boolean
  /** 停止或强制终止请求本身失败（未送达运行时）；运行仍在继续，界面需给出原因与重试 */
  cancelError: { sessionId: string | null; message: string } | null
  forceTerminateRunId: string | null
  selectSession: (sessionId: string | null) => void
  pullSnapshot: (sessionId: string) => Promise<void>
  handleSnapshotEvent: (snapshot: RunSnapshot, event: { sequence: number; type: string; at: number }) => void
  refreshInteractionProjection: () => Promise<void>
  refreshWaitingBadges: () => Promise<void>
  beginLocalCancel: (runId?: string | null) => void
  /** 停止请求未送达：撤回本地「正在停止」，保留失败原因 */
  failLocalCancel: (message: string) => void
  dismissCancelError: () => void
  forceTerminate: () => Promise<void>
  appendLiveToolOutput: (sessionId: string, toolCallId: string, delta: string, truncated?: boolean) => void
  clearLiveToolOutput: (sessionId: string, toolCallId: string) => void
  clearSessionLiveToolOutputs: (sessionId: string) => void
  pruneDeletedSessions: (validSessionIds: ReadonlySet<string>) => void
  resetForTests: () => void
}

export function selectSessionSnapshot(state: RunViewState, sessionId: string | null): RunSnapshot | null {
  return sessionId ? state.snapshotsByRunId[state.activeRunIdBySessionId[sessionId]] ?? null : null
}

export function selectSessionIsRunning(state: RunViewState, sessionId: string | null): boolean {
  const snapshot = selectSessionSnapshot(state, sessionId)
  return snapshot !== null && !isTerminalRunStatus(snapshot.status) && !isUnstartedRelayReservation(snapshot)
}

const CANCEL_GRACE_MS = 8_000
let cancelGraceTimer: ReturnType<typeof setTimeout> | null = null
const pullInFlightBySession = new Map<string, Promise<void>>()

function clearCancelGraceTimer(): void {
  if (cancelGraceTimer !== null) clearTimeout(cancelGraceTimer)
  cancelGraceTimer = null
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined
}

function interactionToPermission(i: PendingInteraction): PendingPermissionRequest {
  const p = i.payload
  return {
    messageId: i.messageId,
    requestId: typeof p.requestId === 'string' ? p.requestId : i.interactionId,
    toolName: typeof p.toolName === 'string' ? p.toolName : '未知工具',
    args: p.args && typeof p.args === 'object' && !Array.isArray(p.args) ? p.args as Record<string, unknown> : {},
    riskLevel: p.riskLevel === 'high' ? 'high' : 'low',
    reason: typeof p.reason === 'string' ? p.reason : '',
    commands: stringArray(p.commands),
    toolCallIds: stringArray(p.toolCallIds),
    externalPaths: stringArray(p.externalPaths),
    pathAccess: p.pathAccess === 'write' ? 'write' : p.pathAccess === 'read' ? 'read' : undefined,
    interactionId: i.interactionId,
    runId: i.runId,
    sessionId: i.sessionId,
    version: i.version
  }
}

/** 父请求优先，其余请求按创建顺序从同一份快照缓存投影。 */
export function projectInteractionsToAgentStore(
  snapshot: RunSnapshot | null,
  currentSessionId: string | null,
  descendants: RunSnapshot[] = []
): void {
  if (!currentSessionId || (snapshot && snapshot.sessionId !== currentSessionId)) return
  const pendingOf = (s: RunSnapshot) => isTerminalRunStatus(s.status) ? [] : s.pendingInteractions.filter(
    i => i.runId === s.runId && i.sessionId === s.sessionId && (i.status === 'pending' || i.status === 'submitting')
  )
  const own = snapshot ? pendingOf(snapshot) : []
  const planReview = projectPendingPlanReview(snapshot)
  const permissions = [
    ...own.filter(i => i.type === 'permission' && i.interactionId !== planReview?.interactionId),
    ...descendants.flatMap(s => pendingOf(s).filter(i =>
      i.type === 'permission' && i.interactionId !== projectPendingPlanReview(s)?.interactionId
    )).sort((a, b) => a.createdAt - b.createdAt || a.interactionId.localeCompare(b.interactionId))
  ]
  const agent = useAgentStore.getState()
  const projectedPermissions = permissions.map(interactionToPermission)
  if (projectedPermissions.length > 0 || agent.pendingPermissionRequest || agent.pendingPermissionRequests.length > 0) {
    agent.syncPermissionRequests(projectedPermissions)
  }
  const ask = own.find(i => i.type === 'askQuestion')
  if (ask) {
    const parsedAsk = interactionToAskRequest(ask)
    if (parsedAsk) {
      agent.handleAskQuestionRequest(parsedAsk)
    } else {
      if (agent.pendingAskQuestion) {
        useAgentStore.setState({ pendingAskQuestion: null, isSubmittingAskQuestion: false, askQuestionError: null })
      }
      dismissMalformedAskInteraction(ask)
    }
  } else if (agent.pendingAskQuestion) {
    useAgentStore.setState({ pendingAskQuestion: null, isSubmittingAskQuestion: false, askQuestionError: null })
  }
}

function snapshotResolvesCancelling(state: RunViewState, snapshot: RunSnapshot): boolean {
  if (!isTerminalRunStatus(snapshot.status)) return false
  if (state.forceTerminateRunId) return state.forceTerminateRunId === snapshot.runId
  return snapshot.sessionId === (state.cancellingSessionId ?? state.selectedSessionId)
}

export const useRunStore = create<RunViewState>((set, get) => ({
  snapshot: null,
  lastSequence: 0,
  snapshotsByRunId: {},
  activeRunIdBySessionId: {},
  lastSequenceByRunId: {},
  liveToolOutputByKey: {},
  selectedSessionId: null,
  pullTokenBySessionId: {},
  waitingSessions: [],
  cancelling: false,
  cancellingSessionId: null,
  cancelGraceExceeded: false,
  cancelError: null,
  forceTerminateRunId: null,

  selectSession: sessionId => {
    const snapshot = selectSessionSnapshot(get(), sessionId)
    set({ selectedSessionId: sessionId, snapshot, lastSequence: snapshot?.sequence ?? 0 })
    if (!sessionId) useAgentStore.getState().resetAgentRuntime()
    else void get().refreshInteractionProjection()
  },

  pullSnapshot: sessionId => {
    const existing = pullInFlightBySession.get(sessionId)
    if (existing) return existing
    const token = (get().pullTokenBySessionId[sessionId] ?? 0) + 1
    const initialSnapshot = selectSessionSnapshot(get(), sessionId)
    set({ pullTokenBySessionId: { ...get().pullTokenBySessionId, [sessionId]: token } })
    let promise: Promise<void>
    promise = (async () => {
      try {
        const result = await window.api.invoke('run:get-snapshot', { sessionId })
        if (get().pullTokenBySessionId[sessionId] !== token) return
        const effective = result?.latestEffectiveRun
        if (effective?.sessionId === sessionId && effective.runId !== result.snapshot?.runId) {
          get().handleSnapshotEvent(effective, { sequence: effective.sequence, type: 'snapshot_pull', at: Date.now() })
        }
        const snapshot = result?.snapshot ?? null
        if (snapshot) {
          if (snapshot.sessionId !== sessionId) throw new Error('快照会话身份不匹配')
          get().handleSnapshotEvent(snapshot, { sequence: snapshot.sequence, type: 'snapshot_pull', at: Date.now() })
        } else if (selectSessionSnapshot(get(), sessionId) === initialSnapshot) {
          // 查询期间到达的新广播优先于较早读出的空结果。
          const activeRunIdBySessionId = { ...get().activeRunIdBySessionId }
          delete activeRunIdBySessionId[sessionId]
          set({
            activeRunIdBySessionId,
            ...(get().selectedSessionId === sessionId ? { snapshot: null, lastSequence: 0 } : {})
          })
        }
        if (Array.isArray(result?.descendantSnapshots)) {
          for (const descendant of result.descendantSnapshots) {
            get().handleSnapshotEvent(descendant, { sequence: descendant.sequence, type: 'snapshot_pull', at: Date.now() })
          }
        }
        if (result?.waitingSessions && !areWaitingSessionsEqual(get().waitingSessions, result.waitingSessions)) {
          set({ waitingSessions: result.waitingSessions })
        }
        await get().refreshInteractionProjection()
      } catch (err) {
        console.error('[useRunStore] pullSnapshot 失败:', err)
      }
    })().finally(() => {
      if (pullInFlightBySession.get(sessionId) === promise) pullInFlightBySession.delete(sessionId)
    })
    pullInFlightBySession.set(sessionId, promise)
    return promise
  },

  handleSnapshotEvent: (snapshot, event) => {
    if (!snapshot.runId || !snapshot.sessionId || !Number.isSafeInteger(snapshot.sequence) ||
        snapshot.sequence < 1 || snapshot.sequence !== event.sequence || !Array.isArray(snapshot.pendingInteractions)) {
      if (snapshot.sessionId && event.type !== 'snapshot_pull') void get().pullSnapshot(snapshot.sessionId)
      return
    }
    const state = get()
    const previous = state.snapshotsByRunId[snapshot.runId]
    if (snapshot.sequence <= (state.lastSequenceByRunId[snapshot.runId] ?? 0)) return
    if (previous && previous.sessionId !== snapshot.sessionId) return
    const active = selectSessionSnapshot(state, snapshot.sessionId)
    const isLatestRun = !active || active.runId === snapshot.runId || snapshot.createdAt >= active.createdAt
    const isSelected = isLatestRun && state.selectedSessionId === snapshot.sessionId
    const nextActiveBySession = isLatestRun
      ? { ...state.activeRunIdBySessionId, [snapshot.sessionId]: snapshot.runId }
      : state.activeRunIdBySessionId
    const pruned = pruneTerminalSnapshots(
      { ...state.snapshotsByRunId, [snapshot.runId]: snapshot },
      nextActiveBySession,
      { ...state.lastSequenceByRunId, [snapshot.runId]: snapshot.sequence },
      snapshot.runId,
      state.selectedSessionId
    )
    set({
      snapshotsByRunId: pruned.snapshotsByRunId,
      activeRunIdBySessionId: nextActiveBySession,
      lastSequenceByRunId: pruned.lastSequenceByRunId,
      ...(isSelected ? { snapshot, lastSequence: snapshot.sequence } : {})
    })
    if (get().cancelling && snapshotResolvesCancelling(get(), snapshot)) {
      clearCancelGraceTimer()
      set({ cancelling: false, cancellingSessionId: null, cancelGraceExceeded: false, forceTerminateRunId: null })
    }
    // 运行已结束，之前的停止失败提示不再有意义
    const cancelError = get().cancelError
    if (cancelError && cancelError.sessionId === snapshot.sessionId && isTerminalRunStatus(snapshot.status)) {
      set({ cancelError: null })
    }
    const enteredTerminal = isTerminalRunStatus(snapshot.status) && (!previous || !isTerminalRunStatus(previous.status))
    if (enteredTerminal) {
      get().clearSessionLiveToolOutputs(snapshot.sessionId)
    }
    void (async () => {
      const { useChatStore } = await getChatStoreModule()
      const latest = selectSessionSnapshot(get(), snapshot.sessionId)
      const chat = useChatStore.getState()
      if (latest?.runId === snapshot.runId && chat.currentSessionId === snapshot.sessionId) {
        if (enteredTerminal && isTerminalRunStatus(latest.status)) {
          await chat.handleRunTerminal(snapshot)
        } else if (!isTerminalRunStatus(latest.status) && !isUnstartedRelayReservation(latest)) {
          chat.handleRunActive(latest)
        }
      }
    })().catch(err => console.error('[useRunStore] 终态展示对账失败:', err))
    void get().refreshInteractionProjection()
    if (getWaitingBadgeCountForSnapshot(previous ?? null) !== getWaitingBadgeCountForSnapshot(snapshot)) {
      void get().refreshWaitingBadges()
    }
  },

  refreshInteractionProjection: async () => {
    const [{ useChatStore }, { isDescendantSessionOf }] = await Promise.all([
      getChatStoreModule(),
      getAgentEventGateModule()
    ])
    const sessionId = get().selectedSessionId
    if (!sessionId || useChatStore.getState().currentSessionId !== sessionId) return
    const state = get()
    const descendantSnapshotsById = new Map<string, RunSnapshot>()
    for (const s of useChatStore.getState().sessions) {
      if (s.kind !== 'subagent') continue
      if (!isDescendantSessionOf(s.id, sessionId)) continue
      const snapshot = selectSessionSnapshot(state, s.id)
      if (snapshot) descendantSnapshotsById.set(snapshot.runId, snapshot)
    }
    // 兼顾尚未进入会话列表缓存但已通过 run:get-snapshot / run:snapshot 到达的后代快照
    for (const [sid, runId] of Object.entries(state.activeRunIdBySessionId)) {
      if (sid === sessionId) continue
      if (!isDescendantSessionOf(sid, sessionId)) continue
      const active = state.snapshotsByRunId[runId]
      if (active) descendantSnapshotsById.set(active.runId, active)
    }
    projectInteractionsToAgentStore(
      selectSessionSnapshot(state, sessionId),
      sessionId,
      [...descendantSnapshotsById.values()]
    )
    // 若等待徽标里存在本地尚未拉到等待态快照的后代会话（如重载后），主动补拉其权威快照
    for (const waiting of state.waitingSessions) {
      if (!isDescendantSessionOf(waiting.sessionId, sessionId)) continue
      const existing = state.snapshotsByRunId[waiting.runId]
      if (!existing || getWaitingBadgeCountForSnapshot(existing) === 0) {
        void get().pullSnapshot(waiting.sessionId)
      }
    }
  },

  refreshWaitingBadges: async () => {
    const seq = ++refreshWaitingBadgesSeq
    try {
      const list = await window.api.invoke('run:list-waiting')
      if (seq === refreshWaitingBadgesSeq && Array.isArray(list)) {
        if (!areWaitingSessionsEqual(get().waitingSessions, list)) {
          set({ waitingSessions: list })
        }
        void get().refreshInteractionProjection()
      }
    } catch (err) {
      console.error('[useRunStore] 等待徽标刷新失败:', err)
    }
  },

  beginLocalCancel: runId => {
    const target = runId ?? null
    const snapshot = target ? get().snapshotsByRunId[target] : null
    if (snapshot && isTerminalRunStatus(snapshot.status)) return
    const cancellingSessionId = snapshot?.sessionId ??
      (get().cancelling ? get().cancellingSessionId : get().selectedSessionId)
    clearCancelGraceTimer()
    set({ cancelling: true, cancellingSessionId, cancelGraceExceeded: false, cancelError: null, forceTerminateRunId: target })
    cancelGraceTimer = setTimeout(() => {
      cancelGraceTimer = null
      if (get().cancelling) set({ cancelGraceExceeded: true })
    }, CANCEL_GRACE_MS)
  },

  failLocalCancel: message => {
    clearCancelGraceTimer()
    const sessionId = get().cancellingSessionId ?? get().selectedSessionId
    set({
      cancelling: false, cancellingSessionId: null, cancelGraceExceeded: false, forceTerminateRunId: null,
      cancelError: { sessionId, message }
    })
  },

  dismissCancelError: () => set({ cancelError: null }),

  forceTerminate: async () => {
    const state = get()
    if (state.cancellingSessionId !== state.selectedSessionId) return
    const runId = state.forceTerminateRunId ?? state.snapshot?.runId
    if (!runId) return
    try {
      const result = await window.api.invoke('run:force-terminate', { runId })
      if (result.snapshot) get().handleSnapshotEvent(result.snapshot, {
        sequence: result.snapshot.sequence, type: 'force_terminate', at: Date.now()
      })
    } catch (err) {
      console.error('[useRunStore] forceTerminate 失败:', err)
      // 强制终止未送达时保持「正在停止」，只补充失败原因，用户可再次强制终止
      set({
        cancelError: {
          sessionId: state.selectedSessionId,
          message: `强制终止失败：${err instanceof Error ? err.message : String(err)}`
        }
      })
    }
  },

  appendLiveToolOutput: (sessionId, toolCallId, delta, truncated) => {
    if (!sessionId || !toolCallId || !delta) return
    const key = liveToolOutputKey(sessionId, toolCallId)
    set(state => ({
      liveToolOutputByKey: {
        ...state.liveToolOutputByKey,
        [key]: appendLiveToolOutputBuffer(state.liveToolOutputByKey[key], delta, truncated)
      }
    }))
  },

  clearLiveToolOutput: (sessionId, toolCallId) => {
    if (!sessionId || !toolCallId) return
    const key = liveToolOutputKey(sessionId, toolCallId)
    if (!(key in get().liveToolOutputByKey)) return
    set(state => {
      if (!(key in state.liveToolOutputByKey)) return state
      const next = { ...state.liveToolOutputByKey }
      delete next[key]
      return { liveToolOutputByKey: next }
    })
  },

  clearSessionLiveToolOutputs: (sessionId) => {
    if (!sessionId) return
    const prefix = `${sessionId}\0`
    const current = get().liveToolOutputByKey
    if (!Object.keys(current).some(k => k.startsWith(prefix))) return
    set(state => {
      const next: Record<string, LiveToolOutputEntry> = {}
      let removed = false
      for (const [k, v] of Object.entries(state.liveToolOutputByKey)) {
        if (k.startsWith(prefix)) removed = true
        else next[k] = v
      }
      return removed ? { liveToolOutputByKey: next } : state
    })
  },

  pruneDeletedSessions: (deletedSessionIds) => {
    if (deletedSessionIds.size === 0) return
    const state = get()
    let changed = false
    const nextSnapshots: Record<string, RunSnapshot> = {}
    const removedRunIds = new Set<string>()
    const sessionsWithRetainedRuns = new Set<string>()
    for (const [runId, snap] of Object.entries(state.snapshotsByRunId)) {
      if (!deletedSessionIds.has(snap.sessionId) || !isTerminalRunStatus(snap.status)) {
        nextSnapshots[runId] = snap
        sessionsWithRetainedRuns.add(snap.sessionId)
      } else {
        removedRunIds.add(runId)
        changed = true
      }
    }
    const nextActive: Record<string, string> = {}
    for (const [sid, runId] of Object.entries(state.activeRunIdBySessionId)) {
      if (!deletedSessionIds.has(sid) || nextSnapshots[runId]) {
        nextActive[sid] = runId
      } else {
        changed = true
      }
    }
    const nextPullTokens: Record<string, number> = {}
    for (const [sid, token] of Object.entries(state.pullTokenBySessionId)) {
      if (!deletedSessionIds.has(sid) || pullInFlightBySession.has(sid) || sessionsWithRetainedRuns.has(sid)) {
        nextPullTokens[sid] = token
      } else {
        changed = true
      }
    }
    if (!changed) return
    const nextSeqs: Record<string, number> = {}
    for (const [runId, seq] of Object.entries(state.lastSequenceByRunId)) {
      if (!removedRunIds.has(runId)) nextSeqs[runId] = seq
    }
    set({
      snapshotsByRunId: nextSnapshots,
      activeRunIdBySessionId: nextActive,
      lastSequenceByRunId: nextSeqs,
      pullTokenBySessionId: nextPullTokens
    })
  },

  resetForTests: () => {
    clearCancelGraceTimer()
    pullInFlightBySession.clear()
    dismissedMalformedInteractions.clear()
    cachedChatStoreModule = null
    cachedAgentEventGateModule = null
    refreshWaitingBadgesSeq++
    set({
      snapshot: null, lastSequence: 0, snapshotsByRunId: {}, activeRunIdBySessionId: {},
      lastSequenceByRunId: {}, liveToolOutputByKey: {}, selectedSessionId: null, pullTokenBySessionId: {}, waitingSessions: [],
      cancelling: false, cancellingSessionId: null, cancelGraceExceeded: false, cancelError: null, forceTerminateRunId: null
    })
  }
}))

const dismissedMalformedInteractions = new Set<string>()

function dismissMalformedAskInteraction(i: PendingInteraction): void {
  const key = `${i.runId}:${i.interactionId}:${i.version}`
  if (dismissedMalformedInteractions.has(key)) return
  dismissedMalformedInteractions.add(key)
  void window.api?.invoke('respond-ask-question', {
    requestId: String(i.payload.requestId ?? i.interactionId),
    answers: [],
    commandId: `cmd_malformed_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
    expectedVersion: i.version,
    interactionId: i.interactionId
  }).catch(() => {
    dismissedMalformedInteractions.delete(key)
  })
}

function parseAskQuestions(raw: unknown): AskQuestionRequest['questions'] {
  if (!Array.isArray(raw)) return []
  const valid: AskQuestionRequest['questions'] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const candidate = item as Record<string, unknown>
    if (typeof candidate.question !== 'string' || candidate.question.trim().length === 0) continue
    if (!Array.isArray(candidate.options)) continue
    const options = candidate.options.filter(
      (opt): opt is AskQuestionRequest['questions'][number]['options'][number] =>
        Boolean(
          opt &&
            typeof opt === 'object' &&
            !Array.isArray(opt) &&
            typeof (opt as Record<string, unknown>).label === 'string' &&
            ((opt as Record<string, unknown>).label as string).trim().length > 0
        )
    )
    if (options.length === 0) continue
    valid.push({
      question: candidate.question,
      options,
      ...(typeof candidate.header === 'string' ? { header: candidate.header } : {}),
      ...(typeof candidate.multiple === 'boolean' ? { multiple: candidate.multiple } : {}),
      ...(typeof candidate.custom === 'boolean' ? { custom: candidate.custom } : {})
    })
  }
  return valid
}

export function interactionToAskRequest(i: PendingInteraction): AskQuestionRequest | null {
  const questions = parseAskQuestions(i.payload.questions)
  if (questions.length === 0) return null
  return {
    requestId: String(i.payload.requestId ?? i.interactionId),
    questions,
    sessionId: i.sessionId,
    messageId: i.messageId,
    runId: i.runId,
    interactionId: i.interactionId,
    version: i.version
  }
}
