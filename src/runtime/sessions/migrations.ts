/**
 * 会话 Schema 版本与迁移
 *
 * 设计意图：
 * - 给 SessionData 引入 schemaVersion 字段，让旧会话结构通过一次性迁移变成新结构，
 *   运行时不再靠"typeof content === 'string'"之类的补丁兜底兼容。
 * - 迁移是顺序的：v0→v1→v2→…→CURRENT，不支持跨版本跳跃或并行读取。
 * - 迁移前强制备份原文件，失败时保留原文件并抛错，绝不损坏用户数据。
 *
 * 与 PRD §5.5 对齐。
 */
import * as fs from 'fs'
import * as path from 'path'
import type { SessionData, SessionMessage } from './types'
import { SessionFileError } from './sessionFileError'
import {
  SUBAGENT_NICKNAME_MAX_LENGTH,
  type SubagentOrigin,
  type SubagentPresentation,
  type SubagentProfileSnapshot,
  type SubagentSessionHeader,
  type SubagentSessionMetadata
} from '../../shared/subagents'
import { isReasoningEffort } from '../../shared/config'
import type { Mode, PermissionMode } from '../../shared/session/types'
import { parseStrictMode } from '../../shared/session/mode'
import {
  SESSION_DATA_FILE,
  SESSION_MESSAGES_FILE,
  SESSION_BACKUP_FILE,
  SESSION_TITLE_MAX_LENGTH,
  extractTextFromSerializableContent,
  generateSessionTitleFromText,
  SESSION_MIGRATED_EMPTY_TITLE
} from './types'
import { computeActivePath, resolveCurrentLeafId } from './tree'
import { decodeMemorySnapshot } from './memorySnapshot'
import { loadNovaSettings, saveNovaSettings } from '../settings/novaSettings'
import { atomicCreateFileSync, atomicWriteFileSync } from '../storage/atomicFile'
import { inspectSessionMessages, requireReadableMessages } from './messageJsonl'

/** 当前 schema 版本 */
export const CURRENT_SESSION_SCHEMA_VERSION = 23

/**
 * v0 → v1：规范化历史会话结构。
 *
 * 处理内容：
 * 1. 补 schemaVersion 字段（旧会话没有）。
 * 2. 旧版 content 可能是纯字符串、含 <thinking> 标签的字符串或 SerializableContentBlock[]，
 *    这里只做"最小规范化"——确保字段存在且类型合法，不做语义级转换
 *    （语义转换仍由渲染层 restoreSessionMessages 负责，避免迁移层耦合渲染逻辑）。
 * 3. 确保 messages 数组存在。
 * 4. toolCalls 字段缺省视为空。
 */
function migrateV0ToV1(data: unknown): SessionData {
  const raw = (data ?? {}) as Record<string, unknown>

  const messages = Array.isArray(raw.messages)
    ? (raw.messages as SessionMessage[]).map(normalizeMessageV0)
    : []

  const result: SessionData = {
    schemaVersion: 1,
    kind: 'primary',
    id: typeof raw.id === 'string' ? raw.id : '',
    workspaceRoot: typeof raw.workspaceRoot === 'string' ? raw.workspaceRoot : '',
    mode: normalizeLegacyMode(raw.mode),
    permissionMode: 'request_approval',
    messages,
    currentLeafId: messages.at(-1)?.id ?? null,
    codeIndexEnabled: false,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now()
  }

  // 保留可选字段（仅当存在时透传）
  if (typeof raw.frozenSystemPrompt === 'string') {
    result.frozenSystemPrompt = raw.frozenSystemPrompt
  }
  if (Array.isArray(raw.todos)) {
    result.todos = raw.todos as SessionData['todos']
  }
  if (raw.todoMeta && typeof raw.todoMeta === 'object') {
    const rawMeta = raw.todoMeta as Record<string, unknown>
    const runId = typeof rawMeta.runId === 'string' || rawMeta.runId === null ? rawMeta.runId : undefined
    const archivedReason =
      rawMeta.archivedReason === 'interrupted' ||
      rawMeta.archivedReason === 'cancelled' ||
      rawMeta.archivedReason === 'failed'
        ? rawMeta.archivedReason
        : undefined
    if (runId !== undefined || archivedReason !== undefined) {
      result.todoMeta = {
        ...(runId !== undefined ? { runId } : {}),
        ...(archivedReason !== undefined ? { archivedReason } : {})
      }
    }
  }

  return result
}

