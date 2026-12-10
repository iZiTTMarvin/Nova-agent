/**
 * TurnProcessTree 纯函数层：分区、摘要、过程时间线。
 */
import type { Mode } from '../../../shared/session/types'
import { isActivityToolBlock, isPersistentToolBlock, shouldRenderToolBlock } from './renderingPolicy'
import type {
  ExtendedToolCall,
  RendererMessageBlock,
  RendererToolBlock
} from '../../stores/types'

/** 回合阶段 */
export type TurnPhase = 'live' | 'completed'

type RendererThinkingBlock = Extract<RendererMessageBlock, { type: 'thinking' }>

/** 时间线最小单元：一个 block 或一次工具调用，按原始顺序排列。 */
type TimelineUnit =
  | { kind: 'block'; block: RendererMessageBlock; index: number }
  | { kind: 'tool'; block: RendererToolBlock }

/** 活动组内的一项：一段思考或一次普通工具调用。 */
export type ActivityItem =
  | { kind: 'block'; block: RendererThinkingBlock; index: number }
  | { kind: 'tool'; block: RendererToolBlock }

/**
 * 两段说话之间连续的思考与工具调用合成一个活动组，组头给整句摘要。
 * id 取首项身份，组内追加新项时不变；isLast 表示它是整条时间线的末段。
 */
export type ActivitySegment = {
  kind: 'activity'
  id: string
  items: ActivityItem[]
  isLast: boolean
}

/** 相邻的 task / batch_task 派发合成一组，单个派发也走同一渲染路径。 */
export type SubagentRosterSegment = {
  kind: 'subagents'
  id: string
  blocks: RendererToolBlock[]
}

export type ProcessSegment = TimelineUnit | ActivitySegment | SubagentRosterSegment

type TimelineDisplay = 'process' | 'persistent'
type TurnTimelineUnit = TimelineUnit & { display: TimelineDisplay }

export type TurnTimelineSegment = ProcessSegment & {
  display: TimelineDisplay
}

export interface TurnRenderModel {
  phase: TurnPhase
  hasProcess: boolean
  durationMs?: number
  timeline: TurnTimelineSegment[]
  /** completed 且无最终 text：折叠区外需展示占位文案（仅渲染层，不写入 blocks） */
  missingAnswer: boolean
}

/**
 * 最终答案边界：turn 内最后一段非空 text，且其后没有任何可见工具。
 * thinking、工具、plan 卡、过程性 text 一律属于工作过程；只有这段 text 外露。
 */
function findAnswerIndex(blocks: RendererMessageBlock[], mode: Mode): number {
  let lastVisibleToolIndex = -1
  let lastTextIndex = -1
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (block.type === 'tool') {
      if (shouldRenderToolBlock(mode, block.toolName)) lastVisibleToolIndex = i
      continue
    }
    if (block.type === 'text' && block.content.trim()) lastTextIndex = i
  }
  return lastTextIndex > lastVisibleToolIndex ? lastTextIndex : -1
}

/** 同一消息只投影最后一次成功/进行中的 save_plan；失败的 save_plan 不替换已有计划。 */
function findLastSavePlanIndex(blocks: RendererMessageBlock[]): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]
    if (block.type === 'tool' && block.toolName === 'save_plan' && block.status !== 'error') {
      return i
    }
  }
  return -1
}

interface MarkdownFence {
  marker: '`' | '~'
  length: number
}

function transitionMarkdownFence(
  line: string,
  current: MarkdownFence | null
): { fence: MarkdownFence | null; delimiter: boolean } {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (!match) return { fence: current, delimiter: false }

  const marker = match[1][0] as '`' | '~'
  const length = match[1].length
  const suffix = match[2]

  if (current) {
    const closes =
      marker === current.marker &&
      length >= current.length &&
      /^[\t ]*$/.test(suffix)
    return closes
      ? { fence: null, delimiter: true }
      : { fence: current, delimiter: false }
  }

  // CommonMark 不允许反引号围栏的 info string 再包含反引号。
  if (marker === '`' && suffix.includes('`')) {
    return { fence: null, delimiter: false }
  }
  return { fence: { marker, length }, delimiter: true }
}

