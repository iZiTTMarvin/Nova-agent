import { readFileSync, readdirSync, type Dirent } from 'node:fs'
import { isAbsolute, join, posix } from 'node:path'
import { getSessionStore } from '../services/SessionStoreHost'
import { isDevelopmentMode } from '../../shared/session/mode'
import { getFilesDir, getForwardDir, readManifest } from '../../runtime/checkpoints/manifest'
import type { CheckpointManifest } from '../../runtime/checkpoints/types'
import { decodeFileBuffer, generateUnifiedPatch } from '../../runtime/tools/editDiff'
import type {
  LearningChangeContext,
  LearningChangeResult,
  LearningChangeSummary
} from '../../shared/learning/changes'
import { normalizeWorkspaceForProject } from '../../runtime/learning/storage/workerCommand'

const MAX_RECENT_CHANGES = 30
const MAX_DIFF_FILES = 20
const MAX_LINES_PER_FILE = 240
const MAX_TOTAL_DIFF_LINES = 1_200
const MAX_DIFF_INPUT_LINES = 500

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap(block => {
    if (!block || typeof block !== 'object' || (block as { type?: unknown }).type !== 'text') return []
    const text = (block as { text?: unknown }).text
    return typeof text === 'string' ? [text] : []
  }).join('\n')
}

function manifestPaths(manifest: CheckpointManifest): string[] {
  return [...new Set([
    ...manifest.createdFiles,
    ...manifest.modifiedFiles,
    ...manifest.deletedFiles,
    ...(manifest.skippedFiles ?? []).map(file => file.path)
  ])].sort()
}

function firstSentence(text: string): string {
  const normalized = text.trim().replace(/\s+/g, ' ')
  if (!normalized) return ''
  const match = /^(.{1,160}?[。！？!?])(?:\s|$)/u.exec(normalized)
  return (match?.[1] ?? normalized).slice(0, 160)
}