/** 规范化单条历史消息：补全缺失字段，确保结构合法 */
function normalizeMessageV0(msg: unknown): SessionMessage {
  const m = (msg ?? {}) as Record<string, unknown>
  return {
    id: typeof m.id === 'string' ? m.id : '',
    parentId:
      typeof m.parentId === 'string' || m.parentId === null
        ? m.parentId
        : null,
    role: (m.role === 'user' || m.role === 'assistant' || m.role === 'system' || m.role === 'tool'
      ? m.role
      : 'assistant') as SessionMessage['role'],
    // content 保持原样（string | SerializableContentBlock[]），渲染层负责处理
    content: m.content === undefined ? '' : (m.content as SessionMessage['content']),
    timestamp: typeof m.timestamp === 'number' ? m.timestamp : Date.now(),
    ...(Array.isArray(m.toolCalls) ? { toolCalls: m.toolCalls as SessionMessage['toolCalls'] } : {}),
    ...(Array.isArray(m.blocks) ? { blocks: m.blocks as SessionMessage['blocks'] } : {}),
    ...(typeof m.toolCallId === 'string' ? { toolCallId: m.toolCallId } : {}),
    ...(typeof m.turnStartedAt === 'number' && Number.isFinite(m.turnStartedAt)
      ? { turnStartedAt: m.turnStartedAt }
      : {}),
    ...(typeof m.turnEndedAt === 'number' && Number.isFinite(m.turnEndedAt)
      ? { turnEndedAt: m.turnEndedAt }
      : {}),
    ...(m.interrupted === true ? { interrupted: true } : {})
  }
}

/**
 * v1 → v2：为 artifact 链路预留字段。
 *
 * SessionToolCall.artifactId 为可选新增字段；旧数据无此字段时不报错。
 * 其余结构保持不变，仅升级 schemaVersion。
 */
function migrateV1ToV2(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 2
  }
}

/**
 * v2 → v3：升级 schemaVersion。
 *
 * 消息体从 session.json 内联数组拆出到 messages.jsonl 的物理操作
 * 由 migrateSessionFile 完成：它先调用 migrateSessionData 得到完整 SessionData（含 messages），
 * 再写入 messages.jsonl，最后写回 session.json 时排除 messages 字段。
 */
function migrateV2ToV3(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 3
  }
}

/**
 * v3 → v4：线性消息链升级为树结构。
 *
 * 按原 messages 数组顺序串 parentId 链，currentLeafId 指向末条。
 * messages.jsonl 的物理重写由 migrateSessionFile 完成。
 */
export function migrateV3ToV4(data: unknown): SessionData {
  const session = data as SessionData
  const messages = session.messages.map((msg, i) => ({
    ...msg,
    parentId: i === 0 ? null : session.messages[i - 1]!.id
  }))

  return {
    ...session,
    schemaVersion: 4,
    messages,
    currentLeafId: messages.at(-1)?.id ?? null
  }
}

/**
 * v4 → v5：补全会话标题字段。
 *
 * 有含文字的用户消息时按首条截取生成标题；否则写入占位标题。
 */
function migrateV4ToV5(data: unknown): SessionData {
  const session = data as SessionData

  for (const msg of session.messages) {
    if (msg.role !== 'user') continue
    const text = extractTextFromSerializableContent(msg.content).trim()
    if (text !== '') {
      return {
        ...session,
        schemaVersion: 5,
        title: generateSessionTitleFromText(text),
        titleSource: 'generated'
      }
    }
  }

  return {
    ...session,
    schemaVersion: 5,
    title: SESSION_MIGRATED_EMPTY_TITLE,
    titleSource: 'placeholder'
  }
}

