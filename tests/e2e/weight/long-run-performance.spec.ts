import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { CDPSession } from '@playwright/test'
import { expect, test, type NovaHarness } from '../fixtures/nova'
import {
  WORKSPACE_DELETE_SESSION,
  WORKSPACE_SET_MODE,
  WORKSPACE_SET_PERMISSION_MODE
} from '../../../src/shared/ipc/channels'

test.use({ recordTrace: false })

interface ProcessBucket {
  count: number
  privateMiB: number
  workingSetMiB: number
}

interface MemorySnapshot {
  label: string
  atMs: number
  processCount: number
  totalPrivateMiB: number
  totalWorkingSetMiB: number
  byType: Record<string, ProcessBucket>
  mainHeapUsedMiB: number
  mainRssMiB: number
  rendererJsHeapMiB: number
  rendererDomNodes: number
}

interface CdpPerfSnapshot {
  LayoutCount: number
  RecalcStyleCount: number
  LayoutDuration: number
  RecalcStyleDuration: number
  ScriptDuration: number
  TaskDuration: number
  JSHeapUsedSize: number
  Nodes: number
}

interface CdpPerfDelta {
  layoutCount: number
  recalcStyleCount: number
  layoutDurationMs: number
  recalcStyleDurationMs: number
  scriptDurationMs: number
  taskDurationMs: number
}

interface FrameStats {
  count: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  over16_7ms: number
  over33ms: number
  over50ms: number
}

interface LongTaskStats {
  count: number
  maxMs: number
  totalBlockingTimeMs: number
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function summarize(values: number[]): FrameStats {
  if (values.length === 0) {
    return {
      count: 0,
      avgMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      over16_7ms: 0,
      over33ms: 0,
      over50ms: 0
    }
  }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p: number): number =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!
  const sum = values.reduce((acc, v) => acc + v, 0)
  return {
    count: values.length,
    avgMs: round(sum / values.length),
    p50Ms: round(at(0.5)),
    p95Ms: round(at(0.95)),
    p99Ms: round(at(0.99)),
    maxMs: round(sorted[sorted.length - 1]!),
    over16_7ms: values.filter(v => v > 16.7).length,
    over33ms: values.filter(v => v > 33.4).length,
    over50ms: values.filter(v => v > 50).length
  }
}

async function readCdpPerf(cdp: CDPSession): Promise<CdpPerfSnapshot> {
  const res = await cdp.send('Performance.getMetrics')
  const map = new Map(res.metrics.map(m => [m.name, m.value]))
  return {
    LayoutCount: map.get('LayoutCount') ?? 0,
    RecalcStyleCount: map.get('RecalcStyleCount') ?? 0,
    LayoutDuration: map.get('LayoutDuration') ?? 0,
    RecalcStyleDuration: map.get('RecalcStyleDuration') ?? 0,
    ScriptDuration: map.get('ScriptDuration') ?? 0,
    TaskDuration: map.get('TaskDuration') ?? 0,
    JSHeapUsedSize: map.get('JSHeapUsedSize') ?? 0,
    Nodes: map.get('Nodes') ?? 0
  }
}

function diffCdpPerf(start: CdpPerfSnapshot, end: CdpPerfSnapshot): CdpPerfDelta {
  return {
    layoutCount: Math.max(0, Math.round(end.LayoutCount - start.LayoutCount)),
    recalcStyleCount: Math.max(0, Math.round(end.RecalcStyleCount - start.RecalcStyleCount)),
    layoutDurationMs: round(Math.max(0, (end.LayoutDuration - start.LayoutDuration) * 1000)),
    recalcStyleDurationMs: round(Math.max(0, (end.RecalcStyleDuration - start.RecalcStyleDuration) * 1000)),
    scriptDurationMs: round(Math.max(0, (end.ScriptDuration - start.ScriptDuration) * 1000)),
    taskDurationMs: round(Math.max(0, (end.TaskDuration - start.TaskDuration) * 1000))
  }
}

async function mainCpuMicros(nova: NovaHarness): Promise<number> {
  return nova.app.evaluate(() => {
    const usage = process.cpuUsage()
    return usage.user + usage.system
  })
}

