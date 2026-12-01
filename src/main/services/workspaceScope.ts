import { relative } from 'path'
import { canonicalizeExistingPath, isPathWithinRoot } from '../../runtime/permissions/pathAccess'

/**
 * 目标是否落在任一已登记工作区之内（含根本身）。
 * 两边都按真实路径比较，短路径、链接目录与盘符大小写差异不构成绕过。
 */
export function isWithinRegisteredWorkspace(roots: readonly string[], targetPath: string): boolean {
  return roots.some(root => {
    const resolved = canonicalizeExistingPath(root)
    return resolved.ok && isPathWithinRoot(resolved.path, targetPath)
  })
}

export function resolveRegisteredWorkspaceRoot(roots: readonly string[], workspaceRoot: string): string | null {
  const requested = canonicalizeExistingPath(workspaceRoot)
  if (!requested.ok) return null
  for (const root of roots) {
    const registered = canonicalizeExistingPath(root)
    if (registered.ok && relative(registered.path, requested.path) === '') return registered.path
  }
  return null
}
