import { describe, it, expect } from 'vitest'
import { buildConversationContext } from '../../../../src/runtime/sessions'
import { classifyLedgerRestore } from '../../../../src/runtime/sessions/ledgerValidation'
import { OpenAICompatibleModelClient } from '../../../../src/runtime/model/OpenAICompatibleModelClient'
import { makeCompactionLedger } from '../../../../src/test-support/builders/compactionLedger'
import type { ChatMessage } from '../../../../src/runtime/model/types'
import type { SessionData, SessionMessage } from '../../../../src/runtime/sessions/types'
import {
  appendTerminalErrorToBlocks,
  formatTerminalErrorNotice,
  TERMINAL_ERROR_NOTICE_PREFIX
} from '../../../../src/shared/session/terminalErrorBlocks'
import type { MessageBlock, RuntimeInputBlock } from '../../../../src/shared/session/types'

const RAW_ERROR = 'ModelFailure:timeout: timeout_idle: 模型语义事件空闲超时（90000ms）；请求可能已送达'

function makeSession(messages: SessionMessage[]): SessionData {
  return {
    schemaVersion: 2,
    kind: 'primary',
    id: 'sess_converge',
    workspaceRoot: '/tmp/project',
    mode: 'default',
    permissionMode: 'full_access',
    messages,
    currentLeafId: messages[messages.length - 1]?.id ?? null,
    createdAt: 1,
    updatedAt: 2
  } as SessionData
}

function abortedInput(runId: string): RuntimeInputBlock {
  return {
    type: 'runtime_input',
    version: 2,
    inputKind: 'turn_aborted',
    entryId: `turn_aborted:${runId}`,
    afterStep: -1,
    order: 0,
    content: '<turn_aborted>\n上一轮因临时模型服务故障中断。\n先核查当前状态，再继续未完成的工作。\n</turn_aborted>'
  }
}

/** 用真实落盘函数构造 k 轮「失败 → 续跑」的 assistant 历史。 */
function buildFailureResumeHistory(cycles: number): SessionMessage[] {
  const messages: SessionMessage[] = []
  for (let k = 1; k <= cycles; k++) {
    const partial: MessageBlock[] = [{ type: 'text', content: `第 ${k} 次尝试已产出的一段正文。`.repeat(8) }]
    const withNotice = appendTerminalErrorToBlocks(partial, RAW_ERROR)
    const blocks: MessageBlock[] = k === 1 ? withNotice : [abortedInput(`run-${k}`), ...withNotice]
    messages.push({
      id: `assistant-${k}`,
      parentId: k === 1 ? null : `assistant-${k - 1}`,
      role: 'assistant',
      content: '',
      blocks,
      messageSchemaVersion: 2,
      timestamp: k
    })
  }
  return messages
}

