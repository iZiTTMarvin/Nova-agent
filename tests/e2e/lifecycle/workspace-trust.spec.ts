/**
 * 受限工作区、旧项目权限审阅导入与非测试宿主浏览器 IPC 隔离 E2E
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron } from '@playwright/test'
import {
  BROWSER_GET_SNAPSHOT,
  BROWSER_OBSERVE,
  PERMISSION_IMPORT_LEGACY,
  PERMISSION_INSPECT_LEGACY,
  PERMISSION_LIST,
  WORKSPACE_GET_TRUST,
  WORKSPACE_SEARCH_FILES,
  WORKSPACE_SELECT_PROJECT,
  WORKSPACE_SET_TRUST
} from '../../../src/shared/ipc/channels'
import { expect, test } from '../fixtures/nova'

const execFileAsync = promisify(execFile)

const repoRoot = path.resolve(__dirname, '../../..')

test('受限工作区全生命周期：静默默认受限、普通聊天可用、信任/重载/撤销生效且跨工作区隔离', async ({ nova }) => {
  const skillDir = path.join(nova.workspacePath, '.nova', 'skills', 'trust-probe')
  await mkdir(skillDir, { recursive: true })
  await writeFile(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: trust-probe\ndescription: 信任边界探针\n---\n# trust-probe\n',
    'utf8'
  )
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))

  // 默认静默受限：无阻塞弹窗、无常驻顶栏受限横幅
  await expect(nova.page.getByRole('dialog')).toHaveCount(0)
  await expect(nova.page.locator('.content-topbar')).not.toContainText('受限')

  const initialTrust = await nova.invoke(WORKSPACE_GET_TRUST, {})
  expect(initialTrust.trusted).toBe(false)
  expect(initialTrust.detectedProjectConfigs.length).toBeGreaterThan(0)

  // 受限态下正常聊天可用
  nova.provider.enqueue({ kind: 'text', text: 'RESTRICTED_CHAT_OK' })
  await nova.sendPrompt('受限态下正常对话')
  await expect(nova.page.getByText('RESTRICTED_CHAT_OK', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()

  // 受限态下不加载项目技能
  const skillsWhileRestricted = await nova.invoke('skill:list')
  expect(skillsWhileRestricted.skills.map(s => s.name)).not.toContain('trust-probe')

  // 打开设置 → 权限与能力，切换信任
  await nova.page.getByRole('button', { name: '设置', exact: true }).click()
  await nova.page.getByRole('tab', { name: /权限与能力/ }).click()
  await expect(nova.page.getByText('工作区信任')).toBeVisible()
  await nova.page.getByRole('button', { name: '信任此工作区', exact: true }).click()
  await expect(nova.page.getByRole('button', { name: '撤销信任', exact: true })).toBeVisible()

  // 重载后仍保持信任，且项目技能已生效
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  expect((await nova.invoke(WORKSPACE_GET_TRUST, {})).trusted).toBe(true)
  const skillsAfterTrust = await nova.invoke('skill:list')
  expect(skillsAfterTrust.skills.map(s => s.name)).toContain('trust-probe')

  // 信任本身不授予高风险工具许可（自动档高风险命令仍弹出审批条）
  nova.provider.enqueue(
    { kind: 'tool', name: 'bash', arguments: { command: 'Remove-Item -Recurse -Force trust-risk-check' }, callId: 'trust_risk' },
    { kind: 'text', text: 'SHOULD_NOT_BYPASS' }
  )
  await nova.sendPrompt('执行高风险命令验证信任不自动授权')
  const permissionBar = nova.page.locator('.inline-perm')
  await expect(permissionBar.getByRole('button', { name: '拒绝', exact: true })).toBeVisible()
  await permissionBar.getByRole('button', { name: '拒绝', exact: true }).click()
  await nova.waitUntilIdle()

  // 撤销信任并重载：项目技能退出生效
  await nova.invoke(WORKSPACE_SET_TRUST, { workspaceRoot: nova.workspacePath, trusted: false })
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  expect((await nova.invoke(WORKSPACE_GET_TRUST, {})).trusted).toBe(false)
  const skillsAfterRevoke = await nova.invoke('skill:list')
  expect(skillsAfterRevoke.skills.map(s => s.name)).not.toContain('trust-probe')

  // 重新信任项目 A，切换到项目 B：不串信任
  await nova.invoke(WORKSPACE_SET_TRUST, { workspaceRoot: nova.workspacePath, trusted: true })
  const workspaceB = await mkdtemp(path.join(os.tmpdir(), 'nova-e2e-trust-b-'))
  try {
    await nova.invoke(WORKSPACE_SELECT_PROJECT, { path: workspaceB })
    expect((await nova.invoke(WORKSPACE_GET_TRUST, {})).trusted).toBe(false)
  } finally {
    await nova.invoke(WORKSPACE_SELECT_PROJECT, { path: nova.workspacePath }).catch(() => {})
    await rm(workspaceB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }

  expect(nova.pageErrors).toEqual([])
})

test('旧 .nova/permissions.json 需信任并显式审阅导入：取消不写入，导入后跨重载生效且不改原文件', async ({ nova }) => {
  const legacyDir = path.join(nova.workspacePath, '.nova')
  const legacyFile = path.join(legacyDir, 'permissions.json')
  await mkdir(legacyDir, { recursive: true })
  const rawLegacy = JSON.stringify([
    {
      toolName: 'bash',
      behavior: 'allow',
      scope: 'project',
      commandPrefix: 'npm test',
      description: '旧项目测试规则'
    },
    {
      toolName: 'bash',
      behavior: 'allow',
      scope: 'global',
      commandPrefix: 'rm -rf'
    }
  ], null, 2)
  await writeFile(legacyFile, rawLegacy, 'utf8')

  // 未信任时旧规则不生效，且直接导入被拒
  expect((await nova.invoke(PERMISSION_LIST, {})).some(r => r.commandPrefix === 'npm test')).toBe(false)
  const inspectUntrusted = await nova.invoke(PERMISSION_INSPECT_LEGACY, {})
  expect(inspectUntrusted.exists).toBe(true)
  expect(inspectUntrusted.items).toHaveLength(1)
  expect(inspectUntrusted.rejectedCount).toBe(1)
  const validRuleId = inspectUntrusted.items[0].id
  await expect(
    nova.invoke(PERMISSION_IMPORT_LEGACY, { selectedRuleIds: [validRuleId] })
  ).rejects.toThrow()

  // 信任后旧规则仍不自动生效
  await nova.invoke(WORKSPACE_SET_TRUST, { workspaceRoot: nova.workspacePath, trusted: true })
  expect((await nova.invoke(PERMISSION_LIST, {})).some(r => r.commandPrefix === 'npm test')).toBe(false)

  // 打开设置 → 权限与能力，勾选后先点取消，不导入
  await nova.page.getByRole('button', { name: '设置', exact: true }).click()
  await nova.page.getByRole('tab', { name: /权限与能力/ }).click()
  await expect(nova.page.getByText('旧项目权限文件审阅')).toBeVisible()
  await nova.page.locator('.permissions-settings-panel input[type="checkbox"]').first().check()
  await nova.page.getByRole('button', { name: /导入所选/ }).click()
  await nova.page.getByRole('button', { name: '取消', exact: true }).click()
  expect((await nova.invoke(PERMISSION_LIST, {})).some(r => r.commandPrefix === 'npm test')).toBe(false)

  // 再次点导入并确认
  await nova.page.getByRole('button', { name: /导入所选/ }).click()
  await nova.page.getByRole('button', { name: '确认导入', exact: true }).click()
  await expect(nova.page.getByText(/已导入 1 条/)).toBeVisible()

  // 原仓库旧文件未被修改，且重载后新规则来自用户配置目录仍生效
  expect(await readFile(legacyFile, 'utf8')).toBe(rawLegacy)
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  expect((await nova.invoke(PERMISSION_LIST, {})).some(r => r.commandPrefix === 'npm test')).toBe(true)

  // 重复导入被识别为重复跳过
  const dupResult = await nova.invoke(PERMISSION_IMPORT_LEGACY, { selectedRuleIds: [validRuleId] })
  expect(dupResult.imported).toHaveLength(0)
  expect(dupResult.skippedDuplicateIds).toEqual([validRuleId])

  expect(nova.pageErrors).toEqual([])
})

test('非测试宿主启动时不暴露浏览器测试专用 IPC，但产品浏览器列表命令仍可用', async () => {
  const profileRoot = await mkdtemp(path.join(os.tmpdir(), 'nova-e2e-nontest-ipc-'))
  const userDataDir = path.join(profileRoot, 'userData')
  await Promise.all([
    mkdir(path.join(profileRoot, 'appdata'), { recursive: true }),
    mkdir(path.join(profileRoot, 'xdg'), { recursive: true }),
    mkdir(path.join(profileRoot, 'home'), { recursive: true }),
    mkdir(userDataDir, { recursive: true })
  ])

  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string' && k !== 'NOVA_E2E') env[k] = v
  }
  env.NODE_ENV = 'production'
  env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true'
  env.APPDATA = path.join(profileRoot, 'appdata')
  env.XDG_CONFIG_HOME = path.join(profileRoot, 'xdg')
  env.HOME = path.join(profileRoot, 'home')
  env.USERPROFILE = path.join(profileRoot, 'home')

  const app = await electron.launch({
    args: [`--user-data-dir=${userDataDir}`, repoRoot],
    cwd: repoRoot,
    env
  })
  try {
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))

    const productResult = await page.evaluate(async (ch) => {
      const api = (window as typeof window & { api: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> } }).api
      return api.invoke(ch, {})
    }, BROWSER_GET_SNAPSHOT)
    expect(productResult).toBeDefined()

    const blockedError = await page.evaluate(async (ch) => {
      const api = (window as typeof window & { api: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> } }).api
      try {
        await api.invoke(ch, { browserId: 'nonexistent' })
        return null
      } catch (err) {
        return err instanceof Error ? err.message : String(err)
      }
    }, BROWSER_OBSERVE)
    expect(blockedError).toMatch(/仅在测试宿主中可用|Blocked IPC channel|No handler registered/i)
  } finally {
    await app.close()
    await rm(profileRoot, { recursive: true, force: true })
  }
})

test('文件引用可搜索 Git 未跟踪的中文及含空格新文件，并遵守 .gitignore', async ({ nova }) => {
  await execFileAsync('git', ['init'], { cwd: nova.workspacePath })
  await writeFile(path.join(nova.workspacePath, '.gitignore'), 'ignored-secret.txt\n', 'utf8')
  await writeFile(path.join(nova.workspacePath, 'tracked.ts'), 'export const a = 1\n', 'utf8')
  await execFileAsync('git', ['add', '.gitignore', 'tracked.ts'], { cwd: nova.workspacePath })
  await writeFile(path.join(nova.workspacePath, '新建 笔记.md'), '# hello\n', 'utf8')
  await writeFile(path.join(nova.workspacePath, 'ignored-secret.txt'), 'secret\n', 'utf8')

  const result = await nova.invoke(WORKSPACE_SEARCH_FILES, {
    workspaceRoot: nova.workspacePath,
    query: '新建'
  })
  expect(result.source).toBe('git')
  expect(result.files).toContain('新建 笔记.md')

  const ignoredResult = await nova.invoke(WORKSPACE_SEARCH_FILES, {
    workspaceRoot: nova.workspacePath,
    query: 'ignored-secret'
  })
  expect(ignoredResult.files).toEqual([])

  // 真实输入框 @ 引用也能找到未跟踪的中文含空格文件
  const composer = nova.page.getByLabel('消息输入')
  await composer.click()
  await composer.fill('@新建')
  await expect(nova.page.getByText('新建 笔记.md', { exact: false })).toBeVisible({ timeout: 5_000 })
  expect(nova.pageErrors).toEqual([])
})
