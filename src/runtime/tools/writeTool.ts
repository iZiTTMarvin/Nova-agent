/**
 * writeTool — 整文件写入或新建
 * 将指定内容写入文件，文件不存在则创建，存在则覆盖
 * 写入前通过 CheckpointManager 备份原始内容
 * 支持 AbortSignal 取消、文件变更队列、可插拔的写入操作
 */
import { stat, readFile } from 'node:fs/promises'
import { dirname, extname } from 'node:path'
import { resolveAndValidateToolPath } from './ToolRegistry'
import { withFileMutationQueue } from './file-mutation-queue'
import type { ToolExecutor, ToolContext, ToolResult } from './types'
import { assertSideEffectAllowed } from './types'
import { resolveToolArg } from './toolArgResolver'
import { acquirePathWriteLease, WORKSPACE_CONFLICT_PREFIX } from '../workspace'
import { atomicWriteFile } from '../storage/atomicFile'
import { sha256Hex } from '../artifacts/artifactRef'
import { decodeFileBuffer } from './editDiff'
import { assertUnchangedSinceRead, normalizeToLF, stripBom } from './editTool'

/**
 * Pluggable operations for the write tool.
 * Override these to delegate file writing to remote systems (for example SSH).
 */
export interface WriteOperations {
  /** Write content to a file */
  writeFile: (absolutePath: string, content: string) => Promise<void>
  /** Create directory recursively */
  mkdir: (dir: string) => Promise<void>
}

function missingFileOrThrow(error: unknown): null {
  if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
  throw error
}

export interface WriteToolOptions {
  /** Custom operations for file writing. Default: local filesystem */
  operations?: WriteOperations
}

