/**
 * 行级 diff 计算模块
 *
 * 基于前后缀裁剪 + Myers O((N+M)·D) 差分算法（超大编辑距离回退有界 LCS / 整块替换）比较两段文本，
 * 生成 DiffEntry 列表，供前端 DiffViewer 渲染。
 */
import type { DiffEntry, DiffHunk } from './types'

/** 行变更标记 */
type Op = 'equal' | 'add' | 'remove'

/** 内部差异行 */
interface DiffLine {
  op: Op
  text: string
}

/** hunk 输出中上下文行数 */
const CONTEXT = 3

/** Myers 算法允许的最大编辑距离；超过后退回有界矩阵或整块替换，防止大文件 OOM */
const MAX_MYERS_EDIT_DISTANCE = 2000
/** 回退 LCS 矩阵允许的最大单元数（Int32Array 约 16 MiB 上限） */
const MAX_LCS_MATRIX_CELLS = 4_000_000

/**
 * Myers O((N+M)·D) 最小编辑脚本算法：常见局部修改只需极少步骤和内存，
 * 超出编辑距离上限返回 null 交由上层回退处理。
 */
function myersDiff(a: string[], b: string[]): DiffLine[] | null {
  const n = a.length
  const m = b.length
  const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE)
  const offset = maxD
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []

  let foundD = -1
  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1]
      } else {
        x = v[offset + k - 1] + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        foundD = d
        break
      }
    }
    if (foundD !== -1) break
  }

  if (foundD === -1) return null

  const reversed: DiffLine[] = []
  let x = n
  let y = m
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d]!
    const k = x - y
    const prevK =
      k === -d || (k !== d && prev[offset + k - 1] < prev[offset + k + 1])
        ? k + 1
        : k - 1
    const prevX = prev[offset + prevK]
    const prevY = prevX - prevK

    while (x > prevX && y > prevY) {
      x--
      y--
      reversed.push({ op: 'equal', text: a[x] })
    }
    if (x === prevX) {
      y--
      reversed.push({ op: 'add', text: b[y] })
    } else {
      x--
      reversed.push({ op: 'remove', text: a[x] })
    }
  }
  while (x > 0 && y > 0) {
    x--
    y--
    reversed.push({ op: 'equal', text: a[x] })
  }
  reversed.reverse()
  return reversed
}

/** 紧凑一维 Int32Array LCS 回退（仅在单元格数不超上限时使用） */
function boundedLcsDiff(a: string[], b: string[]): DiffLine[] {
  const m = a.length
  const n = b.length
  if (m * n > MAX_LCS_MATRIX_CELLS) {
    const fallback: DiffLine[] = []
    for (let i = 0; i < m; i++) fallback.push({ op: 'remove', text: a[i] })
    for (let j = 0; j < n; j++) fallback.push({ op: 'add', text: b[j] })
    return fallback
  }

  const stride = n + 1
  const dp = new Int32Array((m + 1) * stride)
  for (let i = 1; i <= m; i++) {
    const rowOff = i * stride
    const prevOff = rowOff - stride
    const ai = a[i - 1]
    for (let j = 1; j <= n; j++) {
      dp[rowOff + j] = ai === b[j - 1]
        ? dp[prevOff + j - 1] + 1
        : Math.max(dp[prevOff + j], dp[rowOff + j - 1])
    }
  }

  const result: DiffLine[] = []
  let i = m
  let j = n
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      result.push({ op: 'equal', text: a[i - 1] })
      i--
      j--
    } else if (j > 0 && (i === 0 || dp[i * stride + (j - 1)] >= dp[(i - 1) * stride + j])) {
      result.push({ op: 'add', text: b[j - 1] })
      j--
    } else {
      result.push({ op: 'remove', text: a[i - 1] })
      i--
    }
  }
  result.reverse()
  return result
}

/**
 * 剥离首尾公共行后执行 Myers diff，极大降低大文件局部修改的耗时与堆分配。
 */
