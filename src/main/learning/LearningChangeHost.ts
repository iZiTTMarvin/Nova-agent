import { readFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, posix } from 'node:path'
import { getSessionStore } from '../services/SessionStoreHost'
import { isDevelopmentMode } from '../../shared/session/mode'
import { getFilesDir, getForwardDir, getManifestPath, readManifest } from '../../runtime/checkpoints/manifest'
import type { CheckpointManifest } from '../../runtime/checkpoints/types'
import { decodeFileBuffer, generateUnifiedPatch, lineDiff } from '../../runtime/tools/editDiff'
import {
  LARGE_CHANGE_FILE_THRESHOLD,
  summarizeChangedFilesByDirectory,
  type LearningChangeContext,
  type LearningChangeResult,
  type LearningChangeSummary
} from '../../shared/learning/changes'
import { normalizeWorkspaceForProject } from '../../runtime/learning/storage/workerCommand'

const MAX_RECENT_CHANGES = 20
const MAX_SCANNED_SESSIONS = 30
const MAX_DIFF_FILES = 20
const MAX_LINES_PER_FILE = 240
const MAX_TOTAL_DIFF_LINES = 1_200
const MAX_DIFF_INPUT_LINES = 500
const LARGE_FILE_CONTEXT_LINES = 3
const LARGE_FILE_SEGMENT_MAX_LINES = 300

interface HunkSegment {
  oldStartIdx: number
  oldLines: readonly string[]
  newStartIdx: number
  newLines: readonly string[]
}

/**
 * 为大文件构建有界 unified patch：
 * 1) O(N) 剥离公共前后缀；若变更跨度在预算内，直接对局部窗口做精确 LCS diff。
 * 2) 若大文件存在多处分散改动（头尾跨度超过单次 LCS 预算），基于两版中唯一出现的行做
 *    Patience 锚点分段，只对每个实际变更子区间生成带 3 行上下文的 hunk；单个超大重写段
 *    直接截取前后样本并显式标注省略行数，避免把 >1000 行大文件整份跳过。
 */
