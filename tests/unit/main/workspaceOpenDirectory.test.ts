import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  openPath: vi.fn(),
  registeredRoots: [] as string[]
}))

vi.mock('../../../src/main/ipc/secureIpc', () => ({
  handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
    mocks.handlers.set(channel, handler)
  }
}))

vi.mock('electron', () => ({
  BrowserWindow: class {},
  shell: { openPath: mocks.openPath }
}))

vi.mock('../../../src/main/services/WorkspaceService', () => ({
  getWorkspaceService: () => ({
    setBroadcaster: vi.fn(),
    getState: vi.fn(),
    getRegisteredWorkspaceRoots: () => mocks.registeredRoots
  })
}))

vi.mock('../../../src/main/services/fileSearchService', () => ({
  searchWorkspaceFiles: vi.fn()
}))

import { registerWorkspaceHandler } from '../../../src/main/ipc/workspaceHandler'
import { WORKSPACE_OPEN_DIRECTORY } from '../../../src/shared/ipc/channels'

describe('workspace:open-directory IPC handler', () => {
  let tmpDir: string
  let projectRoot: string
  let plainFile: string
  let outsideDir: string

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.handlers.clear()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-open-dir-'))
    projectRoot = path.join(tmpDir, 'project')
    fs.mkdirSync(path.join(projectRoot, 'sub'), { recursive: true })
    plainFile = path.join(projectRoot, 'notes.txt')
    fs.writeFileSync(plainFile, 'not a directory')
    outsideDir = path.join(tmpDir, 'unregistered')
    fs.mkdirSync(outsideDir)
    mocks.registeredRoots = [projectRoot]
    mocks.openPath.mockResolvedValue('')
    registerWorkspaceHandler(() => null)
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  const openDirectory = (params: unknown): Promise<void> =>
    mocks.handlers.get(WORKSPACE_OPEN_DIRECTORY)!({} as never, params) as Promise<void>

  it('缺少或非法路径时抛错', async () => {
    await expect(openDirectory({ path: '' })).rejects.toThrow('缺少目录路径')
    await expect(openDirectory({ path: null })).rejects.toThrow('缺少目录路径')
    expect(mocks.openPath).not.toHaveBeenCalled()
  })

  it('有效项目目录：按真实路径交给系统打开', async () => {
    await openDirectory({ path: path.join(projectRoot, 'sub') })
    expect(mocks.openPath).toHaveBeenCalledTimes(1)
    expect(mocks.openPath).toHaveBeenCalledWith(fs.realpathSync.native(path.join(projectRoot, 'sub')))
  })

  it('目录不存在时抛错', async () => {
    await expect(openDirectory({ path: path.join(tmpDir, 'missing') })).rejects.toThrow('工作区目录不存在')
    expect(mocks.openPath).not.toHaveBeenCalled()
  })

  it('项目内的普通文件不被打开', async () => {
    await expect(openDirectory({ path: plainFile })).rejects.toThrow('不能打开文件')
    expect(mocks.openPath).not.toHaveBeenCalled()
  })

  it('未登记的目录不被打开', async () => {
    await expect(openDirectory({ path: outsideDir })).rejects.toThrow('已在 Nova 中打开项目')
    expect(mocks.openPath).not.toHaveBeenCalled()
  })

  it('shell.openPath 返回错误信息时抛错', async () => {
    mocks.openPath.mockResolvedValue('Access denied')
    await expect(openDirectory({ path: projectRoot })).rejects.toThrow('无法打开目录：Access denied')
  })
})
