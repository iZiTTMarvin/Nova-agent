/**
 * better-sqlite3 原生实现（仅 Electron 主进程实例化，勿在 Vitest 默认套件 import）。
 */

import Database from 'better-sqlite3'
import type { MemoryDb, MemoryDbStatement } from './MemoryDb'
import { migrateMemorySchema } from './schema/MemoryMigrations'

/** 将 better-sqlite3 Statement 适配为 MemoryDbStatement */
class BetterSqliteStatement implements MemoryDbStatement {
  constructor(private readonly stmt: Database.Statement) {}

  run(...params: unknown[]): { changes: number } {
    const info = this.stmt.run(...params)
    return { changes: info.changes }
  }

  get<T = unknown>(...params: unknown[]): T | undefined {
    return this.stmt.get(...params) as T | undefined
  }

  all<T = unknown>(...params: unknown[]): T[] {
    return this.stmt.all(...params) as T[]
  }
}

/**
 * MemoryDb 的 better-sqlite3 实现。
 * 记忆业务通过 MemoryIndexer / MemoryService 访问，勿在单测默认套件 import 本文件。
 */
const MAX_PREPARED_STMT_CACHE = 128

export class BetterSqliteMemoryDb implements MemoryDb {
  private readonly db: Database.Database
  private readonly stmtCache = new Map<string, BetterSqliteStatement>()

  constructor(dbPath: string) {
    this.db = new Database(dbPath)
  }

  get sqliteVersion(): string {
    const row = this.db.prepare('SELECT sqlite_version() AS v').get() as { v: string }
    return row.v
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  prepare(sql: string): MemoryDbStatement {
    const cached = this.stmtCache.get(sql)
    if (cached) {
      this.stmtCache.delete(sql)
      this.stmtCache.set(sql, cached)
      return cached
    }
    const wrapped = new BetterSqliteStatement(this.db.prepare(sql))
    if (this.stmtCache.size >= MAX_PREPARED_STMT_CACHE) {
      const oldest = this.stmtCache.keys().next().value
      if (oldest !== undefined) this.stmtCache.delete(oldest)
    }
    this.stmtCache.set(sql, wrapped)
    return wrapped
  }

  close(): void {
    this.stmtCache.clear()
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)')
    } catch {
      // 忽略关闭期 checkpoint 异常，确保底层句柄关闭
    }
    this.db.close()
  }
}

/**
 * 打开记忆库并迁移到当前 schema 版本（主进程 / 集成测试入口）。
 * 迁移失败直接抛出；fail-soft（禁用记忆并继续运行）由宿主决定。
 * @param dbPath 通常为 {memoryRoot}/memory.db
 */
export function openBetterSqliteMemoryDb(dbPath: string): BetterSqliteMemoryDb {
  const db = new BetterSqliteMemoryDb(dbPath)
  try {
    // secure_delete 是连接级开关：删除行时用零覆写数据，避免已遗忘正文残留在空闲页
    db.exec('PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-1024; PRAGMA mmap_size=0;')
    migrateMemorySchema(db)
  } catch (err) {
    // 失败路径必须释放句柄，宿主拿不到实例无法自行 close
    db.close()
    throw err
  }
  return db
}
