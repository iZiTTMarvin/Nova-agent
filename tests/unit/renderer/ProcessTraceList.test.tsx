// @vitest-environment jsdom

/**
 * 过程列表：活动组组头摘要、单项详情、状态文案、授权入口、动态加入时的展开保持与随回合推进的自动折叠。
 */
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProcessTraceList } from '../../../src/renderer/features/chat/ProcessTraceList'
import { buildTurnRenderModel } from '../../../src/renderer/features/chat/turnProcessModel'
import { resetAgentStoreForTests, useAgentStore } from '../../../src/renderer/stores/useAgentStore'
import { useFileTreeStore } from '../../../src/renderer/features/inspector/useFileTreeStore'
import { USER_CANCELLED_TOOL_RESULT } from '../../../src/shared/session/toolCancellation'
import type { RendererMessageBlock, RendererToolBlock } from '../../../src/renderer/stores/types'
import { act, renderDom } from './renderDom'

function fetchBlock(
  id: string,
  url: string,
  status: RendererToolBlock['status'] = 'success',
  result?: string
): RendererToolBlock {
  return {
    type: 'tool',
    toolCallId: id,
    toolName: 'web_fetch',
    arguments: { url },
    status,
    ...(result !== undefined ? { result } : {})
  }
}

function renderList(blocks: RendererToolBlock[]) {
  const model = buildTurnRenderModel({ blocks, toolCalls: [], mode: 'default', phase: 'completed' })
  const element = (nextBlocks: RendererToolBlock[]) => {
    const nextModel = buildTurnRenderModel({
      blocks: nextBlocks,
      toolCalls: [],
      mode: 'default',
      phase: 'completed'
    })
    return (
      <ProcessTraceList
        segments={nextModel.timeline}
        messageId="msg-1"
        blocks={nextBlocks}
        isTurnActiveForThisMsg={false}
        isPausedForInput={false}
        isCurrentAssistantGenerating={false}
        sessionId="sess-1"
      />
    )
  }
  void model
  const rendered = renderDom(element(blocks))
  return { ...rendered, update: (next: RendererToolBlock[]) => rendered.render(element(next)) }
}

function headerOf(container: HTMLElement): HTMLButtonElement {
  const header = container.querySelector<HTMLButtonElement>('.tool-call-group__header')
  if (!header) throw new Error('缺少组头')
  return header
}

/** 行状态与展开按钮是同一行的兄弟节点 */
function statusOf(header: HTMLElement): string | null | undefined {
  return header.closest('.tool-trace-row__line')?.querySelector('.tool-trace-row__status')?.textContent
}

function rowHeaders(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('.tool-trace-row__header'))
}

beforeEach(() => {
  resetAgentStoreForTests()
  Object.assign(window, { api: { invoke: vi.fn(), on: vi.fn(() => () => {}), removeAllListeners: vi.fn() } })
})