function buildBoundedUnifiedPatch(filePath: string, before: string, after: string): string {
  const beforeLines = before.split('\n')
  const afterLines = after.split('\n')

  if (beforeLines.length + afterLines.length <= MAX_DIFF_INPUT_LINES * 2) {
    return generateUnifiedPatch(filePath, lineDiff(before, after))
  }

  let prefix = 0
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix++
  }
  let endA = beforeLines.length
  let endB = afterLines.length
  while (endA > prefix && endB > prefix && beforeLines[endA - 1] === afterLines[endB - 1]) {
    endA--
    endB--
  }
  if (prefix === endA && prefix === endB) return ''

  const renderWindowHunks = (segments: readonly HunkSegment[]): string => {
    const hunks: string[] = []
    for (const seg of segments) {
      if (seg.oldLines.length === 0 && seg.newLines.length === 0) continue
      const ctxBeforeStart = Math.max(0, seg.oldStartIdx - LARGE_FILE_CONTEXT_LINES)
      const ctxBefore = beforeLines.slice(ctxBeforeStart, seg.oldStartIdx)
      const ctxAfterOldEnd = seg.oldStartIdx + seg.oldLines.length
      const ctxAfterEnd = Math.min(beforeLines.length, ctxAfterOldEnd + LARGE_FILE_CONTEXT_LINES)
      const ctxAfter = beforeLines.slice(ctxAfterOldEnd, ctxAfterEnd)

      const oldStart = ctxBeforeStart + 1
      const newStart = Math.max(0, seg.newStartIdx - ctxBefore.length) + 1

      if (seg.oldLines.length + seg.newLines.length <= MAX_DIFF_INPUT_LINES * 2) {
        const midDiff = lineDiff(
          seg.oldLines.length > 0 ? seg.oldLines.join('\n') : '',
          seg.newLines.length > 0 ? seg.newLines.join('\n') : ''
        )
        const normalizedMid =
          seg.oldLines.length === 0
            ? seg.newLines.map(line => `+${line}`)
            : seg.newLines.length === 0
              ? seg.oldLines.map(line => `-${line}`)
              : midDiff.map(d => `${d.op}${d.line}`)
        const body = [
          ...ctxBefore.map(line => ` ${line}`),
          ...normalizedMid,
          ...ctxAfter.map(line => ` ${line}`)
        ]
        const oldCount = ctxBefore.length + seg.oldLines.length + ctxAfter.length
        const newCount = ctxBefore.length + seg.newLines.length + ctxAfter.length
        hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${body.join('\n')}`)
      } else {
        // 单个变更段本身超大（如大段重写）：保留前部与后部真实变更并显式标注省略行数
        const half = Math.floor(LARGE_FILE_SEGMENT_MAX_LINES / 4)
        const oldHead = seg.oldLines.slice(0, half).map(line => `-${line}`)
        const oldTail = seg.oldLines.length > half * 2 ? seg.oldLines.slice(-half).map(line => `-${line}`) : seg.oldLines.slice(half).map(line => `-${line}`)
        const oldOmitted = Math.max(0, seg.oldLines.length - oldHead.length - oldTail.length)
        const newHead = seg.newLines.slice(0, half).map(line => `+${line}`)
        const newTail = seg.newLines.length > half * 2 ? seg.newLines.slice(-half).map(line => `+${line}`) : seg.newLines.slice(half).map(line => `+${line}`)
        const newOmitted = Math.max(0, seg.newLines.length - newHead.length - newTail.length)
        const body = [
          ...ctxBefore.map(line => ` ${line}`),
          ...oldHead,
          ...(oldOmitted > 0 ? [` … 已省略原文件中间 ${oldOmitted} 行`] : []),
          ...oldTail,
          ...newHead,
          ...(newOmitted > 0 ? [` … 已省略新文件中间 ${newOmitted} 行`] : []),
          ...newTail,
          ...ctxAfter.map(line => ` ${line}`)
        ]
        const oldCount = ctxBefore.length + seg.oldLines.length + ctxAfter.length
        const newCount = ctxBefore.length + seg.newLines.length + ctxAfter.length
        hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${body.join('\n')}`)
      }
    }
    if (hunks.length === 0) return ''
    return `--- a/${filePath}\n+++ b/${filePath}\n${hunks.join('\n')}`
  }

  // 情形 A：公共前后缀收窄后，实际变更跨度已足够小
  if (endA - prefix + (endB - prefix) <= MAX_DIFF_INPUT_LINES * 2) {
    return renderWindowHunks([{
      oldStartIdx: prefix,
      oldLines: beforeLines.slice(prefix, endA),
      newStartIdx: prefix,
      newLines: afterLines.slice(prefix, endB)
    }])
  }

  // 情形 B：大文件多处分散修改 —— 用两版均唯一出现的行作递增锚点切出局部变更段
  const oldCounts = new Map<string, number>()
  const oldIndex = new Map<string, number>()
  for (let i = prefix; i < endA; i++) {
    const line = beforeLines[i]!
    const count = (oldCounts.get(line) ?? 0) + 1
    oldCounts.set(line, count)
    if (count === 1) oldIndex.set(line, i)
  }
  const newCounts = new Map<string, number>()
  for (let j = prefix; j < endB; j++) {
    const line = afterLines[j]!
    newCounts.set(line, (newCounts.get(line) ?? 0) + 1)
  }

  const anchors: Array<{ oldIdx: number; newIdx: number }> = []
  let lastOldIdx = prefix - 1
  for (let j = prefix; j < endB; j++) {
    const line = afterLines[j]!
    if (newCounts.get(line) !== 1 || oldCounts.get(line) !== 1) continue
    const oi = oldIndex.get(line)!
    if (oi > lastOldIdx) {
      anchors.push({ oldIdx: oi, newIdx: j })
      lastOldIdx = oi
    }
  }

  const segments: HunkSegment[] = []
  let curA = prefix
  let curB = prefix
  for (const anchor of [...anchors, { oldIdx: endA, newIdx: endB }]) {
    let segStartA = curA
    let segStartB = curB
    while (
      segStartA < anchor.oldIdx &&
      segStartB < anchor.newIdx &&
      beforeLines[segStartA] === afterLines[segStartB]
    ) {
      segStartA++
      segStartB++
    }
    let segEndA = anchor.oldIdx
    let segEndB = anchor.newIdx
    while (
      segEndA > segStartA &&
      segEndB > segStartB &&
      beforeLines[segEndA - 1] === afterLines[segEndB - 1]
    ) {
      segEndA--
      segEndB--
    }
    if (segStartA < segEndA || segStartB < segEndB) {
      segments.push({
        oldStartIdx: segStartA,
        oldLines: beforeLines.slice(segStartA, segEndA),
        newStartIdx: segStartB,
        newLines: afterLines.slice(segStartB, segEndB)
      })
    }
    curA = anchor.oldIdx + 1
    curB = anchor.newIdx + 1
  }

  return renderWindowHunks(segments)
}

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
    const patch = buildBoundedUnifiedPatch(filePath, before, after)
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

