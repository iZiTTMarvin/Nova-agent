/**
 * tool_delivery 事件时序：提交时不发事件、原文投递；首次投影归档时发一次 archive 事件。
 * 保护契约：最新一步工具结果全文进下一次请求（不归档、不发事件），
 * 归档只发生一次且事件只发一次，权威上下文永远保留全文。
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AgentLoop } from '../../../../src/runtime/agent/AgentLoop'
import { EventBus } from '../../../../src/runtime/agent/EventBus'
import { MockModelClient } from '../../../../src/test-support/builders/MockModelClient'
import { agentRoute } from '../../../../src/runtime/agent/turn'
import { PermissionManager } from '../../../../src/runtime/permissions/PermissionManager'
import { ToolRegistry } from '../../../../src/runtime/tools/ToolRegistry'
import type { ToolContext, ToolResult } from '../../../../src/runtime/tools/types'
import { ArtifactStore } from '../../../../src/runtime/artifacts/ArtifactStore'
import { isArchivedPlaceholder } from '../../../../src/runtime/request-projection'
import type { AgentEvent } from '../../../../src/runtime/agent/types'

describe('AgentLoop tool_delivery 时序', () => {
  it.each(['normal', 'write-fails-once', 'no-archive-tool'] as const)('工具原文和稳定指针按投递回执处理（%s）', async mode => {
    const huge = 'x'.repeat(40_000)
    const tmp = mkdtempSync(join(tmpdir(), 'nova-delivery-timing-'))
    const client = new MockModelClient()
    const toolTurn = (id: string, path: string) => ({
      events: [
        { type: 'message_start' as const },
        {
          type: 'tool_call' as const,
          toolCall: { id, name: 'ls', arguments: JSON.stringify({ path }) }
        },
        { type: 'message_end' as const, finishReason: 'tool_calls' as const }
      ]
    })
    const textTurn = (text: string) => ({
      events: [
        { type: 'message_start' as const },
        { type: 'text_delta' as const, delta: text },
        { type: 'message_end' as const, finishReason: 'stop' as const }
      ]
    })
    client.addResponse(toolTurn('call_huge', '.'))
    client.addResponse(textTurn('目录已列出'))
    client.addResponse(toolTurn('call_follow', 'src'))
    client.addResponse(textTurn('继续'))
    client.addResponse(textTurn('第三轮'))
    client.addResponse(textTurn('第四轮'))

    const registry = new ToolRegistry()
    registry.register({
      name: 'ls',
      description: '列出目录',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } }
      },
      async execute(args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        return { success: true, output: args.path === '.' ? huge : 'y'.repeat(36_000) }
      }
    })
    if (mode !== 'no-archive-tool') registry.register({
      name: 'archive_read',
      description: '回读归档',
      parameters: { type: 'object', properties: {} },
      async execute(): Promise<ToolResult> {
        return { success: true, output: '' }
      }
    })

    const events: Array<Extract<AgentEvent, { type: 'tool_delivery' }>> = []
    const eventBus = new EventBus()
    const unsubscribe = eventBus.on(event => {
      if (event.type === 'tool_delivery') events.push(event)
    })
    const loop = new AgentLoop(client, eventBus, {
      permissionManager: new PermissionManager(),
      permissionMode: 'full_access',
      contextWindow: 40_000,
      ...(mode === 'write-fails-once' ? { projectionEconomics: 'off' } : {})
    })
    loop.setToolRegistry(registry)
    loop.setSessionId('sess_delivery_timing')
    loop.setArtifactStore(new ArtifactStore(tmp))
    let attempts = 0
    loop.setToolDeliveryPersistence(target => {
      if (target.toolCallId !== 'call_huge') return true
      attempts += 1
      return mode !== 'write-fails-once' || attempts > 1
    })

    try {
      await loop.sendMessage('列出根目录', agentRoute())

      // 第 1 轮：全文投递给紧随其后的请求，未归档、未发 tool_delivery
      expect(events).toHaveLength(0)
      const firstView = client.getCalls()[1].messages
      const hugeInView = firstView.find(m => m.role === 'tool' && m.toolCallId === 'call_huge')
      expect(hugeInView?.content).toBe(huge)

      await loop.sendMessage('再看 src', agentRoute())
      await loop.sendMessage('继续检查', agentRoute())
      await loop.sendMessage('最后复核', agentRoute())

      // 后续大结果（~9K token）投递后 call_huge 滑出最近窗口，同批归档：
      // 事件恰好一次，kind 为 archive
      const deliveries = events.filter(e => e.toolCallId === 'call_huge')
      expect(deliveries).toHaveLength(mode === 'no-archive-tool' ? 0 : 1)
      if (mode !== 'no-archive-tool') {
        expect(deliveries[0]).toMatchObject({ step: 0, delivery: { kind: 'archive' } })
        const origin = loop.getContext().find(message => message.role === 'tool' && message.toolCallId === 'call_huge')?.origin
        expect(deliveries[0]?.messageId).toBe(origin?.messageId)
      }

      const calls = client.getCalls()
      const toolContent = (callIndex: number): string => {
        const msg = calls[callIndex].messages.find(
          m => m.role === 'tool' && m.toolCallId === 'call_huge'
        )
        return typeof msg?.content === 'string' ? msg.content : ''
      }
      expect(toolContent(1)).toBe(huge)
      // 本轮首请求时后缀不足最近窗口（8K token）：仍全文投递
      expect(toolContent(2)).toBe(huge)
      if (mode === 'no-archive-tool') {
        expect([3, 4, 5].map(toolContent)).toEqual([huge, huge, huge])
        expect(attempts).toBe(0)
      } else {
        expect(isArchivedPlaceholder(toolContent(4))).toBe(true)
        expect(toolContent(5)).toBe(toolContent(4))
        expect(toolContent(3)).toBe(mode === 'write-fails-once' ? huge : toolContent(4))
        expect(attempts).toBe(mode === 'write-fails-once' ? 2 : 1)
      }
    } finally {
      unsubscribe()
      loop.dispose()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
