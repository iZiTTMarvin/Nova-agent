import { appendSessionUsage, decodeSessionUsage, type SessionUsageSnapshot } from '../../shared/session/usage'
import type { NormalizedUsage } from '../../shared/model/types'
import { parseRequestBudgetAnchor, type RequestBudgetAnchor } from '../model/requestBudget'
import { parseStructuredHandoff, renderStructuredHandoff } from './handoffState'
import { classifyLedgerRestore, durableCompactionPrefixLength } from './ledgerValidation'
import { type BuildConversationContextOptions } from './conversationContext'
import { buildActiveHistory, type ActiveTurnDraft } from './activeHistory'
import type { ChatMessage } from '../model/types'
import type { ToolDeliveryTarget } from '../../shared/session/types'
/**
 * SessionStore — 会话持久化管理
 *
 * 职责：
 * 1. 创建新会话，分配唯一 ID
 * 2. 保存会话元数据到 AppData/sessions/{sessionId}/session.json
 * 3. 以追加 JSONL 方式保存消息体到 AppData/sessions/{sessionId}/messages.jsonl
 * 4. 加载会话列表摘要（不含消息体，按 updatedAt 降序）
 * 5. 加载完整会话数据（含所有消息，用于历史回放）
 * 6. 删除会话及其所有关联数据
 * 7. 追加消息到会话
 *
 * 设计约束：
 * - 纯 TypeScript 模块，不依赖 Electron API，支持脱离 Electron 单测
 * - 调用方通过构造函数注入 appDataPath（在主进程中为 app.getPath('userData')）
 * - 会话消息以树形存储；激活路径由 currentLeafId + parentId 派生
 * - 消息体追加写，避免 session.json 整份重写造成的 Event Loop 阻塞与写放大
 */
import * as fs from 'fs'
import * as path from 'path'
import { createHash, randomUUID } from 'crypto'
import { isDeepStrictEqual } from 'util'
import type {
  SessionSummary,
  InternalSessionSummary,
  SessionData,
  SessionMetadata,
  SessionMessage,
  SessionMessageAppend,
  AppendMessageResult,
  CompactionLedger,
  LedgerEntry,
  LedgerTrigger,
  SessionTitleSource,
  CreateChildSessionCommand,
  CreateChildSessionResult,
  StateDoc,
  SubagentSessionData,
  TouchedFilesSnapshot,
  SessionToolAvailabilityState,
  MemorySnapshotRecord,
  MemorySnapshotRedactor
} from './types'
import { isSameMessageOrigin, type MessageOrigin } from '../model/types'
import {
  SESSION_DATA_FILE,
  SESSION_BACKUP_FILE,
  SESSION_MESSAGES_FILE,
  SESSION_CONTEXT_SNAPSHOT_FILE,
  CONTEXT_SNAPSHOT_VERSION,
  decodeSessionControlIntent,
  extractTextFromSerializableContent,
  generateSessionTitleFromText,
  type SessionControlIntent
} from './types'
import { SESSION_PLACEHOLDER_TITLE } from '../../shared/session/title'
import type { Mode, PermissionMode, RuntimeInputBlock } from '../../shared/session'
import { assertSessionModeMutable, parseStrictMode } from '../../shared/session/mode'
import type { ActiveModelRef, ReasoningEffort } from '../../shared/config/llmRegistry'
import type { TodoItem } from '../../shared/todo/types'
import {
  CURRENT_SESSION_SCHEMA_VERSION,
  migrateSessionFile,
  migrateSessionData,
  type SessionMigrationIo
} from './migrations'
import { SessionFileError } from './sessionFileError'
import { decodeSessionMessageLine, inspectSessionMessages, readSessionHistory, requireReadableMessages } from './messageJsonl'
import type { SessionLoadError } from '../../shared/session/loadError'
import {
  computeActivePath,
  computeMessageCount,
  resolveCurrentLeafId,
  ensureMessageParentChain,
  attachBranchMeta,
  getSessionActiveMessages
} from './tree'
import { atomicWriteFileSync } from '../storage/atomicFile'
import { metricSessionAppend } from '../../shared/diagnostics/metrics'
import {
  buildMessageIndex,
  isIndexFresh,
  loadMessageIndex
} from './messageIndex'
import {
  appendMessagePatch as appendPatchEvent,
  applyMessagePatches,
  applyToolDeliveryToMessage,
  clearMessagePatches,
  readMessagePatches,
  SESSION_MESSAGE_PATCHES_FILE,
  type MessagePatchEvent
} from './messagePatches'
import {
  normalizeMessageToBlocksSource,
  serializeMessageForDisk
} from './messageProjection'
import { ensureSessionIndexFresh, closeSessionIndex } from './SessionIndexHost'
import type { SessionIndexEntryRow } from './SessionIndexDb'
import type { ActivePlanRef } from '../plans'
import { decodeMemorySnapshot, getSessionMemorySnapshotSummary } from './memorySnapshot'
import { isPlanRelativePath } from '../plans'

/** 会话 ID 格式：sess_ + UUID，仅允许安全文件名字符 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/

const MAX_SPAWN_KEY_LENGTH = 8_192

/** 打开会话时的展示页：尾页消息 + 激活路径总数，不把任务文案写入元数据 */
export interface SessionDisplayLoad {
  session: SessionData
  hasMore: boolean
  subagentTask?: string
}

/** 加载失败的原因归类；迁移入口以外抛出的错误按读写失败处理 */
function toSessionLoadError(error: unknown): SessionLoadError {
  return {
    category: error instanceof SessionFileError ? error.category : 'io-error',
    message: error instanceof Error ? error.message : String(error)
  }
}

export function deriveChildSessionId(spawnKey: string): string {
  const normalized = spawnKey.trim()
  if (!normalized || normalized.length > MAX_SPAWN_KEY_LENGTH) {
    throw new Error('[SessionStore] spawnKey 必须为非空且不超过 8192 字符')
  }
  const digest = createHash('sha256').update(normalized, 'utf8').digest('hex')
  return `sess_sub_${digest.slice(0, 32)}`
}

function deriveInitialChildMessageId(childSessionId: string): string {
  const digest = createHash('sha256').update(`initial-task\0${childSessionId}`, 'utf8').digest('hex')
  return `msg_sub_user_${digest.slice(0, 32)}`
}

const LEDGER_TRIGGERS = ['threshold', 'mid-turn', 'overflow', 'idle', 'manual'] as const

function parseMessageOrigin(value: unknown): MessageOrigin | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as { messageId?: unknown; step?: unknown; runtimeInputId?: unknown }
  if (
    typeof candidate.messageId !== 'string'
    || candidate.messageId.length === 0
    || !Number.isInteger(candidate.step)
    || (candidate.step as number) < 0
  ) {
    return null
  }
  if (candidate.runtimeInputId !== undefined &&
      (typeof candidate.runtimeInputId !== 'string' || candidate.runtimeInputId.length === 0)) return null
  return {
    messageId: candidate.messageId,
    step: candidate.step as number,
    ...(candidate.runtimeInputId ? { runtimeInputId: candidate.runtimeInputId } : {})
  }
}

function parseTouchedFilesSnapshot(value: unknown): TouchedFilesSnapshot | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as { paths?: unknown; omittedCount?: unknown }
  if (
    !Array.isArray(candidate.paths)
    || !candidate.paths.every(path => typeof path === 'string' && path.length > 0)
    || !Number.isInteger(candidate.omittedCount)
    || (candidate.omittedCount as number) < 0
  ) {
    return null
  }
  return {
    paths: candidate.paths as string[],
    omittedCount: candidate.omittedCount as number
  }
}

function parseStateDoc(value: unknown): StateDoc | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as {
    text?: unknown
    coversThrough?: unknown
    taskVerbatim?: unknown
    realityLine?: unknown
    revision?: unknown
    handoff?: unknown
    validation?: unknown
  }
  const coversThrough = parseMessageOrigin(candidate.coversThrough)
  if (candidate.validation !== undefined && candidate.validation !== 'verified' && candidate.validation !== 'legacy-unverified') return null
  const handoff = candidate.handoff === undefined ? undefined : parseStructuredHandoff(candidate.handoff)
  if (handoff === null || (candidate.validation === 'verified' && !handoff) ||
    (handoff && (candidate.validation !== 'verified' || candidate.text !== renderStructuredHandoff(handoff)))) return null
  let taskVerbatim: StateDoc['taskVerbatim']
  if (candidate.taskVerbatim === null) {
    taskVerbatim = null
  } else {
    if (
      typeof candidate.taskVerbatim !== 'object'
      || Array.isArray(candidate.taskVerbatim)
    ) {
      return null
    }
    const task = candidate.taskVerbatim as { text?: unknown; origin?: unknown }
    const origin = parseMessageOrigin(task.origin)
    if (typeof task.text !== 'string' || !origin) return null
    taskVerbatim = { text: task.text, origin }
  }
  if (
    typeof candidate.text !== 'string'
    || !coversThrough
    || typeof candidate.realityLine !== 'string'
    || !Number.isInteger(candidate.revision)
    || (candidate.revision as number) < 1
  ) {
    return null
  }
  return {
    validation: handoff ? 'verified' : 'legacy-unverified',
    ...(handoff ? { handoff } : {}),
    text: candidate.text,
    coversThrough,
    taskVerbatim,
    realityLine: candidate.realityLine,
    revision: candidate.revision as number
  }
}

function parseLedgerEntry(value: unknown): LedgerEntry | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as {
    id?: unknown
    shadows?: unknown
    stub?: unknown
    touchedFiles?: unknown
    trigger?: unknown
    createdAt?: unknown
  }
  if (candidate.shadows === null || typeof candidate.shadows !== 'object' || Array.isArray(candidate.shadows)) {
    return null
  }
  const shadows = candidate.shadows as { from?: unknown; to?: unknown }
  const from = parseMessageOrigin(shadows.from)
  const to = parseMessageOrigin(shadows.to)
  const touchedFiles = parseTouchedFilesSnapshot(candidate.touchedFiles)
  if (
    typeof candidate.id !== 'string'
    || !/^c[1-9]\d*$/.test(candidate.id)
    || !from
    || !to
    || typeof candidate.stub !== 'string'
    || !touchedFiles
    || !LEDGER_TRIGGERS.includes(candidate.trigger as LedgerTrigger)
    || typeof candidate.createdAt !== 'number'
    || !Number.isFinite(candidate.createdAt)
    || candidate.createdAt < 0
  ) {
    return null
  }
  return {
    id: candidate.id,
    shadows: { from, to },
    stub: candidate.stub,
    touchedFiles,
    trigger: candidate.trigger as LedgerTrigger,
    createdAt: candidate.createdAt
  }
}

function migrateTouchedFiles(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  const paths: string[] = []
  let omittedCount = 0
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || !item) return null
    if (item.startsWith('…另 ')) {
      const match = /^…另 ([1-9]\d*) 个文件$/.exec(item)
      if (!match || index !== value.length - 1 || !Number.isSafeInteger(Number(match[1]))) return null
      omittedCount = Number(match[1])
    } else paths.push(item)
  }
  return { paths, omittedCount }
}

function parseCompactionLedger(value: unknown): CompactionLedger | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as {
    version?: unknown
    entries?: unknown
    state?: unknown
    tailFrom?: unknown
    updatedAt?: unknown
    revision?: unknown
    budgetAnchor?: unknown
    activatedToolDisclosure?: unknown
  }
  if ((candidate.version !== 2 && candidate.version !== 3 && candidate.version !== CONTEXT_SNAPSHOT_VERSION) || !Array.isArray(candidate.entries)) return null

  const entries: LedgerEntry[] = []
  for (const [index, rawEntry] of candidate.entries.entries()) {
    const migratedEntry = candidate.version === 2 && rawEntry && typeof rawEntry === 'object' && Array.isArray(rawEntry.touchedFiles)
      ? { ...rawEntry, touchedFiles: migrateTouchedFiles(rawEntry.touchedFiles) }
      : rawEntry
    const entry = parseLedgerEntry(migratedEntry)
    if (!entry || entry.id !== `c${index + 1}`) return null
    entries.push(entry)
  }

  const state = candidate.state === null ? null : parseStateDoc(candidate.state)
  if (candidate.state !== null && !state) return null
  const tailFrom = candidate.tailFrom === null ? null : parseMessageOrigin(candidate.tailFrom)
  if (candidate.tailFrom !== null && !tailFrom) return null
  if (entries.length === 0) {
    if (state !== null || tailFrom !== null) return null
  } else {
    if (!state || state.revision !== entries.length) return null
    const lastCovered = entries[entries.length - 1]!.shadows.to
    if (
      state.coversThrough.messageId !== lastCovered.messageId
      || state.coversThrough.step !== lastCovered.step
    ) {
      return null
    }
  }
  if (
    typeof candidate.updatedAt !== 'number'
    || !Number.isFinite(candidate.updatedAt)
    || candidate.updatedAt < 0
  ) {
    return null
  }
  const revision = candidate.version === 2 ? 0 : candidate.revision ?? 0
  if (!Number.isSafeInteger(revision) || Number(revision) < 0) return null
  const budgetAnchor = candidate.budgetAnchor === undefined ? undefined : parseRequestBudgetAnchor(candidate.budgetAnchor)
  if (budgetAnchor === null || (budgetAnchor && budgetAnchor.revision !== revision)) return null
  const activatedToolDisclosure =
    typeof candidate.activatedToolDisclosure === 'string' && candidate.activatedToolDisclosure.trim()
      ? candidate.activatedToolDisclosure
      : undefined
  return {
    version: CONTEXT_SNAPSHOT_VERSION,
    entries,
    state,
    tailFrom,
    updatedAt: candidate.updatedAt,
    revision: Number(revision),
    ...(budgetAnchor ? { budgetAnchor } : {}),
    ...(activatedToolDisclosure ? { activatedToolDisclosure } : {})
  }

}