async function deliverSession(session: SessionData): Promise<ChatMessage[]> {
  let sent: ChatMessage[] = []
  const client = new OpenAICompatibleModelClient({
    baseUrl: 'https://model.example.test/v1',
    modelId: 'test-model',
    apiKey: 'test'
  }, {
    fetchImpl: async (_url, init) => {
      sent = JSON.parse(init.body ?? '').messages
      return new Response(
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    }
  })
  for await (const event of client.chat(buildConversationContext(session, 'default'))) {
    expect(event.type).not.toBe('error')
  }
  return sent
}

function countNotices(messages: ReturnType<typeof buildConversationContext>): number {
  return messages.filter(m =>
    m.role === 'assistant' &&
    (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).includes(TERMINAL_ERROR_NOTICE_PREFIX)
  ).length
}

describe('终态错误提示的模型上下文收敛', () => {
  it('6 轮失败续跑后模型可见报错提示只保留最新一条，正文全部保留', async () => {
    const cycles = 6
    const session = makeSession(buildFailureResumeHistory(cycles))
    const result = await deliverSession(session)

    expect(countNotices(result)).toBe(1)
    // 最新一条提示完整保留
    expect(JSON.stringify(result)).toContain(formatTerminalErrorNotice(RAW_ERROR))
    // 每一轮已产出的正文都仍在模型上下文里
    for (let k = 1; k <= cycles; k++) {
      expect(JSON.stringify(result)).toContain(`第 ${k} 次尝试已产出的一段正文。`)
    }
  })

  it('后来再次失败时，旧纯提示的压缩坐标和摘要仍可恢复', () => {
    const blocks = appendTerminalErrorToBlocks([], RAW_ERROR)
    const first = makeSession([
      { id: 'u1', parentId: null, role: 'user', content: '开始', timestamp: 1 },
      { id: 'a1', parentId: 'u1', role: 'assistant', content: '', blocks, messageSchemaVersion: 2, timestamp: 2 },
      { id: 'u2', parentId: 'a1', role: 'user', content: '继续', timestamp: 3 }
    ])
    const ledger = makeCompactionLedger({
      shadows: { from: { messageId: 'u1', step: 0 }, to: { messageId: 'a1', step: 0 } },
      tailFrom: { messageId: 'u2', step: 0 }
    })

    expect(classifyLedgerRestore(first, ledger)).toEqual({ kind: 'restored', tailFrom: { messageId: 'u2', step: 0 } })
    const second = makeSession([
      ...first.messages,
      { id: 'a2', parentId: 'u2', role: 'assistant', content: '', blocks, messageSchemaVersion: 2, timestamp: 4 }
    ])
    expect(classifyLedgerRestore(second, ledger)).toEqual({ kind: 'restored', tailFrom: { messageId: 'u2', step: 0 } })
  })

  it('提示独占整段且无工具调用的过期 assistant 不进模型上下文', async () => {
    const noticeOnly = appendTerminalErrorToBlocks([], RAW_ERROR)
    const session = makeSession([
      { id: 'u1', parentId: null, role: 'user', content: '开始', timestamp: 1 },
      { id: 'a1', parentId: 'u1', role: 'assistant', content: '', blocks: noticeOnly, messageSchemaVersion: 2, timestamp: 2 },
      { id: 'a2', parentId: 'a1', role: 'assistant', content: '', blocks: appendTerminalErrorToBlocks([{ type: 'text', content: '恢复后的正常回答' }], RAW_ERROR), messageSchemaVersion: 2, timestamp: 3 }
    ])
    const result = await deliverSession(session)
    expect(result.filter(message => message.role === 'assistant')).toHaveLength(1)
    expect(countNotices(result)).toBe(1)
    expect(JSON.stringify(result)).toContain('恢复后的正常回答')
  })

  it('带工具调用的失败轮保留正文与工具结果，仅剥离提示', async () => {
    const blocks: MessageBlock[] = [
      { type: 'tool', toolCallId: 'tc1', toolName: 'read', arguments: { path: 'a.ts' }, status: 'success', result: '文件内容' },
      { type: 'text', content: '已读取文件。' }
    ]
    const withNotice = appendTerminalErrorToBlocks(blocks, RAW_ERROR)
    const session = makeSession([
      { id: 'u1', parentId: null, role: 'user', content: '读文件', timestamp: 1 },
      { id: 'a1', parentId: 'u1', role: 'assistant', content: '', blocks: withNotice, messageSchemaVersion: 2, timestamp: 2 },
      { id: 'a2', parentId: 'a1', role: 'assistant', content: '', blocks: appendTerminalErrorToBlocks([{ type: 'text', content: '第二次尝试' }], RAW_ERROR), messageSchemaVersion: 2, timestamp: 3 }
    ])
    const result = await deliverSession(session)
    expect(countNotices(result)).toBe(1)
    expect(result.slice(1, 4)).toMatchObject([
      { role: 'assistant', tool_calls: [{ id: 'tc1' }] },
      { role: 'tool', tool_call_id: 'tc1', content: '文件内容' },
      { role: 'assistant', content: '已读取文件。' }
    ])
  })

  it('单轮失败（无续跑）提示原样保留，不误伤最新提示', async () => {
    const session = makeSession(buildFailureResumeHistory(1))
    const result = await deliverSession(session)
    expect(countNotices(result)).toBe(1)
    expect(JSON.stringify(result)).toContain(formatTerminalErrorNotice(RAW_ERROR))
  })

  it('正常对话不含提示时投影逐字节不变', async () => {
    const session = makeSession([
      { id: 'u1', parentId: null, role: 'user', content: '你好', timestamp: 1 },
      { id: 'a1', parentId: 'u1', role: 'assistant', content: '你好！有什么可以帮你？', timestamp: 2 }
    ])
    const result = await deliverSession(session)
    expect(result).toEqual([
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好！有什么可以帮你？' }
    ])
  })
})
