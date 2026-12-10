import type {
  LearningNodeMaterialResult,
  LearningSourceResult,
  LearningSurfaceProjection
} from '../../shared/learning/surface'
import { parseLearningCommand } from '../../shared/learning/command'
import type { LearningCommand, LearningCommandReceipt } from '../../shared/learning/command'
import {
  parseLearningProfileUpdate,
  type LearningProfile
} from '../../shared/learning/profile'
import type { LearningDeliveryPorts } from './LearningDelivery'
import {
  listNovaLearningChanges,
  loadNovaLearningChange,
  verifyNovaLearningChange
} from './LearningChangeHost'
import type { LearningProgress } from '../../runtime/learning/progress/LearningProgress'
import type { ProjectKnowledgeReader } from '../../runtime/learning/knowledge/ProjectKnowledgeReader'
import type { SendAgentMessageDeps } from '../agent/turn/AgentTurnService'
import { getSessionStore } from '../services/SessionStoreHost'
import {
  ensureLearningDatabaseReady,
  getLearnerProfileOrNull,
  getLearningKnowledgeReaderOrNull,
  getLearningProgressOrNull
} from './LearningDbHost'
import type {
  LearningChangeResult,
  LearningChangeSource,
  LearningChangeSummary
} from '../../shared/learning/changes'
import { listRecentGitChanges, loadGitLearningChange, verifyGitLearningChange } from '../services/gitService'
import { submitLearningCommandTurn } from './LearningHost'
import { cancelLearningBuild, getLearningBuildState, requestLearningBuild, setLearningBuildChangedListener } from './LearningKnowledgeHost'
import {
  readKnowledgeSource,
  readWorkspaceSourceSlice,
  summarizeWorkspaceLayout
} from '../../runtime/learning/knowledge/evidence/WorkspaceEvidencePort'
import type { ModelClient } from '../../runtime/model/ModelClient'
import { applySourceStalenessCached, invalidateSourceStaleness, isNodeSourceStale } from './LearningSourceStaleness'
import { recordLearningTopicSelection } from './LearningUsageDiagnostics'

let surfaceRevision = 0
let broadcaster: ((sessionId: string | null, workspaceRoot: string) => void) | null = null
const changeListCache = new Map<string, { expiresAt: number; value: Promise<LearningChangeSummary[]> }>()
const CHANGE_LIST_CACHE_MS = 15_000

export function setLearningSurfaceBroadcaster(fn: ((sessionId: string | null, workspaceRoot: string) => void) | null): void {
  broadcaster = fn
  // 大纲生成状态属于整个项目：同项目的学习会话都要刷新
  setLearningBuildChangedListener(fn ? workspaceRoot => {
    surfaceRevision += 1
    broadcaster?.(null, workspaceRoot)
  } : null)
}

/** 学习投影或停点写入后通知 Renderer 重新拉取；事件只是失效通知，不是第二份日志。 */
export function notifyLearningSurfaceChanged(sessionId: string): void {
  surfaceRevision += 1
  const session = getSessionStore().loadMetadata(sessionId)
  if (session) broadcaster?.(sessionId, session.workspaceRoot)
}

export function notifyLearningWorkspaceChanged(workspaceRoot: string): void {
  surfaceRevision += 1
  changeListCache.delete(workspaceRoot)
  invalidateSourceStaleness(workspaceRoot)
  broadcaster?.(null, workspaceRoot)
}

function requireLearnSession(sessionId: string): { sessionId: string; workspaceRoot: string } {
  const store = getSessionStore()
  const session = store.loadMetadata(sessionId)
  if (!session) {
    throw new Error('学习会话不存在')
  }
  if (session.kind !== 'primary') {
    throw new Error('子会话不能作为学习表面')
  }
  if (session.mode !== 'learn') {
    throw new Error('目标会话不是学习会话')
  }
  return { sessionId, workspaceRoot: session.workspaceRoot }
}

async function requireProgress(): Promise<LearningProgress> {
  await ensureLearningDatabaseReady()
  const progress = getLearningProgressOrNull()
  if (!progress) {
    throw new Error('学习数据库未就绪')
  }
  return progress
}

function requireKnowledgeReader(): ProjectKnowledgeReader {
  const reader = getLearningKnowledgeReaderOrNull()
  if (!reader) {
    throw new Error('学习数据库未就绪')
  }
  return reader
}

export async function loadLearningSurface(sessionId: string): Promise<LearningSurfaceProjection> {
  const { workspaceRoot } = requireLearnSession(sessionId)
  const progress = await requireProgress()
  const [surface, tree] = await Promise.all([
    progress.getSurface(workspaceRoot, sessionId),
    requireKnowledgeReader().getTreeProjection(workspaceRoot)
  ])
  return {
    sessionId,
    workspaceRoot,
    projectionRevision: surfaceRevision,
    cursorVersion: surface.cursorVersion,
    clearGeneration: surface.clearGeneration,
    selectedNodeId: surface.selectedNodeId,
    currentCheckpointId: surface.currentCheckpointId,
    questions: surface.questions,
    topicStarts: surface.topicStarts,
    nodeProgress: surface.nodeProgress,
    project: surface.project,
    profile: surface.profile,
    build: getLearningBuildState(workspaceRoot),
    tree: await applySourceStalenessCached(workspaceRoot, tree)
  }
}