/**
 * 将 provider reasoning 转成可交给 MarkdownRenderer 的展示文本。
 *
 * reasoning 原文仍由 runtime/session 完整保存；这里只修复展示协议。部分模型会把多个
 * 加粗摘要项无空白相邻输出为 `**A****B**`，CommonMark 会将中间星号视为普通字符。
 * 仅在普通 Markdown 文本中识别该边界；围栏代码和行内代码保持字节不变。
 */
export function normalizeThinkingForDisplay(thinking: string): string {
  if (!thinking.includes('****')) return thinking

  let fence: MarkdownFence | null = null
  let inlineCodeTicks = 0

  return thinking
    .split(/(\r?\n)/)
    .map(part => {
      if (part === '\n' || part === '\r\n') return part

      const transition = transitionMarkdownFence(part, fence)
      if (transition.delimiter) {
        fence = transition.fence
        inlineCodeTicks = 0
        return part
      }
      if (fence !== null) return part
      if (!part.includes('****') && !part.includes('`')) return part

      const segments: string[] = []
      let segStart = 0
      let strongOpen = false
      const len = part.length
      for (let i = 0; i < len;) {
        const ch = part.charCodeAt(i)
        if (ch === 96) {
          let runLength = 1
          while (i + runLength < len && part.charCodeAt(i + runLength) === 96) runLength += 1
          if (inlineCodeTicks === 0) inlineCodeTicks = runLength
          else if (inlineCodeTicks === runLength) inlineCodeTicks = 0
          i += runLength
          continue
        }

        if (ch === 42 && inlineCodeTicks === 0 && i + 1 < len && part.charCodeAt(i + 1) === 42) {
          if (
            strongOpen &&
            i + 4 < len &&
            part.charCodeAt(i + 2) === 42 &&
            part.charCodeAt(i + 3) === 42 &&
            i > 0 &&
            !/\s/.test(part[i - 1]) &&
            !/\s/.test(part[i + 4])
          ) {
            if (i > segStart) segments.push(part.slice(segStart, i))
            segments.push('**\n\n**')
            i += 4
            segStart = i
            continue
          }

          if (
            (i === 0 || part.charCodeAt(i - 1) !== 42) &&
            (i + 2 >= len || part.charCodeAt(i + 2) !== 42)
          ) {
            const previous = part[i - 1]
            const next = part[i + 2]
            if (!strongOpen && next !== undefined && !/\s/.test(next)) {
              strongOpen = true
            } else if (
              strongOpen &&
              previous !== undefined &&
              !/\s/.test(previous)
            ) {
              strongOpen = false
            }
            i += 2
            continue
          }
        }

        i += 1
      }
      if (segments.length === 0) return part
      if (segStart < len) segments.push(part.slice(segStart))
      return segments.join('')
    })
    .join('')
}

/**
 * 将 blocks 映射为按时间线排序的单元（每个 block / 每次工具调用一项，活动组在其后合成）。
 * 工具属于 process（可视化等回合产物除外）；answerIndex 处的 text 是 persistent；空 text 不产生渲染单元。
 *
 * cache 命中时按 block 引用前缀复用已产出的单元：流式 tick 只浅拷贝尾部，
 * 前缀单元引用保持稳定，下游 React.memo 不再级联失效。
 */