/**
 * v5 → v6：Mode 去掉 auto。
 * mode==='auto' → default，并尽量把默认权限模式写成 auto（保留习惯）。
 */
function migrateV5ToV6(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    mode: normalizeLegacyMode(session.mode),
    schemaVersion: 6
  }
}

/**
 * v6 → v7：引入 grantedSkillRoots（会话级 skill 可读根）。
 * 旧会话无此字段即可；运行时按需写入。
 */
function migrateV6ToV7(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 7
  }
}

/**
 * v7 → v8：消息以有序 blocks 为唯一事实源。
 *
 * 只升级会话级 schemaVersion；单条消息的 blocks 投影在加载时按需完成
 * （normalizeMessageToBlocksSource），不强制启动时全量重写 messages.jsonl。
 */
function migrateV7ToV8(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 8
  }
}

/**
 * v8 → v9：引入可选 cacheRoutingKey。
 * 不在迁移时批量生成 key（避免无谓写盘）；首次需要时由 SessionStore 懒生成。
 * 不重写 messages.jsonl，不改 session id / 分支 / checkpoint 语义。
 */
function migrateV8ToV9(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 9
  }
}

/**
 * v9 → v10：为正式 child session lineage 引入 discriminated session kind。
 * v9 是发布前的普通会话格式，因此一律归一为 primary，并丢弃不可信的伪 metadata。
 */
function migrateV9ToV10(data: unknown): SessionData {
  const session = data as SessionData
  const { kind: _kind, subagent: _subagent, ...primary } = session
  return {
    ...primary,
    schemaVersion: 10,
    kind: 'primary'
  }
}

/**
 * v10 → v11：引入可选 reasoningEffortOverride（会话思考强度覆盖）。
 * 旧会话无此字段即无覆盖，运行时按需写入，无需数据重写。
 */
function migrateV10ToV11(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 11
  }
}

/**
 * v11 → v12：引入可选 composeStages（compose 生命周期阶段表）。
 * 旧会话无此字段即无阶段表，运行时按需懒创建，无需数据重写。
 */
function migrateV11ToV12(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 12
  }
}

/**
 * v12 → v13：引入可选 composeReviewLoops（审查回退开发循环计数）。
 * 旧会话无此字段即视为 0，仅升级 schemaVersion，无需数据重写。
 */
function migrateV12ToV13(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 13
  }
}

/**
 * v13 → v14：引入可选 composePlanApproval（计划阶段确认门状态）。
 * 旧会话无此字段即视为 pending，仅升级 schemaVersion，无需数据重写。
 */
function migrateV13ToV14(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 14
  }
}

/**
 * v14 → v15：引入可选 toolAvailability（会话级工具组激活态）。
 * 旧会话无此字段时由消息 marker 回填；非法 / 未知版本字段在恢复入口被忽略，
 * 因此迁移不做数据清洗，仅升级 schemaVersion。
 */
function migrateV14ToV15(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 15
  }
}

/** 旧会话不得因升级自动增加工具面，因此代码索引快照固定迁移为关闭。 */
function migrateV15ToV16(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 16,
    codeIndexEnabled: false
  }
}

/** 旧会话继承迁移后设置中的默认权限模式。 */
export function migrateV16ToV17(
  data: unknown,
  permissionMode: PermissionMode = loadDefaultPermissionMode()
): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 17,
    permissionMode
  }
}

/** 历史子会话借用 plan 表达只读上限；能力上限已有独立字段后统一回到默认产品模式。 */
export function migrateV17ToV18(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 18,
    ...(session.kind === 'subagent' && session.mode === 'plan'
      ? { mode: 'default' as const }
      : {})
  }
}

/** v18 → v19：仅升级 schemaVersion；旧阶段表已由 v23 迁移移除。 */
export function migrateV18ToV19(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 19
  }
}

