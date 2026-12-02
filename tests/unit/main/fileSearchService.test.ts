/**
 * 工作区文件搜索的真实 git 边界：中文路径必须原样返回，不能是八进制转义。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { searchWorkspaceFiles } from '../../../src/main/services/fileSearchService'

const created: string[] = []

function makeGitWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nova-filesearch-'))
  created.push(dir)
  execFileSync('git', ['init', '-q'], { cwd: dir, windowsHide: true })
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, '中文文件.ts'), 'export const a = 1\n')
  writeFileSync(join(dir, 'src', '组件.tsx'), 'export const b = 2\n')
  writeFileSync(join(dir, 'plain.ts'), 'export const c = 3\n')
  execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true })
  return dir
}

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('searchWorkspaceFiles 真实 git 索引', () => {
  it('中文文件名按原样命中，不是八进制转义', async () => {
    const dir = makeGitWorkspace()
    const result = await searchWorkspaceFiles(dir, '中文')
    expect(result.source).toBe('git')
    expect(result.files).toContain('中文文件.ts')
    expect(result.files.some(f => f.includes('\\'))).toBe(false)
  })

  it('子目录里的中文路径同样原样返回', async () => {
    const dir = makeGitWorkspace()
    const result = await searchWorkspaceFiles(dir, '组件')
    expect(result.files).toContain(join('src', '组件.tsx').split('\\').join('/'))
  })
})