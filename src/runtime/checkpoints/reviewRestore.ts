/** 审阅拒绝恢复：整批预检，执行时先隔离核对再写入，失败只用实际移走的字节补偿。 */
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'fs'
import { randomBytes } from 'crypto'
import { dirname, join } from 'path'
import { canonicalizeTargetPath, isPathWithinRoot } from '../permissions/pathAccess'
import { atomicCreateFileSync } from '../storage/atomicFile'
import type { CheckpointManifest } from './types'
import { digestFileBytes } from './fileDigest'
import { getFilesDir, getForwardDir, readManifest, writeManifest } from './manifest'

/** 单个拒绝目标：filePath 为工作区相对路径，expectedDigest 为用户审阅时看到的版本摘要 */
export interface ReviewRejectTarget {
  filePath: string
  /** 工作区文件原始字节 sha256 hex；null 表示当时文件不存在 */
  expectedDigest: string | null
}

/** 规划阶段单个文件的失败原因（整批零副作用） */
export interface ReviewPlanFailure {
  filePath: string
  error: string
}

interface PlannedFileOp {
  filePath: string
  /** restore = 用备份字节覆盖工作区；remove = 删除工作区文件（created） */
  action: 'restore' | 'remove'
  /** restore 的目标字节（checkpoint 备份内容） */
  content: Buffer | null
  /** 执行时再次核对，预检摘要不能替代写入前的并发校验 */
  expectedDigest: string | null
}

export interface ReviewRestorePlan {
  checkpointRoot: string
  workspaceRoot: string
  sessionId: string
  messageId: string
  ops: PlannedFileOp[]
  /** 全部文件成功恢复后要落盘的 manifest */
  nextManifest: CheckpointManifest
}

export type ReviewPlanResult =
  | { ok: true; plan: ReviewRestorePlan }
  | { ok: false; failures: ReviewPlanFailure[] }

/** 文件在你查看改动后又被修改过时的冲突文案 */
export const REVIEW_CONFLICT_MESSAGE =
  '文件在你查看改动后又被修改过，已停止恢复。请查看最新改动后再决定。'

/** 执行期的窄文件 I/O 端口；测试用它注入失败，不 mock Owner 本身 */
export interface ReviewRestoreIo {
  /** 读取文件字节；不存在返回 null */
  readFile(absPath: string): Buffer | null
  /** 原子发布新文件，路径已存在时抛错 */
  createFileExclusive(absPath: string, bytes: Buffer): void
  /** 同目录内移入隔离名 */
  rename(from: string, to: string): void
  /** 发布隔离文件，原位置被占用时不得覆盖 */
  linkFileExclusive(from: string, to: string): void
  /** 删除文件；不存在时静默 */
  removeFile(absPath: string): void
  /** 递归创建目录 */
  ensureDir(dir: string): void
  /** 持久化 manifest（原子写） */
  writeManifest(manifest: CheckpointManifest): void
}

/** 默认 I/O 实现：真实 fs + checkpoints manifest 原子写 */
export function createDefaultReviewRestoreIo(checkpointRoot: string): ReviewRestoreIo {
  return {
    readFile(absPath) {
      return existsSync(absPath) ? readFileSync(absPath) : null
    },
    createFileExclusive: atomicCreateFileSync,
    rename(from, to) {
      renameSync(from, to)
    },
    linkFileExclusive: linkSync,
    removeFile(absPath) {
      if (existsSync(absPath)) unlinkSync(absPath)
    },
    ensureDir(dir) {
      mkdirSync(dir, { recursive: true })
    },
    writeManifest(manifest) {
      writeManifest(checkpointRoot, manifest)
    }
  }
}