async function sampleMemory(
  nova: NovaHarness,
  cdp: CDPSession,
  label: string,
  startedAt: number
): Promise<MemorySnapshot> {
  const [appMem, cdpPerf] = await Promise.all([
    nova.app.evaluate(({ app }) => {
      const rows = app.getAppMetrics()
      const byType: Record<string, { count: number; privateMiB: number; workingSetMiB: number }> = {}
      let totalPrivateMiB = 0
      let totalWorkingSetMiB = 0
      for (const row of rows) {
        const privateMiB = row.memory?.privateBytes != null ? row.memory.privateBytes / 1024 : 0
        const workingSetMiB = (row.memory?.workingSetSize ?? 0) / 1024
        totalPrivateMiB += privateMiB
        totalWorkingSetMiB += workingSetMiB
        const key = row.serviceName ? `${row.type}:${row.serviceName}` : row.type
        const bucket = byType[key] ?? { count: 0, privateMiB: 0, workingSetMiB: 0 }
        bucket.count += 1
        bucket.privateMiB += privateMiB
        bucket.workingSetMiB += workingSetMiB
        byType[key] = bucket
      }
      const mainMem = process.memoryUsage()
      return {
        processCount: rows.length,
        totalPrivateMiB,
        totalWorkingSetMiB,
        byType,
        mainHeapUsedMiB: mainMem.heapUsed / (1024 * 1024),
        mainRssMiB: mainMem.rss / (1024 * 1024)
      }
    }),
    readCdpPerf(cdp)
  ])

  const roundedByType: Record<string, ProcessBucket> = {}
  for (const [k, v] of Object.entries(appMem.byType)) {
    roundedByType[k] = {
      count: v.count,
      privateMiB: round(v.privateMiB),
      workingSetMiB: round(v.workingSetMiB)
    }
  }

  return {
    label,
    atMs: Math.round(Date.now() - startedAt),
    processCount: appMem.processCount,
    totalPrivateMiB: round(appMem.totalPrivateMiB),
    totalWorkingSetMiB: round(appMem.totalWorkingSetMiB),
    byType: roundedByType,
    mainHeapUsedMiB: round(appMem.mainHeapUsedMiB),
    mainRssMiB: round(appMem.mainRssMiB),
    rendererJsHeapMiB: round(cdpPerf.JSHeapUsedSize / (1024 * 1024)),
    rendererDomNodes: Math.round(cdpPerf.Nodes)
  }
}

function splitChunks(text: string, chunkSize: number): string[] {
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize))
  }
  return chunks
}

function buildCodeFileContent(turnIndex: number): string {
  const lines: string[] = [
    `// Generated module for turn ${turnIndex}`,
    `export interface WorkerMetrics${turnIndex} {`,
    '  readonly id: string',
    '  readonly latencyMs: number',
    '  readonly allocatedBytes: number',
    '}',
    ''
  ]
  for (let i = 0; i < 40; i++) {
    lines.push(
      `export function computeStep_${turnIndex}_${i}(input: number, scale = ${i + 1}): number {`,
      `  const base = (input * scale + ${turnIndex * 7 + i}) % 9973`,
      `  return base > 5000 ? base - 2500 : base + 125`,
      '}'
    )
  }
  return lines.join('\n') + '\n'
}

function buildAssistantMarkdown(turnIndex: number): string {
  const codeLines = Array.from({ length: 28 }, (_, i) =>
    `  const step${i} = pipeline.stage(${turnIndex}, ${i}, { cache: true, budgetMs: 16 })`
  ).join('\n')
  return [
    `### 第 ${turnIndex} 轮改动与分析`,
    `已完成 \`src/module-${turnIndex}.ts\` 写入并校验了工作区读取结果。以下列出关键路径实现与边界说明：`,
    '```ts',
    `export function executeTurnPipeline${turnIndex}(pipeline: Pipeline): number {`,
    codeLines,
    '  return step27.score',
    '}',
    '```',
    `- 状态归属清晰：每轮结果按序号提交，不留重复副本。`,
    `- 校验要点：确保长任务下帧间隔保持在 16.7 ms 预算内，内存随会话收敛。`
  ].join('\n\n')
}

