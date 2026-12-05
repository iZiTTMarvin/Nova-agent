/**
 * readTool — 生产级文件读取工具
 *
 * 异步 I/O、图片检测（文件头签名 MIME 检测）、二进制检测（扩展名 + 解码后空字符）、
 * 文件大小预检、offset/limit 分页读取、三重安全截断（字节/行数/单行）、续读提示。
 *
 * 图片处理：检测到图片时读取二进制 → base64 编码 → 通过 ToolResult.images 返回，
 * AgentLoop 负责组合为多模态消息发送给模型。
 */
import { readFile as asyncReadFile, stat as asyncStat } from 'fs/promises'
import { extname } from 'path'
import { resolveAndValidateToolPath } from './ToolRegistry'
import type { ToolExecutor, ToolContext, ToolResult } from './types'
import { resolveToolArg } from './toolArgResolver'
import { decodeFileBuffer } from './editDiff'
import { normalizeToLF, stripBom } from './editTool'
import { detectImageMimeTypeFromFile } from './mime'
import { OutputSink, resolveAvailableArchiveTools } from './OutputSink'
import {
  integrityMismatchError,
  isSafeArtifactId,
  parseArtifactRef,
  sha256Hex
} from '../artifacts/artifactRef'
import {
  isLineSpanCovered,
  lineNumbersToRanges,
  mergeLineRanges,
  type LineRange
} from './readRanges'
import {
  isSummarizableExtension,
  summarizeStructure,
  MIN_SUMMARY_LINES,
} from './readSummarizer'

// ── 常量 ──────────────────────────────────────────────────────────────────────

const BINARY_EXTENSIONS = new Set([
  '.exe', '.dll', '.dylib', '.so', '.o', '.obj', '.lib', '.a',
  '.bmp', '.ico', '.avif',
  '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.zst',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.bin', '.dat', '.db', '.sqlite', '.sqlite3',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.mp3', '.mp4', '.avi', '.mov', '.wmv', '.flv', '.mkv', '.webm',
  '.iso', '.img', '.vhd', '.vmdk',
  '.wasm', '.deb', '.rpm', '.msi',
])

/** 无分页参数时直接拒绝的文件大小阈值（256KB） */
const MAX_FILE_SIZE_WITHOUT_RANGE = 256 * 1024
/** 单次输出字节上限（100KB），超出后截断到完整行边界 */
const MAX_OUTPUT_BYTES = 100 * 1024
/** 单次输出行数上限 */
const MAX_OUTPUT_LINES = 2000
/** 单行字符上限，超出后截断并追加标记 */
const MAX_LINE_LENGTH = 1000
const PREVIEW_MIN_BYTES = 12 * 1024
const PREVIEW_MAX_LINES = 100
const PREVIEW_MAX_BODY_BYTES = 40_000
/** 支持读取的图片扩展名（走 MIME 检测路径，不走二进制拒绝路径） */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
/** artifact 虚拟路径前缀，用于续读 bash/grep 等大输出 */
const ARTIFACT_PATH_PREFIX = 'artifact://'
const LINE_NUMBER_HEADER = '[行号前缀 N| 仅供定位展示，不是文件原文]'

// ── 工具函数 ──────────────────────────────────────────────────────────────────

/** 判断是否为已知二进制扩展名。可传入预计算的 ext 避免重复调用 extname */
export function isBinaryExtension(filePathOrExt: string): boolean {
  const ext = filePathOrExt.startsWith('.') ? filePathOrExt : extname(filePathOrExt).toLowerCase()
  return BINARY_EXTENSIONS.has(ext)
}

/** 将字节数格式化为人类可读的大小 */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// ── 安全截断 ──────────────────────────────────────────────────────────────────

export interface TruncationResult {
  linesText: string
  lineCount: number
  truncated: boolean
}

/**
 * 三重安全截断（顺序：单行 → 字节 → 行数）。
 * - 单行超过 1000 字符 → 截断 + "...[截断]"
 * - 字节超过 100KB → 保留完整行
 * - 行数超过 2000 → 保留前 2000 行
 */
