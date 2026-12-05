/**
 * CheckpointManager — 写前备份与 manifest 管理
 *
 * 核心职责：
 * 1. 在每次修改文件前，如果该文件尚未备份过，就将原始内容保存到 checkpoint 目录
 * 2. 维护 manifest.json，记录本轮新建 / 修改 / 删除的文件
 * 3. 同一消息内多次修改同一文件只备份一次
 * 4. 支持按消息开始/结束来管理事务边界
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, statSync, rmSync } from 'fs'
import { join, relative, dirname } from 'path'
import { toWorkspaceRelativePath } from '../permissions/pathAccess'
import type { CheckpointConfig, CheckpointManifest } from './types'
import type { SkippedFileInfo } from '../../shared/diff/types'
import { writeManifest, readManifest, getFilesDir, getForwardDir, getManifestPath } from './manifest'
import { isExcludedPath } from './exclusions'
import { pruneOldCheckpoints } from './prune'

/** 默认单个文件备份上限：5MB */
const DEFAULT_MAX_BACKUP_FILE_BYTES = 5 * 1024 * 1024

/** 默认保留最近 checkpoint 消息数 */
const DEFAULT_KEEP_RECENT_CHECKPOINT_MESSAGES = 30

export class CheckpointManager {
  private config: CheckpointConfig
  /** 当前消息 ID（事务边界） */
  private currentMessageId: string | null = null
  /** 当前消息内已备份的文件集合（相对路径），防止同一文件重复备份 */
  private backedUpFiles: Set<string> = new Set()

  constructor(config: CheckpointConfig) {
    this.config = {
      maxBackupFileBytes: DEFAULT_MAX_BACKUP_FILE_BYTES,
      keepRecentCheckpointMessages: DEFAULT_KEEP_RECENT_CHECKPOINT_MESSAGES,
      ...config
    }
  }

  /** 获取生效的单个文件大小上限（字节） */
  private getMaxBackupFileBytes(): number {
    return this.config.maxBackupFileBytes ?? DEFAULT_MAX_BACKUP_FILE_BYTES
  }

  /** 获取生效的滚动保留消息数 */
  private getKeepRecentCheckpointMessages(): number {
    return this.config.keepRecentCheckpointMessages ?? DEFAULT_KEEP_RECENT_CHECKPOINT_MESSAGES
  }

  /**
   * 工作区相对路径：两侧都规范化到 canonical 形式再求相对，
   * 避免 junction/symlink/短路径别名让 relative() 算出 ../../.. 逃逸路径。
   * realpath 失败（如目标链路全不存在）退回词法相对路径。
   */
  private workspaceRelPath(absoluteFilePath: string): string {
    return toWorkspaceRelativePath(this.config.workspaceRoot, absoluteFilePath)
      ?? relative(this.config.workspaceRoot, absoluteFilePath).replace(/\\/g, '/')
  }

  /** 获取 checkpoint 根目录 */
  getCheckpointDir(): string {
    return this.config.checkpointDir
  }

  /** 获取会话 ID */
  getSessionId(): string {
    return this.config.sessionId
  }

  /** 开始一条新消息的事务边界 */
  beginMessage(messageId: string): void {
    this.currentMessageId = messageId
    this.backedUpFiles.clear()

    // 每条新消息开始时，按保留策略滚动清理旧的物理备份。
    // 当前消息已占一条保留名额，因此旧消息保留 keepRecent - 1 条。
    // 只删除 files/ 目录，保留 manifest.json 作为历史记录。
    const keepRecent = this.getKeepRecentCheckpointMessages()
    if (keepRecent > 1) {
      pruneOldCheckpoints(
        this.config.checkpointDir,
        this.config.sessionId,
        keepRecent - 1,
        this.config.getActivePathMessageIds
      )
    }
  }

  /** 获取当前消息 ID */
  getCurrentMessageId(): string | null {
    return this.currentMessageId
  }

