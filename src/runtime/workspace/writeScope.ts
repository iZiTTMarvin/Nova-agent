import { isAbsolute, resolve, win32 } from 'node:path'
import { isSubagentWriteScope } from '../../shared/run/types'
import { canonicalizeTargetPath } from '../permissions/pathAccess'
import { containsWritePath } from './WriterLease'

export function resolveWriteScope(root: string, scope: unknown): readonly string[] {
  if (!isSubagentWriteScope(scope)) throw new Error('异步写子任务必须声明非空 write_scope')
  const workspace = canonicalizeTargetPath(root)
  if (!workspace.ok) throw new Error(workspace.reason)
  return scope.map(entry => {
    if (isAbsolute(entry) || win32.isAbsolute(entry) || /^[a-z]:/i.test(entry)) {
      throw new Error(`write_scope 必须使用工作区相对路径：${entry}`)
    }
    const lexical = resolve(workspace.path, entry)
    const candidate = canonicalizeTargetPath(lexical)
    if (!containsWritePath(workspace.path, lexical) || !candidate.ok || !containsWritePath(workspace.path, candidate.path)) {
      throw new Error(`write_scope 超出工作区：${entry}`)
    }
    return candidate.path
  })
}