/** 轻量来源校验：只核验会话、消息与检查点清单，不读取快照也不算 diff。 */
export function verifyNovaLearningChange(
  workspaceRoot: string,
  devSessionId: string,
  devMessageId: string
): { ok: true } | { ok: false; message: string } {
  const verified = verifyNovaTurn(workspaceRoot, devSessionId, devMessageId)
  return verified.ok ? { ok: true } : verified
}

const MAX_RUN_OUTPUTS = 3
const MAX_RUN_COMMAND_CHARS = 160
const MAX_RUN_OUTPUT_CHARS = 500
const ANSI_ESCAPE_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g

function extractPersistedRunOutputs(blocks: readonly import('../../shared/session/types').MessageBlock[] | undefined) {
  if (!blocks || blocks.length === 0) return []
  const collected: Array<{ command: string; output: string; failed?: boolean }> = []
  for (const block of blocks) {
    if (block.type !== 'tool') continue
    if (block.toolName !== 'bash' && block.toolName !== 'run_code') continue
    if (block.status !== 'success' && block.status !== 'error') continue
    const rawOutput = typeof block.result === 'string' ? block.result.replace(ANSI_ESCAPE_RE, '').trim() : ''
    if (!rawOutput) continue
    const rawCommand = block.toolName === 'bash'
      ? (typeof block.arguments.command === 'string' ? block.arguments.command : '')
      : (typeof block.arguments.code === 'string'
        ? `[${typeof block.arguments.language === 'string' ? block.arguments.language : 'code'}] ${block.arguments.code}`
        : block.toolName)
    const command = rawCommand.replace(/\s+/g, ' ').trim().slice(0, MAX_RUN_COMMAND_CHARS) || block.toolName
    const output = rawOutput.length > MAX_RUN_OUTPUT_CHARS
      ? `${rawOutput.slice(0, MAX_RUN_OUTPUT_CHARS)}…`
      : rawOutput
    collected.push({
      command,
      output,
      ...(block.status === 'error' ? { failed: true } : {})
    })
  }
  return collected.slice(-MAX_RUN_OUTPUTS)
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
  const files = manifestPaths(manifest).flatMap(path => {
    const safe = safeRelativePath(path)
    return safe ? [safe] : []
  })
  const runOutputs = extractPersistedRunOutputs(message.blocks)
  if (files.length > LARGE_CHANGE_FILE_THRESHOLD) {
    return {
      ok: true,
      context: {
        source: { source: 'nova_turn', devSessionId, devMessageId },
        title,
        reason,
        assistantExcerpt: extractText(message.content).trim().slice(0, 600),
        files: files.slice(0, 200),
        diffText: summarizeChangedFilesByDirectory(files),
        hasBeforeSnapshots: !manifest.backupPruned && !manifest.forwardPruned && (manifest.skippedFiles?.length ?? 0) === 0,
        omittedFileCount: files.length,
        omittedLineCount: 0,
        summaryOnly: true,
        totalFileCount: files.length,
        ...(runOutputs.length > 0 ? { runOutputs } : {})
      }
    }
  }
  return {
    ok: true,
    context: {
      source: { source: 'nova_turn', devSessionId, devMessageId },
      title,
      reason,
      assistantExcerpt: extractText(message.content).trim().slice(0, 600),
      files,
      ...buildDiff(manifest, getSessionStore().getSessionsDir()),
      ...(runOutputs.length > 0 ? { runOutputs } : {})
    }
  }
}

async function readManifestAsync(
  checkpointRoot: string,
  sessionId: string,
  messageId: string
): Promise<CheckpointManifest | null> {
  try {
    const raw = await readFile(getManifestPath(checkpointRoot, sessionId, messageId), 'utf-8')
    return JSON.parse(raw) as CheckpointManifest
  } catch {
    return null
  }
}

