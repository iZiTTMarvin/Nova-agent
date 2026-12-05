/**
 * 工作区只读取证：枚举可读文件、统计引用、按策略排序并切出候选片段。
 * 只产出按优先级排好的候选；装入多少由构建方按 token 预算决定。
 */
import { createHash, randomUUID } from 'node:crypto'
import { open, readdir } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import {
  LEARNING_DISCOVERY_MAX_ENTRIES,
  LEARNING_EVIDENCE_PER_FILE_MAX_BYTES,
  LEARNING_IMPORT_SCAN_BYTES,
  LEARNING_SKELETON_MAX_CANDIDATE_FRAGMENTS
} from '../../../../shared/learning/buildLimits'
import {
  canonicalizeExistingPath,
  classifyCredentialPath,
  createCanonicalPathCache,
  isPathWithinRoot,
  toWorkspaceRelativePath
} from '../../../permissions/pathAccess'
import { isPathSkipped, loadIgnoreMatcher, type IgnoreMatcher } from '../../../workspace'
import type { EvidenceFragment, EvidencePackage } from './evidenceTypes'
import { LEARNING_EVIDENCE_STRATEGY_VERSION } from './evidenceTypes'
import {
  CODE_EXTENSIONS,
  buildProjectLayout,
  evidenceFileKind,
  extractRelativeImports,
  isCodePath,
  isExcludedEvidencePath,
  packageEntryPaths,
  rankEvidenceCandidates,
  resolveRelativeImport,
  selectFragmentWindow,
  sliceLines
} from './evidenceStrategy'
import { isSensitiveRelativePath } from './sensitivePaths'
import { deriveProjectId, normalizeWorkspaceForProject } from '../../storage/workerCommand'

const TEXT_EXTENSIONS = new Set<string>([
  ...CODE_EXTENSIONS,
  '.json',
  '.md',
  '.toml',
  '.html',
  '.css',
  '.yaml',
  '.yml'
])

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 只读取上限内的前缀；二进制文件返回 null。 */
async function readCappedText(absPath: string, maxBytes: number): Promise<{ text: string } | null> {
  const handle = await open(absPath, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) return null
    const toRead = Math.min(stat.size, maxBytes)
    const buf = Buffer.alloc(toRead)
    if (toRead > 0) await handle.read(buf, 0, toRead, 0)
    if (isBinaryBuffer(buf)) return null
    let text = buf.toString('utf8')
    if (stat.size > maxBytes) text = text.replace(/\uFFFD$/, '')
    return { text }
  } finally {
    await handle.close()
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192))
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true
  }
  return false
}

const EVIDENCE_READ_CONCURRENCY = 12
const EVIDENCE_WALK_CONCURRENCY = 8

/** 有界并发映射：按槽位保序返回；任一阶段检测到 signal 取消即停止派发并抛错，防止迟到结果写回。 */
async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const laneCount = Math.min(Math.max(1, concurrency), items.length)

  const runLane = async (): Promise<void> => {
    while (nextIndex < items.length) {
      signal?.throwIfAborted()
      const idx = nextIndex++
      results[idx] = await worker(items[idx]!)
    }
  }

  await Promise.all(Array.from({ length: laneCount }, () => runLane()))
  signal?.throwIfAborted()
  return results
}

async function listReadableFiles(
  workspaceRoot: string,
  rootCanonPath: string,
  signal?: AbortSignal
): Promise<{ files: string[]; trustedAbsByRel: Map<string, string> }> {
  const ignore = await loadIgnoreMatcher(workspaceRoot)

  const found: string[] = []
  const trustedAbsByRel = new Map<string, string>()
  let visited = 0

  async function walk(absDir: string, relDir: string): Promise<void> {
    signal?.throwIfAborted()
    if (visited >= LEARNING_DISCOVERY_MAX_ENTRIES) return
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    const childDirs: Array<{ absPath: string; rel: string }> = []
    for (const entry of entries) {
      signal?.throwIfAborted()
      if (++visited > LEARNING_DISCOVERY_MAX_ENTRIES) break
      const name = entry.name
      if (isPathSkipped(name)) continue
      // Dirent.isDirectory/isFile 对符号链接均返回 false，因此已规范化的父目录下直接拼接天然无逃逸风险
      const rel = relDir ? `${relDir}/${name}` : name
      const absPath = join(absDir, name)
      if (entry.isDirectory()) {
        if (ignore(rel, true)) continue
        childDirs.push({ absPath, rel })
        continue
      }
      if (!entry.isFile()) continue
      if (ignore(rel, false)) continue
      if (isSensitiveRelativePath(rel)) continue
      const ext = name.includes('.') ? `.${name.split('.').pop()!.toLowerCase()}` : ''
      if (!TEXT_EXTENSIONS.has(ext)) continue
      found.push(rel)
      trustedAbsByRel.set(rel, absPath)
    }
    if (childDirs.length > 0 && visited < LEARNING_DISCOVERY_MAX_ENTRIES) {
      await mapBounded(
        childDirs,
        EVIDENCE_WALK_CONCURRENCY,
        dir => walk(dir.absPath, dir.rel),
        signal
      )
    }
  }

  await walk(rootCanonPath, '')
  signal?.throwIfAborted()
  found.sort()
  return { files: found, trustedAbsByRel }
}