  /**
   * 在文件被修改前调用，负责备份原始内容
   *
   * - 如果是新建文件（文件不存在），记录到 createdFiles
   * - 如果是已有文件且未备份过，备份原始内容并记录到 modifiedFiles
   * - 同一消息内多次调用，同一文件只备份一次
   *
   * 返回的函数只撤销这次新增的备份，供写入失败时使用。
   */
  backupBeforeWrite(
    absoluteFilePath: string,
    isNewFile: boolean,
    originalBytes?: Buffer
  ): (() => void) | undefined {
    if (!this.currentMessageId) {
      throw new Error('必须先调用 beginMessage() 设置消息事务边界')
    }

    const relPath = toWorkspaceRelativePath(this.config.workspaceRoot, absoluteFilePath)
    if (!relPath || relPath === '.') return
    const manifest = this.getOrCreateManifest()

    // 同一消息内，同一文件只备份一次
    if (this.backedUpFiles.has(relPath) || manifest.createdFiles.includes(relPath)
      || manifest.modifiedFiles.includes(relPath) || manifest.deletedFiles.includes(relPath)
      || manifest.skippedFiles?.some(file => file.path === relPath)) return
    const messageId = this.currentMessageId

    if (isNewFile || (originalBytes === undefined && !existsSync(absoluteFilePath))) {
      // 新建文件：无需备份原始内容，只记录到 createdFiles
      if (!manifest.createdFiles.includes(relPath)) {
        manifest.createdFiles.push(relPath)
      }
    } else if (originalBytes !== undefined) {
      const skipInfo = this.checkContentShouldSkipBackup(relPath, originalBytes)
      if (skipInfo) {
        this.addSkippedFile(manifest, skipInfo)
      } else {
        this.writeBackupContent(relPath, originalBytes)
        if (!manifest.modifiedFiles.includes(relPath)) {
          manifest.modifiedFiles.push(relPath)
        }
      }
    } else {
      // 已有文件：先经过排除规则与大小限制，再决定是否物理备份
      const skipInfo = this.checkShouldSkipBackup(absoluteFilePath, relPath)
      if (skipInfo) {
        this.addSkippedFile(manifest, skipInfo)
      } else {
        // 备份原始内容，记录到 modifiedFiles
        const filesDir = getFilesDir(
          this.config.checkpointDir,
          this.config.sessionId,
          this.currentMessageId
        )
        mkdirSync(filesDir, { recursive: true })

        // 用相对路径的目录结构保存备份，避免文件名冲突
        const backupPath = join(filesDir, relPath)
        mkdirSync(join(backupPath, '..'), { recursive: true })
        copyFileSync(absoluteFilePath, backupPath)

        if (!manifest.modifiedFiles.includes(relPath)) {
          manifest.modifiedFiles.push(relPath)
        }
      }
    }

    writeManifest(this.config.checkpointDir, manifest)
    this.backedUpFiles.add(relPath)

    return () => {
      const current = this.getManifest(messageId)
      if (!current) return
      const hasBackup = current.modifiedFiles.includes(relPath)
      current.createdFiles = current.createdFiles.filter(path => path !== relPath)
      current.modifiedFiles = current.modifiedFiles.filter(path => path !== relPath)
      current.skippedFiles = current.skippedFiles?.filter(file => file.path !== relPath)
      if (current.createdFiles.length || current.modifiedFiles.length || current.deletedFiles.length || current.skippedFiles?.length) {
        writeManifest(this.config.checkpointDir, current)
      } else {
        rmSync(getManifestPath(this.config.checkpointDir, this.config.sessionId, messageId), { force: true })
      }
      if (this.currentMessageId === messageId) this.backedUpFiles.delete(relPath)
      if (hasBackup) {
        rmSync(join(getFilesDir(this.config.checkpointDir, this.config.sessionId, messageId), relPath), { force: true })
      }
    }
  }