describe('web_fetch 过程呈现', () => {
  it('单条显示为一行：读取网页 + 域名路径 + 已读取，不显示凭据与查询参数', () => {
    const view = renderList([fetchBlock('f1', 'https://user:pw@openai.com/news/post?token=1#x')])
    expect(view.container.querySelector('.tool-call-group')).toBeNull()
    const text = view.container.textContent ?? ''
    expect(text).toContain('读取网页')
    expect(text).toContain('openai.com/news/post')
    expect(text).toContain('已读取')
    expect(text).not.toContain('token=1')
    expect(text).not.toContain('pw@')
    view.unmount()
  })

  it('连续多条成组：组头给出数量与真实的失败数，组内逐项保留自己的状态', () => {
    const view = renderList([
      fetchBlock('f1', 'https://openai.com/news/a'),
      fetchBlock('f2', 'https://anthropic.com/news/b'),
      fetchBlock('f3', 'https://example.com/report'),
      fetchBlock('f4', 'https://example.com/research', 'error', 'HTTP 404')
    ])
    const header = headerOf(view.container)
    expect(header.textContent).toContain('读取了 4 个网页')
    expect(header.textContent).toContain('1 项失败')
    expect(header.textContent).not.toContain('·')
    expect(header.getAttribute('aria-expanded')).toBe('false')

    act(() => header.click())
    expect(header.getAttribute('aria-expanded')).toBe('true')
    const rows = rowHeaders(view.container)
    expect(rows).toHaveLength(4)
    expect(rows.map(row => statusOf(row))).toEqual([
      '已读取', '已读取', '已读取', '读取失败'
    ])
    view.unmount()
  })

  it('每一项能展开自己的参数、结果与错误原因，再点收起', () => {
    const view = renderList([
      fetchBlock('f1', 'https://a.com/one', 'success', 'A 页面正文'),
      fetchBlock('f2', 'https://b.com/two', 'error', 'HTTP 503')
    ])
    act(() => headerOf(view.container).click())
    const [first, second] = rowHeaders(view.container)

    act(() => second.click())
    expect(second.getAttribute('aria-expanded')).toBe('true')
    expect(first.getAttribute('aria-expanded')).toBe('false')
    const detail = view.container.querySelector('.tool-trace-row__detail')
    expect(detail?.textContent).toContain('https://b.com/two')
    expect(detail?.textContent).toContain('原因')
    expect(detail?.textContent).toContain('HTTP 503')

    act(() => second.click())
    expect(second.getAttribute('aria-expanded')).toBe('false')
    view.unmount()
  })

  it('取消产生的 error 显示为未完成而不是失败', () => {
    const view = renderList([
      fetchBlock('f1', 'https://a.com', 'success', 'ok'),
      fetchBlock('f2', 'https://b.com', 'error', USER_CANCELLED_TOOL_RESULT)
    ])
    const header = headerOf(view.container)
    expect(header.textContent).toContain('1 项未完成')
    expect(header.textContent).not.toContain('失败')
    act(() => header.click())
    expect(statusOf(rowHeaders(view.container)[1])).toBe('已停止')
    view.unmount()
  })

  it('执行中的项显示正在读取，并计入组头进行中', () => {
    const view = renderList([
      fetchBlock('f1', 'https://a.com', 'running'),
      fetchBlock('f2', 'https://b.com', 'success', 'ok')
    ])
    const header = headerOf(view.container)
    expect(header.textContent).toContain('1 项进行中')
    act(() => header.click())
    expect(statusOf(rowHeaders(view.container)[0])).toBe('正在读取')
    view.unmount()
  })

  it('新调用加入已有分组时，已展开的组与详情保持不变', () => {
    const initial = [
      fetchBlock('f1', 'https://a.com/one', 'success', 'A 正文'),
      fetchBlock('f2', 'https://b.com/two', 'success', 'B 正文')
    ]
    const view = renderList(initial)
    act(() => headerOf(view.container).click())
    act(() => rowHeaders(view.container)[1].click())
    const groupBefore = view.container.querySelector('.tool-call-group')

    view.update([...initial, fetchBlock('f3', 'https://c.com/three', 'running')])

    expect(view.container.querySelector('.tool-call-group')).toBe(groupBefore)
    expect(headerOf(view.container).getAttribute('aria-expanded')).toBe('true')
    const rows = rowHeaders(view.container)
    expect(rows).toHaveLength(3)
    expect(rows[1].getAttribute('aria-expanded')).toBe('true')
    expect(view.container.querySelector('.tool-trace-row__detail')?.textContent).toContain('B 正文')
    view.unmount()
  })

  it('单条已展开后第二条加入变成分组：组默认展开且原详情仍打开', () => {
    const first = fetchBlock('f1', 'https://a.com/one', 'success', 'A 正文')
    const view = renderList([first])
    act(() => rowHeaders(view.container)[0].click())
    expect(view.container.querySelector('.tool-trace-row__detail')?.textContent).toContain('A 正文')

    view.update([first, fetchBlock('f2', 'https://b.com/two', 'running')])

    expect(headerOf(view.container).getAttribute('aria-expanded')).toBe('true')
    expect(rowHeaders(view.container)[0].getAttribute('aria-expanded')).toBe('true')
    expect(view.container.querySelector('.tool-trace-row__detail')?.textContent).toContain('A 正文')
    view.unmount()
  })

  it('组折叠时待处理的授权入口依然可见，且只出现一次', () => {
    const blocks = [
      fetchBlock('f1', 'https://a.com/one', 'running'),
      fetchBlock('f2', 'https://b.com/two', 'running')
    ]
    useAgentStore.getState().handlePermissionRequest({
      messageId: 'msg-1',
      requestId: 'req-1',
      toolName: 'web_fetch',
      args: { url: 'https://b.com/two' },
      riskLevel: 'low',
      reason: '读取网页需要确认',
      toolCallIds: ['f1', 'f2'],
      sessionId: 'sess-1',
      version: 1
    })
    const view = renderList(blocks)
    const header = headerOf(view.container)
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(header.textContent).toContain('等待授权')
    expect(view.container.querySelectorAll('.inline-perm')).toHaveLength(1)

    act(() => header.click())
    expect(view.container.querySelectorAll('.inline-perm')).toHaveLength(1)
    view.unmount()
  })
})

