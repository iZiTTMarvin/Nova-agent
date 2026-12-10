import type { PathAccessKind, SessionPathGrant, ToolEffect } from '../../shared/permissions/types'
import { classifyIp } from '../../shared/permissions/ipClassify'
import { getToolPermissionDescriptor } from '../../shared/permissions/toolEffects'
import { resolveToolArg } from '../tools/toolArgResolver'
import { getShellConfig } from '../tools/bash'
import { resolvePathAccess } from './pathAccess/pathAccessPolicy'
import { listPathGrantsForAccess } from './pathAccess/sessionPathGrants'
import { assessCommandRisk } from './risk/bashRisk'
import type { PermissionQuery, RiskLevel } from './types'

export type EffectResolution =
  | {
      ok: true
      effects: ToolEffect[]
      externalPaths: string[]
      protectedPaths: string[]
      pathAccess?: PathAccessKind
      riskLevel: RiskLevel
      credentialProbe?: boolean
      reasons: string[]
    }
  | { ok: false; reason: string; kind?: 'unknown_action' }

const PATH_DEFAULT_DOT_TOOLS = new Set(['ls', 'grep', 'find'])

function filesystemAccess(effects: readonly ToolEffect[]): PathAccessKind {
  return effects.includes('filesystem.write') ? 'write' : 'read'
}

/**
 * web_fetch 的私网升格（同步层）：URL host 是私网/链路本地 IP 字面量时
 * 追加 network.private_read（baseline 升格为 ask）。
 * 域名解析到私网 IP 的场景由工具内逐跳闸门 fail-close，不在这里做 DNS。
 */
function isPrivateIpLiteral(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '')
  return classifyIp(bare) === 'private'
}

function resolveShellSession(query: PermissionQuery): EffectResolution {
  const action = query.args.action
  if (action === 'read' || action === 'list') {
    return { ok: true, effects: [], externalPaths: [], protectedPaths: [], riskLevel: 'low', reasons: [] }
  }
  if (action === 'interrupt' || action === 'stop') {
    return {
      ok: true,
      effects: ['process.control'],
      externalPaths: [],
      protectedPaths: [],
      riskLevel: 'low',
      reasons: []
    }
  }
  if (action === 'write') {
    const input = typeof query.args.input === 'string' ? query.args.input : ''
    const risk = assessCommandRisk(input)
    return {
      ok: true,
      effects: ['shell.execute'],
      externalPaths: [],
      protectedPaths: [],
      riskLevel: risk.riskLevel,
      ...(risk.credentialProbe ? { credentialProbe: true } : {}),
      reasons: risk.isDangerous ? [risk.reason] : []
    }
  }
  return { ok: false, reason: '未知的 shell_session action', kind: 'unknown_action' }
}

export function resolvePermissionEffects(query: PermissionQuery): EffectResolution {
  const descriptor = getToolPermissionDescriptor(query.toolName)
  if (!descriptor) {
    return { ok: false, reason: `工具 "${query.toolName}" 没有权限描述` }
  }

  if (query.toolName === 'shell_session') {
    return resolveShellSession(query)
  }

  let riskLevel: RiskLevel = 'low'
  let credentialProbe = false
  const reasons: string[] = []
  if (descriptor.risk === 'dynamic' && query.toolName === 'bash') {
    const command = resolveToolArg(query.args, 'command') ?? ''
    let shellName: string
    try {
      shellName = getShellConfig(query.shellPath).name
    } catch {
      return { ok: false, reason: '无法确定命令使用的 Shell' }
    }
    const risk = assessCommandRisk(command, shellName)
    riskLevel = risk.riskLevel
    if (risk.credentialProbe) credentialProbe = true
    if (risk.isDangerous) reasons.push(risk.reason)
  }

  const effects = [...descriptor.effects]
  const externalPaths: string[] = []
  const protectedPaths: string[] = []
  if (query.toolName === 'web_fetch' && typeof query.args.url === 'string') {
    try {
      const host = new URL(query.args.url).hostname
      if (isPrivateIpLiteral(host)) effects.push('network.private_read')
    } catch {
      return { ok: false, reason: 'web_fetch 的 url 参数不是合法 URL' }
    }
  }
  let pathAccess: PathAccessKind | undefined

  if (descriptor.pathScope === 'dynamic') {
    pathAccess = filesystemAccess(effects)
    const rawPath = resolveToolArg(query.args, 'path')
    const inputPath =
      rawPath ?? (PATH_DEFAULT_DOT_TOOLS.has(query.toolName) ? '.' : undefined)
    if (inputPath) {
      const grants: SessionPathGrant[] = listPathGrantsForAccess(query.sessionId, undefined)
      const access = resolvePathAccess({
        workingDir: query.workspaceRoot,
        inputPath,
        access: pathAccess,
        grants
      })
      if (!access.ok) {
        return { ok: false, reason: access.reason }
      }
      if (access.scope === 'protected') {
        protectedPaths.push(access.canonical)
        riskLevel = 'high'
        if (access.credentialProbe) credentialProbe = true
        if (access.protectedReason) {
          reasons.push(access.protectedReason)
        }
      } else if (access.scope === 'external') {
        externalPaths.push(access.canonical)
      }
    }
  }

  return {
    ok: true,
    effects,
    externalPaths,
    protectedPaths,
    pathAccess,
    riskLevel,
    ...(credentialProbe ? { credentialProbe: true } : {}),
    reasons
  }
}
