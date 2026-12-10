import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '../fixtures/nova'
import { createLearnSession, sendLearningPrompt, waitLearnTurnSettled } from '../learning/learningFlow'

function explanation(index: number): string {
  return [
    `第 ${index} 轮从 src/runtime/agent/AgentLoop.ts:64 开始，模型输出先进入消息流。`,
    `接下来 tools 目录执行工具，结果回到同一个循环${'，并保留同一会话上下文'.repeat(24)}`,
    '这一步用“接力”理解：模型决定下一棒，工具完成具体动作，再把结果交回来。',
    '```openui\nroot = Col([Stat("模型 → 工具", "消息接力"), Stat("AgentLoop", "模型 → 工具 → 结果")])\n```',
    '```openui\nroot = Col([Stat("1", "发送"), Stat("2", "工具"), Stat("3", "回传")])\n```',
    '接下来：想一想，如果工具结果丢失，下一轮还能依据什么继续？'
  ].join('\n\n')
}

test('长学习会话记录真实挂载节点与滚动帧耗时', async ({ nova }, testInfo) => {
  test.setTimeout(180_000)
  const sessionId = await createLearnSession(nova)
  for (let index = 0; index < 16; index++) {
    nova.provider.enqueue({ kind: 'text', text: explanation(index + 1) })
    await sendLearningPrompt(nova, `继续讲第 ${index + 1} 轮`)
    await waitLearnTurnSettled(nova, sessionId)
  }
  const stored = await nova.invoke('load-session-messages', { sessionId, limit: 100 })
  expect(stored.hasMore).toBe(false)
  const assistantMessages = stored.messages.filter(message => message.role === 'assistant')
  const inlineWidgets = assistantMessages.reduce((total, message) => {
    const serialized = typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
    return total + (serialized.match(/```openui/g) ?? []).length
  }, 0)
  expect(assistantMessages).toHaveLength(16)
  expect(inlineWidgets).toBe(32)
  expect(assistantMessages.map(message => message.content)).toEqual(
    Array.from({ length: 16 }, (_, index) => explanation(index + 1))
  )
  const scroller = nova.page.locator('.chat-messages')
  await expect(scroller).toBeVisible()
  const measurement = await scroller.evaluate(async element => {
    const frames: number[] = []
    let previous = performance.now()
    const steps = 120
    for (let index = 0; index < steps; index++) {
      const progress = index / (steps - 1)
      element.scrollTop = progress * Math.max(0, element.scrollHeight - element.clientHeight)
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      const now = performance.now()
      frames.push(now - previous)
      previous = now
    }
    const sorted = [...frames].sort((a, b) => a - b)
    return {
      scrollSteps: frames.length,
      mountedMessageItems: element.querySelectorAll('.chat-msg-row').length,
      mountedInlineWidgets: element.querySelectorAll('.inline-ui').length,
      mountedDomNodes: element.querySelectorAll('*').length,
      scrollHeight: element.scrollHeight,
      averageFrameMs: frames.reduce((sum, value) => sum + value, 0) / frames.length,
      p95FrameMs: sorted[Math.floor((sorted.length - 1) * 0.95)],
      maxFrameMs: sorted[sorted.length - 1],
      framesOver50Ms: frames.filter(value => value > 50).length
    }
  })
  const report = {
    schema: 1,
    capturedAt: new Date().toISOString(),
    runtime: 'production Electron + fake local model',
    assistantTurns: assistantMessages.length,
    inlineWidgets,
    ...measurement
  }
  await testInfo.attach('learning-performance.json', {
    body: JSON.stringify(report, null, 2),
    contentType: 'application/json'
  })
  if (process.env.NOVA_LEARNING_PERF_REPORT) {
    const target = path.resolve(process.env.NOVA_LEARNING_PERF_REPORT)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, JSON.stringify(report, null, 2), 'utf8')
  }
  expect(measurement.mountedMessageItems).toBeLessThan(32)
  expect(measurement.mountedMessageItems).toBeGreaterThan(0)
  expect(measurement.mountedInlineWidgets).toBeGreaterThan(0)
})
