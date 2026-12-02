/**
 * 原子文件写入原语
 *
 * 同目录临时文件 → fsync → rename 覆盖目标，避免 writeFileSync 中途崩溃导致整文件损坏或截断。
 * Windows 下 Node rename 使用 MOVEFILE_REPLACE_EXISTING，可覆盖已有文件。
 */
import * as fs from 'fs'
import * as path from 'path'
import { randomBytes } from 'crypto'

const TMP_SUFFIX = '.tmp'
const TRANSIENT_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const DEFAULT_SYNC_RETRY_DELAYS_MS: readonly number[] = [15, 30, 60, 100, 150]
const DEFAULT_ASYNC_RETRY_DELAYS_MS: readonly number[] = [20, 40, 80, 150, 250]

export interface AtomicWriteSyncOptions {
  retryDelaysMs?: readonly number[]
  wait?: (ms: number) => void
  renameSync?: (oldPath: string, newPath: string) => void
}

export interface AtomicWriteAsyncOptions {
  mode?: number
  beforeRename?: () => void | Promise<void>
  retryDelaysMs?: readonly number[]
  wait?: (ms: number) => Promise<void>
  rename?: (oldPath: string, newPath: string) => Promise<void>
}

function getErrorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

function isTransientRenameError(error: unknown): boolean {
  const code = getErrorCode(error)
  return code !== undefined && TRANSIENT_RENAME_ERROR_CODES.has(code)
}

function buildTempPath(filePath: string): string {
  return `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}${TMP_SUFFIX}`
}

function defaultSyncWait(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function defaultAsyncWait(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 原子写入文本或二进制内容到目标路径 */
export function atomicWriteFileSync(
  filePath: string,
  content: string | Buffer,
  encoding: BufferEncoding = 'utf8',
  options?: AtomicWriteSyncOptions
): void {
  const dir = path.dirname(filePath)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }

  const tmpPath = buildTempPath(filePath)
  const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_SYNC_RETRY_DELAYS_MS
  const wait = options?.wait ?? defaultSyncWait
  const renameSync = options?.renameSync ?? fs.renameSync
  let fd: number | undefined
  let tempCreated = false
  try {
    fd = fs.openSync(tmpPath, 'w')
    tempCreated = true
    if (typeof content === 'string') {
      fs.writeFileSync(fd, content, encoding)
    } else {
      fs.writeFileSync(fd, content)
    }
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined

    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmpPath, filePath)
        tempCreated = false
        return
      } catch (error) {
        if (attempt >= retryDelaysMs.length || !isTransientRenameError(error)) {
          throw error
        }
        wait(retryDelaysMs[attempt]!)
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // 避免掩盖原始写入错误
      }
    }
    if (tempCreated) {
      try {
        fs.unlinkSync(tmpPath)
      } catch {
        // 清理失败交由启动扫描回收，不掩盖原始错误
      }
    }
  }
}

/** 完整写入后才发布目录项，目标已存在时保留原文件。 */
export function atomicCreateFileSync(filePath: string, content: Buffer): void {
  atomicWriteFileSync(filePath, content, 'utf8', {
    renameSync(tempPath, destination) {
      fs.linkSync(tempPath, destination)
      try {
        fs.unlinkSync(tempPath)
      } catch {
        // 已提交的目标不受临时文件清理影响。
      }
    }
  })
}

/** 主进程热路径使用的异步原子写入，协议与同步版本一致。 */
export async function atomicWriteFile(
  filePath: string,
  content: string | Buffer,
  encoding: BufferEncoding = 'utf8',
  options?: AtomicWriteAsyncOptions
): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.promises.mkdir(dir, { recursive: true })
  const tmpPath = buildTempPath(filePath)
  const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_ASYNC_RETRY_DELAYS_MS
  const wait = options?.wait ?? defaultAsyncWait
  const rename = options?.rename ?? fs.promises.rename
  let handle: fs.promises.FileHandle | undefined
  let tempCreated = false
  try {
    handle = await fs.promises.open(tmpPath, 'wx', options?.mode)
    tempCreated = true
    if (typeof content === 'string') {
      await handle.writeFile(content, { encoding })
    } else {
      await handle.writeFile(content)
    }
    if (options?.mode !== undefined) await handle.chmod(options.mode)
    await handle.sync()
    await handle.close()
    handle = undefined

    for (let attempt = 0; ; attempt++) {
      if (options?.beforeRename) await options.beforeRename()
      try {
        await rename(tmpPath, filePath)
        tempCreated = false
        return
      } catch (error) {
        if (attempt >= retryDelaysMs.length || !isTransientRenameError(error)) {
          throw error
        }
        await wait(retryDelaysMs[attempt]!)
      }
    }
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close()
      } catch {
        // 避免掩盖原始写入错误
      }
    }
    if (tempCreated) {
      try {
        await fs.promises.unlink(tmpPath)
      } catch {
        // 清理失败交由启动扫描回收，不掩盖原始错误
      }
    }
  }
}

/**
 * 启动时清理遗留的 .tmp 文件（上次崩溃可能留下）。
 * 仅扫描已知落盘根目录下的直接子树，避免全 userData 深度遍历。
 */
export function cleanupStaleAtomicTmpFiles(appDataPath: string): void {
  const roots = [
    path.join(appDataPath, 'sessions'),
    path.join(appDataPath, 'settings'),
    path.join(appDataPath, 'runs')
  ]
  for (const root of roots) {
    cleanupTmpInTree(root)
  }
}

function cleanupTmpInTree(dir: string): void {
  if (!fs.existsSync(dir)) return

  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      cleanupTmpInTree(fullPath)
      continue
    }
    if (entry.isFile() && entry.name.endsWith(TMP_SUFFIX)) {
      try {
        fs.unlinkSync(fullPath)
      } catch {
        // 清理失败不阻塞启动
      }
    }
  }
}