interface NovaChangeCandidate {
  readonly sessionId: string
  readonly sessionTitle: string | undefined
  readonly manifest: CheckpointManifest
  readonly fileCount: number
}

export async function listNovaLearningChanges(workspaceRoot: string): Promise<LearningChangeSummary[]> {
  const store = getSessionStore()
  const sessionsDir = store.getSessionsDir()
  const normalizedRoot = normalizeWorkspaceForProject(workspaceRoot)
  const devSessions = store.listInternal()
    .filter(summary =>
      summary.kind === 'primary' &&
      isDevelopmentMode(summary.mode) &&
      normalizeWorkspaceForProject(summary.workspaceRoot) === normalizedRoot
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_SCANNED_SESSIONS)

  const candidates: NovaChangeCandidate[] = []
  let cutoffCreatedAt = 0

  for (const summary of devSessions) {
    if (candidates.length >= MAX_RECENT_CHANGES && summary.updatedAt < cutoffCreatedAt) {
      break
    }
    const sessionDir = join(sessionsDir, summary.id)
    let entries
    try {
      entries = await readdir(sessionDir, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const manifest = await readManifestAsync(sessionsDir, summary.id, entry.name)
      if (!manifest || manifest.status !== 'active') continue
      const fileCount = manifestPaths(manifest).length
      if (fileCount === 0) continue
      candidates.push({
        sessionId: summary.id,
        sessionTitle: summary.title,
        manifest,
        fileCount
      })
    }
    if (candidates.length >= MAX_RECENT_CHANGES) {
      candidates.sort((a, b) => b.manifest.createdAt - a.manifest.createdAt)
      cutoffCreatedAt = candidates[MAX_RECENT_CHANGES - 1]!.manifest.createdAt
    }
  }

  candidates.sort((a, b) => b.manifest.createdAt - a.manifest.createdAt)
  const selected = candidates.slice(0, MAX_RECENT_CHANGES)
  const detailCache = new Map<string, ReturnType<typeof store.load>>()
  const changes: LearningChangeSummary[] = []

  for (const candidate of selected) {
    if (!detailCache.has(candidate.sessionId)) {
      // 让出事件循环，避免反序列化多个大历史会话连续阻塞主进程
      await new Promise<void>(resolve => setImmediate(resolve))
      detailCache.set(candidate.sessionId, store.load(candidate.sessionId))
    }
    const detail = detailCache.get(candidate.sessionId)
    const message = detail?.messages.find(
      item => item.id === candidate.manifest.messageId && item.role === 'assistant'
    )
    if (!message) continue
    const request = detail?.messages.find(item => item.id === message.parentId && item.role === 'user')
    const reason = request ? extractText(request.content).trim() : ''
    changes.push({
      source: {
        source: 'nova_turn',
        devSessionId: candidate.sessionId,
        devMessageId: candidate.manifest.messageId
      },
      title: firstSentence(reason) || detail?.title || candidate.sessionTitle || '一次开发改动',
      createdAt: candidate.manifest.createdAt,
      fileCount: candidate.fileCount,
      hasCompleteDiff:
        !candidate.manifest.backupPruned &&
        !candidate.manifest.forwardPruned &&
        (candidate.manifest.skippedFiles?.length ?? 0) === 0
    })
  }
  return changes
}

export function findNovaTurnChangesForUserMessage(
  workspaceRoot: string,
  devSessionId: string,
  userMessageId: string,
  devMessageId?: string
): { devMessageId: string; filePaths: string[] } | null {
  const store = getSessionStore()
  const session = store.loadMetadata(devSessionId)
  if (!session || session.kind !== 'primary' || !isDevelopmentMode(session.mode)) return null
  if (normalizeWorkspaceForProject(session.workspaceRoot) !== normalizeWorkspaceForProject(workspaceRoot)) return null
  if (devMessageId) {
    const manifest = readManifest(store.getSessionsDir(), devSessionId, devMessageId)
    if (!manifest || manifest.status !== 'active') return null
    const filePaths = manifestPaths(manifest).flatMap(path => {
      const safe = safeRelativePath(path)
      return safe ? [safe] : []
    })
    return filePaths.length > 0 ? { devMessageId, filePaths } : null
  }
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