export function applySafetyTruncation(lines: string[]): TruncationResult {
  let truncated = false
  const result: string[] = []

  // 1. 单行上限截断（1000 字符）
  for (const line of lines) {
    if (line.length > MAX_LINE_LENGTH) {
      truncated = true
      result.push(line.slice(0, MAX_LINE_LENGTH) + '...[截断]')
    } else {
      result.push(line)
    }
  }

  // 2. 字节上限截断（100KB，截断到完整行边界）
  let accumulated = 0
  let byteCutoff = result.length
  for (let i = 0; i < result.length; i++) {
    const lineBytes = Buffer.byteLength(result[i] + '\n', 'utf-8')
    if (accumulated + lineBytes > MAX_OUTPUT_BYTES) {
      byteCutoff = i
      truncated = true
      break
    }
    accumulated += lineBytes
  }
  if (byteCutoff < result.length) {
    result.length = byteCutoff
  }

  // 3. 行数上限截断（2000 行）
  if (result.length > MAX_OUTPUT_LINES) {
    truncated = true
    result.length = MAX_OUTPUT_LINES
  }

  return { linesText: result.join('\n'), lineCount: result.length, truncated }
}

/**
 * 生成续读提示。
 * 格式：[显示 X-Y 行，共 Z 行。使用 offset=Y 继续读取]
 * 仅在发生了安全截断时附加，未截断时返回空字符串。
 */
export function buildContinuationHint(
  offset: number,
  shownLineCount: number,
  totalLineCount: number,
  truncated: boolean,
): string {
  if (!truncated) return ''
  const startLine = offset + 1
  const endLine = offset + shownLineCount
  return `\n[显示 ${startLine}-${endLine} 行，共 ${totalLineCount} 行。使用 offset=${endLine} 继续读取]`
}

/** 从 path 参数解析 artifact 引用；非 artifact 路径返回 null */
function parseArtifactPath(inputPath: string): {
  artifactId: string
  sha256?: string
} | null {
  const parsed = parseArtifactRef(inputPath)
  if (!parsed || !isSafeArtifactId(parsed.artifactId)) return null
  return parsed.sha256
    ? { artifactId: parsed.artifactId, sha256: parsed.sha256 }
    : { artifactId: parsed.artifactId }
}

/**
 * 安全截断后可选走 OutputSink 二次控量（需 artifactStore）。
 * 返回 workspace 标头 + 正文，以及可能的 artifactId / truncationMeta。
 */
async function buildReadToolResult(
  bodyText: string,
  context: ToolContext,
  options?: { includeLineNumberHeader?: boolean }
): Promise<ToolResult> {
  let outputBody = bodyText
  let artifactId: string | undefined
  let truncationMeta: ToolResult['truncationMeta']

  if (context.artifactStore && context.sessionId) {
    const sink = new OutputSink({
      artifactStore: context.artifactStore,
      sessionId: context.sessionId,
      toolName: 'read',
      availableArchiveTools: resolveAvailableArchiveTools(context.availableToolNames)
    })
    const finalized = await sink.finalize(bodyText)
    outputBody = finalized.contextText
    if (finalized.artifactId) {
      artifactId = finalized.artifactId
      truncationMeta = finalized.truncationMeta
    }
  }

  const headerLines = [`[workspace: ${context.workingDir}]`]
  if (options?.includeLineNumberHeader) headerLines.push(LINE_NUMBER_HEADER)

  return {
    success: true,
    output: `${headerLines.join('\n')}\n${outputBody}`,
    ...(artifactId ? { artifactId } : {}),
    ...(truncationMeta ? { truncationMeta } : {})
  }
}

/** 统计 split 后的有效总行数（排除尾部空串元素） */
function countEffectiveLines(allLines: string[]): number {
  return allLines.length > 0 && allLines[allLines.length - 1] === ''
    ? allLines.length - 1
    : allLines.length
}

function getEffectiveLines(allLines: string[]): string[] {
  return allLines.length > 0 && allLines[allLines.length - 1] === ''
    ? allLines.slice(0, -1)
    : allLines
}

function mergeRangesForVersion(
  existing: ReturnType<ToolContext['readState']['get']>,
  diskSha256: string,
  newRanges: readonly LineRange[]
): LineRange[] {
  if (existing && existing.diskSha256 === diskSha256 && existing.readRanges !== undefined) {
    return mergeLineRanges([...existing.readRanges, ...newRanges])
  }
  return mergeLineRanges(newRanges)
}

