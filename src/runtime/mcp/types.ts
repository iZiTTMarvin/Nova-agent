export interface McpServerConfig {
  /** 服务标识（小写字母/数字/连字符/下划线，用于拼装 mcp__<serverId>__<tool>） */
  readonly id: string
  /** 本地可执行命令 */
  readonly command: string
  readonly args?: readonly string[]
  /** 仅允许显式传入的额外环境变量，不透传宿主未白名单凭据 */
  readonly env?: Readonly<Record<string, string>>
  /** 该 MCP 服务绑定的工作区根路径（严格隔离，禁止跨工作区调用） */
  readonly workspaceRoot: string
  /** 必须为已信任工作区才允许启动与注册 */
  readonly trustedWorkspace: boolean
  /** 单次 JSON-RPC 请求超时（ms，默认 30_000） */
  readonly requestTimeoutMs?: number
}

export interface McpRawToolDefinition {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
}

export interface McpToolSchemaObject {
  readonly type: 'object'
  readonly properties: Readonly<Record<string, Record<string, unknown>>>
  readonly required?: readonly string[]
}

export interface McpDiscoveredTool {
  readonly qualifiedName: string
  readonly serverId: string
  readonly remoteName: string
  readonly description: string
  readonly parameters: McpToolSchemaObject
  /** 规范化定义 SHA-256，用于检测授权后工具描述或参数定义的变更（防 TOCTOU） */
  readonly definitionHash: string
}

export interface McpCallContentBlock {
  readonly type: string
  readonly text?: string
}

export interface McpToolCallResponse {
  readonly content: readonly McpCallContentBlock[]
  readonly isError?: boolean
}

export interface McpClientPort {
  readonly serverId: string
  readonly workspaceRoot: string
  listTools(signal?: AbortSignal): Promise<readonly McpRawToolDefinition[]>
  callTool(
    remoteName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<McpToolCallResponse>
  close(): Promise<void>
}

export type McpApprovalStatus = 'approved' | 'unapproved' | 'definition_changed'

export interface McpApprovalCheckResult {
  readonly status: McpApprovalStatus
  readonly expectedHash?: string
  readonly currentHash: string
}

export interface McpConfigLoadDiagnostic {
  readonly serverId?: string
  readonly message: string
}

export interface LoadedMcpWorkspaceConfig {
  readonly configPath: string | null
  readonly fingerprint: string
  readonly servers: readonly McpServerConfig[]
  readonly diagnostics: readonly McpConfigLoadDiagnostic[]
}

export interface PreparedMcpServerTools {
  readonly client: McpClientPort
  readonly tools: readonly McpDiscoveredTool[]
}
