import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, launchNova } from '../fixtures/nova'
import { BROWSER_CLOSE, BROWSER_OPEN } from '../../../src/shared/ipc/channels'

async function startBrowseFixture(): Promise<{
  origin: string
  close: () => Promise<void>
}> {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    if (url.startsWith('/two')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><title>two</title><body><h1>second</h1><input id="field" /></body>')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><title>one</title><body style="background:#32c832"><h1>first</h1></body>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
}

test('可从地址栏打开、后退前进刷新停止并关闭，聊天仍可用', async ({ nova }) => {
  const fixture = await startBrowseFixture()
  try {
    await nova.page.getByRole('button', { name: '审阅、文件与浏览面板' }).click()
    await nova.page.getByTestId('inspector-launcher-browser').click()
    await expect(nova.page.getByTestId('inspector-tab-browser')).toHaveAttribute('aria-selected', 'true')
    const address = nova.page.getByTestId('browser-address')
    await expect(address).toBeVisible()
    await address.fill(`${fixture.origin}/`)
    await address.press('Enter')
    await address.blur()

    const guest = nova.page.locator('webview[data-browser-id]')
    await expect(guest).toBeVisible()
    await expect(nova.page.getByTestId('browser-panel')).toBeVisible()

    await nova.page.getByRole('button', { name: '刷新' }).click()
    await expect(guest).toBeVisible()

    await address.fill(`${fixture.origin}/two`)
    await address.press('Enter')
    await address.blur()
    await expect.poll(async () => address.inputValue()).toContain('/two')

    await nova.page.getByRole('button', { name: '后退' }).click()
    await nova.page.getByRole('button', { name: '前进' }).click()

    const composer = nova.page.getByLabel('消息输入')
    await expect(composer).toBeVisible()

    // 浏览器是右侧面板页签：最后一页关闭后留在原处显示空态，聊天区始终可见
    await nova.page.getByTestId('browser-tab').first().getByTestId('browser-tab-close').click()
    await expect(guest).toHaveCount(0)
    await expect(nova.page.getByTestId('browser-panel')).toBeVisible()
    await expect(nova.page.getByText('输入网址并点击访问')).toBeVisible()
    await composer.click()
    await expect(composer).toBeFocused()
  } finally {
    await fixture.close()
  }
})

test('无项目与会话时，裸地址在输入法结束后可回车访问，按钮可导航与新建', async ({}, testInfo) => {
  const fixture = await startBrowseFixture()
  const nova = await launchNova(testInfo, { skipWorkspaceSetup: true, recordTrace: true })
  try {
    const workspace = await nova.getWorkspace()
    expect(workspace.currentProjectPath).toBeNull()
    expect(workspace.currentSessionId).toBeNull()
    const panelButton = nova.page.getByRole('button', { name: '审阅、文件与浏览面板' })
    await panelButton.click()
    await expect(panelButton).toHaveAttribute('aria-expanded', 'true')
    await expect(nova.page.getByRole('button', { name: '在 Nova 中打开', exact: true })).toHaveCount(0)
    await nova.page.getByTestId('inspector-launcher-browser').click()
    const address = nova.page.getByTestId('browser-address')
    await address.focus()
    await address.dispatchEvent('compositionstart')
    await address.dispatchEvent('compositionend', { data: '百' })
    await address.fill(fixture.origin.replace('http://', ''))
    await address.press('Enter')
    const tab = nova.page.getByTestId('browser-tab')
    const guest = nova.page.locator('webview[data-browser-id]')
    await expect(tab).toContainText('one')
    await expect(guest).toBeVisible()
    await expect(address).toHaveValue(`${fixture.origin}/`)

    await address.fill(`${fixture.origin}/two`)
    await nova.page.getByRole('button', { name: '访问网址' }).click()
    await expect(tab).toHaveCount(1)
    await expect(tab).toContainText('two')
    await nova.page.getByTestId('browser-new-tab').click()
    await address.fill(fixture.origin)
    await nova.page.getByRole('button', { name: '访问网址' }).click()
    await expect(tab).toHaveCount(2)
    await expect(tab.last()).toContainText('one')
    await expect(nova.page.getByTestId('browser-takeover')).toHaveCount(0)

    for (const theme of ['light', 'dark'] as const) {
      await nova.invoke('settings:set', { theme })
      await nova.page.reload()
      await expect(nova.page.locator('html')).toHaveAttribute('data-theme', theme)
      await panelButton.click()
      // 面板页签不随 reload 保留，经启动器重开；网页由主进程持有，仍应挂回
      await nova.page.getByTestId('inspector-launcher-browser').click()
      await expect(guest.filter({ visible: true })).toBeVisible()
      for (const width of [900, 1280]) {
        await nova.app.evaluate(({ BrowserWindow }, nextWidth) => {
          BrowserWindow.getAllWindows()[0].setSize(nextWidth, 800)
        }, width)
        await nova.page.setViewportSize({ width, height: 800 })
        await expect.poll(() => nova.page.evaluate(() => window.innerWidth)).toBe(width)
        await expect.poll(async () => {
          const slot = await nova.page.getByTestId('browser-guest-slot').boundingBox()
          const view = await guest.filter({ visible: true }).boundingBox()
          if (!slot || !view) return false
          return ['x', 'y', 'width', 'height'].every(key =>
            Math.abs(slot[key as keyof typeof slot] - view[key as keyof typeof view]) < 4)
        }).toBe(true)
        await nova.page.screenshot({ path: testInfo.outputPath(`browser-${theme}-${width}.png`) })
        await expect(nova.page.getByRole('button', { name: '访问网址' })).toBeVisible()
        await expect(nova.page.getByLabel('消息输入')).toBeVisible()
      }
    }
    await panelButton.click()
    await expect(panelButton).toHaveAttribute('aria-expanded', 'false')
    await expect(guest.filter({ visible: true })).toHaveCount(0)
    await panelButton.click()
    await expect(guest.filter({ visible: true })).toBeVisible()
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.cleanup()
    await fixture.close()
  }
})

test('切会话只展示当前会话页面，连续 reload 后仍能挂上', async ({ nova }) => {
  const fixture = await startBrowseFixture()
  try {
    const workspace = await nova.getWorkspace()
    const sessionA = workspace.currentSessionId
    expect(sessionA).toBeTruthy()
    const opened = await nova.invoke(BROWSER_OPEN, {
      sessionId: sessionA!,
      url: `${fixture.origin}/`
    })
    expect(opened.status).toBe('applied')
    const guest = nova.page.locator('webview[data-browser-id]')
    await expect(guest).toBeVisible()

    const next = await nova.createFreshSession()
    expect(next.currentSessionId).not.toBe(sessionA)
    await expect(guest).toBeHidden()

    await nova.selectSession(sessionA!)
    await expect(guest).toBeVisible()

    await nova.page.reload()
    await expect(nova.page.getByLabel('消息输入')).toBeVisible()
    await nova.page.reload()
    await expect(nova.page.locator('webview[data-browser-id]')).toBeVisible()
    expect(nova.pageErrors).toEqual([])

    await nova.invoke(BROWSER_CLOSE, {
      sessionId: sessionA!,
      browserId: opened.status === 'applied' ? opened.page.browserId : ''
    })
  } finally {
    await fixture.close()
  }
})

test('会话页与用户页同列显示，用户上限如实提示，可单独关', async ({ nova }) => {
  const fixture = await startBrowseFixture()
  try {
    const workspace = await nova.getWorkspace()
    const sessionId = workspace.currentSessionId
    expect(sessionId).toBeTruthy()

    // AI 侧会话页面走隔离槽（上限 2）
    const first = await nova.invoke(BROWSER_OPEN, {
      sessionId: sessionId!,
      url: `${fixture.origin}/`
    })
    expect(first.status).toBe('applied')

    // 地址栏新页签是用户页面（持久用户 profile，不绑会话）
    await nova.page.getByTestId('browser-new-tab').click()
    const address = nova.page.getByTestId('browser-address')
    await address.fill(`${fixture.origin}/two`)
    await address.press('Enter')
    await address.blur()
    await expect(nova.page.getByTestId('browser-tab')).toHaveCount(2)

    // 用户页上限 4：再补 3 个用户页后到达上限
    for (let index = 0; index < 3; index++) {
      const opened = await nova.invoke(BROWSER_OPEN, {
        sessionId: null,
        url: `${fixture.origin}/two?tab=${index}`
      })
      expect(opened.status).toBe('applied')
    }
    await expect(nova.page.getByTestId('browser-tab')).toHaveCount(5)

    await nova.page.getByRole('button', { name: '最多同时打开四个页面' }).click()
    await expect(nova.page.getByTestId('browser-surface-error')).toHaveText('最多同时打开四个页面')

    await nova.page.getByTestId('browser-tab').first().getByTestId('browser-tab-close').click()
    await expect(nova.page.getByTestId('browser-tab')).toHaveCount(4)
    await expect(nova.page.locator('webview[data-browser-id]')).toHaveCount(4)
    await expect.poll(async () => address.inputValue()).toContain('/two')
  } finally {
    await fixture.close()
  }
})

test('用户页跨会话存活，AI 页随会话隔离，用户页没有接管按钮', async ({ nova }) => {
  const fixture = await startBrowseFixture()
  try {
    const workspace = await nova.getWorkspace()
    const sessionA = workspace.currentSessionId
    expect(sessionA).toBeTruthy()

    const opened = await nova.invoke(BROWSER_OPEN, {
      sessionId: sessionA!,
      url: `${fixture.origin}/`
    })
    expect(opened.status).toBe('applied')

    // 地址栏直接输入新网址：聚焦的是 AI 会话页，导航留在会话作用域
    const address = nova.page.getByTestId('browser-address')
    await expect.poll(async () => address.inputValue()).toContain(fixture.origin)
    await expect(nova.page.getByTestId('browser-takeover')).toBeVisible()

    // 新页签 = 用户页；接管按钮对用户页不出现
    await nova.page.getByTestId('browser-new-tab').click()
    await address.fill(`${fixture.origin}/two`)
    await address.press('Enter')
    await address.blur()
    await expect(nova.page.getByTestId('browser-tab')).toHaveCount(2)
    await expect(nova.page.getByTestId('browser-takeover')).toHaveCount(0)

    const next = await nova.createFreshSession()
    expect(next.currentSessionId).not.toBe(sessionA)
    // 换会话后：AI 会话页隐藏，用户页仍可见
    await expect(nova.page.getByTestId('browser-tab')).toHaveCount(1)
    await expect(nova.page.getByTestId('browser-tab')).toContainText('two')
    const userGuest = nova.page.locator('webview[data-browser-id][partition="persist:nova-browser-user"]')
    await expect(userGuest).toBeVisible()

    await nova.selectSession(sessionA!)
    await expect(nova.page.getByTestId('browser-tab')).toHaveCount(2)
  } finally {
    await fixture.close()
  }
})

test('面板页签切走再切回，webview 隐藏后恢复且与舞台对齐', async ({ nova }) => {
  const fixture = await startBrowseFixture()
  try {
    const workspace = await nova.getWorkspace()
    const opened = await nova.invoke(BROWSER_OPEN, {
      sessionId: workspace.currentSessionId!,
      url: `${fixture.origin}/`
    })
    expect(opened.status).toBe('applied')
    const guest = nova.page.locator('webview[data-browser-id]')
    await expect(guest).toBeVisible()

    await nova.page.getByRole('button', { name: '打开视图' }).click()
    await nova.page.getByRole('menuitem', { name: '打开工作区文件' }).click()
    await expect(nova.page.getByTestId('inspector-tab-files')).toHaveAttribute('aria-selected', 'true')
    await expect(guest).toBeHidden()
    await nova.page.getByTestId('inspector-tab-browser').click()
    await expect(guest).toBeVisible()

    // 页签切换不重挂 webview，且舞台对齐（历史坑：晚挂载后 0×0）
    await expect.poll(async () => {
      const slot = await nova.page.getByTestId('browser-guest-slot').boundingBox()
      const webview = await guest.boundingBox()
      if (!slot || !webview) return false
      return Math.abs(slot.width - webview.width) < 4 && Math.abs(slot.height - webview.height) < 4
    }).toBe(true)

    // Ctrl+Alt+B 收起面板再展开，页面不丢
    await nova.page.keyboard.press('Control+Alt+B')
    await expect(nova.page.getByTestId('browser-panel')).toHaveCount(0)
    await nova.page.keyboard.press('Control+Alt+B')
    await expect(nova.page.getByTestId('browser-panel')).toBeVisible()
    await expect(guest).toBeVisible()
    expect(nova.pageErrors).toEqual([])
  } finally {
    await fixture.close()
  }
})

test('会话 B 的 Agent 页自动打开面板，切回无页面的会话 A 恢复原布局且页面不丢', async ({ nova }) => {
  const fixture = await startBrowseFixture()
  try {
    const sessionA = (await nova.getWorkspace()).currentSessionId!
    const sessionB = (await nova.createFreshSession()).currentSessionId!
    expect(sessionB).not.toBe(sessionA)
    const panel = nova.page.locator('.inspector-panel--open')
    await expect(panel).toHaveCount(0)

    const opened = await nova.invoke(BROWSER_OPEN, { sessionId: sessionB, url: `${fixture.origin}/` })
    expect(opened.status).toBe('applied')
    await expect(nova.page.getByTestId('browser-panel')).toBeVisible()
    const guest = nova.page.locator('webview[data-browser-id]')
    await expect(guest).toBeVisible()
    const guestId = await guest.getAttribute('data-browser-id')

    await nova.selectSession(sessionA)
    await expect(panel).toHaveCount(0)
    await expect(guest).toBeHidden()

    await nova.selectSession(sessionB)
    await expect(nova.page.getByTestId('browser-panel')).toBeVisible()
    await expect(guest).toHaveAttribute('data-browser-id', guestId ?? '')
    expect(nova.pageErrors).toEqual([])
  } finally {
    await fixture.close()
  }
})

test('用户正在看文件标签或自己打开了页面时，切会话不会被自动收起', async ({ nova }) => {
  const fixture = await startBrowseFixture()
  try {
    const sessionA = (await nova.getWorkspace()).currentSessionId!
    const sessionB = (await nova.createFreshSession()).currentSessionId!

    await nova.page.getByRole('button', { name: '审阅、文件与浏览面板' }).click()
    await expect(nova.page.locator('.inspector-panel--open')).toHaveCount(1)
    // 用户在会话 B 手动打开文件标签后，Agent 页出现并切到浏览器；切回 A 回到用户原来的文件标签
    await nova.page.getByRole('button', { name: '打开视图' }).click()
    await nova.page.getByRole('menuitem', { name: '打开工作区文件' }).click()
    await expect(nova.page.getByTestId('inspector-tab-files')).toHaveAttribute('aria-selected', 'true')
    await nova.invoke(BROWSER_OPEN, { sessionId: sessionB, url: `${fixture.origin}/` })
    await expect(nova.page.getByTestId('browser-panel')).toBeVisible()
    await nova.selectSession(sessionA)
    await expect(nova.page.locator('.inspector-panel--open')).toHaveCount(1)
    await expect(nova.page.getByTestId('inspector-tab-files')).toHaveAttribute('aria-selected', 'true')

    // 用户页存在时，切到没有页面的会话也保持面板
    await nova.page.getByRole('button', { name: '打开视图' }).click()
    await nova.page.getByRole('menuitem', { name: '打开内置浏览器' }).click()
    const address = nova.page.getByTestId('browser-address')
    await address.fill(`${fixture.origin}/two`)
    await address.press('Enter')
    await address.blur()
    await expect(nova.page.getByTestId('browser-tab')).toHaveCount(1)
    await nova.selectSession(sessionB)
    await nova.selectSession(sessionA)
    await expect(nova.page.getByTestId('browser-panel')).toBeVisible()
    await expect(nova.page.getByTestId('browser-tab')).toHaveCount(1)
    expect(nova.pageErrors).toEqual([])
  } finally {
    await fixture.close()
  }
})
test('加载失败显示错误与重试', async ({ nova }) => {
  const live = await startBrowseFixture()
  const dead = await startBrowseFixture()
  const deadUrl = `${dead.origin}/`
  await dead.close()
  try {
    const workspace = await nova.getWorkspace()
    const opened = await nova.invoke(BROWSER_OPEN, {
      sessionId: workspace.currentSessionId!,
      url: `${live.origin}/`
    })
    expect(opened.status).toBe('applied')
    await expect(nova.page.locator('webview[data-browser-id]')).toBeVisible()

    const address = nova.page.getByTestId('browser-address')
    await address.fill(deadUrl)
    await address.press('Enter')
    await address.blur()

    const error = nova.page.getByTestId('browser-load-error')
    await expect(error).toBeVisible({ timeout: 20_000 })
    await expect(error.getByText('服务器未响应')).toBeVisible()
    await nova.page.getByTestId('browser-load-error-retry').click()
    await expect(error).toBeVisible()
  } finally {
    await live.close()
  }
})

test('设置浮层盖住网页，缩放后舞台仍对齐', async ({ nova }) => {
  const fixture = await startBrowseFixture()
  try {
    const workspace = await nova.getWorkspace()
    const opened = await nova.invoke(BROWSER_OPEN, {
      sessionId: workspace.currentSessionId!,
      url: `${fixture.origin}/`
    })
    expect(opened.status).toBe('applied')
    const guest = nova.page.locator('webview[data-browser-id]')
    await expect(guest).toBeVisible()

    await nova.page.getByRole('button', { name: '设置' }).click()
    const settings = nova.page.getByRole('dialog', { name: '设置' })
    await expect(settings).toBeVisible()
    const dialogBox = await settings.boundingBox()
    expect(dialogBox).toBeTruthy()
    const hit = await nova.page.evaluate(
      ({ x, y }) => {
        const node = document.elementFromPoint(x, y)
        return node?.tagName ?? null
      },
      { x: dialogBox!.x + dialogBox!.width / 2, y: dialogBox!.y + dialogBox!.height / 2 }
    )
    expect(hit === 'WEBVIEW').toBe(false)

    await nova.page.getByRole('button', { name: '返回应用' }).click()
    await expect(settings).toBeHidden()
    await expect(nova.page.getByTestId('browser-panel')).toBeVisible()

    await nova.app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      if (!win) throw new Error('missing window')
      // 保留聊天区和浏览面板的最小合法空间，独立验证缩放后的舞台对齐。
      win.webContents.setZoomFactor(1.25)
    })
    await expect(guest).toBeVisible()
    await expect.poll(async () => {
      const slot = await nova.page.getByTestId('browser-guest-slot').boundingBox()
      const webview = await guest.boundingBox()
      if (!slot || !webview) return false
      return Math.abs(slot.width - webview.width) < 4 && Math.abs(slot.height - webview.height) < 4
    }).toBe(true)
  } finally {
    await nova.app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      win?.webContents.setZoomFactor(1)
    })
    await fixture.close()
  }
})
