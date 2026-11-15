import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

vi.mock('electron', () => ({ app: {} }))

import { pruneMainLogs } from '../../../src/main/logger'

let logsDir: string
const now = new Date('2026-11-12T12:00:00.000Z')

beforeEach(() => {
  logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-main-log-retention-'))
})

afterEach(() => {
  fs.rmSync(logsDir, { recursive: true, force: true })
})

function writeLog(day: string, bytes: number): string {
  const filePath = path.join(logsDir, `main-${day}.log`)
  fs.writeFileSync(filePath, Buffer.alloc(bytes, 120))
  return filePath
}

describe('主进程日志保留', () => {
  it('清理超期日志，保护当日、近期与非主进程文件', () => {
    const expired = writeLog('2026-10-20', 4)
    const recent = writeLog('2026-11-11', 5)
    const active = writeLog('2026-11-12', 6)
    const unrelated = path.join(logsDir, 'renderer-2026-10-20.log')
    fs.writeFileSync(unrelated, 'keep')

    const result = pruneMainLogs(logsDir, { now })

    expect(fs.existsSync(expired)).toBe(false)
    expect(fs.existsSync(recent)).toBe(true)
    expect(fs.existsSync(active)).toBe(true)
    expect(fs.existsSync(unrelated)).toBe(true)
    expect(result).toMatchObject({ deletedFiles: ['main-2026-10-20.log'], freedBytes: 4 })
  })

  it('总量超限时从最旧文件开始删除，达到上限即停止', () => {
    const oldest = writeLog('2026-11-09', 4)
    const older = writeLog('2026-11-10', 5)
    const recent = writeLog('2026-11-11', 6)
    const active = writeLog('2026-11-12', 1)

    const result = pruneMainLogs(logsDir, { now, maxTotalBytes: 10 })

    expect(fs.existsSync(oldest)).toBe(false)
    expect(fs.existsSync(older)).toBe(false)
    expect(fs.existsSync(recent)).toBe(true)
    expect(fs.existsSync(active)).toBe(true)
    expect(result).toMatchObject({
      deletedFiles: ['main-2026-11-09.log', 'main-2026-11-10.log'],
      freedBytes: 9,
      remainingBytes: 7
    })
  })

  it('当日活跃文件自身超限时也不删除', () => {
    const older = writeLog('2026-11-10', 5)
    const active = writeLog('2026-11-12', 20)

    const result = pruneMainLogs(logsDir, { now, maxTotalBytes: 10 })

    expect(fs.existsSync(older)).toBe(false)
    expect(fs.existsSync(active)).toBe(true)
    expect(result.remainingBytes).toBe(20)
  })
})