type ContextSnapshotRead =
  | { kind: 'available'; ledger: CompactionLedger }
  | { kind: 'corrupt'; bytes: Buffer }
  | { kind: 'missing' | 'newer-version' | 'read-failed' }

function readContextSnapshot(file: string): ContextSnapshotRead {
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(file)
  } catch (error) {
    return { kind: error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'missing' : 'read-failed' }
  }
  let parsed: unknown
  try { parsed = JSON.parse(bytes.toString('utf8')) } catch { return { kind: 'corrupt', bytes } }
  if (parsed && typeof parsed === 'object' && 'version' in parsed &&
      typeof parsed.version === 'number' && parsed.version > CONTEXT_SNAPSHOT_VERSION) {
    return { kind: 'newer-version' }
  }
  const ledger = parseCompactionLedger(parsed)
  return ledger ? { kind: 'available', ledger } : { kind: 'corrupt', bytes }
}

/** 冻结目标集合等价：顺序敏感的逐项比较（目标以提交时顺序冻结）。 */
function sameFrozenTargets(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

interface FileStamp {
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly size: number
}

interface CachedSessionEntry {
  readonly metaPath: string
  readonly jsonlPath: string
  readonly metaStamp: FileStamp
  readonly metaHash: string
  readonly jsonlStamp: FileStamp | null
  readonly metadata: SessionData
  readonly summary: InternalSessionSummary | null
}

/**
 * 测试探针：把 stat 戳视为始终命中。
 * Windows 上同尺寸改写可能不更新时间戳，单测用它稳定复现那条路径。
 */
let metadataStampAlwaysMatchesForTests = false

export function __setMetadataStampAlwaysMatchesForTests(value: boolean): void {
  metadataStampAlwaysMatchesForTests = value
}

function readFileStamp(filePath: string): FileStamp | null {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false })
  if (!stat || !stat.isFile()) return null
  return { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size }
}

function matchesFileStamp(filePath: string, expected: FileStamp | null): boolean {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false })
  if (!stat || !stat.isFile()) return expected === null
  if (!expected) return false
  if (metadataStampAlwaysMatchesForTests) return true
  return stat.mtimeMs === expected.mtimeMs && stat.ctimeMs === expected.ctimeMs && stat.size === expected.size
}

