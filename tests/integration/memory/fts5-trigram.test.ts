/**
 * FTS5 trigram 集成测试：加载为当前 Node ABI 编译的 better-sqlite3。
 * 仅通过 npm run test:memory-integration 执行，不进 npm test 默认套件。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { BetterSqliteMemoryDb } from '@runtime/memory/BetterSqliteMemoryDb'

describe('FTS5 trigram 集成（better-sqlite3 @ Node ABI）', () => {
  let tempDir: string | null = null

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true })
      tempDir = null
    }
  })

  it('中文正文 + 中文子串 query 可 trigram 召回，且文件持久化后可重开', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nova-memory-spike-'))
    const dbPath = join(tempDir, 'memory.db')

    const db = new BetterSqliteMemoryDb(dbPath)
    const [major = 0, minor = 0] = db.sqliteVersion.split('.').map((n) => parseInt(n, 10))
    expect(db.sqliteVersion).toMatch(/^\d+\.\d+/)
    expect(major > 3 || (major === 3 && minor >= 34)).toBe(true)

    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS spike_fts USING fts5(body, tokenize='trigram');`)
    db.exec(`DELETE FROM spike_fts;`)
    db.prepare(`INSERT INTO spike_fts(body) VALUES (?)`).run('跨会话记忆系统需要支持中文全文检索与子串召回。')
    const hit = db.prepare(`SELECT body FROM spike_fts WHERE body MATCH ? LIMIT 1`).get<{ body: string }>('中文全文')
    expect(hit?.body?.includes('中文全文')).toBe(true)
    db.close()

    const reopened = new BetterSqliteMemoryDb(dbPath)
    try {
      const persisted = reopened.prepare(`SELECT body FROM spike_fts WHERE body MATCH ? LIMIT 1`).get<{ body: string }>('跨会话')
      expect(persisted?.body?.includes('跨会话')).toBe(true)
    } finally {
      reopened.close()
    }
  })
})