/**
 * 对文本行数组做 offset/limit 切片、安全截断、续读提示，并写入 readState。
 * 普通文件展示真实 1-indexed 行号前缀，artifact 续读保留原文契约。
 */
async function processTextLines(
  allLines: string[],
  paramOffset: number,
  paramLimit: number | undefined,
  readStateKey: string,
  readStateTimestamp: number,
  context: ToolContext,
  options: {
    preservePreviewCoverage?: boolean
    isArtifact?: boolean
    normalizedFullText?: string
    fileSize?: number
    diskSha256?: string
  } = {}
): Promise<ToolResult> {
  const {
    preservePreviewCoverage = false,
    isArtifact = false,
    normalizedFullText = allLines.join('\n'),
    fileSize,
    diskSha256
  } = options

  if (isArtifact) {
    const totalLineCount = countEffectiveLines(allLines)
    const slicedLines =
      paramLimit !== undefined
        ? allLines.slice(paramOffset, paramOffset + paramLimit)
        : allLines.slice(paramOffset)
    if (slicedLines.length === 0) {
      return { success: true, output: `[workspace: ${context.workingDir}]\n` }
    }
    const { linesText, lineCount: shownLineCount, truncated } = applySafetyTruncation(slicedLines)
    const hint = buildContinuationHint(paramOffset, shownLineCount, totalLineCount, truncated)
    const result = await buildReadToolResult(`${linesText}${hint}`, context)
    context.readState.set(readStateKey, {
      content: slicedLines.join('\n'),
      timestamp: readStateTimestamp
    })
    return result
  }

  const effectiveLines = getEffectiveLines(allLines)
  const totalLineCount = effectiveLines.length

  if (totalLineCount === 0) {
    if (diskSha256) {
      context.readState.set(readStateKey, {
        content: normalizedFullText,
        timestamp: readStateTimestamp,
        size: fileSize ?? 0,
        diskSha256,
        readRanges: [],
        totalLines: 0,
        fullRead: true
      })
    }
    return { success: true, output: `[workspace: ${context.workingDir}]\n` }
  }

  const slicedLines =
    paramLimit !== undefined
      ? effectiveLines.slice(paramOffset, paramOffset + paramLimit)
      : effectiveLines.slice(paramOffset)

  if (slicedLines.length === 0) {
    return { success: true, output: `[workspace: ${context.workingDir}]\n` }
  }

  const { linesText, lineCount: shownLineCount, truncated } =
    applySafetyTruncation(slicedLines)

  const hint = buildContinuationHint(
    paramOffset,
    shownLineCount,
    totalLineCount,
    truncated
  )

  const displayLines = shownLineCount > 0 ? linesText.split('\n') : []
  const numberedBody = displayLines
    .map((line, idx) => `${paramOffset + idx + 1}| ${line}`)
    .join('\n')

  const result = await buildReadToolResult(`${numberedBody}${hint}`, context, {
    includeLineNumberHeader: true
  })

  const intactLineNumbers: number[] = []
  if (!result.truncationMeta?.truncated) {
    for (let i = 0; i < shownLineCount; i++) {
      if (slicedLines[i]!.length <= MAX_LINE_LENGTH) {
        intactLineNumbers.push(paramOffset + i + 1)
      }
    }
  }
  const newRanges = lineNumbersToRanges(intactLineNumbers)
  const previous = context.readState.get(readStateKey)
  const mergedRanges = diskSha256
    ? mergeRangesForVersion(previous, diskSha256, newRanges)
    : newRanges
  const fullRead = totalLineCount === 0 || isLineSpanCovered(mergedRanges, 1, totalLineCount)

  let nextVisibleRange: { readonly start: number; readonly end: number } | undefined
  if (preservePreviewCoverage && !fullRead && previous?.visibleRange) {
    const start = paramOffset > 0
      ? effectiveLines.slice(0, paramOffset).join('\n').length + 1
      : 0
    const visible = slicedLines.slice(0, shownLineCount)
    const firstClipped = visible.findIndex((line) => line.length > MAX_LINE_LENGTH)
    const intact = result.truncationMeta?.truncated
      ? []
      : firstClipped < 0 ? visible : visible.slice(0, firstClipped)
    nextVisibleRange = { start, end: start + intact.join('\n').length }
  }

  context.readState.set(readStateKey, {
    content: normalizedFullText,
    timestamp: readStateTimestamp,
    ...(fileSize !== undefined ? { size: fileSize } : {}),
    ...(diskSha256 !== undefined ? { diskSha256 } : {}),
    readRanges: mergedRanges,
    totalLines: totalLineCount,
    fullRead,
    ...(nextVisibleRange ? { visibleRange: nextVisibleRange } : {})
  })
  return result
}

