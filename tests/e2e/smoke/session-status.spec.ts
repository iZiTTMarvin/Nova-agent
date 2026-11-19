import { expect, test } from '../fixtures/nova'

test('会话状态在 Inspector 内展示，可审阅回退，历史按钮仍可用', async ({ nova }) => {
  await nova.createSession('default')
  nova.provider.enqueue(
    { kind: 'tool', name: 'todo_write', arguments: { todos: [
      { content: '检查项目文件', status: 'completed', priority: 'medium' },
      { content: '更新说明', status: 'in_progress', priority: 'medium' }
    ] } },
    { kind: 'tool', name: 'write', arguments: { path: 'e2e-marker.txt', content: 'status review entry\n' } },
    { kind: 'text', text: 'SESSION_STATUS_READY' }
  )
  await nova.sendPrompt('更新项目说明')
  await expect(nova.page.getByText('SESSION_STATUS_READY')).toBeVisible()
  await nova.waitUntilIdle()

  const status = nova.page.getByLabel('会话状态详情', { exact: true })
  const open = nova.page.getByRole('button', { name: '查看会话状态', exact: true })
  await expect(status).toHaveCount(0)
  await open.press('Enter')
  await expect(status).toBeVisible()
  await expect(status.getByLabel('任务清单')).toContainText('更新说明')
  await expect(status.getByLabel('文件改动')).toContainText('e2e-marker.txt')

  const workspaceToggle = nova.page.getByRole('button', { name: '审阅、文件与浏览面板', exact: true })
  await workspaceToggle.click()
  await expect(status).toHaveCount(0)
  await expect(nova.page.getByTestId('inspector-launcher-files')).toBeVisible()
  await workspaceToggle.click()
  await expect(nova.page.getByTestId('inspector-launcher-files')).toHaveCount(0)
  await nova.page.getByRole('button', { name: '查看会话状态', exact: true }).click()
  await expect(status).toBeVisible()

  const user = nova.page.getByRole('article', { name: 'Message from user' })
  await user.hover()
  await user.getByRole('button', { name: '复制此消息', exact: true }).click()
  await user.getByRole('button', { name: '编辑并重发', exact: true }).click()
  await expect(user.getByLabel('编辑消息', { exact: true })).toHaveValue('更新项目说明')
  await user.getByRole('button', { name: '取消', exact: true }).click()
  await expect(status).toBeVisible()
  await status.getByRole('button', { name: '审阅这轮改动' }).click()
  await expect(nova.page.locator('.inspector-review__file-item').filter({ hasText: 'e2e-marker.txt' })).toBeVisible()

  await open.click()
  await expect(status).toBeVisible()
  await nova.page.getByRole('button', { name: '收起会话状态', exact: true }).click()
  await expect(status).toHaveCount(0)
  expect(nova.pageErrors).toEqual([])
})