/** v19 → v20：引入可选 controlIntent；旧会话无此字段即无意图，无需数据重写。 */
export function migrateV19ToV20(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 20
  }
}

/**
 * v20 → v21：引入可选 modelOverride（会话级模型覆盖）。
 * 旧会话无此字段即跟随全局最近选择，运行时按需写入，无需数据重写。
 */
export function migrateV20ToV21(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 21
  }
}

/** v21 → v22：引入 learn mode；既有 default/plan/compose 语义不变。 */
export function migrateV21ToV22(data: unknown): SessionData {
  const session = data as SessionData
  return {
    ...session,
    schemaVersion: 22
  }
}

/**
 * v22 → v23：XForge compose 收敛为领航 pilot。
 * 旧阶段表、回退计数与计划确认门不再有执行方，随迁移一次性移除；
 * 消息、待办、active plan、Diff、图片与 Artifact 不受影响。
 */
export function migrateV22ToV23(data: unknown): SessionData {
  const { mode } = data as { mode: unknown }
  const {
    composeStages: _composeStages,
    composeReviewLoops: _composeReviewLoops,
    composePlanApproval: _composePlanApproval,
    ...rest
  } = data as SessionData & {
    composeStages?: unknown
    composeReviewLoops?: unknown
    composePlanApproval?: unknown
  }
  return {
    ...rest,
    schemaVersion: 23,
    mode: parseStrictMode(mode === 'compose' ? 'pilot' : mode)
  }
}

function loadDefaultPermissionMode(): PermissionMode {
  try {
    return loadNovaSettings().defaultPermissionMode
  } catch {
    return 'auto'
  }
}

type UnknownObject = { [propertyName: string]: unknown }

function isPlainObject(value: unknown): value is UnknownObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isOptionalNonEmptyString(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value)
}

function isSubagentOrigin(value: unknown): value is SubagentOrigin {
  if (!isPlainObject(value)) return false
  if (value.kind === 'task_tool') {
    return (
      isNonEmptyString(value.parentMessageId) &&
      isNonEmptyString(value.parentToolCallId)
    )
  }
  if (value.kind === 'workflow') {
    return (
      isNonEmptyString(value.workflowRunId) &&
      isNonEmptyString(value.phase) &&
      isNonEmptyString(value.parentMessageId) &&
      isNonEmptyString(value.parentToolCallId) &&
      (value.occurrence === undefined ||
        (Number.isInteger(value.occurrence) && (value.occurrence as number) >= 0)) &&
      isOptionalNonEmptyString(value.taskId) &&
      isOptionalNonEmptyString(value.batchId)
    )
  }
  if (value.kind === 'skill_fork') {
    return (
      isNonEmptyString(value.parentMessageId) &&
      isOptionalNonEmptyString(value.parentToolCallId) &&
      isNonEmptyString(value.skillName)
    )
  }
  return false
}

function isSubagentProfileSnapshot(value: unknown): value is SubagentProfileSnapshot {
  if (!isPlainObject(value)) return false
  const maxToolRounds = value.maxToolRounds
  if (
    !isNonEmptyString(value.profileId) ||
    !isNonEmptyString(value.name) ||
    typeof value.description !== 'string' ||
    typeof value.systemPrompt !== 'string' ||
    !Array.isArray(value.toolNames) ||
    !value.toolNames.every(isNonEmptyString) ||
    (value.skillRoots !== undefined &&
      (!Array.isArray(value.skillRoots) ||
        value.skillRoots.length > 16 ||
        !value.skillRoots.every(isNonEmptyString))) ||
    (value.permissionCeiling !== 'read_only' && value.permissionCeiling !== 'workspace_write') ||
    typeof maxToolRounds !== 'number' ||
    !Number.isInteger(maxToolRounds) ||
    maxToolRounds <= 0 ||
    (value.contextWindow !== undefined &&
      (typeof value.contextWindow !== 'number' ||
        !Number.isInteger(value.contextWindow) ||
        value.contextWindow <= 0)) ||
    !isNonEmptyString(value.configHash)
  ) {
    return false
  }

  if (value.model === undefined) return true
  return isSubagentProfileModel(value.model)
}


