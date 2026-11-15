import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  MAX_PERSISTENT_SESSION_INDEXES,
  getSessionIndex,
  resetSessionIndexHostForTests,
  sessionIndexCacheSizeForTests,
  setSessionIndexOpenFnForTests
} from '../../../../src/runtime/sessions/SessionIndexHost'
import {
  canOpenSqliteSessionIndex,
  createMemorySessionIndexDb,
  openIndexDb,
  type SessionIndexDb
} from '../../../../src/runtime/sessions/SessionIndexDb'

let tempRoot: string

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-session-index-host-'))
})

afterEach(() => {
  resetSessionIndexHostForTests()
  fs.rmSync(tempRoot, { recursive: true, force: true })
})

function sessionDirs(count: number, prefix = 'sess'): string[] {
  return Array.from({ length: count }, (_, index) => {
    const dir = path.join(tempRoot, `${prefix}-${index}`)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  })
}

function appendMarker(db: SessionIndexDb, messageId: string): void {
  db.appendEntry({ messageId, parentId: null, offset: 0, length: 10, activeDepth: 0 })
}

describe('SessionIndexHost 内存后端', () => {
  it('超过持久连接上限也不自动淘汰或清空纯内存索引', () => {
    const dirs = sessionDirs(MAX_PERSISTENT_SESSION_INDEXES + 8, 'memory')
    setSessionIndexOpenFnForTests(() => createMemorySessionIndexDb())
    const instances = dirs.map((dir, index) => {
      const db = getSessionIndex(dir)
      appendMarker(db, `memory-${index}`)
      return db
    })

    expect(sessionIndexCacheSizeForTests()).toBe(dirs.length)
    instances.forEach((db, index) => {
      expect(db.isPersistent).toBe(false)
      expect(getSessionIndex(dirs[index]!)).toBe(db)
      expect(db.getEntry(`memory-${index}`)?.messageId).toBe(`memory-${index}`)
    })
  })
})

const sqliteDescribe = canOpenSqliteSessionIndex() ? describe : describe.skip

sqliteDescribe('SessionIndexHost 持久化 SQLite LRU', () => {
  it('命中刷新顺序，超限关闭最旧连接，重访从磁盘无损重开', () => {
    const dirs = sessionDirs(MAX_PERSISTENT_SESSION_INDEXES + 1)
    setSessionIndexOpenFnForTests(dir => openIndexDb(dir))
    const instances = dirs.slice(0, MAX_PERSISTENT_SESSION_INDEXES).map((dir, index) => {
      const db = getSessionIndex(dir)
      appendMarker(db, `sqlite-${index}`)
      return db
    })

    expect(getSessionIndex(dirs[0]!)).toBe(instances[0])
    appendMarker(getSessionIndex(dirs[MAX_PERSISTENT_SESSION_INDEXES]!), `sqlite-${MAX_PERSISTENT_SESSION_INDEXES}`)

    expect(sessionIndexCacheSizeForTests()).toBe(MAX_PERSISTENT_SESSION_INDEXES)
    expect(instances[0]!.activeCount()).toBe(1)
    expect(() => instances[1]!.activeCount()).toThrow()

    const reopened = getSessionIndex(dirs[1]!)
    expect(reopened).not.toBe(instances[1])
    expect(reopened.isPersistent).toBe(true)
    expect(reopened.getEntry('sqlite-1')?.messageId).toBe('sqlite-1')
    expect(sessionIndexCacheSizeForTests()).toBe(MAX_PERSISTENT_SESSION_INDEXES)
  })
})