function markdownOutline(lines: string[]): string[] {
  const headings: string[] = []
  for (let i = 0; i < lines.length && headings.length < 24; i++) {
    const match = /^(#{1,6})\s+(.+)$/.exec(lines[i])
    if (match) headings.push(`${i + 1}: ${match[1]} ${match[2].slice(0, 120)}`)
  }
  return headings
}

async function processPreview(
  allLines: string[],
  normalized: string,
  absolutePath: string,
  fileSize: number,
  timestamp: number,
  diskSha256: string,
  context: ToolContext
): Promise<ToolResult> {
  const effectiveLines = getEffectiveLines(allLines)
  const total = effectiveLines.length
  const shown: Array<{ lineNumber: number; display: string; clipped: boolean }> = []
  let bytes = 0
  for (let i = 0; i < Math.min(total, PREVIEW_MAX_LINES); i++) {
    const rawLine = effectiveLines[i]!
    const clipped = rawLine.length > MAX_LINE_LENGTH
    const display = clipped ? `${rawLine.slice(0, MAX_LINE_LENGTH)}...[截断]` : rawLine
    const formatted = `${i + 1}| ${display}`
    const next = Buffer.byteLength(`${formatted}\n`, 'utf8')
    if (bytes + next > PREVIEW_MAX_BODY_BYTES) break
    shown.push({ lineNumber: i + 1, display: formatted, clipped })
    bytes += next
  }
  const headingLines = /\.(?:md|mdx|markdown)$/i.test(absolutePath)
    ? markdownOutline(effectiveLines)
    : []
  const outline = headingLines.length > 0 ? `\nheadings:\n${headingLines.join('\n')}` : ''
  const endLine = shown.length
  const more = endLine < total
  const body = [
    '[read mode: preview]',
    `path: ${absolutePath}`,
    `bytes: ${fileSize}`,
    `lines: ${total}`,
    `shown: ${endLine > 0 ? `1-${endLine}` : 'none'}`,
    `truncated: ${more || shown.some((item) => item.clipped) ? 'yes' : 'no'}`,
    ...(outline ? [outline] : []),
    '',
    LINE_NUMBER_HEADER,
    'content:',
    shown.map(item => item.display).join('\n'),
    ...(more ? [`[使用 read {"path":${JSON.stringify(absolutePath)},"offset":${endLine},"limit":100} 继续读取；使用 full:true 请求未压缩读取]`] : [])
  ].join('\n')
  const result = await buildReadToolResult(body, context)
  const intactLineNumbers = result.truncationMeta?.truncated
    ? []
    : shown.filter(item => !item.clipped).map(item => item.lineNumber)
  const previous = context.readState.get(absolutePath)
  const mergedRanges = mergeRangesForVersion(
    previous,
    diskSha256,
    lineNumbersToRanges(intactLineNumbers)
  )
  const fullRead = total === 0 || isLineSpanCovered(mergedRanges, 1, total)
  const firstClipped = shown.findIndex((item) => item.clipped)
  const intactCount = firstClipped < 0 ? shown.length : firstClipped
  context.readState.set(absolutePath, {
    content: normalized,
    timestamp,
    size: fileSize,
    diskSha256,
    readRanges: mergedRanges,
    totalLines: total,
    fullRead,
    visibleRange: { start: 0, end: effectiveLines.slice(0, intactCount).join('\n').length }
  })
  return result
}

/**
 * 判断是否应走结构化摘要路径：
 * 支持扩展名 + 无 offset/limit +（文件 > 256KB 或行数 ≥ 400）。
 */
function shouldUseStructureSummary(
  ext: string,
  paramOffset: number,
  paramLimit: number | undefined,
  fileSize: number,
  lineCount: number
): boolean {
  if (paramLimit !== undefined || paramOffset > 0) return false
  if (!isSummarizableExtension(ext)) return false
  return fileSize > MAX_FILE_SIZE_WITHOUT_RANGE || lineCount >= MIN_SUMMARY_LINES
}

/**
 * 结构化摘要路径：readState 保存全文，output 首行标注 structure-summary。
 */
async function processStructureSummary(
  normalized: string,
  absolutePath: string,
  fileStatMtime: number,
  fileSize: number,
  totalLines: number,
  diskSha256: string,
  context: ToolContext
): Promise<ToolResult | null> {
  const summary = summarizeStructure(absolutePath, normalized)
  if (!summary) return null

  const previous = context.readState.get(absolutePath)
  const preservedRanges = mergeRangesForVersion(previous, diskSha256, [])
  const fullRead = totalLines === 0 || isLineSpanCovered(preservedRanges, 1, totalLines)

  // readState 保存真实全文与版本指纹，摘要不授予未读正文的编辑范围
  context.readState.set(absolutePath, {
    content: normalized,
    timestamp: fileStatMtime,
    size: fileSize,
    diskSha256,
    readRanges: preservedRanges,
    totalLines,
    fullRead
  })

  const body = `[read mode: structure-summary]\n${summary}`
  return buildReadToolResult(body, context)
}

/** 读取 artifact://{id} 片段（续读 bash/grep 等大输出） */
async function readFromArtifact(
  artifactId: string,
  expectedSha256: string | undefined,
  paramOffset: number,
  paramLimit: number | undefined,
  context: ToolContext
): Promise<ToolResult> {
  if (!context.artifactStore || !context.sessionId) {
    return {
      success: false,
      output: '',
      error: '无法读取 artifact：当前会话未启用 artifactStore'
    }
  }

  try {
    const raw = await context.artifactStore.read(context.sessionId, artifactId)
    const mismatch = integrityMismatchError(raw, expectedSha256, artifactId)
    if (mismatch) {
      return { success: false, output: '', error: mismatch }
    }
    const normalized = normalizeToLF(raw)
    const allLines = normalized.split('\n')
    const readStateKey = `${ARTIFACT_PATH_PREFIX}${artifactId}`

    return processTextLines(
      allLines,
      paramOffset,
      paramLimit,
      readStateKey,
      Date.now(),
      context,
      { isArtifact: true }
    )
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException
    if (nodeErr.code === 'ENOENT') {
      return {
        success: false,
        output: '',
        error: `artifact 不存在: "${ARTIFACT_PATH_PREFIX}${artifactId}"`
      }
    }
    return {
      success: false,
      output: '',
      error: `无法读取 artifact: ${(err as Error).message}`
    }
  }
}

// ── readTool 主体 ─────────────────────────────────────────────────────────────

export const readTool: ToolExecutor = {
  name: 'read',
  description: 'Read a file\'s contents. Medium-sized text returns a preview by default; use offset/limit to continue reading, or full: true to request an uncompressed read. The target range must be read before editing content outside the preview. Supports image input.',
  executionMode: 'parallel',
  isConcurrencySafe: () => true,
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File to read, relative to the workspace root (absolute paths appear in session context).',
      },
      offset: {
        type: 'number',
        description:
          'Starting line number (0-indexed), skipping the first N lines. Without limit, reads from offset to the end of the file.',
      },
      limit: {
        type: 'number',
        description:
          'Maximum number of lines to read. Combine with offset for pagination.',
      },
      full: {
        type: 'boolean',
        description: 'Request an uncompressed read when no offset/limit is given; still bounded by the file-size limit and the per-read output safety caps.'
      },
    },
    required: ['path'],
  },

  async execute(
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolResult> {
    const signal = context.abortSignal
    if (signal?.aborted) {
      return { success: false, output: '', error: '读取已取消' }
    }

    // 参数名别名兼容：path 可能被模型写成 filePath / file_path / file / filename /
    // target_file / target（尤其在 native 协议被中转污染时）。别名清单统一由
    // toolArgResolver 管理，避免和 editTool / writeTool / find / grep 不一致。
    const inputPath = resolveToolArg(args, 'path')

    if (!inputPath) {
      return { success: false, output: '', error: '缺少 path 参数' }
    }

    const paramOffset = Math.max(0, typeof args.offset === 'number' ? args.offset : 0)
    const rawLimit = args.limit
    const paramLimit = typeof rawLimit === 'number' && rawLimit >= 1 ? rawLimit : undefined
    if ('full' in args && typeof args.full !== 'boolean') {
      return { success: false, output: '', error: 'full 必须是布尔值' }
    }
    const full = args.full === true
    if (full && ('offset' in args || 'limit' in args)) {
      return { success: false, output: '', error: 'full:true 不能与 offset/limit 同时使用' }
    }

    // artifact:// 续读路径：不走工作区路径校验
    const artifactRef = parseArtifactPath(inputPath)
    if (artifactRef) {
      if (full) return { success: false, output: '', error: 'full:true 不适用于 artifact 引用' }
      return readFromArtifact(
        artifactRef.artifactId,
        artifactRef.sha256,
        paramOffset,
        paramLimit,
        context
      )
    }

    const validated = resolveAndValidateToolPath(context, inputPath, 'read')
    if (!validated.ok) {
      // 区外图片路径：补充可操作提示（不放宽安全边界）
      const lookLikeImage = IMAGE_EXTENSIONS.has(extname(inputPath).toLowerCase())
      const hint = lookLikeImage
        ? ' 若需让模型看图：请用输入框图片按钮上传（需当前模型支持视觉），或把文件放进当前工作区后再 read。'
        : ''
      return { success: false, output: '', error: `${validated.error}${hint}` }
    }

    const absolutePath = validated.path

    try {
      if (signal?.aborted) {
        return { success: false, output: '', error: '读取已取消' }
      }

      // ── 预检：文件 stat ──
      const fileStat = await asyncStat(absolutePath)
      if (signal?.aborted) {
        return { success: false, output: '', error: '读取已取消' }
      }

      // 目录不能当文件读：给出明确指引，避免落到 readFile 抛 EISDIR
      if (fileStat.isDirectory()) {
        return {
          success: false,
          output: '',
          error:
            `"${inputPath}" 是目录，无法用 read 读取。请用 ls 查看内容，或指定具体文件路径（例如该目录下的 SKILL.md / references/*.md）。`
        }
      }

      // ── 图片 MIME 检测（基于文件头签名，优先于二进制扩展名检测） ──
      // 只有图片扩展名才走 MIME 检测，避免对每个文件都读头部
      const ext = extname(absolutePath).toLowerCase()
      if (full && IMAGE_EXTENSIONS.has(ext)) {
        return { success: false, output: '', error: 'full:true 只适用于文本文件' }
      }
      if (IMAGE_EXTENSIONS.has(ext)) {
        const mimeType = await detectImageMimeTypeFromFile(absolutePath)
        if (mimeType) {
          if (signal?.aborted) {
            return { success: false, output: '', error: '读取已取消' }
          }

          // 模型不支持 vision 时，给出明确提示而非让 API 报 raw error
          if (!context.supportsVision) {
            return {
              success: true,
              output: `已检测到图片文件 [${mimeType}]，但当前模型不支持图片输入，图片内容已省略。`,
            }
          }

          const { resizeImage, formatDimensionNote } = await import('./image-resize')
          const imageBuf = await asyncReadFile(absolutePath)

          // 尝试缩放图片到合理尺寸（2000×2000、4.5MB base64 上限、EXIF 自动修正）
          const resized = await resizeImage(imageBuf, mimeType)
          if (!resized) {
            return {
              success: true,
              output: `已读取图片文件 [${mimeType}]，尺寸 ${formatFileSize(imageBuf.length)}。\n[图片因无法缩放到合理大小而被省略。]`,
            }
          }

          // 构建输出提示：MIME 类型 + 维度映射说明
          let textNote = `已读取图片文件 [${resized.mimeType}]`
          const dimensionNote = formatDimensionNote(resized)
          if (dimensionNote) textNote += `\n${dimensionNote}`

          return {
            success: true,
            output: textNote,
            images: [{ data: resized.data, mimeType: resized.mimeType }],
          }
        }
        // MIME 检测失败（可能损坏或不支持），按二进制文件处理
        return {
          success: false,
          output: '',
          error: `"${inputPath}" 无法识别为有效图片文件。`,
        }
      }

      // ── 二进制扩展名检测（O(1)，复用上方已计算的 ext） ──
      if (isBinaryExtension(ext)) {
        return {
          success: false,
          output: '',
          error: `"${inputPath}" 是二进制文件（${extname(absolutePath).toLowerCase()}），无法读取文本内容。`,
        }
      }

      // ── 文件大小预检 ──
      // 摘要路径：在拒绝大文件之前尝试结构化摘要（任务 12）
      // 非摘要候选仍走原有「无分页则拒绝 >256KB」逻辑
      const needsFullReadForSummary =
        !full && isSummarizableExtension(ext) &&
        paramLimit === undefined &&
        paramOffset === 0

      if (
        !needsFullReadForSummary &&
        paramLimit === undefined &&
        paramOffset === 0 &&
        fileStat.size > MAX_FILE_SIZE_WITHOUT_RANGE
      ) {
        return {
          success: false,
          output: '',
          error:
            `文件过大（${formatFileSize(fileStat.size)}），请使用 offset 和 limit 参数分页读取。` +
            `当前限制为 ${Math.floor(MAX_FILE_SIZE_WITHOUT_RANGE / 1024)}KB。`,
        }
      }

      // ── 读取文件 ──
      const buf = await asyncReadFile(absolutePath)

      // ── 解码 ──
      const { text } = decodeFileBuffer(buf)
      if (text.includes('\0')) {
        return {
          success: false,
          output: '',
          error: `"${inputPath}" 是二进制文件（含空字节），无法读取文本内容。`,
        }
      }

      const diskSha256 = sha256Hex(buf)
      const normalized = normalizeToLF(stripBom(text).text)
      const allLines = normalized.split('\n')
      const lineCount = countEffectiveLines(allLines)

      const skipSummaryForLearn = context.mode === 'learn'

      // ── 结构化摘要路径 ──
      if (!full && !skipSummaryForLearn && shouldUseStructureSummary(ext, paramOffset, paramLimit, fileStat.size, lineCount)) {
        const summaryResult = await processStructureSummary(
          normalized,
          absolutePath,
          fileStat.mtimeMs,
          fileStat.size,
          lineCount,
          diskSha256,
          context
        )
        if (summaryResult) return summaryResult
      }

      // 摘要不适用时，对大文件且无分页参数仍拒绝
      if (paramLimit === undefined && paramOffset === 0 && fileStat.size > MAX_FILE_SIZE_WITHOUT_RANGE) {
        return {
          success: false,
          output: '',
          error:
            `文件过大（${formatFileSize(fileStat.size)}），请使用 offset 和 limit 参数分页读取。` +
            `当前限制为 ${Math.floor(MAX_FILE_SIZE_WITHOUT_RANGE / 1024)}KB。`,
        }
      }

      if (!full && !skipSummaryForLearn && !('offset' in args) && !('limit' in args) && fileStat.size >= PREVIEW_MIN_BYTES) {
        return processPreview(allLines, normalized, absolutePath, fileStat.size, fileStat.mtimeMs, diskSha256, context)
      }

      return processTextLines(
        allLines,
        paramOffset,
        paramLimit,
        absolutePath,
        fileStat.mtimeMs,
        context,
        {
          preservePreviewCoverage: 'offset' in args || 'limit' in args,
          normalizedFullText: normalized,
          fileSize: fileStat.size,
          diskSha256
        }
      )
    } catch (err) {
      const nodeErr = err as NodeJS.ErrnoException & Error
      if (nodeErr.code === 'ENOENT') {
        return { success: false, output: '', error: `文件不存在: "${inputPath}"` }
      }
      if (nodeErr.name === 'AbortError') {
        return { success: false, output: '', error: '读取已取消' }
      }
      return {
        success: false,
        output: '',
        error: `无法读取文件: ${nodeErr.message}`,
      }
    }
  },
}