  /**
   * 判断已有文件是否应跳过备份。
   *
   * 返回 SkippedFileInfo 表示需要跳过（命中排除规则或超过大小上限），
   * 返回 null 表示可以正常备份。
   */
  private checkShouldSkipBackup(
    absoluteFilePath: string,
    relPath: string
  ): SkippedFileInfo | null {
    // 1. 排除规则：node_modules / dist / build / .git / .env / 二进制媒体 / 日志等
    if (isExcludedPath(relPath)) {
      return { path: relPath, reason: 'excluded', bytes: 0 }
    }

    // 2. 大小上限：超过阈值时只记录、不物理备份
    try {
      const stats = statSync(absoluteFilePath)
      const maxBytes = this.getMaxBackupFileBytes()
      if (stats.isFile() && stats.size > maxBytes) {
        return { path: relPath, reason: 'oversized', bytes: stats.size }
      }
    } catch {
      // stat 失败时不应阻塞正常备份流程，交由 copyFileSync 自行报错
    }

    return null
  }

  /** 将跳过信息写入 manifest，避免重复记录 */
  private addSkippedFile(
    manifest: CheckpointManifest,
    skipInfo: SkippedFileInfo
  ): void {
    if (!manifest.skippedFiles) {
      manifest.skippedFiles = []
    }
    const existing = manifest.skippedFiles.find(s => s.path === skipInfo.path)
    if (!existing) {
      manifest.skippedFiles.push(skipInfo)
    }
  }

  /** 获取当前 manifest，不存在则创建初始版本 */
  private getOrCreateManifest(): CheckpointManifest {
    if (!this.currentMessageId) {
      throw new Error('必须先调用 beginMessage() 设置消息事务边界')
    }

    const existing = readManifest(
      this.config.checkpointDir,
      this.config.sessionId,
      this.currentMessageId
    )
    if (existing) return existing

    return {
      sessionId: this.config.sessionId,
      messageId: this.currentMessageId,
      workspaceRoot: this.config.workspaceRoot,
      createdFiles: [],
      modifiedFiles: [],
      deletedFiles: [],
      status: 'active',
      createdAt: Date.now()
    }
  }

  /** 读取某个消息的 manifest */
  getManifest(messageId: string): CheckpointManifest | null {
    return readManifest(
      this.config.checkpointDir,
      this.config.sessionId,
      messageId
    )
  }

  /** 读取备份文件内容 */
  readBackup(relFilePath: string): string | null {
    if (!this.currentMessageId) return null

    const filesDir = getFilesDir(
      this.config.checkpointDir,
      this.config.sessionId,
      this.currentMessageId
    )
    const backupPath = join(filesDir, relFilePath)

    try {
      return readFileSync(backupPath, 'utf-8')
    } catch {
      return null
    }
  }

  /** 结束当前消息事务，捕获 forward 快照后清理内存态 */
  endMessage(): void {
    try {
      if (this.currentMessageId) {
        this.captureForwardSnapshot(this.currentMessageId)
      }
    } finally {
      this.currentMessageId = null
      this.backedUpFiles.clear()
    }
  }

  /**
   * 保留回退审阅所需的改动后版本，跳过无法完整备份的文件。
   */
  private captureForwardSnapshot(messageId: string): void {
    const manifest = readManifest(
      this.config.checkpointDir,
      this.config.sessionId,
      messageId
    )
    if (!manifest || manifest.status !== 'active') return

    const hasChanges =
      manifest.createdFiles.length > 0
      || manifest.modifiedFiles.length > 0
      || manifest.deletedFiles.length > 0
    if (!hasChanges) return

    const skippedPaths = new Set((manifest.skippedFiles ?? []).map(s => s.path))
    const forwardDir = getForwardDir(
      this.config.checkpointDir,
      this.config.sessionId,
      messageId
    )

    for (const relPath of [...manifest.modifiedFiles, ...manifest.createdFiles]) {
      if (skippedPaths.has(relPath)) continue
      const absPath = join(this.config.workspaceRoot, relPath)
      let isFile = false
      try {
        isFile = statSync(absPath).isFile()
      } catch {
        isFile = false
      }
      if (!isFile) continue
      mkdirSync(dirname(join(forwardDir, relPath)), { recursive: true })
      copyFileSync(absPath, join(forwardDir, relPath))
    }

    manifest.forwardCaptured = true
    writeManifest(this.config.checkpointDir, manifest)
  }

