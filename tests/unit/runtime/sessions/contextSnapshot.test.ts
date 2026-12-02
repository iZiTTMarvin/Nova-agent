import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { AgentLoop } from '../../../../src/runtime/agent/AgentLoop'
import { EventBus } from '../../../../src/runtime/agent/EventBus'
import { MockModelClient } from '../../../../src/test-support/builders/MockModelClient'
import { makeCompactionLedger } from '../../../../src/test-support/builders/compactionLedger'
import { SessionStore } from '../../../../src/runtime/sessions/SessionStore'
import { resetSessionIndexHostForTests } from '../../../../src/runtime/sessions/SessionIndexHost'
import {
  classifyLedgerRestore,
  persistCompactionSnapshot,
  restoreFromLedger,
  restoreOrInjectHistory
} from '../../../../src/runtime/sessions/contextSnapshot'
import { CONTEXT_SNAPSHOT_VERSION } from '../../../../src/runtime/sessions/types'
import { buildConversationContext } from '../../../../src/runtime/sessions/conversationContext'
import { extractTextFromContent } from '../../../../src/runtime/model/types'
import { PermissionManager } from '../../../../src/runtime/permissions/PermissionManager'
import { collectRequiredFacts } from '../../../../src/runtime/agent/compaction/handoffValidation'
import { buildActiveHistory, renderStructuredHandoff, selectActiveTurnDraft } from '../../../../src/runtime/sessions'
import { createRunCoordinator } from '../../../../src/runtime/run'

let tmpDir: string

beforeEach(() => {
  // 防止 SessionIndexHost 模块级连接缓存跨测试文件泄漏
  resetSessionIndexHostForTests()
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-ctx-snap-unit-'))
})

