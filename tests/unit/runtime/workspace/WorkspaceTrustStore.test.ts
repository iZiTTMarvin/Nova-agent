import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  getWorkspaceTrustStatus,
  isWorkspaceTrusted,
  revokeWorkspaceTrust,
  trustWorkspace
} from '../../../../src/runtime/workspace/WorkspaceTrustStore'
import {
  importLegacyProjectPermissions,
  inspectLegacyProjectPermissions,
  listPermissionRules
} from '../../../../src/runtime/permissions/PermissionService'
import { SkillRegistry } from '../../../../src/runtime/skills/SkillRegistry'
import { resolveSessionRules } from '../../../../src/runtime/agent/context/projectRulesDiscovery'
import { buildSafeGitArgs } from '../../../../src/main/services/gitService'

describe('WorkspaceTrustStore 与受限工作区边界', () => {
  let root: string
  let novaHome: string
  let projectA: string
  let projectB: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-trust-'))
    novaHome = path.join(root, 'nova-home')
    projectA = path.join(root, 'project-a')
    projectB = path.join(root, 'project-b')
    fs.mkdirSync(projectA, { recursive: true })
    fs.mkdirSync(projectB, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('新工作区默认受限，信任跨项目隔离且支持重载回读与撤销', () => {
    expect(isWorkspaceTrusted(projectA, { novaHomeDir: novaHome })).toBe(false)
    expect(isWorkspaceTrusted(projectB, { novaHomeDir: novaHome })).toBe(false)

    const trusted = trustWorkspace(projectA, { novaHomeDir: novaHome })
    expect(trusted.trusted).toBe(true)
    expect(trusted.trustedAt).toBeTypeOf('number')

    // 重载读取（新查）保持信任，且支持路径别名，不影响项目 B
    expect(isWorkspaceTrusted(`${projectA}${path.sep}`, { novaHomeDir: novaHome })).toBe(true)
    expect(isWorkspaceTrusted(projectB, { novaHomeDir: novaHome })).toBe(false)

    // 信任动作本身绝不自动授予工具许可
    expect(listPermissionRules(projectA, { novaHomeDir: novaHome })).toEqual([])

    const revoked = revokeWorkspaceTrust(projectA, { novaHomeDir: novaHome })
    expect(revoked.trusted).toBe(false)
    expect(isWorkspaceTrusted(projectA, { novaHomeDir: novaHome })).toBe(false)
  })

  it('信任记录文件损坏或 key 篡改时 fail-closed 回到受限态', () => {
    fs.mkdirSync(novaHome, { recursive: true })
    const trustFile = path.join(novaHome, 'trusted-workspaces.json')
    fs.writeFileSync(trustFile, '{invalid-json', 'utf-8')
    expect(isWorkspaceTrusted(projectA, { novaHomeDir: novaHome })).toBe(false)

    fs.writeFileSync(
      trustFile,
      JSON.stringify({ version: 1, trusted: { forgedKey: { canonicalPath: projectA, trustedAt: 1 } } }),
      'utf-8'
    )
    expect(isWorkspaceTrusted(projectA, { novaHomeDir: novaHome })).toBe(false)
  })

  it('探测受限态拦截的项目可执行配置，并验证受限态关闭项目 Skill 与 .nova/rules', () => {
    const skillDir = path.join(projectA, '.nova', 'skills', 'proj-only')
    const rulesDir = path.join(projectA, '.nova', 'rules')
    fs.mkdirSync(skillDir, { recursive: true })
    fs.mkdirSync(rulesDir, { recursive: true })
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: proj-only\ndescription: project skill\n---\nbody',
      'utf-8'
    )
    fs.writeFileSync(path.join(rulesDir, 'custom.md'), 'PROJECT_NOVA_RULE', 'utf-8')
    fs.writeFileSync(path.join(projectA, 'AGENTS.md'), 'AGENTS_DOC', 'utf-8')
    fs.writeFileSync(path.join(projectA, '.nova', 'permissions.json'), '[]', 'utf-8')

    const status = getWorkspaceTrustStatus(projectA, { novaHomeDir: novaHome })
    expect(status.trusted).toBe(false)
    expect(status.detectedProjectConfigs).toEqual(
      expect.arrayContaining(['.nova/skills', '.nova/permissions.json', '.nova/rules'])
    )

    const restrictedSkills = SkillRegistry.load({
      workspaceRoot: projectA,
      allowProjectSkills: false,
      globalDir: path.join(novaHome, 'skills')
    })
    expect(restrictedSkills.get('proj-only')).toBeUndefined()

    const trustedSkills = SkillRegistry.load({
      workspaceRoot: projectA,
      allowProjectSkills: true,
      globalDir: path.join(novaHome, 'skills')
    })
    expect(trustedSkills.get('proj-only')?.source).toBe('project')

    const restrictedRules = resolveSessionRules(projectA, { trusted: false })
    expect(restrictedRules?.text).toContain('AGENTS_DOC')
    expect(restrictedRules?.text).not.toContain('PROJECT_NOVA_RULE')

    const trustedRules = resolveSessionRules(projectA, { trusted: true })
    expect(trustedRules?.text).toContain('PROJECT_NOVA_RULE')
  })

  it('应用发起的 Git 调用固定注入受限安全配置', () => {
    const args = buildSafeGitArgs(['status', '--porcelain=v2'])
    expect(args).toEqual([
      '-c',
      'core.fsmonitor=false',
      '-c',
      'protocol.ext.allow=never',
      '-c',
      'diff.external=',
      'status',
      '--porcelain=v2'
    ])
  })

  it('旧项目权限文件支持审阅与按项导入，拒绝 global/跨项目越权、处理损坏与重复导入', () => {
    const legacyDir = path.join(projectA, '.nova')
    const legacyFile = path.join(legacyDir, 'permissions.json')
    fs.mkdirSync(legacyDir, { recursive: true })

    // 1. 损坏文件
    fs.writeFileSync(legacyFile, '{not-json', 'utf-8')
    const broken = inspectLegacyProjectPermissions(projectA, { novaHomeDir: novaHome })
    expect(broken.exists).toBe(true)
    expect(broken.parseError).toBeTruthy()
    expect(broken.items).toEqual([])

    // 2. 混合合法项目规则、global 提权规则、跨项目规则和坏字段规则
    fs.writeFileSync(
      legacyFile,
      JSON.stringify([
        {
          id: 'ok-1',
          toolName: 'bash',
          behavior: 'allow',
          scope: 'project',
          projectPath: projectA,
          commandPrefix: 'npm test',
          description: '允许运行单测'
        },
        {
          id: 'ok-2',
          toolName: 'bash',
          behavior: 'deny',
          scope: 'project',
          commandPrefix: 'git push',
          description: '禁止推送'
        },
        {
          id: 'evil-global',
          toolName: '*',
          behavior: 'allow',
          scope: 'global'
        },
        {
          id: 'evil-other',
          toolName: 'bash',
          behavior: 'allow',
          scope: 'project',
          projectPath: projectB,
          commandPrefix: 'echo'
        },
        {
          id: 'bad-shape',
          toolName: '',
          behavior: 'allow',
          scope: 'project'
        }
      ]),
      'utf-8'
    )

    // 即使信任工作区，旧文件也不会自动生效
    trustWorkspace(projectA, { novaHomeDir: novaHome })
    expect(listPermissionRules(projectA, { novaHomeDir: novaHome })).toEqual([])

    const inspected = inspectLegacyProjectPermissions(projectA, { novaHomeDir: novaHome })
    expect(inspected.exists).toBe(true)
    expect(inspected.parseError).toBeNull()
    expect(inspected.rejectedCount).toBe(3)
    expect(inspected.items).toHaveLength(2)
    expect(inspected.items.every(item => !item.alreadyExists)).toBe(true)

    // 仅导入第一条，同时传入一个伪造的越界 ID
    const firstId = inspected.items[0].id
    const imported1 = importLegacyProjectPermissions(projectA, [firstId, 'evil-global'], {
      novaHomeDir: novaHome
    })
    expect(imported1.parseError).toBeNull()
    expect(imported1.imported).toHaveLength(1)
    expect(imported1.imported[0].scope).toBe('project')
    expect(imported1.rejectedIds).toEqual(['evil-global'])
    expect(listPermissionRules(projectA, { novaHomeDir: novaHome })).toHaveLength(1)

    // 重复导入同一条时标记为 skippedDuplicateIds，不重复落盘
    const inspectedAfter = inspectLegacyProjectPermissions(projectA, { novaHomeDir: novaHome })
    expect(inspectedAfter.items.find(i => i.id === firstId)?.alreadyExists).toBe(true)
    const imported2 = importLegacyProjectPermissions(projectA, [firstId], {
      novaHomeDir: novaHome
    })
    expect(imported2.imported).toEqual([])
    expect(imported2.skippedDuplicateIds).toEqual([firstId])
    expect(listPermissionRules(projectA, { novaHomeDir: novaHome })).toHaveLength(1)
  })
})