describe('活动组随回合推进折叠', () => {
  function bashBlock(id: string, status: RendererToolBlock['status'] = 'success'): RendererToolBlock {
    return { type: 'tool', toolCallId: id, toolName: 'bash', arguments: { command: `echo ${id}` }, status }
  }

  function renderLive(blocks: RendererMessageBlock[]) {
    const element = (next: RendererMessageBlock[]) => (
      <ProcessTraceList
        segments={buildTurnRenderModel({ blocks: next, toolCalls: [], mode: 'default', phase: 'live' }).timeline}
        messageId="msg-1"
        blocks={next}
        isTurnActiveForThisMsg
        isPausedForInput={false}
        isCurrentAssistantGenerating
        keepLastActivityOpen
        sessionId="sess-1"
      />
    )
    const rendered = renderDom(element(blocks))
    return { ...rendered, update: (next: RendererMessageBlock[]) => rendered.render(element(next)) }
  }

  it('进行中的末段展开；助手接着说话后自动收起，用户展开的组不受影响', () => {
    const working: RendererMessageBlock[] = [
      { type: 'thinking', content: '先跑测试' },
      bashBlock('b1'),
      bashBlock('b2', 'running')
    ]
    const view = renderLive(working)
    const header = headerOf(view.container)
    expect(header.textContent).toContain('正在执行')
    expect(header.textContent).toContain('echo b2')
    expect(header.textContent).toContain('1 项进行中')
    expect(header.getAttribute('aria-expanded')).toBe('true')

    const speaking: RendererMessageBlock[] = [
      working[0], working[1], bashBlock('b2'), { type: 'text', content: '测试通过' }
    ]
    view.update(speaking)
    expect(headerOf(view.container).getAttribute('aria-expanded')).toBe('false')

    act(() => headerOf(view.container).click())
    view.update([...speaking, bashBlock('b3'), bashBlock('b4', 'running')])
    const headers = view.container.querySelectorAll<HTMLButtonElement>('.tool-call-group__header')
    expect(Array.from(headers).map(h => h.getAttribute('aria-expanded'))).toEqual(['true', 'true'])
    view.unmount()
  })
})

describe('文件工具行', () => {
  const writeBlock: RendererToolBlock = {
    type: 'tool',
    toolCallId: 'w1',
    toolName: 'write',
    arguments: { path: 'src/index.ts', content: 'a\nb' },
    status: 'running'
  }

  it('等待授权时动作保持中性，不出现完成态文案', () => {
    useAgentStore.getState().handlePermissionRequest({
      messageId: 'msg-1',
      requestId: 'req-w',
      toolName: 'write',
      args: { path: 'src/index.ts' },
      riskLevel: 'high',
      reason: '写入需要确认',
      toolCallIds: ['w1'],
      sessionId: 'sess-1',
      version: 1
    })
    const view = renderList([writeBlock])
    const [header] = rowHeaders(view.container)
    expect(view.container.querySelector('.tool-trace-row__action')?.textContent).toBe('写入')
    expect(statusOf(header)).toBe('等待授权')
    expect(header.getAttribute('aria-label')).toBe('写入 src/index.ts，等待授权')
    expect(view.container.textContent).not.toContain('已写入')
    view.unmount()
  })

  it('运行中显示正在写入，同样不预告完成', () => {
    const view = renderList([writeBlock])
    expect(statusOf(rowHeaders(view.container)[0])).toBe('正在写入')
    expect(view.container.textContent).not.toContain('已写入')
    view.unmount()
  })

  it('打开文件与展开详情是两个独立按钮，打开文件不会展开详情', () => {
    useFileTreeStore.getState().selectFile(null)
    const view = renderList([{ ...writeBlock, status: 'success', result: 'ok' }])
    const [header] = rowHeaders(view.container)
    const fileButton = view.container.querySelector<HTMLButtonElement>('button.tool-trace-row__file-target')
    expect(fileButton).not.toBeNull()
    expect(fileButton?.closest('.tool-trace-row__header')).toBeNull()
    expect(header.contains(fileButton)).toBe(false)

    act(() => fileButton?.click())
    expect(useFileTreeStore.getState().selectedFile).toBe('src/index.ts')
    expect(header.getAttribute('aria-expanded')).toBe('false')

    act(() => header.click())
    expect(header.getAttribute('aria-expanded')).toBe('true')
    view.unmount()
  })
})
