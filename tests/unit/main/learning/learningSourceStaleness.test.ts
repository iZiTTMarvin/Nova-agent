import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LearningSourceCheck } from '../../../../src/shared/learning/knowledgeProjection'
import { applySourceStaleness } from '../../../../src/main/learning/LearningSourceStaleness'

let checks: LearningSourceCheck[] = []
vi.mock('../../../../src/main/learning/LearningDbHost', () => ({
  getLearningKnowledgeReaderOrNull: () => ({
    getSourceChecks: async () => checks
  })
}))

describe('学习出处过期核对', () => {
  let root = ''

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('候选记录本身不标过期；真实片段变化或丢失才标记', async () => {
    root = mkdtempSync(join(tmpdir(), 'nova-learning-stale-view-'))
    const file = join(root, 'src/db.ts')
    mkdirSync(dirname(file), { recursive: true })
    const original = 'export const save = true\n'
    writeFileSync(file, original)
    const check: LearningSourceCheck = {
      nodeId: 'node-save', receiptId: 'receipt-save', filePath: 'src/db.ts',
      startLine: 1, endLine: 1,
      snippetHash: createHash('sha256').update(original.trimEnd(), 'utf8').digest('hex'),
      hasChangeCandidate: true
    }
    checks = [check]
    const tree = {
      knowledgeRevision: 'rev-1', edges: [],
      nodes: [{
        nodeId: 'node-save', nodeRevision: 'nr-1', title: '保存', summary: '保存路径',
        materialStatus: 'verified' as const, navDimension: 'data_flow' as const, parentNodeId: null
      }]
    }
    expect((await applySourceStaleness(root, tree)).nodes[0]?.materialStatus).toBe('verified')
    writeFileSync(file, 'export const save = false\n')
    expect((await applySourceStaleness(root, tree)).nodes[0]?.materialStatus).toBe('stale')
    rmSync(file)
    expect((await applySourceStaleness(root, tree)).nodes[0]?.materialStatus).toBe('stale')
  })
})