function buildTimelineUnits(
  blocks: RendererMessageBlock[],
  mode: Mode,
  cache?: TurnBuildCache
): TurnTimelineUnit[] {
  const answerIndex = findAnswerIndex(blocks, mode)
  const lastSavePlanIndex = findLastSavePlanIndex(blocks)

  const reused = reuseTimelinePrefix(blocks, mode, answerIndex, lastSavePlanIndex, cache)

  const timeline: TurnTimelineUnit[] = reused.timeline
  const segmentEndBlockIndex: number[] = reused.segmentEndBlockIndex

  for (let index = reused.resumeBlockIndex; index < blocks.length; index++) {
    const block = blocks[index]

    if (block.type === 'tool') {
      if (!shouldRenderToolBlock(mode, block.toolName)) continue
      if (block.toolName === 'save_plan' && index !== lastSavePlanIndex) continue
      timeline.push({ kind: 'tool', block, display: resolveToolDisplay(block) })
      segmentEndBlockIndex.push(index)
      continue
    }

    if (block.type === 'text' && !block.content.trim()) continue
    if (block.type === 'runtime_input' && block.inputKind !== 'user_steering' && block.inputKind !== 'subagent_notification') continue

    timeline.push({
      kind: 'block',
      block,
      index,
      display:
        index === answerIndex || block.type === 'runtime_input' || block.type === 'compaction'
          ? 'persistent'
          : 'process'
    })
    segmentEndBlockIndex.push(index)
  }

  if (cache) {
    cache.blocks = blocks
    cache.mode = mode
    cache.answerIndex = answerIndex
    cache.lastSavePlanIndex = lastSavePlanIndex
    cache.timeline = timeline
    cache.segmentEndBlockIndex = segmentEndBlockIndex
  }
  return timeline
}

/**
 * 计算可复用的 timeline 前缀。
 * 段可复用当且仅当：其输入 block 引用全部未变（位于公共引用前缀内）、
 * 且不接触上次构建的尾部（尾部 toolRun 会吞并新同族块、末块内容会继续增长）、
 * 且 answer / save_plan 的可见性判定未发生影响前缀的变化。
 * 任一条件不满足即整体全量重建（与无 cache 行为一致，仅损失性能不损失正确性）。
 */
function reuseTimelinePrefix(
  blocks: RendererMessageBlock[],
  mode: Mode,
  answerIndex: number,
  lastSavePlanIndex: number,
  cache?: TurnBuildCache
): { timeline: TurnTimelineUnit[]; segmentEndBlockIndex: number[]; resumeBlockIndex: number } {
  if (!cache || cache.mode !== mode || cache.timeline.length === 0) {
    return { timeline: [], segmentEndBlockIndex: [], resumeBlockIndex: 0 }
  }

  const oldBlocks = cache.blocks
  // 公共引用前缀：第一个引用不同的位置
  let shared = 0
  const limit = Math.min(oldBlocks.length, blocks.length)
  while (shared < limit && oldBlocks[shared] === blocks[shared]) shared++

  let reuseCount = 0
  while (
    reuseCount < cache.timeline.length - 1 &&
    cache.segmentEndBlockIndex[reuseCount] < shared &&
    cache.segmentEndBlockIndex[reuseCount] < oldBlocks.length - 1
  ) {
    reuseCount++
  }

  const reusedEnd = reuseCount > 0 ? cache.segmentEndBlockIndex[reuseCount - 1] : -1

  // answer 可见性：复用前缀内的 persistent 段资格只可能被尾部变化剥夺；
  // 前缀内新获得/失去 persistent 资格都要求该段 display 变化 → 放弃复用
  const oldAnswer = cache.answerIndex
  const answerSafe =
    oldAnswer === answerIndex ||
    (oldAnswer === -1 && answerIndex >= shared) ||
    (oldAnswer >= oldBlocks.length - 1 && answerIndex >= shared && oldAnswer > reusedEnd)
  // save_plan 只保留最后一个：判定变化时，无论旧 index 还是新 index 落在
  // 复用前缀内，该前缀段的可见性都会翻转 → 放弃复用
  const oldSavePlan = cache.lastSavePlanIndex
  const savePlanSafe = !(
    oldSavePlan !== lastSavePlanIndex &&
    (oldSavePlan <= reusedEnd || lastSavePlanIndex <= reusedEnd)
  )

  if (reuseCount === 0 || !answerSafe || !savePlanSafe) {
    return { timeline: [], segmentEndBlockIndex: [], resumeBlockIndex: 0 }
  }

  return {
    timeline: cache.timeline.slice(0, reuseCount),
    segmentEndBlockIndex: cache.segmentEndBlockIndex.slice(0, reuseCount),
    resumeBlockIndex: reusedEnd + 1
  }
}

