import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  _electron as electron,
  expect,
  test as base,
  type ElectronApplication,
  type Page,
  type TestInfo
} from '@playwright/test'
import {
  RUN_GET_SNAPSHOT,
  RUN_SNAPSHOT,
  SAVE_MODEL_CONFIG,
  SETTINGS_SET,
  WORKSPACE_CREATE_SESSION,
  WORKSPACE_GET,
  WORKSPACE_SELECT_PROJECT,
  WORKSPACE_SELECT_SESSION
} from '../../../src/shared/ipc/channels'
import type { IpcCommandChannel, IpcCommands, IpcEvents, IpcInvokeArgs } from '../../../src/shared/ipc/types'
import { isTerminalRunStatus, type RunSnapshot } from '../../../src/shared/run/types'
import type { Mode } from '../../../src/shared/session/types'
import { startFakeRuntime, type FakeRuntime } from './fake-runtime'
import type { ToolPresentationMode } from '../../../src/runtime/code-mode/presentation'

const repoRoot = path.resolve(__dirname, '../../..')


interface LaunchOptions {
  executablePath?: string
  skipWorkspaceSetup?: boolean
  expectSessionLoadError?: boolean
  skipViewportResize?: boolean
  codeIndexEnabled?: boolean
  codeFileCount?: number
  recordTrace?: boolean
  toolPresentationMode?: ToolPresentationMode
}

/** 复用既有 profile/workspace/fake 服务的再次启动上下文（用于中断崩溃恢复类用例） */
export interface ResumeContext {
  profileRoot: string
  workspacePath: string
  provider: FakeRuntime
}

export interface NovaHarness {
  app: ElectronApplication
  page: Page
  provider: FakeRuntime
  workspacePath: string
  profileRoot: string
  pageErrors: string[]
  rendererConsole: string[]
  mainConsole: string[]
  invoke: <C extends IpcCommandChannel>(
    channel: C,
    ...args: IpcInvokeArgs<C>
  ) => Promise<IpcCommands[C]['result']>
  getWorkspace: () => Promise<IpcCommands['workspace:get']['result']>
  getRunSnapshot: (sessionId?: string) => Promise<RunSnapshot | null>
  createSession: (mode?: Mode) => Promise<IpcCommands['workspace:create-session']['result']>
  /**
   * 新建会话并保证拿到的是**另一个**会话：新会话先作为草稿存在，空草稿会被
   * createSession 复用，所以先在当前会话发一条消息把它转正式再新建。
   */
  createFreshSession: (mode?: Mode) => Promise<IpcCommands['workspace:create-session']['result']>
  selectSession: (sessionId: string) => Promise<IpcCommands['workspace:select-session']['result']>
  sendPrompt: (text: string) => Promise<void>
  waitUntilIdle: () => Promise<void>
  runTurnToCompletion: (opts: { text: string; prompt: string }) => Promise<RunSnapshot>
  emitRunSnapshot: (payload: IpcEvents['run:snapshot']) => Promise<void>
  cleanup: () => Promise<void>
}

async function rendererInvoke<C extends IpcCommandChannel>(
  page: Page,
  channel: C,
  ...args: IpcInvokeArgs<C>
): Promise<IpcCommands[C]['result']> {
  const result: unknown = await page.evaluate(
    async ({ ipcChannel, ipcArgs }) => {
      const api = (window as typeof window & {
        api?: {
          invoke: (channel: string, ...invokeArgs: unknown[]) => Promise<unknown>
        }
      }).api
      if (!api) {
        throw new Error('window.api is not available')
      }
      return api.invoke(ipcChannel, ...ipcArgs)
    },
    { ipcChannel: channel, ipcArgs: args }
  )
  return result as IpcCommands[C]['result']
}

