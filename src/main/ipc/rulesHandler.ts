/**
 * Rules 文件读写 IPC — 路径校验防止越界写入
 */
import { existsSync, lstatSync } from 'fs'
import { isAbsolute, join, relative } from 'path'
import { handle } from './secureIpc'
import { RULES_LIST, RULES_READ, RULES_WRITE, RULES_CREATE } from '../../shared/ipc/channels'
import {
  listRuleFiles,
  PROJECT_RULE_FILES,
  readRuleFile,
  writeRuleFile,
  buildNewGlobalRulePath,
  buildNewWorkspaceRulePath
} from '../../runtime/agent'
import { canonicalizeTargetPath, isPathWithinRoot } from '../../runtime/permissions/pathAccess'
import { getNovaHomeDir } from '../../runtime/settings/novaSettings'
import { getWorkspaceService } from '../services/WorkspaceService'
import { resolveRegisteredWorkspaceRoot } from '../services/workspaceScope'
import type {
  RuleFileEntry,
  RulesListParams,
  RulesReadParams,
  RulesWriteParams,
  RulesCreateParams
} from '../../shared/settings/types'

function requireRegisteredRoot(workspaceRoot: string): string {
  const root = resolveRegisteredWorkspaceRoot(getWorkspaceService().getRegisteredWorkspaceRoots(), workspaceRoot)
  if (root) return root
  throw new Error('该项目未在 Nova 中打开，不能编辑它的规则')
}

function resolveAllowedRulePath(absolutePath: string, workspaceRoot?: string | null): string {
  if (typeof absolutePath !== 'string' || !isAbsolute(absolutePath)) throw new Error('不允许访问该规则路径')
  const target = canonicalizeTargetPath(absolutePath)
  if (!target.ok || lstatSync(target.path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('不允许访问该规则路径')
  }

  const home = canonicalizeTargetPath(getNovaHomeDir())
  if (home.ok && isPathWithinRoot(join(home.path, 'rules'), target.path)) {
    return target.path
  }

  if (!workspaceRoot) throw new Error('不允许访问该规则路径')
  const root = requireRegisteredRoot(workspaceRoot)
  if (isPathWithinRoot(join(root, '.nova', 'rules'), target.path) ||
      PROJECT_RULE_FILES.some(file => relative(join(root, file), target.path) === '')) {
    return target.path
  }

  throw new Error('不允许访问该规则路径')
}

export function registerRulesHandler(): void {
  handle(RULES_LIST, async (_event, params: RulesListParams = {}): Promise<RuleFileEntry[]> => {
    const workspaceRoot = params.workspaceRoot
      ? resolveRegisteredWorkspaceRoot(getWorkspaceService().getRegisteredWorkspaceRoots(), params.workspaceRoot)
      : null
    return listRuleFiles(workspaceRoot)
  })

  handle(RULES_READ, async (_event, params: RulesReadParams): Promise<string> => {
    const absolutePath = resolveAllowedRulePath(params.absolutePath, params.workspaceRoot)
    if (!existsSync(absolutePath)) {
      throw new Error('规则文件不存在')
    }
    return readRuleFile(absolutePath)
  })

  handle(RULES_WRITE, async (_event, params: RulesWriteParams): Promise<void> => {
    const absolutePath = resolveAllowedRulePath(params.absolutePath, params.workspaceRoot)
    writeRuleFile(absolutePath, params.content)
  })

  handle(RULES_CREATE, async (_event, params: RulesCreateParams): Promise<RuleFileEntry> => {
    const content = params.content ?? `# ${params.name}\n\n`
    let absolutePath: string
    if (params.scope === 'global') {
      absolutePath = buildNewGlobalRulePath(params.name)
    } else {
      if (!params.workspaceRoot) {
        throw new Error('创建工作区规则需要先打开项目')
      }
      absolutePath = buildNewWorkspaceRulePath(requireRegisteredRoot(params.workspaceRoot), params.name)
    }
    absolutePath = resolveAllowedRulePath(absolutePath, params.workspaceRoot)
    // 新建不得覆盖已有规则；渲染层的重名提示只是体验层预检。
    if (existsSync(absolutePath)) {
      throw new Error('相同位置已存在该规则文件')
    }
    writeRuleFile(absolutePath, content)
    const listed = listRuleFiles(params.scope === 'global' ? null : params.workspaceRoot)
    const found = listed.find(e => {
      const candidate = canonicalizeTargetPath(e.absolutePath)
      return candidate.ok && relative(candidate.path, absolutePath) === ''
    })
    if (!found) {
      throw new Error('规则创建后未能索引到文件')
    }
    return found
  })
}