/** 单元输出由其输入 block 引用完全决定；流式 tick 只改尾部，前缀单元可跨构建复用 */
export interface TurnBuildCache {
  blocks: RendererMessageBlock[]
  mode: Mode
  answerIndex: number
  lastSavePlanIndex: number
  timeline: TurnTimelineUnit[]
  /** 每个单元输入的 block 下标（与 timeline 一一对应） */
  segmentEndBlockIndex: number[]
  /** 上次输出的分组时间线，用于复用未变化的活动组 */
  segments?: TurnTimelineSegment[]
}

/** 工具段的展示位置只取决于其自身 block，前缀复用不受影响 */
function resolveToolDisplay(block: RendererToolBlock): TimelineDisplay {
  return isPersistentToolBlock(block) ? 'persistent' : 'process'
}

function activityItemOf(unit: TurnTimelineUnit): ActivityItem | null {
  if (unit.display !== 'process') return null
  if (unit.kind === 'tool') return isActivityToolBlock(unit.block) ? { kind: 'tool', block: unit.block } : null
  return unit.block.type === 'thinking' ? { kind: 'block', block: unit.block, index: unit.index } : null
}

function activityItemId(item: ActivityItem): string {
  return item.kind === 'tool' ? item.block.toolCallId : `thinking-${item.index}`
}

/**
 * 把相邻的思考与普通工具调用合成活动组；说话（text）、交互卡片与回合产物打断连续段。
 * 只有一项时保持原单元，避免为单行再套一层折叠。
 * previous 为上次构建结果：项引用与末段标记都未变的组直接复用旧对象，下游 memo 不失效。
 */
function groupActivities(
  units: TurnTimelineUnit[],
  previous?: TurnTimelineSegment[]
): TurnTimelineSegment[] {
  const previousById = new Map<string, ActivitySegment>()
  for (const segment of previous ?? []) {
    if (segment.kind === 'activity') previousById.set(segment.id, segment)
  }

  const segments: TurnTimelineSegment[] = []
  let run: TurnTimelineUnit[] = []
  let items: ActivityItem[] = []

  const flush = (isLast: boolean): void => {
    if (run.length === 1) segments.push(run[0])
    else if (run.length > 1) {
      const id = activityItemId(items[0])
      const prev = previousById.get(id)
      const reusable =
        prev !== undefined &&
        prev.isLast === isLast &&
        prev.items.length === items.length &&
        prev.items.every((item, i) => item.block === items[i].block)
      segments.push(
        reusable ? (prev as TurnTimelineSegment) : { kind: 'activity', id, items, isLast, display: 'process' }
      )
    }
    run = []
    items = []
  }

  for (const unit of units) {
    const item = activityItemOf(unit)
    if (item) {
      run.push(unit)
      items.push(item)
      continue
    }
    flush(false)
    segments.push(unit)
  }
  flush(true)
  return segments
}

function isSubagentSpawnSegment(
  segment: TurnTimelineSegment
): segment is Extract<TurnTimelineUnit, { kind: 'tool' }> {
  return (
    segment.kind === 'tool' &&
    segment.display === 'process' &&
    (segment.block.toolName === 'task' || segment.block.toolName === 'batch_task')
  )
}

/**
 * 把相邻的 task 与 batch_task 派发合成子代理汇总组（单个也生成，保持单一渲染路径）；
 * 思考、文字、task_followup/task_steer 及其他工具都会打断连续段。
 * 块引用均未变化时复用上次分组对象，保持下游 memo 稳定。
 */
function groupSubagentSpawns(
  segments: TurnTimelineSegment[],
  previous?: TurnTimelineSegment[]
): TurnTimelineSegment[] {
  const previousById = new Map<string, SubagentRosterSegment & { display: TimelineDisplay }>()
  for (const segment of previous ?? []) {
    if (segment.kind === 'subagents') previousById.set(segment.id, segment)
  }

  const result: TurnTimelineSegment[] = []
  let run: RendererToolBlock[] = []

  const flush = (): void => {
    if (run.length === 0) return
    const id = run[0].toolCallId
    const prev = previousById.get(id)
    const reusable =
      prev !== undefined &&
      prev.blocks.length === run.length &&
      prev.blocks.every((block, index) => block === run[index])
    result.push(
      reusable ? prev : { kind: 'subagents', id, blocks: run, display: 'process' }
    )
    run = []
  }

  for (const segment of segments) {
    if (isSubagentSpawnSegment(segment)) {
      run.push(segment.block)
      continue
    }
    flush()
    result.push(segment)
  }
  flush()
  return result
}