function hashMetadataContent(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

/** 内容身份核对。不计入解析读盘计数：热路径只靠它确认字节没变，不解析、不迁移。 */
function hashMetadataFile(filePath: string): string | null {
  try {
    return hashMetadataContent(fs.readFileSync(filePath))
  } catch {
    return null
  }
}

/**
 * stat 戳相同还不够：Windows 对同尺寸改写可能不更新时间戳。
 * 戳命中后再核对内容，缓存才代表当前 session.json。
 */
function metadataCacheIsCurrent(cached: CachedSessionEntry, filePath: string): boolean {
  if (!matchesFileStamp(filePath, cached.metaStamp)) return false
  const hash = hashMetadataFile(filePath)
  return hash !== null && hash === cached.metaHash
}

export class SessionStore {
  private readonly sessionsDir: string
  private readonly drafts = new Map<string, SessionData>()
  /** 会话元数据与列表摘要索引：由 SessionStore 统一写入与失效。外部修改先看 stat 戳，戳相同再核对内容。 */
  private readonly summaryCache = new Map<string, CachedSessionEntry>()
  // 写盘失败的意图仅用于维持本进程冻结；重试仍须真正提交，不能作为持久回执。
  private readonly unpersistedControlIntents = new Map<string, SessionControlIntent>()

  constructor(appDataPath: string) {
    this.sessionsDir = path.join(appDataPath, 'sessions')
  }

  private createMigrationIo(sessionId: string): SessionMigrationIo {
    return {
      readFile: filePath => {
        __metadataDiskReads += 1
        return fs.readFileSync(filePath, 'utf8')
      },
      atomicWrite: (filePath, content) => {
        atomicWriteFileSync(filePath, content, 'utf8')
        this.summaryCache.delete(sessionId)
      },
      copyFile: (source, destination) => {
        const content = fs.readFileSync(source)
        fs.writeFileSync(destination, content, { flag: 'wx' })
      }
    }
  }

  private migrateSessionFileManaged(sessionId: string): SessionData | null {
    return migrateSessionFile(this.sessionsDir, sessionId, this.createMigrationIo(sessionId))
  }

  private buildInternalSummary(data: SessionData, messageCount: number): InternalSessionSummary {
    const baseSummary = {
      id: data.id,
      workspaceRoot: data.workspaceRoot,
      mode: data.mode,
      permissionMode: data.permissionMode,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
      messageCount,
      title: data.title,
      titleSource: data.titleSource,
      ...(data.pinned ? { pinned: true } : {}),
      ...(data.memoryOptOut !== undefined ? { memoryOptOut: data.memoryOptOut } : {}),
      ...(data.memorySnapshot ? { memorySnapshot: getSessionMemorySnapshotSummary(data) } : {}),
      ...(data.reasoningEffortOverride
        ? { reasoningEffortOverride: data.reasoningEffortOverride }
        : {}),
      ...(data.modelOverride ? { modelOverride: data.modelOverride } : {})
    }
    if (data.kind === 'subagent') {
      return {
        ...baseSummary,
        kind: 'subagent',
        subagent: {
          lineage: data.subagent.lineage,
          profile: {
            profileId: data.subagent.profile.profileId,
            name: data.subagent.profile.name,
            permissionCeiling: data.subagent.profile.permissionCeiling,
            ...(data.subagent.profile.model
              ? { model: data.subagent.profile.model }
              : {})
          },
          ...(data.subagent.header ? { header: data.subagent.header } : {}),
          ...(data.subagent.presentation ? { presentation: data.subagent.presentation } : {})
        }
      }
    }
    return { ...baseSummary, kind: 'primary' }
  }

  /**
   * 统一 session.json 原子写入口：负责落盘并同步刷新/失效内存摘要索引。
   */
  private writeMetadataAtomic(sessionId: string, session: SessionData, filePath?: string): void {
    const dir = this.resolveSessionDir(sessionId)
    const target = filePath ?? path.join(dir, SESSION_DATA_FILE)
    const payload = JSON.stringify(this.toMetadata(session), null, 2)
    atomicWriteFileSync(target, payload, 'utf8')
    this.replaceSummaryCache(sessionId, session, target, hashMetadataContent(payload))
  }

  /**
   * 用刚落盘的元数据覆盖摘要索引。metaHash 必须是这次写入的字节，不能沿用旧缓存。
   */
  private replaceSummaryCache(sessionId: string, session: SessionData, metaPath: string, metaHash: string): void {
    const metaStamp = readFileStamp(metaPath)
    if (!metaStamp) {
      this.summaryCache.delete(sessionId)
      return
    }
    const dir = this.resolveSessionDir(sessionId)
    const cleanMetadata: SessionData = { ...session, schemaVersion: CURRENT_SESSION_SCHEMA_VERSION, messages: [] }
    const jsonlPath = path.join(dir, SESSION_MESSAGES_FILE)
    const count = typeof cleanMetadata.messageCount === 'number' ? cleanMetadata.messageCount : null
    const jsonlStamp = readFileStamp(jsonlPath)
    // 消息数已明确且与磁盘状态一致时直接写通摘要索引；不一致留空交由下次列表自愈
    const summary = count !== null && (
      (count === 0 && (jsonlStamp === null || jsonlStamp.size === 0))
      || (count > 0 && jsonlStamp !== null && jsonlStamp.size > 0 && jsonlStamp.mtimeMs <= metaStamp.mtimeMs)
    )
      ? this.buildInternalSummary(cleanMetadata, count)
      : null
    this.summaryCache.set(sessionId, {
      metaPath,
      jsonlPath,
      metaStamp,
      metaHash,
      jsonlStamp,
      metadata: structuredClone(cleanMetadata),
      summary
    })
  }

  /**
   * 校验 sessionId 并解析会话目录绝对路径。
   * 所有公共方法拼路径必须经此入口，防止 ../../ 等畸形 ID 逃逸 sessions 目录。
   */
  private resolveSessionDir(sessionId: string): string {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      throw new Error(`[SessionStore] 非法 sessionId: ${sessionId}`)
    }
    const resolvedDir = path.resolve(this.sessionsDir, sessionId)
    const normalizedSessions = path.resolve(this.sessionsDir)
    if (
      resolvedDir !== normalizedSessions &&
      !resolvedDir.startsWith(normalizedSessions + path.sep)
    ) {
      throw new Error(`[SessionStore] sessionId 路径越界: ${sessionId}`)
    }
    return resolvedDir
  }

  /** 创建新会话，返回完整会话数据 */
  create(
    workspaceRoot: string,
    mode: Mode = 'default',
    options: {
      readonly deferPersistence?: boolean
      readonly codeIndexEnabled?: boolean
      readonly permissionMode?: PermissionMode
      /** 新会话的模型覆盖；缺省跟随注册表全局最近选择 */
      readonly modelOverride?: ActiveModelRef
      /** 新会话的思考强度覆盖；缺省跟随模型默认 */
      readonly reasoningEffortOverride?: ReasoningEffort
    } = {}
  ): SessionData {
    // IPC 传入的 mode 属外部输入：落盘前严格校验，非法值不让会话带着坏 mode 不可读
    const resolvedMode = parseStrictMode(mode)
    const now = Date.now()
    const session: SessionData = {
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
      kind: 'primary',
      id: `sess_${randomUUID()}`,
      workspaceRoot,
      mode: resolvedMode,
      permissionMode: options.permissionMode ?? 'request_approval',
      messages: [],
      currentLeafId: null,
      createdAt: now,
      updatedAt: now,
      title: SESSION_PLACEHOLDER_TITLE,
      titleSource: 'placeholder',
      messageCount: 0,
      codeIndexEnabled: options.codeIndexEnabled === true,
      ...(options.modelOverride ? { modelOverride: options.modelOverride } : {}),
      ...(options.reasoningEffortOverride
        ? { reasoningEffortOverride: options.reasoningEffortOverride }
        : {})
    }

    if (options.deferPersistence) this.drafts.set(session.id, structuredClone(session))
    else this.save(session)
    return session
  }

  isDraft(sessionId: string): boolean {
    return this.drafts.has(sessionId)
  }

  listDrafts(): SessionData[] {
    return [...this.drafts.values()].map(draft => structuredClone(draft))
  }

  /** 应用退出时回收未提交草稿及其暂存附件，正式历史不受影响。 */
  discardDrafts(): void {
    for (const id of this.drafts.keys()) this.delete(id)
  }

  /**
   * 原子创建由 command.childSessionId 标识的 Child Session；身份由派遣方决定，
   * 这里只做存在性校验与原子发布。完整目录先写入同级临时目录，再以 rename 发布；
   * 并发输家只读取并校验既有事实。
   */
  createChildIfAbsent(command: CreateChildSessionCommand): CreateChildSessionResult {
    const childSessionId = command.childSessionId
    const existing = this.load(childSessionId)
    if (existing) {
      return this.matchExistingChild(existing, command)
    }

    const now = Date.now()
    const initialMessage = normalizeMessageToBlocksSource({
      id: deriveInitialChildMessageId(childSessionId),
      parentId: null,
      role: 'user',
      content: command.task,
      timestamp: now
    })
    const session: SubagentSessionData = {
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
      kind: 'subagent',
      subagent: command.subagent,
      id: childSessionId,
      workspaceRoot: command.workspaceRoot,
      mode: command.mode,
      permissionMode: command.permissionMode,
      messages: [initialMessage],
      currentLeafId: initialMessage.id,
      createdAt: now,
      updatedAt: now,
      title: command.subagent.presentation?.title ?? generateSessionTitleFromText(command.task),
      titleSource: 'generated',
      messageCount: 1,
      codeIndexEnabled: command.codeIndexEnabled === true
    }

    fs.mkdirSync(this.sessionsDir, { recursive: true })
    const finalDir = this.resolveSessionDir(childSessionId)
    const tempRoot = path.join(this.sessionsDir, '.child-creates')
    fs.mkdirSync(tempRoot, { recursive: true })
    const tempDir = path.join(
      tempRoot,
      `${childSessionId}-${randomUUID()}`
    )
    fs.mkdirSync(tempDir)

    try {
      atomicWriteFileSync(
        path.join(tempDir, SESSION_DATA_FILE),
        JSON.stringify(this.toMetadata(session), null, 2),
        'utf8'
      )
      writeMessagesJsonl(tempDir, session.messages)

      try {
        fs.renameSync(tempDir, finalDir)
        this.summaryCache.delete(childSessionId)
        return { session, created: true, userMessageId: initialMessage.id }
      } catch (err) {
        if (!fs.existsSync(finalDir)) throw err
        const raced = this.load(childSessionId)
        if (!raced) {
          throw new Error(`[SessionStore] Child Session 并发创建后无法加载: ${childSessionId}`)
        }
        return this.matchExistingChild(raced, command)
      }
    } finally {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    }
  }

  private matchExistingChild(
    existing: SessionData,
    command: CreateChildSessionCommand
  ): CreateChildSessionResult {
    if (existing.kind !== 'subagent') {
      throw new Error(`[SessionStore] spawnKey 冲突：${existing.id} 不是 Child Session`)
    }
    if (!isDeepStrictEqual(existing.subagent, command.subagent)) {
      throw new Error(`[SessionStore] spawnKey 冲突：${existing.id} 的 subagent metadata 不匹配`)
    }
    if (
      existing.workspaceRoot !== command.workspaceRoot ||
      existing.mode !== command.mode ||
      existing.permissionMode !== command.permissionMode
    ) {
      throw new Error(`[SessionStore] spawnKey 冲突：${existing.id} 的执行环境不匹配`)
    }
    const firstMessage = existing.messages[0]
    if (
      !firstMessage ||
      firstMessage.role !== 'user' ||
      extractTextFromSerializableContent(firstMessage.content) !== command.task
    ) {
      throw new Error(`[SessionStore] spawnKey 冲突：${existing.id} 的初始任务不匹配`)
    }
    return { session: existing, created: false, userMessageId: firstMessage.id }
  }

  /**
   * 保存会话数据到磁盘。
   *
   * - session.json 只含元数据（不含 messages），体积小、重写快
   * - messages.jsonl 按当前 session.messages 全量重写（用于截断回退、修改历史消息等场景）
   * - 正常追加消息应使用 appendMessage，避免全量重写
   * - 只改元数据（mode/todos）应使用 saveMetadata，避免碰 messages.jsonl
   */
  save(session: SessionData): void {
    if (this.drafts.has(session.id)) {
      if (session.messages.length > 0) throw new Error('草稿消息必须通过追加入口提交')
      const draft = this.drafts.get(session.id)!
      const optOut = draft.memoryOptOut
      const next: SessionData = { ...session, ...(optOut !== undefined ? { memoryOptOut: optOut } : {}) }
      this.applyAuthoritativeMemorySnapshot(next, session, draft, false)
      this.drafts.set(session.id, structuredClone(next))
      return
    }
    const messages = ensureMessageParentChain(session.messages).map(normalizeMessageToBlocksSource)
    const currentLeafId = resolveCurrentLeafId(messages, session.currentLeafId)
    const messageCount = computeMessageCount(messages, currentLeafId)
    const normalized: SessionData = { ...session, messages, currentLeafId, messageCount }
    this.saveMetadata(normalized)
    const dir = this.resolveSessionDir(session.id)
    writeMessagesJsonl(dir, messages)
    clearMessagePatches(dir)
    try {
      const jsonlPath = path.join(dir, SESSION_MESSAGES_FILE)
      const fileSize = fs.existsSync(jsonlPath) ? fs.statSync(jsonlPath).size : 0
      const sqlite = ensureSessionIndexFresh(dir, fileSize, currentLeafId)
      sqlite.rebuildFromMessagesJsonl(dir)
    } catch {
      // 索引写失败不阻断 save
    }
  }

  /** 中断草稿补回原用户消息之后；后续追问接回该记录，已有回答分支保持独立。 */
  recoverAssistantMessage(sessionId: string, message: SessionMessageAppend & { role: 'assistant' }, anchorId: string, continuing = false): void {
    const session = this.load(sessionId)
    if (!session) throw new Error(`会话 ${sessionId} 不存在`)
    const parentIndex = session.messages.findIndex(m => m.id === anchorId && (continuing || m.role === 'user'))
    if (parentIndex < 0) throw new Error('中断记录缺少原始用户消息，保留草稿等待恢复')
    const existing = session.messages.find(m => m.id === message.id)
    if (existing && (existing.role !== 'assistant' || existing.parentId !== anchorId)) {
      throw new Error('中断记录身份与已有消息冲突')
    }
    if (!existing && session.currentLeafId === anchorId) {
      const result = this.appendMessageFast(sessionId, message)
      if (!result.ok) throw new Error(`中断记录归档失败: ${result.error}`)
      return
    }
    if (!existing) {
      session.messages.splice(parentIndex + 1, 0, normalizeMessageToBlocksSource({ ...message, parentId: anchorId }))
      if (!continuing) {
        session.messages = session.messages.map(m =>
          m.role === 'user' && m.parentId === anchorId ? { ...m, parentId: message.id } : m
        )
      }
    }
    if (session.currentLeafId === anchorId) session.currentLeafId = message.id
    const dir = this.resolveSessionDir(sessionId)
    // 先原子提交消息图，再更新派生元数据；任一步失败都可用原草稿幂等重试。
    if (!existing) {
      const backupDir = path.join(dir, 'recovery', createHash('sha256').update(message.id).digest('hex').slice(0, 16))
      fs.mkdirSync(backupDir, { recursive: true })
      for (const file of [SESSION_MESSAGES_FILE, SESSION_DATA_FILE, SESSION_MESSAGE_PATCHES_FILE]) {
        const backup = path.join(backupDir, file)
        const original = path.join(dir, file)
        if (fs.existsSync(original) && !fs.existsSync(backup)) fs.copyFileSync(original, backup, fs.constants.COPYFILE_EXCL)
      }
      writeMessagesJsonl(dir, session.messages.map(serializeMessageForDisk))
      clearMessagePatches(dir)
      closeSessionIndex(dir)
    }
    this.saveMetadata(session, { recomputeMessageCount: true })
  }

  /**
   * 快照在首次捕获后冻结，只有遗忘能改写：非遗忘路径写回一律采用权威快照
   * （磁盘 session.json 或 draft 现存值），运行中 turn 持有的旧对象不能把已遗忘内容写回。
   */
  private applyAuthoritativeMemorySnapshot(
    next: SessionData,
    incoming: SessionData,
    authoritative: { memorySnapshot?: MemorySnapshotRecord; frozenSystemPrompt?: string },
    allowRewrite: boolean
  ): void {
    if (allowRewrite || !authoritative.memorySnapshot) return
    next.memorySnapshot = authoritative.memorySnapshot
    if (authoritative.memorySnapshot.text !== incoming.memorySnapshot?.text) {
      if (authoritative.frozenSystemPrompt === undefined) delete next.frozenSystemPrompt
      else next.frozenSystemPrompt = authoritative.frozenSystemPrompt
    }
  }

  /**
   * 只写 session.json 元数据，不碰 messages.jsonl。
   *
   * @param options.recomputeMessageCount 为 true 时按 session.messages + currentLeafId 重算 messageCount
   *   （分叉 setCurrentLeaf 等只改元数据、激活路径长度变化时必须开启）。
   */
  private saveMetadata(
    session: SessionData,
    options?: { recomputeMessageCount?: boolean; memoryOptOut?: boolean; allowMemorySnapshotRewrite?: boolean }
  ): void {
    const draft = this.drafts.get(session.id)
    if (draft) {
      const next: SessionData = { ...session, messages: draft.messages,
        memoryOptOut: options?.memoryOptOut ?? draft.memoryOptOut ?? session.memoryOptOut }
      this.applyAuthoritativeMemorySnapshot(next, session, draft, options?.allowMemorySnapshotRewrite === true)
      this.drafts.set(session.id, structuredClone(next))
      return
    }
    const dir = this.resolveSessionDir(session.id)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }

    const messageCount = this.resolveMessageCountForMetadata(session, options?.recomputeMessageCount === true)

    const filePath = path.join(dir, SESSION_DATA_FILE)
    const current: unknown = this.readMetadataRawOrCached(session.id, filePath)
    const savedOptOut = current && typeof current === 'object' && 'memoryOptOut' in current && typeof current.memoryOptOut === 'boolean' ? current.memoryOptOut : undefined
    // 磁盘快照解码失败时保持现状，不因遗忘守卫阻断正常保存
    let authoritative: { memorySnapshot?: MemorySnapshotRecord; frozenSystemPrompt?: string } = {}
    try {
      if (current && typeof current === 'object') {
        const disk = current as { memorySnapshot?: unknown; frozenSystemPrompt?: unknown }
        authoritative = {
          memorySnapshot: decodeMemorySnapshot(disk.memorySnapshot),
          frozenSystemPrompt: typeof disk.frozenSystemPrompt === 'string' ? disk.frozenSystemPrompt : undefined
        }
      }
    } catch { authoritative = {} }
    // A late turn save cannot overwrite a newer user privacy choice.
    const toWrite: SessionData = { ...session, messageCount, memoryOptOut: options?.memoryOptOut ?? savedOptOut ?? session.memoryOptOut }
    this.applyAuthoritativeMemorySnapshot(toWrite, session, authoritative, options?.allowMemorySnapshotRewrite === true)

    this.writeMetadataAtomic(session.id, toWrite, filePath)
  }

  private readMetadataRawOrCached(sessionId: string, filePath: string): unknown {
    const cached = this.summaryCache.get(sessionId)
    if (cached && metadataCacheIsCurrent(cached, filePath)) {
      return cached.metadata
    }
    if (!fs.existsSync(filePath)) return undefined
    __metadataDiskReads += 1
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  }

  /**
   * 打开会话用的展示页：元数据 + 激活路径尾页（含分叉元信息）。
   * 走与 load() 相同的迁移入口，但不读完整 messages.jsonl；索引失败时回退全量 load 再裁尾。
   * messageCount 为激活路径总数，不是尾页 length。
   * 返回 null 仅表示会话不存在；读得出来但加载失败时返回带原因的 loadError。
   */
  loadForDisplay(
    sessionId: string,
    options: { tailLimit: number }
  ): SessionDisplayLoad | { loadError: SessionLoadError } | null {
    if (this.drafts.has(sessionId)) return { session: this.load(sessionId)!, hasMore: false }
    let sessionDir: string
    try {
      sessionDir = this.resolveSessionDir(sessionId)
    } catch {
      return null
    }
    const tailLimit = options.tailLimit
    try {
      const metadata = this.migrateSessionFileManaged(sessionId)
      if (!metadata) return null

      try {
        const viaIndex = this.loadMessagesPageViaIndex(sessionDir, metadata, { limit: tailLimit })
        if (viaIndex) {
          const session: SessionData = {
            ...metadata,
            messages: viaIndex.messages,
            currentLeafId: metadata.currentLeafId ?? null,
            messageCount: viaIndex.totalCount
          }
          return {
            session,
            hasMore: viaIndex.hasMore,
            ...(session.kind === 'subagent'
              ? {
                  subagentTask: this.resolveSubagentTaskText(
                    sessionDir,
                    session,
                    viaIndex.messages,
                    viaIndex.hasMore
                  )
                }
              : {})
          }
        }
      } catch (err) {
        console.warn(
          `[SessionStore] 展示页索引读取失败，回退全量 load session=${sessionId}:`,
          err
        )
      }

      return this.loadForDisplayViaFullRead(sessionDir, metadata, tailLimit)
    } catch (err) {
      console.error(`[SessionStore] 加载会话展示页 ${sessionId} 失败:`, err)
      return { loadError: toSessionLoadError(err) }
    }
  }

  /**
   * 返回当前激活分支上的全部消息 ID 集合。
   * 优先直接查 SQLite 派生索引，避免为 RUN_GET_SNAPSHOT 等热路径整份反序列化 messages.jsonl。
   */
  listActiveMessageIds(sessionId: string): Set<string> | null {
    const draft = this.drafts.get(sessionId)
    if (draft) {
      return new Set(getSessionActiveMessages(draft).map(message => message.id))
    }
    let sessionDir: string
    try {
      sessionDir = this.resolveSessionDir(sessionId)
    } catch {
      return null
    }
    const metadata = this.migrateSessionFileManaged(sessionId)
    if (!metadata) return null
    try {
      const jsonlPath = path.join(sessionDir, SESSION_MESSAGES_FILE)
      const fileSize = fs.existsSync(jsonlPath) ? fs.statSync(jsonlPath).size : 0
      const leafId = metadata.currentLeafId ?? null
      const sqlite = ensureSessionIndexFresh(sessionDir, fileSize, leafId)
      if (sqlite.isFresh(fileSize)) {
        const activeCount = sqlite.activeCount()
        if (activeCount > 0 || (metadata.messageCount ?? 0) === 0) {
          const rows = sqlite.queryActivePathRange(0, activeCount)
          return new Set(rows.map(row => row.messageId))
        }
      }
    } catch {
      // 索引异常时回退全量读取
    }
    const loaded = this.load(sessionId)
    if (!loaded) return null
    return new Set(getSessionActiveMessages(loaded).map(message => message.id))
  }

  /**
   * 只读 session.json 元数据（走迁移入口，不读 messages.jsonl）。
   * 返回体 messages 为空，供切换/启动读取模式、思考强度与白名单前缀。
   */
  loadMetadata(sessionId: string): SessionData | null {
    const draft = this.drafts.get(sessionId)
    if (draft) return structuredClone({ ...draft, messages: [] })
    try {
      const dir = this.resolveSessionDir(sessionId)
      const filePath = path.join(dir, SESSION_DATA_FILE)
      const cached = this.summaryCache.get(sessionId)
      if (cached && metadataCacheIsCurrent(cached, filePath)) {
        return structuredClone({ ...cached.metadata, messages: [] })
      }
      const metaStamp = readFileStamp(filePath)
      if (!metaStamp) {
        this.summaryCache.delete(sessionId)
        return null
      }
      const migrated = this.migrateSessionFileManaged(sessionId)
      const metadata = migrated
        ?? ((__metadataDiskReads += 1), migrateSessionData(JSON.parse(fs.readFileSync(filePath, 'utf8'))) as SessionData)
      const freshStamp = readFileStamp(filePath) ?? metaStamp
      const cleanMetadata: SessionData = { ...metadata, messages: [] }
      const metaHash = hashMetadataFile(filePath)
      if (metaHash) {
        this.summaryCache.set(sessionId, {
          metaPath: filePath,
          jsonlPath: path.join(dir, SESSION_MESSAGES_FILE),
          metaStamp: freshStamp,
          metaHash,
          jsonlStamp: null,
          metadata: structuredClone(cleanMetadata),
          summary: null
        })
      } else {
        this.summaryCache.delete(sessionId)
      }
      return cleanMetadata
    } catch (err) {
      this.summaryCache.delete(sessionId)
      console.error(`[SessionStore] 加载会话元数据 ${sessionId} 失败:`, err)
      return null
    }
  }

  /**
   * 加载完整会话数据，不存在时返回 null。
   * 旧版本会话首次加载时自动迁移到 CURRENT_SESSION_SCHEMA_VERSION（带备份），
   * 迁移失败返回 null（与"文件损坏静默跳过"行为一致），避免阻塞 UI。
   */
  load(sessionId: string): SessionData | null {
    const draft = this.drafts.get(sessionId)
    if (draft) return structuredClone(draft)
    let sessionDir: string
    try {
      sessionDir = this.resolveSessionDir(sessionId)
    } catch {
      return null
    }
    const filePath = path.join(sessionDir, SESSION_DATA_FILE)
    if (!fs.existsSync(filePath)) return null

    try {
      // 走迁移入口：迁移前自动备份，已是当前版本则零开销直读
      const migrated = this.migrateSessionFileManaged(sessionId)
      if (!migrated) {
        // 迁移函数返回 null 仅当文件不存在，这里已确认存在，兜底直接解析
        const content = fs.readFileSync(filePath, 'utf8')
        return this.loadFromMetadataAndJsonl(migrateSessionData(JSON.parse(content)), sessionId)
      }
      return this.loadFromMetadataAndJsonl(migrated, sessionId)
    } catch (err) {
      // 迁移失败：原文件已备份，记录错误后返回 null（与既有"损坏静默跳过"行为一致）
      console.error(`[SessionStore] 加载会话 ${sessionId} 失败:`, err)
      return null
    }
  }

  /**
   * 从 session.json 元数据 + messages.jsonl + patches 组装完整 SessionData。
   * 加载时按需把旧消息投影为 blocks 事实源（不强制写回磁盘）。
   */
  private loadFromMetadataAndJsonl(metadata: SessionData, sessionId: string): SessionData {
    const sessionDir = this.resolveSessionDir(sessionId)
    const rawMessages = readMessagesJsonl(sessionDir)
    const patched = applyMessagePatches(rawMessages, readMessagePatches(sessionDir))
    const messages = ensureMessageParentChain(patched).map(normalizeMessageToBlocksSource)
    const currentLeafId = resolveCurrentLeafId(messages, metadata.currentLeafId)
    // 后台确保索引与 jsonl 对齐（损坏时重建）
    this.ensureMessageIndex(sessionDir, currentLeafId)
    return {
      ...metadata,
      messages,
      currentLeafId
    }
  }

  /**
   * 确保派生索引与 jsonl 对齐。
   * 优先维护 SQLite；旧 entries.jsonl 仅作只读 fallback，不再写入。
   */
  private ensureMessageIndex(
    sessionDir: string,
    currentLeafId: string | null
  ): void {
    const jsonlPath = path.join(sessionDir, SESSION_MESSAGES_FILE)
    let fileSize = 0
    try {
      if (fs.existsSync(jsonlPath)) fileSize = fs.statSync(jsonlPath).size
    } catch {
      fileSize = 0
    }

    try {
      ensureSessionIndexFresh(sessionDir, fileSize, currentLeafId)
    } catch {
      // SQLite 失败不阻断加载
    }
  }

  /**
   * 将会话数据转换为只含元数据的结构（用于写入 session.json）。
   * messages 字段被排除，避免重复存储与大文件重写。
   */
  private toMetadata(session: SessionData): SessionMetadata {
    const { messages: _messages, ...metadata } = session
    return {
      ...metadata,
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION
    }
  }

  /** 加载跨进程安全的窄会话摘要。 */
  list(): SessionSummary[] {
    return this.listInternal().map((summary) => {
      if (summary.kind === 'primary') return summary
      // 内部摘要可携带 profile.model（供投影 join），对外列表保持窄形状
      const { model: _model, ...profileProjection } = summary.subagent.profile
      return {
        ...summary,
        subagent: {
          lineage: {
            parentSessionId: summary.subagent.lineage.parentSessionId,
            depth: summary.subagent.lineage.depth
          },
          profile: profileProjection
        }
      }
    })
  }

  /** Runtime/main 内部 join 使用；完整 run/spawn 身份不能直接发往 renderer。 */
  listInternal(): InternalSessionSummary[] {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(this.sessionsDir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.summaryCache.clear()
        return []
      }
      throw error
    }

    const summaries: InternalSessionSummary[] = []
    const presentIds = new Set<string>()

    for (const entry of entries) {
      if (!entry.isDirectory() || !SESSION_ID_PATTERN.test(entry.name)) continue
      const sessionId = entry.name
      presentIds.add(sessionId)

      try {
        const cached = this.summaryCache.get(sessionId)
        if (cached && metadataCacheIsCurrent(cached, cached.metaPath)) {
          if (cached.summary && matchesFileStamp(cached.jsonlPath, cached.jsonlStamp)) {
            summaries.push(cached.summary)
            continue
          }
          // 内容未变但尚无摘要或消息文件已变动：复用内存元数据重算计数，不重解析 session.json
          const messageCount = this.resolveMessageCountForList(sessionId, cached.metadata)
          const summary = this.buildInternalSummary(cached.metadata, messageCount)
          const freshMetaStamp = readFileStamp(cached.metaPath) ?? cached.metaStamp
          const freshMetaHash = hashMetadataFile(cached.metaPath)
          const freshJsonlStamp = readFileStamp(cached.jsonlPath)
          if (freshMetaHash) {
            this.summaryCache.set(sessionId, {
              metaPath: cached.metaPath,
              jsonlPath: cached.jsonlPath,
              metaStamp: freshMetaStamp,
              metaHash: freshMetaHash,
              jsonlStamp: freshJsonlStamp,
              metadata: structuredClone({ ...cached.metadata, messageCount, messages: [] }),
              summary
            })
          } else {
            this.summaryCache.delete(sessionId)
          }
          summaries.push(summary)
          continue
        }

        // 缓存未命中或 session.json 已在外部变更：走受管迁移与消息计数校验后刷新索引
        const data = this.migrateSessionFileManaged(sessionId)
        if (!data) {
          this.summaryCache.delete(sessionId)
          continue
        }
        const messageCount = this.resolveMessageCountForList(sessionId, data)
        const summary = this.buildInternalSummary(data, messageCount)
        const dir = path.join(this.sessionsDir, sessionId)
        const metaPath = path.join(dir, SESSION_DATA_FILE)
        const jsonlPath = path.join(dir, SESSION_MESSAGES_FILE)
        const freshMetaStamp = readFileStamp(metaPath)
        const freshMetaHash = hashMetadataFile(metaPath)
        if (freshMetaStamp && freshMetaHash) {
          const freshJsonlStamp = readFileStamp(jsonlPath)
          this.summaryCache.set(sessionId, {
            metaPath,
            jsonlPath,
            metaStamp: freshMetaStamp,
            metaHash: freshMetaHash,
            jsonlStamp: freshJsonlStamp,
            metadata: structuredClone({ ...data, messageCount, messages: [] }),
            summary
          })
        } else {
          this.summaryCache.delete(sessionId)
        }
        summaries.push(summary)
      } catch (error) {
        this.summaryCache.delete(sessionId)
        const unreadable = this.describeUnreadableSession(sessionId, error)
        if (unreadable) summaries.push(unreadable)
      }
    }

    // 清理已被外部删除目录的缓存项
    if (this.summaryCache.size > presentIds.size) {
      for (const cachedId of this.summaryCache.keys()) {
        if (!presentIds.has(cachedId)) this.summaryCache.delete(cachedId)
      }
    }

    // 按 updatedAt 降序排列，最近活跃的排在前面；updatedAt 相同时按 createdAt 降序兜底
    return summaries.sort((a, b) => {
      const byUpdated = b.updatedAt - a.updatedAt
      return byUpdated !== 0 ? byUpdated : b.createdAt - a.createdAt
    })
  }

  /** 从元数据或备份读取可展示的归属。 */
  private describeUnreadableSession(sessionId: string, error: unknown): InternalSessionSummary | null {
    const sessionDir = path.join(this.sessionsDir, sessionId)
    let raw: Record<string, unknown> | null = null
    for (const name of [SESSION_DATA_FILE, SESSION_BACKUP_FILE]) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(sessionDir, name), 'utf8')) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          raw = parsed as Record<string, unknown>
          if (typeof raw.workspaceRoot === 'string' && raw.workspaceRoot) break
        }
      } catch {
        // 换下一个来源
      }
    }
    if (raw?.kind === 'subagent') return null
    raw ??= {}
    const timestamp = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) ? value : 0
    let mode: Mode = 'default'
    try {
      mode = parseStrictMode(raw.mode)
    } catch {
      // 旧值非法时按默认姿态展示
    }
    const permissionMode = raw.permissionMode === 'auto' || raw.permissionMode === 'full_access'
      ? raw.permissionMode
      : 'request_approval'
    return {
      id: sessionId,
      kind: 'primary',
      workspaceRoot: typeof raw.workspaceRoot === 'string' ? raw.workspaceRoot : '',
      mode,
      permissionMode,
      createdAt: timestamp(raw.createdAt),
      updatedAt: timestamp(raw.updatedAt) || timestamp(raw.createdAt),
      messageCount: 0,
      title: typeof raw.title === 'string' && raw.title ? raw.title : `无法读取的会话（${sessionId}）`,
      loadError: toSessionLoadError(error).category
    }
  }

  /**
   * 删除会话及其关联的 checkpoint 数据。
   *
   * 生命周期不变量：删目录前必须释放本会话的 SessionIndex 连接
   * （better-sqlite3 + WAL 持有 messages-index.sqlite 句柄时，Windows 无法 unlink）。
   */
  delete(sessionId: string): boolean {
    const sessionDir = this.resolveSessionDir(sessionId)
    if (!fs.existsSync(sessionDir)) return this.drafts.delete(sessionId)

    closeSessionIndex(sessionDir)
    fs.rmSync(sessionDir, { recursive: true, force: true })
    this.drafts.delete(sessionId)
    this.summaryCache.delete(sessionId)
    return true
  }

  /**
   * 追加消息到会话（自动保存）。
   *
   * 热路径走 appendMessageFast：不扫全图，messageCount = previousActiveCount + 1。
   * 兼容旧调用方：仍返回完整 SessionData（内部按需 loadActivePath）。
   */
  appendMessage(sessionId: string, message: SessionMessageAppend): SessionData | null {
    const result = this.appendMessageFast(sessionId, message)
    if (!result.ok) return null
    const meta = result.meta
    // 兼容旧调用方：返回含激活路径消息的完整视图
    const active = this.loadActivePath(sessionId)
    if (!active) {
      return {
        ...meta,
        messages: []
      }
    }
    return active
  }

  /** 查询当前激活路径已接收的运行时输入；正式消息是接收凭据，不另建消重表。 */
  findRuntimeInputFact(
    sessionId: string,
    notificationId: string
  ): { messageId: string; input: RuntimeInputBlock } | null {
    if (!notificationId) return null
    const session = this.load(sessionId)
    if (!session) return null
    for (const message of getSessionActiveMessages(session)) {
      for (const block of message.blocks ?? []) {
        if (block.type === 'runtime_input' && block.inputKind === 'subagent_notification' && block.notificationId === notificationId) {
          return { messageId: message.id, input: structuredClone(block) }
        }
      }
    }
    return null
  }

  /**
   * 查询当前激活路径上是否有 task_wait 结果已显式消费某后台通知。
   * 仅扫 task_wait success ToolBlock 且 subagentNotificationIds 包含目标 ID；
   * 不扫旧分支，不另建索引，不从 result 文本反推。
   */
  findSubagentNotificationReceipt(
    sessionId: string,
    notificationId: string
  ): { messageId: string; toolCallId: string } | null {
    if (!notificationId) return null
    const session = this.load(sessionId)
    if (!session) return null
    for (const message of getSessionActiveMessages(session)) {
      for (const block of message.blocks ?? []) {
        if (block.type !== 'tool') continue
        if (block.toolName !== 'task_wait') continue
        if (block.status !== 'success') continue
        if (block.subagentNotificationIds?.includes(notificationId)) {
          return { messageId: message.id, toolCallId: block.toolCallId }
        }
      }
    }
    return null
  }

  /**
   * O(1) 热追加：写 jsonl 一行 + 更新小体积元数据 + 增量索引。
   * 不扫全图、不全量重读 messages.jsonl。
   *
   * 返回明确结果：appended / already_exists / failed。
   * messageId 唯一：重复 finalize 不得再追加 JSONL。
   */
  appendMessageFast(
    sessionId: string,
    message: SessionMessageAppend,
    branch?: { parentId: string | null; activeCount: number }
  ): AppendMessageResult {
    const draft = this.drafts.get(sessionId)
    if (draft) return this.commitDraft(draft, message)
    let dir: string
    try {
      dir = this.resolveSessionDir(sessionId)
    } catch (err) {
      return {
        ok: false,
        status: 'failed',
        error: err instanceof Error ? err.message : 'invalid sessionId'
      }
    }
    const sessionFile = path.join(dir, SESSION_DATA_FILE)
    if (!fs.existsSync(sessionFile)) {
      return { ok: false, status: 'failed', error: 'session not found' }
    }

    try {
      const metadata = this.migrateSessionFileManaged(sessionId)
      const base = metadata ?? (migrateSessionData(JSON.parse(fs.readFileSync(sessionFile, 'utf8'))) as SessionData)
      return this.appendMessageFastToMetadata(base, sessionId, message, branch)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[SessionStore] 追加消息到会话 ${sessionId} 失败:`, err)
      return { ok: false, status: 'failed', error: msg }
    }
  }

  /** 第一条用户消息与元数据一起原子发布；失败保留原草稿供用户重试。 */
  private commitDraft(draft: SessionData, message: SessionMessageAppend): AppendMessageResult {
    if (message.role !== 'user') {
      return { ok: false, status: 'failed', error: '草稿只能由用户消息提交' }
    }
    const dir = this.resolveSessionDir(draft.id)
    try {
      const first = serializeMessageForDisk({ ...message, parentId: null } as SessionMessage)
      const committed: SessionData = {
        ...draft, messages: [first], currentLeafId: first.id, messageCount: 1, updatedAt: Date.now()
      }
      // 图片可先写入同一目录；元数据最后发布，历史读取只认 session.json。
      fs.mkdirSync(dir, { recursive: true })
      writeMessagesJsonl(dir, committed.messages)
      this.writeMetadataAtomic(draft.id, committed, path.join(dir, SESSION_DATA_FILE))
      this.drafts.delete(draft.id)
      const { messages: _messages, ...meta } = committed
      return { ok: true, status: 'appended', meta }
    } catch (error) {
      return { ok: false, status: 'failed', error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 活跃分支热追加实现：messageCount = previousActiveCount + 1。
   * 派生索引以 SQLite 为准；不再写入 messages.index.entries.jsonl。
   */
  private appendMessageFastToMetadata(
    metadata: SessionData,
    sessionId: string,
    message: SessionMessageAppend,
    branch?: { parentId: string | null; activeCount: number }
  ): AppendMessageResult {
    const dir = path.join(this.sessionsDir, sessionId)
    const appendStartedAt = Date.now()

    const normalizedAppend = serializeMessageForDisk({
      ...message,
      parentId: branch ? branch.parentId : metadata.currentLeafId ?? null
    } as SessionMessage)

    const messageWithParent: SessionMessage = normalizedAppend
    const jsonlPath = path.join(dir, SESSION_MESSAGES_FILE)

    // 唯一性 + activeCount：优先 SQLite；失败则只读旧索引 / 全量扫
    const fileSize = prepareMessagesAppend(jsonlPath, sessionId)
    let previousActiveCount: number
    let alreadyExists = false
    try {
      const sqlite = ensureSessionIndexFresh(dir, fileSize, metadata.currentLeafId ?? null)
      if (sqlite.getEntry(messageWithParent.id)) {
        alreadyExists = true
      }
      previousActiveCount =
        typeof metadata.messageCount === 'number'
          ? metadata.messageCount
          : sqlite.activeCount()
    } catch {
      let index = loadMessageIndex(dir)
      if (!index || !isIndexFresh(index, fileSize)) {
        const existing = readMessagesJsonl(dir)
        index = buildMessageIndex(existing, metadata.currentLeafId ?? null)
      }
      if (index.entries[messageWithParent.id]) {
        alreadyExists = true
      }
      previousActiveCount =
        typeof metadata.messageCount === 'number'
          ? metadata.messageCount
          : index.activeCount
    }

    if (alreadyExists) {
      const { messages: _m, ...metaOnly } = metadata
      return { ok: true, status: 'already_exists', meta: metaOnly }
    }

    if (branch) previousActiveCount = branch.activeCount

    const line = JSON.stringify(messageWithParent) + '\n'
    const lineBytes = Buffer.byteLength(line, 'utf8')

    // JSONL 追加 + fsync（事实源）；索引失败不得阻断
    const fd = fs.openSync(jsonlPath, 'a')
    try {
      fs.writeSync(fd, line, null, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }

    // 分叉后要重建整条激活路径。文件尺寸与叶子变化会使旧索引在下次读取时失效。
    if (!branch) {
      try {
        const sqlite = ensureSessionIndexFresh(dir, fileSize, metadata.currentLeafId ?? null)
        sqlite.appendEntry({
          messageId: messageWithParent.id,
          parentId: messageWithParent.parentId ?? null,
          offset: fileSize,
          length: lineBytes,
          activeDepth: previousActiveCount
        })
      } catch (err) {
        console.warn(
          `[SessionStore] SQLite 索引写入失败 session=${sessionId}，将在下次 load/append 时从 jsonl 重建:`,
          err
        )
      }
    }

    metadata.currentLeafId = messageWithParent.id
    metadata.updatedAt = Date.now()
    metadata.messageCount = previousActiveCount + 1

    this.writeMetadataAtomic(sessionId, metadata, path.join(dir, SESSION_DATA_FILE))

    metricSessionAppend(sessionId, Date.now() - appendStartedAt, metadata.messageCount)
    const { messages: _m, ...metaOnly } = metadata
    return { ok: true, status: 'appended', meta: metaOnly }
  }

  /**
   * 历史后补 verification 等字段：append-only patch，不重写所有消息。
   */
  appendMessagePatch(
    sessionId: string,
    messageId: string,
    patch: MessagePatchEvent['patch']
  ): boolean {
    let dir: string
    try {
      dir = this.resolveSessionDir(sessionId)
    } catch {
      return false
    }
    if (!fs.existsSync(path.join(dir, SESSION_DATA_FILE))) return false

    try {
      const session = this.migrateSessionFileManaged(sessionId)
      if (!session) return false
      appendPatchEvent(dir, {
        type: 'message_patch',
        messageId,
        patch,
        timestamp: Date.now()
      })
      // 触碰 updatedAt，不改 messageCount
      const sessionFile = path.join(dir, SESSION_DATA_FILE)
      session.updatedAt = Date.now()
      this.writeMetadataAtomic(sessionId, session, sessionFile)
      return true
    } catch (err) {
      console.error(`[SessionStore] 追加 patch 失败 session=${sessionId}:`, err)
      return false
    }
  }

  /**
   * 空闲合并：把 patches 叠进 messages.jsonl 并清空 patch 文件 + 重建索引。
   * 供后台 compactor 调用；失败不抛。
   */
  compactMessagePatches(sessionId: string): boolean {
    let dir: string
    try {
      dir = this.resolveSessionDir(sessionId)
    } catch {
      return false
    }
    const patches = readMessagePatches(dir)
    if (patches.length === 0) return true

    try {
      const base = readMessagesJsonl(dir)
      const merged = applyMessagePatches(base, patches)
      writeMessagesJsonl(dir, merged)
      clearMessagePatches(dir)
      this.summaryCache.delete(sessionId)
      const meta = this.loadMetadataOnly(sessionId)
      const leaf = meta?.currentLeafId ?? merged.at(-1)?.id ?? null
      // 重建 SQLite 派生索引；不再写 entries.jsonl
      try {
        const jsonlPath = path.join(dir, SESSION_MESSAGES_FILE)
        const fileSize = fs.existsSync(jsonlPath) ? fs.statSync(jsonlPath).size : 0
        const sqlite = ensureSessionIndexFresh(dir, fileSize, leaf)
        sqlite.rebuildFromMessagesJsonl(dir)
      } catch (err) {
        console.warn(`[SessionStore] compact 后重建 SQLite 索引失败 session=${sessionId}:`, err)
      }
      return true
    } catch (err) {
      console.error(`[SessionStore] compact patches 失败 session=${sessionId}:`, err)
      return false
    }
  }

  appendToolDelivery(sessionId: string, target: ToolDeliveryTarget): boolean {
    try {
      const session = this.load(sessionId)
      const message = session && getSessionActiveMessages(session).find(item => item.id === target.messageId)
      if (!message) return false
      const patched = applyToolDeliveryToMessage(message, target)
      if (!patched) return false
      if (patched === message) return true
      appendPatchEvent(this.resolveSessionDir(sessionId), { type: 'tool_delivery_patch', ...target })
      return true
    } catch {
      return false
    }
  }

  /** 只读 session.json 元数据（不含 messages） */
  private loadMetadataOnly(sessionId: string): SessionData | null {
    if (this.drafts.has(sessionId)) return this.loadMetadata(sessionId)
    try {
      const filePath = path.join(this.resolveSessionDir(sessionId), SESSION_DATA_FILE)
      if (!fs.existsSync(filePath)) return null
      return migrateSessionData(JSON.parse(fs.readFileSync(filePath, 'utf8'))) as SessionData
    } catch {
      return null
    }
  }

  /**
   * 加载当前激活路径上的消息（含 patch 叠加与 blocks 投影）。
   * 优先走 SQLite 激活链 + 字节范围随机读；失败回退全量 load。
   */
  loadActivePath(sessionId: string): SessionData | null {
    if (this.drafts.has(sessionId)) return this.load(sessionId)
    let sessionDir: string
    try {
      sessionDir = this.resolveSessionDir(sessionId)
    } catch {
      return null
    }
    const meta = this.loadMetadataOnly(sessionId)
    if (!meta) return null

    try {
      const loaded = this.loadActivePathViaIndex(sessionDir, meta)
      if (loaded) return loaded
    } catch (err) {
      console.warn(
        `[SessionStore] SQLite loadActivePath 失败，回退全量 load session=${sessionId}:`,
        err
      )
    }

    const full = this.load(sessionId)
    if (!full) return null
    const active = computeActivePath(full.messages, full.currentLeafId)
    return {
      ...full,
      messages: attachBranchMeta(active, full.messages),
      messageCount: active.length
    }
  }

  /**
   * 仅更新 currentLeafId（只写 session.json 元数据，不碰 messages.jsonl）。
   *
   * 用于分叉操作（编辑重发 / 切分支）把激活叶子倒回某个分叉点：
   * - leafId 为某节点 id：下次 appendMessage 的新节点挂到该节点下。
   * - leafId 为 null：倒回「所有消息之前」，下次 appendMessage 成森林新根
   *   （编辑首条用户消息的场景）。
   *
   * 不删除任何消息：旧分支节点原样保留在 messages.jsonl。
   */
  setCurrentLeaf(sessionId: string, leafId: string | null): SessionData | null {
    const session = this.load(sessionId)
    if (!session) return null

    if (leafId !== null && !session.messages.some(m => m.id === leafId)) {
      throw new Error(`[SessionStore] setCurrentLeaf: 叶子 ${leafId} 不在会话 ${sessionId} 中`)
    }

    session.currentLeafId = leafId
    session.updatedAt = Date.now()
    this.saveMetadata(session, { recomputeMessageCount: true })

    // 分叉后同步派生索引的 activeDepth（SQLite + 下次 ensure 的 leaf 校验）
    try {
      const dir = this.resolveSessionDir(sessionId)
      const jsonlPath = path.join(dir, SESSION_MESSAGES_FILE)
      const fileSize = fs.existsSync(jsonlPath) ? fs.statSync(jsonlPath).size : 0
      const sqlite = ensureSessionIndexFresh(dir, fileSize, leafId)
      // ensure 在 leaf 不匹配时已 rebuild；此处再强制从 jsonl 重建以保证 activeDepth
      sqlite.rebuildFromMessagesJsonl(dir)
    } catch (err) {
      console.warn(`[SessionStore] setCurrentLeaf 后重建 SQLite 索引失败 session=${sessionId}:`, err)
    }

    return session
  }

  /**
   * 按游标反向分页读取激活路径子集（别名：与 loadMessagesPage 同语义）。
   */
  loadSessionPage(
    sessionId: string,
    options: { beforeId?: string; limit: number }
  ): { messages: SessionMessage[]; hasMore: boolean } | null {
    return this.loadMessagesPage(sessionId, options)
  }

  /** 更新会话模式并持久化（只写 session.json 元数据，不碰 messages.jsonl） */
  updateMode(sessionId: string, mode: Mode): SessionData | null {
    const session = this.loadMetadata(sessionId)
    if (!session) return null

    assertSessionModeMutable(session.mode, mode)

    session.mode = mode
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return session
  }

  updateMemoryOptOut(sessionId: string, optOut: boolean): SessionData | null {
    const session = this.loadMetadata(sessionId)
    if (!session) return null
    if (session.kind !== 'primary') throw new Error('Child sessions do not use memory')
    session.memoryOptOut = optOut; session.updatedAt = Date.now()
    this.saveMetadata(session, { memoryOptOut: optOut })
    return session
  }

  /**
   * 彻底遗忘入口：改写所有会话副本里的记忆快照与冻结 prompt 记忆层。
   * 覆盖 drafts、sessions/<id>/session.json、session.json.backup 与 recovery/<hash>/session.json；
   * messages.jsonl 是用户对话事实，不在遗忘范围。
   * 单个副本失败不中断其余会话；全部尝试后仍有失败则抛错（不含正文），修复后可幂等重试。
   */
  redactMemorySnapshots(redactor: MemorySnapshotRedactor): { changed: number } {
    let changed = 0
    let failures = 0
    for (const [id, draft] of this.drafts) {
      try {
        if (!draft.memorySnapshot) continue
        const patch = redactor.redact({ memorySnapshot: draft.memorySnapshot, frozenSystemPrompt: draft.frozenSystemPrompt })
        if (!patch) continue
        const next: SessionData = { ...draft, memorySnapshot: patch.memorySnapshot }
        if (patch.frozenSystemPrompt === undefined) delete next.frozenSystemPrompt
        else next.frozenSystemPrompt = patch.frozenSystemPrompt
        this.drafts.set(id, next)
        changed++
      } catch { failures++ }
    }
    if (fs.existsSync(this.sessionsDir)) {
      for (const entry of fs.readdirSync(this.sessionsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !SESSION_ID_PATTERN.test(entry.name)) continue
        const dir = path.join(this.sessionsDir, entry.name)
        // 先处理主文件（load 可能触发迁移产出 session.json.backup），再处理其余副本
        const main = path.join(dir, SESSION_DATA_FILE)
        if (fs.existsSync(main)) {
          const outcome = this.redactSessionSnapshotFile(entry.name, main, redactor, true)
          if (outcome === 'changed') changed++
          else if (outcome === 'failed') failures++
        }
        // recovery 目录不可读不能静默跳过，残留副本会让遗忘不完整
        const { copies, failed } = this.sessionSnapshotCopies(dir)
        if (failed) failures++
        for (const copy of copies) {
          const outcome = this.redactSessionSnapshotFile(entry.name, copy, redactor, false)
          if (outcome === 'changed') changed++
          else if (outcome === 'failed') failures++
        }
      }
    }
    if (failures) throw new Error(`${failures} 个会话记忆快照清理失败`)
    return { changed }
  }

  /**
   * 改写单个会话元数据文件：主 session.json 走 load + saveMetadata 的权威写入路径，
   * 备份/恢复副本只替换 memorySnapshot 与 frozenSystemPrompt 字段，保留其余字节级语义。
   * 解析失败但原文可能含被遗忘内容时按 fail closed 计失败。
   */
  private redactSessionSnapshotFile(
    sessionId: string,
    filePath: string,
    redactor: MemorySnapshotRedactor,
    authoritative: boolean
  ): 'changed' | 'unchanged' | 'failed' {
    let raw: string
    try { raw = fs.readFileSync(filePath, 'utf8') } catch { return 'failed' }
    let data: Record<string, unknown>
    let snapshot: MemorySnapshotRecord | undefined
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a session object')
      data = parsed as Record<string, unknown>
      snapshot = decodeMemorySnapshot(data.memorySnapshot)
    } catch {
      return redactor.matchesRaw(raw) ? 'failed' : 'unchanged'
    }
    if (!snapshot) {
      // 没有可解码快照时只剩冻结 prompt 可能带快照行；title 等普通字段命中不算残留
      const prompt = typeof data.frozenSystemPrompt === 'string' ? data.frozenSystemPrompt : undefined
      if (prompt === undefined || !redactor.matchesPrompt(prompt)) return 'unchanged'
      if (authoritative) {
        let session: SessionData | null
        try { session = this.load(sessionId) } catch { return 'failed' }
        if (!session) return 'failed'
        delete session.frozenSystemPrompt
        try { this.saveMetadata(session, { allowMemorySnapshotRewrite: true }) } catch { return 'failed' }
        return 'changed'
      }
      delete data.frozenSystemPrompt
      try { atomicWriteFileSync(filePath, JSON.stringify(data, null, 2), 'utf8') } catch { return 'failed' }
      return 'changed'
    }
    let patch: { memorySnapshot: MemorySnapshotRecord; frozenSystemPrompt?: string } | null
    try {
      patch = redactor.redact({ memorySnapshot: snapshot, frozenSystemPrompt: typeof data.frozenSystemPrompt === 'string' ? data.frozenSystemPrompt : undefined })
    } catch { return 'failed' }
    if (!patch) return 'unchanged'
    if (authoritative) {
      let session: SessionData | null
      try { session = this.load(sessionId) } catch { return 'failed' }
      if (!session) return 'failed'
      session.memorySnapshot = patch.memorySnapshot
      if (patch.frozenSystemPrompt === undefined) delete session.frozenSystemPrompt
      else session.frozenSystemPrompt = patch.frozenSystemPrompt
      try { this.saveMetadata(session, { allowMemorySnapshotRewrite: true }) } catch { return 'failed' }
      return 'changed'
    }
    data.memorySnapshot = patch.memorySnapshot
    if (patch.frozenSystemPrompt === undefined) delete data.frozenSystemPrompt
    else data.frozenSystemPrompt = patch.frozenSystemPrompt
    try { atomicWriteFileSync(filePath, JSON.stringify(data, null, 2), 'utf8') } catch { return 'failed' }
    return 'changed'
  }

  private sessionSnapshotCopies(dir: string): { copies: string[]; failed: boolean } {
    const copies: string[] = []
    const backup = path.join(dir, SESSION_BACKUP_FILE)
    if (fs.existsSync(backup)) copies.push(backup)
    const recoveryDir = path.join(dir, 'recovery')
    let failed = false
    try {
      for (const entry of fs.existsSync(recoveryDir) ? fs.readdirSync(recoveryDir, { withFileTypes: true }) : []) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        const copy = path.join(recoveryDir, entry.name, SESSION_DATA_FILE)
        if (fs.existsSync(copy)) copies.push(copy)
      }
    } catch { failed = true }
    return { copies, failed }
  }

  /** 更新会话权限模式并持久化（只写 session.json 元数据）。 */
  updatePermissionMode(sessionId: string, permissionMode: PermissionMode): SessionData | null {
    const session = this.loadMetadata(sessionId)
    if (!session) return null

    session.permissionMode = permissionMode
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return session
  }

  /**
   * 更新会话思考强度覆盖并持久化（只写 session.json 元数据）。
   * effort 为 null 时清除覆盖，回落模型默认思考强度。
   * 高频交互路径：只读元数据，不加载完整对话记录。
   */
  updateReasoningEffortOverride(
    sessionId: string,
    effort: ReasoningEffort | null
  ): SessionData | null {
    const session = this.loadMetadata(sessionId)
    if (!session) return null

    if (effort === null) {
      delete session.reasoningEffortOverride
    } else {
      session.reasoningEffortOverride = effort
    }
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return session
  }

  /** 原子更新会话模型与其兼容的思考强度（只读/只写元数据，不加载对话记录）。 */
  updateModelSelection(
    sessionId: string,
    ref: ActiveModelRef | null,
    effort: ReasoningEffort | null
  ): SessionData | null {
    const session = this.loadMetadata(sessionId)
    if (!session) return null

    if (ref === null) {
      delete session.modelOverride
    } else {
      session.modelOverride = { providerId: ref.providerId, modelEntryId: ref.modelEntryId }
    }
    if (effort === null) {
      delete session.reasoningEffortOverride
    } else {
      session.reasoningEffortOverride = effort
    }
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return session
  }

  /** 更新当前会话的 active plan 引用；计划正文不进入会话存储。 */
  updateActivePlan(sessionId: string, plan: ActivePlanRef): SessionData | null {
    if (!isPlanRelativePath(plan.path)) {
      throw new Error(`无效的计划路径: ${plan.path}`)
    }

    const session = this.loadMetadata(sessionId)
    if (!session) return null

    session.activePlan = { ...plan }
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return session
  }

  /**
   * 更新会话级工具组激活态（只写 session.json 元数据）。
   * state 为 null 时移除字段（无激活组的会话不携带空状态）。
   */
  updateToolAvailability(
    sessionId: string,
    state: SessionToolAvailabilityState | null
  ): SessionData | null {
    const session = this.loadMetadata(sessionId)
    if (!session) return null

    if (state === null) {
      delete session.toolAvailability
    } else {
      session.toolAvailability = {
        version: state.version,
        activatedGroups: [...state.activatedGroups]
      }
    }
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return session
  }

  /**
   * 更新会话标题（只写 session.json 元数据）。
   * 覆盖保护：当前 titleSource 为 manual 时，非 manual 来源的写入会被忽略。
   */
  updateTitle(sessionId: string, title: string, source: SessionTitleSource): SessionData | null {
    const session = this.loadMetadata(sessionId)
    if (!session) return null

    if (source !== 'manual' && session.titleSource === 'manual') {
      return session
    }

    session.title = title
    session.titleSource = source
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return session
  }

  /**
   * 设置会话置顶标记（只写 session.json 元数据）。
   * 故意不刷新 updatedAt：置顶是展示组织行为，不应改变会话的最近活跃排序，
   * 否则取消置顶后会话会跳到列表顶部。
   */
  updatePinned(sessionId: string, pinned: boolean): SessionData | null {
    const session = this.loadMetadata(sessionId)
    if (!session) return null

    session.pinned = pinned
    this.saveMetadata(session)
    return session
  }

  /** 读取用于冻结接纳的控制意图，包括本进程尚未成功写盘的意图。 */
  getControlIntent(sessionId: string): SessionControlIntent | null {
    const pending = this.unpersistedControlIntents.get(sessionId)
    if (pending) return decodeSessionControlIntent(pending) ?? null
    const meta = this.loadMetadata(sessionId)
    if (!meta) return null
    return decodeSessionControlIntent(meta.controlIntent) ?? null
  }

  /**
   * 写入会话冷窗口控制意图（同一会话至多一个）。
   * 已有意图时按 operationId + 冻结目标判身份：不一致即 conflict，不覆盖。
   */
  setControlIntent(
    sessionId: string,
    intent: SessionControlIntent
  ): { ok: true } | { ok: false; code: 'not_found' | 'conflict'; current?: SessionControlIntent } {
    const session = this.loadMetadata(sessionId)
    if (!session) return { ok: false, code: 'not_found' }
    const pending = this.unpersistedControlIntents.get(sessionId)
    const existing = pending ?? decodeSessionControlIntent(session.controlIntent)
    if (existing) {
      if (
        existing.operationId !== intent.operationId ||
        existing.kind !== intent.kind ||
        !sameFrozenTargets(existing.targetRunIds, intent.targetRunIds) ||
        !sameFrozenTargets(existing.targetSessionIds, intent.targetSessionIds)
      ) {
        return { ok: false, code: 'conflict', current: existing }
      }
      if (!pending) return { ok: true }
    }
    const validated = decodeSessionControlIntent(intent)!
    this.unpersistedControlIntents.set(sessionId, validated)
    session.controlIntent = validated
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    this.unpersistedControlIntents.delete(sessionId)
    return { ok: true }
  }

  /** 清除指定操作的控制意图；会话已删或无意图幂等返回 true，不得清除他人意图。 */
  clearControlIntent(sessionId: string, operationId: string): boolean {
    if (this.unpersistedControlIntents.has(sessionId)) return false
    const session = this.loadMetadata(sessionId)
    if (!session) return true
    const existing = decodeSessionControlIntent(session.controlIntent)
    if (!existing) return true
    if (existing.operationId !== operationId) return false
    delete session.controlIntent
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return true
  }

  /**
   * 启动重放入口：枚举所有携带控制意图的会话；不进入对外列表契约。
   * 非法意图让 decoder 抛错——启动重放必须显式失败，不静默丢弃用户指令。
   */
  listControlIntents(): Array<{ sessionId: string; intent: SessionControlIntent }> {
    if (!fs.existsSync(this.sessionsDir)) return []
    const result: Array<{ sessionId: string; intent: SessionControlIntent }> = []
    for (const entry of fs.readdirSync(this.sessionsDir, { withFileTypes: true })) {
      // 点开头目录是内部暂存区（如原子创建的 .child-creates），不是会话
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const meta = this.loadMetadata(entry.name)
      if (!meta) continue
      const intent = decodeSessionControlIntent(meta.controlIntent)
      if (intent) result.push({ sessionId: entry.name, intent })
    }
    return result
  }

  /**
   * 读取会话级 todo 列表。旧会话（无 todos 字段）默认返回空数组。
   * 这是 todo_write 工具读取"写入前快照"和"恢复视图"时的统一入口。
   */
  getTodos(sessionId: string): TodoItem[] {
    const session = this.loadMetadata(sessionId)
    if (!session) return []
    return Array.isArray(session.todos) ? session.todos : []
  }

  /**
   * 全量替换会话级 todo 列表（每次写入都是全量替换，与 kilocode 对齐）。
   * 一次 load 同时承担"读取写入前快照"和"写入"两个职责，避免调用方
   * 先 getTodos 再 updateTodos 造成的双次读盘。
   *
   * 返回：{ session, previousTodos }，或会话不存在时返回 null。
   * - session：写入后的完整 SessionData（已 save 落盘）
   * - previousTodos：写入前的旧 todo 列表（空数组等价于"首次创建"）
   */
  updateTodos(
    sessionId: string,
    todos: TodoItem[],
    meta?: import('../../shared/todo/types').TodoListMeta
  ): { session: SessionData; previousTodos: TodoItem[] } | null {
    const session = this.loadMetadata(sessionId)
    if (!session) return null

    const previousTodos = Array.isArray(session.todos) ? session.todos : []
    session.todos = todos
    if (meta !== undefined) {
      session.todoMeta = { ...meta }
    } else if (session.todoMeta?.archivedReason) {
      // 新写入待办时自动清除上一轮的封存状态
      session.todoMeta = session.todoMeta.runId ? { runId: session.todoMeta.runId } : undefined
    }
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return { session, previousTodos }
  }

  /**
   * 轮次以中断/取消/失败结束时，将属于本轮且仍未完成的任务清单封存，
   * 避免下一轮启动时旧的「进行中」条目重新转圈。
   */
  archiveTodosForRun(
    sessionId: string,
    runId: string,
    reason: import('../../shared/todo/types').TodoArchiveReason
  ): { todos: TodoItem[]; meta: import('../../shared/todo/types').TodoListMeta } | null {
    const session = this.loadMetadata(sessionId)
    if (!session || !Array.isArray(session.todos) || session.todos.length === 0) return null
    if (session.todoMeta?.runId && session.todoMeta.runId !== runId) return null
    const hasOpen = session.todos.some(item => item.status === 'in_progress' || item.status === 'pending')
    if (!hasOpen) return null
    const meta: import('../../shared/todo/types').TodoListMeta = {
      runId: session.todoMeta?.runId ?? runId,
      archivedReason: reason
    }
    session.todoMeta = meta
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return { todos: session.todos, meta }
  }

  /**
   * 登记本会话已触发的 skill 目录为额外只读根（幂等）。
   * 供跨轮 AgentLoop 重建后恢复 skill 路径授权。
   */
  addGrantedSkillRoot(sessionId: string, skillDirectory: string): SessionData | null {
    const trimmed = skillDirectory.trim()
    if (!trimmed) return this.loadMetadata(sessionId)

    const session = this.loadMetadata(sessionId)
    if (!session) return null

    const existing = Array.isArray(session.grantedSkillRoots) ? session.grantedSkillRoots : []
    if (existing.includes(trimmed)) return session

    session.grantedSkillRoots = [...existing, trimmed]
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return session
  }

  /**
   * 登记本会话允许的 bash 命令前缀（幂等）。
   * 旧会话无此字段视为空列表；空白前缀忽略。
   */
  addBashSessionAllowPrefix(sessionId: string, commandPrefix: string): SessionData | null {
    const trimmed = commandPrefix.trim()
    if (!trimmed) return this.loadMetadata(sessionId)

    const session = this.loadMetadata(sessionId)
    if (!session) return null

    const existing = Array.isArray(session.bashSessionAllowPrefixes)
      ? session.bashSessionAllowPrefixes.filter(
          (prefix): prefix is string => typeof prefix === 'string' && prefix.trim().length > 0
        ).map(prefix => prefix.trim())
      : []
    if (existing.includes(trimmed)) return session

    session.bashSessionAllowPrefixes = [...existing, trimmed]
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return session
  }

  /**
   * 确保会话有 cacheRoutingKey：已有则原样返回，否则懒生成 UUID 并只写元数据。
   * 不重写 messages.jsonl；同一会话树分支共享此 key。
   */
  ensureCacheRoutingKey(sessionId: string): string | null {
    // 迁移入口会补写计数；在迁移前识别旧元数据，保留完整历史恢复路径。
    const metadata = this.loadMetadataOnly(sessionId)
    const session = metadata && typeof metadata.messageCount !== 'number'
      ? this.load(sessionId)
      : this.loadMetadata(sessionId)
    if (!session) return null

    if (typeof session.cacheRoutingKey === 'string' && session.cacheRoutingKey.length > 0) {
      return session.cacheRoutingKey
    }

    const key = randomUUID()
    session.cacheRoutingKey = key
    session.updatedAt = Date.now()
    this.saveMetadata(session)
    return key
  }

  /** 获取会话目录绝对路径（供 CheckpointManager 使用） */
  getSessionsDir(): string {
    return this.sessionsDir
  }

  /**
   * 写 session.json 前解析 messageCount。
   * - 分叉 setCurrentLeaf 等必须 forceRecompute
   * - 内存里缺字段时（旧会话首次 load 后走 updateMode 等）用 messages 回算，避免把 undefined 写回磁盘
   * - 已有缓存且未强制重算时原样保留（updateMode/title/todos 不改激活路径）
   */
  private resolveMessageCountForMetadata(session: SessionData, forceRecompute: boolean): number {
    if (forceRecompute) {
      return computeMessageCount(session.messages, session.currentLeafId)
    }
    if (typeof session.messageCount === 'number') {
      return session.messageCount
    }
    return computeMessageCount(session.messages, session.currentLeafId)
  }

  /**
   * list() 用：读 metadata.messageCount；缺失时按 SQLite activeCount（或旧算法）回算并写回。
   */
  private resolveMessageCountForList(sessionId: string, data: SessionData): number {
    const sessionDir = this.resolveSessionDir(sessionId)
    const jsonlPath = path.join(sessionDir, SESSION_MESSAGES_FILE)
    if (typeof data.messageCount === 'number' && data.messageCount > 0) {
      const stat = fs.statSync(jsonlPath, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size === 0) {
        throw new SessionFileError('corrupt-messages', `会话 ${sessionId} 的消息文件缺少历史记录`)
      }
      const metadataStat = fs.statSync(path.join(sessionDir, SESSION_DATA_FILE))
      // 消息先于元数据提交。消息文件较新时验证其内容，正常列表无需扫描历史。
      if (stat.mtimeMs > metadataStat.mtimeMs) readMessagesJsonl(sessionDir)
      return data.messageCount
    }
    let fileSize = 0
    let jsonlNonEmpty = false
    try {
      if (fs.existsSync(jsonlPath)) {
        fileSize = fs.statSync(jsonlPath).size
        jsonlNonEmpty = fileSize > 0
      }
    } catch {
      fileSize = 0
    }

    // messageCount 缺失或为 0 但 jsonl 非空：按激活路径重算并自愈写回
    if (typeof data.messageCount !== 'number' || (data.messageCount === 0 && jsonlNonEmpty)) {
      let messageCount: number
      try {
        const sqlite = ensureSessionIndexFresh(sessionDir, fileSize, data.currentLeafId ?? null)
        messageCount = sqlite.activeCount()
      } catch {
        const messages = readMessagesJsonl(sessionDir)
        const leafId = resolveCurrentLeafId(messages, data.currentLeafId)
        messageCount = computeMessageCount(messages, leafId)
      }
      try {
        const withCount: SessionData = { ...data, messageCount }
        this.saveMetadata(withCount)
      } catch {
        // 写回失败不阻塞 list，仍返回正确计数
      }
      return messageCount
    }

    return data.messageCount
  }

  /** 用量是会话级事实，独立于消息分页和当前分支；没有旧文件时保持未知。 */
  loadUsage(sessionId: string): SessionUsageSnapshot | null {
    const file = path.join(this.resolveSessionDir(sessionId), 'usage.json')
    try {
      return decodeSessionUsage(JSON.parse(fs.readFileSync(file, 'utf8')), sessionId)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
      throw error
    }
  }

  /** 先原子提交再发布快照；失败不会用内存值冒充已保存的数据。 */
  recordUsage(sessionId: string, usage: NormalizedUsage, cacheProfileId: string): SessionUsageSnapshot {
    const dir = this.resolveSessionDir(sessionId)
    if (!fs.existsSync(path.join(dir, SESSION_DATA_FILE))) throw new Error('Session usage requires a persisted session')
    const next = decodeSessionUsage(appendSessionUsage(this.loadUsage(sessionId), sessionId, usage, cacheProfileId), sessionId)
    atomicWriteFileSync(path.join(dir, 'usage.json'), JSON.stringify(next), 'utf8')
    return next
  }

  /** 写入压缩账本（派生缓存，独立于 session.json，不复制消息正文） */
  saveContextSnapshot(sessionId: string, snapshot: CompactionLedger): void {
    const dir = this.resolveSessionDir(sessionId)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    const filePath = path.join(dir, SESSION_CONTEXT_SNAPSHOT_FILE)
    const canonical = parseCompactionLedger(snapshot)
    if (!canonical) throw new Error('Invalid context snapshot')
    atomicWriteFileSync(filePath, JSON.stringify(canonical, null, 2), 'utf8')
  }

  /** 可安全折叠的已归档前缀长度；入参与返回值都按运行时可见消息计数。 */
  getCompactionPrefixLength(sessionId: string, visible: readonly ChatMessage[], projection: BuildConversationContextOptions = {}, active?: ActiveTurnDraft | null): number {
    const session = this.load(sessionId)
    return session ? durableCompactionPrefixLength(buildActiveHistory(session, active), visible, projection) : 0
  }

  /** 同步原子替换是提交点；只校验被折叠前缀，执行中尾部继续保留。 */
  commitCompaction(sessionId: string, ledger: CompactionLedger, expectedRevision: number, messages: readonly ChatMessage[], projection: BuildConversationContextOptions = {}, active?: ActiveTurnDraft | null): boolean {
    if (ledger.revision !== expectedRevision + 1) return false
    const session = this.load(sessionId)
    if (!session) return false
    const history = buildActiveHistory(session, active)
    if (classifyLedgerRestore(history, ledger).kind !== 'restored') return false
    const visible = messages.filter(message => message.role !== 'system' && !message.internal)
    const cut = visible.findIndex(message => isSameMessageOrigin(message.origin, ledger.tailFrom))
    if (cut <= 0 || cut > durableCompactionPrefixLength(history, visible, projection)) return false
    const covered = visible[cut - 1].origin
    if (!isSameMessageOrigin(covered, ledger.state?.coversThrough)) return false
    if (this.contextSnapshotForWrite(sessionId, expectedRevision) === false) return false
    this.saveContextSnapshot(sessionId, ledger)
    return true
  }

  /** 条件写入同一快照，旧实例不能覆盖较新的上下文 revision。 */
  saveBudgetAnchor(sessionId: string, anchor: RequestBudgetAnchor, expectedRevision: number): boolean {
    if (anchor.revision !== expectedRevision + 1 || !parseRequestBudgetAnchor(anchor)) return false
    const current = this.contextSnapshotForWrite(sessionId, expectedRevision)
    if (current === false) return false
    this.saveContextSnapshot(sessionId, {
      ...(current ?? { version: CONTEXT_SNAPSHOT_VERSION, entries: [], state: null, tailFrom: null, updatedAt: Date.now() }),
      revision: anchor.revision, budgetAnchor: anchor, updatedAt: Date.now()
    })
    return true
  }

  private contextSnapshotForWrite(sessionId: string, expectedRevision: number): CompactionLedger | null | false {
    const file = path.join(this.resolveSessionDir(sessionId), SESSION_CONTEXT_SNAPSHOT_FILE)
    let current = readContextSnapshot(file)
    if (current.kind === 'corrupt' && expectedRevision === 0) {
      const original = current.bytes
      current = readContextSnapshot(file)
      if (current.kind === 'corrupt' && current.bytes.equals(original)) {
        try {
          fs.renameSync(file, `${file}.corrupt-${randomUUID()}`)
          current = { kind: 'missing' }
        } catch {
          return false
        }
      }
    }
    if (current.kind === 'available' && (current.ledger.revision ?? 0) === expectedRevision) return current.ledger
    return current.kind === 'missing' && expectedRevision === 0 ? null : false
  }

  /**
   * 加载压缩账本。文件不存在、JSON 损坏、版本不符或结构无效时返回 null。
   */
  loadContextSnapshot(sessionId: string): CompactionLedger | null {
    let filePath: string
    try {
      filePath = path.join(this.resolveSessionDir(sessionId), SESSION_CONTEXT_SNAPSHOT_FILE)
    } catch {
      return null
    }
    const read = readContextSnapshot(filePath)
    return read.kind === 'available' ? read.ledger : null
  }

  /** 删除上下文快照文件；不存在时静默返回 */
  clearContextSnapshot(sessionId: string): void {
    const filePath = path.join(this.resolveSessionDir(sessionId), SESSION_CONTEXT_SNAPSHOT_FILE)
    if (!fs.existsSync(filePath)) return
    fs.unlinkSync(filePath)
  }

  /**
   * 按游标反向分页读取 messages.jsonl 子集（不替换 load() 全量读）。
   *
   * - 无 beforeId：返回最新 limit 条（首屏尾部）
   * - 有 beforeId：返回该 id 之前的 limit 条；id 不存在时返回空且 hasMore=false
   *
   * 优先：SQLite 激活链 + 字节范围随机读；失败回退全量 readMessagesJsonl。
   */
  loadMessagesPage(
    sessionId: string,
    options: { beforeId?: string; limit: number }
  ): { messages: SessionMessage[]; hasMore: boolean } | null {
    if (this.drafts.has(sessionId)) return { messages: [], hasMore: false }
    let sessionDir: string
    try {
      sessionDir = this.resolveSessionDir(sessionId)
    } catch {
      return null
    }
    const filePath = path.join(sessionDir, SESSION_DATA_FILE)
    if (!fs.existsSync(filePath)) return null

    try {
      const migrated = this.migrateSessionFileManaged(sessionId)
      let metadata: SessionData
      if (migrated) {
        metadata = migrated
      } else {
        const content = fs.readFileSync(filePath, 'utf8')
        metadata = migrateSessionData(JSON.parse(content)) as SessionData
      }

      try {
        const viaIndex = this.loadMessagesPageViaIndex(sessionDir, metadata, options)
        if (viaIndex) {
          return { messages: viaIndex.messages, hasMore: viaIndex.hasMore }
        }
      } catch (err) {
        console.warn(
          `[SessionStore] SQLite 分页失败，回退全量读 session=${sessionId}:`,
          err
        )
      }

      const allMessages = ensureMessageParentChain(applyMessagePatches(
        readMessagesJsonl(sessionDir),
        readMessagePatches(sessionDir)
      )).map(normalizeMessageToBlocksSource)
      const currentLeafId = resolveCurrentLeafId(allMessages, metadata.currentLeafId)
      const activePath = computeActivePath(allMessages, currentLeafId)
      const page = sliceMessagesPage(activePath, options)
      return {
        messages: attachBranchMeta(page.messages, allMessages),
        hasMore: page.hasMore
      }
    } catch (err) {
      console.error(`[SessionStore] 分页读取会话 ${sessionId} 消息失败:`, err)
      if (err instanceof SessionFileError) throw err
      return null
    }
  }

  /**
   * SQLite 索引驱动的激活路径加载。
   * @returns null 表示索引不可用，调用方应回退
   */
  private loadActivePathViaIndex(
    sessionDir: string,
    metadata: SessionData
  ): SessionData | null {
    const jsonlPath = path.join(sessionDir, SESSION_MESSAGES_FILE)
    const fileSize = fs.existsSync(jsonlPath) ? fs.statSync(jsonlPath).size : 0
    const leafId = metadata.currentLeafId ?? null
    const sqlite = ensureSessionIndexFresh(sessionDir, fileSize, leafId)
    if (!sqlite.isFresh(fileSize)) {
      return null
    }

    const activeCount = sqlite.activeCount()
    if (activeCount === 0 && (metadata.messageCount ?? 0) > 0) return null
    const activeRows = sqlite.queryActivePathRange(0, activeCount)
    const activeMessages = this.readAndHydrateMessages(sessionDir, activeRows)

    // branchMeta 需要兄弟节点：按 parentId 从索引取子节点并补读
    const branchContext = this.loadBranchContextMessages(sessionDir, sqlite, activeMessages)
    const withMeta = attachBranchMeta(activeMessages, branchContext)

    return {
      ...metadata,
      messages: withMeta,
      currentLeafId: leafId,
      messageCount: activeMessages.length
    }
  }

  /**
   * SQLite 索引驱动的分页：只随机读当前页字节范围。
   */
  private loadMessagesPageViaIndex(
    sessionDir: string,
    metadata: SessionData,
    options: { beforeId?: string; limit: number }
  ): { messages: SessionMessage[]; hasMore: boolean; totalCount: number } | null {
    const jsonlPath = path.join(sessionDir, SESSION_MESSAGES_FILE)
    const fileSize = fs.existsSync(jsonlPath) ? fs.statSync(jsonlPath).size : 0
    const leafId = metadata.currentLeafId ?? null
    const sqlite = ensureSessionIndexFresh(sessionDir, fileSize, leafId)
    if (!sqlite.isFresh(fileSize)) {
      return null
    }

    const activeCount = sqlite.activeCount()
    if (activeCount === 0 && (metadata.messageCount ?? 0) > 0) return null
    if (activeCount === 0 || options.limit <= 0) {
      return { messages: [], hasMore: false, totalCount: activeCount }
    }

    let fromDepth: number
    let count: number
    let hasMore: boolean

    if (!options.beforeId) {
      fromDepth = Math.max(0, activeCount - options.limit)
      count = activeCount - fromDepth
      hasMore = fromDepth > 0
    } else {
      const before = sqlite.getEntry(options.beforeId)
      if (!before || before.activeDepth === null) {
        return { messages: [], hasMore: false, totalCount: activeCount }
      }
      const beforeDepth = before.activeDepth
      if (beforeDepth <= 0) {
        return { messages: [], hasMore: false, totalCount: activeCount }
      }
      const start = Math.max(0, beforeDepth - options.limit)
      fromDepth = start
      count = beforeDepth - start
      hasMore = start > 0
    }

    const pageRows = sqlite.queryActivePathRange(fromDepth, count)
    const pageMessages = this.readAndHydrateMessages(sessionDir, pageRows)
    const branchContext = this.loadBranchContextMessages(sessionDir, sqlite, pageMessages)

    return {
      messages: attachBranchMeta(pageMessages, branchContext),
      hasMore,
      totalCount: activeCount
    }
  }

  private loadForDisplayViaFullRead(
    sessionDir: string,
    metadata: SessionData,
    tailLimit: number
  ): SessionDisplayLoad {
    const persisted = readMessagesJsonl(sessionDir)
    if (persisted.length === 0 && (metadata.messageCount ?? 0) > 0) {
      throw new SessionFileError('corrupt-messages', `会话 ${metadata.id} 的消息文件缺少历史记录`)
    }
    const allMessages = ensureMessageParentChain(applyMessagePatches(
      persisted, readMessagePatches(sessionDir)
    )).map(normalizeMessageToBlocksSource)
    const currentLeafId = resolveCurrentLeafId(allMessages, metadata.currentLeafId)
    const active = computeActivePath(allMessages, currentLeafId)
    const page = sliceMessagesPage(active, { limit: tailLimit })
    const session: SessionData = {
      ...metadata,
      messages: attachBranchMeta(page.messages, allMessages),
      currentLeafId,
      messageCount: active.length
    }
    const firstUser = active.find(message => message.role === 'user')
    return {
      session,
      hasMore: page.hasMore,
      ...(session.kind === 'subagent'
        ? {
            subagentTask: firstUser
              ? extractTextFromSerializableContent(firstUser.content)
              : ''
          }
        : {})
    }
  }

  /** 子代理任务取激活路径首条 user；不在尾页时按索引随机读，禁止为此全量读 jsonl。 */
  private resolveSubagentTaskText(
    sessionDir: string,
    metadata: SessionData,
    pageMessages: SessionMessage[],
    hasMore: boolean
  ): string {
    const fromPage = (): string => {
      const user = pageMessages.find(message => message.role === 'user')
      return user ? extractTextFromSerializableContent(user.content) : ''
    }
    if (!hasMore) return fromPage()

    try {
      const jsonlPath = path.join(sessionDir, SESSION_MESSAGES_FILE)
      const fileSize = fs.existsSync(jsonlPath) ? fs.statSync(jsonlPath).size : 0
      const sqlite = ensureSessionIndexFresh(sessionDir, fileSize, metadata.currentLeafId ?? null)
      const total = sqlite.activeCount()
      let depth = 0
      while (depth < total) {
        const batch = Math.min(8, total - depth)
        const rows = sqlite.queryActivePathRange(depth, batch)
        if (rows.length === 0) break
        const msgs = this.readAndHydrateMessages(sessionDir, rows)
        const user = msgs.find(message => message.role === 'user')
        if (user) return extractTextFromSerializableContent(user.content)
        depth += rows.length
      }
    } catch (err) {
      console.warn(`[SessionStore] 读取子代理任务文案失败 session=${metadata.id}:`, err)
    }
    return fromPage()
  }

  /** 按索引行随机读 jsonl 字节 → patch → blocks 投影 */
  private readAndHydrateMessages(
    sessionDir: string,
    rows: SessionIndexEntryRow[]
  ): SessionMessage[] {
    if (rows.length === 0) return []
    const raw = readMessagesByRanges(
      sessionDir,
      rows.map(r => ({ offset: r.offset, length: r.length }))
    )
    // 保持与 rows 顺序一致（按 activeDepth）
    const byId = new Map(raw.map(m => [m.id, m]))
    const ordered = rows.map(row => {
      const message = byId.get(row.messageId)
      if (!message) throw new Error(`消息索引偏移与消息文件不一致: ${row.messageId}`)
      return message
    })

    const patches = readMessagePatches(sessionDir)
    const idSet = new Set(ordered.map(m => m.id))
    const relevant = patches.filter(p => idSet.has(p.messageId))
    return applyMessagePatches(ordered, relevant).map(normalizeMessageToBlocksSource)
  }

  /**
   * 为 branchMeta 补齐兄弟节点消息（含非激活分支）。
   * 只读 page 内出现过的 parentId 下的子节点，避免全量扫 jsonl。
   */
  private loadBranchContextMessages(
    sessionDir: string,
    sqlite: { queryByParentId: (parentId: string | null) => SessionIndexEntryRow[]; getEntry: (id: string) => SessionIndexEntryRow | null },
    pageMessages: SessionMessage[]
  ): SessionMessage[] {
    const needed = new Map<string, SessionIndexEntryRow>()
    for (const msg of pageMessages) {
      const self = sqlite.getEntry(msg.id)
      if (self) needed.set(self.messageId, self)
      const parentId = msg.parentId ?? null
      for (const sibling of sqlite.queryByParentId(parentId)) {
        needed.set(sibling.messageId, sibling)
      }
    }
    if (needed.size === 0) return pageMessages

    const already = new Map(pageMessages.map(m => [m.id, m]))
    const missing = [...needed.values()].filter(r => !already.has(r.messageId))
    if (missing.length === 0) return pageMessages

    const extra = this.readAndHydrateMessages(sessionDir, missing)
    return [...pageMessages, ...extra]
  }
}

/**
 * 按字节范围随机读取 messages.jsonl 中的若干行。
 * 供分页 / 激活路径加载使用，避免全量 readFile。
 */
let __jsonlRangeBytesRead = 0
let __jsonlFullReads = 0
let __metadataDiskReads = 0

/** 测试探针：累计随机读字节数 */
export function __takeJsonlRangeBytesRead(): number {
  const n = __jsonlRangeBytesRead
  __jsonlRangeBytesRead = 0
  return n
}

/** 测试探针：全量 readMessagesJsonl 调用次数 */
export function __takeJsonlFullReads(): number {
  const n = __jsonlFullReads
  __jsonlFullReads = 0
  return n
}

/** 测试探针：session.json 同步读盘次数 */
export function __takeMetadataDiskReads(): number {
  const n = __metadataDiskReads
  __metadataDiskReads = 0
  return n
}

function readMessagesByRanges(
  sessionDir: string,
  ranges: Array<{ offset: number; length: number }>
): SessionMessage[] {
  const filePath = path.join(sessionDir, SESSION_MESSAGES_FILE)
  if (!fs.existsSync(filePath) || ranges.length === 0) return []

  const fd = fs.openSync(filePath, 'r')
  try {
    const messages: SessionMessage[] = []
    for (const { offset, length } of ranges) {
      if (length <= 0) continue
      const buf = Buffer.alloc(length)
      const bytesRead = fs.readSync(fd, buf, 0, length, offset)
      __jsonlRangeBytesRead += bytesRead
      const text = buf.subarray(0, bytesRead).toString('utf8').replace(/\n$/, '')
      if (!text.trim()) continue
      messages.push(decodeSessionMessageLine(text))
    }
    return messages
  } finally {
    fs.closeSync(fd)
  }
}

function readMessagesJsonl(sessionDir: string): SessionMessage[] {
  __jsonlFullReads += 1
  return readSessionHistory(sessionDir)
}

/** 提交新消息前单独处理缺少换行的末行，保留被截断的原始字节。 */
function prepareMessagesAppend(filePath: string, sessionId: string): number {
  const size = fs.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0
  if (size === 0) return 0
  const lastByte = Buffer.alloc(1)
  const fd = fs.openSync(filePath, 'r')
  try {
    if (fs.readSync(fd, lastByte, 0, 1, size - 1) === 1 && lastByte[0] === 10) return size
  } finally {
    fs.closeSync(fd)
  }
  const original = fs.readFileSync(filePath)
  const result = inspectSessionMessages(filePath, () => original.toString('utf8'))
  requireReadableMessages(sessionId, result)
  if (result.status === 'trailing-truncated') {
    const end = original.lastIndexOf(10) + 1
    atomicWriteFileSync(`${filePath}.truncated-${randomUUID()}.backup`, original.subarray(end))
    atomicWriteFileSync(filePath, original.subarray(0, end))
    return end
  }
  fs.appendFileSync(filePath, '\n')
  return original.length + 1
}

/**
 * 全量重写 messages.jsonl。
 * 用于 save()、截断回退、修改历史消息等需要重写整个消息历史的场景。
 */
function writeMessagesJsonl(sessionDir: string, messages: SessionMessage[]): void {
  const filePath = path.join(sessionDir, SESSION_MESSAGES_FILE)
  if (messages.length === 0) {
    // 原子写空文件，避免 unlink 与存在性判断之间的窗口期
    atomicWriteFileSync(filePath, '', 'utf8')
    return
  }

  const lines = messages.map(m => JSON.stringify(m)).join('\n')
  atomicWriteFileSync(filePath, lines + '\n', 'utf8')
}

/**
 * 在已解析的消息数组上按游标切片（时间正序）。
 * 供 loadMessagesPage 与单测复用。
 */
export function sliceMessagesPage(
  allMessages: SessionMessage[],
  options: { beforeId?: string; limit: number }
): { messages: SessionMessage[]; hasMore: boolean } {
  const { beforeId, limit } = options
  if (limit <= 0 || allMessages.length === 0) {
    return { messages: [], hasMore: false }
  }

  if (!beforeId) {
    if (allMessages.length <= limit) {
      return { messages: allMessages, hasMore: false }
    }
    return {
      messages: allMessages.slice(-limit),
      hasMore: true
    }
  }

  const idx = allMessages.findIndex(m => m.id === beforeId)
  if (idx <= 0) {
    return { messages: [], hasMore: false }
  }

  const start = Math.max(0, idx - limit)
  return {
    messages: allMessages.slice(start, idx),
    hasMore: start > 0
  }
}
