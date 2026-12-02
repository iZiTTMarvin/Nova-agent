import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { SessionStore } from '../../../../src/runtime/sessions/SessionStore'
import { resetSessionIndexHostForTests } from '../../../../src/runtime/sessions/SessionIndexHost'
import { persistCompactionSnapshot } from '../../../../src/runtime/sessions/contextSnapshot'
import { makeCompactionLedger } from '../../../../src/test-support/builders/compactionLedger'
import { historyReadTool } from '../../../../src/runtime/tools/historyRead'
import { archiveReadTool } from '../../../../src/runtime/tools/archiveRead'
import { ArtifactStore } from '../../../../src/runtime/artifacts/ArtifactStore'
import { createReadState } from '../../../../src/runtime/tools/editTool'
import { ACTIVE_TOOL_RESULT_MAX_TOKENS } from '../../../../src/runtime/request-projection'
import { CHARS_PER_TOKEN } from '../../../../src/runtime/agent/tokenEstimator'
import type { ToolContext } from '../../../../src/runtime/tools/types'
import { createAgentContext, getEffectiveToolDefinitions } from '../../../../src/runtime/agent/core/AgentContext'
import { ToolRegistry } from '../../../../src/runtime/tools/ToolRegistry'
import { createRunCoordinator } from '../../../../src/runtime/run'
import { selectActiveTurnDraft } from '../../../../src/runtime/sessions'

