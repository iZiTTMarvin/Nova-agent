import { realpath } from 'node:fs/promises'
import { basename } from 'node:path'
import { WORKSPACE_SET_TRUST } from '../../../src/shared/ipc/channels'
import { expect, test } from '../fixtures/nova'

test('侧栏打开项目目录时通过真实 IPC 到达系统打开入口', async ({ nova }) => {
  await nova.app.evaluate(({ shell }) => {
    const probe = globalThis as typeof globalThis & { openedDirectory?: string }
    shell.openPath = async path => {
      probe.openedDirectory = path
      return ''
    }
  })
  await nova.page.locator('.sidebar-project-header').hover()
  const location = nova.page.locator('.sidebar-project-popover__path')
  await expect(location).toHaveText(nova.workspacePath)
  await location.press('Enter')
  const expectedPath = await realpath(nova.workspacePath)
  await expect.poll(() => nova.app.evaluate(() =>
    (globalThis as typeof globalThis & { openedDirectory?: string }).openedDirectory
  )).toBe(expectedPath)
  expect(nova.pageErrors).toEqual([])
})

test('设置新建的项目规则进入新会话请求，已有会话继续使用冻结的规则', async ({ nova }) => {
  const { page } = nova
  const marker = 'NOVA_E2E_UNIQUE_PROJECT_RULE'
  const original = (await nova.getWorkspace()).currentSessionId!
  await nova.invoke(WORKSPACE_SET_TRUST, { workspaceRoot: nova.workspacePath, trusted: true })
  await nova.runTurnToCompletion({ prompt: '建立原始对话', text: '冻结原始会话规则' })

  await page.getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置' })
  await settings.getByRole('tab', { name: '规则' }).click()
  await settings.getByText('项目', { exact: true }).click()
  await settings.getByRole('button', { name: '+ 新建', exact: true }).click()
  const create = page.getByRole('dialog', { name: '新建项目规则' })
  await create.getByLabel('文件名').fill('launch-acceptance')
  await create.getByRole('button', { name: '创建', exact: true }).click()
  await expect(create).toHaveCount(0)
  await settings.getByLabel('规则文件内容').fill(marker)
  await settings.getByRole('button', { name: '保存', exact: true }).click()
  await expect(settings.getByText('已保存', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '返回应用', exact: true }).click()
  await expect(settings).toBeHidden()

  const systemPrompt = () => {
    const messages = nova.provider.requests.at(-1)?.body.messages
    if (!Array.isArray(messages)) throw new Error('缺少模型请求消息')
    return JSON.stringify(messages.filter(message => message?.role === 'system'))
  }
  const next = await nova.createSession()
  expect(next.currentSessionId).not.toBe(original)
  await expect(page.getByRole('button', { name: `${basename(nova.workspacePath)} / 新会话`, exact: true })).toBeVisible()
  await nova.runTurnToCompletion({ prompt: '使用新项目规则', text: '新会话已执行' })
  expect(systemPrompt().includes(marker)).toBe(true)

  await nova.selectSession(original)
  await expect(page.getByText('冻结原始会话规则', { exact: true })).toBeVisible()
  await nova.runTurnToCompletion({ prompt: '继续原始会话', text: '原始会话已继续' })
  expect(systemPrompt().includes(marker)).toBe(false)
  expect(nova.pageErrors).toEqual([])
})