function isSubagentProfileModel(
  value: unknown
): value is SubagentProfileSnapshot['model'] {
  if (!isPlainObject(value) || !isNonEmptyString(value.providerId)) return false
  if (value.providerID !== undefined || value.modelID !== undefined) return false
  if (value.modelEntryId !== undefined) {
    return (
      value.modelId === undefined &&
      isNonEmptyString(value.modelEntryId) &&
      (value.reasoningEffort === undefined || isReasoningEffort(value.reasoningEffort))
    )
  }
  return isNonEmptyString(value.modelId)
}

function isSubagentSessionHeader(value: unknown): value is SubagentSessionHeader {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.providerId) &&
    isNonEmptyString(value.modelEntryId) &&
    isNonEmptyString(value.modelId) &&
    isReasoningEffort(value.reasoningEffort)
  )
}

function isSubagentPresentation(value: unknown): value is SubagentPresentation {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.nickname) &&
    isNonEmptyString(value.title) &&
    Array.from(value.nickname).length <= SUBAGENT_NICKNAME_MAX_LENGTH &&
    Array.from(value.title).length <= SESSION_TITLE_MAX_LENGTH
  )
}

function isSubagentSessionMetadata(value: unknown): value is SubagentSessionMetadata {
  if (!isPlainObject(value) || !isPlainObject(value.lineage)) return false
  const { lineage } = value
  const depth = lineage.depth
  if (!isSubagentOrigin(lineage.origin) || !isSubagentProfileSnapshot(value.profile)) {
    return false
  }
  const skillRoots = value.profile.skillRoots ?? []
  if (
    skillRoots.length > 0 &&
    (lineage.origin.kind !== 'skill_fork' || skillRoots.some((root) => !path.isAbsolute(root)))
  ) {
    return false
  }
  if (value.header !== undefined && !isSubagentSessionHeader(value.header)) return false
  if (value.presentation !== undefined && !isSubagentPresentation(value.presentation)) return false
  return (
    isNonEmptyString(lineage.parentSessionId) &&
    isNonEmptyString(lineage.parentRunId) &&
    isNonEmptyString(lineage.rootRunId) &&
    typeof depth === 'number' &&
    Number.isInteger(depth) &&
    depth >= 0 &&
    isNonEmptyString(lineage.spawnKey) &&
    isNonEmptyString(lineage.spawnRunId)
  )
}

/** Validate the persisted v10 discriminant before business code can consume it. */
function assertValidSessionKind(value: unknown): asserts value is SessionData {
  if (!isPlainObject(value)) {
    throw new Error('会话 v10 数据必须是对象')
  }

  if (value.kind === 'primary') {
    if (Object.prototype.hasOwnProperty.call(value, 'subagent')) {
      throw new Error('primary 会话不得携带 subagent metadata')
    }
    return
  }

  if (value.kind === 'subagent' && isSubagentSessionMetadata(value.subagent)) {
    return
  }

  throw new Error('subagent 会话必须携带合法的 subagent metadata')
}

function normalizeAvailablePermissionMode(value: unknown): PermissionMode {
  if (value === 'request_approval' || value === 'auto' || value === 'full_access') return value
  throw new Error('会话必须携带合法的 permissionMode')
}

/** 旧字面量 auto → default；旧 compose → pilot；非法值兜底 default */
function normalizeLegacyMode(mode: unknown): Mode {
  if (mode === 'plan' || mode === 'default' || mode === 'pilot') return mode
  if (mode === 'compose') return 'pilot'
  if (mode === 'auto') {
    tryPromoteDefaultPermissionModeToAuto()
    return 'default'
  }
  return 'default'
}