/** 整批预检不写盘；请求内重复路径按首次出现去重。 */
export function planReviewReject(
  params: {
    checkpointRoot: string
    workspaceRoot: string
    sessionId: string
    messageId: string
    targets: ReviewRejectTarget[]
    verifyRecordedVersion?: boolean
    /** 校验相对路径落在工作区内（沿用 DiffReviewService 的 isWithinWorkspace 口径） */
    isWithinWorkspace: (relPath: string) => boolean
  },
  io: ReviewRestoreIo
): ReviewPlanResult {
  const { checkpointRoot, workspaceRoot, sessionId, messageId, targets, isWithinWorkspace } = params
  const deduped = new Map<string, ReviewRejectTarget>()
  for (const target of targets) {
    if (!deduped.has(target.filePath)) deduped.set(target.filePath, target)
  }

  // 路径越界先整批拦下：越界目标永远不允许进入恢复流程
  const boundaryFailures: ReviewPlanFailure[] = []
  for (const relPath of deduped.keys()) {
    if (!isWithinWorkspace(relPath)) {
      boundaryFailures.push({
        filePath: relPath,
        error: `路径越界: "${relPath}" 位于工作区 "${workspaceRoot}" 之外`
      })
    }
  }
  if (boundaryFailures.length > 0) return { ok: false, failures: boundaryFailures }

  const manifest = readManifest(checkpointRoot, sessionId, messageId)
  if (!manifest) {
    return {
      ok: false,
      failures: [...deduped.values()].map(t => ({
        filePath: t.filePath,
        error: '找不到对应的 checkpoint'
      }))
    }
  }

  const filesDir = getFilesDir(checkpointRoot, sessionId, messageId)
  const failures: ReviewPlanFailure[] = []
  const ops: PlannedFileOp[] = []

  for (const target of deduped.values()) {
    const relPath = target.filePath
    const fail = (error: string): void => {
      failures.push({ filePath: relPath, error })
    }

    let action: PlannedFileOp['action']
    let content: Buffer | null = null
    if (manifest.modifiedFiles.includes(relPath) || manifest.deletedFiles.includes(relPath)) {
      const backup = io.readFile(join(filesDir, relPath))
      if (backup === null) {
        fail(
          manifest.backupPruned
            ? '该消息备份已被滚动清理（仅保留最近 checkpoint），无法恢复'
            : '备份文件不存在'
        )
        continue
      }
      action = 'restore'
      content = backup
    } else if (manifest.createdFiles.includes(relPath)) {
      action = 'remove'
    } else {
      fail('该文件不在当前消息的 checkpoint 中')
      continue
    }

    // 摘要校验：文件当前字节必须仍是用户审阅时看到的版本，否则覆盖会弄丢用户的新改动
    const beforeImage = io.readFile(join(workspaceRoot, relPath))
    const currentDigest = beforeImage === null ? null : digestFileBytes(beforeImage)
    if (currentDigest !== target.expectedDigest) {
      fail(REVIEW_CONFLICT_MESSAGE)
      continue
    }

    if (params.verifyRecordedVersion) {
      if (!manifest.forwardCaptured || manifest.forwardPruned || manifest.skippedFiles?.some(file => file.path === relPath)) {
        fail('无法确认这轮结束时的文件版本，已保留当前文件。')
        continue
      }
      const recorded = io.readFile(join(getForwardDir(checkpointRoot, sessionId, messageId), relPath))
      const matches = recorded === null
        ? manifest.deletedFiles.includes(relPath) && beforeImage === null
        : beforeImage !== null && recorded.equals(beforeImage)
      if (!matches) {
        fail('当前文件与这轮结束时的版本不一致，已保留当前文件。')
        continue
      }
    }

    ops.push({ filePath: relPath, action, content, expectedDigest: target.expectedDigest })
  }

  if (failures.length > 0) return { ok: false, failures }

  const targetPaths = new Set(ops.map(op => op.filePath))
  const nextManifest: CheckpointManifest = {
    ...manifest,
    modifiedFiles: manifest.modifiedFiles.filter(f => !targetPaths.has(f)),
    createdFiles: manifest.createdFiles.filter(f => !targetPaths.has(f)),
    deletedFiles: manifest.deletedFiles.filter(f => !targetPaths.has(f)),
    fileReviews: {
      ...(manifest.fileReviews ?? {}),
      ...Object.fromEntries(ops.map(op => [op.filePath, 'rejected' as const]))
    }
  }
  if (
    nextManifest.modifiedFiles.length === 0 &&
    nextManifest.createdFiles.length === 0 &&
    nextManifest.deletedFiles.length === 0
  ) {
    nextManifest.status = 'rolled-back'
  }

  return {
    ok: true,
    plan: { checkpointRoot, workspaceRoot, sessionId, messageId, ops, nextManifest }
  }
}

/**
 * 执行期失败。compensated 为 true 表示已动过的文件全部回滚到执行前；
 * 为 false 时 unrecoveredPaths 列出未能回滚的路径（文案不得声称已全部回滚）。
 */
