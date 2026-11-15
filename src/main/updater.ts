import { app } from 'electron'
import { createRequire } from 'node:module'
import type { AppUpdater } from 'electron-updater'
import type { BrowserWindow } from 'electron'
import type {
  AppUpdateInfo,
  AppUpdateProgress,
  AppUpdateSnapshot,
} from '../shared/update'
import { APP_UPDATE_STATE_CHANGED } from '../shared/ipc/channels'
import { mainLog } from './logger'

const CHECK_DELAY_MS = 15_000
const MAX_RELEASE_NOTE_LENGTH = 64 * 1024
const MAX_RELEASE_NOTES_LENGTH = 128 * 1024
const MAX_RELEASE_NOTES = 20

interface AppUpdaterListeners {
  checking: () => void
  available: (info: unknown) => void
  notAvailable: () => void
  progress: (progress: unknown) => void
  downloaded: (info: unknown) => void
  error: (error: unknown) => void
}

export interface AppUpdaterPort {
  initialize(listeners: AppUpdaterListeners): void
  checkForUpdates(): Promise<void>
  downloadUpdate(): Promise<void>
  quitAndInstall(): void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredString(record: Record<string, unknown>, field: string): string {
  const value = record[field]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`更新信息缺少有效的 ${field}`)
  }
  return value.trim()
}

const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-fA-F]+);/g, (match, token: string) => {
    const named = HTML_NAMED_ENTITIES[token.toLowerCase()]
    if (named !== undefined) return named
    if (token.startsWith('#x') || token.startsWith('#X')) {
      const code = Number.parseInt(token.slice(2), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : match
    }
    if (token.startsWith('#')) {
      const code = Number.parseInt(token.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : match
    }
    return match
  })
}

function replaceMarkdownCode(text: string, replacement: (code: string) => string): string {
  return text
    .replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?^[ \t]{0,3}\1[`~]*[ \t]*$|[\s\S]*$)/gm, replacement)
    .replace(/(`+)[^\n]*?\1/g, replacement)
}

function looksLikeHtmlFragment(text: string): boolean {
  return /^\s*<(?:h[1-6]|p|ul|ol|div|blockquote|pre|code|table|details|a)\b/i.test(text)
    || /<\/(?:h[1-6]|p|ul|ol|li|strong|em|div|blockquote|pre|code|table|details|summary|a)\s*>/i.test(text)
}

function htmlTableToMarkdown(table: string): string {
  const rows: string[][] = []
  for (const rowMatch of table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = Array.from(rowMatch[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi), (cell) =>
      cell[1]
        .replace(/<[^>]+>/g, '')
        .replace(/\n+/g, ' ')
        .trim()
        .replace(/\|/g, '\\|'),
    )
    if (cells.length > 0) rows.push(cells)
  }
  if (rows.length === 0) return ''

  const columnCount = Math.max(...rows.map(row => row.length))
  const formatRow = (row: string[]) =>
    `| ${Array.from({ length: columnCount }, (_, index) => row[index] ?? '').join(' | ')} |`
  const [header, ...body] = rows
  return `\n\n${[
    formatRow(header),
    formatRow(Array<string>(columnCount).fill('---')),
    ...body.map(formatRow),
  ].join('\n')}\n\n`
}

