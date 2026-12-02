import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  novaHome: '',
  registeredRoots: [] as string[]
}))

vi.mock('../../../src/main/ipc/secureIpc', () => ({
  handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
    mocks.handlers.set(channel, handler)
  }
}))

vi.mock('../../../src/main/services/WorkspaceService', () => ({
  getWorkspaceService: () => ({
    getRegisteredWorkspaceRoots: () => mocks.registeredRoots
  })
}))

vi.mock('../../../src/runtime/settings/novaSettings', () => ({
  getNovaHomeDir: () => mocks.novaHome
}))

import { registerRulesHandler } from '../../../src/main/ipc/rulesHandler'
import { RULES_CREATE, RULES_READ, RULES_WRITE } from '../../../src/shared/ipc/channels'

/** 真实临时目录 + 真实规则文件读写；只替换“已登记工作区列表”和 Nova 主目录 */
describe('rules IPC handler 路径范围', () => {
  let tmpDir: string
  let projectA: string
  let projectB: string
  let projectC: string

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.handlers.clear()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-rules-ipc-'))
    mocks.novaHome = path.join(tmpDir, 'nova-home')
    fs.mkdirSync(path.join(mocks.novaHome, 'rules'), { recursive: true })
    projectA = path.join(tmpDir, 'project-a')
    projectB = path.join(tmpDir, 'project-b')
    projectC = path.join(tmpDir, 'project-c')
    for (const project of [projectA, projectB, projectC]) {
      fs.mkdirSync(path.join(project, '.nova', 'rules'), { recursive: true })
    }
    mocks.registeredRoots = [projectA, projectB]
    registerRulesHandler()
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  const invoke = <T>(channel: string, params: unknown): Promise<T> =>
    mocks.handlers.get(channel)!({} as never, params) as Promise<T>

  const exists = (target: string): boolean => fs.existsSync(target)

  it('当前项目：可读、可写、可新建 .nova/rules 与根目录约定文件', async () => {
    const rulePath = path.join(projectA, '.nova', 'rules', 'a-rule.md')
    await invoke(RULES_WRITE, { absolutePath: rulePath, content: 'RULE_A', workspaceRoot: projectA })
    expect(fs.readFileSync(rulePath, 'utf-8')).toBe('RULE_A')
    expect(await invoke<string>(RULES_READ, { absolutePath: rulePath, workspaceRoot: projectA })).toBe('RULE_A')

    const agentsPath = path.join(projectA, 'AGENTS.md')
    await invoke(RULES_WRITE, { absolutePath: agentsPath, content: 'AGENTS_A', workspaceRoot: projectA })
    expect(fs.readFileSync(agentsPath, 'utf-8')).toBe('AGENTS_A')

    const created = await invoke<{ absolutePath: string }>(RULES_CREATE, {
      name: '新规则',
      scope: 'workspace',
      workspaceRoot: projectA,
      content: 'NEW_RULE'
    })
    expect(fs.readFileSync(created.absolutePath, 'utf-8')).toBe('NEW_RULE')
  })

  it('其他已登记项目：规则仍可编辑', async () => {
    const rulePath = path.join(projectB, '.nova', 'rules', 'b-rule.md')
    await invoke(RULES_WRITE, { absolutePath: rulePath, content: 'RULE_B', workspaceRoot: projectB })
    expect(fs.readFileSync(rulePath, 'utf-8')).toBe('RULE_B')
  })

  it('工作区子目录未单独登记时不能当作规则项目根', async () => {
    const nested = path.join(projectA, 'nested')
    fs.mkdirSync(nested)
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(invoke(RULES_CREATE, { name: 'nested', scope: 'workspace', workspaceRoot: nested }))
        .rejects.toThrow('未在 Nova 中打开')
      expect(fs.readdirSync(nested)).toEqual([])
    }
  })

  it('全局规则：不需要项目根即可读写与新建', async () => {
    const globalPath = path.join(mocks.novaHome, 'rules', 'g-rule.md')
    await invoke(RULES_WRITE, { absolutePath: globalPath, content: 'GLOBAL' })
    expect(fs.readFileSync(globalPath, 'utf-8')).toBe('GLOBAL')
    expect(await invoke<string>(RULES_READ, { absolutePath: globalPath })).toBe('GLOBAL')

    const created = await invoke<{ scope: string }>(RULES_CREATE, {
      name: 'global-new',
      scope: 'global',
      content: 'GLOBAL_NEW'
    })
    expect(created.scope).toBe('global')
    expect(fs.readFileSync(path.join(mocks.novaHome, 'rules', 'global-new.md'), 'utf-8')).toBe('GLOBAL_NEW')
  })

  it('过期项目根：没有会话的项目读写与新建均被拒绝且无写入', async () => {
    const rulePath = path.join(projectC, '.nova', 'rules', 'c-rule.md')
    await expect(
      invoke(RULES_WRITE, { absolutePath: rulePath, content: 'C', workspaceRoot: projectC })
    ).rejects.toThrow('未在 Nova 中打开')
    await expect(
      invoke(RULES_CREATE, { name: 'c', scope: 'workspace', workspaceRoot: projectC })
    ).rejects.toThrow('未在 Nova 中打开')

    fs.writeFileSync(rulePath, 'KEEP')
    await expect(
      invoke<string>(RULES_READ, { absolutePath: rulePath, workspaceRoot: projectC })
    ).rejects.toThrow('未在 Nova 中打开')
    expect(fs.readFileSync(rulePath, 'utf-8')).toBe('KEEP')
    expect(fs.readdirSync(path.join(projectC, '.nova', 'rules'))).toEqual(['c-rule.md'])
  })

  it('伪造项目根：自报未登记路径去写已登记项目的规则被拒绝且无写入', async () => {
    const rulePath = path.join(projectA, '.nova', 'rules', 'forged.md')
    await expect(
      invoke(RULES_WRITE, { absolutePath: rulePath, content: 'FORGED', workspaceRoot: projectC })
    ).rejects.toThrow('未在 Nova 中打开')
    expect(exists(rulePath)).toBe(false)
  })

  it('用 .. 或缺省项目根越出规则目录均被拒绝且无写入', async () => {
    const escaping = [projectA, '.nova', 'rules', '..', '..', 'outside.md'].join(path.sep)
    await expect(
      invoke(RULES_WRITE, { absolutePath: escaping, content: 'X', workspaceRoot: projectA })
    ).rejects.toThrow('不允许访问该规则路径')
    expect(exists(path.join(projectA, 'outside.md'))).toBe(false)

    await expect(
      invoke(RULES_WRITE, { absolutePath: path.join(projectA, 'AGENTS.md'), content: 'X' })
    ).rejects.toThrow('不允许访问该规则路径')
    expect(exists(path.join(projectA, 'AGENTS.md'))).toBe(false)
  })
})
