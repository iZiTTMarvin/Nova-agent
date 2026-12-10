/**
 * toolCallGrouping 边界单测
 */
import { describe, expect, it } from 'vitest'
import {
  buildBlockRenderUnits
} from '../../../src/renderer/features/chat/toolCallGrouping'
import type { RendererMessageBlock, RendererToolBlock } from '../../../src/renderer/stores/types'

function toolBlock(
  id: string,
  toolName: string,
  args: Record<string, unknown> = {}
): RendererToolBlock {
  return {
    type: 'tool',
    toolCallId: id,
    toolName,
    arguments: args,
    status: 'success'
  }
}

describe('buildBlockRenderUnits', () => {
  it('空 blocks 返回空数组', () => {
    expect(buildBlockRenderUnits(undefined, 'default')).toEqual([])
    expect(buildBlockRenderUnits([], 'default')).toEqual([])
  })

  it('相邻 3 个 read 合并为 toolGroup', () => {
    const blocks: RendererMessageBlock[] = [
      toolBlock('1', 'read', { path: 'a.ts' }),
      toolBlock('2', 'read', { path: 'b.ts' }),
      toolBlock('3', 'read', { path: 'c.ts' })
    ]
    const units = buildBlockRenderUnits(blocks, 'default')
    expect(units).toHaveLength(1)
    expect(units[0]).toMatchObject({ kind: 'toolGroup', toolName: 'read' })
    if (units[0].kind === 'toolGroup') {
      expect(units[0].blocks).toHaveLength(3)
    }
  })

  it('单个 read 不聚合', () => {
    const blocks = [toolBlock('1', 'read', { path: 'a.ts' })]
    const units = buildBlockRenderUnits(blocks, 'default')
    expect(units).toEqual([{ kind: 'tool', block: blocks[0] }])
  })

  it('text 打断连续段：read×2 + text + read×2 → 两个 group', () => {
    const blocks: RendererMessageBlock[] = [
      toolBlock('1', 'read', { path: 'a.ts' }),
      toolBlock('2', 'read', { path: 'b.ts' }),
      { type: 'text', content: '说明' },
      toolBlock('3', 'read', { path: 'c.ts' }),
      toolBlock('4', 'read', { path: 'd.ts' })
    ]
    const units = buildBlockRenderUnits(blocks, 'default')
    expect(units.map(u => u.kind)).toEqual(['toolGroup', 'block', 'toolGroup'])
  })

  it('thinking 打断连续段', () => {
    const blocks: RendererMessageBlock[] = [
      toolBlock('1', 'grep', { pattern: 'foo' }),
      toolBlock('2', 'grep', { pattern: 'bar' }),
      { type: 'thinking', content: '思考中' },
      toolBlock('3', 'grep', { pattern: 'baz' })
    ]
    const units = buildBlockRenderUnits(blocks, 'default')
    expect(units.map(u => u.kind)).toEqual(['toolGroup', 'block', 'tool'])
  })

  it('探索工具切换：read×2 + grep×2 → 一个探索 group', () => {
    const blocks: RendererMessageBlock[] = [
      toolBlock('1', 'read', { path: 'a.ts' }),
      toolBlock('2', 'read', { path: 'b.ts' }),
      toolBlock('3', 'grep', { pattern: 'x' }),
      toolBlock('4', 'grep', { pattern: 'y' })
    ]
    const units = buildBlockRenderUnits(blocks, 'default')
    expect(units).toHaveLength(1)
    expect(units[0]).toMatchObject({ kind: 'toolGroup', toolName: 'read' })
    if (units[0].kind === 'toolGroup') {
      expect(units[0].blocks).toHaveLength(4)
    }
  })

  it('不同工具族切断 buffer：read×2 + bash + read×2', () => {
    const blocks: RendererMessageBlock[] = [
      toolBlock('1', 'read', { path: 'a.ts' }),
      toolBlock('2', 'read', { path: 'b.ts' }),
      toolBlock('3', 'bash', { command: 'npm test' }),
      toolBlock('4', 'read', { path: 'c.ts' }),
      toolBlock('5', 'read', { path: 'd.ts' })
    ]
    const units = buildBlockRenderUnits(blocks, 'default')
    expect(units.map(u => u.kind)).toEqual(['toolGroup', 'tool', 'toolGroup'])
  })

  it('todo_write 由顶部面板统一展示，不在 buildBlockRenderUnits 中输出', () => {
    const blocks = [
      toolBlock('1', 'read', { path: 'a.ts' }),
      toolBlock('2', 'todo_write', { todos: [] }),
      toolBlock('3', 'read', { path: 'b.ts' })
    ]
    const units = buildBlockRenderUnits(blocks, 'default')
    // todo_write 被 shouldRenderToolBlock 过滤，两侧 read 仍视为连续同类段
    expect(units.map(u => u.kind)).toEqual(['toolGroup'])
  })

  it('plan 模式隐藏 write 时跳过但不 flush，两侧 read 可继续聚合', () => {
    const blocks: RendererMessageBlock[] = [
      toolBlock('1', 'read', { path: 'a.ts' }),
      toolBlock('2', 'write', { path: 'out.ts', content: 'x' }),
      toolBlock('3', 'read', { path: 'b.ts' }),
      toolBlock('4', 'read', { path: 'c.ts' })
    ]
    const units = buildBlockRenderUnits(blocks, 'plan')
    // write 不可见且不进入 buffer，3 个 read 视为连续同类段
    expect(units.map(u => u.kind)).toEqual(['toolGroup'])
  })

  it('相邻 write 与 edit 合并为写入 group', () => {
    const blocks: RendererMessageBlock[] = [
      toolBlock('w1', 'write', { path: 'a.ts', content: 'a' }),
      toolBlock('e1', 'edit', { path: 'b.ts', old: 'a', new: 'b' })
    ]
    const units = buildBlockRenderUnits(blocks, 'default')
    expect(units).toHaveLength(1)
    expect(units[0]).toMatchObject({ kind: 'toolGroup', toolName: 'write' })
  })

  it('相邻 bash 合并为命令 group', () => {
    const blocks: RendererMessageBlock[] = [
      toolBlock('b1', 'bash', { command: 'npm test' }),
      toolBlock('b2', 'bash', { command: 'npm run typecheck' })
    ]
    const units = buildBlockRenderUnits(blocks, 'default')
    expect(units).toHaveLength(1)
    expect(units[0]).toMatchObject({ kind: 'toolGroup', toolName: 'bash' })
  })

  it('web_fetch 独立成组：单条保持单行，连续两条起成组，不并入搜索探索组', () => {
    expect(buildBlockRenderUnits([toolBlock('1', 'web_fetch', { url: 'https://a.com' })], 'default')
      .map(u => u.kind)).toEqual(['tool'])

    const units = buildBlockRenderUnits(
      [
        toolBlock('s1', 'web_search', { query: 'a' }),
        toolBlock('s2', 'web_search', { query: 'b' }),
        toolBlock('f1', 'web_fetch', { url: 'https://a.com' }),
        toolBlock('f2', 'web_fetch', { url: 'https://b.com' }),
        toolBlock('f3', 'web_fetch', { url: 'https://c.com' })
      ],
      'default'
    )
    expect(units.map(u => u.kind)).toEqual(['toolGroup', 'toolGroup'])
    expect(units.map(u => (u.kind === 'toolGroup' ? u.toolName : ''))).toEqual(['web_search', 'web_fetch'])
    expect(units[1].kind === 'toolGroup' && units[1].blocks.map(b => b.toolCallId)).toEqual(['f1', 'f2', 'f3'])
  })

  it('文字、思考、其他工具打断 web_fetch 连续段，历史顺序不变', () => {
    const units = buildBlockRenderUnits(
      [
        toolBlock('f1', 'web_fetch', { url: 'https://a.com' }),
        { type: 'text', content: '中间说明' },
        toolBlock('f2', 'web_fetch', { url: 'https://b.com' }),
        toolBlock('f3', 'web_fetch', { url: 'https://c.com' }),
        { type: 'thinking', content: '思考' },
        toolBlock('f4', 'web_fetch', { url: 'https://d.com' }),
        toolBlock('b', 'bash', { command: 'ls' }),
        toolBlock('f5', 'web_fetch', { url: 'https://e.com' })
      ],
      'default'
    )
    expect(units.map(u => u.kind)).toEqual(['tool', 'block', 'toolGroup', 'block', 'tool', 'tool', 'tool'])
  })

  it('提问卡 / 计划卡 / 子代理打断探索连续段', () => {
    const ask = buildBlockRenderUnits(
      [
        toolBlock('1', 'read', { path: 'a.ts' }),
        toolBlock('2', 'read', { path: 'b.ts' }),
        toolBlock('q', 'askQuestion', { questions: [] }),
        toolBlock('3', 'read', { path: 'c.ts' }),
        toolBlock('4', 'read', { path: 'd.ts' })
      ],
      'default'
    )
    expect(ask.map(u => u.kind)).toEqual(['toolGroup', 'tool', 'toolGroup'])

    const plan = buildBlockRenderUnits(
      [
        toolBlock('1', 'read', { path: 'a.ts' }),
        toolBlock('2', 'read', { path: 'b.ts' }),
        toolBlock('p', 'save_plan', { title: '计划' }),
        toolBlock('3', 'grep', { pattern: 'x' }),
        toolBlock('4', 'grep', { pattern: 'y' })
      ],
      'default'
    )
    expect(plan.map(u => u.kind)).toEqual(['toolGroup', 'tool', 'toolGroup'])

    const task = buildBlockRenderUnits(
      [
        toolBlock('1', 'bash', { command: 'ls' }),
        toolBlock('2', 'bash', { command: 'pwd' }),
        toolBlock('t', 'task', { task: '调研' }),
        toolBlock('3', 'write', { path: 'a.ts', content: 'a' }),
        toolBlock('4', 'edit', { path: 'b.ts' })
      ],
      'default'
    )
    expect(task.map(u => u.kind)).toEqual(['toolGroup', 'tool', 'toolGroup'])
  })
})