export async function loadLearningNodeMaterial(
  sessionId: string,
  nodeId: string
): Promise<LearningNodeMaterialResult> {
  try {
    const { workspaceRoot } = requireLearnSession(sessionId)
    await requireProgress()
    const reader = getLearningKnowledgeReaderOrNull()
    if (!reader) {
      return { ok: false, message: '学习数据库未就绪' }
    }
    const material = await reader.getNodeMaterial(workspaceRoot, nodeId.trim())
    if (material && await isNodeSourceStale(workspaceRoot, material.nodeId)) {
      return { ok: true, material: { ...material, materialStatus: 'stale' } }
    }
    return { ok: true, material }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 保留同一来源校验入口；实际内容只从检查点清单与备份读取。 */
export function verifyDevLinkReference(
  workspaceRoot: string,
  devSessionId: string,
  devMessageId: string
): LearningChangeResult {
  return loadNovaLearningChange(workspaceRoot, devSessionId, devMessageId)
}

async function verifyChange(
  workspaceRoot: string,
  source: LearningChangeSource
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (source.source === 'nova_turn') {
    return verifyNovaLearningChange(workspaceRoot, source.devSessionId, source.devMessageId)
  }
  const verified = await verifyGitLearningChange(workspaceRoot, source.sha)
  return verified.ok ? { ok: true } : verified
}

async function loadChange(workspaceRoot: string, source: LearningChangeSource): Promise<LearningChangeResult> {
  if (source.source === 'nova_turn') {
    return loadNovaLearningChange(workspaceRoot, source.devSessionId, source.devMessageId)
  }
  return loadGitLearningChange(workspaceRoot, source.sha)
}

const initialProjectMapDeliveredSessions = new Set<string>()
const MAX_TRACKED_INITIAL_MAP_SESSIONS = 256

async function buildInitialProjectMap(workspaceRoot: string, sessionId: string): Promise<string | null> {
  if (initialProjectMapDeliveredSessions.has(sessionId)) {
    return null
  }
  // 仅查轻量元数据 messageCount，避免长学习会话每轮命令同步读取完整消息树
  const meta = getSessionStore().loadMetadata(sessionId)
  if ((meta?.messageCount ?? 0) >= 2) {
    initialProjectMapDeliveredSessions.add(sessionId)
    return null
  }
  const [layout, tree] = await Promise.all([
    summarizeWorkspaceLayout(workspaceRoot).catch(() => ({ rootFiles: [], directories: [] })),
    getLearningKnowledgeReaderOrNull()?.getTreeProjection(workspaceRoot).catch(() => null) ?? Promise.resolve(null)
  ])
  if (initialProjectMapDeliveredSessions.size >= MAX_TRACKED_INITIAL_MAP_SESSIONS) {
    const oldest = initialProjectMapDeliveredSessions.values().next().value
    if (oldest !== undefined) initialProjectMapDeliveredSessions.delete(oldest)
  }
  initialProjectMapDeliveredSessions.add(sessionId)
  const lines: string[] = []
  if (layout.directories.length > 0) {
    lines.push(`顶层目录: ${layout.directories.map(item => item.dir).join('；')}`)
  }
  if (layout.rootFiles.length > 0) {
    lines.push(`根目录文件: ${layout.rootFiles.join(', ')}`)
  }
  if (tree && tree.nodes.length > 0) {
    const titles = tree.nodes.slice(0, 15).map(node => node.title)
    const more = tree.nodes.length > titles.length ? ` 等 ${tree.nodes.length} 个主题` : ''
    lines.push(`已有大纲主题: ${titles.join('、')}${more}`)
  }
  if (lines.length === 0) return null
  return `[项目结构速览（首轮附带，定位实现时直接从相关目录切入）]\n${lines.join('\n')}`.slice(0, 900)
}

function createDeliveryPorts(workspaceRoot: string, sessionId: string): LearningDeliveryPorts {
  return {
    loadTopicTitle: async (nodeId) => {
      const reader = getLearningKnowledgeReaderOrNull()
      const material = reader ? await reader.getNodeMaterial(workspaceRoot, nodeId) : null
      return material?.title ?? null
    },
    loadChange: source => loadChange(workspaceRoot, source),
    loadSnapshot: async () => (await requireProgress()).getSnapshot(workspaceRoot, sessionId),
    loadInitialProjectMap: () => buildInitialProjectMap(workspaceRoot, sessionId),
    recordTopicSelection: async (nodeId, commandId) => {
      const repeat = await (await requireProgress()).getTopicRepeat(workspaceRoot, sessionId, nodeId, commandId)
      await recordLearningTopicSelection({ sessionId, commandId, ...repeat })
    }
  }
}

export async function listLearningChanges(sessionId: string): Promise<LearningChangeSummary[]> {
  const { workspaceRoot } = requireLearnSession(sessionId)
  const cached = changeListCache.get(workspaceRoot)
  if (cached && cached.expiresAt > Date.now()) return cached.value
  const value = (async () => {
    const [nova, git] = await Promise.all([
      listNovaLearningChanges(workspaceRoot),
      listRecentGitChanges(workspaceRoot)
    ])
    return [...nova, ...git].sort((a, b) => b.createdAt - a.createdAt).slice(0, 20)
  })()
  changeListCache.set(workspaceRoot, { expiresAt: Date.now() + CHANGE_LIST_CACHE_MS, value })
  try {
    return await value
  } catch (error) {
    changeListCache.delete(workspaceRoot)
    throw error
  }
}

/** 接纳即返回；进度与结果经 learning:surface-changed 通知 Renderer 重新拉取投影。 */
export function startLearningBuild(sessionId: string, model: ModelClient | null, nodeId?: string): void {
  const { workspaceRoot } = requireLearnSession(sessionId)
  if (nodeId !== undefined && (typeof nodeId !== 'string' || !nodeId.trim())) throw new Error('主题编号无效')
  requestLearningBuild(workspaceRoot, model, nodeId?.trim())
}

export function stopLearningBuild(sessionId: string): void {
  cancelLearningBuild(requireLearnSession(sessionId).workspaceRoot)
}

export async function loadLearningSource(sessionId: string, nodeId: string, receiptId: string): Promise<LearningSourceResult> {
  const { workspaceRoot } = requireLearnSession(sessionId)
  const result = await loadLearningNodeMaterial(sessionId, nodeId)
  if (!result.ok) return { ok: false, reason: 'unavailable', message: result.message }
  const source = result.material?.sources.find(item => item.receiptId === receiptId)
  if (!source) return { ok: false, reason: 'missing', message: '找不到这段代码了' }
  return readKnowledgeSource(workspaceRoot, source)
}

export async function loadLearningWorkspaceSlice(sessionId: string, fileRef: string): Promise<LearningSourceResult> {
  try {
    const { workspaceRoot } = requireLearnSession(sessionId)
    return await readWorkspaceSourceSlice(workspaceRoot, fileRef)
  } catch (error) {
    return { ok: false, reason: 'unavailable', message: error instanceof Error ? error.message : String(error) }
  }
}

export interface LearningSurfaceCommandInput {
  readonly sessionId: string
  readonly command: unknown
}

/**
 * 学习表面命令入口：Renderer 只提交未知载荷，所有资格校验与服务端解析在此完成。
 * 命令已落库而回答启动失败时也要通知：投影必须反映已接纳的事实。
 */
export async function submitLearningSurfaceCommand(
  input: LearningSurfaceCommandInput,
  deps: SendAgentMessageDeps
): Promise<LearningCommandReceipt> {
  const { sessionId } = input
  const command = parseLearningCommand(input.command)
  const { workspaceRoot } = requireLearnSession(sessionId)
  const scoped: LearningCommand = { ...command, sessionId }
  const ports = createDeliveryPorts(workspaceRoot, sessionId)

  // 改动来源在落库前做轻量存在性校验，避免提前算完整 diff 导致双倍开销
  if (scoped.action.type === 'explain_change') {
    const source: LearningChangeSource = scoped.action.source === 'nova_turn'
      ? { source: 'nova_turn', devSessionId: scoped.action.devSessionId, devMessageId: scoped.action.devMessageId }
      : { source: 'git_commit', sha: scoped.action.sha }
    const verified = await verifyChange(workspaceRoot, source)
    if (!verified.ok) return { ok: false, code: 'invalid', message: verified.message }
  }

  try {
    const applied = await submitLearningCommandTurn(
      await requireProgress(),
      workspaceRoot,
      scoped,
      ports,
      deps,
      () => notifyLearningSurfaceChanged(sessionId)
    )
    return applied.receipt
  } finally {
    notifyLearningSurfaceChanged(sessionId)
  }
}

async function requireProfile() {
  await ensureLearningDatabaseReady()
  const profile = getLearnerProfileOrNull()
  if (!profile) throw new Error('学习数据库未就绪')
  return profile
}

export async function updateLearningProfile(sessionId: string, input: unknown): Promise<LearningProfile> {
  requireLearnSession(sessionId)
  const updated = await (await requireProfile()).update(parseLearningProfileUpdate(input))
  notifyLearningSurfaceChanged(sessionId)
  return updated
}

export async function clearLearningProfile(sessionId: string): Promise<LearningProfile> {
  requireLearnSession(sessionId)
  const cleared = await (await requireProfile()).clear()
  notifyLearningSurfaceChanged(sessionId)
  return cleared
}

export async function dismissLearningProfileOnboarding(sessionId: string): Promise<void> {
  requireLearnSession(sessionId)
  await (await requireProfile()).dismissOnboarding()
}

export async function clearLearningProjectProgress(sessionId: string): Promise<void> {
  const { workspaceRoot } = requireLearnSession(sessionId)
  await (await requireProgress()).clearProjectRecords(workspaceRoot)
  surfaceRevision += 1
  broadcaster?.(null, workspaceRoot)
}
