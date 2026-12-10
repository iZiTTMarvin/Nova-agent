/**
 * 权限模式闭环 E2E
 *
 * 覆盖的回归：
 * - 新会话默认「自动」；高风险命令升级为内联权限条，允许一次后真实执行
 * - 切换「完全访问」必须二次确认，取消不改状态；完全访问下同一命令不再请求
 * - 切回「自动」后同一命令再次请求；拒绝暂停当前任务
 * - Plan 模式下 write / bash 不可执行（不受权限模式放宽），且无权限条
 * - reload 后会话权限模式恢复为「自动」（持久化与 listener 重绑定）
 */
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { WORKSPACE_SET_TRUST } from '../../../src/shared/ipc/channels'
import { expect, test, waitForInspectorWidth } from '../fixtures/nova'

const HIGH_RISK_COMMAND = 'Remove-Item -Recurse -Force perm-e2e-target'

test('核验者自动执行目录查询，拒绝脚本后父子任务停止且不重试', async ({ nova }) => {
  await nova.createSession('default')
  const listCommand = 'Get-ChildItem -Path . -Filter *.html | Select-Object Name'
  const scriptCommand = '. ./approval-check.ps1'
  nova.provider.enqueue(
    { kind: 'tool', name: 'task', arguments: { subagent_type: 'inspector', task: '核验工作区', background: false }, callId: 'inspector_task' },
    { kind: 'tool', name: 'bash', arguments: { command: listCommand }, callId: 'inspector_list' },
    { kind: 'tool', name: 'bash', arguments: { command: 'Write-Output "first`nsecond`nthird"' }, callId: 'inspector_escape' },
    { kind: 'tool', name: 'bash', arguments: { command: scriptCommand }, callId: 'inspector_script' },
    { kind: 'tool', name: 'bash', arguments: { command: 'Set-Content bypass.txt bypass' }, callId: 'denial_bypass' },
    { kind: 'text', text: 'INSPECTOR_PERMISSION_DONE' }
  )
  await nova.sendPrompt('派核验者检查工作区')
  const permission = nova.page.locator('.subagent-roster-group__permission')
  await expect(permission.getByLabel('本次授权命令')).toHaveText(scriptCommand)
  await expect(permission.getByLabel('本次授权命令')).not.toContainText(listCommand)
  await nova.page.locator('.chat-panel .subagent-roster-row').first().click()
  const inspector = nova.page.getByRole('region', { name: '子代理详情' })
  await expect(inspector).toContainText('Get-ChildItem')
  await inspector.getByRole('button', { name: '返回', exact: true }).click()
  const requestsBeforeDeny = nova.provider.requests.length
  await permission.getByRole('button', { name: '拒绝', exact: true }).click()
  await nova.waitUntilIdle()
  await expect(permission).toHaveCount(0)
  expect(nova.provider.requests).toHaveLength(requestsBeforeDeny)
  expect(existsSync(path.join(nova.workspacePath, 'bypass.txt'))).toBe(false)
  expect(nova.pageErrors).toEqual([])
})

test('1200 × 800 左右栏同时展开时，模式出现不改变加号与权限的位置', async ({ nova }, testInfo) => {
  await nova.invoke('workspace:set-mode', { mode: 'default' })
  await nova.invoke('workspace:set-permission-mode', { permissionMode: 'full_access' })
  await nova.page.getByRole('button', { name: '审阅、文件与浏览面板', exact: true }).click()
  await expect(nova.page.locator('.inspector-panel')).toHaveAttribute('aria-hidden', 'false')
  await waitForInspectorWidth(nova.page)
  const add = nova.page.getByRole('button', { name: '添加', exact: true })
  const shield = nova.page.locator('.permission-mode__trigger')
  await expect(shield).toContainText('完全访问')
  await expect(nova.page.getByTestId('active-mode-chip')).toHaveCount(0)
  const initialAddBox = await add.boundingBox()
  const initialShieldBox = await shield.boundingBox()
  if (!initialAddBox || !initialShieldBox) throw new Error('Composer controls must be visible')

  await nova.invoke('workspace:set-mode', { mode: 'pilot' })
  const size = await shield.evaluate(element => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
    height: element.getBoundingClientRect().height
  }))
  expect(size.scrollWidth).toBeLessThanOrEqual(size.clientWidth + 1)
  expect(size.clientWidth).toBeGreaterThan(80)
  expect(size.height).toBeGreaterThanOrEqual(28)

  const chip = nova.page.getByTestId('active-mode-chip')
  await expect(chip).toContainText('领航')
  await expect(chip).toHaveCSS('border-top-width', '0px')
  const addBox = await add.boundingBox()
  const shieldBox = await shield.boundingBox()
  const chipBox = await chip.boundingBox()
  expect(addBox?.x).toBe(initialAddBox.x)
  expect(addBox?.width).toBe(initialAddBox.width)
  expect(shieldBox?.x).toBe(initialShieldBox.x)
  expect(shieldBox?.width).toBe(initialShieldBox.width)
  expect(addBox!.x + addBox!.width).toBeLessThanOrEqual(shieldBox!.x + 1)
  expect(shieldBox!.x + shieldBox!.width).toBeLessThanOrEqual(chipBox!.x + 1)
  const exit = nova.page.getByRole('button', { name: '退出 领航', exact: true })
  await expect(exit).toHaveCSS('opacity', '0')
  await chip.hover()
  await expect(exit).toHaveCSS('opacity', '1')
  await shield.hover()
  await expect(exit).toHaveCSS('opacity', '0')

  const screenshot = testInfo.outputPath('permission-compact.png')
  await nova.page.screenshot({ path: screenshot, animations: 'disabled' })
  await testInfo.attach('permission-compact', { path: screenshot, contentType: 'image/png' })
  expect(nova.pageErrors).toEqual([])
})

