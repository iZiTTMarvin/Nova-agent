import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getVersion: () => '1.0.0', isPackaged: false },
}))

vi.mock('../../../src/main/logger', () => ({
  mainLog: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}))

import {
  AppUpdateController,
  type AppUpdaterPort,
} from '../../../src/main/updater'
import type { AppUpdateSnapshot } from '../../../src/shared/update'

type Listeners = Parameters<AppUpdaterPort['initialize']>[0]

class FakeUpdater implements AppUpdaterPort {
  listeners: Listeners | null = null
  checkForUpdates = vi.fn(async () => {})
  downloadUpdate = vi.fn(async () => {})
  quitAndInstall = vi.fn()

  initialize(listeners: Listeners): void {
    this.listeners = listeners
  }
}

describe('AppUpdateController', () => {
  let updater: FakeUpdater
  let emitted: AppUpdateSnapshot[]
  let controller: AppUpdateController

  beforeEach(() => {
    updater = new FakeUpdater()
    emitted = []
    controller = new AppUpdateController(updater, '1.0.0', (snapshot) => emitted.push(snapshot))
    controller.initialize()
  })

  it('发现更新时只发布可下载状态，不在后台下载', () => {
    updater.listeners?.available({
      version: '1.1.0',
      releaseName: '体验更新',
      releaseDate: '2026-08-29T08:00:00.000Z',
      releaseNotes: '新增快捷更新入口',
    })

    expect(controller.getSnapshot()).toEqual({
      status: 'available',
      currentVersion: '1.0.0',
      update: {
        version: '1.1.0',
        releaseName: '体验更新',
        releaseDate: '2026-08-29T08:00:00.000Z',
        releaseNotes: [{ version: '', note: '新增快捷更新入口' }],
      },
    })
    expect(updater.downloadUpdate).not.toHaveBeenCalled()
  })

  it('拒绝无效的外部更新信息，不把松散数据发送到 Renderer', () => {
    updater.listeners?.available({ version: '', releaseNotes: { body: 'invalid' } })

    expect(controller.getSnapshot()).toMatchObject({
      status: 'error',
      operation: 'check',
      message: '更新信息缺少有效的 version',
    })
  })

  it('对外只发布不可反向修改的状态副本', () => {
    updater.listeners?.available({
      version: '1.1.0',
      releaseDate: '2026-08-29T08:00:00.000Z',
      releaseNotes: '更新说明',
    })
    const external = controller.getSnapshot()
    if (external.status !== 'available') throw new Error('expected available snapshot')
    Reflect.set(external.update, 'version', '9.9.9')
    const current = controller.getSnapshot()

    expect(current).toMatchObject({ status: 'available', update: { version: '1.1.0' } })
  })

  it('由用户触发下载并持续发布进度，完成后才允许安装', async () => {
    const info = {
      version: '1.1.0',
      releaseDate: '2026-08-29T08:00:00.000Z',
      releaseNotes: [{ version: '1.1.0', note: '  更清晰的更新提示  ' }],
    }
    updater.listeners?.available(info)

    await controller.download()
    updater.listeners?.progress({ percent: 42.5, transferred: 425, total: 1000, bytesPerSecond: 50 })
    expect(controller.getSnapshot()).toMatchObject({
      status: 'downloading',
      progress: { percent: 42.5 },
    })

    expect(() => controller.install()).toThrow('更新尚未下载完成')
    updater.listeners?.downloaded(info)
    controller.install()
    expect(updater.quitAndInstall).toHaveBeenCalledOnce()
  })

  it('下载失败后保留更新说明并允许重试', async () => {
    updater.listeners?.available({
      version: '1.1.0',
      releaseDate: '2026-08-29T08:00:00.000Z',
      releaseNotes: null,
    })
    updater.downloadUpdate.mockRejectedValueOnce(new Error('network unavailable'))

    await controller.download()
    expect(controller.getSnapshot()).toMatchObject({
      status: 'error',
      operation: 'download',
      update: { version: '1.1.0' },
      message: 'network unavailable',
    })

    await controller.download()
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(2)
  })

  it('下载错误事件与 Promise 拒绝同时发生时仍保留下载错误状态', async () => {
    updater.listeners?.available({
      version: '1.1.0',
      releaseDate: '2026-08-29T08:00:00.000Z',
    })
    updater.downloadUpdate.mockImplementationOnce(async () => {
      updater.listeners?.error(new Error('download interrupted'))
      throw new Error('download interrupted')
    })

    await controller.download()
    expect(controller.getSnapshot()).toMatchObject({
      status: 'error',
      operation: 'download',
      update: { version: '1.1.0' },
    })
  })

  it('检查失败时发布可恢复的检查错误', async () => {
    updater.checkForUpdates.mockRejectedValueOnce(new Error('release endpoint unavailable'))
    await controller.check()

    expect(emitted.at(-1)).toEqual({
      status: 'error',
      operation: 'check',
      currentVersion: '1.0.0',
      message: 'release endpoint unavailable',
    })
  })

  it('发现更新后等待检查请求收尾，再开始用户触发的下载', async () => {
    let finishCheck: (() => void) | null = null
    updater.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishCheck = resolve
    }))

    const checking = controller.check()
    updater.listeners?.available({
      version: '1.1.0',
      releaseDate: '2026-08-29T08:00:00.000Z',
    })
    const downloading = controller.download()
    expect(updater.downloadUpdate).not.toHaveBeenCalled()

    finishCheck?.()
    await checking
    await downloading
    expect(updater.downloadUpdate).toHaveBeenCalledOnce()
  })

  it('将 GitHub Atom 返回的 HTML 更新日志规范化为 Markdown 并去掉重复版本标题', () => {
    updater.listeners?.available({
      version: '0.2.0',
      releaseDate: '2026-11-13T00:00:00.000Z',
      releaseNotes: `<h2>v0.2.0 更新日志</h2>
<h3>上下文与性能体验</h3>
<ul>
<li><p><strong>长会话上下文更省</strong>：支持 &amp; 复用 <code>archive_read</code> 缓存前缀。</p><ul><li>二层子项 <a href="https://example.com/docs">查看详情</a></li></ul></li>
</ul>`,
    })

    const snapshot = controller.getSnapshot()
    if (snapshot.status !== 'available') throw new Error('expected available snapshot')
    expect(snapshot.update.releaseNotes).toEqual([
      {
        version: '',
        note: [
          '### 上下文与性能体验',
          '',
          '- **长会话上下文更省**：支持 & 复用 `archive_read` 缓存前缀。',
          '  - 二层子项 [查看详情](https://example.com/docs)',
        ].join('\n'),
      },
    ])
  })

  it('纯 Markdown 更新日志保留分组格式与行内标签写法，仅去除重复外层版本标题', () => {
    updater.listeners?.available({
      version: '0.2.0',
      releaseDate: '2026-11-13T00:00:00.000Z',
      releaseNotes: [
        '## v0.2.0 更新日志',
        '',
        '### 界面修复',
        '',
        '- 修复 `<div>` 与 `</li>` 代码示例及管道符表格渲染',
        '',
        '```html',
        '<p>保留代码中的 </p> 闭合标签</p>',
        '```',
      ].join('\n'),
    })

    const snapshot = controller.getSnapshot()
    if (snapshot.status !== 'available') throw new Error('expected available snapshot')
    expect(snapshot.update.releaseNotes).toEqual([
      {
        version: '',
        note: [
          '### 界面修复',
          '',
          '- 修复 `<div>` 与 `</li>` 代码示例及管道符表格渲染',
          '',
          '```html',
          '<p>保留代码中的 </p> 闭合标签</p>',
          '```',
        ].join('\n'),
      },
    ])
  })

  it('混有 HTML 的更新说明仍保留 Markdown 代码中的闭合标签', () => {
    updater.listeners?.available({
      version: '0.2.0',
      releaseNotes: '<div>排版改进</div>\n\n- 修复 `</li>` 代码示例',
    })

    expect(controller.getSnapshot()).toMatchObject({
      status: 'available',
      update: {
        releaseNotes: [{ note: '排版改进\n\n- 修复 `</li>` 代码示例' }],
      },
    })
  })

  it('非法数值 HTML 实体保留原文，不把可用更新转为检查错误', () => {
    updater.listeners?.available({
      version: '0.2.0',
      releaseNotes: '<p>非法实体 &#x110000; 与 &#1114112; 保留原文</p>',
    })

    expect(controller.getSnapshot()).toMatchObject({
      status: 'available',
      update: {
        releaseNotes: [{ note: '非法实体 &#x110000; 与 &#1114112; 保留原文' }],
      },
    })
  })

  it('只去掉重复更新标题，保留以当前版本号开头的真实小节', () => {
    updater.listeners?.available({
      version: '0.2.0',
      releaseNotes: '## 0.2.0 性能提升详情\n\n- 冷启动更快',
    })

    expect(controller.getSnapshot()).toMatchObject({
      status: 'available',
      update: {
        releaseNotes: [{ note: '## 0.2.0 性能提升详情\n\n- 冷启动更快' }],
      },
    })
  })

  it('将 HTML 表格转换为带列边界的 Markdown，而不是拼接或展示原始标签', () => {
    updater.listeners?.available({
      version: '0.2.0',
      releaseNotes: '<table><tr><th>项目</th><th>结果</th></tr><tr><td>冷启动</td><td><strong>更快</strong></td></tr></table>',
    })

    expect(controller.getSnapshot()).toMatchObject({
      status: 'available',
      update: {
        releaseNotes: [{ note: '| 项目 | 结果 |\n| --- | --- |\n| 冷启动 | **更快** |' }],
      },
    })
  })
})
