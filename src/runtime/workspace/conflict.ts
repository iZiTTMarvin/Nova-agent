import type { ToolContext, ToolResult } from '../tools/types'
import { containsWritePath, writerLeaseRegistry, type WriteLockScope } from './WriterLease'

export const WORKSPACE_CONFLICT_PREFIX = 'WORKSPACE_CONFLICT'

export function isWorkspaceConflictResult(result: ToolResult): boolean {
  return !result.success && result.output.startsWith(WORKSPACE_CONFLICT_PREFIX)
}

const guidanceByReason = {
  lease_timeout: '另一个会话正在写入工作区。请等它完成后重试，或先做只读分析。',
  externally_modified: '该文件在你读取后被外部修改。请重新用 read 工具读取最新内容后再编辑。',
  same_tree_busy: '同一任务树中的其他代理正在修改此路径。请先推进互不重叠的工作。',
  scope_reserved: '此路径已分给其他子代理。可用 task_steer 转交修改，或等它完成。',
  out_of_scope: '此路径超出派遣声明的 write_scope。请在总结中告知父代理需要修改的路径。'
} as const

export function workspaceConflictResult(reason: keyof typeof guidanceByReason, hint?: string): ToolResult {
  const guidance = guidanceByReason[reason]
  return {
    success: false,
    output: `${WORKSPACE_CONFLICT_PREFIX} [${reason}]: ${guidance}${hint ? `\n${hint}` : ''}`,
    error: guidance
  }
}

async function acquire(
  context: ToolContext,
  scope: WriteLockScope,
  transientIo = false
): Promise<{ conflict: ToolResult } | { release?: () => void; conflict?: undefined }> {
  const ownerRunId = context.resourceOwnerRunId ?? context.runId
  if (!ownerRunId || !scope.workspaceRoot) return {}
  const result = await writerLeaseRegistry.acquire({
    scope,
    ownerRunId,
    treeRootRunId: context.treeRootRunId ?? ownerRunId,
    abortSignal: context.abortSignal,
    transientIo
  })
  if (result.ok) return { release: result.release }
  if (result.reason === 'aborted') return {}
  const reason = result.reason === 'timeout' ? 'lease_timeout' : result.reason
  return { conflict: workspaceConflictResult(reason,
    [result.ownerName ?? result.holderRunId, result.path].filter(Boolean).join(' ')) }
}

/** 获取单文件写租约（含 run 级归属与 I/O 瞬态短锁）；工具退出必须在 finally 释放 release。 */
export async function acquirePathWriteLease(
  context: ToolContext,
  targetPath: string
): Promise<{ conflict: ToolResult } | { release?: () => void; conflict?: undefined }> {
  if (context.writeScope && !context.writeScope.some(path => containsWritePath(path, targetPath))) {
    return { conflict: workspaceConflictResult('out_of_scope', targetPath) }
  }
  return acquire(
    context,
    { kind: 'path', workspaceRoot: context.workspaceRoot ?? context.workingDir, targetPath },
    true
  )
}

export async function acquireWriterLeaseOrConflict(context: ToolContext, targetPath: string): Promise<ToolResult | null> {
  if (context.writeScope && !context.writeScope.some(path => containsWritePath(path, targetPath))) {
    return workspaceConflictResult('out_of_scope', targetPath)
  }
  const result = await acquire(context, {
    kind: 'path', workspaceRoot: context.workspaceRoot ?? context.workingDir, targetPath
  })
  return result.conflict ?? null
}

export function acquireWorkspaceWriteLock(context: ToolContext) {
  return acquire(context, { kind: 'workspace', workspaceRoot: context.workspaceRoot ?? context.workingDir })
}