test('权限模式闭环：自动询问 → 完全访问放行 → 回自动再询问 → Plan 收窄 → reload 恢复', async ({ nova }) => {
  const state = await nova.createSession('default')
  const sessionId = state.currentSessionId
  if (!sessionId) throw new Error('session id missing')
  const targetDir = path.join(nova.workspacePath, 'perm-e2e-target')
  const shield = nova.page.locator('.permission-mode__trigger')

  // 新会话默认「自动」
  await expect(shield).toBeVisible()
  await expect(shield).toContainText('自动')

  // 高风险命令在自动档升级为内联权限条
  await mkdir(targetDir, { recursive: true })
  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'bash',
      arguments: { command: HIGH_RISK_COMMAND },
      callId: 'call_risk_ask'
    },
    { kind: 'text', text: 'NOVA_E2E_ALLOWED_ONCE' }
  )
  await nova.sendPrompt('执行需要授权的删除命令')
  await expect.poll(async () => (await nova.getRunSnapshot(sessionId))?.status)
    .toBe('waiting_user')
  const permissionBar = nova.page.locator('.inline-perm')
  await expect(permissionBar.getByRole('button', { name: '允许一次', exact: true })).toBeVisible()
  await expect(permissionBar.getByRole('button', { name: '拒绝', exact: true })).toBeVisible()

  // 允许一次：命令真实执行（目标目录被删除），整轮完成
  await permissionBar.getByRole('button', { name: '允许一次', exact: true }).click()
  await nova.provider.waitForRequestCount(2)
  await expect(nova.page.getByText('NOVA_E2E_ALLOWED_ONCE', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  await expect.poll(() => !existsSync(targetDir)).toBe(true)

  // 切换完全访问必须二次确认；取消不改状态
  await shield.click()
  await nova.page.getByRole('menuitem', { name: '完全访问' }).click()
  const dialog = nova.page.locator('.full-access-confirm')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(shield).toContainText('自动')

  await shield.click()
  await nova.page.getByRole('menuitem', { name: '完全访问' }).click()
  await nova.page
    .locator('.full-access-confirm')
    .getByRole('button', { name: '启用完全访问' })
    .click()
  await expect(shield).toContainText('完全访问')

  // 完全访问下同一高风险命令不再请求
  await mkdir(targetDir, { recursive: true })
  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'bash',
      arguments: { command: HIGH_RISK_COMMAND },
      callId: 'call_risk_full'
    },
    { kind: 'text', text: 'NOVA_E2E_FULL_ACCESS_DONE' }
  )
  await nova.sendPrompt('再执行一次同样的命令')
  await expect(nova.page.getByText('NOVA_E2E_FULL_ACCESS_DONE', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  await expect(nova.page.locator('.inline-perm')).toHaveCount(0)
  await expect.poll(() => !existsSync(targetDir)).toBe(true)

  // 切回自动：同一命令再次请求；拒绝后等待用户的新指令
  await shield.click()
  await nova.page.getByRole('menuitem', { name: '自动' }).click()
  await expect(shield).toContainText('自动')
  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'bash',
      arguments: { command: HIGH_RISK_COMMAND },
      callId: 'call_risk_back'
    }
  )
  await nova.sendPrompt('第三次执行同样的命令')
  await expect.poll(async () => (await nova.getRunSnapshot(sessionId))?.status)
    .toBe('waiting_user')
  await nova.page
    .locator('.inline-perm')
    .getByRole('button', { name: '拒绝', exact: true })
    .click()
  await nova.waitUntilIdle()

  // Plan 模式收窄：write 与 bash 均不可执行（文件不落盘），且不产生权限条
  await nova.page.getByTestId('mode-switch-trigger').click()
  await nova.page.getByRole('option', { name: /计划模式/ }).click()
  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'write',
      arguments: { path: 'plan-guard.txt', content: 'should not exist' },
      callId: 'call_plan_write'
    },
    {
      kind: 'tool',
      name: 'bash',
      arguments: { command: 'echo plan-guard > bash-guard.txt' },
      callId: 'call_plan_bash'
    },
    { kind: 'text', text: 'NOVA_E2E_PLAN_GUARDED' }
  )
  await nova.sendPrompt('在计划模式尝试写文件和执行命令')
  await expect(nova.page.getByText('NOVA_E2E_PLAN_GUARDED', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  await expect(nova.page.locator('.inline-perm')).toHaveCount(0)
  expect(existsSync(path.join(nova.workspacePath, 'plan-guard.txt'))).toBe(false)
  expect(existsSync(path.join(nova.workspacePath, 'bash-guard.txt'))).toBe(false)

  // reload 后会话权限模式恢复为「自动」
  await nova.page.reload()
  await nova.page.waitForFunction(() =>
    Boolean((window as typeof window & { api?: unknown }).api)
  )
  await expect(nova.page.locator('.permission-mode__trigger')).toContainText('自动')
  expect(nova.pageErrors).toEqual([])
})