function diffLines(oldText: string[], newText: string[]): DiffLine[] {
  let prefix = 0
  const minLen = Math.min(oldText.length, newText.length)
  while (prefix < minLen && oldText[prefix] === newText[prefix]) {
    prefix++
  }

  let suffix = 0
  const maxSuffix = minLen - prefix
  while (
    suffix < maxSuffix &&
    oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  ) {
    suffix++
  }

  const oldMid = oldText.slice(prefix, oldText.length - suffix)
  const newMid = newText.slice(prefix, newText.length - suffix)

  if (oldMid.length === 0 && newMid.length === 0) {
    return oldText.map(text => ({ op: 'equal' as const, text }))
  }

  let midLines: DiffLine[]
  if (oldMid.length === 0) {
    midLines = newMid.map(text => ({ op: 'add' as const, text }))
  } else if (newMid.length === 0) {
    midLines = oldMid.map(text => ({ op: 'remove' as const, text }))
  } else {
    midLines = myersDiff(oldMid, newMid) ?? boundedLcsDiff(oldMid, newMid)
  }

  const result: DiffLine[] = new Array(prefix + midLines.length + suffix)
  let out = 0
  for (let i = 0; i < prefix; i++) result[out++] = { op: 'equal', text: oldText[i] }
  for (let i = 0; i < midLines.length; i++) result[out++] = midLines[i]
  const suffixStart = oldText.length - suffix
  for (let i = 0; i < suffix; i++) result[out++] = { op: 'equal', text: oldText[suffixStart + i] }
  return result
}

/**
 * 将差异行序列按 unified diff 格式分割成 hunk
 */
function toHunks(lines: DiffLine[]): DiffHunk[] {
  if (lines.length === 0) return []

  // 找出所有包含变更的区域
  const changeIdx: number[] = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].op !== 'equal') changeIdx.push(i)
  }
  if (changeIdx.length === 0) return []

  // 合并相近的变更区域（上下文行数内的合并为一个 hunk）
  const ranges: Array<[number, number]> = []
  for (const idx of changeIdx) {
    const lo = Math.max(0, idx - CONTEXT)
    const hi = Math.min(lines.length - 1, idx + CONTEXT)
    if (ranges.length > 0 && lo <= ranges[ranges.length - 1][1] + 1) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], hi)
    } else {
      ranges.push([lo, hi])
    }
  }

  let cursor = 0
  let curOldLine = 1
  let curNewLine = 1

  return ranges.map(([start, end]) => {
    while (cursor < start) {
      const op = lines[cursor].op
      if (op === 'equal') { curOldLine++; curNewLine++ }
      else if (op === 'remove') { curOldLine++ }
      else { curNewLine++ }
      cursor++
    }

    const oldLine = curOldLine
    const newLine = curNewLine
    let oldCount = 0
    let newCount = 0

    const contentParts: string[] = new Array(end - start + 1)
    let p = 0
    while (cursor <= end) {
      const ln = lines[cursor]
      if (ln.op === 'equal') {
        contentParts[p++] = ' ' + ln.text
        oldCount++
        newCount++
        curOldLine++
        curNewLine++
      } else if (ln.op === 'remove') {
        contentParts[p++] = '-' + ln.text
        oldCount++
        curOldLine++
      } else {
        contentParts[p++] = '+' + ln.text
        newCount++
        curNewLine++
      }
      cursor++
    }

    return {
      oldStart: oldLine,
      oldLines: oldCount,
      newStart: newLine,
      newLines: newCount,
      content: contentParts.join('\n')
    }
  })
}

/**
 * 比较两段文本，生成单个文件的 DiffEntry
 */
export function computeFileDiff(
  filePath: string,
  oldContent: string,
  newContent: string,
  status: 'added' | 'modified' | 'deleted'
): DiffEntry {
  if (status === 'added') {
    const lines = newContent.split('\n')
    return {
      filePath,
      status: 'added',
      // 纯文本比较不持有工作区字节，摘要由 checkpoint 侧覆盖填入
      currentDigest: undefined,
      hunks: [{
        oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length,
        content: lines.map(l => '+' + l).join('\n')
      }]
    }
  }

  if (status === 'deleted') {
    const lines = oldContent.split('\n')
    return {
      filePath,
      status: 'deleted',
      currentDigest: undefined,
      hunks: [{
        oldStart: 1, oldLines: lines.length, newStart: 0, newLines: 0,
        content: lines.map(l => '-' + l).join('\n')
      }]
    }
  }

  const oldLines = oldContent.split('\n')
  const newLines = newContent.split('\n')
  const dLines = diffLines(oldLines, newLines)
  return {
    filePath,
    status: 'modified',
    currentDigest: undefined,
    hunks: toHunks(dLines)
  }
}

/**
 * 统计单文件 diff 的增删行数。
 * 与 renderer FileChangeStats 同一口径：'+/'-' 前缀行计数。
 */
export function countEntryChanges(entry: DiffEntry): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0

  for (const hunk of entry.hunks) {
    const content = hunk.content
    if (!content) continue
    let pos = 0
    const len = content.length
    while (pos <= len) {
      const code = content.charCodeAt(pos)
      if (code === 43) additions++
      else if (code === 45) deletions++
      const next = content.indexOf('\n', pos)
      if (next === -1) break
      pos = next + 1
    }
  }

  return { additions, deletions }
}