/** 创建 write 工具执行器 */
export function createWriteTool(options?: WriteToolOptions): ToolExecutor {
  const operations = options?.operations

  return {
    name: 'write',
    description:
      'Create a new file or fully overwrite an existing one. ' +
      'Use for creating new files or when the whole file content must be rewritten. ' +
      'To change only part of a file, use the edit tool.',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path of the file to write, relative to the workspace root.'
        },
        content: {
          type: 'string',
          description: 'The complete content to write to the file.'
        }
      },
      required: ['path', 'content']
    },

    async execute(
      args: Record<string, unknown>,
      context: ToolContext
    ): Promise<ToolResult> {
      // 参数名别名兼容：别名清单统一由 toolArgResolver 管理
      const inputPath = resolveToolArg(args, 'path')
      const content = args.content as string

      if (!inputPath) {
        return { success: false, output: '', error: '缺少 path 参数' }
      }
      if (content === undefined || content === null) {
        return { success: false, output: '', error: '缺少 content 参数' }
      }

      const validated = resolveAndValidateToolPath(context, inputPath, 'write')
      if (!validated.ok) {
        return { success: false, output: '', error: validated.error }
      }

      const absolutePath = validated.path
      const dir = dirname(absolutePath)

      const lease = await acquirePathWriteLease(context, absolutePath)
      if (lease.conflict) return lease.conflict
      try {
        return await withFileMutationQueue(absolutePath, async () => {
        assertSideEffectAllowed(context, 'write')

        const existing = await stat(absolutePath).catch(missingFileOrThrow)
        const isNewFile = existing === null
        const lastRead = context.readState.get(absolutePath)
        if (!isNewFile) {
          if (!lastRead || lastRead.content === undefined) {
            throw new Error(
              `覆盖已有文件 "${inputPath}" 前必须先用 read 工具完整读取该文件。`
            )
          }
          if (lastRead.fullRead === false) {
            throw new Error(
              `文件 "${inputPath}" 尚未完整读取，不能直接整文件覆盖。请先用 read（full:true 或读完全部行）完整读取，或改用 edit 修改已读区间。`
            )
          }
        }
        if (extname(absolutePath).toLowerCase() === '.json') {
          try {
            JSON.parse(content)
          } catch (err) {
            throw new Error(`严格 JSON 校验失败，已取消写入: ${(err as Error).message}`)
          }
        }

        const previousContent = lastRead?.content
        const previousDiskSha256 = lastRead?.diskSha256
        let discardBackup: (() => void) | undefined
        const verifyCurrentVersion = async (): Promise<Buffer | undefined> => {
          if (isNewFile) {
            const raced = await stat(absolutePath).catch(missingFileOrThrow)
            if (raced !== null) {
              throw new Error(
                `${WORKSPACE_CONFLICT_PREFIX}: File "${absolutePath}" was created externally before writing. Read it before overwriting.`
              )
            }
          } else if (previousDiskSha256 !== undefined || previousContent !== undefined) {
            const bytes = await readFile(absolutePath).catch(missingFileOrThrow)
            if (previousDiskSha256 !== undefined) {
              const currentSha = bytes === null ? undefined : sha256Hex(bytes)
              if (currentSha !== previousDiskSha256) {
                throw new Error(
                  `${WORKSPACE_CONFLICT_PREFIX}: File "${absolutePath}" was modified externally after your last read. Read it again before writing.`
                )
              }
            } else if (previousContent !== undefined) {
              const currentContent = bytes === null
                ? undefined
                : normalizeToLF(stripBom(decodeFileBuffer(bytes).text).text)
              assertUnchangedSinceRead(absolutePath, previousContent, currentContent, 'writing')
            }
            return bytes ?? undefined
          }
          return undefined
        }
        const prepareCommit = async (): Promise<void> => {
          assertSideEffectAllowed(context, 'write')
          const verifiedOriginalBytes = await verifyCurrentVersion()
          assertSideEffectAllowed(context, 'write')
          if (!discardBackup) {
            discardBackup = context.checkpointManager?.backupBeforeWrite(absolutePath, isNewFile, verifiedOriginalBytes)
            if (discardBackup) await verifyCurrentVersion()
          }
          assertSideEffectAllowed(context, 'write')
        }

        try {
          if (operations) {
            await operations.mkdir(dir)
            await prepareCommit()
            await operations.writeFile(absolutePath, content)
          } else {
            await atomicWriteFile(absolutePath, content, 'utf8', {
              mode: existing === null ? undefined : existing.mode & 0o7777,
              beforeRename: prepareCommit
            })
          }
        } catch (error) {
          discardBackup?.()
          throw error
        }

        // 写入内容可作为下一次 edit / write 的完整读快照；远程写入没有本地 stat。
        const written = await stat(absolutePath).catch(() => null)
        if (written) {
          const normalized = normalizeToLF(stripBom(content).text)
          const rawLines = normalized.length === 0 ? [] : normalized.split('\n')
          const totalLines = rawLines.length > 0 && rawLines[rawLines.length - 1] === ''
            ? rawLines.length - 1
            : rawLines.length
          context.readState.set(absolutePath, {
            content: normalized,
            timestamp: written.mtimeMs,
            size: written.size,
            diskSha256: sha256Hex(Buffer.from(content, 'utf8')),
            readRanges: totalLines > 0 ? [{ startLine: 1, endLine: totalLines }] : [],
            totalLines,
            fullRead: true
          })
        }
        assertSideEffectAllowed(context, 'write')

        return {
          success: true,
          output: isNewFile
            ? `已创建新文件 "${inputPath}"`
            : `已覆盖文件 "${inputPath}"`
        }
        })
      } catch (err) {
        if (err instanceof Error) {
          if (err.message.startsWith(WORKSPACE_CONFLICT_PREFIX)) {
            return { success: false, output: err.message, error: err.message }
          }
          return {
            success: false,
            output: '',
            error: `写入文件失败: ${err.message}`
          }
        }
        throw err
      } finally {
        lease.release?.()
      }
    }
  }
}

/** 默认 write 工具实例（使用本地文件系统） */
export const writeTool: ToolExecutor = createWriteTool()