function htmlToMarkdown(rawHtml: string): string {
  const codePlaceholders: string[] = []
  const stashCode = (formatted: string): string => {
    const index = codePlaceholders.length
    codePlaceholders.push(formatted)
    return `\u0000NOVA_CODE_${index}\u0000`
  }

  let text = rawHtml.replace(/\u0000/g, '').replace(/\r\n?/g, '\n')

  text = text.replace(/<pre\b[^>]*>\s*(?:<code\b[^>]*>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi, (_m, body: string) => {
    const decoded = decodeHtmlEntities(body.replace(/<[^>]+>/g, '')).replace(/^\n+|\n+$/g, '')
    return `\n\n${stashCode(`\`\`\`\n${decoded}\n\`\`\``)}\n\n`
  })

  text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, body: string) => {
    const decoded = decodeHtmlEntities(body.replace(/<[^>]+>/g, '')).replace(/\n+/g, ' ').trim()
    const fence = decoded.includes('`') ? '``' : '`'
    return stashCode(`${fence}${decoded}${fence}`)
  })

  text = replaceMarkdownCode(text, stashCode)

  text = text
    .replace(/<a\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_m, q1: string, q2: string, label: string) => {
      const href = decodeHtmlEntities((q1 ?? q2 ?? '').trim())
      const cleanLabel = label.replace(/<[^>]+>/g, '').trim()
      if (!href || !/^(?:https?:|mailto:)/i.test(href) || cleanLabel === href) {
        return cleanLabel || href
      }
      return `[${cleanLabel || href}](${href})`
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr\s*\/?>/gi, '\n\n---\n\n')
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner: string) => `**${inner.trim()}**`)
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner: string) => `*${inner.trim()}*`)
    .replace(/<(del|s)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner: string) => `~~${inner.trim()}~~`)
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
      const hashes = '#'.repeat(Number.parseInt(level, 10))
      return `\n\n${hashes} ${inner.replace(/\n+/g, ' ').trim()}\n\n`
    })
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
      const quoted = inner
        .trim()
        .split('\n')
        .map((line) => (line.trim() ? `> ${line.trim()}` : '>'))
        .join('\n')
      return `\n\n${quoted}\n\n`
    })
    .replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_m, table: string) => htmlTableToMarkdown(table))

  const listStack: Array<'ul' | number> = []
  text = text.replace(/<(\/?)(ul|ol|li)\b[^>]*>/gi, (_m, closeSlash: string, tagName: string) => {
    const tag = tagName.toLowerCase()
    const isClose = closeSlash === '/'
    if (tag === 'ul') {
      if (isClose) {
        listStack.pop()
        return listStack.length === 0 ? '\n\n' : '\n'
      }
      listStack.push('ul')
      return listStack.length === 1 ? '\n' : '\n'
    }
    if (tag === 'ol') {
      if (isClose) {
        listStack.pop()
        return listStack.length === 0 ? '\n\n' : '\n'
      }
      listStack.push(1)
      return '\n'
    }
    if (isClose) return '\n'
    const depth = Math.max(0, listStack.length - 1)
    const indent = '  '.repeat(depth)
    const top = listStack[listStack.length - 1]
    if (typeof top === 'number') {
      listStack[listStack.length - 1] = top + 1
      return `\n${indent}${top}. `
    }
    return `\n${indent}- `
  })

  text = text
    .replace(/<\/(?:p|div|section|article|summary|details)\s*>/gi, '\n\n')
    .replace(/<(?:p|div|section|article|details|summary|span)\b[^>]*>/gi, '')
    .replace(/<[^>]+>/g, '')

  text = decodeHtmlEntities(text)
    .replace(/\u0000NOVA_CODE_(\d+)\u0000/g, (_m, index: string) => codePlaceholders[Number.parseInt(index, 10)] ?? '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/((?:^|\n)(?:  )*(?:-|\d+\.) )[ \t]*\n+/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/((?:^|\n)(?:  )*(?:-|\d+\.) [^\n]+)\n{2,}((?:  )+(?:-|\d+\.) )/g, '$1\n$2')
    .trim()

  return text
}

function stripRedundantVersionHeading(markdown: string, version: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const firstHeading = /^#{1,3}[ \t]+(.+?)\s*$/.exec(lines[0] ?? '')
  if (!firstHeading) return markdown

  const normalizedHeading = firstHeading[1]
    .replace(/[\x60*_]/g, '')
    .replace(/^v/i, '')
    .trim()
    .toLowerCase()
  const cleanVersion = version.trim().replace(/^v/i, '').toLowerCase()

  const versionSuffix = cleanVersion !== '' && normalizedHeading.startsWith(cleanVersion)
    ? normalizedHeading.slice(cleanVersion.length).trim()
    : null
  const isDuplicateTitle =
    normalizedHeading === '更新日志'
    || normalizedHeading === '更新说明'
    || normalizedHeading === 'release notes'
    || (versionSuffix !== null && (
      versionSuffix === ''
      || /^(?:-\s*)?(?:更新日志|更新说明|release notes|changelog)$/i.test(versionSuffix)
      || /^-\s*\d{4}-\d{2}-\d{2}$/.test(versionSuffix)
    ))

  if (!isDuplicateTitle) return markdown
  return lines.slice(1).join('\n').trim()
}

function sanitizeReleaseNoteText(rawNote: string, version: string): string {
  const trimmed = rawNote.trim()
  if (!trimmed) return ''
  const markdown = looksLikeHtmlFragment(replaceMarkdownCode(trimmed, () => ''))
    ? htmlToMarkdown(trimmed)
    : trimmed
  return stripRedundantVersionHeading(markdown, version)
}

function normalizeReleaseNotes(notes: unknown, fallbackVersion: string): AppUpdateInfo['releaseNotes'] {
  if (typeof notes === 'string') {
    const note = sanitizeReleaseNoteText(notes, fallbackVersion).slice(
      0,
      Math.min(MAX_RELEASE_NOTE_LENGTH, MAX_RELEASE_NOTES_LENGTH),
    )
    return note ? [{ version: '', note }] : []
  }

  if (notes === undefined || notes === null) return []
  if (!Array.isArray(notes)) throw new Error('更新日志格式无效')

  const normalized: AppUpdateInfo['releaseNotes'][number][] = []
  let remainingLength = MAX_RELEASE_NOTES_LENGTH
  for (const entry of notes.slice(0, MAX_RELEASE_NOTES)) {
    if (!isRecord(entry)) throw new Error('更新日志条目格式无效')
    if (entry.note !== null && typeof entry.note !== 'string') {
      throw new Error('更新日志内容格式无效')
    }
    const version = typeof entry.version === 'string' ? entry.version.trim() : ''
    const note = entry.note
      ? sanitizeReleaseNoteText(entry.note, version || fallbackVersion).slice(
          0,
          Math.min(MAX_RELEASE_NOTE_LENGTH, remainingLength),
        )
      : ''
    if (!note) continue
    normalized.push({ version, note })
    remainingLength -= note.length
    if (remainingLength === 0) break
  }
  return normalized
}

function normalizeInfo(info: unknown): AppUpdateInfo {
  if (!isRecord(info)) throw new Error('更新信息格式无效')
  const releaseName = info.releaseName
  if (releaseName !== undefined && releaseName !== null && typeof releaseName !== 'string') {
    throw new Error('更新名称格式无效')
  }
  const version = requiredString(info, 'version')
  return {
    version,
    releaseName: releaseName?.trim() || null,
    releaseDate: typeof info.releaseDate === 'string' ? info.releaseDate.trim() : '',
    releaseNotes: normalizeReleaseNotes(info.releaseNotes, version),
  }
}

function normalizeProgress(progress: unknown): AppUpdateProgress {
  if (!isRecord(progress)) throw new Error('更新下载进度格式无效')
  const numberField = (field: string): number => {
    const value = progress[field]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`更新下载进度缺少有效的 ${field}`)
    }
    return Math.max(0, value)
  }
  return {
    percent: Math.min(100, numberField('percent')),
    transferred: numberField('transferred'),
    total: numberField('total'),
    bytesPerSecond: numberField('bytesPerSecond'),
  }
}

function cloneSnapshot(snapshot: AppUpdateSnapshot): AppUpdateSnapshot {
  return structuredClone(snapshot)
}

// electron-updater 依赖链求值约 100ms，首次检查时才载入，不占启动关键路径。
// 用 require 而非 import()：它的 autoUpdater 是 getter 导出，ESM 互操作拿不到命名导出。
class ElectronAppUpdaterAdapter implements AppUpdaterPort {
  private listeners: AppUpdaterListeners | null = null
  private updater: AppUpdater | null = null

  initialize(listeners: AppUpdaterListeners): void {
    this.listeners = listeners
  }

  async checkForUpdates(): Promise<void> {
    await this.load().checkForUpdates()
  }

  async downloadUpdate(): Promise<void> {
    await this.load().downloadUpdate()
  }

  quitAndInstall(): void {
    this.load().quitAndInstall(true, true)
  }

  private load(): AppUpdater {
    if (this.updater) return this.updater
    const listeners = this.listeners
    if (!listeners) throw new Error('自动更新尚未初始化')
    const { autoUpdater }: typeof import('electron-updater') = createRequire(__filename)('electron-updater')
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.logger = mainLog
    autoUpdater.on('checking-for-update', listeners.checking)
    autoUpdater.on('update-available', listeners.available)
    autoUpdater.on('update-not-available', listeners.notAvailable)
    autoUpdater.on('download-progress', listeners.progress)
    autoUpdater.on('update-downloaded', listeners.downloaded)
    autoUpdater.on('error', listeners.error)
    this.updater = autoUpdater
    return autoUpdater
  }
}

export class AppUpdateController {
  private snapshot: AppUpdateSnapshot
  private initialized = false
  private activeOperation: 'check' | 'download' | null = null
  private checkInFlight: Promise<void> | null = null

  constructor(
    private readonly updater: AppUpdaterPort,
    currentVersion: string,
    private readonly emit: (snapshot: AppUpdateSnapshot) => void,
  ) {
    this.snapshot = { status: 'idle', currentVersion }
  }

  initialize(): void {
    if (this.initialized) return
    this.initialized = true
    this.updater.initialize({
      checking: () => this.setSnapshot({ status: 'checking', currentVersion: this.currentVersion }),
      available: (info) => {
        try {
          this.setSnapshot({
            status: 'available',
            currentVersion: this.currentVersion,
            update: normalizeInfo(info),
          })
        } catch (error) {
          this.handleError(error)
        }
      },
      notAvailable: () => {
        this.setSnapshot({
          status: 'up-to-date',
          currentVersion: this.currentVersion,
          checkedAt: new Date().toISOString(),
        })
      },
      progress: (progress) => {
        if (this.snapshot.status !== 'downloading') return
        try {
          this.setSnapshot({ ...this.snapshot, progress: normalizeProgress(progress) })
        } catch (error) {
          mainLog.warn('[updater] 忽略无效的下载进度', error)
        }
      },
      downloaded: (info) => {
        try {
          this.setSnapshot({
            status: 'ready',
            currentVersion: this.currentVersion,
            update: normalizeInfo(info),
          })
        } catch (error) {
          this.handleError(error)
        }
      },
      error: (error) => this.handleError(error),
    })
  }

  getSnapshot(): AppUpdateSnapshot {
    return cloneSnapshot(this.snapshot)
  }

  async check(): Promise<AppUpdateSnapshot> {
    if (this.snapshot.status === 'checking' || this.snapshot.status === 'downloading') {
      return this.getSnapshot()
    }
    this.setSnapshot({ status: 'checking', currentVersion: this.currentVersion })
    this.activeOperation = 'check'
    const checkTask = this.updater.checkForUpdates()
    this.checkInFlight = checkTask
    try {
      await checkTask
    } catch (error) {
      this.handleError(error)
    } finally {
      this.activeOperation = null
      if (this.checkInFlight === checkTask) this.checkInFlight = null
    }
    return this.getSnapshot()
  }

  async download(): Promise<AppUpdateSnapshot> {
    if (this.checkInFlight) {
      await this.checkInFlight.catch(() => undefined)
    }
    const update = this.downloadableUpdate
    if (!update) throw new Error('当前没有可下载的更新')

    this.setSnapshot({
      status: 'downloading',
      currentVersion: this.currentVersion,
      update,
      progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
    })
    this.activeOperation = 'download'
    try {
      await this.updater.downloadUpdate()
    } catch (error) {
      this.handleError(error)
    } finally {
      this.activeOperation = null
    }
    return this.getSnapshot()
  }

  install(): void {
    if (this.snapshot.status !== 'ready') throw new Error('更新尚未下载完成')
    this.updater.quitAndInstall()
  }

  private get currentVersion(): string {
    return this.snapshot.currentVersion
  }

  private get downloadableUpdate(): AppUpdateInfo | null {
    if (this.snapshot.status === 'available') return this.snapshot.update
    if (this.snapshot.status === 'error' && this.snapshot.operation === 'download') {
      return this.snapshot.update
    }
    return null
  }

  private handleError(error: unknown): void {
    const message = errorMessage(error)
    if (
      this.activeOperation === 'download'
      || this.snapshot.status === 'downloading'
      || (this.snapshot.status === 'error' && this.snapshot.operation === 'download')
    ) {
      const update = this.snapshot.status === 'downloading'
        || (this.snapshot.status === 'error' && this.snapshot.operation === 'download')
        ? this.snapshot.update
        : null
      if (!update) return
      this.setSnapshot({
        status: 'error',
        operation: 'download',
        currentVersion: this.currentVersion,
        update,
        message,
      })
      return
    }
    this.setSnapshot({ status: 'error', operation: 'check', currentVersion: this.currentVersion, message })
  }

  private setSnapshot(snapshot: AppUpdateSnapshot): void {
    this.snapshot = cloneSnapshot(snapshot)
    this.emit(cloneSnapshot(this.snapshot))
  }
}

let initialized = false
let controller: AppUpdateController | null = null

export function initAutoUpdater(getMainWindow: () => BrowserWindow | null): void {
  if (initialized) return
  initialized = true

  const emit = (snapshot: AppUpdateSnapshot): void => {
    const window = getMainWindow()
    if (window && !window.isDestroyed()) {
      window.webContents.send(APP_UPDATE_STATE_CHANGED, snapshot)
    }
  }
  controller = new AppUpdateController(new ElectronAppUpdaterAdapter(), app.getVersion(), emit)

  if (!app.isPackaged) {
    mainLog.info('[updater] 开发态跳过自动更新检查')
    return
  }

  controller.initialize()

  setTimeout(() => {
    void controller?.check()
  }, CHECK_DELAY_MS)
}

export function getAppUpdateState(): AppUpdateSnapshot {
  return controller?.getSnapshot() ?? { status: 'idle', currentVersion: app.getVersion() }
}

export async function checkForAppUpdate(): Promise<AppUpdateSnapshot> {
  if (!app.isPackaged) return getAppUpdateState()
  return requireController().check()
}

export async function downloadAppUpdate(): Promise<AppUpdateSnapshot> {
  return requireController().download()
}

export function quitAndInstallUpdate(): void {
  requireController().install()
}

function requireController(): AppUpdateController {
  if (!controller) throw new Error('自动更新尚未初始化')
  return controller
}