export class WorkspaceEvidencePort {
  async collectSkeletonEvidence(params: {
    workspaceRoot: string
    focusRelativePaths?: readonly string[]
    restrictToFocus?: boolean
    signal?: AbortSignal
  }): Promise<EvidencePackage> {
    const normalizedRoot = normalizeWorkspaceForProject(params.workspaceRoot)
    const projectId = deriveProjectId(normalizedRoot)
    const cache = createCanonicalPathCache()
    const rootCanon = canonicalizeExistingPath(resolve(normalizedRoot), cache)
    if (!rootCanon.ok) {
      throw new Error('工作区路径无效')
    }
    const { files: discovered, trustedAbsByRel } = await listReadableFiles(
      normalizedRoot,
      rootCanon.path,
      params.signal
    )

    const readWithin = async (relPath: string, maxBytes: number): Promise<string | null> => {
      params.signal?.throwIfAborted()
      const trustedAbs = trustedAbsByRel.get(relPath)
      let targetPath: string
      if (trustedAbs) {
        targetPath = trustedAbs
      } else {
        const absPath = join(rootCanon.path, relPath.split('/').join(sep))
        const target = canonicalizeExistingPath(absPath, cache)
        if (!target.ok || !isPathWithinRoot(rootCanon.path, target.path)) return null
        targetPath = target.path
      }
      try {
        return (await readCappedText(targetPath, maxBytes))?.text ?? null
      } catch {
        return null
      }
    }

    const requested = new Set(params.focusRelativePaths?.map(path => path.replace(/\\/g, '/')))
    const files = params.restrictToFocus ? discovered.filter(path => requested.has(path)) : discovered
    const known = new Set(files)

    // 引用次数：对独立代码文件开头做有界并行读取，聚合结果严格确定
    const scanTargets = files.filter(path => isCodePath(path) && !isExcludedEvidencePath(path))
    const scannedImports = await mapBounded(
      scanTargets,
      EVIDENCE_READ_CONCURRENCY,
      async (path) => {
        const head = await readWithin(path, LEARNING_IMPORT_SCAN_BYTES)
        if (!head) return null
        return { path, specifiers: [...new Set(extractRelativeImports(head, path))] }
      },
      params.signal
    )
    const referenceCounts = new Map<string, number>()
    for (const item of scannedImports) {
      if (!item) continue
      for (const specifier of item.specifiers) {
        const target = resolveRelativeImport(item.path, specifier, known)
        if (target && target !== item.path) {
          referenceCounts.set(target, (referenceCounts.get(target) ?? 0) + 1)
        }
      }
    }
    const packageJson = known.has('package.json') ? await readWithin('package.json', LEARNING_EVIDENCE_PER_FILE_MAX_BYTES) : null
    const entryPaths = new Set(packageJson ? packageEntryPaths(packageJson, known) : [])

    const ranked = rankEvidenceCandidates({ paths: files, entryPaths, referenceCounts })
    const focus = new Set((params.focusRelativePaths ?? []).map(p => p.replace(/\\/g, '/')).filter(p => known.has(p)))

    const fragments: EvidenceFragment[] = []
    const collectedAt = Date.now()
    const taken = new Set<string>()
    const readCandidateFragment = async (relPath: string): Promise<EvidenceFragment | null> => {
      const content = await readWithin(relPath, LEARNING_EVIDENCE_PER_FILE_MAX_BYTES)
      if (!content?.trim()) return null
      const window = selectFragmentWindow(evidenceFileKind(relPath), content)
      if (!window?.text.trim()) return null
      return {
        sourceId: randomUUID(),
        relativePath: relPath,
        startLine: window.startLine,
        endLine: window.endLine,
        snippetText: window.text,
        contentHash: hashText(content),
        snippetHash: hashText(window.text),
        symbolLabel: window.symbolLabel,
        collectedAt
      }
    }

    const full = () => fragments.length >= LEARNING_SKELETON_MAX_CANDIDATE_FRAGMENTS
    const takeBatchOrdered = async (paths: readonly string[]): Promise<void> => {
      const unique: string[] = []
      for (const p of paths) {
        if (taken.has(p)) continue
        taken.add(p)
        unique.push(p)
      }
      if (unique.length === 0) return
      const results = await mapBounded(unique, EVIDENCE_READ_CONCURRENCY, readCandidateFragment, params.signal)
      for (const frag of results) {
        if (!frag) continue
        fragments.push(frag)
        if (full()) break
      }
    }

    // 1. 优先并行读取 focus 与根目录文档（head）
    await takeBatchOrdered([...focus, ...ranked.head])

    // 2. 按目录轮转并行读取：每轮各目录并发读 1 个候选，空壳/桶文件不占本轮目录名额
    const queues = ranked.groups.map(group => [...group])
    while (!full() && queues.some(queue => queue.length > 0)) {
      params.signal?.throwIfAborted()
      const pendingGroupIndices: number[] = []
      for (let g = 0; g < queues.length; g++) {
        if (queues[g]!.length > 0) pendingGroupIndices.push(g)
      }
      // 本轮并行填充各组；遇到空壳文件时仅对未命中的组补读下一候选，再按原目录序写入 fragments
      const roundWinners = new Map<number, EvidenceFragment>()
      let activeGroups = pendingGroupIndices
      while (activeGroups.length > 0) {
        params.signal?.throwIfAborted()
        const picks: Array<{ groupIdx: number; relPath: string }> = []
        for (const groupIdx of activeGroups) {
          const queue = queues[groupIdx]!
          while (queue.length > 0) {
            const candidate = queue.shift()!
            if (taken.has(candidate)) continue
            taken.add(candidate)
            picks.push({ groupIdx, relPath: candidate })
            break
          }
        }
        if (picks.length === 0) break
        const results = await mapBounded(
          picks,
          EVIDENCE_READ_CONCURRENCY,
          pick => readCandidateFragment(pick.relPath),
          params.signal
        )
        const nextRetryGroups: number[] = []
        for (let i = 0; i < picks.length; i++) {
          const frag = results[i]
          const groupIdx = picks[i]!.groupIdx
          if (frag) roundWinners.set(groupIdx, frag)
          else if (queues[groupIdx]!.length > 0) nextRetryGroups.push(groupIdx)
        }
        activeGroups = nextRetryGroups
      }
      for (const groupIdx of pendingGroupIndices) {
        const frag = roundWinners.get(groupIdx)
        if (!frag) continue
        fragments.push(frag)
        if (full()) break
      }
    }

    // 3. 剩余名额并行读取 tail 候选
    if (!full()) {
      let tailCursor = 0
      while (!full() && tailCursor < ranked.tail.length) {
        const need = LEARNING_SKELETON_MAX_CANDIDATE_FRAGMENTS - fragments.length
        const batch = ranked.tail.slice(tailCursor, tailCursor + Math.max(need, EVIDENCE_READ_CONCURRENCY))
        tailCursor += batch.length
        await takeBatchOrdered(batch)
      }
    }

    params.signal?.throwIfAborted()
    return {
      projectId,
      workspaceRoot: normalizedRoot,
      strategyVersion: LEARNING_EVIDENCE_STRATEGY_VERSION,
      fragments,
      projectLayout: buildProjectLayout(files),
      fingerprint: fingerprintOf(fragments)
    }
  }
}