export class ReviewRestoreError extends Error {
  constructor(
    message: string,
    readonly compensated: boolean,
    readonly unrecoveredPaths: string[],
    /** 首个失败目标，供批量入口归入 failed */
    readonly filePath: string | null
  ) {
    super(message)
    this.name = 'ReviewRestoreError'
  }
}

class ReviewConflictError extends Error {
  constructor(message = REVIEW_CONFLICT_MESSAGE) {
    super(message)
    this.name = 'ReviewConflictError'
  }
}

/** 目标位置已被外部内容占用，本操作换走的字节放不回去 */
class TargetOccupiedError extends ReviewConflictError {
  constructor() {
    super()
    this.name = 'TargetOccupiedError'
  }
}

/** 失败但工作区没有留下本次操作的痕迹 */
class UntouchedError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'UntouchedError'
  }
}

/** 已完成的单个文件操作；actualBefore 为实际移走的执行前字节，null 表示执行前不存在 */
interface AppliedOp {
  op: PlannedFileOp
  targetPath: string
  actualBefore: Buffer | null
}

function resolveRestoreTarget(io: ReviewRestoreIo, workspaceRoot: string, filePath: string): string {
  const root = canonicalizeTargetPath(workspaceRoot)
  const resolved = canonicalizeTargetPath(join(workspaceRoot, filePath))
  if (!root.ok || !resolved.ok || !isPathWithinRoot(root.path, resolved.path)) {
    throw new UntouchedError(new Error('恢复路径已离开工作区'))
  }
  try {
    io.ensureDir(dirname(resolved.path))
  } catch (error) {
    throw new UntouchedError(error)
  }
  return resolved.path
}

function newQuarantinePath(targetPath: string): string {
  return join(dirname(targetPath), `.nova-quarantine-${randomBytes(8).toString('hex')}.tmp`)
}

function discardQuarantine(io: ReviewRestoreIo, quarantinePath: string, ownTemps: Set<string>): void {
  try {
    io.removeFile(quarantinePath)
    ownTemps.delete(quarantinePath)
  } catch (error) {
    throw new Error(`隔离文件清理失败：${quarantinePath}（${error instanceof Error ? error.message : String(error)}）`)
  }
}

/** 隔离文件放回原处；放不回去时抛错，隔离文件留在 ownTemps 等待上报。 */
function putBack(io: ReviewRestoreIo, quarantinePath: string, targetPath: string, ownTemps: Set<string>): void {
  try {
    io.linkFileExclusive(quarantinePath, targetPath)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new ReviewConflictError(`${REVIEW_CONFLICT_MESSAGE} 换走的文件保留在 ${quarantinePath}（${reason}）`)
  }
  discardQuarantine(io, quarantinePath, ownTemps)
}

/**
 * 目标当前字节的摘要必须等于 expectedDigest。先移入同目录隔离名，再对实际移走的字节核对；
 * 核对不过就放回原处并报冲突，不搬动外部的新内容。
 */
function quarantineVerified(
  io: ReviewRestoreIo,
  targetPath: string,
  expectedDigest: string,
  ownTemps: Set<string>
): { quarantinePath: string; before: Buffer } {
  const current = io.readFile(targetPath)
  if (current === null || digestFileBytes(current) !== expectedDigest) {
    throw new UntouchedError(new ReviewConflictError())
  }
  const quarantinePath = newQuarantinePath(targetPath)
  try {
    io.rename(targetPath, quarantinePath)
  } catch (error) {
    throw new UntouchedError(error)
  }
  ownTemps.add(quarantinePath)
  const before = io.readFile(quarantinePath)
  if (before !== null && digestFileBytes(before) === expectedDigest) return { quarantinePath, before }
  putBack(io, quarantinePath, targetPath, ownTemps)
  throw new UntouchedError(new ReviewConflictError())
}

/** 独占创建；目标已被外部内容占用时抛 TargetOccupiedError，绝不覆盖。 */
function createExclusive(io: ReviewRestoreIo, targetPath: string, bytes: Buffer): void {
  try {
    io.createFileExclusive(targetPath, bytes)
  } catch (error) {
    if (io.readFile(targetPath) === null) throw error
    throw new TargetOccupiedError()
  }
}

/**
 * 把目标处摘要为 expectedDigest 的字节换成 next（null 表示删除）。
 * 返回实际换走的字节和待调用方丢弃的隔离文件；目标被外部内容占用时换走的字节随之丢弃。
 */
