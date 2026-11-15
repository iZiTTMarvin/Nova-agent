import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from 'electron'

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd() }
}))

import { resolveAppIconPath, resolveAppUserModelId } from '../../../src/main/appIcon'

afterEach(() => {
  Object.assign(app, { isPackaged: false })
})

describe('开发态窗口图标', () => {
  it('Windows 使用同步生成的原生 ICO', () => {
    if (process.platform !== 'win32') return
    expect(resolveAppIconPath()).toMatch(/[\\/]build[\\/]icon\.ico$/)
  })
})

describe('Windows 应用身份', () => {
  it('开发态使用独立 ID，避免任务栏沿用 Electron 条目', () => {
    expect(resolveAppUserModelId()).toBe('com.nova-agent.app.dev')
  })

  it('打包态保持安装快捷方式使用的正式 ID', () => {
    Object.assign(app, { isPackaged: true })
    expect(resolveAppUserModelId()).toBe('com.nova-agent.app')
  })
})