export function fingerprintOf(fragments: readonly EvidenceFragment[]): string {
  return hashText(JSON.stringify(fragments.map(f => ({
    path: f.relativePath, startLine: f.startLine, endLine: f.endLine, snippetHash: f.snippetHash
  }))))
}

/** 只取前 count 个候选组成最终证据包；指纹随之重算。 */
export function takeEvidencePrefix(pkg: EvidencePackage, count: number): EvidencePackage {
  const fragments = pkg.fragments.slice(0, count)
  return { ...pkg, fragments, fingerprint: fingerprintOf(fragments) }
}

async function readSourceSlice(
  workspaceRoot: string,
  relativePath: string,
  startLine: number,
  endLine: number
): Promise<{ text: string; startLine: number } | null> {
  const cache = createCanonicalPathCache()
  const rootCanon = canonicalizeExistingPath(resolve(workspaceRoot), cache)
  if (!rootCanon.ok) return null
  const target = canonicalizeExistingPath(join(rootCanon.path, relativePath.split('/').join(sep)), cache)
  if (!target.ok || !isPathWithinRoot(rootCanon.path, target.path)) return null
  const capped = await readCappedText(target.path, LEARNING_EVIDENCE_PER_FILE_MAX_BYTES)
  if (!capped) return null
  const slice = sliceLines(capped.text, startLine, endLine)
  return { text: slice.text, startLine: slice.startLine }
}

