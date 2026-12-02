import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { atomicWriteFile, atomicWriteFileSync } from '../../../../src/runtime/storage/atomicFile'

describe('atomicWriteFileSync', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-atomic-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('写入后目标文件内容正确', () => {
    const target = path.join(tmpDir, 'data.json')
    atomicWriteFileSync(target, '{"ok":true}', 'utf8')
    expect(fs.readFileSync(target, 'utf8')).toBe('{"ok":true}')
    expect(fs.readdirSync(tmpDir).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('空内容原子写入可被读取为空', () => {
    const target = path.join(tmpDir, 'empty.jsonl')
    atomicWriteFileSync(target, '', 'utf8')
    expect(fs.readFileSync(target, 'utf8')).toBe('')
  })

  it('短暂 EPERM/EBUSY 占用时有界重试并最终成功，不遗留临时文件', () => {
    const target = path.join(tmpDir, 'retry.json')
    fs.writeFileSync(target, '{"v":1}', 'utf8')
    let attempts = 0
    const waited: number[] = []
    atomicWriteFileSync(target, '{"v":2}', 'utf8', {
      retryDelaysMs: [10, 20, 40],
      wait: ms => waited.push(ms),
      renameSync: (from, to) => {
        attempts += 1
        if (attempts <= 2) {
          throw Object.assign(new Error('EPERM: locked'), { code: attempts === 1 ? 'EPERM' : 'EBUSY' })
        }
        fs.renameSync(from, to)
      }
    })

    expect(attempts).toBe(3)
    expect(waited).toEqual([10, 20])
    expect(fs.readFileSync(target, 'utf8')).toBe('{"v":2}')
    expect(fs.readdirSync(tmpDir).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('重试耗尽时保留原文件、清理临时文件并抛出原始错误', () => {
    const target = path.join(tmpDir, 'keep.json')
    fs.writeFileSync(target, 'original\n', 'utf8')

    expect(() =>
      atomicWriteFileSync(target, 'updated\n', 'utf8', {
        retryDelaysMs: [5, 10],
        wait: () => {},
        renameSync: () => {
          throw Object.assign(new Error('EPERM: still locked'), { code: 'EPERM' })
        }
      })
    ).toThrow(/EPERM/)
    expect(fs.readFileSync(target, 'utf8')).toBe('original\n')
    expect(fs.readdirSync(tmpDir).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('异步原子写遇到短暂 EPERM 重试后成功且无残留临时文件', async () => {
    const target = path.join(tmpDir, 'async.json')
    fs.writeFileSync(target, '{"v":1}', 'utf8')
    let attempts = 0

    await atomicWriteFile(target, '{"v":2}', 'utf8', {
      retryDelaysMs: [5, 10],
      wait: async () => {},
      rename: async (from, to) => {
        attempts += 1
        if (attempts === 1) {
          throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM' })
        }
        await fs.promises.rename(from, to)
      }
    })

    expect(attempts).toBe(2)
    expect(fs.readFileSync(target, 'utf8')).toBe('{"v":2}')
    expect(fs.readdirSync(tmpDir).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('重试替换前重新确认写入权限，拒绝后保留外部内容并清理临时文件', async () => {
    const target = path.join(tmpDir, 'changed.txt')
    fs.writeFileSync(target, 'original', 'utf8')

    await expect(atomicWriteFile(target, 'replacement', 'utf8', {
      retryDelaysMs: [5],
      wait: async () => { await fs.promises.writeFile(target, 'external', 'utf8') },
      beforeRename: async () => {
        if (await fs.promises.readFile(target, 'utf8') !== 'original') {
          throw new Error('write no longer current')
        }
      },
      rename: async () => {
        throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM' })
      }
    })).rejects.toThrow('write no longer current')

    expect(fs.readFileSync(target, 'utf8')).toBe('external')
    expect(fs.readdirSync(tmpDir)).toEqual(['changed.txt'])
  })
})
