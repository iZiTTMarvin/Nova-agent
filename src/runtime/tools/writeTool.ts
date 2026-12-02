/**
 * writeTool — 整文件写入或新建
 * 将指定内容写入文件，文件不存在则创建，存在则覆盖
 * 写入前通过 CheckpointManager 备份原始内容
 * 支持 AbortSignal 取消、文件变更队列、可插拔的写入操作
 */
import { stat, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { resolveAndValidateToolPath } from './ToolRegistry'
import { withFileMutationQueue } from './file-mutation-queue'
import type { ToolExecutor, ToolContext, ToolResult } from './types'
import { assertSideEffectAllowed } from './types'
import { resolveToolArg } from './toolArgResolver'
import { acquireWriterLeaseOrConflict, WORKSPACE_CONFLICT_PREFIX } from '../workspace'
import { atomicWriteFile } from '../storage/atomicFile'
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

      const conflict = await acquireWriterLeaseOrConflict(context, absolutePath)
      if (conflict) return conflict
      return withFileMutationQueue(absolutePath, async () => {
        assertSideEffectAllowed(context, 'write')

        const existing = await stat(absolutePath).catch(missingFileOrThrow)
        const isNewFile = existing === null
        const previousContent = context.readState.get(absolutePath)?.content
        const prepareCommit = async (): Promise<void> => {
          assertSideEffectAllowed(context, 'write')
          if (previousContent !== undefined) {
            const bytes = await readFile(absolutePath).catch(missingFileOrThrow)
            const currentContent = bytes === null
              ? undefined
              : normalizeToLF(stripBom(decodeFileBuffer(bytes).text).text)
            assertUnchangedSinceRead(absolutePath, previousContent, currentContent, 'writing')
          }
          assertSideEffectAllowed(context, 'write')
          context.checkpointManager?.backupBeforeWrite(absolutePath, isNewFile)
        }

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

        // 写入内容可作为下一次 edit 的读快照；远程写入没有本地 stat。
        const written = await stat(absolutePath).catch(() => null)
        if (written) {
          const normalized = normalizeToLF(stripBom(content).text)
          context.readState.set(absolutePath, { content: normalized, timestamp: written.mtimeMs })
        }
        assertSideEffectAllowed(context, 'write')

        return {
          success: true,
          output: isNewFile
            ? `已创建新文件 "${inputPath}"`
            : `已覆盖文件 "${inputPath}"`
        }
      }).catch((err) => {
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
      })
    }
  }
}

/** 默认 write 工具实例（使用本地文件系统） */
export const writeTool: ToolExecutor = createWriteTool()