/** 发布前复查：只比较记录行范围内的片段，文件别处的改动不算出处失效。 */
export async function verifyFragmentAgainstDisk(
  workspaceRoot: string,
  fragment: Pick<EvidenceFragment, 'relativePath' | 'startLine' | 'endLine' | 'snippetHash'>
): Promise<boolean> {
  try {
    const slice = await readSourceSlice(workspaceRoot, fragment.relativePath, fragment.startLine, fragment.endLine)
    return slice !== null && hashText(slice.text) === fragment.snippetHash
  } catch {
    return false
  }
}

const WORKSPACE_SLICE_DEFAULT_LINES = 80
const WORKSPACE_SLICE_MAX_LINES = 120
const WORKSPACE_LAYOUT_MAX_ROOT_FILES = 12
const WORKSPACE_LAYOUT_MAX_DIRS = 16

/** 解析 openui 节点里的 file 引用（支持 path、path:start、path:start-end、path#Lstart-Lend）。 */
export function parseWorkspaceFileRef(rawRef: string): {
  relativePath: string
  startLine: number
  endLine: number
} | null {
  const trimmed = rawRef.trim()
  if (!trimmed || trimmed.length > 300) return null
  let pathPart = trimmed
  let startLine = 1
  let endLine = WORKSPACE_SLICE_DEFAULT_LINES

  const hashMatch = /^(.*)#L(\d+)(?:-L?(\d+))?$/i.exec(trimmed)
  const colonMatch = !hashMatch ? /^(.*):(\d+)(?:-(\d+))?$/.exec(trimmed) : null
  const rangeMatch = hashMatch ?? colonMatch
  if (rangeMatch) {
    pathPart = rangeMatch[1]!.trim()
    const parsedStart = Number.parseInt(rangeMatch[2]!, 10)
    const parsedEnd = rangeMatch[3] ? Number.parseInt(rangeMatch[3], 10) : parsedStart + 60
    if (!Number.isFinite(parsedStart) || parsedStart < 1) return null
    startLine = parsedStart
    endLine = Math.max(startLine, Math.min(parsedEnd, startLine + WORKSPACE_SLICE_MAX_LINES - 1))
  }

  const normalized = pathPart.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return null
  const segments = normalized.split('/')
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) return null
  return { relativePath: normalized, startLine, endLine }
}

/** 轻量级工作区前两层结构速览（供学习首轮减少盲搜，不扫描深层子树、不读文件内容）。 */
export async function summarizeWorkspaceLayout(workspaceRoot: string): Promise<{
  rootFiles: string[]
  directories: Array<{ dir: string; childCount: number }>
}> {
  const cache = createCanonicalPathCache()
  const rootCanon = canonicalizeExistingPath(resolve(workspaceRoot), cache)
  if (!rootCanon.ok) return { rootFiles: [], directories: [] }
  const ignore = await loadIgnoreMatcher(workspaceRoot)

  let rootEntries: import('node:fs').Dirent[]
  try {
    rootEntries = await readdir(rootCanon.path, { withFileTypes: true })
  } catch {
    return { rootFiles: [], directories: [] }
  }

  const rootFiles: string[] = []
  const topDirs: string[] = []
  for (const entry of rootEntries) {
    const name = entry.name
    if (isPathSkipped(name)) continue
    if (entry.isDirectory()) {
      if (!ignore(name, true)) topDirs.push(name)
    } else if (entry.isFile()) {
      if (!ignore(name, false) && !isSensitiveRelativePath(name)) rootFiles.push(name)
    }
  }
  rootFiles.sort()
  topDirs.sort()

  const directories: Array<{ dir: string; childCount: number }> = []
  for (const top of topDirs.slice(0, WORKSPACE_LAYOUT_MAX_DIRS)) {
    let subEntries: import('node:fs').Dirent[]
    try {
      subEntries = await readdir(join(rootCanon.path, top), { withFileTypes: true })
    } catch {
      continue
    }
    let visibleCount = 0
    const subDirs: string[] = []
    for (const sub of subEntries) {
      if (isPathSkipped(sub.name)) continue
      const rel = `${top}/${sub.name}`
      if (sub.isDirectory()) {
        if (!ignore(rel, true)) {
          visibleCount += 1
          subDirs.push(sub.name)
        }
      } else if (sub.isFile()) {
        if (!ignore(rel, false) && !isSensitiveRelativePath(rel)) visibleCount += 1
      }
    }
    if (visibleCount === 0) continue
    subDirs.sort()
    const previewSubs = subDirs.slice(0, 4)
    const dirLabel = previewSubs.length > 0 ? `${top}/ (${previewSubs.join(', ')})` : `${top}/`
    directories.push({ dir: dirLabel, childCount: visibleCount })
  }

  return {
    rootFiles: rootFiles.slice(0, WORKSPACE_LAYOUT_MAX_ROOT_FILES),
    directories
  }
}

