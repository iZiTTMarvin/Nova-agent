import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { dirname, join, resolve } from 'path'
import type { RuleScope } from '../../../shared/settings/types'
import { getNovaHomeDir } from '../../settings/novaSettings'
import { SystemPromptBuilder } from '../promptBuilder/SystemPromptBuilder'

export const PROJECT_RULE_FILES = ['AGENTS.md', 'CLAUDE.md', '.cursorrules'] as const
export const MAX_PROJECT_RULES_CHARS = 8_000

export interface ProjectRulesDiscoveryOptions {
  /** 为 false 时处于受限工作区，跳过工作区 .nova/rules 加载 */
  trusted?: boolean
}

interface RuleSource {
  file: string
  depth: number
  absolutePath: string
  scope: RuleScope
}

interface ProjectRulesSegment extends RuleSource {
  content: string
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
}

function hasGitRootMarker(directory: string): boolean {
  try {
    return existsSync(join(directory, '.git'))
  } catch {
    return false
  }
}

function listNovaRules(directory: string, scope: RuleScope): RuleSource[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
      .map(entry => entry.name)
      .sort()
      .map(name => ({
        file: `.nova/rules/${name}`,
        absolutePath: join(directory, name),
        scope,
        depth: 0
      }))
  } catch {
    return []
  }
}

export function resolveRuleSources(
  workspaceRoot?: string | null,
  options?: ProjectRulesDiscoveryOptions
): RuleSource[] {
  const sources: RuleSource[] = []
  const includeWorkspaceNovaRules = options?.trusted !== false
  if (workspaceRoot) {
    const root = resolve(workspaceRoot)
    let directory = root
    for (let depth = 0; ; depth++) {
      for (const file of PROJECT_RULE_FILES) {
        const absolutePath = join(directory, file)
        try {
          if (isFile(absolutePath)) sources.push({ file, depth, absolutePath, scope: 'workspace' })
        } catch {
          // 不可访问的约定文件不影响其他规则。
        }
      }
      if (hasGitRootMarker(directory)) break
      const parent = dirname(directory)
      if (parent === directory) break
      directory = parent
    }
    if (includeWorkspaceNovaRules) {
      sources.push(...listNovaRules(join(root, '.nova', 'rules'), 'workspace'))
    }
  }
  sources.push(...listNovaRules(join(getNovaHomeDir(), 'rules'), 'global'))
  return sources
}

function formatSegment(segment: ProjectRulesSegment): string {
  return `<!-- ${segment.file} (depth=${segment.depth}): ${segment.absolutePath} -->\n${segment.content}`
}

function clampProjectRulesText(text: string): string {
  if (text.length <= MAX_PROJECT_RULES_CHARS) return text
  const suffix = '\n... [project rules truncated to 8000 chars]'
  return `${text.slice(0, Math.max(0, MAX_PROJECT_RULES_CHARS - suffix.length))}${suffix}`
}

export function resolveSessionRules(
  workspaceRoot: string,
  options?: ProjectRulesDiscoveryOptions
): { text: string; segments: ProjectRulesSegment[] } | null {
  const segments: ProjectRulesSegment[] = []
  const seen = new Set<string>()
  for (const source of resolveRuleSources(workspaceRoot, options)) {
    let content: string
    try {
      content = readFileSync(source.absolutePath, 'utf8').trim()
    } catch {
      continue
    }
    if (!content || seen.has(content)) continue
    seen.add(content)
    segments.push({ ...source, content })
  }
  return segments.length
    ? { text: clampProjectRulesText(segments.map(formatSegment).join('\n\n')), segments }
    : null
}

export function resolveSessionRuleText(
  workspaceRoot: string,
  frozenPrompt?: string,
  options?: ProjectRulesDiscoveryOptions
): string {
  return frozenPrompt
    ? SystemPromptBuilder.readLayer(frozenPrompt, 'projectRules')
    : resolveSessionRules(workspaceRoot, options)?.text ?? ''
}