function buildReasoningText(turnIndex: number): string {
  return [
    `分析第 ${turnIndex} 轮任务要求：需要先写入目标模块，再连续两次只读核对文件内容。`,
    '**增量更新****依赖边界检查**',
    `确认第 ${turnIndex} 轮的模块导出、错误处理与长会话内存约束，避免重复状态扩散。`.repeat(4)
  ].join('\n')
}

async function installPageTelemetry(nova: NovaHarness): Promise<void> {
  await nova.page.evaluate(() => {
    const win = window as typeof window & {
      __novaBench?: {
        rafActive: boolean
        rafGaps: number[]
        longTasks: number[]
        startRaf: () => void
        stopRaf: () => { rafGaps: number[]; longTasks: number[] }
        resetLongTasks: () => void
      }
    }
    if (win.__novaBench) return
    const state = {
      rafActive: false,
      rafGaps: [] as number[],
      longTasks: [] as number[],
      rafId: 0,
      lastTs: 0
    }
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          state.longTasks.push(entry.duration)
        }
      })
      obs.observe({ type: 'longtask', buffered: true })
    } catch {
      // ignore if unsupported
    }
    const tick = (ts: number) => {
      if (!state.rafActive) return
      if (state.lastTs > 0) {
        state.rafGaps.push(ts - state.lastTs)
      }
      state.lastTs = ts
      state.rafId = requestAnimationFrame(tick)
    }
    win.__novaBench = {
      get rafActive() { return state.rafActive },
      set rafActive(v: boolean) { state.rafActive = v },
      get rafGaps() { return state.rafGaps },
      get longTasks() { return state.longTasks },
      startRaf() {
        state.rafGaps = []
        state.longTasks = []
        state.lastTs = 0
        state.rafActive = true
        state.rafId = requestAnimationFrame(tick)
      },
      stopRaf() {
        state.rafActive = false
        if (state.rafId) cancelAnimationFrame(state.rafId)
        state.rafId = 0
        const result = {
          rafGaps: state.rafGaps.slice(),
          longTasks: state.longTasks.slice()
        }
        state.rafGaps = []
        state.longTasks = []
        return result
      },
      resetLongTasks() {
        state.longTasks = []
      }
    }
  })
}

async function startPageTelemetry(nova: NovaHarness): Promise<void> {
  await nova.page.evaluate(() => {
    (window as typeof window & { __novaBench?: { startRaf: () => void } }).__novaBench?.startRaf()
  })
}

async function stopPageTelemetry(nova: NovaHarness): Promise<{ frames: FrameStats; longTasks: LongTaskStats }> {
  const raw = await nova.page.evaluate(() => {
    const bench = (window as typeof window & {
      __novaBench?: { stopRaf: () => { rafGaps: number[]; longTasks: number[] } }
    }).__novaBench
    return bench ? bench.stopRaf() : { rafGaps: [], longTasks: [] }
  })
  const tbt = raw.longTasks.reduce((sum, d) => sum + Math.max(0, d - 50), 0)
  return {
    frames: summarize(raw.rafGaps),
    longTasks: {
      count: raw.longTasks.length,
      maxMs: raw.longTasks.length > 0 ? round(Math.max(...raw.longTasks)) : 0,
      totalBlockingTimeMs: round(tbt)
    }
  }
}

async function measureIdleWindow(
  nova: NovaHarness,
  cdp: CDPSession,
  durationMs: number
): Promise<{
  mainCpuPercent: number
  cdp: CdpPerfDelta
  frames: FrameStats
  longTasks: LongTaskStats
}> {
  const cpu0 = await mainCpuMicros(nova)
  const cdp0 = await readCdpPerf(cdp)
  const t0 = Date.now()
  await startPageTelemetry(nova)
  await delay(durationMs)
  const tel = await stopPageTelemetry(nova)
  const elapsedMs = Math.max(1, Date.now() - t0)
  const cdp1 = await readCdpPerf(cdp)
  const cpu1 = await mainCpuMicros(nova)
  return {
    mainCpuPercent: round(((cpu1 - cpu0) / (elapsedMs * 1000)) * 100, 3),
    cdp: diffCdpPerf(cdp0, cdp1),
    frames: tel.frames,
    longTasks: tel.longTasks
  }
}