function hasSkippedPathSegment(relPath: string): boolean {
  return relPath.split('/').some(segment => segment.length > 0 && isPathSkipped(segment))
}

/** 供学习界面 openui 节点按需查看工作区源码片段；先完成规范化解析再对词法路径与真实目标双侧执行跳过目录、敏感路径、凭据与 gitignore 拦截。 */
export async function readWorkspaceSourceSlice(
  workspaceRoot: string,
  fileRef: string
): Promise<import('../../../../shared/learning/surface').LearningSourceResult> {
  const parsed = parseWorkspaceFileRef(fileRef)
  if (!parsed) {
    return { ok: false, reason: 'missing', message: '文件路径格式无效' }
  }
  try {
    const cache = createCanonicalPathCache()
    const rootCanon = canonicalizeExistingPath(resolve(workspaceRoot), cache)
    if (!rootCanon.ok) {
      return { ok: false, reason: 'missing', message: '工作区路径无效' }
    }
    const targetCanon = canonicalizeExistingPath(
      join(rootCanon.path, parsed.relativePath.split('/').join(sep)),
      cache
    )
    if (!targetCanon.ok) {
      return { ok: false, reason: 'missing', message: '找不到这段代码了' }
    }
    if (!isPathWithinRoot(rootCanon.path, targetCanon.path)) {
      return { ok: false, reason: 'denied', message: '这个文件不允许读取' }
    }
    const canonicalRelRaw = toWorkspaceRelativePath(rootCanon.path, targetCanon.path, cache)
    if (!canonicalRelRaw || canonicalRelRaw === '.') {
      return { ok: false, reason: 'denied', message: '这个文件不允许读取' }
    }
    const canonicalRel = canonicalRelRaw.replace(/\\/g, '/')
    const ignored = await loadIgnoreMatcher(workspaceRoot)
    const candidates = canonicalRel === parsed.relativePath
      ? [parsed.relativePath]
      : [parsed.relativePath, canonicalRel]

    if (
      classifyCredentialPath(targetCanon.path, { cache }).credential ||
      candidates.some(rel =>
        hasSkippedPathSegment(rel) ||
        isSensitiveRelativePath(rel) ||
        ignored(rel, false)
      )
    ) {
      return { ok: false, reason: 'denied', message: '这个文件不允许读取' }
    }

    const capped = await readCappedText(targetCanon.path, LEARNING_EVIDENCE_PER_FILE_MAX_BYTES)
    if (!capped) return { ok: false, reason: 'missing', message: '找不到这段代码了' }
    const slice = sliceLines(capped.text, parsed.startLine, parsed.endLine)
    return {
      ok: true,
      filePath: parsed.relativePath,
      startLine: slice.startLine,
      text: slice.text,
      changed: false
    }
  } catch (error) {
    return { ok: false, reason: 'missing', message: error instanceof Error ? error.message : String(error) }
  }
}

export async function readKnowledgeSource(
  workspaceRoot: string,
  source: import('../../../../shared/learning/knowledgeProjection').KnowledgeNodeSourceView,
  ignoreMatcher?: IgnoreMatcher
): Promise<import('../../../../shared/learning/surface').LearningSourceResult> {
  try {
    const ignored = ignoreMatcher ?? await loadIgnoreMatcher(workspaceRoot)
    if (isSensitiveRelativePath(source.filePath) || ignored(source.filePath, false)) {
      return { ok: false, reason: 'denied', message: '这个文件不允许读取' }
    }
    const slice = await readSourceSlice(workspaceRoot, source.filePath, source.startLine, source.endLine)
    if (!slice) return { ok: false, reason: 'missing', message: '找不到这段代码了' }
    return { ok: true, filePath: source.filePath, startLine: slice.startLine,
      text: slice.text, changed: hashText(slice.text) !== source.snippetHash }
  } catch (error) {
    return { ok: false, reason: 'missing', message: error instanceof Error ? error.message : String(error) }
  }
}