/** 会话从 auto 迁出时，尽量把全局策略写成 auto（失败不阻断迁移） */
function tryPromoteDefaultPermissionModeToAuto(): void {
  try {
    const settings = loadNovaSettings()
    if (settings.defaultPermissionMode === 'auto') return
    saveNovaSettings({ defaultPermissionMode: 'auto' })
  } catch {
    /* ignore */
  }
}

/** 迁移函数链：索引 = 起始版本 */
const MIGRATIONS: Array<(data: unknown) => SessionData> = [
  migrateV0ToV1, // v0 → v1
  migrateV1ToV2, // v1 → v2
  migrateV2ToV3, // v2 → v3
  migrateV3ToV4, // v3 → v4
  migrateV4ToV5, // v4 → v5
  migrateV5ToV6, // v5 → v6
  migrateV6ToV7, // v6 → v7
  migrateV7ToV8, // v7 → v8
  migrateV8ToV9, // v8 → v9
  migrateV9ToV10, // v9 → v10
  migrateV10ToV11, // v10 → v11
  migrateV11ToV12, // v11 → v12
  migrateV12ToV13, // v12 → v13
  migrateV13ToV14, // v13 → v14
  migrateV14ToV15, // v14 → v15
  migrateV15ToV16, // v15 → v16
  migrateV16ToV17, // v16 → v17
  migrateV17ToV18, // v17 → v18
  migrateV18ToV19, // v18 → v19
  migrateV19ToV20, // v19 → v20
  migrateV20ToV21, // v20 → v21
  migrateV21ToV22, // v21 → v22
  migrateV22ToV23 // v22 → v23
]

/**
 * 把任意未知结构的会话数据迁移到 CURRENT_SESSION_SCHEMA_VERSION。
 *
 * - 无 schemaVersion 或 schemaVersion < CURRENT：顺序应用迁移链。
 * - schemaVersion === CURRENT：校验当前 discriminated session contract 后返回。
 * - schemaVersion > CURRENT：fail closed，绝不把未来数据错误降级为当前版本。
 */
export function migrateSessionData(data: unknown): SessionData {
  const raw = (data ?? {}) as Record<string, unknown>
  const rawVersion = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 0

  if (rawVersion > CURRENT_SESSION_SCHEMA_VERSION) {
    throw new Error(
      `会话 schemaVersion ${rawVersion} 高于当前支持的 ${CURRENT_SESSION_SCHEMA_VERSION}，拒绝降级读取`
    )
  }

  // 已经是当前版本：补全树字段后校验 discriminated metadata。
  if (rawVersion === CURRENT_SESSION_SCHEMA_VERSION) {
    const session = raw as unknown as SessionData
    const messages = Array.isArray(session.messages) ? session.messages : []
    const withTree =
      messages.length > 0 && messages.some(m => m.parentId === undefined)
        ? migrateV3ToV4({ ...session, messages }).messages
        : messages
    const result: SessionData = {
      ...session,
      messages: withTree,
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
      mode: parseStrictMode(session.mode),
      currentLeafId: session.currentLeafId ?? withTree.at(-1)?.id ?? null,
      permissionMode: normalizeAvailablePermissionMode(session.permissionMode),
      codeIndexEnabled: session.codeIndexEnabled === true
    }
    normalizeMemoryFields(result, raw)
    assertValidSessionKind(result)
    return result
  }

  // 从 rawVersion 顺序迁移到 CURRENT。
  // 空 v3/v4 会话的 session.json 不含 messages 字段（消息在 messages.jsonl，空会话则连该文件也没有），
  // 迁移链各步（如 v4→v5 取标题）假定 messages 为数组，这里先补齐空数组。
  let current: unknown = Array.isArray(raw.messages) ? raw : { ...raw, messages: [] }
  for (let v = rawVersion; v < MIGRATIONS.length; v++) {
    const migrate = MIGRATIONS[v]
    if (migrate) {
      current = migrate(current)
    }
  }

  const migrated = current as unknown as SessionData
  const messages = Array.isArray(migrated.messages) ? migrated.messages : []
  const result: SessionData = {
    ...migrated,
    schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
    mode: parseStrictMode(migrated.mode),
    messages,
    currentLeafId: migrated.currentLeafId ?? messages.at(-1)?.id ?? null,
    permissionMode: normalizeAvailablePermissionMode(migrated.permissionMode),
    codeIndexEnabled: migrated.codeIndexEnabled === true
  }
  normalizeMemoryFields(result, raw)
  assertValidSessionKind(result)
  return result
}