describe('history_read', () => {
  let tmpDir: string
  let store: SessionStore
  let artifacts: ArtifactStore

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'history-read-'))
    store = new SessionStore(tmpDir)
    artifacts = new ArtifactStore(tmpDir)
  })

  afterEach(() => {
    resetSessionIndexHostForTests()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function toolContext(sessionId: string): ToolContext {
    return {
      workingDir: tmpDir,
      readState: createReadState(),
      sessionStore: store,
      sessionId,
      artifactStore: artifacts
    }
  }

  it('同一轮调用能回读已折叠的草稿工具结果，其他分支的草稿不可见', async () => {
    const { id } = store.create(tmpDir)
    store.appendMessage(id, { id: 'u', role: 'user', content: '开始', timestamp: 1 })
    const coordinator = createRunCoordinator(tmpDir)
    const { runId } = coordinator.startRun({ kind: 'agent', sessionId: id, workspaceId: tmpDir })
    coordinator.markRunning(runId, 'draft-assistant')
    coordinator.bindExecutionGeneration(runId, 1)
    coordinator.upsertTurnDraft(runId, { messageId: 'draft-assistant',
      userDelivery: { userMessageId: 'u', sessionPrefix: null, modeInstruction: '' },
      blocks: [
        { type: 'text', content: '读取证据', responseStep: 0 },
        { type: 'tool', toolCallId: 'read-1', toolName: 'read', responseStep: 0, arguments: { path: 'a.txt' },
          status: 'success', result: 'READ_ONLY_FROM_ACTIVE_DRAFT' },
        { type: 'text', content: '继续', responseStep: 1 }
      ] })
    persistCompactionSnapshot(store, id, makeCompactionLedger({
      shadows: { from: { messageId: 'u', step: 0 }, to: { messageId: 'draft-assistant', step: 0 } },
      tailFrom: { messageId: 'draft-assistant', step: 1 }
    }))
    const context = { ...toolContext(id),
      readActiveTurnDraft: () => selectActiveTurnDraft(coordinator.getSnapshot(runId), id, { runId, executionGeneration: 1 }) }
    const operation = { operation: 'search', query: 'READ_ONLY_FROM_ACTIVE_DRAFT' }
    const found = await historyReadTool.execute(operation, context)
    expect(JSON.parse(found.output)).toMatchObject({ matched: 1 })
    store.setCurrentLeaf(id, null)
    store.appendMessage(id, { id: 'other', role: 'user', content: '另一条分支', timestamp: 2 })
    const hidden = await historyReadTool.execute(operation, context)
    expect(JSON.parse(hidden.output)).toMatchObject({ matched: 0 })
  })

  it('折叠区间按工具参数搜索并回读同一行，屏蔽凭据和推理', async () => {
    const { id } = store.create(tmpDir)
    store.appendMessage(id, { id: 'u', role: 'user', content: '读取文件', timestamp: 1 })
    store.appendMessage(id, { id: 'a', role: 'assistant', content: '', timestamp: 2, blocks: [
      { type: 'thinking', content: 'PRIVATE_REASONING_FIXTURE', responseStep: 0 },
      { type: 'tool', toolName: 'read', toolCallId: 'call-path', responseStep: 0, status: 'success', result: 'result OK',
        arguments: { path: 'SOURCE_ONLY_PATH', headers: { Authorization: 'PRIVATE_BEARER_FIXTURE' } } }
    ] })
    store.appendMessage(id, { id: 'tail', role: 'user', content: '继续', timestamp: 3 })
    persistCompactionSnapshot(store, id, makeCompactionLedger({
      shadows: { from: { messageId: 'u', step: 0 }, to: { messageId: 'a', step: 0 } },
      tailFrom: { messageId: 'tail', step: 0 }
    }))
    const context = toolContext(id)
    const found = await historyReadTool.execute({ operation: 'search', query: 'SOURCE_ONLY_PATH' }, context)
    const search: { matched: number; matches: Array<{ line: number; content: string }> } = JSON.parse(found.output)
    expect(search.matched).toBe(1)
    const [match] = search.matches
    expect(match.content).toContain('read')
    expect(match.content).toContain('call-path')
    const read = await historyReadTool.execute({ operation: 'read', offset: match.line, limit: 4 }, context)
    const page: { lines: string[] } = JSON.parse(read.output)
    expect(page.lines[0]).toBe(match.content)
    expect(read.output).toContain('result OK')
    expect(read.output).not.toContain('PRIVATE_BEARER_FIXTURE')
    expect(read.output).not.toContain('PRIVATE_REASONING_FIXTURE')
  })

  it('能读到只存在于被取代 state 覆盖区间的原文', async () => {
    const session = store.create(tmpDir)
    store.appendMessage(session.id, {
      id: 'u-secret',
      role: 'user',
      content: 'SECRET_FOLDED_TASK',
      timestamp: 1
    })
    store.appendMessage(session.id, {
      id: 'a-secret',
      role: 'assistant',
      content: 'folded assistant',
      timestamp: 2
    })
    store.appendMessage(session.id, {
      id: 'u-tail',
      role: 'user',
      content: 'tail only',
      timestamp: 3
    })
    persistCompactionSnapshot(
      store,
      session.id,
      makeCompactionLedger({
        summary: 'new state without secret',
        entries: [
          {
            id: 'c1',
            shadows: {
              from: { messageId: 'u-secret', step: 0 },
              to: { messageId: 'a-secret', step: 0 }
            },
            stub: 'folded',
            touchedFiles: { paths: [], omittedCount: 0 },
            trigger: 'threshold',
            createdAt: 1
          }
        ],
        tailFrom: { messageId: 'u-tail', step: 0 }
      })
    )

    const search = await historyReadTool.execute(
      { operation: 'search', query: 'SECRET_FOLDED_TASK' },
      toolContext(session.id)
    )
    expect(search.success).toBe(true)
    const parsed = JSON.parse(search.output) as { matched: number; scanned: number }
    expect(parsed.scanned).toBeGreaterThan(0)
    expect(parsed.matched).toBeGreaterThan(0)

    const unknown = await historyReadTool.execute(
      { operation: 'read', checkpoint: 'c99' },
      toolContext(session.id)
    )
    expect(unknown.success).toBe(false)
    expect(unknown.error).toBe('unknown_checkpoint')
    expect(JSON.parse(unknown.output).code).toBe('unknown_checkpoint')
  })

  it('大工具结果走占位符，archive_read 可读全文', async () => {
    const session = store.create(tmpDir)
    const hugeLines = Array.from({ length: 80 }, (_, i) =>
      i === 9 ? 'UNIQUE_FULL_BODY' : 'z'.repeat(120)
    )
    const huge = hugeLines.join('\n')
    store.appendMessage(session.id, {
      id: 'u1',
      role: 'user',
      content: 'read it',
      timestamp: 1
    })
    store.appendMessage(session.id, {
      id: 'a1',
      role: 'assistant',
      content: '',
      timestamp: 2,
      toolCalls: [{ id: 'call-big', name: 'read', arguments: '{}', result: huge }]
    })
    persistCompactionSnapshot(
      store,
      session.id,
      makeCompactionLedger({
        summary: 'state',
        entries: [
          {
            id: 'c1',
            shadows: {
              from: { messageId: 'u1', step: 0 },
              to: { messageId: 'a1', step: 0 }
            },
            stub: 'folded',
            touchedFiles: { paths: [], omittedCount: 0 },
            trigger: 'threshold',
            createdAt: 1
          }
        ]
      })
    )

    const read = await historyReadTool.execute(
      { operation: 'read', checkpoint: 'c1' },
      toolContext(session.id)
    )
    expect(read.success).toBe(true)
    expect(read.output).not.toContain('UNIQUE_FULL_BODY')
    const payload = JSON.parse(read.output) as { lines: string[] }
    const toolLine = payload.lines.find(line => line.includes('resourceRef'))
    expect(toolLine).toBeTruthy()
    const placeholder = JSON.parse(toolLine!.slice(toolLine!.indexOf('{'))) as { resourceRef: string }
    expect(placeholder.resourceRef).toMatch(/^artifact:\/\//)
    const archived = await archiveReadTool.execute(
      { ref: placeholder.resourceRef, operation: 'read', offset: 1, limit: 20 },
      toolContext(session.id)
    )
    expect(archived.success).toBe(true)
    expect(archived.output).toContain('UNIQUE_FULL_BODY')
  })

  it('账本为空时有效工具列表不含 history_read', () => {
    const registry = new ToolRegistry()
    registry.register(historyReadTool)
    const ctx = createAgentContext({
      readState: createReadState(),
      toolRegistry: registry,
      compactionState: null
    })
    expect(getEffectiveToolDefinitions(ctx).map(def => def.name)).not.toContain('history_read')

    ctx.compactionState = makeCompactionLedger({ entryCount: 1 })
    expect(getEffectiveToolDefinitions(ctx).map(def => def.name)).toContain('history_read')
  })
})
