import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  registeredRoots: [] as string[],
  currentProjectPath: null as string | null,
  novaHome: '',
  searchWorkspaceFiles: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: class {},
  shell: { openPath: vi.fn() },
  app: { getPath: () => '/tmp/nova-test' }
}))

vi.mock('../../../src/main/ipc/secureIpc', () => ({
  handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
    mocks.handlers.set(channel, listener)
  }
}))

vi.mock('../../../src/main/services/WorkspaceService', () => ({
  getWorkspaceService: () => ({
    setBroadcaster: vi.fn(),
    getState: () => ({ currentProjectPath: mocks.currentProjectPath, availableSessions: [] }),
    getRegisteredWorkspaceRoots: () => mocks.registeredRoots
  })
}))

vi.mock('../../../src/main/services/fileSearchService', () => ({
  searchWorkspaceFiles: (...args: unknown[]) => mocks.searchWorkspaceFiles(...args)
}))

vi.mock('../../../src/runtime/settings/novaSettings', () => ({
  getNovaHomeDir: () => mocks.novaHome
}))

import { registerWorkspaceHandler } from '../../../src/main/ipc/workspaceHandler'
import { registerPermissionHandler } from '../../../src/main/ipc/permissionHandler'
import {
  PERMISSION_DELETE,
  PERMISSION_LIST,
  PERMISSION_UPSERT,
  WORKSPACE_SEARCH_FILES
} from '../../../src/shared/ipc/channels'

describe('workspace:search-files 与 permission IPC 已登记工作区边界', () => {
  let root: string
  let projectA: string
  let projectB: string
  let outsideDir: string

  const invoke = <T>(channel: string, params?: unknown): Promise<T> =>
    mocks.handlers.get(channel)!({} as never, params) as Promise<T>

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.handlers.clear()
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-ipc-scope-'))
    mocks.novaHome = path.join(root, 'nova-home')
    projectA = path.join(root, 'project-a')
    projectB = path.join(root, 'project-b')
    outsideDir = path.join(root, 'outside')
    fs.mkdirSync(projectA, { recursive: true })
    fs.mkdirSync(projectB, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    mocks.registeredRoots = [projectA, projectB]
    mocks.currentProjectPath = projectA
    mocks.searchWorkspaceFiles.mockResolvedValue(['src/a.ts'])
    registerWorkspaceHandler(() => null)
    registerPermissionHandler()
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('文件搜索接受当前和其他已登记根，并传入规范化路径；拒绝未登记目录与外部别名', async () => {
    const resA = await invoke<string[]>(WORKSPACE_SEARCH_FILES, {
      workspaceRoot: `${projectA}${path.sep}`,
      query: 'a'
    })
    expect(resA).toEqual(['src/a.ts'])
    expect(mocks.searchWorkspaceFiles).toHaveBeenCalledTimes(1)
    expect(mocks.searchWorkspaceFiles.mock.calls[0][0]).toBe(fs.realpathSync.native(projectA))

    await invoke<string[]>(WORKSPACE_SEARCH_FILES, { workspaceRoot: projectB, query: 'b' })
    expect(mocks.searchWorkspaceFiles).toHaveBeenCalledTimes(2)

    await expect(
      invoke(WORKSPACE_SEARCH_FILES, { workspaceRoot: outsideDir, query: 'x' })
    ).rejects.toThrow('已在 Nova 中打开')
    expect(mocks.searchWorkspaceFiles).toHaveBeenCalledTimes(2)

    const nested = path.join(projectA, 'sub')
    fs.mkdirSync(nested)
    await expect(
      invoke(WORKSPACE_SEARCH_FILES, { workspaceRoot: nested, query: 'x' })
    ).rejects.toThrow('已在 Nova 中打开')

    const externalAlias = path.join(projectA, 'ext-link')
    try {
      fs.symlinkSync(outsideDir, externalAlias, process.platform === 'win32' ? 'junction' : 'dir')
      await expect(
        invoke(WORKSPACE_SEARCH_FILES, { workspaceRoot: externalAlias, query: 'x' })
      ).rejects.toThrow('已在 Nova 中打开')
    } catch {
      // 环境不支持链接时略过
    }
    expect(mocks.searchWorkspaceFiles).toHaveBeenCalledTimes(2)
  })

  it('权限 IPC 保留无项目时的全局用法，拒绝未登记项目，允许已登记项目规则读写删', async () => {
    mocks.currentProjectPath = null
    mocks.registeredRoots = [projectA]

    const globalRule = await invoke<{ id: string }>(PERMISSION_UPSERT, {
      toolName: 'bash',
      behavior: 'allow',
      scope: 'global',
      commandPrefix: 'git status'
    })
    const globalList = await invoke<Array<{ id: string }>>(PERMISSION_LIST, {})
    expect(globalList.map(r => r.id)).toEqual([globalRule.id])

    await expect(
      invoke(PERMISSION_LIST, { projectPath: outsideDir })
    ).rejects.toThrow('项目目录未在 Nova 中打开')
    await expect(
      invoke(PERMISSION_DELETE, { ruleId: globalRule.id, projectPath: outsideDir })
    ).rejects.toThrow('项目目录未在 Nova 中打开')

    mocks.currentProjectPath = projectA
    const projectRule = await invoke<{ id: string; projectPath?: string }>(PERMISSION_UPSERT, {
      toolName: 'bash',
      behavior: 'deny',
      scope: 'project',
      projectPath: `${projectA}${path.sep}`,
      commandPrefix: 'rm -rf'
    })
    expect(projectRule.projectPath).toBe(fs.realpathSync.native(projectA))

    await expect(
      invoke(PERMISSION_UPSERT, {
        toolName: 'bash',
        behavior: 'allow',
        scope: 'project',
        projectPath: outsideDir,
        commandPrefix: 'echo'
      })
    ).rejects.toThrow('当前打开的项目')

    const deleted = await invoke<{ deleted: boolean }>(PERMISSION_DELETE, {
      ruleId: projectRule.id,
      projectPath: projectA
    })
    expect(deleted.deleted).toBe(true)
  })
})