afterEach(() => {
  // 先经 Owner 关闭索引连接，再删临时目录，避免 Windows 上 messages-index.sqlite EBUSY
  resetSessionIndexHostForTests()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('contextSnapshot 纯函数', () => {
  it('活动历史只使用当前代次的完整步骤，归档后不重复', () => {
    const store = new SessionStore(tmpDir)
    const { id } = store.create('/project')
    store.appendMessage(id, { id: 'u', role: 'user', content: '开始', timestamp: 1 })
    const session = store.load(id)!
    const coordinator = createRunCoordinator(tmpDir)
    const { runId } = coordinator.startRun({ kind: 'agent', sessionId: id, workspaceId: '/project' })
    coordinator.markRunning(runId, 'a')
    coordinator.bindExecutionGeneration(runId, 2)
    coordinator.upsertTurnDraft(runId, { messageId: 'a', blocks: [
      { type: 'text', responseStep: 0, content: '第一个完整步骤' },
      { type: 'text', responseStep: 1, content: '并行调用' },
      { type: 'tool', responseStep: 1, toolCallId: 'fast', toolName: 'read', arguments: {}, status: 'success', result: 'fast finished' },
      { type: 'tool', responseStep: 1, toolCallId: 'slow', toolName: 'read', arguments: {}, status: 'running' },
      { type: 'text', content: '未完成的流式增量' }
    ] })
    const snapshot = coordinator.getSnapshot(runId)
    const stale = selectActiveTurnDraft(snapshot, id, { runId, executionGeneration: 1 })
    expect(buildActiveHistory(session, stale)).toBe(session)
    expect(buildActiveHistory(session)).toBe(session)
    const active = selectActiveTurnDraft(snapshot, id, { runId, executionGeneration: 2 })
    const view = buildActiveHistory(session, active)
    expect(buildConversationContext(view, view.mode).map(message => message.content)).toEqual(['开始', '第一个完整步骤'])
    store.appendMessage(id, { id: 'a', role: 'assistant', content: '已正式归档', timestamp: 2 })
    const archived = store.load(id)!
    expect(buildActiveHistory(archived, active)).toBe(archived)
  })

  it('两次压缩后仍按提交坐标恢复用户与父代理补充原句', () => {
    const store = new SessionStore(tmpDir)
    const { id } = store.create('/project')
    store.appendMessage(id, { id: 'u1', role: 'user', content: '开始', timestamp: 1 })
    store.appendMessage(id, {
      id: 'a1', role: 'assistant', content: '已执行一步', timestamp: 2,
      blocks: [
        { type: 'text', content: '已执行一步', responseStep: 0 },
        ...([
          { submissionId: 'user-b1', actor: 'user', content: 'keep B' },
          { submissionId: 'user-b2', actor: 'user', content: 'keep B' },
          { submissionId: 'parent-c', actor: 'parent_agent', content: 'keep C' }
        ] as const).map((input, order) => ({
          type: 'runtime_input' as const, version: 2 as const, inputKind: 'user_steering' as const,
          afterStep: 0, order, ...input
        }))
      ]
    })
    store.appendMessage(id, { id: 'u2', role: 'user', content: '继续', timestamp: 3 })
    store.appendMessage(id, { id: 'u3', role: 'user', content: '下一条', timestamp: 4 })
    store.setCurrentLeaf(id, 'u1')
    store.appendMessage(id, { id: 'off-path', role: 'user', content: 'keep B', timestamp: 5 })
    store.setCurrentLeaf(id, 'u3')

    const session = new SessionStore(tmpDir).load(id)!
    const conversation = buildConversationContext(session, session.mode)
    const first = makeCompactionLedger({
      shadows: { from: { messageId: 'u1', step: 0 }, to: { messageId: 'a1', step: 0, runtimeInputId: 'parent-c' } },
      tailFrom: { messageId: 'u2', step: 0 }
    })
    const facts = collectRequiredFacts(conversation.slice(0, -2), [])
    const handoff = { schemaVersion: 1 as const, goal: '继续', decisions: '继续', progress: '已执行一步',
      nextActions: '下一步', keyContext: '约束', facts }
    const state = { ...first.state!, handoff, text: renderStructuredHandoff(handoff) }
    const second = makeCompactionLedger({ tailFrom: { messageId: 'u3', step: 0 },
      entries: [...first.entries, { ...first.entries[0], id: 'c2',
        shadows: { from: { messageId: 'u2', step: 0 }, to: { messageId: 'u2', step: 0 } } }],
      state: { ...state, coversThrough: { messageId: 'u2', step: 0 }, revision: 2 } })
    expect(facts.map(fact => fact.origin.runtimeInputId)).toEqual([undefined, 'user-b1', 'user-b2', 'parent-c'])
    expect(restoreFromLedger(session, { ...first, state }, 'system').kind).toBe('restored')
    expect(restoreFromLedger(session, second, 'system').kind).toBe('restored')

    const parent = facts[3]
    for (const invalid of [
      { ...parent, value: 'changed', quote: 'changed' },
      { ...parent, origin: { ...parent.origin, runtimeInputId: 'user-b1' } },
      { ...facts[1], owner: 'off-path', origin: { messageId: 'off-path', step: 0 } }
    ]) {
      expect(restoreFromLedger(session, { ...second, state: { ...second.state!, handoff: {
        ...handoff, facts: [...facts.slice(0, -1), invalid]
      } } }, 'system').kind).toBe('invalid')
    }
  })

  it('缺失的尾部坐标从已校验覆盖区间之后恢复当前分支', () => {
    const store = new SessionStore(tmpDir)
    const { id } = store.create('/project')
    store.appendMessage(id, { id: 'u1', role: 'user', content: '问题', timestamp: 1 })
    store.appendMessage(id, { id: 'a1', role: 'assistant', content: '回复', timestamp: 2 })
    const ledger = makeCompactionLedger({
      shadows: { from: { messageId: 'u1', step: 0 }, to: { messageId: 'a1', step: 0 } },
      tailFrom: { messageId: 'missing', step: 0 }
    })
    expect(restoreFromLedger(store.load(id)!, ledger, 'system').kind).toBe('empty-tail')
    store.appendMessage(id, { id: 'u2', role: 'user', content: 'ADDED_AFTER_GAP', timestamp: 3 })
    store.appendMessage(id, { id: 'u3', role: 'user', content: 'ANOTHER_AFTER_GAP', timestamp: 4 })
    const loaded = store.load(id)!
    expect(restoreFromLedger(loaded, ledger, 'system').messages.slice(-2).map(message => message.content))
      .toEqual(['ADDED_AFTER_GAP', 'ANOTHER_AFTER_GAP'])
    expect(restoreFromLedger(loaded, { ...ledger, tailFrom: { messageId: 'u3', step: 0 } }, 'system').kind).toBe('invalid')
    store.setCurrentLeaf(id, 'a1')
    const otherBranch = store.load(id)!
    const restored = restoreFromLedger(otherBranch, ledger, 'system')
    expect(restored.kind).toBe('empty-tail')
    expect(restored.messages.map(message => message.content)).not.toContain('ADDED_AFTER_GAP')
    expect(restoreFromLedger(otherBranch, { ...ledger, tailFrom: { messageId: 'u2', step: 0 } }, 'system').kind).toBe('invalid')
  })

  it('旧压缩坐标不能覆盖后来持久接收的运行时输入', () => {
    const store = new SessionStore(tmpDir)
    const session = store.create('/project')
    store.appendMessage(session.id, { id: 'u1', role: 'user', content: '开始', timestamp: 1 })
    store.appendMessage(session.id, {
      id: 'a1',
      role: 'assistant',
      content: '完成一步',
      blocks: [{ type: 'text', content: '完成一步', responseStep: 0 }],
      timestamp: 2
    })
    const before = store.load(session.id)!
    const oldLedger = makeCompactionLedger({
      shadows: {
        from: { messageId: 'u1', step: 0 },
        to: { messageId: 'a1', step: 0 }
      },
      tailFrom: null
    })
    expect(classifyLedgerRestore(before, oldLedger).kind).toBe('restored')

    const input = {
      type: 'runtime_input' as const,
      version: 1 as const,
      inputKind: 'subagent_notification' as const,
      notificationId: 'ntf-late',
      sourceRunId: 'child-late',
      afterStep: 0,
      order: 0,
      content: '迟到但已提交的输入'
    }
    const after = {
      ...before,
      messages: before.messages.map(message => message.id === 'a1'
        ? { ...message, blocks: [...(message.blocks ?? []), input] }
        : message)
    }
    expect(buildConversationContext(after, 'default').at(-1)?.origin).toEqual({
      messageId: 'a1',
      step: 0,
      runtimeInputId: input.notificationId
    })
    expect(classifyLedgerRestore(after, oldLedger).kind).toBe('invalid')
  })

  it('persistCompactionSnapshot 写入账本且不含消息正文', () => {
    const store = new SessionStore(tmpDir)
    const session = store.create('/project')
    store.appendMessage(session.id, { id: 'u1', role: 'user', content: 'q', timestamp: 1 })
    store.appendMessage(session.id, { id: 'a1', role: 'assistant', content: 'a', timestamp: 2 })

    const ledger = makeCompactionLedger({
      summary: '摘要',
      tailFrom: { messageId: 'a1', step: 0 }
    })
    expect(persistCompactionSnapshot(store, session.id, ledger)).toBe(true)

    const loaded = store.loadContextSnapshot(session.id)!
    expect(loaded.version).toBe(CONTEXT_SNAPSHOT_VERSION)
    expect(loaded.state?.text).toBe('摘要')
    expect(loaded.tailFrom).toEqual({ messageId: 'a1', step: 0 })
    expect(loaded).not.toHaveProperty('recentMessages')
    expect(JSON.stringify(loaded)).not.toContain('"role":"user"')
  })

  it('persistCompactionSnapshot 找不到会话时返回 false', () => {
    const store = new SessionStore(tmpDir)
    const ok = persistCompactionSnapshot(
      store,
      'sess_missing',
      makeCompactionLedger({ summary: 's' })
    )
    expect(ok).toBe(false)
  })

  it('restoreOrInjectHistory 无账本时 inject 全量历史', () => {
    const store = new SessionStore(tmpDir)
    const session = store.create('/project')
    store.appendMessage(session.id, { id: 'u1', role: 'user', content: '问题', timestamp: 1 })

    const loop = new AgentLoop(new MockModelClient(), new EventBus(), {
      permissionManager: new PermissionManager(),
      systemPrompt: '助手'
    })
    restoreOrInjectHistory(loop, store.load(session.id)!, null)

    const users = loop.getContext()
      .filter(m => m.role === 'user')
      .map(m => extractTextFromContent(m.content))
    expect(users).toContain('问题')
  })

  it('同一档案+账本连续 restore 两次结果相同', () => {
    const store = new SessionStore(tmpDir)
    const session = store.create('/project')
    store.appendMessage(session.id, { id: 'u1', role: 'user', content: '旧问题', timestamp: 1 })
    store.appendMessage(session.id, { id: 'a1', role: 'assistant', content: '旧回复', timestamp: 2 })
    store.appendMessage(session.id, { id: 'u2', role: 'user', content: '最近问题', timestamp: 3 })

    const loaded = store.load(session.id)!
    const ledger = makeCompactionLedger({
      entries: [{
        id: 'c1',
        shadows: {
          from: { messageId: 'u1', step: 0 },
          to: { messageId: 'a1', step: 0 }
        },
        stub: '已折叠旧轮',
        touchedFiles: { paths: [], omittedCount: 0 },
        trigger: 'threshold',
        createdAt: 1
      }],
      state: {
        text: '已折叠旧轮',
        coversThrough: { messageId: 'a1', step: 0 },
        taskVerbatim: null,
        realityLine: '',
        revision: 1
      },
      tailFrom: { messageId: 'u2', step: 0 }
    })
    const first = restoreFromLedger(loaded, ledger, '助手')
    const second = restoreFromLedger(loaded, ledger, '助手')
    expect(first.kind).toBe('restored')
    expect(JSON.stringify(first.messages)).toBe(JSON.stringify(second.messages))
  })

  it('只允许 tailFrom 暂未落盘，条目与状态缺失坐标均判为失效', () => {
    const store = new SessionStore(tmpDir)
    const session = store.create('/project')
    store.appendMessage(session.id, { id: 'u1', role: 'user', content: '问题', timestamp: 1 })
    store.appendMessage(session.id, { id: 'a1', role: 'assistant', content: '回复', timestamp: 2 })
    const loaded = store.load(session.id)!

    expect(classifyLedgerRestore(
      loaded,
      makeCompactionLedger({
        tailFrom: { messageId: 'pending', step: 0 },
        shadows: {
          from: { messageId: 'u1', step: 0 },
          to: { messageId: 'a1', step: 0 }
        }
      })
    ).kind).toBe('empty-tail')

    const missingEntry = makeCompactionLedger({
      tailFrom: { messageId: 'a1', step: 0 },
      state: {
        text: '摘要',
        coversThrough: { messageId: 'a1', step: 0 },
        taskVerbatim: null,
        realityLine: '',
        revision: 1
      }
    })
    expect(classifyLedgerRestore(loaded, missingEntry).kind).toBe('invalid')

    const missingState = makeCompactionLedger({
      entries: [{
        id: 'c1',
        shadows: {
          from: { messageId: 'u1', step: 0 },
          to: { messageId: 'a1', step: 0 }
        },
        stub: '已折叠',
        touchedFiles: { paths: [], omittedCount: 0 },
        trigger: 'threshold',
        createdAt: 1
      }],
      state: {
        text: '摘要',
        coversThrough: { messageId: 'missing', step: 0 },
        taskVerbatim: null,
        realityLine: '',
        revision: 1
      },
      tailFrom: { messageId: 'a1', step: 0 }
    })

    const invalidEntryStep = makeCompactionLedger({
      shadows: {
        from: { messageId: 'u1', step: 1 },
        to: { messageId: 'a1', step: 0 }
      },
      tailFrom: { messageId: 'a1', step: 0 }
    })
    expect(classifyLedgerRestore(loaded, invalidEntryStep).kind).toBe('invalid')

    const invalidTailStep = makeCompactionLedger({
      shadows: {
        from: { messageId: 'u1', step: 0 },
        to: { messageId: 'a1', step: 0 }
      },
      tailFrom: { messageId: 'a1', step: 1 }
    })
    expect(classifyLedgerRestore(loaded, invalidTailStep).kind).toBe('invalid')
    expect(classifyLedgerRestore(loaded, missingState).kind).toBe('invalid')
  })
})