function swapVerified(
  io: ReviewRestoreIo,
  targetPath: string,
  expectedDigest: string,
  next: Buffer | null,
  ownTemps: Set<string>
): { before: Buffer; quarantinePath: string } {
  const { quarantinePath, before } = quarantineVerified(io, targetPath, expectedDigest, ownTemps)
  try {
    if (next === null) {
      if (io.readFile(targetPath) !== null) throw new TargetOccupiedError()
    } else {
      createExclusive(io, targetPath, next)
    }
  } catch (error) {
    if (error instanceof TargetOccupiedError) {
      try {
        discardQuarantine(io, quarantinePath, ownTemps)
      } catch {
        // 清理失败的隔离文件留在 ownTemps，随错误上报
      }
    } else {
      putBack(io, quarantinePath, targetPath, ownTemps)
      throw new UntouchedError(error)
    }
    throw error
  }
  return { before, quarantinePath }
}

/** 执行单个文件。抛 UntouchedError 表示工作区未被改动，其余错误都可能留有痕迹。 */
function applyOp(
  io: ReviewRestoreIo,
  op: PlannedFileOp,
  targetPath: string,
  ownTemps: Set<string>,
  touched: AppliedOp[]
): void {
  if (op.expectedDigest === null) {
    // 执行前不存在：只能独占创建，目标被外部创建即冲突
    if (op.action === 'remove') {
      if (io.readFile(targetPath) !== null) throw new UntouchedError(new ReviewConflictError())
      return
    }
    try {
      createExclusive(io, targetPath, op.content!)
    } catch (error) {
      throw new UntouchedError(error)
    }
    touched.push({ op, targetPath, actualBefore: null })
    return
  }
  const next = op.action === 'remove' ? null : op.content!
  const { before, quarantinePath } = swapVerified(io, targetPath, op.expectedDigest, next, ownTemps)
  touched.push({ op, targetPath, actualBefore: before })
  discardQuarantine(io, quarantinePath, ownTemps)
}

/**
 * 执行拒绝恢复计划。逐文件恢复后最后写一次 manifest。
 * 任何写/删/核对/manifest 异常都抛出 ReviewRestoreError：补偿成功时
 * compensated=true；补偿自身失败时 compensated=false 且列出未回滚路径。
 */
export function executeReviewRestore(plan: ReviewRestorePlan, io: ReviewRestoreIo): void {
  const touched: AppliedOp[] = []
  const ownTemps = new Set<string>()

  // 只还原目标仍是本次写入内容的文件；被外部改过的保留现状并上报
  const compensate = (): string[] => {
    const unrecovered: string[] = []
    for (const { op, targetPath, actualBefore } of [...touched].reverse()) {
      try {
        if (op.action === 'remove') {
          createExclusive(io, targetPath, actualBefore!)
        } else {
          const { quarantinePath } = swapVerified(
            io, targetPath, digestFileBytes(op.content!), actualBefore, ownTemps
          )
          discardQuarantine(io, quarantinePath, ownTemps)
        }
      } catch {
        unrecovered.push(op.filePath)
      }
    }
    return unrecovered
  }

  const fail = (opFilePath: string | null, error: unknown): never => {
    const reason = error instanceof Error ? error.message : String(error)
    const subject = opFilePath ? `拒绝 ${opFilePath} 改动失败` : '拒绝改动失败'
    const unrecovered = [...new Set([
      ...(opFilePath && !(error instanceof UntouchedError) ? [opFilePath] : []),
      ...compensate(),
      ...ownTemps
    ])]
    if (unrecovered.length > 0) {
      throw new ReviewRestoreError(
        `${subject}：${reason}；且回滚未完成，以下文件可能处于中间状态：${unrecovered.join(', ')}`,
        false,
        unrecovered,
        opFilePath
      )
    }
    throw new ReviewRestoreError(
      `${subject}：${reason}（已回滚本次修改的文件，工作区未改变）`,
      true,
      [],
      opFilePath
    )
  }

  for (const op of plan.ops) {
    try {
      applyOp(io, op, resolveRestoreTarget(io, plan.workspaceRoot, op.filePath), ownTemps, touched)
    } catch (error) {
      fail(op.filePath, error)
    }
  }
  try {
    io.writeManifest(plan.nextManifest)
  } catch (error) {
    fail(null, error)
  }
}
