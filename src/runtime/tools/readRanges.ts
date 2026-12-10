/**
 * 文件已读行区间管理：合并、覆盖校验、字符偏移转行区间，以及多点编辑后的行号重算。
 * 所有行号均为 1-indexed 闭区间 [startLine, endLine]。
 */

export interface LineRange {
  readonly startLine: number
  readonly endLine: number
}

export interface LineRebaseEdit {
  readonly startOffset: number
  readonly actualOldText: string
  readonly actualNewText: string
}

/** 合并重叠或相邻的 1-indexed 闭区间 */
export function mergeLineRanges(ranges: readonly LineRange[]): LineRange[] {
  const valid = ranges
    .filter(r => Number.isInteger(r.startLine) && Number.isInteger(r.endLine) && r.startLine >= 1 && r.endLine >= r.startLine)
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)
  if (valid.length === 0) return []

  const merged: LineRange[] = [valid[0]!]
  for (let i = 1; i < valid.length; i++) {
    const curr = valid[i]!
    const prev = merged[merged.length - 1]!
    if (curr.startLine <= prev.endLine + 1) {
      merged[merged.length - 1] = {
        startLine: prev.startLine,
        endLine: Math.max(prev.endLine, curr.endLine)
      }
    } else {
      merged.push(curr)
    }
  }
  return merged
}

/** 从离散的 1-indexed 行号列表压缩为连续闭区间 */
export function lineNumbersToRanges(lineNumbers: readonly number[]): LineRange[] {
  if (lineNumbers.length === 0) return []
  const sorted = [...lineNumbers].filter(n => Number.isInteger(n) && n >= 1).sort((a, b) => a - b)
  if (sorted.length === 0) return []
  const out: LineRange[] = []
  let start = sorted[0]!
  let end = start
  for (let i = 1; i < sorted.length; i++) {
    const n = sorted[i]!
    if (n <= end + 1) {
      end = Math.max(end, n)
    } else {
      out.push({ startLine: start, endLine: end })
      start = n
      end = n
    }
  }
  out.push({ startLine: start, endLine: end })
  return out
}

/** 判断目标行区间 [startLine, endLine] 是否完整落在已读区间内 */
export function isLineSpanCovered(
  ranges: readonly LineRange[],
  startLine: number,
  endLine: number
): boolean {
  if (startLine < 1 || endLine < startLine) return false
  const merged = mergeLineRanges(ranges)
  return merged.some(r => r.startLine <= startLine && r.endLine >= endLine)
}

function countNewlinesInSlice(text: string, from: number, to: number): number {
  let count = 0
  const limit = Math.min(text.length, to)
  for (let i = Math.max(0, from); i < limit; i++) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
}

/** 将 LF 规范化文本上的字符偏移区间转为 1-indexed 闭行区间 */
export function offsetSpanToLineRange(
  text: string,
  startOffset: number,
  length: number
): LineRange {
  const clampedStart = Math.max(0, Math.min(startOffset, text.length))
  const startLine = 1 + countNewlinesInSlice(text, 0, clampedStart)
  if (length <= 0) {
    return { startLine, endLine: startLine }
  }
  // 以最后一个被替换字符为准；若片段末尾恰好以 '\n' 结束，不把下一行算入受影响行
  const lastIndex = Math.max(clampedStart, Math.min(text.length - 1, clampedStart + length - 1))
  const extraNewlines = countNewlinesInSlice(text, clampedStart, lastIndex)
  return { startLine, endLine: startLine + extraNewlines }
}

/**
 * 批量编辑成功落盘后，按每处编辑的行数增减重算原有已读行区间，
 * 使同一文件的其他已读区间可继续编辑，而未读区间保持未读。
 */
export function rebaseReadRanges(
  ranges: readonly LineRange[],
  originalText: string,
  edits: readonly LineRebaseEdit[]
): LineRange[] {
  const merged = mergeLineRanges(ranges)
  if (merged.length === 0 || edits.length === 0) return merged

  const mappedEdits = [...edits]
    .sort((a, b) => a.startOffset - b.startOffset)
    .map(edit => {
      const span = offsetSpanToLineRange(originalText, edit.startOffset, edit.actualOldText.length)
      const oldNewlines = countNewlinesInSlice(edit.actualOldText, 0, edit.actualOldText.length)
      const newNewlines = countNewlinesInSlice(edit.actualNewText, 0, edit.actualNewText.length)
      return {
        startLine: span.startLine,
        endLine: span.endLine,
        delta: newNewlines - oldNewlines
      }
    })

  const nextRanges: LineRange[] = []
  for (const range of merged) {
    let startDelta = 0
    let endDelta = 0
    for (const edit of mappedEdits) {
      if (edit.endLine < range.startLine) {
        startDelta += edit.delta
        endDelta += edit.delta
      } else if (edit.startLine <= range.endLine) {
        if (edit.startLine < range.startLine) {
          startDelta += edit.delta
        }
        endDelta += edit.delta
      }
    }
    const nextStart = Math.max(1, range.startLine + startDelta)
    const nextEnd = Math.max(nextStart, range.endLine + endDelta)
    nextRanges.push({ startLine: nextStart, endLine: nextEnd })
  }

  return mergeLineRanges(nextRanges)
}