async function prepareWorkspace(codeFileCount = 0): Promise<string> {
  // realpath 让测试工作区路径与用户从系统目录框选出的 canonical 形态一致
  const workspacePath = await realpath(await mkdtemp(path.join(os.tmpdir(), 'nova-e2e-workspace-')))
  await writeFile(
    path.join(workspacePath, 'e2e-marker.txt'),
    'Nova Electron E2E marker\n',
    'utf8'
  )
  if (codeFileCount > 0) {
    const sourceRoot = path.join(workspacePath, 'src')
    await mkdir(sourceRoot, { recursive: true })
    await Promise.all(Array.from({ length: codeFileCount }, (_, index) =>
      writeFile(
        path.join(sourceRoot, `module-${index}.ts`),
        `export function indexedSymbol${index}(value: number): number {\n  return value + ${index}\n}\n`,
        'utf8'
      )
    ))
  }
  return workspacePath
}

export async function waitForInspectorWidth(page: Page): Promise<void> {
  await expect.poll(() => page.locator('.inspector-panel').evaluate((panel: HTMLElement) =>
    Math.abs(panel.getBoundingClientRect().width - Number.parseFloat(panel.style.width))
  )).toBeLessThan(0.1)
}

function isolatedElectronEnv(profileRoot: string): Record<string, string> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  )
  return {
    ...inherited,
    NODE_ENV: 'production',
    NOVA_E2E: '1',
    TAVILY_API_KEY: '',
    CLOUDFLARE_API_KEY: '',
    CLOUDFLARE_ACCOUNT_ID: '',
    CLOUDFLARE_GATEWAY_ID: '',
    NOVA_WEB_FETCH_CACHE_DIR: path.join(profileRoot, 'web-fetch-cache'),
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    APPDATA: path.join(profileRoot, 'appdata'),
    XDG_CONFIG_HOME: path.join(profileRoot, 'xdg'),
    HOME: path.join(profileRoot, 'home'),
    USERPROFILE: path.join(profileRoot, 'home')
  }
}

export function packagedExecutablePath(): string {
  if (process.platform === 'win32') {
    return path.join(repoRoot, 'release', 'win-unpacked', 'Nova Agent.exe')
  }
  if (process.platform === 'darwin') {
    return path.join(repoRoot, 'release', 'mac', 'Nova Agent.app', 'Contents', 'MacOS', 'Nova Agent')
  }
  return path.join(repoRoot, 'release', 'linux-unpacked', 'nova-agent')
}

