import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { getNovaHomeDir } from '../../settings/novaSettings'
import type { RuleFileEntry, RuleScope } from '../../../shared/settings/types'
import { resolveRuleSources } from './projectRulesDiscovery'

export type { RuleFileEntry, RuleScope }

/** 枚举全部可见规则文件 */
export function listRuleFiles(workspaceRoot?: string | null): RuleFileEntry[] {
  return resolveRuleSources(workspaceRoot)
    .filter(source => source.depth === 0)
    .map(({ file, absolutePath, scope }) => ({
      id: `${scope}:${file}`,
      relativePath: file,
      absolutePath,
      scope,
      editable: true
    }))
}

/** 读取规则正文 */
export function readRuleFile(absolutePath: string): string {
  return readFileSync(absolutePath, 'utf-8')
}

/** 写入规则正文 */
export function writeRuleFile(absolutePath: string, content: string): void {
  const dir = dirname(absolutePath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(absolutePath, content, 'utf-8')
}

/** 新建工作区 .nova/rules 文件路径 */
export function buildNewWorkspaceRulePath(workspaceRoot: string, name: string): string {
  const slug = name.trim().replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-') || 'rule'
  return join(workspaceRoot, '.nova', 'rules', `${slug}.md`)
}

/** 新建全局 .nova/rules 文件路径 */
export function buildNewGlobalRulePath(name: string): string {
  const slug = name.trim().replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-') || 'rule'
  return join(getNovaHomeDir(), 'rules', `${slug}.md`)
}
