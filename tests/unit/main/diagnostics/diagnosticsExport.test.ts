import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

vi.mock('electron', () => ({ app: {}, dialog: {} }))

import {
  MAX_LOG_FILE_BYTES,
  readLogTailBounded
} from '../../../../src/main/diagnostics/diagnosticsExport'

let tempDir: string

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-diagnostics-tail-'))
})

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe('诊断日志尾部读取', () => {
  it('切点落在中文字符内部时不产生乱码，尾部仍脱敏且句柄可释放', () => {
    const filePath = path.join(tempDir, 'main-2026-11-12.log')
    const prefix = Buffer.from('旧'.repeat(100), 'utf8')
    const marker = Buffer.from('\n尾部：sk-batch4secret', 'utf8')
    const suffix = Buffer.concat([
      Buffer.alloc(MAX_LOG_FILE_BYTES - 2 - marker.length, 120),
      marker
    ])
    fs.writeFileSync(filePath, Buffer.concat([prefix, Buffer.from('中'), suffix]))

    const result = readLogTailBounded(filePath)
    const header = `[日志超过 ${MAX_LOG_FILE_BYTES} 字节，仅保留尾部]\n`

    expect(result.startsWith(`${header}xxx`)).toBe(true)
    expect(result).not.toContain('\uFFFD')
    expect(result.endsWith('尾部：***REDACTED***')).toBe(true)

    const renamed = `${filePath}.closed`
    expect(() => fs.renameSync(filePath, renamed)).not.toThrow()
    expect(fs.existsSync(renamed)).toBe(true)
  })

  it('小文件保留完整中文内容并执行同一脱敏管道', () => {
    const filePath = path.join(tempDir, 'main-2026-11-13.log')
    fs.writeFileSync(filePath, '中文日志\nsk-smallsecret', 'utf8')

    expect(readLogTailBounded(filePath)).toBe('中文日志\n***REDACTED***')
  })
})