export async function launchNova(
  testInfo: TestInfo,
  options: LaunchOptions = {},
  resume?: ResumeContext
): Promise<NovaHarness> {
  // resume：复用既有 profile / workspace / fake 服务，基础配置已在首次启动写入并持久化。
  const provider = resume?.provider ?? await startFakeRuntime()
  const workspacePath = resume?.workspacePath ?? await prepareWorkspace(options.codeFileCount)
  const profileRoot = resume?.profileRoot ?? await mkdtemp(path.join(os.tmpdir(), 'nova-e2e-profile-'))
  const userDataDir = path.join(profileRoot, 'userData')
  if (!resume) {
    await Promise.all([
      mkdir(path.join(profileRoot, 'appdata'), { recursive: true }),
      mkdir(path.join(profileRoot, 'xdg'), { recursive: true }),
      mkdir(path.join(profileRoot, 'home'), { recursive: true }),
      mkdir(userDataDir, { recursive: true })
    ])
  }
  await mkdir(userDataDir, { recursive: true })

  const pageErrors: string[] = []
  const rendererConsole: string[] = []
  const mainConsole: string[] = []

  const launchEnv = isolatedElectronEnv(profileRoot)
  if (options.toolPresentationMode) launchEnv.NOVA_TOOL_PRESENTATION = options.toolPresentationMode
  // Windows 上 APPDATA 不会改 Electron userData，必须传 Chromium 开关才能隔离 profile 与单实例锁。
  const userDataArg = `--user-data-dir=${userDataDir}`
  const app = options.executablePath
    ? await electron.launch({
        executablePath: options.executablePath,
        args: [userDataArg],
        env: launchEnv
      })
    : await electron.launch({
        args: [userDataArg, repoRoot],
        cwd: repoRoot,
        env: launchEnv
      })
  app.on('console', message => {
    mainConsole.push(`[${message.type()}] ${message.text()}`)
  })

  const page = await app.firstWindow()
  if (!options.skipViewportResize) {
    await page.setViewportSize({ width: 1200, height: 800 })
  }
  page.on('pageerror', error => {
    pageErrors.push(error.stack ?? error.message)
  })
  page.on('console', message => {
    rendererConsole.push(`[${message.type()}] ${message.text()}`)
  })

  await page.waitForLoadState('domcontentloaded')
  await page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))

  const context = app.context()
  const recordTrace = options.recordTrace ?? true
  if (recordTrace) {
    await context.tracing.start({
      screenshots: true,
      snapshots: true,
      sources: true
    })
  }

  let cleaned = false

  const invoke = <C extends IpcCommandChannel>(channel: C, ...args: IpcInvokeArgs<C>) =>
    rendererInvoke(page, channel, ...args)

  if (!options.skipWorkspaceSetup) {
    await invoke(SAVE_MODEL_CONFIG, {
      baseUrl: provider.baseUrl,
      apiKey: 'nova-e2e-key',
      modelId: 'nova-e2e-model',
      cacheProfile: 'generic',
      toolDialect: 'native'
    })
    if (options.codeIndexEnabled !== undefined) {
      await invoke(SETTINGS_SET, { codeIndexEnabled: options.codeIndexEnabled })
    }
    await invoke(WORKSPACE_SELECT_PROJECT, { path: workspacePath })

    // Renderer 启动时会读取模型与 workspace；setup 后重载一次，让后续路径等同正常启动。
    await page.reload()
    await page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  }

  const getWorkspace = () => invoke(WORKSPACE_GET)
  const workspace = await getWorkspace()
  if (options.expectSessionLoadError) {
    await expect(page.getByText('无法读取这个会话', { exact: true })).toBeVisible()
  } else {
    await expect(page.getByLabel(workspace.currentMode === 'learn' ? '学习提问' : '消息输入')).toBeVisible()
  }

  const getRunSnapshot = async (sessionId?: string): Promise<RunSnapshot | null> => {
    const workspace = sessionId ? null : await getWorkspace()
    const targetSessionId = sessionId ?? workspace?.currentSessionId
    if (!targetSessionId) return null
    const result = await invoke(RUN_GET_SNAPSHOT, {
      sessionId: targetSessionId
    })
    return result.snapshot
  }

  const sendPrompt = async (text: string): Promise<void> => {
    const { currentSessionId } = await getWorkspace()
    if (!currentSessionId) throw new Error('Missing session for chat prompt')
    const input = page.locator(`.chat-panel[data-session-id="${currentSessionId}"]`).getByLabel('消息输入')
    await input.fill(text)
    await page.getByRole('button', { name: '发送', exact: true }).click()
  }

  const waitUntilIdle = async (): Promise<void> => {
    await expect.poll(async () => {
      const snapshot = await getRunSnapshot()
      return snapshot == null || isTerminalRunStatus(snapshot.status)
    }).toBe(true)
    await expect(
      page.getByRole('button', { name: /^(中断生成|正在停止|强制终止)$/ })
    ).toHaveCount(0)
    const input = page.getByLabel('消息输入')
    await expect(input).toBeEditable()
    const box = await input.boundingBox()
    const viewport = page.viewportSize()
    expect(box, '输入框应具备非零几何尺寸').not.toBeNull()
    if (box && viewport) {
      expect(box.width).toBeGreaterThan(20)
      expect(box.height).toBeGreaterThan(10)
      expect(box.x).toBeGreaterThanOrEqual(-1)
      expect(box.y).toBeGreaterThanOrEqual(-1)
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1)
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1)
    }
  }

  // 跑一轮对话到权威终态并返回该快照，供异常注入用例作公共前置。
  const runTurnToCompletion = async (opts: {
    text: string
    prompt: string
  }): Promise<RunSnapshot> => {
    provider.enqueue({ kind: 'text', text: opts.text })
    await sendPrompt(opts.prompt)
    await expect(page.getByText(opts.text, { exact: false })).toBeVisible()
    await waitUntilIdle()
    const completed = await getRunSnapshot()
    if (!completed) throw new Error('completed run snapshot missing')
    expect(completed.status).toBe('completed')
    return completed
  }

  const harness: NovaHarness = {
    app,
    page,
    provider,
    workspacePath,
    profileRoot,
    pageErrors,
    rendererConsole,
    mainConsole,
    invoke,
    getWorkspace,
    getRunSnapshot,
    createSession: (mode?: Mode) =>
      invoke(WORKSPACE_CREATE_SESSION, {
        workspaceRoot: workspacePath,
        ...(mode ? { mode } : {})
      }),
    createFreshSession: async (mode?: Mode) => {
      await runTurnToCompletion({ text: 'DRAFT_PROMOTED', prompt: '占用当前草稿会话' })
      return invoke(WORKSPACE_CREATE_SESSION, {
        workspaceRoot: workspacePath,
        ...(mode ? { mode } : {})
      })
    },
    selectSession: (sessionId: string) =>
      invoke(WORKSPACE_SELECT_SESSION, { sessionId }),
    sendPrompt,
    waitUntilIdle,
    runTurnToCompletion,
    emitRunSnapshot: async payload => {
      await app.evaluate(({ BrowserWindow }, data) => {
        const window = BrowserWindow.getAllWindows().find(candidate => !candidate.isDestroyed())
        if (!window) throw new Error('Nova BrowserWindow not found')
        window.webContents.send(data.channel, data.payload)
      }, { channel: RUN_SNAPSHOT, payload })
    },
    cleanup: async () => {
      if (cleaned) return
      cleaned = true

      const failed = testInfo.status !== testInfo.expectedStatus
      try {
        if (failed && !page.isClosed()) {
          const screenshot = testInfo.outputPath('renderer.png')
          await page.screenshot({ path: screenshot, fullPage: true }).catch(() => undefined)
          await testInfo.attach('renderer-screenshot', {
            path: screenshot,
            contentType: 'image/png'
          }).catch(() => undefined)
        }

        const tracePath = failed && recordTrace ? testInfo.outputPath('trace.zip') : undefined
        if (recordTrace) {
          await context.tracing.stop(tracePath ? { path: tracePath } : undefined).catch(() => undefined)
        }
        if (tracePath) {
          await testInfo.attach('playwright-trace', {
            path: tracePath,
            contentType: 'application/zip'
          }).catch(() => undefined)
        }

        const diagnostics = [
          '=== page errors ===',
          ...pageErrors,
          '',
          '=== renderer console ===',
          ...rendererConsole,
          '',
          '=== main console ===',
          ...mainConsole
        ].join('\n')
        const diagnosticsPath = testInfo.outputPath('diagnostics.log')
        await writeFile(diagnosticsPath, diagnostics, 'utf8')
        if (failed) {
          await testInfo.attach('electron-diagnostics', {
            path: diagnosticsPath,
            contentType: 'text/plain'
          }).catch(() => undefined)
        }
      } finally {
        await app.close().catch(() => undefined)
        await provider.close().catch(() => undefined)
        await rm(workspacePath, { recursive: true, force: true }).catch(() => undefined)
        await rm(profileRoot, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }

  return harness
}

export const test = base.extend<{
  nova: NovaHarness
  recordTrace: boolean
  skipViewportResize: boolean
  toolPresentationMode: ToolPresentationMode
}>({
  recordTrace: [true, { option: true }],
  skipViewportResize: [false, { option: true }],
  toolPresentationMode: ['direct', { option: true }],
  nova: async ({ recordTrace, skipViewportResize, toolPresentationMode }, use, testInfo) => {
    const nova = await launchNova(testInfo, { recordTrace, skipViewportResize, toolPresentationMode })
    try {
      await use(nova)
    } finally {
      await nova.cleanup()
    }
  }
})

export { expect }