function normalizeMemoryFields(session: SessionData, raw: Record<string, unknown>): void {
  delete session.memorySnapshot
  try {
    const snapshot = decodeMemorySnapshot(raw.memorySnapshot)
    if (snapshot) session.memorySnapshot = snapshot
  } catch { console.warn('[SessionStore] invalid memory snapshot ignored') }
  delete session.memoryOptOut
  if (typeof raw.memoryOptOut === 'boolean') session.memoryOptOut = raw.memoryOptOut
  else if (raw.memoryOptOut !== undefined) console.warn('[SessionStore] invalid memory opt-out ignored')
}

export interface SessionMigrationIo {
  readFile(filePath: string): string
  atomicWrite(filePath: string, content: string): void
  copyFile(source: string, destination: string): void
}

const defaultMigrationIo: SessionMigrationIo = {
  readFile: filePath => fs.readFileSync(filePath, 'utf8'),
  atomicWrite: (filePath, content) => atomicWriteFileSync(filePath, content, 'utf8'),
  copyFile: (source, destination) => atomicCreateFileSync(destination, fs.readFileSync(source))
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 备份只在首次迁移创建；中断重跑不得用已迁移内容覆盖原始备份。 */
function backupBeforeMigration(
  io: SessionMigrationIo,
  source: string,
  destination: string,
  sessionId: string,
  label: string
): void {
  try {
    io.copyFile(source, destination)
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return
    throw new SessionFileError(
      'io-error',
      `会话 ${sessionId} 迁移前备份 ${label} 失败，已中止: ${errorMessage(error)}`
    )
  }
}

function migrateMetadataOrCorrupt(sessionId: string, input: unknown): SessionData {
  try {
    return migrateSessionData(input)
  } catch (error) {
    throw new SessionFileError('corrupt-metadata', `会话 ${sessionId} 的元数据不合法: ${errorMessage(error)}`)
  }
}

/** 消息文件先落盘，元数据版本号最后提交；旧元数据可安全驱动重跑。 */
export function migrateSessionFile(
  sessionsDir: string,
  sessionId: string,
  io: SessionMigrationIo = defaultMigrationIo
): SessionData | null {
  if (!sessionId || sessionId.includes('..') || sessionId.includes('/') || sessionId.includes('\\')) {
    throw new Error(`非法 sessionId，拒绝迁移: ${sessionId}`)
  }
  const sessionDir = path.join(sessionsDir, sessionId)
  const filePath = path.join(sessionDir, SESSION_DATA_FILE)

  let rawText: string
  try {
    rawText = io.readFile(filePath)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw new SessionFileError('io-error', `会话 ${sessionId} 的元数据读取失败: ${errorMessage(error)}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    throw new SessionFileError(
      'corrupt-metadata',
      `会话 ${sessionId} 的 JSON 解析失败，无法迁移: ${errorMessage(error)}`
    )
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SessionFileError('corrupt-metadata', `会话 ${sessionId} 的元数据必须是对象`)
  }
  const rawObj = parsed as Record<string, unknown>
  const rawVersion = typeof rawObj.schemaVersion === 'number' ? rawObj.schemaVersion : 0
  if (rawVersion > CURRENT_SESSION_SCHEMA_VERSION) {
    throw new SessionFileError(
      'version-too-new',
      `会话 ${sessionId} 的 schemaVersion ${rawVersion} 高于当前支持的 ${CURRENT_SESSION_SCHEMA_VERSION}，拒绝降级读取`
    )
  }
  if (typeof rawObj.id !== 'string' || rawObj.id !== sessionId ||
      typeof rawObj.workspaceRoot !== 'string' || !rawObj.workspaceRoot ||
      !Number.isSafeInteger(rawVersion) || rawVersion < 0) {
    throw new SessionFileError('corrupt-metadata', `会话 ${sessionId} 的元数据身份或版本不合法`)
  }

  const inlineMessages = Array.isArray(rawObj.messages) ? rawObj.messages : []
  const shouldReadMessages = rawVersion < CURRENT_SESSION_SCHEMA_VERSION ||
    typeof rawObj.messageCount !== 'number'
  const jsonl = shouldReadMessages
    ? inspectSessionMessages(path.join(sessionDir, SESSION_MESSAGES_FILE), io.readFile)
    : undefined
  const onDiskMessages = jsonl ? requireReadableMessages(sessionId, jsonl) : []

  let inputForMigration: unknown = parsed
  if (inlineMessages.length === 0 && onDiskMessages.length > 0) {
    inputForMigration = { ...rawObj, messages: onDiskMessages }
  }

  if (rawVersion === CURRENT_SESSION_SCHEMA_VERSION) {
    const migrated = migrateMetadataOrCorrupt(sessionId, inputForMigration)
    if (typeof migrated.messageCount !== 'number') {
      const leafId = resolveCurrentLeafId(migrated.messages, migrated.currentLeafId)
      const withCount = {
        ...migrated,
        messageCount: computeActivePath(migrated.messages, leafId).length
      }
      try {
        const { messages: _messages, ...metadata } = withCount
        io.atomicWrite(filePath, JSON.stringify(metadata, null, 2))
      } catch {
        // 列表仍可从消息树重算，缓存补写失败不阻断读取。
      }
      return withCount
    }
    return migrated
  }

  const messagesPath = path.join(sessionDir, SESSION_MESSAGES_FILE)
  backupBeforeMigration(io, filePath, path.join(sessionDir, SESSION_BACKUP_FILE), sessionId, SESSION_DATA_FILE)
  if (jsonl && jsonl.status !== 'missing') {
    backupBeforeMigration(
      io,
      messagesPath,
      `${messagesPath}.backup`,
      sessionId,
      SESSION_MESSAGES_FILE
    )
  }

  const migrated = migrateMetadataOrCorrupt(sessionId, inputForMigration)
  const messages = migrated.messages
  const leafId = resolveCurrentLeafId(messages, migrated.currentLeafId)
  migrated.messageCount = computeActivePath(messages, leafId).length

  const nextMessagesContent = messages.length > 0
    ? messages.map(message => JSON.stringify(message)).join('\n') + '\n'
    : ''
  if (inlineMessages.length > 0 &&
      (jsonl?.status === 'trailing-truncated' ||
        (jsonl?.status === 'valid' && jsonl.content !== nextMessagesContent))) {
    throw new SessionFileError('corrupt-messages', `会话 ${sessionId} 的内联消息与消息文件不一致，已保留两份记录`)
  }
  const shouldWriteMessages = (rawVersion <= 3 || inlineMessages.length > 0) && jsonl?.status !== 'trailing-truncated' &&
    (jsonl?.status !== 'missing' || messages.length > 0) &&
    nextMessagesContent !== (jsonl && 'content' in jsonl ? jsonl.content : null)
  if (shouldWriteMessages) {
    try {
      io.atomicWrite(messagesPath, nextMessagesContent)
    } catch (error) {
      throw new SessionFileError(
        'io-error',
        `会话 ${sessionId} 迁移后写入 messages.jsonl 失败，元数据尚未提交: ${errorMessage(error)}`
      )
    }
  }

  try {
    const { messages: _messages, ...metadata } = migrated
    io.atomicWrite(filePath, JSON.stringify(metadata, null, 2))
  } catch (error) {
    throw new SessionFileError(
      'io-error',
      `会话 ${sessionId} 迁移后提交元数据失败，可重新迁移恢复: ${errorMessage(error)}`
    )
  }

  return migrated
}