test('可信项目改完源码至多补一次验证，未信任与拒绝授权不重复提示', async ({ nova }) => {
  await writeFile(
    path.join(nova.workspacePath, 'package.json'),
    JSON.stringify({ name: 'verify-e2e', scripts: { test: 'node -e "console.log(\'E2E_VERIFY_PASS\')"' } }),
    'utf8'
  )

  // 1) 未信任工作区修改源码：直接完成，不触发验证续做
  await nova.invoke(WORKSPACE_SET_TRUST, { workspaceRoot: nova.workspacePath, trusted: false })
  await nova.createSession('default')
  nova.provider.enqueue(
    { kind: 'tool', name: 'write', arguments: { path: 'src/untrusted.ts', content: 'export const x = 1\n' }, callId: 'w_untrusted' },
    { kind: 'text', text: 'UNTRUSTED_WRITE_DONE' }
  )
  await nova.sendPrompt('在未信任目录写个文件')
  await expect(nova.page.getByText('UNTRUSTED_WRITE_DONE', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(2)

  // 2) 设为可信工作区后修改源码：模型未验证就尝试收尾 → 宿主自动续做一次验证（通过权限或自动放行）
  await nova.invoke(WORKSPACE_SET_TRUST, { workspaceRoot: nova.workspacePath, trusted: true })
  await nova.createSession('default')
  const beforeTrustedCount = nova.provider.requests.length
  nova.provider.enqueue(
    { kind: 'tool', name: 'write', arguments: { path: 'src/trusted.ts', content: 'export const y = 2\n' }, callId: 'w_trusted' },
    { kind: 'text', text: 'PREMATURE_FINISH_BEFORE_VERIFY' },
    { kind: 'tool', name: 'bash', arguments: { command: 'npm test' }, callId: 'bash_verify' },
    { kind: 'text', text: 'VERIFIED_AFTER_CONTINUATION' }
  )
  await nova.sendPrompt('在可信目录修改源码')
  // 若自动档对 npm test 弹出内联权限条则点允许一次，否则直接继续
  const allowBtn = nova.page.locator('.inline-perm').getByRole('button', { name: '允许一次', exact: true })
  await Promise.race([
    allowBtn.waitFor({ state: 'visible', timeout: 8_000 }).then(() => allowBtn.click()),
    nova.page.getByText('VERIFIED_AFTER_CONTINUATION', { exact: false }).waitFor({ state: 'visible', timeout: 15_000 })
  ]).catch(() => undefined)
  await expect(nova.page.getByText('VERIFIED_AFTER_CONTINUATION', { exact: false })).toBeVisible({ timeout: 20_000 })
  await nova.waitUntilIdle()
  expect(nova.provider.requests.length - beforeTrustedCount).toBe(4)
  // 第 3 次请求应包含宿主注入的验证续做指令
  expect(JSON.stringify(nova.provider.requests[beforeTrustedCount + 2]?.body.messages)).toContain('npm test')
  expect(nova.pageErrors).toEqual([])
})
