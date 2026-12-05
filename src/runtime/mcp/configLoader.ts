/**
 * MCP 配置文件加载器：读取并严格校验工作区 .nova/mcp.json 或显式指定的配置文件。
 * 未信任工作区一律拒绝读取工作区配置文件，防止恶意仓库自动拉起本地可执行程序。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type {
  LoadedMcpWorkspaceConfig,
  McpConfigLoadDiagnostic,
  McpServerConfig
} from './types'

const SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,48}$/
const DEFAULT_WORKSPACE_MCP_REL_PATH = join('.nova', 'mcp.json')

export function hasWorkspaceMcpConfig(workspaceRoot: string): boolean {
  return existsSync(join(workspaceRoot, DEFAULT_WORKSPACE_MCP_REL_PATH))
}

export interface LoadMcpConfigOptions {
  readonly workspaceRoot: string
  readonly trustedWorkspace: boolean
  /** 显式指定的 MCP 配置文件路径（如 CLI --mcp-config）；缺省读取 <workspaceRoot>/.nova/mcp.json */
  readonly explicitConfigPath?: string
}

function emptyResult(
  configPath: string | null,
  diagnostics: readonly McpConfigLoadDiagnostic[] = []
): LoadedMcpWorkspaceConfig {
  return {
    configPath,
    fingerprint: 'empty',
    servers: [],
    diagnostics
  }
}

function parseServerEntry(
  serverId: string,
  raw: unknown,
  workspaceRoot: string,
  trustedWorkspace: boolean,
  diagnostics: McpConfigLoadDiagnostic[]
): McpServerConfig | null {
  if (!SERVER_ID_PATTERN.test(serverId)) {
    diagnostics.push({
      serverId,
      message: `非法 MCP 服务标识 "${serverId}"（仅允许小写字母、数字、连字符和下划线）`
    })
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    diagnostics.push({ serverId, message: 'MCP 服务配置必须是对象' })
    return null
  }
  const entry = raw as Record<string, unknown>
  if (entry.disabled === true) {
    return null
  }
  if (typeof entry.command !== 'string' || entry.command.trim().length === 0) {
    diagnostics.push({ serverId, message: '缺少有效的 command 字符串' })
    return null
  }
  let args: string[] | undefined
  if (entry.args !== undefined) {
    if (!Array.isArray(entry.args) || entry.args.some(item => typeof item !== 'string')) {
      diagnostics.push({ serverId, message: 'args 必须是字符串数组' })
      return null
    }
    args = [...entry.args]
  }
  let env: Record<string, string> | undefined
  if (entry.env !== undefined) {
    if (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env)) {
      diagnostics.push({ serverId, message: 'env 必须是键值字符串对象' })
      return null
    }
    env = {}
    for (const [key, val] of Object.entries(entry.env as Record<string, unknown>)) {
      if (typeof val !== 'string') {
        diagnostics.push({ serverId, message: `env.${key} 必须是字符串` })
        return null
      }
      env[key] = val
    }
  }
  let requestTimeoutMs: number | undefined
  if (entry.requestTimeoutMs !== undefined) {
    if (
      typeof entry.requestTimeoutMs !== 'number'
      || !Number.isFinite(entry.requestTimeoutMs)
      || entry.requestTimeoutMs < 1_000
      || entry.requestTimeoutMs > 300_000
    ) {
      diagnostics.push({ serverId, message: 'requestTimeoutMs 必须在 1000~300000 之间' })
      return null
    }
    requestTimeoutMs = Math.floor(entry.requestTimeoutMs)
  }

  return {
    id: serverId,
    command: entry.command.trim(),
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
    workspaceRoot,
    trustedWorkspace,
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {})
  }
}

export function loadWorkspaceMcpConfig(options: LoadMcpConfigOptions): LoadedMcpWorkspaceConfig {
  const workspaceRoot = resolve(options.workspaceRoot)
  const explicit = options.explicitConfigPath ? resolve(options.explicitConfigPath) : null
  if (!options.trustedWorkspace && !explicit) {
    return emptyResult(null)
  }

  const configPath = explicit ?? join(workspaceRoot, DEFAULT_WORKSPACE_MCP_REL_PATH)
  if (!existsSync(configPath)) {
    return emptyResult(null)
  }

  // 即使通过显式参数指定了配置文件，也仍要求工作区已信任（防未信任目录借道启动）
  if (!options.trustedWorkspace) {
    return emptyResult(configPath, [
      { message: '未信任工作区禁止加载并启动 MCP 服务' }
    ])
  }

  let rawText: string
  try {
    rawText = readFileSync(configPath, 'utf8')
  } catch (err) {
    return emptyResult(configPath, [
      { message: `读取 MCP 配置失败: ${err instanceof Error ? err.message : String(err)}` }
    ])
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (err) {
    return emptyResult(configPath, [
      { message: `解析 MCP 配置 JSON 失败: ${err instanceof Error ? err.message : String(err)}` }
    ])
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return emptyResult(configPath, [{ message: 'MCP 配置文件根节点必须是 JSON 对象' }])
  }
  const rootObj = parsed as Record<string, unknown>
  const rawServers = rootObj.mcpServers
  if (rawServers === undefined) {
    return emptyResult(configPath)
  }
  if (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers)) {
    return emptyResult(configPath, [{ message: 'mcpServers 必须是对象映射' }])
  }

  const diagnostics: McpConfigLoadDiagnostic[] = []
  const servers: McpServerConfig[] = []
  for (const [serverId, entry] of Object.entries(rawServers as Record<string, unknown>)) {
    const server = parseServerEntry(
      serverId,
      entry,
      workspaceRoot,
      options.trustedWorkspace,
      diagnostics
    )
    if (server) servers.push(server)
  }

  const fingerprint = createHash('sha256')
    .update(rawText, 'utf8')
    .digest('hex')

  return {
    configPath,
    fingerprint,
    servers,
    diagnostics
  }
}