  /**
   * 登记 bash 路径下内容未知的文件为跳过备份。
   * 未知内容永不产生空备份，避免拒绝或回滚把真实文件清空。
   */
  recordBashSkippedFile(absoluteFilePath: string, bytes: number): void {
    if (!this.currentMessageId) return

    const relPath = this.workspaceRelPath(absoluteFilePath)

    if (this.backedUpFiles.has(relPath)) return
    this.backedUpFiles.add(relPath)

    const manifest = this.getOrCreateManifest()
    this.addSkippedFile(manifest, { path: relPath, reason: 'oversized', bytes })
    writeManifest(this.config.checkpointDir, manifest)
  }

  /**
   * 记录 bash 命令造成的文件变更。
   * 与 backupBeforeWrite 不同的是：此方法接收原始内容参数，
   * 因为 bash 已经修改了工作区文件，无法再从磁盘读取原始内容。
   */
  recordBashChange(
    absoluteFilePath: string,
    originalContent: Buffer | string,
    isNewFile: boolean,
    isDeleted: boolean = false
  ): void {
    if (!this.currentMessageId) return

    const relPath = this.workspaceRelPath(absoluteFilePath)
    const manifest = this.getOrCreateManifest()

    // 同轮内先新建又删除的临时文件净变化为零，移出 createdFiles 避免残留幽灵改动
    if (isDeleted && this.backedUpFiles.has(relPath) && manifest.createdFiles.includes(relPath)) {
      manifest.createdFiles = manifest.createdFiles.filter(item => item !== relPath)
      this.backedUpFiles.delete(relPath)
      writeManifest(this.config.checkpointDir, manifest)
      return
    }

    // 如果 write/edit 已经处理过该文件，跳过
    if (this.backedUpFiles.has(relPath)) return
    this.backedUpFiles.add(relPath)

    if (isDeleted) {
      // 被删除的文件：需要备份原始内容才能恢复
      const skipInfo = this.checkContentShouldSkipBackup(relPath, originalContent)
      if (skipInfo) {
        this.addSkippedFile(manifest, skipInfo)
      } else {
        this.writeBackupContent(relPath, originalContent)
        if (!manifest.deletedFiles.includes(relPath)) {
          manifest.deletedFiles.push(relPath)
        }
      }
    } else if (isNewFile) {
      if (!manifest.createdFiles.includes(relPath)) {
        manifest.createdFiles.push(relPath)
      }
    } else {
      // 修改的文件：先经过排除规则与大小限制，再决定是否物理备份
      const skipInfo = this.checkContentShouldSkipBackup(relPath, originalContent)
      if (skipInfo) {
        this.addSkippedFile(manifest, skipInfo)
      } else {
        this.writeBackupContent(relPath, originalContent)
        if (!manifest.modifiedFiles.includes(relPath)) {
          manifest.modifiedFiles.push(relPath)
        }
      }
    }

    writeManifest(this.config.checkpointDir, manifest)
  }

  /**
   * 将内容写入当前消息对应的 files/ 备份目录。
   */
  private writeBackupContent(
    relPath: string,
    content: Buffer | string
  ): void {
    if (!this.currentMessageId) return

    const filesDir = getFilesDir(
      this.config.checkpointDir,
      this.config.sessionId,
      this.currentMessageId
    )
    mkdirSync(filesDir, { recursive: true })

    const backupPath = join(filesDir, relPath)
    mkdirSync(dirname(backupPath), { recursive: true })
    // 不带 encoding：Buffer 字节级写入，二进制安全
    writeFileSync(backupPath, content)
  }

  /**
   * 基于内容和相对路径判断 bash 变更是否应跳过备份。
   *
   * 返回 SkippedFileInfo 表示需要跳过，null 表示可以备份。
   */
  private checkContentShouldSkipBackup(
    relPath: string,
    content: Buffer | string
  ): SkippedFileInfo | null {
    if (isExcludedPath(relPath)) {
      return { path: relPath, reason: 'excluded', bytes: 0 }
    }

    const bytes = Buffer.isBuffer(content) ? content.length : Buffer.byteLength(content, 'utf8')
    const maxBytes = this.getMaxBackupFileBytes()
    if (bytes > maxBytes) {
      return { path: relPath, reason: 'oversized', bytes }
    }

    return null
  }
}