test('长任务流畅度、内存占用与多会话回收综合基准', async ({ nova }, testInfo) => {
  test.setTimeout(300_000)
  const startedAt = Date.now()
  const cdp = await nova.page.context().newCDPSession(nova.page)
  await cdp.send('Performance.enable')
  await installPageTelemetry(nova)

  const workspace = await nova.getWorkspace()
  const primarySessionId = workspace.currentSessionId
  expect(primarySessionId).toBeTruthy()
  await nova.invoke(WORKSPACE_SET_PERMISSION_MODE, {
    sessionId: primarySessionId!,
    permissionMode: 'full_access'
  })

  // Phase 1: Idle footprint in Dev mode vs Pilot mode (BorderBeam active)
  await delay(500)
  const memInitial = await sampleMemory(nova, cdp, 'initial_dev_idle', startedAt)
  const idleDev = await measureIdleWindow(nova, cdp, 2_500)

  await nova.invoke(WORKSPACE_SET_MODE, { sessionId: primarySessionId!, mode: 'pilot' })
  await delay(400)
  const memPilotIdle = await sampleMemory(nova, cdp, 'pilot_idle_border_beam', startedAt)
  const idlePilot = await measureIdleWindow(nova, cdp, 2_500)

  await nova.invoke(WORKSPACE_SET_MODE, { sessionId: primarySessionId!, mode: 'default' })
  await delay(300)

  // Phase 2: 20-turn tool-heavy long task with streamed write + 2x read + streamed markdown/code + thinking
  const TURN_COUNT = 20
  const memoryCurve: MemorySnapshot[] = [await sampleMemory(nova, cdp, 'turn_0', startedAt)]
  const turnStats: Array<{
    turn: number
    wallMs: number
    frames: FrameStats
    longTasks: LongTaskStats
    cdp: CdpPerfDelta
  }> = []
  const typingSamples: Array<{
    turn: number
    keystrokeLatenciesMs: FrameStats
    cdp: CdpPerfDelta
  }> = []

  const cdpRunStart = await readCdpPerf(cdp)
  const cpuRunStart = await mainCpuMicros(nova)
  const wallRunStart = Date.now()

  for (let turn = 1; turn <= TURN_COUNT; turn++) {
    const filePath = `src/module-${turn}.ts`
    const fileContent = buildCodeFileContent(turn)
    const writeArgs = { path: filePath, content: fileContent }
    const writeArgsJson = JSON.stringify(writeArgs)
    const argChunks = splitChunks(writeArgsJson, Math.max(80, Math.ceil(writeArgsJson.length / 20)))

    const markdown = buildAssistantMarkdown(turn)
    const isTypingTurn = turn === 10 || turn === 19
    const textChunks = splitChunks(markdown, isTypingTurn ? 22 : 45)
    const textDelayMs = isTypingTurn ? 12 : 4

    nova.provider.enqueue(
      {
        kind: 'tool',
        name: 'write',
        arguments: writeArgs,
        argumentChunks: argChunks,
        chunkDelayMs: 4,
        reasoning: buildReasoningText(turn),
        callId: `bench_write_${turn}`
      },
      {
        kind: 'tool',
        name: 'read',
        arguments: { path: filePath },
        callId: `bench_read_a_${turn}`
      },
      {
        kind: 'tool',
        name: 'read',
        arguments: { path: 'e2e-marker.txt' },
        callId: `bench_read_b_${turn}`
      },
      {
        kind: 'text',
        text: markdown,
        reasoning: buildReasoningText(turn),
        chunks: textChunks,
        chunkDelayMs: textDelayMs
      }
    )

    const turnCdp0 = await readCdpPerf(cdp)
    const turnT0 = Date.now()
    await startPageTelemetry(nova)
    await nova.sendPrompt(`执行第 ${turn} 轮代码更新与校验`)

    if (isTypingTurn) {
      // Wait briefly until streaming is actively underway, then type 15 keystrokes into composer
      await delay(260)
      const typeCdp0 = await readCdpPerf(cdp)
      const latencies: number[] = []
      const input = nova.page.getByLabel('消息输入')
      await input.click()
      for (let k = 0; k < 15; k++) {
        const ch = String.fromCharCode(97 + (k % 26))
        const t0 = performance.now()
        await nova.page.keyboard.type(ch)
        await nova.page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
        latencies.push(performance.now() - t0)
        await delay(10)
      }
      const typedText = (await input.textContent()) ?? ''
      expect(typedText.length).toBeGreaterThanOrEqual(15)
      const typeCdp1 = await readCdpPerf(cdp)
      // Clear draft so sendPrompt on next turn starts clean
      await nova.page.keyboard.press('Control+a')
      await nova.page.keyboard.press('Backspace')
      typingSamples.push({
        turn,
        keystrokeLatenciesMs: summarize(latencies),
        cdp: diffCdpPerf(typeCdp0, typeCdp1)
      })
    }

    await nova.waitUntilIdle()
    const tel = await stopPageTelemetry(nova)
    const turnCdp1 = await readCdpPerf(cdp)
    const turnWallMs = Date.now() - turnT0

    turnStats.push({
      turn,
      wallMs: turnWallMs,
      frames: tel.frames,
      longTasks: tel.longTasks,
      cdp: diffCdpPerf(turnCdp0, turnCdp1)
    })

    if (turn % 5 === 0) {
      memoryCurve.push(await sampleMemory(nova, cdp, `turn_${turn}`, startedAt))
    }
  }

  const cdpRunEnd = await readCdpPerf(cdp)
  const cpuRunEnd = await mainCpuMicros(nova)
  const wallRunMs = Math.max(1, Date.now() - wallRunStart)

  const earlyTurns = turnStats.slice(0, 4)
  const lateTurns = turnStats.slice(-4)
  const avg = (nums: number[]): number =>
    nums.length === 0 ? 0 : round(nums.reduce((a, b) => a + b, 0) / nums.length)

  // Phase 3: High-speed scroll fluency on completed 20-turn heavy session
  const scroller = nova.page.locator('.chat-messages')
  await expect(scroller).toBeVisible()
  const scrollCdp0 = await readCdpPerf(cdp)
  const scrollMeasurement = await scroller.evaluate(async (element) => {
    const frames: number[] = []
    const steps = 180
    const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
    let prev = performance.now()
    for (let i = 0; i < steps; i++) {
      // Sweep bottom -> top -> bottom
      const half = steps / 2
      const progress = i < half ? 1 - i / half : (i - half) / (steps - half - 1)
      element.scrollTop = progress * maxScroll
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      const now = performance.now()
      frames.push(now - prev)
      prev = now
    }
    return {
      frames,
      scrollHeight: element.scrollHeight,
      mountedMessageItems: element.querySelectorAll('.chat-msg-row').length,
      mountedDomNodes: element.querySelectorAll('*').length
    }
  })
  const scrollCdp1 = await readCdpPerf(cdp)
  const scrollStats = {
    scrollHeight: scrollMeasurement.scrollHeight,
    mountedMessageItems: scrollMeasurement.mountedMessageItems,
    mountedDomNodes: scrollMeasurement.mountedDomNodes,
    frames: summarize(scrollMeasurement.frames),
    cdp: diffCdpPerf(scrollCdp0, scrollCdp1)
  }

  // Phase 4: Multi-session switching & cleanup (5 additional heavy sessions -> 18 switches -> delete 5)
  const extraSessionIds: string[] = []
  for (let s = 1; s <= 5; s++) {
    const created = await nova.createSession('default')
    const sid = created.currentSessionId
    expect(sid).toBeTruthy()
    extraSessionIds.push(sid!)
    await nova.invoke(WORKSPACE_SET_PERMISSION_MODE, {
      sessionId: sid!,
      permissionMode: 'full_access'
    })
    const extraPath = `src/session-${s}.ts`
    nova.provider.enqueue(
      {
        kind: 'tool',
        name: 'write',
        arguments: { path: extraPath, content: buildCodeFileContent(100 + s) },
        callId: `multi_write_${s}`
      },
      { kind: 'text', text: buildAssistantMarkdown(100 + s) }
    )
    await nova.sendPrompt(`会话 ${s} 创建模块`)
    await nova.waitUntilIdle()
  }

  const allSessions = [primarySessionId!, ...extraSessionIds]
  const switchLatencies: number[] = []
  const switchCdp0 = await readCdpPerf(cdp)
  for (let roundIdx = 0; roundIdx < 3; roundIdx++) {
    for (const sid of allSessions) {
      const t0 = performance.now()
      await nova.selectSession(sid)
      await nova.page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
      switchLatencies.push(performance.now() - t0)
    }
  }
  const switchCdp1 = await readCdpPerf(cdp)
  const memMultiPeak = await sampleMemory(nova, cdp, 'multi_session_peak_6', startedAt)

  await nova.selectSession(primarySessionId!)
  for (const sid of extraSessionIds) {
    await nova.invoke(WORKSPACE_DELETE_SESSION, { sessionId: sid })
  }
  await delay(600)
  await cdp.send('HeapProfiler.enable')
  await cdp.send('HeapProfiler.collectGarbage')
  await delay(300)
  const memAfterDelete = await sampleMemory(nova, cdp, 'after_delete_5_sessions_gc', startedAt)
  await cdp.send('HeapProfiler.disable')

  const totalLongTasks = turnStats.reduce((sum, t) => sum + t.longTasks.count, 0)
  const totalTbtMs = round(turnStats.reduce((sum, t) => sum + t.longTasks.totalBlockingTimeMs, 0))
  const totalFramesOver16 = turnStats.reduce((sum, t) => sum + t.frames.over16_7ms, 0)
  const totalFramesOver50 = turnStats.reduce((sum, t) => sum + t.frames.over50ms, 0)
  const maxTurnFrameMs = round(Math.max(...turnStats.map(t => t.frames.maxMs)))

  const report = {
    schema: 1,
    capturedAt: new Date().toISOString(),
    runtime: 'production Electron + fake local model (recordTrace=false)',
    phases: {
      idle: {
        initialMemory: memInitial,
        devIdle2_5s: idleDev,
        pilotIdleMemory: memPilotIdle,
        pilotIdle2_5s: idlePilot
      },
      longRun20Turns: {
        turnCount: TURN_COUNT,
        totalWallMs: wallRunMs,
        mainCpuPercent: round(((cpuRunEnd - cpuRunStart) / (wallRunMs * 1000)) * 100, 2),
        totalLongTasks,
        totalBlockingTimeMs: totalTbtMs,
        totalFramesOver16_7ms: totalFramesOver16,
        totalFramesOver50ms: totalFramesOver50,
        maxFrameMs: maxTurnFrameMs,
        cdpTotal: diffCdpPerf(cdpRunStart, cdpRunEnd),
        earlyVsLate: {
          earlyAvgWallMs: avg(earlyTurns.map(t => t.wallMs)),
          lateAvgWallMs: avg(lateTurns.map(t => t.wallMs)),
          earlyAvgP95FrameMs: avg(earlyTurns.map(t => t.frames.p95Ms)),
          lateAvgP95FrameMs: avg(lateTurns.map(t => t.frames.p95Ms)),
          earlyAvgScriptMs: avg(earlyTurns.map(t => t.cdp.scriptDurationMs)),
          lateAvgScriptMs: avg(lateTurns.map(t => t.cdp.scriptDurationMs)),
          earlyAvgLayoutCount: avg(earlyTurns.map(t => t.cdp.layoutCount)),
          lateAvgLayoutCount: avg(lateTurns.map(t => t.cdp.layoutCount)),
          earlyAvgStyleCount: avg(earlyTurns.map(t => t.cdp.recalcStyleCount)),
          lateAvgStyleCount: avg(lateTurns.map(t => t.cdp.recalcStyleCount))
        },
        typingDuringStream: typingSamples,
        memoryCurve,
        memoryGrowthTurn0To20: {
          totalPrivateDeltaMiB: round(memoryCurve.at(-1)!.totalPrivateMiB - memoryCurve[0]!.totalPrivateMiB),
          tabPrivateDeltaMiB: round(
            (memoryCurve.at(-1)!.byType['Tab']?.privateMiB ?? 0) - (memoryCurve[0]!.byType['Tab']?.privateMiB ?? 0)
          ),
          browserPrivateDeltaMiB: round(
            (memoryCurve.at(-1)!.byType['Browser']?.privateMiB ?? 0) - (memoryCurve[0]!.byType['Browser']?.privateMiB ?? 0)
          ),
          rendererJsHeapDeltaMiB: round(memoryCurve.at(-1)!.rendererJsHeapMiB - memoryCurve[0]!.rendererJsHeapMiB),
          mainHeapDeltaMiB: round(memoryCurve.at(-1)!.mainHeapUsedMiB - memoryCurve[0]!.mainHeapUsedMiB),
          domNodesDelta: memoryCurve.at(-1)!.rendererDomNodes - memoryCurve[0]!.rendererDomNodes
        },
        turns: turnStats
      },
      scroll20Turns: scrollStats,
      multiSession: {
        switchLatenciesMs: summarize(switchLatencies),
        switchCdp: diffCdpPerf(switchCdp0, switchCdp1),
        peakMemory6Sessions: memMultiPeak,
        afterDelete5SessionsGc: memAfterDelete
      }
    }
  }

  console.log('LONG_RUN_PERF_SUMMARY', JSON.stringify({
    idleDevCpu: idleDev.mainCpuPercent,
    idlePilotCpu: idlePilot.mainCpuPercent,
    idlePilotRecalcStyle: idlePilot.cdp.recalcStyleCount,
    idlePilotScriptMs: idlePilot.cdp.scriptDurationMs,
    longRunWallMs: wallRunMs,
    longRunMainCpu: report.phases.longRun20Turns.mainCpuPercent,
    longRunLongTasks: totalLongTasks,
    longRunTbtMs: totalTbtMs,
    longRunFramesOver16: totalFramesOver16,
    longRunFramesOver50: totalFramesOver50,
    longRunMaxFrameMs: maxTurnFrameMs,
    earlyVsLate: report.phases.longRun20Turns.earlyVsLate,
    memGrowth0To20: report.phases.longRun20Turns.memoryGrowthTurn0To20,
    typingP95s: typingSamples.map(t => ({ turn: t.turn, p95: t.keystrokeLatenciesMs.p95Ms, max: t.keystrokeLatenciesMs.maxMs, layouts: t.cdp.layoutCount })),
    scrollP95Ms: scrollStats.frames.p95Ms,
    scrollMaxMs: scrollStats.frames.maxMs,
    scrollOver16: scrollStats.frames.over16_7ms,
    scrollLayouts: scrollStats.cdp.layoutCount,
    scrollStyles: scrollStats.cdp.recalcStyleCount,
    switchP95Ms: report.phases.multiSession.switchLatenciesMs.p95Ms,
    memInitialTotalMiB: memInitial.totalPrivateMiB,
    memTurn20TotalMiB: memoryCurve.at(-1)!.totalPrivateMiB,
    memPeak6TotalMiB: memMultiPeak.totalPrivateMiB,
    memAfterDeleteTotalMiB: memAfterDelete.totalPrivateMiB
  }, null, 2))

  await testInfo.attach('long-run-performance.json', {
    body: JSON.stringify(report, null, 2),
    contentType: 'application/json'
  })

  if (process.env.NOVA_LONGRUN_PERF_REPORT) {
    const target = path.resolve(process.env.NOVA_LONGRUN_PERF_REPORT)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, JSON.stringify(report, null, 2), 'utf8')
  }

  expect(nova.pageErrors).toEqual([])
  expect(scrollStats.mountedMessageItems).toBeGreaterThan(0)
})
