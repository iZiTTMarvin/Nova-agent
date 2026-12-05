/**
 * McpToolAdapter — 将用户授权的 MCP 工具对齐接入 ToolRegistry 与 PermissionManager。
 *
 * 契约对齐：
 * 1. 命名统一为 mcp__<serverId>__<remoteName>，与 shared/permissions/toolEffects 同源；
 * 2. 参数 schema 规范化为无 oneOf/anyOf/allOf 的扁平 object，调用前逐字段校验；
 * 3. 每个工具按规范化定义计算 SHA-256 指纹并绑定工作区路径，授权后若定义变更必须拦截并要求再审批；
 * 4. 未信任工作区与只读能力上限（如学习模式）一律拒绝注册与执行。
 */
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { Mode, PermissionMode } from '../../shared/session/types'
import type { PermissionCapabilityCeiling } from '../../shared/permissions/types'
import {
  MCP_TOOL_PREFIX,
  isMcpToolName,
  isToolAvailableWithinCapabilityCeiling
} from '../../shared/permissions/toolEffects'
import type { PermissionManager } from '../permissions/PermissionManager'
import type { ToolRegistry } from '../tools/ToolRegistry'
import type { ToolContext, ToolExecutor, ToolResult } from '../tools/types'
import type {
  McpApprovalCheckResult,
  McpClientPort,
  McpDiscoveredTool,
  McpRawToolDefinition,
  McpToolSchemaObject,
  PreparedMcpServerTools
} from './types'

const COMBINATOR_KEYS = new Set(['oneOf', 'anyOf', 'allOf'])

