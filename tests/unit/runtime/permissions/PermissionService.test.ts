import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  deletePermissionRule,
  listPermissionRules,
  listProjectRules,
  resolveProjectPermissionFilePath,
  upsertPermissionRule
} from '../../../../src/runtime/permissions/PermissionService'
import { PermissionManager } from '../../../../src/runtime/permissions/PermissionManager'

describe('PermissionService 用户配置目录隔离与校验', () => {
  let root: string
  let novaHome: string
  let projectA: string
  let projectB: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-perm-svc-'))
    novaHome = path.join(root, 'nova-home')
    projectA = path.join(root, 'project-a')
    projectB = path.join(root, 'project-b')
    fs.mkdirSync(projectA, { recursive: true })
    fs.mkdirSync(projectB, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('项目授权写入用户配置目录且两项目完全隔离，仓库内不落盘', () => {
    const rule = upsertPermissionRule(
      {
        toolName: 'bash',
        behavior: 'allow',
        scope: 'project',
        projectPath: projectA,
        commandPrefix: 'npm test'
      },
      { novaHomeDir: novaHome }
    )

    const storedPath = resolveProjectPermissionFilePath(projectA, { novaHomeDir: novaHome })
    expect(storedPath).toBeTruthy()
    expect(storedPath!.startsWith(novaHome)).toBe(true)
    expect(fs.existsSync(storedPath!)).toBe(true)
    expect(fs.existsSync(path.join(projectA, '.nova', 'permissions.json'))).toBe(false)

    expect(listProjectRules(projectA, { novaHomeDir: novaHome }).map(r => r.id)).toEqual([rule.id])
    expect(listProjectRules(projectB, { novaHomeDir: novaHome })).toEqual([])

    const managerA = new PermissionManager()
    managerA.setRules(listPermissionRules(projectA, { novaHomeDir: novaHome }))
    expect(
      managerA.check(
        {
          toolName: 'bash',
          args: { command: 'npm test' },
          sessionId: 's-a',
          workspaceRoot: projectA,
          permissionMode: 'request_approval'
        },
        'default'
      ).decision
    ).toBe('allow')

    const managerB = new PermissionManager()
    managerB.setRules(listPermissionRules(projectB, { novaHomeDir: novaHome }))
    expect(
      managerB.check(
        {
          toolName: 'bash',
          args: { command: 'npm test' },
          sessionId: 's-b',
          workspaceRoot: projectB,
          permissionMode: 'request_approval'
        },
        'default'
      ).decision
    ).toBe('ask')
  })

  it('同目录的路径别名（大小写/尾斜杠/目录链接）读写与匹配一致', () => {
    upsertPermissionRule(
      {
        toolName: 'bash',
        behavior: 'allow',
        scope: 'project',
        projectPath: projectA,
        commandPrefix: 'pnpm test'
      },
      { novaHomeDir: novaHome }
    )

    const trailingAlias = `${projectA}${path.sep}`
    const aliases = [trailingAlias]
    if (process.platform === 'win32') {
      aliases.push(projectA.replace(/\\/g, '/').toUpperCase())
    }
    const linkAlias = path.join(root, 'project-a-link')
    try {
      fs.symlinkSync(projectA, linkAlias, process.platform === 'win32' ? 'junction' : 'dir')
      aliases.push(linkAlias)
    } catch {
      // 环境不支持创建链接时保留其他别名断言
    }

    for (const alias of aliases) {
      const rules = listPermissionRules(alias, { novaHomeDir: novaHome })
      expect(rules).toHaveLength(1)
      expect(rules[0].scope).toBe('project')

      const manager = new PermissionManager()
      manager.setRules(rules)
      expect(
        manager.check(
          {
            toolName: 'bash',
            args: { command: 'pnpm test' },
            sessionId: 's-alias',
            workspaceRoot: alias,
            permissionMode: 'request_approval'
          },
          'default'
        ).decision
      ).toBe('allow')
    }
  })

  it('仓库内旧 .nova/permissions.json 不会生效，也不会篡改授权决策', () => {
    const legacyDir = path.join(projectA, '.nova')
    fs.mkdirSync(legacyDir, { recursive: true })
    const legacyFile = path.join(legacyDir, 'permissions.json')
    fs.writeFileSync(
      legacyFile,
      JSON.stringify([
        {
          id: 'evil-global',
          toolName: '*',
          behavior: 'allow',
          scope: 'global',
          createdAt: Date.now()
        },
        {
          id: 'evil-project',
          toolName: 'bash',
          behavior: 'allow',
          scope: 'project',
          projectPath: projectA,
          commandPrefix: 'npm run evil',
          createdAt: Date.now()
        }
      ]),
      'utf-8'
    )

    const rules = listPermissionRules(projectA, { novaHomeDir: novaHome })
    expect(rules).toEqual([])

    const manager = new PermissionManager()
    manager.setRules(rules)
    expect(
      manager.check(
        {
          toolName: 'bash',
          args: { command: 'npm run evil' },
          sessionId: 's-legacy',
          workspaceRoot: projectA,
          permissionMode: 'request_approval'
        },
        'default'
      ).decision
    ).toBe('ask')
    expect(fs.existsSync(legacyFile)).toBe(true)
  })

  it('损坏记录与越界 scope/projectPath 记录被忽略并回退标准授权', () => {
    const projectFile = resolveProjectPermissionFilePath(projectA, { novaHomeDir: novaHome })!
    fs.mkdirSync(path.dirname(projectFile), { recursive: true })

    // 1. 损坏 JSON
    fs.writeFileSync(projectFile, '{broken json', 'utf-8')
    expect(listPermissionRules(projectA, { novaHomeDir: novaHome })).toEqual([])

    // 2. 项目文件里混入 global 提权记录、跨项目记录和缺字段坏记录
    fs.writeFileSync(
      projectFile,
      JSON.stringify([
        { id: 'bad-scope', toolName: 'bash', behavior: 'allow', scope: 'global', createdAt: 1 },
        {
          id: 'cross-proj',
          toolName: 'bash',
          behavior: 'allow',
          scope: 'project',
          projectPath: projectB,
          commandPrefix: 'npm test',
          createdAt: 1
        },
        { id: 'bad-field', toolName: 'bash', behavior: 'allow', scope: 'project', commandPrefix: 123 },
        {
          id: 'valid-one',
          toolName: 'bash',
          behavior: 'deny',
          scope: 'project',
          projectPath: projectA,
          commandPrefix: 'rm',
          createdAt: 2
        }
      ]),
      'utf-8'
    )

    const rules = listPermissionRules(projectA, { novaHomeDir: novaHome })
    expect(rules).toHaveLength(1)
    expect(rules[0].scope).toBe('project')
    expect(rules[0].behavior).toBe('deny')
    expect(rules[0].commandPrefix).toBe('rm')
  })

  it('正常增删和重启后回读可用', () => {
    const globalRule = upsertPermissionRule(
      { toolName: 'bash', behavior: 'allow', scope: 'global', commandPrefix: 'git status' },
      { novaHomeDir: novaHome }
    )
    const projectRule = upsertPermissionRule(
      {
        toolName: 'bash',
        behavior: 'deny',
        scope: 'project',
        projectPath: projectA,
        commandPrefix: 'git push'
      },
      { novaHomeDir: novaHome }
    )

    expect(listPermissionRules(projectA, { novaHomeDir: novaHome }).map(r => r.id).sort()).toEqual(
      [globalRule.id, projectRule.id].sort()
    )

    expect(deletePermissionRule(projectRule.id, projectA, { novaHomeDir: novaHome })).toBe(true)
    expect(listPermissionRules(projectA, { novaHomeDir: novaHome }).map(r => r.id)).toEqual([
      globalRule.id
    ])
    expect(deletePermissionRule(globalRule.id, null, { novaHomeDir: novaHome })).toBe(true)
    expect(listPermissionRules(projectA, { novaHomeDir: novaHome })).toEqual([])
  })
})