function resolveDurationMs(
  phase: TurnPhase,
  turnStartedAt?: number,
  turnEndedAt?: number
): number | undefined {
  // 折叠头只在轮次结束后渲染，live 期间不携带时长——否则每帧流式 tick
  // 都要为此重建整个 turnModel
  if (phase === 'live' || turnStartedAt === undefined) return undefined
  if (turnEndedAt !== undefined) return turnEndedAt - turnStartedAt
  return undefined
}

export function resolveTurnPhase(
  messageId: string,
  currentGeneratingMessageId: string | null,
  isGenerating: boolean
): TurnPhase {
  if (isGenerating && messageId === currentGeneratingMessageId) return 'live'
  return 'completed'
}

export function buildTurnRenderModel(
  input: {
    blocks: RendererMessageBlock[] | undefined
    toolCalls: ExtendedToolCall[] | undefined
    mode: Mode
    phase: TurnPhase
    turnStartedAt?: number
    turnEndedAt?: number
    /** 旧路径：无 blocks 时的 thinking 字符串 */
    thinking?: string
    /** 旧路径：无 blocks 时的 content 字符串 */
    content?: string
    /** blocks 路径的增量构建缓存；同一消息实例内跨调用复用（见 MessageItem） */
    cache?: TurnBuildCache
  }
): TurnRenderModel {
  const {
    blocks,
    toolCalls,
    mode,
    phase,
    turnStartedAt,
    turnEndedAt,
    thinking,
    content,
    cache
  } = input

  const durationMs = resolveDurationMs(phase, turnStartedAt, turnEndedAt)
  let units: TurnTimelineUnit[]

  if (blocks && blocks.length > 0) {
    units = buildTimelineUnits(blocks, mode, cache)
  } else {
    // 旧路径降级：toolCalls + content/thinking。语义与 blocks 路径一致：
    // thinking 与全部工具（含 askQuestion）属于过程，content 是最终答案。
    const thinkingBlock: RendererMessageBlock | null = thinking?.trim()
      ? { type: 'thinking', content: thinking }
      : null
    const answerBlock: RendererMessageBlock | null = content?.trim()
      ? { type: 'text', content }
      : null
    const toolUnits: TurnTimelineUnit[] = (toolCalls ?? [])
      .filter(tc => shouldRenderToolBlock(mode, tc.name))
      .map(tc => {
        const block: RendererToolBlock = {
          type: 'tool',
          toolCallId: tc.id,
          toolName: tc.name,
          arguments: tc.arguments,
          status: tc.status,
          result: tc.result,
          ...(tc.argumentsRaw !== undefined ? { argumentsRaw: tc.argumentsRaw } : {})
        }
        return { kind: 'tool' as const, block, display: resolveToolDisplay(block) }
      })
    units = [
      ...(thinkingBlock
        ? [{ kind: 'block' as const, block: thinkingBlock, index: -1, display: 'process' as const }]
        : []),
      ...toolUnits,
      ...(answerBlock
        ? [{ kind: 'block' as const, block: answerBlock, index: -1, display: 'persistent' as const }]
        : [])
    ]
  }

  const groupedActivities = groupActivities(units, cache?.segments)
  const timeline = groupSubagentSpawns(groupedActivities, cache?.segments)
  if (cache && blocks && blocks.length > 0) cache.segments = timeline

  const hasProcess = timeline.some(segment => segment.display === 'process')
  const hasAnswer = timeline.some(
    segment => segment.display === 'persistent' && !(segment.kind === 'block' && segment.block.type === 'compaction')
  )

  return {
    phase,
    hasProcess,
    durationMs,
    timeline,
    missingAnswer: phase === 'completed' && hasProcess && !hasAnswer
  }
}
