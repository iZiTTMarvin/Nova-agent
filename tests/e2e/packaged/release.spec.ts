import { expect, test } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { launchNova, packagedExecutablePath } from '../fixtures/nova'
import { assertWindowsNovaIcon } from '../fixtures/appIcon'
import { BROWSER_CLOSE, BROWSER_OPEN, CHECK_APP_UPDATE, CODEINDEX_GET_STATUS, GET_APP_UPDATE_STATE, LEARNING_GET_SURFACE, WORKSPACE_SET_PERMISSION_MODE } from '../../../src/shared/ipc/channels'

function hasCodeContextTool(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false
  return tools.some((tool) => {
    if (typeof tool !== 'object' || tool === null) return false
    const fn = 'function' in tool ? tool.function : undefined
    if (typeof fn !== 'object' || fn === null) return false
    return 'name' in fn && fn.name === 'code_context'
  })
}

function toolMessageContent(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue
    if (!('role' in message) || !('content' in message)) continue
    if (message.role === 'tool' && typeof message.content === 'string') {
      return message.content
    }
  }
  return null
}

test('Windows unpacked release 启动后可完成一条真实聊天链路', async ({}, testInfo) => {
  test.skip(process.platform !== 'win32', 'packaged release gate runs on Windows')

  const nova = await launchNova(testInfo, { executablePath: packagedExecutablePath() })

  try {
    nova.provider.enqueue({ kind: 'text', text: 'NOVA_E2E_PACKAGED_OK' })
    await nova.sendPrompt('验证打包后的 Nova')
    await expect(nova.page.getByText('NOVA_E2E_PACKAGED_OK', { exact: false })).toBeVisible()
    await nova.waitUntilIdle()
    expect((await nova.getRunSnapshot())?.status).toBe('completed')
    expect(hasCodeContextTool(nova.provider.requests[0]?.body.tools)).toBe(false)
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.cleanup()
  }
})

test('Windows unpacked release 能加载索引 Worker 并完成一次查询', async ({}, testInfo) => {
  test.skip(process.platform !== 'win32', 'packaged release gate runs on Windows')

  const nova = await launchNova(testInfo, {
    executablePath: packagedExecutablePath(),
    codeIndexEnabled: true,
    codeFileCount: 24
  })

  try {
    await expect.poll(async () =>
      (await nova.invoke(CODEINDEX_GET_STATUS)).status
    , { timeout: 60_000 }).toBe('ready')
    const status = await nova.invoke(CODEINDEX_GET_STATUS)
    expect(status.revision).toBeGreaterThan(0)
    expect(status.coverage.indexedFiles).toBeGreaterThan(0)

    nova.provider.enqueue(
      {
        kind: 'tool',
        name: 'code_context',
        arguments: { query: 'indexedSymbol1', intent: 'locate' }
      },
      { kind: 'text', text: 'NOVA_E2E_PACKAGED_CODE_INDEX_OK' }
    )
    await nova.sendPrompt('验证打包后的代码索引')
    await expect(nova.page.getByText('NOVA_E2E_PACKAGED_CODE_INDEX_OK', { exact: false })).toBeVisible()
    await nova.waitUntilIdle()
    expect((await nova.getRunSnapshot())?.status).toBe('completed')
    expect(hasCodeContextTool(nova.provider.requests[0]?.body.tools)).toBe(true)
    const toolContent = toolMessageContent(nova.provider.requests[1]?.body.messages)
    expect(toolContent).toContain('"status":"ready"')
    expect(toolContent).toContain('module-1.ts')
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.cleanup()
  }
})

