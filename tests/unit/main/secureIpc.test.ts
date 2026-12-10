import { pathToFileURL } from 'node:url'
import * as path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'

const mockHandle = vi.fn()
const mockGetMainWindow = vi.fn()

vi.mock('electron', () => ({
  ipcMain: { handle: (...args: unknown[]) => mockHandle(...args) }
}))

vi.mock('../../../src/main/mainWindowRef', () => ({
  getMainWindow: () => mockGetMainWindow()
}))

import { handle, setTrustedMainWindowContext } from '../../../src/main/ipc/secureIpc'
import {
  buildMainWindowCsp,
  isAllowedExternalUrl,
  isAllowedMainWindowNavigation
} from '../../../src/main/security/navigationPolicy'

function makeEvent(
  sender: { mainFrame: object },
  senderFrame: object
): IpcMainInvokeEvent {
  return { sender, senderFrame } as unknown as IpcMainInvokeEvent
}

describe('secureIpc.handle', () => {
  beforeEach(() => {
    mockHandle.mockClear()
    mockGetMainWindow.mockReset()
    setTrustedMainWindowContext(null)
  })

  afterEach(() => {
    setTrustedMainWindowContext(null)
  })

  it('注册包装后的 handler', () => {
    const listener = vi.fn()
    handle('test-channel', listener)
    expect(mockHandle).toHaveBeenCalledWith('test-channel', expect.any(Function))
  })

  it('主窗口主 frame 调用通过', async () => {
    const mainFrame = {}
    const trustedSender = { mainFrame }
    mockGetMainWindow.mockReturnValue({ webContents: trustedSender })

    let wrapped: ((event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) | undefined
    mockHandle.mockImplementation((_ch, fn) => { wrapped = fn })

    const listener = vi.fn().mockReturnValue('ok')
    handle('ping', listener)

    const event = makeEvent(trustedSender, mainFrame)
    await expect(Promise.resolve(wrapped!(event))).resolves.toBe('ok')
    expect(listener).toHaveBeenCalledWith(event)
  })

  it('伪造 sender 被拒绝', async () => {
    const mainFrame = {}
    const trustedSender = { mainFrame }
    mockGetMainWindow.mockReturnValue({ webContents: trustedSender })

    let wrapped: ((event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) | undefined
    mockHandle.mockImplementation((_ch, fn) => { wrapped = fn })

    handle('ping', vi.fn())

    const fakeSender = { mainFrame }
    const event = makeEvent(fakeSender, mainFrame)
    expect(() => wrapped!(event)).toThrow(/来源不可信/)
  })

  it('非主 frame 被拒绝', async () => {
    const mainFrame = {}
    const iframe = {}
    const trustedSender = { mainFrame }
    mockGetMainWindow.mockReturnValue({ webContents: trustedSender })

    let wrapped: ((event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) | undefined
    mockHandle.mockImplementation((_ch, fn) => { wrapped = fn })

    handle('ping', vi.fn())

    const event = makeEvent(trustedSender, iframe)
    expect(() => wrapped!(event)).toThrow(/非主 frame/)
  })

  it('配置允许来源上下文后，拒绝未授权页面 URL 的 IPC 调用并放行主窗口来源', async () => {
    const rendererHtml = path.resolve(__dirname, '../../../out/renderer/index.html')
    const allowedUrl = `${pathToFileURL(rendererHtml).toString()}?theme=dark`
    setTrustedMainWindowContext({ rendererHtmlPath: rendererHtml })

    const goodFrame = { url: allowedUrl }
    const goodSender = { mainFrame: goodFrame, getURL: () => allowedUrl }
    mockGetMainWindow.mockReturnValue({ webContents: goodSender })

    let wrapped: ((event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) | undefined
    mockHandle.mockImplementation((_ch, fn) => { wrapped = fn })
    handle('ping', () => 'pong')

    await expect(Promise.resolve(wrapped!(makeEvent(goodSender, goodFrame)))).resolves.toBe('pong')

    const evilFrame = { url: 'https://evil.example/phish' }
    const evilSender = { mainFrame: evilFrame, getURL: () => 'https://evil.example/phish' }
    mockGetMainWindow.mockReturnValue({ webContents: evilSender })
    expect(() => wrapped!(makeEvent(evilSender, evilFrame))).toThrow(/来源页面不受信任/)
  })
})

describe('navigationPolicy 主窗口导航与 CSP 边界', () => {
  const rendererHtml = path.resolve(__dirname, '../../../out/renderer/index.html')

  it('开发态仅允许与 ELECTRON_RENDERER_URL 严格同源，拒绝前缀欺骗与非 http(s) 协议', () => {
    const ctx = {
      devRendererUrl: 'http://127.0.0.1:17380',
      rendererHtmlPath: rendererHtml
    }
    expect(isAllowedMainWindowNavigation('http://127.0.0.1:17380/?theme=dark', ctx)).toBe(true)
    expect(isAllowedMainWindowNavigation('http://127.0.0.1:17380/index.html#chat', ctx)).toBe(true)
    expect(isAllowedMainWindowNavigation('http://127.0.0.1:17380.evil.com/', ctx)).toBe(false)
    expect(isAllowedMainWindowNavigation('https://example.com', ctx)).toBe(false)
    expect(isAllowedMainWindowNavigation(pathToFileURL(rendererHtml).toString(), ctx)).toBe(false)
    expect(isAllowedMainWindowNavigation('javascript:alert(1)', ctx)).toBe(false)
    expect(isAllowedMainWindowNavigation('data:text/html,<h1>x</h1>', ctx)).toBe(false)
  })

  it('打包态仅允许主窗口自身 index.html，拒绝其他本地文件与外部 URL', () => {
    const ctx = { rendererHtmlPath: rendererHtml }
    const ownFileUrl = pathToFileURL(rendererHtml).toString()
    const otherFileUrl = pathToFileURL(path.resolve(__dirname, 'secureIpc.test.ts')).toString()

    expect(isAllowedMainWindowNavigation(ownFileUrl, ctx)).toBe(true)
    expect(isAllowedMainWindowNavigation(`${ownFileUrl}?theme=light#top`, ctx)).toBe(true)
    expect(isAllowedMainWindowNavigation(otherFileUrl, ctx)).toBe(false)
    expect(isAllowedMainWindowNavigation('https://example.com', ctx)).toBe(false)
    expect(isAllowedMainWindowNavigation('file:///etc/passwd', ctx)).toBe(false)
    expect(isAllowedMainWindowNavigation('javascript:void(0)', ctx)).toBe(false)
  })

  it('外链仅允许 http(s)，主窗口 CSP 限制脚本来源与嵌入', () => {
    expect(isAllowedExternalUrl('https://docs.example.com')).toBe(true)
    expect(isAllowedExternalUrl('http://localhost:3000')).toBe(true)
    expect(isAllowedExternalUrl('file:///C:/Windows/win.ini')).toBe(false)
    expect(isAllowedExternalUrl('javascript:alert(1)')).toBe(false)

    const prodCsp = buildMainWindowCsp({})
    expect(prodCsp).toContain("script-src 'self' 'unsafe-inline'")
    expect(prodCsp).not.toContain('unsafe-eval')
    expect(prodCsp).toContain("object-src 'none'")
    expect(prodCsp).toContain("frame-ancestors 'none'")
  })
})
