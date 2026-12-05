import { homedir } from 'os'
import { basename } from 'path'
import { getNovaHomeDir } from '../../settings/novaSettings'
import {
  type CanonicalPathCache,
  canonicalizeTargetPath,
  toWorkspaceRelativePath
} from './canonicalPath'

export type ProtectedConfigPathCheck =
  | { protected: true; label: string; reason: string }
  | { protected: false }

export type CredentialPathCheck =
  | { credential: true; label: string; reason: string }
  | { credential: false }

const SAFE_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.env.defaults',
  '.env.schema'
])

const CREDENTIAL_EXACT_BASENAMES = new Map<string, string>([
  ['.npmrc', 'NPM 认证配置 (.npmrc)'],
  ['.netrc', '网络认证文件 (.netrc)'],
  ['.git-credentials', 'Git 凭据文件 (.git-credentials)'],
  ['.pypirc', 'PyPI 认证配置 (.pypirc)']
])

const USER_HOME_CREDENTIAL_EXACT = new Map<string, string>([
  ['.aws/credentials', 'AWS 凭据文件 (~/.aws/credentials)'],
  ['.aws/config', 'AWS 配置文件 (~/.aws/config)'],
  ['.kube/config', 'Kubernetes 配置文件 (~/.kube/config)'],
  ['.docker/config.json', 'Docker 认证配置 (~/.docker/config.json)'],
  ['.codex/auth.json', 'Codex 认证文件 (~/.codex/auth.json)'],
  ['.opencode/auth.json', 'OpenCode 认证文件 (~/.opencode/auth.json)']
])

const USER_HOME_CREDENTIAL_PREFIXES: Array<{ prefix: string; label: string }> = [
  { prefix: '.ssh/', label: 'SSH 密钥与配置目录 (~/.ssh/**)' },
  { prefix: '.openai/', label: 'OpenAI 凭据目录 (~/.openai/**)' },
  { prefix: '.anthropic/', label: 'Anthropic 凭据目录 (~/.anthropic/**)' },
  { prefix: '.config/opencode/', label: 'OpenCode 配置目录 (~/.config/opencode/**)' }
]

const NOVA_HOME_CREDENTIAL_FILES = new Map<string, string>([
  ['config.json', 'Nova 配置文件 (~/.nova/config.json)'],
  ['settings.json', 'Nova 设置文件 (~/.nova/settings.json)'],
  ['api-keys.json', 'Nova 密钥文件 (~/.nova/api-keys.json)']
])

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

/**
 * 判定读取目标是否命中常见凭据/密钥文件（豁免 .env.example 等模板文件）。
 * 属于尽力提醒拦截，不冒充操作系统级隔离边界。
 */
export function classifyCredentialPath(
  canonicalTargetPath: string,
  options?: { novaHomeDir?: string; userHomeDir?: string; cache?: CanonicalPathCache }
): CredentialPathCheck {
  const base = basename(canonicalTargetPath).toLowerCase()
  if ((base === '.env' || base.startsWith('.env.')) && !SAFE_ENV_TEMPLATES.has(base)) {
    const label = `环境变量密钥文件 (${basename(canonicalTargetPath)})`
    return {
      credential: true,
      label,
      reason: `读取本地凭据文件需要明确确认: ${label}`
    }
  }
  const exactBase = CREDENTIAL_EXACT_BASENAMES.get(base)
  if (exactBase) {
    return {
      credential: true,
      label: exactBase,
      reason: `读取本地凭据文件需要明确确认: ${exactBase}`
    }
  }

  const normalizedFull = canonicalTargetPath.replace(/\\/g, '/').toLowerCase()
  if (
    /(?:^|\/)(?:openai|opencode|anthropic|codex)\/auth\.json$/.test(normalizedFull) ||
    /\/appdata\/roaming\/openai\//.test(normalizedFull)
  ) {
    return {
      credential: true,
      label: '第三方 AI 客户端认证文件',
      reason: '读取本地凭据文件需要明确确认: 第三方 AI 客户端认证文件'
    }
  }

  const novaHome = options?.novaHomeDir ?? getNovaHomeDir()
  const novaHomeCanon = canonicalizeTargetPath(novaHome, options?.cache)
  if (novaHomeCanon.ok) {
    const novaRel = toWorkspaceRelativePath(novaHomeCanon.path, canonicalTargetPath, options?.cache)
    if (novaRel && novaRel !== '.') {
      const normNovaRel = normalizeRelativeSegments(novaRel)
      const novaCred = NOVA_HOME_CREDENTIAL_FILES.get(normNovaRel)
      if (novaCred) {
        return {
          credential: true,
          label: novaCred,
          reason: `读取本地凭据文件需要明确确认: ${novaCred}`
        }
      }
    }
  }

  const userHome = options?.userHomeDir ?? homedir()
  const userHomeCanon = canonicalizeTargetPath(userHome, options?.cache)
  if (userHomeCanon.ok) {
    const homeRel = toWorkspaceRelativePath(userHomeCanon.path, canonicalTargetPath, options?.cache)
    if (homeRel && homeRel !== '.') {
      const normHomeRel = normalizeRelativeSegments(homeRel)
      const exactHome = USER_HOME_CREDENTIAL_EXACT.get(normHomeRel)
      if (exactHome) {
        return {
          credential: true,
          label: exactHome,
          reason: `读取本地凭据文件需要明确确认: ${exactHome}`
        }
      }
      for (const entry of USER_HOME_CREDENTIAL_PREFIXES) {
        if (normHomeRel === entry.prefix.slice(0, -1) || normHomeRel.startsWith(entry.prefix)) {
          return {
            credential: true,
            label: entry.label,
            reason: `读取本地凭据文件需要明确确认: ${entry.label}`
          }
        }
      }
    }
  }

  return { credential: false }
}