function safeRelativePath(value: string): string | null {
  if (!value || value.includes('\0') || isAbsolute(value) || /^[a-z]:/i.test(value)) return null
  const normalized = posix.normalize(value.replace(/\\/g, '/')).replace(/^\.\//, '')
  return normalized === '..' || normalized.startsWith('../') || normalized === '.' ? null : normalized
}

function readSnapshot(path: string): string | null {
  try {
    return decodeFileBuffer(readFileSync(path)).text
  } catch {
    return null
  }
}

interface DiffBudget {
  omittedFileCount: number
  omittedLineCount: number
  totalLines: number
  hasBeforeSnapshots: boolean
}

function buildDiff(manifest: CheckpointManifest, checkpointRoot: string): Pick<LearningChangeContext, 'diffText' | 'omittedFileCount' | 'omittedLineCount' | 'hasBeforeSnapshots'> {
  const files = manifestPaths(manifest)
  const parts: string[] = []
  const budget: DiffBudget = {
    omittedFileCount: 0,
    omittedLineCount: 0,
    totalLines: 0,
    hasBeforeSnapshots: true
  }
  const beforeDir = getFilesDir(checkpointRoot, manifest.sessionId, manifest.messageId)
  const afterDir = getForwardDir(checkpointRoot, manifest.sessionId, manifest.messageId)

  for (const rawPath of files) {
    if (parts.length >= MAX_DIFF_FILES || budget.totalLines >= MAX_TOTAL_DIFF_LINES) {
      budget.omittedFileCount++
      continue
    }
    const filePath = safeRelativePath(rawPath)
    if (!filePath) {
      budget.omittedFileCount++
      budget.hasBeforeSnapshots = false
      continue
    }
    const created = manifest.createdFiles.includes(rawPath)
    const deleted = manifest.deletedFiles.includes(rawPath)
    const before = created ? '' : readSnapshot(join(beforeDir, ...filePath.split('/')))
    const after = deleted ? '' : readSnapshot(join(afterDir, ...filePath.split('/')))
    if (before === null || after === null) {
      budget.omittedFileCount++
      budget.hasBeforeSnapshots = false
      continue
    }
    const lineCount = before.split('\n').length + after.split('\n').length
    if (lineCount > MAX_DIFF_INPUT_LINES * 2) {
      budget.omittedFileCount++
      budget.omittedLineCount += lineCount
      continue
    }
    const patch = generateUnifiedPatch(filePath, before, after)
    if (!patch) continue
    const lines = patch.split('\n')
    const available = Math.min(
      MAX_LINES_PER_FILE,
      MAX_TOTAL_DIFF_LINES - budget.totalLines
    )
    const shown = lines.slice(0, available)
    const omitted = lines.length - shown.length
    budget.totalLines += shown.length
    budget.omittedLineCount += Math.max(0, omitted)
    if (omitted > 0) {
      shown.push(`… 此文件还有 ${omitted} 行差异未展示`)
      budget.totalLines++
    }
    parts.push(shown.join('\n'))
  }
  if ((manifest.skippedFiles?.length ?? 0) > 0) budget.hasBeforeSnapshots = false
  return {
    diffText: parts.join('\n\n'),
    omittedFileCount: budget.omittedFileCount,
    omittedLineCount: budget.omittedLineCount,
    hasBeforeSnapshots: budget.hasBeforeSnapshots
  }
}

function verifyNovaTurn(workspaceRoot: string, devSessionId: string, devMessageId: string) {
  const store = getSessionStore()
  const session = store.loadMetadata(devSessionId)
  if (!session || session.kind !== 'primary') return { ok: false as const, message: '找不到这次改动所在的开发会话' }
  if (!isDevelopmentMode(session.mode)) return { ok: false as const, message: '这条回复不在开发会话里' }
  if (normalizeWorkspaceForProject(session.workspaceRoot) !== normalizeWorkspaceForProject(workspaceRoot)) {
    return { ok: false as const, message: '这次改动不属于当前项目' }
  }
  const detail = store.load(devSessionId)
  const message = detail?.messages.find(item => item.id === devMessageId)
  if (!detail || !message) return { ok: false as const, message: '找不到这条开发回复' }
  if (message.role !== 'assistant') return { ok: false as const, message: '这条消息不是开发回复' }
  const manifest = readManifest(store.getSessionsDir(), devSessionId, devMessageId)
  if (!manifest || manifest.status !== 'active') return { ok: false as const, message: '这次改动没有检查点记录' }
  if (manifestPaths(manifest).length === 0) return { ok: false as const, message: '这条回复没有改过代码' }
  return { ok: true as const, detail, message, manifest }
}

export function loadNovaLearningChange(
  workspaceRoot: string,
  devSessionId: string,
  devMessageId: string
): LearningChangeResult {
  const verified = verifyNovaTurn(workspaceRoot, devSessionId, devMessageId)
  if (!verified.ok) return verified
  const { detail, message, manifest } = verified
  const request = detail.messages.find(item => item.id === message.parentId && item.role === 'user')
  const reason = request ? extractText(request.content).trim().slice(0, 400) : ''
  const title = firstSentence(reason) || detail.title || '一次开发改动'
  return {
    ok: true,
    context: {
      source: { source: 'nova_turn', devSessionId, devMessageId },
      title,
      reason,
      assistantExcerpt: extractText(message.content).trim().slice(0, 600),
      files: manifestPaths(manifest).flatMap(path => {
        const safe = safeRelativePath(path)
        return safe ? [safe] : []
      }),
      ...buildDiff(manifest, getSessionStore().getSessionsDir())
    }
  }
}

export function listNovaLearningChanges(workspaceRoot: string): LearningChangeSummary[] {
  const store = getSessionStore()
  const normalizedRoot = normalizeWorkspaceForProject(workspaceRoot)
  const changes: LearningChangeSummary[] = []
  for (const summary of store.listInternal()) {
    if (summary.kind !== 'primary' || !isDevelopmentMode(summary.mode)) continue
    if (normalizeWorkspaceForProject(summary.workspaceRoot) !== normalizedRoot) continue
    const sessionDir = join(store.getSessionsDir(), summary.id)
    let entries: Dirent<string>[]
    try {
      entries = readdirSync(sessionDir, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      continue
    }
    let detail: ReturnType<typeof store.load> | null = null
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const manifest = readManifest(store.getSessionsDir(), summary.id, entry.name)
      if (!manifest || manifest.status !== 'active' || manifestPaths(manifest).length === 0) continue
      detail ??= store.load(summary.id)
      const message = detail?.messages.find(item => item.id === manifest.messageId && item.role === 'assistant')
      if (!message) continue
      const request = detail?.messages.find(item => item.id === message.parentId && item.role === 'user')
      const reason = request ? extractText(request.content).trim() : ''
      const files = manifestPaths(manifest)
      changes.push({
        source: { source: 'nova_turn', devSessionId: summary.id, devMessageId: manifest.messageId },
        title: firstSentence(reason) || detail?.title || '一次开发改动',
        createdAt: manifest.createdAt,
        fileCount: files.length,
        hasCompleteDiff: !manifest.backupPruned && !manifest.forwardPruned && (manifest.skippedFiles?.length ?? 0) === 0
      })
    }
  }
  return changes.sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_RECENT_CHANGES)
}

export function findNovaTurnChangesForUserMessage(
  workspaceRoot: string,
  devSessionId: string,
  userMessageId: string
): { devMessageId: string; filePaths: string[] } | null {
  const store = getSessionStore()
  const session = store.loadMetadata(devSessionId)
  if (!session || session.kind !== 'primary' || !isDevelopmentMode(session.mode)) return null
  if (normalizeWorkspaceForProject(session.workspaceRoot) !== normalizeWorkspaceForProject(workspaceRoot)) return null
  const detail = store.load(devSessionId)
  if (!detail) return null
  const assistants = detail.messages.filter(message =>
    message.role === 'assistant' && message.parentId === userMessageId
  )
  for (const message of assistants.reverse()) {
    const manifest = readManifest(store.getSessionsDir(), devSessionId, message.id)
    if (!manifest || manifest.status !== 'active') continue
    const filePaths = manifestPaths(manifest).flatMap(path => {
      const safe = safeRelativePath(path)
      return safe ? [safe] : []
    })
    if (filePaths.length > 0) return { devMessageId: message.id, filePaths }
  }
  return null
}
