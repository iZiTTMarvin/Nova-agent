/**
 * 主进程落盘日志（electron-log）
 *
 * 日志目录：%APPDATA%/Nova Agent/logs/（按天滚动、限制总大小）
 */
import log from 'electron-log'
import { app } from 'electron'
import path from 'path'
import { readFileSync, readdirSync, statSync, unlinkSync } from 'fs'
import { createHash } from 'crypto'
import { initLaunchIdentity } from '../shared/diagnostics/launchIdentity'
import { registerMetricSink } from '../shared/diagnostics/metrics'

const MAX_LOG_BYTES = 20 * 1024 * 1024
const MAX_TOTAL_LOG_BYTES = 100 * 1024 * 1024
const LOG_RETENTION_DAYS = 14
const DAY_MS = 24 * 60 * 60 * 1000
const MAIN_LOG_PATTERN = /^main-(\d{4}-\d{2}-\d{2})\.log$/

export interface MainLogRetentionOptions {
  now?: Date
  retentionDays?: number
  maxTotalBytes?: number
}

interface MainLogFile {
  name: string
  path: string
  day: string
  dateMs: number
  size: number
  deleted: boolean
}

export interface MainLogRetentionResult {
  deletedFiles: string[]
  freedBytes: number
  remainingBytes: number
}

export function pruneMainLogs(
  logsDir: string,
  options: MainLogRetentionOptions = {}
): MainLogRetentionResult {
  const now = options.now ?? new Date()
  const today = now.toISOString().slice(0, 10)
  const cutoff = now.getTime() - (options.retentionDays ?? LOG_RETENTION_DAYS) * DAY_MS
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_LOG_BYTES
  const result: MainLogRetentionResult = { deletedFiles: [], freedBytes: 0, remainingBytes: 0 }

  let names: string[]
  try {
    names = readdirSync(logsDir)
  } catch {
    return result
  }

  const files: MainLogFile[] = []
  for (const name of names) {
    const match = MAIN_LOG_PATTERN.exec(name)
    if (!match) continue
    const filePath = path.join(logsDir, name)
    try {
      const stats = statSync(filePath)
      if (!stats.isFile()) continue
      const dateMs = Date.parse(`${match[1]}T00:00:00.000Z`)
      if (!Number.isFinite(dateMs)) continue
      files.push({ name, path: filePath, day: match[1]!, dateMs, size: stats.size, deleted: false })
    } catch {
      continue
    }
  }
  files.sort((a, b) => a.day.localeCompare(b.day))
  result.remainingBytes = files.reduce((total, file) => total + file.size, 0)

  const remove = (file: MainLogFile): void => {
    if (file.deleted || file.day === today) return
    try {
      unlinkSync(file.path)
      file.deleted = true
      result.deletedFiles.push(file.name)
      result.freedBytes += file.size
      result.remainingBytes -= file.size
    } catch {
      // 文件可能正在轮换或已被其他清理流程移除，下次启动再处理。
    }
  }

  for (const file of files) {
    if (file.dateMs < cutoff) remove(file)
  }
  for (const file of files) {
    if (result.remainingBytes <= maxTotalBytes) break
    remove(file)
  }
  return result
}

/** 初始化文件日志与全局异常钩子（主进程入口最早调用） */
export function initMainLogger(): typeof log {
  let buildFingerprint = 'unknown'
  try {
    buildFingerprint = createHash('sha256').update(readFileSync(__filename)).digest('hex')
  } catch {
    // 无法读取入口 bundle 时保持 unknown。
  }
  initLaunchIdentity({ appVersion: app.getVersion(), buildFingerprint, host: 'electron-main' })
  registerMetricSink(event => log.info('[nova-metrics]', event))
  const logsDir = path.join(app.getPath('userData'), 'logs')

  log.transports.file.resolvePathFn = (_variables, message) => {
    const date = message?.date ?? new Date()
    const day = date.toISOString().slice(0, 10)
    return path.join(logsDir, `main-${day}.log`)
  }
  log.transports.file.maxSize = MAX_LOG_BYTES
  log.transports.file.format = '[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}] {text}'
  const retention = pruneMainLogs(logsDir)
  if (retention.deletedFiles.length > 0) {
    log.info('主进程历史日志已回收', {
      deletedFiles: retention.deletedFiles.length,
      freedBytes: retention.freedBytes
    })
  }

  // 开发态仍输出到控制台，生产态以文件为主
  log.transports.console.level = process.env.NODE_ENV === 'development' ? 'debug' : 'info'

  process.on('uncaughtException', (error) => {
    log.error('[uncaughtException]', error)
    // 不吞错：记录后交由 Node/Electron 默认行为处理
  })

  process.on('unhandledRejection', (reason) => {
    log.error('[unhandledRejection]', reason)
  })

  log.info('主进程日志已初始化', { logsDir })
  return log
}

export { log as mainLog }
