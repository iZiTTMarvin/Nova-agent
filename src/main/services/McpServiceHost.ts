/**
 * 主进程 MCP 连接与审批账本宿主。
 * 按规范化工作区管理 StdioMcpClient 生命周期：配置文件不变时复用连接，配置变更自动重启，
 * 未信任工作区或无配置文件时零开销直接跳过，应用退出时统一关闭全部子进程。
 */
import { canonicalWorkspaceKey } from '../../runtime/permissions/pathAccess'
import { isWorkspaceMcpConfigApproved, isWorkspaceTrusted } from '../../runtime/workspace'
import {
  McpApprovalLedger,
  StdioMcpClient,
  hasWorkspaceMcpConfig,
  loadWorkspaceMcpConfig,
  normalizeMcpToolDefinition,
  type PreparedMcpServerTools
} from '../../runtime/mcp'

interface WorkspaceMcpPoolEntry {
  readonly fingerprint: string
  readonly clients: StdioMcpClient[]
}

const poolsByWorkspace = new Map<string, WorkspaceMcpPoolEntry>()
const workspaceLocks = new Map<string, Promise<void>>()
const sharedApprovalLedger = new McpApprovalLedger()

async function closeClients(clients: readonly StdioMcpClient[]): Promise<void> {
  await Promise.allSettled(clients.map(client => client.close()))
}

/** 按工作区串行化连接池重建与关闭，避免并发 turn 覆盖缓存时遗留孤儿 MCP 子进程。 */
async function withWorkspaceLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = workspaceLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock
  })
  const tail = prev.then(() => current, () => current)
  workspaceLocks.set(key, tail)
  await prev.catch(() => undefined)
  try {
    return await fn()
  } finally {
    release()
    if (workspaceLocks.get(key) === tail) {
      workspaceLocks.delete(key)
    }
  }
}

export interface PreparedWorkspaceMcpResult {
  readonly servers: readonly PreparedMcpServerTools[]
  readonly approvalLedger: McpApprovalLedger
}

export async function prepareWorkspaceMcpTools(input: {
  readonly workspaceRoot: string
  readonly signal?: AbortSignal
}): Promise<PreparedWorkspaceMcpResult> {
  const key = canonicalWorkspaceKey(input.workspaceRoot)
  return await withWorkspaceLock(key, async () => {
    if (input.signal?.aborted) {
      return { servers: [], approvalLedger: sharedApprovalLedger }
    }

    const loaded = loadWorkspaceMcpConfig({
      workspaceRoot: input.workspaceRoot,
      trustedWorkspace: hasWorkspaceMcpConfig(input.workspaceRoot) && isWorkspaceTrusted(input.workspaceRoot)
    })
    for (const diag of loaded.diagnostics) {
      console.warn(`[McpServiceHost] 配置跳过${diag.serverId ? ` (${diag.serverId})` : ''}: ${diag.message}`)
    }

    const existing = poolsByWorkspace.get(key)
    const isApproved = () => isWorkspaceMcpConfigApproved(input.workspaceRoot, loaded.fingerprint)
    if (loaded.servers.length === 0 || !isApproved()) {
      if (existing) {
        poolsByWorkspace.delete(key)
        await closeClients(existing.clients)
      }
      return { servers: [], approvalLedger: sharedApprovalLedger }
    }

    let clients: StdioMcpClient[]
    if (existing && existing.fingerprint === loaded.fingerprint) {
      clients = existing.clients
    } else {
      if (existing) {
        poolsByWorkspace.delete(key)
        await closeClients(existing.clients)
      }
      if (input.signal?.aborted || !isApproved()) {
        return { servers: [], approvalLedger: sharedApprovalLedger }
      }
      clients = loaded.servers.map(cfg => new StdioMcpClient(cfg))
      poolsByWorkspace.set(key, {
        fingerprint: loaded.fingerprint,
        clients
      })
    }

    const prepared: PreparedMcpServerTools[] = []
    for (const client of clients) {
      if (input.signal?.aborted || !isApproved()) break
      try {
        const rawTools = await client.listTools(input.signal)
        const tools = rawTools.map(raw => normalizeMcpToolDefinition(client.serverId, raw))
        if (tools.length > 0) {
          prepared.push({ client, tools })
        }
      } catch (error) {
        console.warn(
          `[McpServiceHost] 加载 MCP 服务 "${client.serverId}" 工具列表失败，已跳过:`,
          error instanceof Error ? error.message : String(error)
        )
      }
    }

    return {
      servers: isApproved() ? prepared : [],
      approvalLedger: sharedApprovalLedger
    }
  })
}

export async function closeWorkspaceMcpHost(workspaceRoot: string): Promise<void> {
  const key = canonicalWorkspaceKey(workspaceRoot)
  // 先立即关闭已在池中的连接以打断阻塞中的 listTools，再排队清理同工作区在途重建
  const immediate = poolsByWorkspace.get(key)
  if (immediate) {
    poolsByWorkspace.delete(key)
    await closeClients(immediate.clients)
  }
  await withWorkspaceLock(key, async () => {
    const trailing = poolsByWorkspace.get(key)
    if (!trailing) return
    poolsByWorkspace.delete(key)
    await closeClients(trailing.clients)
  })
}

export async function closeAllMcpHosts(): Promise<void> {
  const closeSnapshot = async (): Promise<void> => {
    const all = [...poolsByWorkspace.values()]
    poolsByWorkspace.clear()
    await Promise.allSettled(all.map(entry => closeClients(entry.clients)))
  }
  await closeSnapshot()
  const pendingLocks = [...workspaceLocks.values()]
  if (pendingLocks.length > 0) {
    await Promise.allSettled(pendingLocks)
    await closeSnapshot()
  }
}
