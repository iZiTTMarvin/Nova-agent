/**
 * OutputSink — 统一大输出截断 + artifact 指针生成
 *
 * 小输出原样返回；超限（字节、行数或超长单行）则写入完整原文到 ArtifactStore，
 * 上下文保留 head + tail + 可用归档续读提示；失败/非零输出优先保留尾部（20% 头 / 80% 尾）。
 */
import type { ArtifactStore } from '../artifacts/ArtifactStore'
import { countTextLines } from '../artifacts/ArtifactStore'
import { buildArtifactRef, sha256Hex } from '../artifacts/artifactRef'
import { truncateHead, truncateTail } from './bash/truncate'

export type ArchiveReaderToolName = 'read' | 'archive_read'

export interface OutputSinkOptions {
  /** 进入模型上下文的最大字节数，默认 50KB */
  maxContextBytes?: number
  /** 进入模型上下文的最大行数，默认 3000 */
  maxContextLines?: number
  /** 展示预览中单行字符上限，默认 4000（落盘 artifact 仍保留完整原行） */
  maxLineLength?: number
  /** 失败或非零退出输出优先保留末尾（20% 头 + 80% 尾） */
  preserveTail?: boolean
  /** 当前循环实际可用的归档续读工具；缺省沿用 ['read'] */
  availableArchiveTools?: readonly ArchiveReaderToolName[]
  artifactStore: ArtifactStore
  sessionId: string
  toolName: string
}

export interface SinkResult {
  /** 实际进入 tool result / 模型上下文的文本 */
  contextText: string
  artifactId?: string
  truncationNotice: string
  truncationMeta?: {
    totalBytes: number
    totalLines: number
    shownLines: number
    truncated: boolean
  }
}

const DEFAULT_MAX_CONTEXT_BYTES = 50_000
const DEFAULT_MAX_CONTEXT_LINES = 3000
const DEFAULT_MAX_LINE_LENGTH = 4000
const INLINE_FALLBACK_MAX_LINES = 2000

const NORMAL_HEAD_RATIO = 0.6
const NORMAL_TAIL_RATIO = 0.4
const ERROR_HEAD_RATIO = 0.2
const ERROR_TAIL_RATIO = 0.8

/** 从工具上下文里解析当前可用的归档查询工具 */
export function resolveAvailableArchiveTools(
  availableToolNames?: ReadonlySet<string>
): ArchiveReaderToolName[] | undefined {
  if (!availableToolNames) return undefined
  const tools: ArchiveReaderToolName[] = []
  if (availableToolNames.has('read')) tools.push('read')
  if (availableToolNames.has('archive_read')) tools.push('archive_read')
  return tools
}

function clampOverlongLines(
  text: string,
  maxLineLength: number
): { text: string; clampedCount: number } {
  const lines = text.split('\n')
  let clampedCount = 0
  const out = lines.map(line => {
    if (line.length > maxLineLength) {
      clampedCount += 1
      return `${line.slice(0, maxLineLength)}...[截断]`
    }
    return line
  })
  return { text: clampedCount > 0 ? out.join('\n') : text, clampedCount }
}

/**
 * 统一的无 artifact 兜底截断（供未走 OutputSink 的工具在执行器边界收口）：
 * 遵守字节、行数与单行长度三道上限；失败/命令输出按 20% 头 + 80% 尾保住结尾根因。
 */
export function truncateInlineToolOutput(
  output: string,
  options: {
    maxBytes: number
    maxLines?: number
    maxLineLength?: number
    preserveTail?: boolean
    toolName?: string
  }
): string {
  const maxBytes = options.maxBytes
  const maxLines = options.maxLines ?? INLINE_FALLBACK_MAX_LINES
  const maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH
  const preserveTail =
    options.preserveTail ??
    (options.toolName === 'bash' ||
      options.toolName === 'shell_session' ||
      output.startsWith('[命令退出码:'))

  const totalBytes = Buffer.byteLength(output, 'utf8')
  const totalLines = countTextLines(output)
  const clamped = clampOverlongLines(output, maxLineLength)

  if (totalBytes <= maxBytes && totalLines <= maxLines && clamped.clampedCount === 0) {
    return output
  }

  const headRatio = preserveTail ? ERROR_HEAD_RATIO : NORMAL_HEAD_RATIO
  const tailRatio = preserveTail ? ERROR_TAIL_RATIO : NORMAL_TAIL_RATIO
  const source = clamped.text

  if (Buffer.byteLength(source, 'utf8') <= maxBytes && countTextLines(source) <= maxLines) {
    return `${source}\n[输出提示: ${clamped.clampedCount} 行超过 ${maxLineLength} 字符上限已截断]`
  }

  const head = truncateHead(source, {
    maxBytes: Math.floor(maxBytes * headRatio),
    maxLines: Math.floor(maxLines * headRatio)
  })
  const tail = truncateTail(source, {
    maxBytes: Math.floor(maxBytes * tailRatio),
    maxLines: Math.floor(maxLines * tailRatio)
  })
  const shownLines = head.outputLines + tail.outputLines
  const omittedLines = Math.max(0, totalLines - shownLines)
  const parts: string[] = []
  if (head.content.length > 0) parts.push(head.content)
  if (omittedLines > 0) parts.push(`[已省略中间 ${omittedLines} 行]`)
  if (tail.content.length > 0) parts.push(tail.content)
  parts.push(`[输出已截断: 共 ${totalLines} 行 / ${totalBytes} 字节。上下文保留 ${shownLines} 行]`)
  return parts.join('\n')
}