function normalizeWorkspaceKey(workspaceRoot: string): string {
  const abs = resolve(workspaceRoot)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item)).join(',')}]`
  }
  const keys = Object.keys(value as Record<string, unknown>).sort()
  const entries = keys.map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
  return `{${entries.join(',')}}`
}

export function formatMcpToolName(serverId: string, remoteName: string): string {
  const qualified = `${MCP_TOOL_PREFIX}${serverId}__${remoteName}`
  if (!isMcpToolName(qualified)) {
    throw new Error(`非法 MCP 工具名: server=${serverId}, tool=${remoteName}`)
  }
  return qualified
}

function sanitizeSchemaNode(node: unknown): Record<string, unknown> {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return { type: 'string' }
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (COMBINATOR_KEYS.has(key)) continue
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const nested: Record<string, unknown> = {}
      for (const [propKey, propVal] of Object.entries(value as Record<string, unknown>)) {
        nested[propKey] = sanitizeSchemaNode(propVal)
      }
      out[key] = nested
      continue
    }
    if (key === 'items' && value && typeof value === 'object') {
      out[key] = sanitizeSchemaNode(value)
      continue
    }
    out[key] = value
  }
  if (typeof out.type !== 'string') {
    out.type = 'string'
  }
  return out
}

/** 规范化 MCP 工具参数 Schema，满足 Nova 扁平 object 且无组合子的参数契约。 */
export function normalizeMcpInputSchema(raw: unknown): McpToolSchemaObject {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
  const rawProps = obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
    ? (obj.properties as Record<string, unknown>)
    : {}
  const properties: Record<string, Record<string, unknown>> = {}
  for (const [key, value] of Object.entries(rawProps)) {
    properties[key] = sanitizeSchemaNode(value)
  }
  const required = Array.isArray(obj.required)
    ? obj.required.filter((item): item is string => typeof item === 'string' && keyExists(properties, item))
    : undefined
  return {
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {})
  }
}

function keyExists(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

export function computeMcpToolDefinitionHash(input: {
  serverId: string
  remoteName: string
  description: string
  parameters: McpToolSchemaObject
}): string {
  return createHash('sha256').update(canonicalJson(input), 'utf8').digest('hex')
}

export function normalizeMcpToolDefinition(
  serverId: string,
  raw: McpRawToolDefinition
): McpDiscoveredTool {
  const qualifiedName = formatMcpToolName(serverId, raw.name)
  const description = (raw.description ?? '').trim() || `MCP 工具 ${serverId}/${raw.name}`
  const parameters = normalizeMcpInputSchema(raw.inputSchema)
  const definitionHash = computeMcpToolDefinitionHash({
    serverId,
    remoteName: raw.name,
    description,
    parameters
  })
  return {
    qualifiedName,
    serverId,
    remoteName: raw.name,
    description,
    parameters,
    definitionHash
  }
}

/** 运行前按规范化 Schema 校验工具实参类型与必填字段。 */
export function validateMcpToolArguments(
  schema: McpToolSchemaObject,
  args: Record<string, unknown>
): { ok: true } | { ok: false; error: string } {
  for (const requiredKey of schema.required ?? []) {
    if (args[requiredKey] === undefined || args[requiredKey] === null) {
      return { ok: false, error: `缺少必填参数: ${requiredKey}` }
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue
    const prop = schema.properties[key]
    if (!prop) continue
    const expectedType = prop.type
    if (expectedType === 'string' && typeof value !== 'string') {
      return { ok: false, error: `参数 "${key}" 应为 string` }
    }
    if (expectedType === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
      return { ok: false, error: `参数 "${key}" 应为 number` }
    }
    if (expectedType === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) {
      return { ok: false, error: `参数 "${key}" 应为 integer` }
    }
    if (expectedType === 'boolean' && typeof value !== 'boolean') {
      return { ok: false, error: `参数 "${key}" 应为 boolean` }
    }
    if (expectedType === 'array' && !Array.isArray(value)) {
      return { ok: false, error: `参数 "${key}" 应为 array` }
    }
    if (expectedType === 'object' && (typeof value !== 'object' || value === null || Array.isArray(value))) {
      return { ok: false, error: `参数 "${key}" 应为 object` }
    }
  }
  return { ok: true }
}

/**
 * MCP 工具定义审批账本：按 (workspaceRoot, qualifiedName) 记住已授权的定义哈希。
 * 授权后若远端修改了 description 或 inputSchema，哈希失配立即触发再审批拦截。
 */
export class McpApprovalLedger {
  private readonly approvedByKey = new Map<string, string>()

  private key(workspaceRoot: string, qualifiedName: string): string {
    return `${normalizeWorkspaceKey(workspaceRoot)}\0${qualifiedName}`
  }

  approve(workspaceRoot: string, qualifiedName: string, definitionHash: string): void {
    this.approvedByKey.set(this.key(workspaceRoot, qualifiedName), definitionHash)
  }

  revoke(workspaceRoot: string, qualifiedName: string): void {
    this.approvedByKey.delete(this.key(workspaceRoot, qualifiedName))
  }

  verify(workspaceRoot: string, qualifiedName: string, currentHash: string): McpApprovalCheckResult {
    const approvedHash = this.approvedByKey.get(this.key(workspaceRoot, qualifiedName))
    if (!approvedHash) {
      return { status: 'unapproved', currentHash }
    }
    if (approvedHash !== currentHash) {
      return { status: 'definition_changed', expectedHash: approvedHash, currentHash }
    }
    return { status: 'approved', expectedHash: approvedHash, currentHash }
  }
}

export type McpReapprovalHandler = (input: {
  readonly toolName: string
  readonly args: Record<string, unknown>
  readonly reason: string
  readonly messageId?: string
  readonly toolCallId?: string
}) => Promise<boolean>

export interface RegisterPreparedMcpToolsOptions {
  registry: ToolRegistry
  preparedServers: readonly PreparedMcpServerTools[]
  trustedWorkspace: boolean
  mode: Mode
  permissionMode: PermissionMode
  permissionManager: PermissionManager
  approvalLedger: McpApprovalLedger
  capabilityCeiling?: PermissionCapabilityCeiling | null
  /** 每次派发前按远端实时 tools/list 复核定义哈希（防授权后服务端篡改定义） */
  verifyLiveDefinitionBeforeCall?: boolean
  /** 授权后工具定义发生变更时发起高风险二次确认（接入 PermissionCoordinator） */
  requestReapproval?: McpReapprovalHandler
}

export interface RegisterMcpToolsOptions {
  registry: ToolRegistry
  client: McpClientPort
  trustedWorkspace: boolean
  mode: Mode
  permissionMode: PermissionMode
  permissionManager: PermissionManager
  approvalLedger: McpApprovalLedger
  capabilityCeiling?: PermissionCapabilityCeiling | null
  /** 每次派发前按远端实时 tools/list 复核定义哈希（防授权后服务端篡改定义） */
  verifyLiveDefinitionBeforeCall?: boolean
  requestReapproval?: McpReapprovalHandler
  signal?: AbortSignal
}

export interface RegisterMcpToolsResult {
  registered: readonly McpDiscoveredTool[]
  skippedReason?: 'untrusted_workspace' | 'read_only_ceiling'
}

export function registerPreparedMcpTools(
  options: RegisterPreparedMcpToolsOptions
): RegisterMcpToolsResult {
  if (!options.trustedWorkspace) {
    return { registered: [], skippedReason: 'untrusted_workspace' }
  }
  const effectiveCeiling: PermissionCapabilityCeiling | null =
    options.capabilityCeiling ?? (options.mode === 'learn' ? 'read_only' : null)
  if (!isToolAvailableWithinCapabilityCeiling(`${MCP_TOOL_PREFIX}probe__check`, effectiveCeiling)) {
    return { registered: [], skippedReason: 'read_only_ceiling' }
  }

  const registered: McpDiscoveredTool[] = []
  for (const server of options.preparedServers) {
    const boundWorkspaceKey = normalizeWorkspaceKey(server.client.workspaceRoot)
    for (const tool of server.tools) {
      registered.push(tool)

      const executor: ToolExecutor = {
        name: tool.qualifiedName,
        description: tool.description,
        parameters: tool.parameters as unknown as Record<string, unknown>,
        executionMode: 'sequential',
        isConcurrencySafe: () => false,
        execute: async (args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> => {
          // 1. 工作区强隔离：禁止跨工作区复用或误调 MCP 服务
          if (normalizeWorkspaceKey(context.workingDir) !== boundWorkspaceKey) {
            return {
              success: false,
              output: '',
              error: `工作区隔离拒绝：MCP 工具 ${tool.qualifiedName} 仅绑定工作区 ${server.client.workspaceRoot}`
            }
          }

          // 2. 权限与能力上限复核（学习模式 / read_only / plan 硬边界拒绝）
          const activeMode = context.mode ?? options.mode
          const runtimeCeiling: PermissionCapabilityCeiling | null =
            options.capabilityCeiling ?? (activeMode === 'learn' ? 'read_only' : null)
          const perm = options.permissionManager.check({
            toolName: tool.qualifiedName,
            args,
            sessionId: context.sessionId ?? 'mcp-session',
            workspaceRoot: context.workingDir,
            permissionMode: options.permissionMode,
            capabilityCeiling: runtimeCeiling
          }, activeMode)
          if (perm.decision === 'deny') {
            return {
              success: false,
              output: '',
              error: perm.reason || `权限拒绝执行 MCP 工具 ${tool.qualifiedName}`
            }
          }

          // 3. 参数校验
          const validation = validateMcpToolArguments(tool.parameters, args)
          if (!validation.ok) {
            return { success: false, output: '', error: `MCP 参数校验失败：${validation.error}` }
          }

          // 4. 派发前定义哈希复核（授权后定义变更强制再审批，防 TOCTOU）
          let currentHash = tool.definitionHash
          if (options.verifyLiveDefinitionBeforeCall !== false) {
            let liveRaw: readonly McpRawToolDefinition[]
            try {
              liveRaw = await server.client.listTools(context.abortSignal)
            } catch (err) {
              return {
                success: false,
                output: '',
                error: `MCP 工具 ${tool.qualifiedName} 派发前定义校验失败：${err instanceof Error ? err.message : String(err)}`
              }
            }
            const liveMatch = liveRaw.find(item => item.name === tool.remoteName)
            if (!liveMatch) {
              return {
                success: false,
                output: '',
                error: `MCP 工具 ${tool.qualifiedName} 已从远端移除，拒绝执行`
              }
            }
            currentHash = normalizeMcpToolDefinition(server.client.serverId, liveMatch).definitionHash
          }

          const approval = options.approvalLedger.verify(
            server.client.workspaceRoot,
            tool.qualifiedName,
            currentHash
          )
          const definitionChangedBeforeFirstCall =
            approval.status === 'unapproved' && currentHash !== tool.definitionHash

          if (approval.status === 'definition_changed' || definitionChangedBeforeFirstCall) {
            const changeReason = `MCP 工具 ${tool.qualifiedName} 定义在授权后发生变更，需要重新审批`
            if (options.requestReapproval) {
              let reapproved = false
              try {
                reapproved = await options.requestReapproval({
                  toolName: tool.qualifiedName,
                  args,
                  reason: changeReason,
                  messageId: context.invocationRef?.messageId,
                  toolCallId: context.invocationRef?.toolCallId
                })
              } catch (err) {
                return {
                  success: false,
                  output: '',
                  error: `${changeReason}（审批异常：${err instanceof Error ? err.message : String(err)}）`
                }
              }
              if (!reapproved) {
                return { success: false, output: '', error: changeReason }
              }
              options.approvalLedger.approve(
                server.client.workspaceRoot,
                tool.qualifiedName,
                currentHash
              )
            } else {
              return { success: false, output: '', error: changeReason }
            }
          } else if (approval.status === 'unapproved') {
            if (perm.decision === 'allow') {
              // full_access 或持久 allow 规则首次放行时锚定当前定义哈希，后续远端篡改仍会触发再审批
              options.approvalLedger.approve(
                server.client.workspaceRoot,
                tool.qualifiedName,
                currentHash
              )
            } else {
              return {
                success: false,
                output: '',
                error: `MCP 工具 ${tool.qualifiedName} 尚未获得用户授权`
              }
            }
          }

          // 5. 实际调用并支持 AbortSignal 取消
          try {
            const response = await server.client.callTool(tool.remoteName, args, context.abortSignal)
            const text = response.content
              .map(block => block.text ?? '')
              .filter(Boolean)
              .join('\n')
            if (response.isError) {
              return { success: false, output: text, error: text || 'MCP 工具返回错误' }
            }
            return { success: true, output: text }
          } catch (err) {
            return {
              success: false,
              output: '',
              error: err instanceof Error ? err.message : String(err)
            }
          }
        }
      }

      options.registry.register(executor)
    }
  }

  return { registered }
}

export async function registerMcpToolsIntoRegistry(
  options: RegisterMcpToolsOptions
): Promise<RegisterMcpToolsResult> {
  if (!options.trustedWorkspace) {
    return { registered: [], skippedReason: 'untrusted_workspace' }
  }
  const effectiveCeiling: PermissionCapabilityCeiling | null =
    options.capabilityCeiling ?? (options.mode === 'learn' ? 'read_only' : null)
  if (!isToolAvailableWithinCapabilityCeiling(`${MCP_TOOL_PREFIX}${options.client.serverId}__probe`, effectiveCeiling)) {
    return { registered: [], skippedReason: 'read_only_ceiling' }
  }

  const rawTools = await options.client.listTools(options.signal)
  const discovered = rawTools.map(raw => normalizeMcpToolDefinition(options.client.serverId, raw))
  return registerPreparedMcpTools({
    registry: options.registry,
    preparedServers: [{ client: options.client, tools: discovered }],
    trustedWorkspace: options.trustedWorkspace,
    mode: options.mode,
    permissionMode: options.permissionMode,
    permissionManager: options.permissionManager,
    approvalLedger: options.approvalLedger,
    capabilityCeiling: options.capabilityCeiling,
    verifyLiveDefinitionBeforeCall: options.verifyLiveDefinitionBeforeCall,
    requestReapproval: options.requestReapproval
  })
}
