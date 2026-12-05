import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunCoordinator } from '../../../../src/runtime/run/RunCoordinator'
import { RunStore } from '../../../../src/runtime/run/RunStore'
import { RunExecutionRegistry } from '../../../../src/runtime/run/RunExecutionRegistry'
import { RunTreeBudgetLedger } from '../../../../src/runtime/run/RunTreeBudgetLedger'
import { AgentLoop, EventBus } from '../../../../src/runtime/agent'
import { StreamProcessor } from '../../../../src/runtime/agent/stream/StreamProcessor'
import { createAgentContext } from '../../../../src/runtime/agent/core/AgentContext'
import { RecoveryStateMachine } from '../../../../src/runtime/agent/recovery/RecoveryStateMachine'
import { CacheDiagnostics } from '../../../../src/runtime/model/cacheDiagnostics'
import { HookManager } from '../../../../src/runtime/agent/core/HookManager'
import { ModelClientPool } from '../../../../src/runtime/model/ModelClientPool'
import { createReadState } from '../../../../src/runtime/tools/editTool'
import { AgentTurnExecutor, agentRoute } from '../../../../src/runtime/agent/turn'
import { PermissionManager } from '../../../../src/runtime/permissions/PermissionManager'
import { ToolRegistry } from '../../../../src/runtime/tools/ToolRegistry'
import type { ModelClient } from '../../../../src/runtime/model/ModelClient'
import type { ChatEvent } from '../../../../src/runtime/model/types'

