import type {
  KnowledgeTreeProjectionView,
  LearningSourceCheck
} from '../../shared/learning/knowledgeProjection'
import { getLearningKnowledgeReaderOrNull } from './LearningDbHost'
import { readKnowledgeSource } from '../../runtime/learning/knowledge/evidence/WorkspaceEvidencePort'
import { loadIgnoreMatcher } from '../../runtime/workspace'

const MAX_SOURCE_CHECKS_PER_READ = 200
const STALENESS_CACHE_MS = 5_000
const stalenessCache = new Map<string, {
  revision: string | null
  expiresAt: number
  value: Promise<ReadonlySet<string>>
}>()

export function invalidateSourceStaleness(workspaceRoot: string): void {
  stalenessCache.delete(workspaceRoot)
}

async function findStaleNodeIds(workspaceRoot: string, nodeId?: string): Promise<ReadonlySet<string>> {
  const reader = getLearningKnowledgeReaderOrNull()
  if (!reader) return new Set()
  const checks = await reader.getSourceChecks(workspaceRoot)
  const relevant = checks
    .filter(check => !nodeId || check.nodeId === nodeId)
    .sort((a, b) => Number(b.hasChangeCandidate) - Number(a.hasChangeCandidate))
    .slice(0, MAX_SOURCE_CHECKS_PER_READ)
  const stale = new Set<string>()
  const checkedReceipts = new Map<string, boolean>()
  const ignoreMatcher = relevant.length > 0 ? await loadIgnoreMatcher(workspaceRoot) : undefined
  for (const check of relevant) {
    let changed = checkedReceipts.get(check.receiptId)
    if (changed === undefined) {
      const source: LearningSourceCheck = check
      const result = await readKnowledgeSource(workspaceRoot, source, ignoreMatcher)
      changed = result.ok ? result.changed : result.reason === 'missing'
      checkedReceipts.set(check.receiptId, changed)
    }
    if (changed) stale.add(check.nodeId)
  }
  return stale
}

export async function applySourceStaleness(
  workspaceRoot: string,
  tree: KnowledgeTreeProjectionView
): Promise<KnowledgeTreeProjectionView> {
  const stale = await findStaleNodeIds(workspaceRoot)
  if (stale.size === 0) return tree
  return {
    ...tree,
    nodes: tree.nodes.map(node => stale.has(node.nodeId) ? { ...node, materialStatus: 'stale' } : node)
  }
}

export async function applySourceStalenessCached(
  workspaceRoot: string,
  tree: KnowledgeTreeProjectionView
): Promise<KnowledgeTreeProjectionView> {
  const cached = stalenessCache.get(workspaceRoot)
  const hit = cached && cached.revision === tree.knowledgeRevision && cached.expiresAt > Date.now()
  const value = hit ? cached.value : findStaleNodeIds(workspaceRoot)
  if (!hit) {
    stalenessCache.set(workspaceRoot, {
      revision: tree.knowledgeRevision,
      expiresAt: Date.now() + STALENESS_CACHE_MS,
      value
    })
  }
  try {
    const stale = await value
    if (stale.size === 0) return tree
    return {
      ...tree,
      nodes: tree.nodes.map(node => stale.has(node.nodeId) ? { ...node, materialStatus: 'stale' } : node)
    }
  } catch (error) {
    stalenessCache.delete(workspaceRoot)
    throw error
  }
}

export async function isNodeSourceStale(workspaceRoot: string, nodeId: string): Promise<boolean> {
  return (await findStaleNodeIds(workspaceRoot, nodeId)).has(nodeId)
}
