import { getNovaHomeDir } from '../../settings/novaSettings'
import {
  type CanonicalPathCache,
  canonicalizeTargetPath,
  toWorkspaceRelativePath
} from './canonicalPath'

export type ProtectedConfigPathCheck =
  | { protected: true; label: string; reason: string }
  | { protected: false }

const WORKSPACE_EXACT_PROTECTED_FILES = new Map<string, string>([
  ['.nova/permissions.json', '工作区权限配置 (.nova/permissions.json)'],
  ['.nova/hooks.json', '工作区 Hooks 配置 (.nova/hooks.json)'],
  ['.nova/mcp.json', '工作区 MCP 配置 (.nova/mcp.json)'],
  ['.nova/worktree.json', '工作区 Worktree 配置 (.nova/worktree.json)'],
  ['.nova/subagents.json', '工作区子代理配置 (.nova/subagents.json)'],
  ['.git/config', 'Git 仓库配置 (.git/config)']
])

const WORKSPACE_PROTECTED_PREFIXES: Array<{ prefix: string; label: string }> = [
  { prefix: '.nova/skills/', label: '工作区 Skill 定义 (.nova/skills/**)' },
  { prefix: '.nova/rules/', label: '工作区规则文件 (.nova/rules/**)' },
  { prefix: '.nova/subagents/', label: '工作区子代理定义 (.nova/subagents/**)' },
  { prefix: '.git/hooks/', label: 'Git Hooks 脚本 (.git/hooks/**)' }
]

const NOVA_HOME_EXACT_PROTECTED_FILES = new Map<string, string>([
  ['permissions.json', 'Nova 全局权限配置'],
  ['settings.json', 'Nova 全局设置'],
  ['trusted-workspaces.json', 'Nova 工作区信任记录'],
  ['mcp.json', 'Nova 全局 MCP 配置'],
  ['hooks.json', 'Nova 全局 Hooks 配置'],
  ['subagents.json', 'Nova 全局子代理配置']
])

const NOVA_HOME_PROTECTED_PREFIXES: Array<{ prefix: string; label: string }> = [
  { prefix: 'project-permissions/', label: 'Nova 项目权限存储' },
  { prefix: 'skills/', label: 'Nova 全局 Skill 目录' },
  { prefix: 'rules/', label: 'Nova 全局规则目录' },
  { prefix: 'subagents/', label: 'Nova 全局子代理目录' }
]

function normalizeRelativeSegments(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()
}

/**
 * 判定写入目标是否命中会改变工具/Agent/Git 执行行为的受保护本地配置文件。
 * `.nova/plans/**` 明确不在此集合中，保持按计划保存路径独立授权。
 */
export function classifyProtectedConfigPath(
  workspaceRoot: string,
  canonicalTargetPath: string,
  options?: { novaHomeDir?: string; cache?: CanonicalPathCache }
): ProtectedConfigPathCheck {
  const workspaceRel = toWorkspaceRelativePath(workspaceRoot, canonicalTargetPath, options?.cache)
  if (workspaceRel && workspaceRel !== '.') {
    const normalized = normalizeRelativeSegments(workspaceRel)
    if (normalized === '.nova/plans' || normalized.startsWith('.nova/plans/')) {
      return { protected: false }
    }
    const exactLabel = WORKSPACE_EXACT_PROTECTED_FILES.get(normalized)
    if (exactLabel) {
      return {
        protected: true,
        label: exactLabel,
        reason: `修改受保护的本地配置文件需要明确授权: ${exactLabel}`
      }
    }
    for (const entry of WORKSPACE_PROTECTED_PREFIXES) {
      if (normalized === entry.prefix.slice(0, -1) || normalized.startsWith(entry.prefix)) {
        return {
          protected: true,
          label: entry.label,
          reason: `修改受保护的本地配置文件需要明确授权: ${entry.label}`
        }
      }
    }
  }

  const novaHome = options?.novaHomeDir ?? getNovaHomeDir()
  const homeCanon = canonicalizeTargetPath(novaHome, options?.cache)
  if (homeCanon.ok) {
    const homeRel = toWorkspaceRelativePath(homeCanon.path, canonicalTargetPath, options?.cache)
    if (homeRel && homeRel !== '.') {
      const normalizedHomeRel = normalizeRelativeSegments(homeRel)
      const exactHomeLabel = NOVA_HOME_EXACT_PROTECTED_FILES.get(normalizedHomeRel)
      if (exactHomeLabel) {
        return {
          protected: true,
          label: exactHomeLabel,
          reason: `修改受保护的 Nova 配置文件需要明确授权: ${exactHomeLabel}`
        }
      }
      for (const entry of NOVA_HOME_PROTECTED_PREFIXES) {
        if (
          normalizedHomeRel === entry.prefix.slice(0, -1) ||
          normalizedHomeRel.startsWith(entry.prefix)
        ) {
          return {
            protected: true,
            label: entry.label,
            reason: `修改受保护的 Nova 配置文件需要明确授权: ${entry.label}`
          }
        }
      }
    }
  }

  return { protected: false }
}
