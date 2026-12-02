import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RequestBudgetAnchor } from '../../../../src/runtime/model/requestBudget'
import { SessionStore } from '../../../../src/runtime/sessions'
import { resetSessionIndexHostForTests } from '../../../../src/runtime/sessions/SessionIndexHost'

vi.mock('fs', async importOriginal => {
  const fs = await importOriginal<typeof import('fs')>()
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) }
})

const anchor = (revision: number): RequestBudgetAnchor => ({
  estimatorVersion: 5, revision, routeId: 'route', envelopeHash: 'a'.repeat(64),
  prefixHash: 'b'.repeat(64), messageCount: 1, serializedBytes: 100, budgetUnits: 30, inputTokens: 25,
  source: { purpose: 'main', routeId: 'route', physicalAttemptId: 'attempt', logicalRequestId: 'request' }
})

describe('上下文快照条件写入', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'nova-snapshot-storage-')) })
  afterEach(() => {
    resetSessionIndexHostForTests()
    rmSync(root, { recursive: true, force: true })
  })

  it('隔离损坏的账本后可写预算锚点，保留正式消息字节', () => {
    const store = new SessionStore(root)
    const { id } = store.create('/project')
    store.appendMessage(id, { id: 'u1', role: 'user', content: '正式消息', timestamp: 1 })
    const dir = join(root, 'sessions', id)
    const snapshot = join(dir, 'context-snapshot.json')
    const messages = join(dir, 'messages.jsonl')
    const original = readFileSync(messages)
    for (const cycle of [1, 2]) {
      writeFileSync(snapshot, '{')
      const reopened = new SessionStore(root)
      expect(reopened.saveBudgetAnchor(id, anchor(1), 0)).toBe(true)
      expect(new SessionStore(root).saveBudgetAnchor(id, anchor(2), 1)).toBe(true)
      expect(reopened.loadContextSnapshot(id)?.budgetAnchor).toEqual(anchor(2))
      expect(readFileSync(messages)).toEqual(original)
      const quarantined = readdirSync(dir).filter(name => name.startsWith('context-snapshot.json.corrupt-'))
      expect(quarantined).toHaveLength(cycle)
      for (const name of quarantined) expect(readFileSync(join(dir, name), 'utf8')).toBe('{')
    }
  })

  it.each([undefined, 2, 3, 99])('空账本和旧账本可写入，未知新版维持原样（%s）', version => {
    const store = new SessionStore(root)
    const { id } = store.create('/project')
    const dir = join(root, 'sessions', id)
    const file = join(dir, 'context-snapshot.json')
    const raw = JSON.stringify({ version, entries: [], state: null, tailFrom: null, revision: 0, updatedAt: 1 })
    if (version !== undefined) writeFileSync(file, raw)
    expect(store.saveBudgetAnchor(id, anchor(1), 0)).toBe(version !== 99)
    if (version === 99) expect(readFileSync(file, 'utf8')).toBe(raw)
    else expect(store.loadContextSnapshot(id)?.budgetAnchor).toEqual(anchor(1))
    expect(readdirSync(dir).filter(name => name.includes('.corrupt-'))).toEqual([])
  })

  it('读取 I/O 失败时保留账本，解除故障后可重试', () => {
    const store = new SessionStore(root)
    for (const cycle of [1, 2]) {
      const { id } = store.create(`/project/${cycle}`)
      const file = join(root, 'sessions', id, 'context-snapshot.json')
      mkdirSync(file)
      const marker = join(file, 'original')
      writeFileSync(marker, 'untouched')
      expect(store.saveBudgetAnchor(id, anchor(1), 0)).toBe(false)
      expect(readFileSync(marker, 'utf8')).toBe('untouched')
      unlinkSync(marker)
      rmdirSync(file)
      expect(store.saveBudgetAnchor(id, anchor(1), 0)).toBe(true)
    }
  })

  it('隔离前有另一实例写入新版账本时保留其完整 revision', async () => {
    const realFs = await vi.importActual<typeof import('fs')>('fs')
    const store = new SessionStore(root)
    const { id } = store.create('/project')
    const dir = join(root, 'sessions', id)
    const file = join(dir, 'context-snapshot.json')
    writeFileSync(file, '{')
    const other = new SessionStore(root)
    const newer = { version: 4, entries: [], state: null, tailFrom: null, revision: 2, updatedAt: 1, budgetAnchor: anchor(2) }
    const read = vi.mocked(readFileSync)
    let published = false
    read.mockImplementation((target, options) => {
      const original = realFs.readFileSync(target, options)
      if (target === file && !published) {
        published = true
        other.saveContextSnapshot(id, newer)
      }
      return original
    })
    try {
      expect(store.saveBudgetAnchor(id, anchor(1), 0)).toBe(false)
      expect(published).toBe(true)
      expect(readdirSync(dir).filter(name => name.includes('.corrupt-'))).toEqual([])
      expect(store.loadContextSnapshot(id)).toEqual(newer)
    } finally {
      read.mockImplementation(realFs.readFileSync)
    }
  })
})