test('Windows unpacked release 的内置网页不带应用桥，关掉后页面进程消失', async ({}, testInfo) => {
  test.skip(process.platform !== 'win32', 'packaged release gate runs on Windows')
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><title>packed</title><body><p>packed</p></body>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const nova = await launchNova(testInfo, { executablePath: packagedExecutablePath() })
  try {
    const workspace = await nova.getWorkspace()
    const sessionId = workspace.currentSessionId
    expect(sessionId).toBeTruthy()
    if (typeof sessionId !== 'string') throw new Error('打包检查没有可用会话')
    await nova.invoke(WORKSPACE_SET_PERMISSION_MODE, { sessionId, permissionMode: 'full_access' })
    const opened = await nova.invoke(BROWSER_OPEN, { sessionId, url: `${origin}/` })
    expect(opened.status).toBe('applied')
    await expect(nova.page.locator('webview[data-browser-id]')).toHaveCount(1)
    const isolation = await nova.app.evaluate(async ({ webContents }) => {
      const guest = webContents.getAllWebContents().find((item) => {
        try {
          return item.getType() === 'webview' && !item.isDestroyed()
        } catch {
          return false
        }
      })
      if (!guest) return null
      const probe = await guest.executeJavaScript(`({
        api: typeof window.api,
        nodeProcess: typeof process,
        protocol: location.protocol
      })`)
      return { type: guest.getType(), ...probe }
    })
    expect(isolation).toMatchObject({
      type: 'webview',
      api: 'undefined',
      nodeProcess: 'undefined',
      protocol: 'http:'
    })
    if (opened.status === 'applied') {
      await nova.invoke(BROWSER_CLOSE, { sessionId, browserId: opened.page.browserId })
    }
    await expect(nova.page.locator('webview[data-browser-id]')).toHaveCount(0)
    const guestsLeft = await nova.app.evaluate(({ webContents }) => {
      return webContents.getAllWebContents().filter((item) => {
        try {
          return item.getType() === 'webview' && !item.isDestroyed()
        } catch {
          return false
        }
      }).length
    })
    expect(guestsLeft).toBe(0)
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.cleanup()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})

test('Windows unpacked release 能进入学习模式并冷启动学习数据库 Worker', async ({}, testInfo) => {
  test.skip(process.platform !== 'win32', 'packaged release gate runs on Windows')

  const nova = await launchNova(testInfo, { executablePath: packagedExecutablePath() })

  try {
    const state = await nova.createSession('learn')
    const sessionId = state.currentSessionId
    expect(sessionId).toBeTruthy()
    if (!sessionId) throw new Error('learn session id missing')

    await expect(nova.page.locator('.learning-surface')).toBeVisible()

    // 触发主进程确保 learningDbWorker 启动并返回投影
    const surface = await nova.invoke(LEARNING_GET_SURFACE, { sessionId })
    expect(surface.sessionId).toBe(sessionId)
    expect(surface.workspaceRoot).toBeTruthy()
    expect(Array.isArray(surface.tree?.nodes)).toBe(true)
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.cleanup()
  }
})



test('Windows unpacked release 使用 Nova 窗口与任务栏图标', async ({}, testInfo) => {
  test.skip(process.platform !== 'win32', 'Windows 原生窗口图标检查')

  const nova = await launchNova(testInfo, {
    executablePath: packagedExecutablePath(),
    skipWorkspaceSetup: true,
    skipViewportResize: true,
    recordTrace: false
  })

  try {
    await assertWindowsNovaIcon(nova, testInfo)
  } finally {
    await nova.cleanup()
  }
})

test('Windows unpacked release 能加载自身更新器并对配置的更新源完成检查', async ({}, testInfo) => {
  test.skip(process.platform !== 'win32', 'packaged release gate runs on Windows')
  test.setTimeout(120_000)

  const nova = await launchNova(testInfo, { executablePath: packagedExecutablePath() })

  try {
    // 启动 15s 后会自动检查；已在 checking 时手动 check 会立刻返回当前快照，故以 get-state 轮询终态。
    let snapshot = await nova.invoke(CHECK_APP_UPDATE)
    await expect.poll(async () => {
      snapshot = await nova.invoke(GET_APP_UPDATE_STATE)
      return snapshot.status !== 'idle' && snapshot.status !== 'checking'
    }, {
      // GitHub Releases 拉取 latest.yml，CI 上可能偏慢
      timeout: 60_000
    }).toBe(true)
    expect(
      snapshot.status === 'up-to-date' || snapshot.status === 'available',
      JSON.stringify(snapshot)
    ).toBe(true)
    expect(nova.pageErrors).toEqual([])
  } finally {
    await nova.cleanup()
  }
})