export class OutputSink {
  private readonly maxContextBytes: number
  private readonly maxContextLines: number
  private readonly maxLineLength: number
  private readonly preserveTail: boolean
  private readonly availableArchiveTools?: readonly ArchiveReaderToolName[]
  private readonly artifactStore: ArtifactStore
  private readonly sessionId: string
  private readonly toolName: string

  constructor(options: OutputSinkOptions) {
    this.maxContextBytes = options.maxContextBytes ?? DEFAULT_MAX_CONTEXT_BYTES
    this.maxContextLines = options.maxContextLines ?? DEFAULT_MAX_CONTEXT_LINES
    this.maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH
    this.preserveTail = options.preserveTail ?? false
    this.availableArchiveTools = options.availableArchiveTools
    this.artifactStore = options.artifactStore
    this.sessionId = options.sessionId
    this.toolName = options.toolName
  }

  /**
   * 对大段文本做统一控量：未超字节/行数/单行上限原样返回；
   * 超限写完整原文到 artifact，上下文保留 head + tail + 可用续读指针。
   */
  async finalize(text: string): Promise<SinkResult> {
    const totalBytes = Buffer.byteLength(text, 'utf8')
    const totalLines = countTextLines(text)
    const clamped = clampOverlongLines(text, this.maxLineLength)

    if (
      totalBytes <= this.maxContextBytes &&
      totalLines <= this.maxContextLines &&
      clamped.clampedCount === 0
    ) {
      return {
        contextText: text,
        truncationNotice: '',
        truncationMeta: {
          totalBytes,
          totalLines,
          shownLines: totalLines,
          truncated: false
        }
      }
    }

    const artifact = await this.artifactStore.write(this.sessionId, text, {
      toolName: this.toolName,
      truncated: true
    })

    const headRatio = this.preserveTail ? ERROR_HEAD_RATIO : NORMAL_HEAD_RATIO
    const tailRatio = this.preserveTail ? ERROR_TAIL_RATIO : NORMAL_TAIL_RATIO
    const previewSource = clamped.text

    let headContent = ''
    let tailContent = ''
    let shownLines = 0
    let nextOffset = 1

    if (
      clamped.clampedCount > 0 &&
      Buffer.byteLength(previewSource, 'utf8') <= this.maxContextBytes &&
      countTextLines(previewSource) <= this.maxContextLines
    ) {
      headContent = previewSource
      shownLines = totalLines
      nextOffset = 1
    } else {
      const head = truncateHead(previewSource, {
        maxBytes: Math.floor(this.maxContextBytes * headRatio),
        maxLines: Math.floor(this.maxContextLines * headRatio)
      })
      const tail = truncateTail(previewSource, {
        maxBytes: Math.floor(this.maxContextBytes * tailRatio),
        maxLines: Math.floor(this.maxContextLines * tailRatio)
      })
      headContent = head.content
      tailContent = tail.content
      shownLines = head.outputLines + tail.outputLines
      nextOffset = head.outputLines + 1
    }

    const notice = OutputSink.formatNotice({
      totalLines,
      totalBytes,
      shownLines,
      artifactId: artifact.id,
      sha256: sha256Hex(text),
      nextOffset,
      availableArchiveTools: this.availableArchiveTools
    })

    // 头尾之间标注省略行数；纯字节/单行超限可能一行未省，此时不出省略标记
    const omittedLines = totalLines - shownLines
    const parts: string[] = []
    if (headContent.length > 0) parts.push(headContent)
    if (omittedLines > 0) parts.push(`[已省略中间 ${omittedLines} 行]`)
    if (tailContent.length > 0) parts.push(tailContent)
    parts.push(notice)
    const contextText = parts.join('\n')

    return {
      contextText,
      artifactId: artifact.id,
      truncationNotice: notice,
      truncationMeta: {
        totalBytes,
        totalLines,
        shownLines,
        truncated: true
      }
    }
  }

  /** 生成统一的 artifact 截断提示（bash / grep / read 复用，只提示当前可用归档工具） */
  static formatNotice(params: {
    totalLines: number
    totalBytes: number
    shownLines: number
    artifactId: string
    sha256: string
    nextOffset: number
    availableArchiveTools?: readonly ArchiveReaderToolName[]
  }): string {
    const ref = buildArtifactRef(params.artifactId, params.sha256, params.totalBytes)
    const tools = params.availableArchiveTools ?? ['read']
    const hasRead = tools.includes('read')
    const hasArchiveRead = tools.includes('archive_read')

    const lines = [
      `[输出已截断: 共 ${params.totalLines} 行 / ${params.totalBytes} 字节。上下文保留 ${params.shownLines} 行。`,
      `完整输出: ${ref}`
    ]
    if (hasRead && hasArchiveRead) {
      lines.push(
        `续读: read path="${ref}" offset=${params.nextOffset} limit=500 或 archive_read ref="${ref}" operation="read" offset=${params.nextOffset} limit=500]`
      )
    } else if (hasRead) {
      lines.push(`续读: read path="${ref}" offset=${params.nextOffset} limit=500]`)
    } else if (hasArchiveRead) {
      lines.push(
        `续读: archive_read ref="${ref}" operation="read" offset=${params.nextOffset} limit=500]`
      )
    } else {
      lines[lines.length - 1] = `${lines[lines.length - 1]}]`
    }
    return lines.join('\n')
  }
}