let tempRoot: string

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'nova-budget-tree-'))
})

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('RunTreeBudgetLedger 与 RunCoordinator 任务树预算上限', () => {
  it('按顶层根 run 归集主任务与多层子代理用量，不同任务树严格隔离', () => {
    const coordinator = new RunCoordinator({ store: new RunStore({ runsRoot: tempRoot }) })
    const rootA = coordinator.startRun({ kind: 'agent_turn', workspaceId: 'ws1', sessionId: 'sess-a' })
    const childA1 = coordinator.startRun({
      kind: 'subagent_turn',
      workspaceId: 'ws1',
      sessionId: 'sess-a-sub1',
      dispatch: {
        version: 1,
        parentSessionId: 'sess-a',
        parentRunId: rootA.runId,
        parentMessageId: 'msg-a',
        callKind: 'task',
        execution: 'background_read_only',
        topParentSessionId: 'sess-a'
      }
    })
    const grandChildA2 = coordinator.startRun({
      kind: 'subagent_turn',
      workspaceId: 'ws1',
      sessionId: 'sess-a-sub2',
      dispatch: {
        version: 1,
        parentSessionId: 'sess-a-sub1',
        parentRunId: childA1.runId,
        parentMessageId: 'msg-a1',
        callKind: 'task',
        execution: 'background_read_only',
        topParentSessionId: 'sess-a'
      }
    })
    const rootB = coordinator.startRun({ kind: 'agent_turn', workspaceId: 'ws1', sessionId: 'sess-b' })

    expect(coordinator.resolveTreeRootRunId(rootA.runId)).toBe(rootA.runId)
    expect(coordinator.resolveTreeRootRunId(childA1.runId)).toBe(rootA.runId)
    expect(coordinator.resolveTreeRootRunId(grandChildA2.runId)).toBe(rootA.runId)
    expect(coordinator.resolveTreeRootRunId(rootB.runId)).toBe(rootB.runId)

    coordinator.configureRunTreeBudget(rootA.runId, { maxTotalTokens: 1_000, maxRequests: 5, maxSteps: 10 })
    coordinator.configureRunTreeBudget(rootB.runId, { maxTotalTokens: 1_000, maxRequests: 5 })

    // 主任务、子代理、孙代理共享树 A 额度并保留各自归属
    expect(coordinator.reserveRunBudget(rootA.runId, { requestId: 'r1', estimatedTokens: 400, steps: 1 }).allowed).toBe(true)
    coordinator.settleRunBudget(rootA.runId, 'r1', { actualTokens: 450 })

    expect(coordinator.reserveRunBudget(childA1.runId, { requestId: 'r2', estimatedTokens: 300, steps: 2 }).allowed).toBe(true)
    coordinator.settleRunBudget(childA1.runId, 'r2', { actualTokens: 350 })

    // 重复 settle 幂等，不复扣
    coordinator.settleRunBudget(childA1.runId, 'r2', { actualTokens: 350 })

    expect(coordinator.reserveRunBudget(grandChildA2.runId, { requestId: 'r3', estimatedTokens: 200, steps: 1 }).allowed).toBe(true)
    coordinator.settleRunBudget(grandChildA2.runId, 'r3', { actualTokens: 220 })

    const snapA = coordinator.getRunTreeBudget(grandChildA2.runId)!
    expect(snapA.exhausted).toBe(true)
    expect(snapA.exhaustedReason).toBe('tokens_exceeded')
    expect(snapA.usedTokens).toBe(1_020)
    expect(snapA.usedRequests).toBe(3)
    expect(snapA.usedSteps).toBe(4)
    expect(snapA.byRunId[rootA.runId]).toEqual({ runId: rootA.runId, tokens: 450, requests: 1, steps: 1 })
    expect(snapA.byRunId[childA1.runId]).toEqual({ runId: childA1.runId, tokens: 350, requests: 1, steps: 2 })
    expect(snapA.byRunId[grandChildA2.runId]).toEqual({ runId: grandChildA2.runId, tokens: 220, requests: 1, steps: 1 })

    // 树 A 耗尽后，树 A 任意节点被拒，但树 B 丝毫不受影响
    expect(coordinator.reserveRunBudget(rootA.runId, { requestId: 'r4', estimatedTokens: 10 })).toMatchObject({
      allowed: false,
      reason: 'tokens_exceeded'
    })
    expect(coordinator.reserveRunBudget(rootB.runId, { requestId: 'b1', estimatedTokens: 500 }).allowed).toBe(true)
  })

  it('并发扣减与停止压测：请求零越界，在途 token 越界严格受 maxConcurrentInflight 上界约束', async () => {
    const ledger = new RunTreeBudgetLedger()
    const maxTotalTokens = 2_000
    const maxRequests = 12
    const maxConcurrentInflight = 2
    const singleRequestEstimate = 400
    const singleRequestActual = 550 // 每次比估算多 150 token

    ledger.configure('tree-stress', {
      maxTotalTokens,
      maxRequests,
      maxConcurrentInflight
    })

    let exhaustedCallbackCount = 0
    ledger.onExhausted('tree-stress', () => {
      exhaustedCallbackCount += 1
    })

    let admitted = 0
    let rejected = 0
    const workers = Array.from({ length: 32 }, (_, idx) => (async () => {
      const runId = idx % 4 === 0 ? 'tree-stress' : `child-${idx % 4}`
      for (let round = 0; round < 3; round += 1) {
        const requestId = `req-${idx}-${round}`
        const res = ledger.reserve('tree-stress', {
          runId,
          requestId,
          estimatedTokens: singleRequestEstimate,
          steps: 1
        })
        if (!res.allowed) {
          rejected += 1
          if (res.reason === 'inflight_limit') {
            await new Promise(resolve => setTimeout(resolve, 2))
            continue
          }
          break
        }
        admitted += 1
        await new Promise(resolve => setTimeout(resolve, (idx % 3) + 1))
        ledger.settle('tree-stress', requestId, { actualTokens: singleRequestActual })
      }
    })())

    await Promise.all(workers)
    const final = ledger.getSnapshot('tree-stress')!

    expect(final.exhausted).toBe(true)
    expect(exhaustedCallbackCount).toBe(1)
    expect(final.inflightRequests).toBe(0)
    expect(final.reservedTokens).toBe(0)
    expect(final.usedRequests).toBe(admitted)
    expect(final.usedRequests).toBeLessThanOrEqual(maxRequests)
    expect(rejected).toBeGreaterThan(0)
    // 在途并发越界量严格不超过 maxConcurrentInflight × 单次估算差值（且总用量绝不失控）
    const maxTheoreticalOvershoot = maxConcurrentInflight * (singleRequestActual - singleRequestEstimate) + singleRequestActual
    expect(final.usedTokens - maxTotalTokens).toBeLessThanOrEqual(maxTheoreticalOvershoot)
  })

  it('取消退还预留且不破坏 RunCoordinator 现有取消、重启对账与子代理交接契约', () => {
    const store = new RunStore({ runsRoot: tempRoot })
    const coordinator = new RunCoordinator({ store })
    const root = coordinator.startRun({ kind: 'agent_turn', workspaceId: 'ws1', sessionId: 'sess-main' })
    coordinator.markRunning(root.runId, 'msg-1')
    const child = coordinator.startRun({
      kind: 'subagent_turn',
      workspaceId: 'ws1',
      sessionId: 'sess-child',
      dispatch: {
        version: 1,
        parentSessionId: 'sess-main',
        parentRunId: root.runId,
        parentMessageId: 'msg-1',
        callKind: 'task',
        execution: 'background_read_only',
        topParentSessionId: 'sess-main'
      }
    })
    coordinator.markRunning(child.runId, 'msg-child')
    coordinator.configureRunTreeBudget(root.runId, { maxTotalTokens: 500, maxRequests: 2 })

    // 预约后被用户取消 → release 退还额度，后续重新发起仍可用满 2 次配额
    expect(coordinator.reserveRunBudget(child.runId, { requestId: 'cancelled-req', estimatedTokens: 450 }).allowed).toBe(true)
    coordinator.releaseRunBudget(child.runId, 'cancelled-req')
    const afterRelease = coordinator.getRunTreeBudget(root.runId)!
    expect(afterRelease.reservedTokens).toBe(0)
    expect(afterRelease.usedRequests).toBe(0)

    // 子代理正常完成并保持 terminal 唯一性；重启后 RunCoordinator 对账按原契约收敛
    const childDone = coordinator.commitTerminal({
      runId: child.runId,
      status: 'completed',
      reason: 'child finished cleanly'
    })
    expect(childDone?.status).toBe('completed')

    // 模拟崩溃重启：主 run 仍 running → 启动对账标为 interrupted，子代理已完成状态与交接字段完整保留
    const restarted = new RunCoordinator({ store: new RunStore({ runsRoot: tempRoot }) })
    const interrupted = restarted.reconcileOnStartup()
    expect(interrupted.map(s => s.runId)).toEqual([root.runId])
    expect(restarted.getSnapshot(child.runId)?.status).toBe('completed')
    expect(restarted.getSnapshot(child.runId)?.dispatch?.parentRunId).toBe(root.runId)
  })

  it('主代理与子代理通过 AgentTurnExecutor 真实发起模型请求时共享预算并阻断超额请求', async () => {
    const coordinator = new RunCoordinator({ store: new RunStore({ runsRoot: tempRoot }) })
    const executionRegistry = new RunExecutionRegistry()
    const turnExecutor = new AgentTurnExecutor(coordinator, executionRegistry)

    let upstreamCalls = 0
    const makeModelClient = (behavior: 'tool_loop' | 'single_answer'): ModelClient => ({
      chat() {
        upstreamCalls += 1
        const currentCall = upstreamCalls
        return (async function* (): AsyncIterable<ChatEvent> {
          yield {
            type: 'usage',
            usage: {
              inputTokens: 120,
              outputTokens: 30,
              uncachedInputTokens: 120,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              cachedTokens: 0,
              cacheReadReport: 'unreported'
            },
            source: 'provider_reported'
          }
          if (behavior === 'tool_loop') {
            yield {
              type: 'tool_call',
              toolCall: {
                id: `tc-${currentCall}`,
                name: 'noop_echo',
                arguments: JSON.stringify({ msg: `step-${currentCall}` })
              }
            }
            yield { type: 'message_end', finishReason: 'tool_calls' }
            return
          }
          yield { type: 'text_delta', delta: `answer-${currentCall}` }
          yield { type: 'message_end', finishReason: 'stop' }
        })()
      },
      updateConfig() {}
    })

    const makeLoop = (client: ModelClient) => {
      const registry = new ToolRegistry()
      registry.register({
        name: 'noop_echo',
        description: 'echo',
        parameters: { type: 'object', properties: { msg: { type: 'string' } } },
        executionMode: 'sequential',
        execute: async (args) => ({ success: true, output: String(args.msg ?? '') })
      })
      const loop = new AgentLoop(client, new EventBus(), {
        permissionManager: new PermissionManager(),
        permissionMode: 'full_access',
        maxToolRounds: 10
      })
      loop.setToolRegistry(registry)
      loop.setWorkingDir(tempRoot)
      loop.setWorkspaceRoot(tempRoot)
      return loop
    }

    // 1. 根 run 配置整棵任务树最多允许 2 次真实模型请求
    const parentLoop = makeLoop(makeModelClient('single_answer'))
    const parentRes = await turnExecutor.execute({
      agentLoop: parentLoop,
      task: 'main step 1',
      route: agentRoute(),
      sessionId: 'sess-main',
      workingDirectory: tempRoot,
      isolation: 'shared',
      budgetLimit: { maxRequests: 2, maxTotalTokens: 10_000 }
    })
    expect(parentRes.outcome.status).toBe('completed')
    expect(upstreamCalls).toBe(1)

    // 2. 子代理挂靠同一根 run，工具循环会尝试连续发多轮请求：
    //    第 1 轮（全树第 2 次请求）放行并结算，第 2 轮（全树第 3 次请求）在调用 modelPool.chat 前被硬拦截
    const childLoop = makeLoop(makeModelClient('tool_loop'))
    const childRes = await turnExecutor.execute({
      agentLoop: childLoop,
      task: 'child work',
      route: agentRoute(),
      sessionId: 'sess-child',
      workingDirectory: tempRoot,
      isolation: 'readonly',
      dispatch: {
        version: 1,
        parentSessionId: 'sess-main',
        parentRunId: parentRes.runId,
        parentMessageId: 'msg-parent',
        callKind: 'task',
        execution: 'background_read_only',
        topParentSessionId: 'sess-main'
      }
    })

    expect(childRes.outcome.status).toBe('failed')
    if (childRes.outcome.status === 'failed') {
      expect(childRes.outcome.error.message).toContain('任务树模型请求次数预算已耗尽')
    }
    // 硬不变量：上游模型客户端真实收到请求数严格 === 2（0 越界）
    expect(upstreamCalls).toBe(2)

    const budget = coordinator.getRunTreeBudget(parentRes.runId)!
    expect(budget.usedRequests).toBe(2)
    expect(budget.inflightRequests).toBe(0)
    expect(budget.usedTokens).toBe(300)
    expect(budget.exhausted).toBe(true)
    expect(budget.exhaustedReason).toBe('requests_exceeded')
    expect(budget.byRunId[parentRes.runId]).toMatchObject({ requests: 1, tokens: 150 })
    expect(budget.byRunId[childRes.runId]).toMatchObject({ requests: 1, tokens: 150 })

    parentLoop.dispose()
    childLoop.dispose()
  })

  it('StreamProcessor 在 Symbol.asyncIterator 或流后兜底解析抛错时必归还在途预算，不泄漏 inflightRequests', async () => {
    const ledger = new RunTreeBudgetLedger()
    ledger.configure('root-escape', { maxRequests: 5, maxConcurrentInflight: 1 })
    const budgetGuard = {
      reserve: (input: { runId?: string | null; requestId: string; estimatedTokens?: number; steps?: number }) => {
        const res = ledger.reserve('root-escape', {
          runId: input.runId ?? 'root-escape',
          requestId: input.requestId,
          estimatedTokens: input.estimatedTokens,
          steps: input.steps
        })
        return res.allowed ? { allowed: true as const } : { allowed: false as const, reason: res.reason }
      },
      settle: (input: { runId?: string | null; requestId: string; actualTokens: number; steps?: number }) => {
        ledger.settle('root-escape', input.requestId, { actualTokens: input.actualTokens, steps: input.steps })
      },
      release: (input: { runId?: string | null; requestId: string }) => {
        ledger.release('root-escape', input.requestId)
      }
    }

    const baseCtx = createAgentContext({ readState: createReadState(), runId: 'root-escape', dialect: 'native' })
    const dummySummaryProjection = {
      project: async () => [],
      replayPrefix: async () => []
    } as unknown as Parameters<StreamProcessor['run']>[0]['summaryProjection']

    // 1. stream[Symbol.asyncIterator]() 同步抛错 → 必释放占位
    const badIterClient: ModelClient = {
      chat() {
        return {
          [Symbol.asyncIterator]() {
            throw new Error('sync iterator init failed')
          }
        }
      },
      updateConfig() {}
    }
    const sp1 = new StreamProcessor({
      modelPool: new ModelClientPool({
        primary: badIterClient,
        primaryConfig: { baseUrl: 'http://fake', apiKey: 'k', modelId: 'm' }
      }),
      recovery: new RecoveryStateMachine(),
      cacheDiagnostics: new CacheDiagnostics(),
      emit: () => {},
      emitContextBreakdown: () => {},
      runOverflowCompaction: async () => false,
      hookManager: new HookManager(new EventBus()),
      requestBudgetGuard: budgetGuard
    })
    await expect(sp1.run({
      messageId: 'm1',
      chatMessages: [{ role: 'user', content: 'hi' }],
      nativeTools: undefined,
      context: baseCtx,
      signal: undefined,
      summaryProjection: dummySummaryProjection,
      isCancelled: () => false,
      sleep: async () => {}
    })).rejects.toThrow('sync iterator init failed')
    expect(ledger.getSnapshot('root-escape')).toMatchObject({ inflightRequests: 0, reservedTokens: 0 })

    // 2. 流结束后 applyFallbackParse 触发 emit 同步抛错 → 外层 finally 必释放占位，maxConcurrentInflight=1 不死锁
    const fallbackClient: ModelClient = {
      chat() {
        return (async function* (): AsyncIterable<ChatEvent> {
          yield {
            type: 'text_delta',
            delta: '<tool_call>{"name":"ls","arguments":{"path":"."}}</tool_call>'
          }
          yield { type: 'message_end', finishReason: 'stop' }
        })()
      },
      updateConfig() {}
    }
    const sp2 = new StreamProcessor({
      modelPool: new ModelClientPool({
        primary: fallbackClient,
        primaryConfig: { baseUrl: 'http://fake', apiKey: 'k', modelId: 'm' }
      }),
      recovery: new RecoveryStateMachine(),
      cacheDiagnostics: new CacheDiagnostics(),
      emit: (ev) => {
        if (ev.type === 'tool_call_start') throw new Error('post-stream listener exploded')
      },
      emitContextBreakdown: () => {},
      runOverflowCompaction: async () => false,
      hookManager: new HookManager(new EventBus()),
      requestBudgetGuard: budgetGuard
    })
    await expect(sp2.run({
      messageId: 'm2',
      chatMessages: [{ role: 'user', content: 'hi' }],
      nativeTools: undefined,
      context: baseCtx,
      signal: undefined,
      summaryProjection: dummySummaryProjection,
      isCancelled: () => false,
      sleep: async () => {}
    })).rejects.toThrow('post-stream listener exploded')
    expect(ledger.getSnapshot('root-escape')).toMatchObject({ inflightRequests: 0, reservedTokens: 0 })

    // 后续请求在 maxConcurrentInflight = 1 下仍可正常预留，证明无死锁
    expect(ledger.reserve('root-escape', { runId: 'root-escape', requestId: 'after-recovery' }).allowed).toBe(true)
  })
})
