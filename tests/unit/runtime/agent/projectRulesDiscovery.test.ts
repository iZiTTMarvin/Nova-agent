import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { resolveSessionRules } from '../../../../src/runtime/agent/context/projectRulesDiscovery'
import { listRuleFiles } from '../../../../src/runtime/agent/context/rulesDiscovery'
import { getNovaHomeDir } from '../../../../src/runtime/settings/novaSettings'

vi.mock('../../../../src/runtime/settings/novaSettings', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/runtime/settings/novaSettings')>(),
  getNovaHomeDir: vi.fn()
}))

describe('projectRulesDiscovery', () => {
  let workspace: string

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'nova-rules-'))
    vi.mocked(getNovaHomeDir).mockReturnValue(join(workspace, 'home', '.nova'))
  })

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true })
  })

  it('当前目录 AGENTS.md 可读', () => {
    writeFileSync(join(workspace, 'AGENTS.md'), 'agents rules')
    const result = resolveSessionRules(workspace)
    expect(result?.text).toContain('agents rules')
    expect(result?.text).toContain('<!-- AGENTS.md (depth=0):')
  })

  it('monorepo packages/app 能加载 app 与 repo root 两层规则', () => {
    const root = join(workspace, 'repo')
    const appDir = join(root, 'packages', 'app')
    mkdirSync(appDir, { recursive: true })

    writeFileSync(join(root, 'CLAUDE.md'), 'root claude rules')
    writeFileSync(join(appDir, 'AGENTS.md'), 'app agents rules')

    const result = resolveSessionRules(appDir)
    expect(result).not.toBeNull()
    expect(result!.segments).toHaveLength(2)
    expect(result!.text).toContain('app agents rules')
    expect(result!.text).toContain('root claude rules')
    expect(result!.text).toContain('<!-- AGENTS.md (depth=0):')
    expect(result!.text).toContain('<!-- CLAUDE.md (depth=2):')
    // depth 升序：app (0) 在 root (2) 之前
    expect(result!.text.indexOf('app agents')).toBeLessThan(result!.text.indexOf('root claude'))
  })

  it('相同内容两份文件只出现一次正文', () => {
    const root = join(workspace, 'root')
    const sub = join(root, 'sub')
    mkdirSync(sub, { recursive: true })

    const shared = 'shared rules content'
    writeFileSync(join(root, 'CLAUDE.md'), shared)
    writeFileSync(join(sub, 'AGENTS.md'), shared)

    const result = resolveSessionRules(sub)
    expect(result).not.toBeNull()
    expect(result!.segments).toHaveLength(1)
    expect(result!.text.match(/shared rules content/g)).toHaveLength(1)
    // 保留最浅 depth=1 的 sub/AGENTS.md（sub 相对 sub workspace depth=0）
    expect(result!.segments[0].file).toBe('AGENTS.md')
    expect(result!.segments[0].depth).toBe(0)
  })

  it('都不存在返回 null', () => {
    expect(resolveSessionRules(workspace)).toBeNull()
  })

  it('空文件返回 null', () => {
    writeFileSync(join(workspace, 'AGENTS.md'), '   ')
    expect(resolveSessionRules(workspace)).toBeNull()
  })

  it('同目录多个规则文件均收集', () => {
    writeFileSync(join(workspace, 'AGENTS.md'), 'agents')
    writeFileSync(join(workspace, '.cursorrules'), 'cursor')
    const result = resolveSessionRules(workspace)
    expect(result!.segments).toHaveLength(2)
    expect(result!.text).toContain('agents')
    expect(result!.text).toContain('cursor')
  })

  it('按约定文件、项目规则、全局规则加载，项目间隔离且正文去重', () => {
    const project = join(workspace, 'project')
    const projectRules = join(project, '.nova', 'rules')
    const other = join(workspace, 'other', '.nova', 'rules')
    const globalRules = join(getNovaHomeDir(), 'rules')
    for (const dir of [projectRules, other, globalRules]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(project, 'AGENTS.md'), '约定规则')
    writeFileSync(join(projectRules, 'z.md'), '最后一条项目规则')
    writeFileSync(join(projectRules, 'a.md'), '第一条项目规则')
    writeFileSync(join(other, 'a.md'), '其他项目规则')
    writeFileSync(join(globalRules, 'b.md'), '全局规则')
    writeFileSync(join(globalRules, 'duplicate.md'), '第一条项目规则')

    expect(resolveSessionRules(project)?.segments.map(segment => segment.content)).toEqual([
      '约定规则', '第一条项目规则', '最后一条项目规则', '全局规则'
    ])
    expect(listRuleFiles(project).map(entry => entry.relativePath)).toEqual([
      'AGENTS.md', '.nova/rules/a.md', '.nova/rules/z.md', '.nova/rules/b.md', '.nova/rules/duplicate.md'
    ])
  })
})
