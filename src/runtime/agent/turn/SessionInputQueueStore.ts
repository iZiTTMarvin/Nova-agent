import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync } from '../../storage/atomicFile'
import { isSessionImageUrl } from '../../storage/ImageStore'
import { isInputQueueMode, type InputQueueItemView, type InputQueuePause, type InputQueuePauseReason, type SessionInputQueueView } from '../../../shared/session/inputQueue'
import type { PersistedQueueImageRef } from '../../../shared/session/types'

export interface PersistedInputQueueItem extends InputQueueItemView {
  readonly submissionId: string
  readonly userMessageId: string
  readonly sessionId: string
  readonly expectedRunId?: string
  readonly actor?: 'user' | 'parent_agent'
  readonly createdAt: number
  /** 缺省为普通队列条目。存在时，用接收方的持久事实结算转交。 */
  readonly transferToSessionId?: string
}

interface SessionInputQueueDocument {
  readonly version: 1
  readonly sessionId: string
  readonly paused: InputQueuePause | null
  readonly items: readonly PersistedInputQueueItem[]
}

type Submission = Omit<PersistedInputQueueItem, 'id' | 'userMessageId' | 'status' | 'createdAt' | 'transferToSessionId'> & { userMessageId?: string }
export type InputQueueFacts = {
  readonly steeringIds: ReadonlySet<string>
  readonly messageIds: ReadonlySet<string>
  readonly acceptedMessageIds: ReadonlySet<string>
  readonly pauseReason?: InputQueuePauseReason
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPause(value: unknown): value is InputQueuePause {
  return record(value) && typeof value.at === 'number' &&
    (value.reason === 'user_stopped' || value.reason === 'run_interrupted' ||
      value.reason === 'run_failed' || value.reason === 'branch_changed')
}

function isImageRef(value: unknown, sessionId: string): value is PersistedQueueImageRef {
  return record(value) && typeof value.fileName === 'string' && !!value.fileName &&
    typeof value.mimeType === 'string' && !!value.mimeType &&
    typeof value.dataUrl === 'string' && isSessionImageUrl(value.dataUrl, sessionId)
}

function isItem(value: unknown, sessionId: string): value is PersistedInputQueueItem {
  return record(value) && value.sessionId === sessionId &&
    typeof value.id === 'string' && !!value.id && typeof value.submissionId === 'string' && !!value.submissionId &&
    typeof value.userMessageId === 'string' && !!value.userMessageId &&
    typeof value.content === 'string' && typeof value.createdAt === 'number' && isInputQueueMode(value.mode) &&
    (value.status === 'pending' || value.status === 'sending') &&
    (value.transferToSessionId === undefined || (value.mode === 'steer' && value.status === 'sending' &&
      typeof value.transferToSessionId === 'string' && /^[A-Za-z0-9_-]+$/.test(value.transferToSessionId) &&
      value.transferToSessionId !== sessionId)) &&
    (value.expectedRunId === undefined || typeof value.expectedRunId === 'string') &&
    (value.error === undefined || typeof value.error === 'string') &&
    (value.actor === undefined || value.actor === 'user' || value.actor === 'parent_agent') &&
    (value.imageRefs === undefined || (Array.isArray(value.imageRefs) && value.imageRefs.every(ref => isImageRef(ref, sessionId)))) &&
    (!!value.content.trim() || (Array.isArray(value.imageRefs) && value.imageRefs.length > 0))
}

function decode(value: unknown, sessionId: string): SessionInputQueueDocument {
  if (!record(value) || value.version !== 1 || value.sessionId !== sessionId ||
      (value.paused !== null && !isPause(value.paused)) ||
      !Array.isArray(value.items) || !value.items.every(item => isItem(item, sessionId)) ||
      new Set(value.items.map(item => item.id)).size !== value.items.length ||
      new Set(value.items.map(item => item.submissionId)).size !== value.items.length ||
      new Set(value.items.map(item => item.userMessageId)).size !== value.items.length) {
    throw new Error('输入队列格式无效')
  }
  return { version: 1, sessionId, paused: value.paused, items: value.items }
}

class InputQueueUnavailableError extends Error {}

export function projectInputQueueItem({ id, content, imageRefs, mode, status, error }: PersistedInputQueueItem): InputQueueItemView {
  return { id, content, imageRefs, mode, status, error }
}

export class SessionInputQueueStore {
  private readonly listeners = new Set<(view: SessionInputQueueView) => void>()

  constructor(
    private readonly sessionsDir: string,
    private readonly discardImages?: (sessionId: string, refs: readonly PersistedQueueImageRef[]) => void
  ) {}

  subscribe(listener: (view: SessionInputQueueView) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private path(sessionId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error('会话 ID 无效')
    return join(this.sessionsDir, sessionId, 'input-queue.json')
  }

  private read(sessionId: string): SessionInputQueueDocument {
    const path = this.path(sessionId)
    const quarantine = path + '.corrupt'
    if (existsSync(quarantine)) throw new InputQueueUnavailableError('输入队列文件已隔离')
    if (!existsSync(path)) return { version: 1, sessionId, paused: null, items: [] }
    const raw = readFileSync(path, 'utf8')
    try {
      return decode(JSON.parse(raw), sessionId)
    } catch (error) {
      renameSync(path, quarantine)
      throw new InputQueueUnavailableError('输入队列文件损坏或版本不受支持，已隔离', { cause: error })
    }
  }

  private commit(doc: SessionInputQueueDocument): void {
    atomicWriteFileSync(this.path(doc.sessionId), JSON.stringify(doc), 'utf8')
    for (const listener of this.listeners) {
      try { listener(this.project(doc)) } catch (error) {
        console.error('[SessionInputQueueStore] 广播失败:', error)
      }
    }
  }

  private project({ sessionId, paused, items }: SessionInputQueueDocument): SessionInputQueueView {
    return { sessionId, paused, items: items.map(projectInputQueueItem) }
  }

  view(sessionId: string): SessionInputQueueView {
    return this.project(this.read(sessionId))
  }

  list(sessionId: string): readonly PersistedInputQueueItem[] {
    return this.read(sessionId).items
  }

  submit(input: Submission): PersistedInputQueueItem {
    const doc = this.read(input.sessionId)
    const existing = doc.items.find(item => item.submissionId === input.submissionId)
    if (existing) return existing
    if (doc.items.length >= 20) throw new Error('排队消息已满，请先发送或移除一条消息')
    const item: PersistedInputQueueItem = {
      ...input, id: randomUUID(), userMessageId: input.userMessageId ?? `msg_${randomUUID()}_user`,
      status: 'pending', createdAt: Date.now()
    }
    const next = { ...doc, items: [...doc.items, item] }
    decode(next, doc.sessionId)
    this.commit(next)
    return item
  }

  setMode(sessionId: string, id: string, mode: InputQueueItemView['mode']): void {
    const doc = this.read(sessionId)
    const item = doc.items.find(item => item.id === id && item.status === 'pending')
    if (!item) throw new Error('这条消息已开始发送或已移除')
    this.commit({ ...doc, items: doc.items.map(entry => entry === item ? { ...item, mode, error: undefined } : entry) })
  }

  takeForEdit(sessionId: string, id: string): InputQueueItemView | undefined {
    const doc = this.read(sessionId)
    const item = doc.items.find(item => item.id === id && item.status === 'pending')
    if (!item) return
    const items = doc.items.filter(entry => entry !== item)
    this.commit({ ...doc, items, paused: items.length ? doc.paused : null })
    return projectInputQueueItem(item)
  }

  transferSteering<T>(
    sessionId: string, id: string, childSessionId: string, deliver: (item: Submission) => T | undefined
  ): T | undefined {
    this.path(childSessionId)
    if (childSessionId === sessionId) return
    const doc = this.read(sessionId)
    const item = doc.items.find(entry => entry.id === id && entry.mode === 'steer' && entry.status === 'pending')
    if (!item || doc.paused) return
    // 双方各自原子落盘，源条目在确认接收前须能跨重启对账。
    this.commit({ ...doc, items: doc.items.map(entry => entry === item
      ? { ...item, status: 'sending', transferToSessionId: childSessionId } : entry) })
    let result: T | undefined
    try {
      const { content, imageRefs, mode, submissionId, userMessageId } = item
      result = deliver({ sessionId, content, imageRefs, mode, submissionId, userMessageId })
    } finally {
      if (result === undefined) this.commit(doc)
    }
    if (result !== undefined) {
      try {
        this.removeConsumed(sessionId, [item.id])
        this.discardImages?.(sessionId, item.imageRefs ?? [])
      } catch (error) {
        console.error('[SessionInputQueueStore] 子队列已接纳，未能清理源条目:', error)
      }
    }
    return result
  }

  remove(sessionId: string, id: string): void {
    this.discard(sessionId, item => item.id === id)
  }

  clear(sessionId: string): void {
    this.discard(sessionId, () => true)
  }

  private discard(sessionId: string, matches: (item: PersistedInputQueueItem) => boolean): void {
    const doc = this.read(sessionId)
    const removed = doc.items.filter(item => item.status === 'pending' && matches(item))
    if (!removed.length) return
    const items = doc.items.filter(item => !removed.includes(item))
    this.commit({ ...doc, items, paused: items.length ? doc.paused : null })
    const retained = new Set(items.flatMap(item => item.imageRefs?.map(ref => ref.dataUrl) ?? []))
    this.discardImages?.(sessionId, removed.flatMap(item => item.imageRefs ?? []).filter(ref => !retained.has(ref.dataUrl)))
  }

  reorder(sessionId: string, id: string, beforeId: string | null): void {
    const doc = this.read(sessionId)
    const item = doc.items.find(entry => entry.id === id && entry.mode === 'queue' && entry.status === 'pending')
    if (!item || id === beforeId) return
    const items = doc.items.filter(entry => entry !== item)
    const index = beforeId === null ? items.length :
      items.findIndex(entry => entry.id === beforeId && entry.mode === 'queue' && entry.status === 'pending')
    if (index < 0) return
    items.splice(index, 0, item)
    this.commit({ ...doc, items })
  }

  pause(sessionId: string, reason: InputQueuePauseReason): void {
    const doc = this.read(sessionId)
    if (doc.items.length && doc.paused?.reason !== reason) {
      this.commit({ ...doc, paused: { reason, at: Date.now() } })
    }
  }

  resumePaused(sessionId: string): void {
    const doc = this.read(sessionId)
    if (doc.paused) this.commit({ ...doc, paused: null })
  }

  listPendingSteer(sessionId: string): readonly PersistedInputQueueItem[] {
    try {
      const doc = this.read(sessionId)
      return doc.paused ? [] : doc.items.filter(item => item.mode === 'steer' && item.status === 'pending')
    } catch (error) {
      if (!(error instanceof InputQueueUnavailableError)) throw error
      return []
    }
  }

  removeConsumed(sessionId: string, ids: readonly string[]): void {
    const doc = this.read(sessionId)
    const items = doc.items.filter(item => !ids.includes(item.id))
    if (items.length !== doc.items.length) this.commit({ ...doc, items, paused: items.length ? doc.paused : null })
  }

  markSending(sessionId: string, id: string): PersistedInputQueueItem | undefined {
    const doc = this.read(sessionId)
    const head = doc.items[0]
    if (doc.paused || head?.id !== id || head.status !== 'pending') return
    const sending = { ...head, status: 'sending' as const, error: undefined }
    this.commit({ ...doc, items: [sending, ...doc.items.slice(1)] })
    return sending
  }

  revertSending(sessionId: string, id: string, error: string): void {
    const doc = this.read(sessionId)
    if (!doc.items.some(item => item.id === id && item.status === 'sending')) return
    this.commit({ ...doc, items: doc.items.map(item => item.id === id ? { ...item, status: 'pending', error } : item) })
  }

  reconcileOnStartup(readFacts: (sessionId: string) => InputQueueFacts | undefined): void {
    if (!existsSync(this.sessionsDir)) return
    for (const entry of readdirSync(this.sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[A-Za-z0-9_-]+$/.test(entry.name) || !existsSync(this.path(entry.name))) continue
      try {
        const facts = readFacts(entry.name)
        if (!facts) continue
        this.reconcileTransfers(entry.name, readFacts)
        this.reconcile(this.read(entry.name), facts, true)
      } catch (error) {
        console.error(`[SessionInputQueueStore] 启动对账失败 ${entry.name}:`, error)
      }
    }
  }

  reconcileAccepted(sessionId: string, facts: InputQueueFacts): void {
    this.reconcile(this.read(sessionId), facts, false)
  }

  reconcileTransfers(
    sessionId: string,
    readFacts: (sessionId: string) => InputQueueFacts | undefined
  ): void {
    const doc = this.read(sessionId)
    const delivered: PersistedInputQueueItem[] = []
    const items = doc.items.flatMap(item => {
      const { transferToSessionId, ...source } = item
      if (!transferToSessionId) return [item]
      try {
        if (readFacts(transferToSessionId)?.steeringIds.has(item.submissionId) ||
            this.list(transferToSessionId).some(entry => entry.submissionId === item.submissionId)) {
          delivered.push(item)
          return []
        }
        return [{ ...source, status: 'pending' as const }]
      } catch (error) {
        console.error('[SessionInputQueueStore] 无法对账引导转交:', error)
        return [item]
      }
    })
    if (items.length === doc.items.length && items.every((item, i) => item === doc.items[i])) return
    this.commit({ ...doc, items, paused: items.length ? doc.paused : null })
    for (const item of delivered) this.discardImages?.(doc.sessionId, item.imageRefs ?? [])
  }

  private reconcile(doc: SessionInputQueueDocument, facts: InputQueueFacts, startup: boolean): void {
    const items = doc.items.filter(item => !facts.steeringIds.has(item.submissionId) && !facts.acceptedMessageIds.has(item.userMessageId))
      .map(item => {
        if (!startup || item.transferToSessionId) return item
        if (facts.messageIds.has(item.userMessageId) && (item.mode !== 'queue' || item.status !== 'pending')) {
          return { ...item, mode: 'queue' as const, status: 'pending' as const }
        }
        return item.status === 'sending' ? { ...item, status: 'pending' as const } : item
      })
    const pauseReason = facts.pauseReason ?? (items.some(item => facts.messageIds.has(item.userMessageId)) ? 'run_interrupted' : undefined)
    const paused = items.length ? doc.paused ?? (startup && pauseReason ? { reason: pauseReason, at: Date.now() } : null) : null
    if (paused !== doc.paused || items.length !== doc.items.length || items.some((item, i) => item !== doc.items[i])) {
      this.commit({ ...doc, items, paused })
    }
  }
}
