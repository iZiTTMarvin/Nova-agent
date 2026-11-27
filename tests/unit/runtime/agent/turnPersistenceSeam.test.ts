/**
 * 真实模块组合的运行持久化接缝回归测试。
 * 不 mock RunCoordinator、RunStore、AgentLoop、EventBus 或 AgentTurnExecutor，
 * 直接检验 snapshot.json 被持续占用（EPERM）时的中止、副作用防护与解锁恢复。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { atomicWriteFileSync } from '../../../../src/runtime/storage/atomicFile'
import { AgentLoop } from '../../../../src/runtime/agent/AgentLoop'
import { EventBus } from '../../../../src/runtime/agent/EventBus'
import { PermissionManager } from '../../../../src/runtime/permissions/PermissionManager'
import { ToolRegistry } from '../../../../src/runtime/tools/ToolRegistry'
import { RunCoordinator, RunExecutionRegistry, RunStore } from '../../../../src/runtime/run'
import {
  AgentTurnExecutor,
  agentRoute,
  applyAgentEventToRun,
  type AgentTurnRunRefs
} from '../../../../src/runtime/agent/turn'
import { encodeLocalPersistenceError } from '../../../../src/shared/session/terminalErrorBlocks'
import type { ModelClient } from '../../../../src/runtime/model/ModelClient'
import type { ChatEvent } from '../../../../src/runtime/model/types'
import type { RunSnapshot } from '../../../../src/shared/run/types'

describe('真实组合：运行状态写盘失败不静默丢数据且不执行未记账副作用', () => {
  let tmpDir: string
  let workspaceDir: string
  let runsDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-seam-'))
    workspaceDir = path.join(tmpDir, 'workspace')
    runsDir = path.join(tmpDir, 'runs')
    fs.mkdirSync(workspaceDir, { recursive: true })
    fs.mkdirSync(runsDir, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  async function runSeamTurn(opts: {
    coordinator: RunCoordinator
    registry: RunExecutionRegistry
    client: ModelClient
    toolRegistry: ToolRegistry
    sessionId: string
    prompt: string
  }) {
    const eventBus = new EventBus()
    const loop = new AgentLoop(opts.client, eventBus, {
      workingDir: workspaceDir,
      permissionMode: 'full_access',
      permissionManager: new PermissionManager()
    })
    loop.setToolRegistry(opts.toolRegistry)

    const runRefs: AgentTurnRunRefs = {
      runId: '',
      resourceOwnerRunId: '',
      executionGeneration: 0
    }
    let persistenceFailure: { error: unknown; messageId: string } | null = null
    const forwardedErrors: string[] = []

    loop.getEventBus().on(event => {
      if (persistenceFailure) return
      if (!opts.coordinator.isExecutionCurrent(runRefs.runId, runRefs.executionGeneration)) return
      try {
        applyAgentEventToRun(
          {
            runCoordinator: opts.coordinator,
            runId: runRefs.runId,
            resourceOwnerRunId: runRefs.resourceOwnerRunId,
            sessionId: opts.sessionId
          },
          event,
          () => {
            opts.coordinator.touchHeartbeat(runRefs.runId)
          }
        )
      } catch (error) {
        persistenceFailure = {
          error,
          messageId: 'messageId' in event && typeof event.messageId === 'string' ? event.messageId : ''
        }
        loop.cancel()
      }
    })

    const executor = new AgentTurnExecutor(opts.coordinator, opts.registry)
    const result = await executor.execute({
      agentLoop: loop,
      task: opts.prompt,
      route: agentRoute(),
      sessionId: opts.sessionId,
      workingDirectory: workspaceDir,
      isolation: 'shared',
      runRefs,
      resolveOutcome: outcome => {
        if (!persistenceFailure) return outcome
        const encoded = encodeLocalPersistenceError(persistenceFailure.error)
        forwardedErrors.push(encoded)
        return { status: 'interrupted', reason: encoded }
      }
    })
    loop.dispose()
    return { result, forwardedErrors }
  }

  it('message_bound 写盘 EPERM 时立即中止：0 次模型请求、0 次副作用，且发布 interrupted 终态', async () => {
    const published: RunSnapshot[] = []
    let snapshotWrites = 0
    const store = new RunStore({
      runsRoot: runsDir,
      writeSnapshot: (filePath, content) => {
        snapshotWrites += 1
        // 前 3 次对应 startRun / bindExecutionGeneration / markRunning；第 4 次（message_bound）起持续加锁
        if (snapshotWrites >= 4) {
          throw Object.assign(new Error('EPERM: snapshot locked'), { code: 'EPERM' })
        }
        atomicWriteFileSync(filePath, content, 'utf8')
      }
    })
    const coordinator = new RunCoordinator({ store, onSnapshot: snap => published.push(snap) })
    const registry = new RunExecutionRegistry()

    let modelCalls = 0
    const client: ModelClient = {
      async *chat(): AsyncIterable<ChatEvent> {
        modelCalls += 1
        yield { type: 'text_delta', delta: 'should never run' }
        yield { type: 'message_end', finishReason: 'stop' }
      },
      updateConfig: () => {}
    }

    const toolRegistry = new ToolRegistry()

    const { result, forwardedErrors } = await runSeamTurn({
      coordinator,
      registry,
      client,
      toolRegistry,
      sessionId: 'sess_early_lock',
      prompt: 'hi'
    })

    expect(modelCalls).toBe(0)
    expect(result.outcome.status).toBe('interrupted')
    expect(forwardedErrors).toHaveLength(1)
    expect(forwardedErrors[0]).toMatch(/^LocalPersistenceError:/)
    expect(published.at(-1)?.status).toBe('interrupted')
  })

  it('tool_call 写盘 EPERM 时中止在工具执行前，不产生未记账文件副作用；解锁后重跑成功一次', async () => {
    const published: RunSnapshot[] = []
    let lockedOnTool = true
    let snapshotWrites = 0
    const store = new RunStore({
      runsRoot: runsDir,
      writeSnapshot: (filePath, content) => {
        if (lockedOnTool) {
          snapshotWrites += 1
          // 放行 startRun / bindExecutionGeneration / markRunning / message_bound / heartbeat，
          // 在 tool_call 合批提交（第 6 次）开始持续锁盘
          if (snapshotWrites >= 6) {
            throw Object.assign(new Error('EPERM: tool snapshot locked'), { code: 'EPERM' })
          }
        }
        atomicWriteFileSync(filePath, content, 'utf8')
      }
    })
    const coordinator = new RunCoordinator({ store, onSnapshot: snap => published.push(snap) })
    const registry = new RunExecutionRegistry()

    const targetFile = path.join(workspaceDir, 'delivered.txt')
    let writeExecutions = 0
    const toolRegistry = new ToolRegistry()
    toolRegistry.register({
      name: 'write_marker',
      description: 'write marker file',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        writeExecutions += 1
        fs.writeFileSync(targetFile, 'ok', 'utf8')
        return { success: true, output: 'written' }
      }
    })

    let turnCall = 0
    const client: ModelClient = {
      async *chat(): AsyncIterable<ChatEvent> {
        turnCall += 1
        if (turnCall === 1 || turnCall === 2) {
          yield {
            type: 'tool_call',
            toolCall: { id: `tc_${turnCall}`, name: 'write_marker', arguments: '{}' }
          }
          yield { type: 'message_end', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: '交付完成' }
        yield { type: 'message_end', finishReason: 'stop' }
      },
      updateConfig: () => {}
    }

    const first = await runSeamTurn({
      coordinator,
      registry,
      client,
      toolRegistry,
      sessionId: 'sess_tool_lock',
      prompt: '写文件'
    })

    expect(first.result.outcome.status).toBe('interrupted')
    expect(first.forwardedErrors).toHaveLength(1)
    expect(writeExecutions).toBe(0)
    expect(fs.existsSync(targetFile)).toBe(false)
    expect(published.at(-1)?.status).toBe('interrupted')

    // 解锁后重跑：工具准确执行一次，磁盘与终态一致
    lockedOnTool = false
    const second = await runSeamTurn({
      coordinator,
      registry,
      client,
      toolRegistry,
      sessionId: 'sess_tool_lock',
      prompt: '写文件'
    })

    expect(second.result.outcome.status).toBe('completed')
    expect(second.forwardedErrors).toHaveLength(0)
    expect(writeExecutions).toBe(1)
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('ok')
    expect(published.at(-1)?.status).toBe('completed')
  })
})
