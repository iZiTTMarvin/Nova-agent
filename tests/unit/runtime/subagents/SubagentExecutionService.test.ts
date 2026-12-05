import fs, { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { AgentLoop } from '../../../../src/runtime/agent'
import { EventBus } from '../../../../src/runtime/agent'
import { AgentTurnExecutor } from '../../../../src/runtime/agent/turn'
import {
  createRunCoordinator,
  RunExecutionRegistry
} from '../../../../src/runtime/run'
import { SessionStore, deriveChildSessionId } from '../../../../src/runtime/sessions'
import {
  SubagentExecutionService,
  SubagentLifecycleCoordinator,
  SubagentNicknameAllocator,
  SubagentScheduler,
  createFollowupSpawnIdentity,
  createSpawnIdentity,
  resolveSubagentProfileSnapshot,
  projectSubagentExecutionResult,
  type SubagentExecutionServiceDeps
} from '../../../../src/runtime/subagents'
import { createBatchTaskTool } from '../../../../src/runtime/tools/batch_task'
import { createReadState } from '../../../../src/runtime/tools/editTool'
import {
  SUBAGENT_NICKNAME_LEXICON,
  resolveNicknameHue,
  type FollowupSubagentCommand,
  type SpawnSubagentCommand,
  type SubagentSessionHeader
} from '../../../../src/shared/subagents'
import {
  settleSubagentToolCall,
  type SubagentToolSettlementInput,
  type SubagentToolSettlement
} from '../../../../src/runtime/subagents/toolSettlement'
import { buildSubagentToolResult } from '../../../../src/runtime/subagents/resultText'
import { writerLeaseRegistry } from '../../../../src/runtime/workspace'
import type { PrepareSubagentTurnInput } from '../../../../src/runtime/subagents'
import * as atomicFile from '../../../../src/runtime/storage/atomicFile'
import { normalizeReasoningEffort } from '../../../../src/shared/config'

const profile = {
  id: 'explore',
  name: 'explore',
  description: 'read only exploration',
  allowedTools: ['read', 'grep'],
  prompt: 'inspect and summarize',
  maxToolRounds: 20
}

const modelHeader: SubagentSessionHeader = {
  providerId: 'test-provider',
  modelEntryId: 'test-model-entry',
  modelId: 'test-model',
  reasoningEffort: 'auto'
}

describe('SubagentExecutionService', () => {
  let tempRoot: string
  let workspace: string
  let sessionStore: SessionStore
  let coordinator: ReturnType<typeof createRunCoordinator>
  let parentSessionId: string

  beforeEach(() => {
    writerLeaseRegistry.resetForTests()
    tempRoot = mkdtempSync(join(tmpdir(), 'nova-subagent-service-'))
    workspace = resolve(tempRoot, 'workspace')
    sessionStore = new SessionStore(tempRoot)
    parentSessionId = sessionStore.create(workspace, 'default', {
      codeIndexEnabled: true
    }).id
    coordinator = createRunCoordinator(tempRoot)
    coordinator.startRun({
      kind: 'agent',
      runId: 'run-parent',
      workspaceId: workspace,
      sessionId: parentSessionId
    })
    coordinator.markRunning('run-parent', 'msg-parent')
    coordinator.bindExecutionGeneration('run-parent', 41)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    writerLeaseRegistry.resetForTests()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  function command(overrides: Partial<SpawnSubagentCommand> = {}): SpawnSubagentCommand {
    return {
      parentSessionId,
      parentRunId: 'run-parent',
      invocation: {
        kind: 'task_tool',
        parentMessageId: 'msg-parent',
        parentToolCallId: 'call-task'
      },
      profileId: 'explore',
      task: 'inspect runtime',
      workingDirectory: workspace,
      isolation: 'readonly',
      ...overrides
    }
  }

  function invocationRef(overrides: Partial<{ messageId: string; toolCallId: string }> = {}) {
    return {
      sessionId: parentSessionId,
      runId: 'run-parent',
      messageId: 'msg-parent',
      toolCallId: 'call-task',
      ...overrides
    }
  }

  function createService(options: {
    wait?: Promise<void>
    cancelReleasesWait?: boolean
    scheduler?: SubagentScheduler
    registry?: RunExecutionRegistry
    loadProfile?: (profileId: string) => unknown
    onLinked?: SubagentExecutionServiceDeps['onLinked']
    hostHasArchiveRead?: () => boolean
    childFinalText?: string
    resolveExecutionTarget?: SubagentExecutionServiceDeps['resolveExecutionTarget']
    hasSessionExecutionHandle?: (sessionId: string) => boolean
    isShuttingDown?: () => boolean
    emitPermissionRequest?: boolean
    onExecutionSettled?: SubagentExecutionServiceDeps['onExecutionSettled']
    nicknameAllocator?: SubagentNicknameAllocator
    allowRecursion?: boolean
  } = {}) {
    const prepareTurn = vi.fn((input: PrepareSubagentTurnInput) => {
      const eventBus = new EventBus()
      let fence = (): boolean => false
      let cancelled = false
      let releaseCancellation!: () => void
      const cancellation = new Promise<void>((resolveCancellation) => {
        releaseCancellation = resolveCancellation
      })
      const agentLoop = {
        setExecutionIdentity: vi.fn(),
        setRequestBudgetGuard: vi.fn(),
        setExecutionFence: vi.fn((next: () => boolean) => { fence = next }),
        cancel: vi.fn(() => {
          cancelled = true
          releaseCancellation()
        }),
        dispose: vi.fn(),
        sendMessage: vi.fn(async () => {
          expect(fence()).toBe(true)
          eventBus.emit({ type: 'message_start', messageId: 'msg-child-final' })
          if (options.emitPermissionRequest) {
            eventBus.emit({
              type: 'permission_request',
              messageId: 'msg-child-final',
              requestId: 'request-child',
              toolName: 'write',
              args: { path: 'a.ts' },
              riskLevel: 'low',
              reason: 'test permission'
            })
          }
          if (options.wait) {
            if (options.cancelReleasesWait) {
              await Promise.race([options.wait, cancellation])
              if (cancelled) return { status: 'cancelled' }
            } else {
              await options.wait
            }
          }
          const appended = sessionStore.appendMessageFast(input.childSession.id, {
            id: 'msg-child-final',
            role: 'assistant',
            content: options.childFinalText ?? 'child summary',
            toolCalls: [{
              id: 'read-1',
              name: 'read',
              arguments: '{}',
              artifactId: 'artifact-1'
            }],
            timestamp: Date.now()
          })
          expect(appended.ok).toBe(true)
          eventBus.emit({
            type: 'message_end',
            messageId: 'msg-child-final',
            interrupted: false
          })
          return { status: 'completed' }
        })
      } as unknown as AgentLoop
      return { agentLoop, eventBus }
    })
    const scheduler = options.scheduler ?? new SubagentScheduler({ globalLimit: 4, perRootLimit: 3 })
    const registry = options.registry ?? new RunExecutionRegistry()
    const service = new SubagentExecutionService({
      sessionStore,
      runCoordinator: coordinator,
      turnExecutor: new AgentTurnExecutor(
        coordinator,
        registry
      ),
      scheduler,
      isRunExecutionActive: (runId) => registry.get(runId) !== null,
      loadProfile: options.loadProfile ?? ((profileId) => {
        if (profileId === 'explore') return profile
        if (profileId === 'code') {
          return {
            id: 'code',
            name: 'code',
            description: 'workspace writer',
            allowedTools: ['read', 'write'],
            prompt: 'implement changes',
            maxToolRounds: 30
          }
        }
        return undefined
      }),
      prepareTurn,
      resolveExecutionTarget: options.resolveExecutionTarget ?? ((input) =>
        'header' in input ? input.header : modelHeader
      ),
      ...(options.hostHasArchiveRead
        ? { hostHasArchiveRead: options.hostHasArchiveRead }
        : {}),
      ...(options.hasSessionExecutionHandle
        ? { hasSessionExecutionHandle: options.hasSessionExecutionHandle }
        : {}),
      ...(options.isShuttingDown
        ? { isShuttingDown: options.isShuttingDown }
        : {}),
      ...(options.onExecutionSettled
        ? { onExecutionSettled: options.onExecutionSettled }
        : {}),
      ...(options.onLinked ? { onLinked: options.onLinked } : {}),
      ...(options.nicknameAllocator ? { nicknameAllocator: options.nicknameAllocator } : {}),
      ...(options.allowRecursion !== undefined ? { allowRecursion: options.allowRecursion } : {})
    })
    return { service, prepareTurn, scheduler, registry }
  }

  it('创建 durable Child Session 与预分配 child run，并投影最终结果', async () => {
    const { service, prepareTurn } = createService()
    const spawnCommand = command()
    const expectedIdentity = createSpawnIdentity(spawnCommand)

    const execution = await service.spawn(spawnCommand, {
      invocationRef: invocationRef()
    })

    expect(execution).toEqual({
      childSessionId: expect.stringMatching(/^sess_sub_[0-9a-f]{32}$/),
      childRunId: expectedIdentity.spawnRunId,
      nickname: expect.any(String),
      title: 'inspect runtime',
      status: 'completed',
      summary: 'child summary',
      artifactIds: ['artifact-1'],
      startedAt: expect.any(Number),
      completedAt: expect.any(Number),
      hasResultMessage: true
    })
    const child = sessionStore.load(execution.childSessionId)
    expect(child).toEqual(expect.objectContaining({
      kind: 'subagent',
      workspaceRoot: workspace,
      messages: expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: 'inspect runtime' }),
        expect.objectContaining({ role: 'assistant', content: 'child summary' })
      ])
    }))
    if (child?.kind !== 'subagent') throw new Error('expected Child Session')
    expect(child.subagent.lineage).toEqual(expect.objectContaining({
      parentSessionId,
      parentRunId: 'run-parent',
      rootRunId: 'run-parent',
      depth: 1,
      spawnRunId: expectedIdentity.spawnRunId
    }))
    expect(child.subagent.profile.systemPrompt).toBe('inspect and summarize')
    expect(child.codeIndexEnabled).toBe(true)
    expect(coordinator.getSnapshot(execution.childRunId)?.status).toBe('completed')
    expect(prepareTurn).toHaveBeenCalledTimes(1)
    const prepared = prepareTurn.mock.results[0]?.value as { agentLoop: AgentLoop }
    expect(prepared.agentLoop.sendMessage).toHaveBeenCalledWith(
      'inspect runtime',
      expect.anything(),
      expect.objectContaining({ userMessageId: child.messages[0]!.id })
    )
  })

  it.each(['request_approval', 'auto', 'full_access'] as const)(
    '子会话继承父会话权限模式 %s，只读 profile 仍保持只读闸门',
    async (parentMode) => {
      const parent = sessionStore.create(workspace, 'default', {
        codeIndexEnabled: true,
        permissionMode: parentMode
      })
      const parentRunId = `run-${parentMode}`
      coordinator.startRun({
        kind: 'agent',
        runId: parentRunId,
        workspaceId: workspace,
        sessionId: parent.id
      })
      coordinator.markRunning(parentRunId, 'msg-parent')
      coordinator.bindExecutionGeneration(parentRunId, 7)
      const { service } = createService()

      const execution = await service.spawn(
        command({ parentSessionId: parent.id, parentRunId }),
        { invocationRef: {
          sessionId: parent.id,
          runId: parentRunId,
          messageId: 'msg-parent',
          toolCallId: 'call-task'
        } }
      )

      const child = sessionStore.load(execution.childSessionId)
      if (child?.kind !== 'subagent') throw new Error('expected Child Session')
      expect(child.permissionMode).toBe(parentMode)
      expect(child.mode).toBe('default')
    }
  )

  it('request_approval 父派生实现型子代理时权限模式不得升级', async () => {
    const { service } = createService()
    const execution = await service.spawn(
      command({ profileId: 'code', isolation: 'shared' }),
      { invocationRef: invocationRef() }
    )
    const child = sessionStore.load(execution.childSessionId)
    if (child?.kind !== 'subagent') throw new Error('expected Child Session')
    expect(child.permissionMode).toBe('request_approval')
    expect(child.mode).toBe('default')
  })

  it('宿主有 archive_read 时 prepareTurn 收到含该工具的执行 profile', async () => {
    const { service, prepareTurn } = createService({
      hostHasArchiveRead: () => true
    })
    await service.spawn(command(), { invocationRef: invocationRef() })
    expect(prepareTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({
          toolNames: expect.arrayContaining(['read', 'grep', 'archive_read'])
        })
      })
    )
  })

  it('宿主无 archive_read 时 prepareTurn 的执行 profile 不含该工具', async () => {
    const { service, prepareTurn } = createService({
      hostHasArchiveRead: () => false,
      loadProfile: () => ({
        id: 'explore',
        name: 'explore',
        description: 'read only exploration',
        allowedTools: ['read', 'grep', 'archive_read'],
        prompt: 'inspect and summarize',
        maxToolRounds: 20
      })
    })
    await service.spawn(command(), { invocationRef: invocationRef() })
    const preparedProfile = prepareTurn.mock.calls[0][0].profile
    expect(preparedProfile.toolNames).toEqual(['read', 'grep'])
    expect(preparedProfile.toolNames).not.toContain('archive_read')
  })

  it('relation 首次持久化后通知 host，幂等重放不伪造新 relation', async () => {
    const onLinked = vi.fn()
    const { service } = createService({ onLinked })

    await service.spawn(command(), { invocationRef: invocationRef() })
    await service.spawn(command(), { invocationRef: invocationRef() })

    expect(onLinked).toHaveBeenNthCalledWith(1, expect.objectContaining({ created: true }))
    expect(onLinked).toHaveBeenNthCalledWith(2, expect.objectContaining({ created: false }))
  })

  it('同一 spawnKey 的并发调用连接同一 promise，终态重放不重复模型执行', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolveWait) => { release = resolveWait })
    const { service, prepareTurn } = createService({ wait })
    const spawnCommand = command()
    const context = { invocationRef: invocationRef() }

    const first = service.spawn(spawnCommand, context)
    const second = service.spawn(spawnCommand, context)
    expect(first).toBe(second)
    await expect(service.spawn({ ...spawnCommand, task: 'conflicting task' }, context))
      .rejects.toThrow(/metadata 冲突/)
    release()
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult).toEqual(secondResult)
    expect(prepareTurn).toHaveBeenCalledTimes(1)

    const replayed = await service.spawn(spawnCommand, context)
    expect(replayed).toEqual(firstResult)
    expect(prepareTurn).toHaveBeenCalledTimes(1)
    expect(sessionStore.list().filter((item) => item.kind === 'subagent')).toHaveLength(1)

    const messages = sessionStore.load(firstResult.childSessionId)?.messages
    expect(messages?.filter(message => message.role === 'user').map(message => message.content))
      .toEqual([spawnCommand.task])
    for (let cycle = 0; cycle < 2; cycle++) {
      sessionStore = new SessionStore(tempRoot)
      coordinator = createRunCoordinator(tempRoot)
      const restarted = createService()
      await expect(restarted.service.spawn(spawnCommand, context)).resolves.toEqual(firstResult)
      expect(restarted.prepareTurn).not.toHaveBeenCalled()
      expect(sessionStore.load(firstResult.childSessionId)?.messages).toEqual(messages)
    }
  })

  it.each([
    ['glm-5.2', 'medium', 'max'],
    ['MiniMax-M3', 'max', 'none'],
    ['MiniMax-M2.7', 'high', 'none']
  ] as const)('%s 别名覆盖的并发重试和终态重放复用原执行', async (modelId, effort, conflict) => {
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    const { service, prepareTurn } = createService({
      wait,
      resolveExecutionTarget: () => ({
        ...modelHeader, modelId, reasoningEffort: normalizeReasoningEffort(modelId, effort)!
      })
    })
    const request = command({ reasoningEffort: effort })
    const context = { invocationRef: invocationRef() }
    const first = service.spawn(request, context)
    expect(service.spawn(request, context)).toBe(first)
    release()
    const result = await first
    expect(await service.spawn(request, context)).toEqual(result)
    await expect(service.spawn({ ...request, reasoningEffort: conflict }, context)).rejects.toThrow(/模型覆盖冲突/)
    expect(prepareTurn).toHaveBeenCalledTimes(1)
  })

  it('全局 profile 修改或模型不可用后，终态重放仍使用持久化结果', async () => {
    let currentPrompt = 'original frozen prompt'
    let modelAvailable = true
    const resolveExecutionTarget = vi.fn(() => {
      if (!modelAvailable) throw new Error('provider 已禁用')
      return modelHeader
    })
    const { service, prepareTurn } = createService({
      loadProfile: () => ({ ...profile, prompt: currentPrompt }),
      resolveExecutionTarget
    })
    const spawnCommand = command()
    const context = { invocationRef: invocationRef() }
    const first = await service.spawn(spawnCommand, context)
    currentPrompt = 'new global prompt'
    modelAvailable = false

    const replayed = await service.spawn(spawnCommand, context)

    expect(replayed).toEqual(first)
    expect(prepareTurn).toHaveBeenCalledTimes(1)
    expect(resolveExecutionTarget).toHaveBeenCalledTimes(1)
    await expect(service.spawn({ ...spawnCommand, task: 'different task' }, context))
      .rejects.toThrow(/冲突/)
    const child = sessionStore.load(first.childSessionId)
    expect(child?.kind).toBe('subagent')
    if (child?.kind === 'subagent') {
      expect(child.subagent.profile.systemPrompt).toBe('original frozen prompt')
    }
  })

  it('模型解析失败在创建 child session 与 run 之前拒绝派遣', async () => {
    const { service, prepareTurn } = createService({
      resolveExecutionTarget: () => { throw new Error('model entry 已退役') }
    })
    const spawnCommand = command()
    const identity = createSpawnIdentity(spawnCommand)
    await expect(service.spawn(spawnCommand, { invocationRef: invocationRef() }))
      .rejects.toThrow(/已退役/)
    expect(sessionStore.load(deriveChildSessionId(identity.spawnKey))).toBeNull()
    expect(coordinator.getSnapshot(identity.spawnRunId)).toBeNull()
    expect(prepareTurn).not.toHaveBeenCalled()
  })

  it('单次模型覆盖在创建 Child Session 前完成解析与能力校验，并冻结到 header', async () => {
    const resolveExecutionTarget = vi.fn((input: { profile?: unknown; header?: unknown; modelOverride?: unknown; reasoningEffort?: string }) => {
      if ('header' in input) return input.header as SubagentSessionHeader
      if (input.reasoningEffort === 'max') throw new Error('不支持思考强度 max，可选：auto')
      if (input.modelOverride) {
        return {
          providerId: (input.modelOverride as { providerId: string }).providerId,
          modelEntryId: (input.modelOverride as { modelEntryId: string }).modelEntryId,
          modelId: 'glm-5.3-flash',
          reasoningEffort: input.reasoningEffort ?? 'auto'
        } as SubagentSessionHeader
      }
      return modelHeader
    })
    const { service, prepareTurn } = createService({ resolveExecutionTarget })
    const spawnCommand = command({ modelOverride: { providerId: 'glm', modelEntryId: 'glm-flash' }, reasoningEffort: 'max' })
    const identity = createSpawnIdentity(spawnCommand)
    await expect(service.spawn(spawnCommand, { invocationRef: invocationRef() }))
      .rejects.toThrow(/不支持思考强度/)
    expect(sessionStore.load(deriveChildSessionId(identity.spawnKey))).toBeNull()
    expect(prepareTurn).not.toHaveBeenCalled()

    const valid = await service.spawn(
      command({ modelOverride: { providerId: 'glm', modelEntryId: 'glm-flash' }, reasoningEffort: 'auto' }),
      { invocationRef: invocationRef() }
    )
    expect(valid.childSessionId).toBeTruthy()
    const child = sessionStore.load(valid.childSessionId)
    if (child?.kind !== 'subagent') throw new Error('expected Child Session')
    expect(child.subagent.header).toEqual(expect.objectContaining({ providerId: 'glm', modelEntryId: 'glm-flash', modelId: 'glm-5.3-flash' }))
  })

  it('同一 spawn identity 不同模型覆盖触发 metadata conflict，终态 replay 不重新解析', async () => {
    const resolveExecutionTarget = vi.fn((input: { profile?: unknown; header?: unknown; modelOverride?: unknown }) => {
      if ('header' in input) return input.header as SubagentSessionHeader
      if (input.modelOverride) {
        const override = input.modelOverride as { providerId: string; modelEntryId: string }
        return { providerId: override.providerId, modelEntryId: override.modelEntryId, modelId: `model-${override.modelEntryId}`, reasoningEffort: 'auto' } as SubagentSessionHeader
      }
      return modelHeader
    })
    const { service } = createService({ resolveExecutionTarget })
    const first = await service.spawn(
      command({ modelOverride: { providerId: 'glm', modelEntryId: 'glm-a' } }),
      { invocationRef: invocationRef() }
    )
    const baseCommand = command({ modelOverride: { providerId: 'glm', modelEntryId: 'glm-a' } })
    // 幂等：同一覆盖应重放，不再调用解析
    const replayed = await service.spawn(baseCommand, { invocationRef: invocationRef() })
    expect(replayed).toEqual(first)
    expect(resolveExecutionTarget).toHaveBeenCalledTimes(1)

    // 不同覆盖应冲突，且不产生新 child
    await expect(service.spawn(
      command({ modelOverride: { providerId: 'glm', modelEntryId: 'glm-b' } }),
      { invocationRef: invocationRef() }
    )).rejects.toThrow(/模型覆盖冲突/)
    expect(sessionStore.list().filter(item => item.kind === 'subagent')).toHaveLength(1)
  })

  it('模型覆盖不改变 profile 的 allowedTools/effects 与 isolation', async () => {
    const codeProfile = {
      id: 'code',
      name: 'code',
      description: 'workspace writer',
      allowedTools: ['read', 'write'],
      prompt: 'implement changes',
      maxToolRounds: 30
    }
    const { service } = createService({
      loadProfile: (profileId) => {
        if (profileId === 'code') return codeProfile
        return profile
      }
    })
    const execution = await service.spawn(
      command({ profileId: 'code', isolation: 'shared', modelOverride: { providerId: 'glm', modelEntryId: 'glm-x' } }),
      { invocationRef: invocationRef() }
    )
    const child = sessionStore.load(execution.childSessionId)
    if (child?.kind !== 'subagent') throw new Error('expected Child Session')
    expect(child.subagent.profile.toolNames).toEqual(expect.arrayContaining(['read', 'write']))
    expect(child.subagent.profile.permissionCeiling).toBe('workspace_write')
  })

  it('调用身份、parent identity、profile 与已有 metadata 冲突均 fail closed', async () => {
    const { service } = createService()
    await expect(service.spawn(command(), {
      invocationRef: { ...invocationRef(), toolCallId: 'other-call' }
    })).rejects.toThrow(/调用身份/)
    await expect(service.spawn(command({ parentRunId: 'missing-run' }), {
      invocationRef: { ...invocationRef(), runId: 'missing-run' }
    })).rejects.toThrow(/parent session\/run identity/)
    await expect(service.spawn(command({ profileId: 'unknown' }), {
      invocationRef: invocationRef()
    })).rejects.toThrow(/未知子代理类型/)

    await service.spawn(command(), { invocationRef: invocationRef() })
    await expect(service.spawn(command({ task: 'different task' }), {
      invocationRef: invocationRef()
    })).rejects.toThrow(/冲突/)
  })

  it('slash skill fork 绑定 parent message 并持久化唯一 skill roots profile', async () => {
    const skillRoot = resolve(workspace, 'skills', 'inspect')
    const skillCommand: SpawnSubagentCommand = {
      ...command(),
      invocation: {
        kind: 'skill_fork',
        parentMessageId: 'msg-parent',
        skillName: 'inspect'
      },
      profileId: 'skill:inspect'
    }
    const dynamicProfile = {
      id: 'skill:inspect',
      name: 'skill:inspect',
      description: 'read skill references',
      prompt: 'inspect using the selected skill',
      allowedTools: ['read'],
      skillRoots: [skillRoot]
    }
    const { service, prepareTurn } = createService()

    const result = await service.spawn(skillCommand, { profile: dynamicProfile })

    const child = sessionStore.load(result.childSessionId)
    expect(child?.kind).toBe('subagent')
    if (child?.kind !== 'subagent') throw new Error('expected Child Session')
    expect(child.subagent.lineage.origin).toEqual(skillCommand.invocation)
    expect(child.subagent.profile.skillRoots).toEqual([skillRoot])
    expect(prepareTurn).toHaveBeenCalledWith(expect.objectContaining({
      profile: expect.objectContaining({ skillRoots: [skillRoot] })
    }))

    await expect(service.spawn({
      ...skillCommand,
      invocation: { ...skillCommand.invocation, parentMessageId: 'forged-message' }
    }, { profile: dynamicProfile })).rejects.toThrow(/消息身份/)
  })

  it('非 skill fork 与相对路径 skill roots 均在执行前 fail closed', async () => {
    const { service, prepareTurn } = createService()
    const taskProfile = { ...profile, skillRoots: [resolve(workspace, 'skills', 'bad')] }
    await expect(service.spawn(command(), {
      invocationRef: invocationRef(),
      profile: taskProfile
    })).rejects.toThrow(/只有 skill_fork/)

    await expect(service.spawn({
      ...command(),
      invocation: {
        kind: 'skill_fork',
        parentMessageId: 'msg-parent',
        skillName: 'relative'
      },
      profileId: 'skill:relative'
    }, {
      profile: {
        id: 'skill:relative',
        name: 'skill:relative',
        description: 'invalid root',
        prompt: 'inspect',
        allowedTools: ['read'],
        skillRoots: ['relative/path']
      }
    })).rejects.toThrow(/绝对路径/)
    expect(prepareTurn).not.toHaveBeenCalled()
  })

  it('父信号已取消时仍持久化 child run cancelled，且不装配 AgentLoop', async () => {
    const controller = new AbortController()
    controller.abort()
    const { service, prepareTurn } = createService()

    const execution = await service.spawn(command(), {
      invocationRef: invocationRef(),
      abortSignal: controller.signal
    })

    expect(execution.status).toBe('cancelled')
    expect(coordinator.getSnapshot(execution.childRunId)?.status).toBe('cancelled')
    expect(prepareTurn).not.toHaveBeenCalled()
    expect(sessionStore.load(execution.childSessionId)?.kind).toBe('subagent')
  })

  it('后台只读任务先返回 accepted，持久 run 关联后再等待执行完成', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolveWait) => { release = resolveWait })
    const { service, prepareTurn } = createService({ wait })

    const accepted = await service.spawn(command({ background: true }), {
      invocationRef: invocationRef()
    })

    expect(accepted.status).toBe('accepted')
    expect(prepareTurn).toHaveBeenCalledTimes(1)
    expect(coordinator.getSnapshot(accepted.childRunId)).toEqual(expect.objectContaining({
      status: 'running',
      dispatch: expect.objectContaining({
        execution: 'background_read_only',
        topParentSessionId: parentSessionId
      })
    }))
    expect(sessionStore.load(accepted.childSessionId)?.messages).toHaveLength(1)

    release()
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('completed')
    )
  })

  it('父 run 在后台接纳后终止，child 仍用自身栅栏完成', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolveWait) => { release = resolveWait })
    const { service, prepareTurn } = createService({ wait })
    const accepted = await service.spawn(command({ background: true }), {
      invocationRef: invocationRef()
    })

    coordinator.invalidateExecutionGeneration('run-parent')
    const prepared = prepareTurn.mock.results[0]?.value as { agentLoop: AgentLoop }
    const fence = (prepared.agentLoop.setExecutionFence as Mock).mock.calls[0]?.[0] as () => boolean
    expect(fence()).toBe(true)
    expect(prepared.agentLoop.setExecutionIdentity).toHaveBeenCalledWith({
      runId: accepted.childRunId,
      resourceOwnerRunId: accepted.childRunId,
      treeRootRunId: 'run-parent'
    })

    release()
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('completed')
    )
    const child = sessionStore.load(accepted.childSessionId)
    if (child?.kind !== 'subagent') throw new Error('expected Child Session')
    expect(projectSubagentExecutionResult({
      childSession: child,
      runSnapshot: coordinator.getSnapshot(accepted.childRunId)!
    }).status).toBe('completed')
  })

  it('后台写任务先校验范围，再接纳并预留路径直至终态', async () => {
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    const scheduler = new SubagentScheduler()
    const { service, prepareTurn } = createService({ wait, scheduler })
    const background = command({ background: true, profileId: 'code', isolation: 'shared' })
    await expect(service.spawn(background, { invocationRef: invocationRef() })).rejects.toThrow(/write_scope/)
    expect(sessionStore.listInternal().filter(item => item.kind === 'subagent')).toHaveLength(0)
    const accepted = await service.spawn({ ...background, writeScope: ['out'] }, { invocationRef: invocationRef() })
    expect(accepted).toMatchObject({ status: 'accepted', execution: 'background_write' })
    expect(writerLeaseRegistry.holder(workspace)).toBe(accepted.childRunId)
    await vi.waitFor(() => expect(prepareTurn).toHaveBeenCalledTimes(1))
    expect(prepareTurn.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ isolation: 'shared' }))
    expect(coordinator.getSnapshot(accepted.childRunId)?.dispatch?.writeScope).toEqual(['out'])
    const replay = createService({ scheduler })
    await expect(replay.service.spawn({ ...background, writeScope: ['out'] }, { invocationRef: invocationRef() }))
      .rejects.toThrow(/执行名额/)
    expect(writerLeaseRegistry.holder(workspace)).toBe(accepted.childRunId)
    expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('running')
    release()
    await vi.waitFor(() => expect(writerLeaseRegistry.holder(workspace)).toBeNull())
  })

  it('可写 profile 使用 readonly isolation 时生效上限为只读，允许后台接纳', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolveWait) => { release = resolveWait })
    const { service } = createService({ wait })

    const accepted = await service.spawn(
      command({ background: true, profileId: 'code', isolation: 'readonly' }),
      { invocationRef: invocationRef() }
    )

    expect(accepted.status).toBe('accepted')
    expect(coordinator.getSnapshot(accepted.childRunId)).toEqual(expect.objectContaining({
      dispatch: expect.objectContaining({ execution: 'background_read_only' })
    }))

    release()
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('completed')
    )
  })

  it('后台排队超时后收敛为 failed，完成管线释放 Scheduler 计数', async () => {
    const scheduler = new SubagentScheduler({
      globalLimit: 1,
      perRootLimit: 1,
      waitTimeoutMs: 20
    })
    const occupied = await scheduler.acquire({
      runId: 'run-occupied',
      capacityKey: parentSessionId,
      requestKey: 'occupied'
    })
    if (!occupied.ok) throw new Error('expected occupied permit')
    const { service, prepareTurn } = createService({ scheduler })
    const accepted = await service.spawn(command({ background: true }), {
      invocationRef: invocationRef()
    })

    await vi.waitFor(() =>
      expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('failed')
    )
    occupied.permit.release()
    expect(prepareTurn).not.toHaveBeenCalled()
    expect(scheduler.snapshot()).toEqual(expect.objectContaining({
      activeGlobal: 0,
      queued: 0
    }))
    expect(coordinator.getSnapshot(accepted.childRunId)?.terminalReason)
      .toContain('scheduler:wait_timeout:')
  })

  it('排队中的后台 child 无执行句柄也可取消，迟到 permit 不会启动模型', async () => {
    const scheduler = new SubagentScheduler({
      globalLimit: 1,
      perRootLimit: 1,
      waitTimeoutMs: 1_000
    })
    const occupied = await scheduler.acquire({
      runId: 'run-occupied',
      capacityKey: 'other-tree',
      requestKey: 'occupied'
    })
    if (!occupied.ok) throw new Error('expected occupied permit')
    const { service, prepareTurn, registry } = createService({ scheduler })
    const accepted = await service.spawn(command({ background: true }), {
      invocationRef: invocationRef()
    })
    expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('queued')

    const lifecycle = new SubagentLifecycleCoordinator(
      sessionStore,
      coordinator,
      registry,
      scheduler
    )
    await lifecycle.cancelRunTree(accepted.childRunId, 'cancel_queued_background')
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('cancelled')
    )
    expect(prepareTurn).not.toHaveBeenCalled()
    expect(scheduler.snapshot().queued).toBe(0)
    occupied.permit.release()
  })

  it('后台 child 取得 permit 后再次检查控制意图并取消', async () => {
    const scheduler = new SubagentScheduler({
      globalLimit: 1,
      perRootLimit: 1,
      waitTimeoutMs: 1_000
    })
    const occupied = await scheduler.acquire({
      runId: 'run-occupied',
      capacityKey: 'other-tree',
      requestKey: 'occupied'
    })
    if (!occupied.ok) throw new Error('expected occupied permit')
    const { service, prepareTurn } = createService({ scheduler })
    const accepted = await service.spawn(command({ background: true }), {
      invocationRef: invocationRef()
    })
    const child = sessionStore.load(accepted.childSessionId)
    if (child?.kind !== 'subagent') throw new Error('expected Child Session')
    expect(sessionStore.setControlIntent(parentSessionId, {
      version: 1,
      operationId: 'stop-background-child',
      kind: 'stop',
      targetRunIds: [accepted.childRunId],
      targetSessionIds: [child.id],
      requestedAt: Date.now()
    })).toEqual({ ok: true })

    occupied.permit.release()
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('cancelled')
    )
    expect(coordinator.getSnapshot(accepted.childRunId)?.terminalReason)
      .toBe('control_intent:stop-background-child')
    expect(prepareTurn).not.toHaveBeenCalled()
  })

  it('单独停止 child 的绑定写入失败时，迟到 permit 仍受 child 会话意图约束', async () => {
    const scheduler = new SubagentScheduler({ globalLimit: 1, perRootLimit: 1 })
    const occupied = await scheduler.acquire({
      runId: 'run-occupied', capacityKey: 'other-tree', requestKey: 'occupied'
    })
    if (!occupied.ok) throw new Error('expected occupied permit')
    const { service, prepareTurn, registry } = createService({ scheduler })
    const accepted = await service.spawn(command({ background: true }), { invocationRef: invocationRef() })
    sessionStore.setControlIntent(accepted.childSessionId, {
      version: 1, operationId: `stop:${accepted.childRunId}`, kind: 'stop',
      targetRunIds: [accepted.childRunId], targetSessionIds: [], requestedAt: Date.now()
    })
    const eventsPath = join(tempRoot, accepted.childRunId, 'events.jsonl')
    const savedEventsPath = `${eventsPath}.saved`
    fs.renameSync(eventsPath, savedEventsPath)
    fs.mkdirSync(eventsPath)
    try {
      expect(() => coordinator.updateDeliveryBinding(accepted.childRunId, {
        invalidatedReason: `control_intent:stop:${accepted.childRunId}`
      })).toThrow()
    } finally {
      fs.rmdirSync(eventsPath)
      fs.renameSync(savedEventsPath, eventsPath)
      occupied.permit.release()
    }

    await vi.waitFor(() => expect(scheduler.snapshot().activeGlobal).toBe(0))
    expect(prepareTurn).not.toHaveBeenCalled()
    expect(registry.get(accepted.childRunId)).toBeNull()
    expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('cancelled')
  })

  it('投递绑定已失效化的后台 child 取得 permit 后收敛为 cancelled', async () => {
    const scheduler = new SubagentScheduler({
      globalLimit: 1,
      perRootLimit: 1,
      waitTimeoutMs: 1_000
    })
    const occupied = await scheduler.acquire({
      runId: 'run-occupied',
      capacityKey: 'other-tree',
      requestKey: 'occupied'
    })
    if (!occupied.ok) throw new Error('expected occupied permit')
    const { service, prepareTurn } = createService({ scheduler })
    const accepted = await service.spawn(command({ background: true }), {
      invocationRef: invocationRef()
    })
    expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('queued')
    // 分支失效化的持久事实写在源 run（child）自身的投递控制上
    coordinator.updateDeliveryBinding(accepted.childRunId, {
      invalidatedReason: 'branch_invalidate:op_branch'
    })

    occupied.permit.release()
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('cancelled')
    )
    expect(coordinator.getSnapshot(accepted.childRunId)?.terminalReason)
      .toContain('branch_invalidate:op_branch')
    expect(prepareTurn).not.toHaveBeenCalled()
  })

  it('覆盖本派遣的停止意图存在时，后台接纳在持久化 child 前被冻结拒绝', async () => {
    sessionStore.setControlIntent(parentSessionId, {
      version: 1,
      operationId: 'op_stop',
      kind: 'stop',
      targetRunIds: ['run-parent'],
      targetSessionIds: [],
      requestedAt: Date.now()
    })
    const { service, prepareTurn } = createService()
    const spawnCommand = command({ background: true })

    await expect(
      service.spawn(spawnCommand, { invocationRef: invocationRef() })
    ).rejects.toThrow(/control_intent:op_stop/)

    // 不留半套 child 会话与 run：拒绝发生在持久接纳之前
    const identity = createSpawnIdentity(spawnCommand)
    expect(sessionStore.load(deriveChildSessionId(identity.spawnKey))).toBeNull()
    expect(coordinator.getSnapshot(identity.spawnRunId)).toBeNull()
    expect(prepareTurn).not.toHaveBeenCalled()
  })

  it('意图未写盘也冻结后台接纳，重试提交并清除后恢复接纳', async () => {
    const intent = {
      version: 1 as const, operationId: 'failed-stop', kind: 'stop' as const,
      targetRunIds: ['run-parent'], targetSessionIds: [], requestedAt: Date.now()
    }
    const write = atomicFile.atomicWriteFileSync
    const fault = vi.spyOn(atomicFile, 'atomicWriteFileSync').mockImplementation((file, content, encoding) => {
      if (file === join(tempRoot, 'sessions', parentSessionId, 'session.json')) {
        throw new Error('intent disk full')
      }
      write(file, content, encoding)
    })
    try {
      expect(() => sessionStore.setControlIntent(parentSessionId, intent)).toThrow(/intent disk full/)
    } finally {
      fault.mockRestore()
    }
    const { service, prepareTurn } = createService()
    const background = command({ background: true })
    const identity = createSpawnIdentity(background)
    await expect(service.spawn(background, { invocationRef: invocationRef() }))
      .rejects.toThrow(/控制意图冻结/)
    expect(sessionStore.load(deriveChildSessionId(identity.spawnKey))).toBeNull()
    expect(prepareTurn).not.toHaveBeenCalled()
    expect(sessionStore.clearControlIntent(parentSessionId, intent.operationId)).toBe(false)

    expect(sessionStore.setControlIntent(parentSessionId, intent)).toEqual({ ok: true })
    expect(new SessionStore(tempRoot).getControlIntent(parentSessionId)?.operationId).toBe(intent.operationId)
    expect(sessionStore.clearControlIntent(parentSessionId, intent.operationId)).toBe(true)
    const accepted = await service.spawn(background, { invocationRef: invocationRef() })
    expect(accepted.status).toBe('accepted')
    await vi.waitFor(() => expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('completed'))
  })

  it('终态已提交但收尾未完成时仍保留执行句柄', async () => {
    // 受控清理屏障：onExecutionSettled 完成前执行段不得 settled
    let releaseCleanup!: () => void
    const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve })
    const onExecutionSettled = vi.fn(() => cleanupGate)
    const { service, registry } = createService({ onExecutionSettled })

    const accepted = await service.spawn(command({ background: true }), {
      invocationRef: invocationRef()
    })

    // 模型已完成、durable 终态已提交，但收尾被屏障挡住
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('completed')
    )
    expect(onExecutionSettled).toHaveBeenCalledTimes(1)
    // 先到的 terminal snapshot 不构成收尾完成：live drain 门槛必须仍看见句柄
    expect(registry.get(accepted.childRunId)).not.toBeNull()

    releaseCleanup()
    await vi.waitFor(() => expect(registry.get(accepted.childRunId)).toBeNull())
  })

  it('关闭流程开始后，后台 child 取得 permit 也只收敛为 interrupted', async () => {
    let shuttingDown = false
    const scheduler = new SubagentScheduler({
      globalLimit: 1,
      perRootLimit: 1,
      waitTimeoutMs: 1_000
    })
    const occupied = await scheduler.acquire({
      runId: 'run-occupied',
      capacityKey: 'other-tree',
      requestKey: 'occupied'
    })
    if (!occupied.ok) throw new Error('expected occupied permit')
    const { service, prepareTurn } = createService({
      scheduler,
      isShuttingDown: () => shuttingDown
    })
    const accepted = await service.spawn(command({ background: true }), {
      invocationRef: invocationRef()
    })
    shuttingDown = true
    occupied.permit.release()

    await vi.waitFor(() =>
      expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('interrupted')
    )
    expect(coordinator.getSnapshot(accepted.childRunId)?.terminalReason).toBe('process_exit')
    expect(prepareTurn).not.toHaveBeenCalled()
  })

  it('相同后台 spawn 在全生命周期去重，不同 metadata 的并发调用被拒绝', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolveWait) => { release = resolveWait })
    const { service, prepareTurn } = createService({ wait })
    const background = command({ background: true })
    const first = service.spawn(background, { invocationRef: invocationRef() })
    const second = service.spawn(background, { invocationRef: invocationRef() })
    expect(first).toBe(second)
    await expect(service.spawn(
      { ...background, task: 'different background task' },
      { invocationRef: invocationRef() }
    )).rejects.toThrow(/metadata 冲突/)

    const accepted = await first
    expect(accepted.status).toBe('accepted')
    release()
    await vi.waitFor(() =>
      expect(coordinator.getSnapshot(accepted.childRunId)?.status).toBe('completed')
    )
    expect(prepareTurn).toHaveBeenCalledTimes(1)
  })

  it('后台 child 的提问/拒权清理只释放自身，不会抢走父 writer lease', async () => {
    await expect(writerLeaseRegistry.acquire({ scope: { kind: 'path', workspaceRoot: workspace, targetPath: workspace }, ownerRunId: 'run-parent', treeRootRunId: 'run-parent' })).resolves.toEqual({ ok: true })
    let release!: () => void
    const wait = new Promise<void>((resolveWait) => { release = resolveWait })
    const { service, registry } = createService({
      wait,
      cancelReleasesWait: true,
      emitPermissionRequest: true
    })
    const accepted = await service.spawn(command({ background: true }), {
      invocationRef: invocationRef()
    })
    await vi.waitFor(() => expect(registry.get(accepted.childRunId)).not.toBeNull())
    expect(writerLeaseRegistry.holder(workspace)).toBe('run-parent')

    const lifecycle = new SubagentLifecycleCoordinator(
      sessionStore,
      coordinator,
      registry,
      new SubagentScheduler()
    )
    await lifecycle.cancelRunTree(accepted.childRunId, 'cancel_background_lease')
    release()
    expect(writerLeaseRegistry.holder(workspace)).toBe('run-parent')
  })

  it('depth 超限与 read_only 父级权限提升请求均被服务拒绝', async () => {
    const readOnlySnapshot = resolveSubagentProfileSnapshot(profile, 'explore')
    const nestedParent = sessionStore.createChildIfAbsent({
      childSessionId: deriveChildSessionId('nested-parent-key'),
      workspaceRoot: workspace,
      mode: 'default',
      permissionMode: 'request_approval',
      task: 'nested parent',
      subagent: {
        lineage: {
          parentSessionId,
          parentRunId: 'run-parent',
          rootRunId: 'run-parent',
          depth: 1,
          spawnKey: 'nested-parent-key',
          spawnRunId: 'run-nested-parent',
          origin: {
            kind: 'task_tool',
            parentMessageId: 'msg-parent',
            parentToolCallId: 'call-parent-nested'
          }
        },
        profile: readOnlySnapshot,
        header: modelHeader
      }
    }).session
    coordinator.startRun({
      kind: 'agent',
      runId: 'run-nested-parent',
      workspaceId: workspace,
      sessionId: nestedParent.id
    })
    coordinator.markRunning('run-nested-parent', 'msg-nested')
    coordinator.bindExecutionGeneration('run-nested-parent', 51)

    const { service } = createService()
    const nestedCommand: SpawnSubagentCommand = {
      parentSessionId: nestedParent.id,
      parentRunId: 'run-nested-parent',
      invocation: {
        kind: 'task_tool',
        parentMessageId: 'msg-nested',
        parentToolCallId: 'call-nested'
      },
      profileId: 'code',
      task: 'attempt write',
      workingDirectory: workspace,
      isolation: 'shared'
    }
    const nestedRef = {
      sessionId: nestedParent.id,
      runId: 'run-nested-parent',
      messageId: 'msg-nested',
      toolCallId: 'call-nested'
    }
    await expect(service.spawn(nestedCommand, {
      invocationRef: nestedRef
    })).rejects.toThrow(/read_only/)

    const codeSnapshot = resolveSubagentProfileSnapshot({
      id: 'code',
      name: 'code',
      description: 'workspace writer',
      allowedTools: ['read', 'write'],
      prompt: 'implement changes',
      maxToolRounds: 30
    }, 'code')
    const depthTwo = sessionStore.createChildIfAbsent({
      childSessionId: deriveChildSessionId('depth-two-parent-key'),
      workspaceRoot: workspace,
      mode: 'default',
      permissionMode: 'request_approval',
      task: 'depth two parent',
      subagent: {
        lineage: {
          ...nestedParent.subagent.lineage,
          depth: 2,
          spawnKey: 'depth-two-parent-key',
          spawnRunId: 'run-depth-two-parent'
        },
        profile: codeSnapshot,
        header: modelHeader
      }
    }).session
    coordinator.startRun({
      kind: 'agent',
      runId: 'run-depth-two-parent',
      workspaceId: workspace,
      sessionId: depthTwo.id
    })
    coordinator.markRunning('run-depth-two-parent', 'msg-depth-two')
    coordinator.bindExecutionGeneration('run-depth-two-parent', 61)
    await expect(service.spawn({
      ...nestedCommand,
      parentSessionId: depthTwo.id,
      parentRunId: 'run-depth-two-parent',
      profileId: 'explore',
      invocation: {
        kind: 'task_tool',
        parentMessageId: 'msg-depth-two',
        parentToolCallId: 'call-depth-three'
      }
    }, {
      invocationRef: {
        sessionId: depthTwo.id,
        runId: 'run-depth-two-parent',
        messageId: 'msg-depth-two',
        toolCallId: 'call-depth-three'
      }
    })).rejects.toThrow(/超过上限/)
  })

  it.each([true, false])('crash window 仅恢复有模型 header 的 Child Session（header=%s）', async (hasHeader) => {
    const spawnCommand = command()
    const identity = createSpawnIdentity(spawnCommand)
    sessionStore.createChildIfAbsent({
      childSessionId: deriveChildSessionId(identity.spawnKey),
      workspaceRoot: workspace,
      mode: 'default',
      permissionMode: 'request_approval',
      task: spawnCommand.task,
      subagent: {
        lineage: {
          parentSessionId,
          parentRunId: 'run-parent',
          rootRunId: 'run-parent',
          depth: 1,
          spawnKey: identity.spawnKey,
          spawnRunId: identity.spawnRunId,
          origin: spawnCommand.invocation
        },
        profile: resolveSubagentProfileSnapshot(profile, 'explore'),
        ...(hasHeader ? { header: modelHeader } : {})
      }
    })
    const { service, prepareTurn } = createService()

    if (!hasHeader) {
      await expect(service.spawn(spawnCommand, { invocationRef: invocationRef() }))
        .rejects.toThrow(/缺少模型 header.*重新派遣/)
      expect(coordinator.getSnapshot(identity.spawnRunId)).toBeNull()
      expect(prepareTurn).not.toHaveBeenCalled()
      return
    }
    const result = await service.spawn(spawnCommand, { invocationRef: invocationRef() })

    expect(result.childRunId).toBe(identity.spawnRunId)
    expect(result.status).toBe('completed')
    expect(prepareTurn).toHaveBeenCalledTimes(1)
    expect(sessionStore.list().filter((item) => item.kind === 'subagent')).toHaveLength(1)
  })

  it('interrupted child 显式进入 resuming 后复用同一 run，不重复 spawn', async () => {
    const spawnCommand = command()
    const identity = createSpawnIdentity(spawnCommand)
    const child = sessionStore.createChildIfAbsent({
      childSessionId: deriveChildSessionId(identity.spawnKey),
      workspaceRoot: workspace,
      mode: 'default',
      permissionMode: 'request_approval',
      task: spawnCommand.task,
      subagent: {
        lineage: {
          parentSessionId,
          parentRunId: 'run-parent',
          rootRunId: 'run-parent',
          depth: 1,
          spawnKey: identity.spawnKey,
          spawnRunId: identity.spawnRunId,
          origin: spawnCommand.invocation
        },
        profile: resolveSubagentProfileSnapshot(profile, 'explore'),
        header: modelHeader
      }
    }).session
    coordinator.startRun({
      kind: 'agent',
      runId: identity.spawnRunId,
      workspaceId: workspace,
      sessionId: child.id
    })
    coordinator.markRunning(identity.spawnRunId, 'msg-before-crash')
    coordinator.recordToolPhase(
      identity.spawnRunId,
      'write-before-crash',
      'write',
      'executing',
      { idempotent: false }
    )
    coordinator.commitTerminal({
      runId: identity.spawnRunId,
      status: 'interrupted',
      reason: 'process_exit'
    })
    let modelAvailable = false
    const { service, prepareTurn } = createService({
      resolveExecutionTarget: (input) => {
        expect(input).toEqual({ header: modelHeader })
        if (!modelAvailable) throw new Error('provider 已禁用')
        return modelHeader
      }
    })

    await expect(service.spawn(spawnCommand, { invocationRef: invocationRef() }))
      .rejects.toThrow(/已禁用/)
    expect(coordinator.getSnapshot(identity.spawnRunId)?.status).toBe('interrupted')
    expect(prepareTurn).not.toHaveBeenCalled()
    modelAvailable = true

    const result = await service.spawn(spawnCommand, { invocationRef: invocationRef() })

    expect(result.status).toBe('completed')
    expect(result.childRunId).toBe(identity.spawnRunId)
    expect(prepareTurn).toHaveBeenCalledTimes(1)
    const prepared = prepareTurn.mock.results[0]?.value as { agentLoop: AgentLoop }
    expect(prepared.agentLoop.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('禁止自动重放的未提交非幂等步骤：write:write-before-crash'),
      expect.anything(),
      expect.objectContaining({ userMessageId: child.messages[0]!.id })
    )
    expect(sessionStore.list().filter((item) => item.kind === 'subagent')).toHaveLength(1)
  })

  it('metadata 与 run parent identity 冲突时 fail closed 并写 durable diagnostic', async () => {
    const spawnCommand = command()
    const identity = createSpawnIdentity(spawnCommand)
    const otherSessionId = sessionStore.create(workspace).id
    coordinator.startRun({
      kind: 'agent',
      runId: identity.spawnRunId,
      workspaceId: workspace,
      sessionId: otherSessionId
    })
    coordinator.markRunning(identity.spawnRunId)
    const { service } = createService()

    await expect(service.spawn(spawnCommand, { invocationRef: invocationRef() }))
      .rejects.toThrow(/metadata 冲突/)
    expect(coordinator.getSnapshot(identity.spawnRunId)?.progress?.extras)
      .toEqual(expect.objectContaining({ diagnosticCode: 'subagent_identity_conflict' }))
  })

  it('timeout 会真正 cancel AgentLoop 并以 timeout failure 收敛，permit 同步释放', async () => {
    const never = new Promise<void>(() => {})
    const { service, prepareTurn, scheduler } = createService({ wait: never, cancelReleasesWait: true })

    const result = await service.spawn(command({ timeoutMs: 1 }), {
      invocationRef: invocationRef()
    })

    expect(result).toEqual(expect.objectContaining({
      status: 'failed',
      failure: expect.objectContaining({ code: 'timeout' })
    }))
    const prepared = prepareTurn.mock.results[0]?.value as { agentLoop: AgentLoop }
    expect(prepared.agentLoop.cancel).toHaveBeenCalled()
    expect(scheduler.snapshot().activeGlobal).toBe(0)
  })

  it('配置壁钟超时的派遣被父取消时结果为 cancelled，不误报 timeout failure', async () => {
    const never = new Promise<void>(() => {})
    const controller = new AbortController()
    const { service, scheduler } = createService({ wait: never, cancelReleasesWait: true })

    const pending = service.spawn(command({ timeoutMs: 60_000 }), {
      invocationRef: invocationRef(),
      abortSignal: controller.signal
    })
    await vi.waitFor(() => expect(scheduler.snapshot().activeGlobal).toBe(1))
    controller.abort()

    const result = await pending
    expect(result.status).toBe('cancelled')
    expect(result.failure).toBeUndefined()
    expect(scheduler.snapshot().activeGlobal).toBe(0)
  })

  it('configHash 漂移的既有 child 恢复被显式拒绝，不静默沿用旧冻结配置', async () => {
    const spawnCommand = command()
    const frozenProfile = { ...profile, prompt: 'original frozen prompt' }
    const { service } = createService()

    const first = await service.spawn(spawnCommand, {
      invocationRef: invocationRef(),
      profile: frozenProfile
    })
    expect(first.status).toBe('completed')

    // 跨版本升级后同一原始 profile 的解析结果已漂移（解析规则或内容变化）：
    // 冻结配置无法忠实恢复，必须按单项失败回传父代理，不得静默接受旧 hash。
    await expect(service.spawn(spawnCommand, {
      invocationRef: invocationRef(),
      profile: { ...frozenProfile, prompt: 'drifted prompt' }
    })).rejects.toThrow(/profile config 冲突/)

    const child = sessionStore.load(first.childSessionId)
    if (child?.kind !== 'subagent') throw new Error('expected Child Session')
    expect(child.subagent.profile.systemPrompt).toBe('original frozen prompt')
  })

  it('显式等待容量的派遣会进入 Scheduler 队列并在 permit 释放后继续', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolveWait) => { release = resolveWait })
    const scheduler = new SubagentScheduler({ globalLimit: 1, perRootLimit: 1, waitTimeoutMs: 1_000 })
    const { service, prepareTurn } = createService({ wait, scheduler })
    const first = service.spawn(command(), { invocationRef: invocationRef() })
    await vi.waitFor(() => expect(prepareTurn).toHaveBeenCalledTimes(1))

    const secondToolCallId = 'call-task-second'
    const secondCommand = command({
      invocation: {
        kind: 'task_tool',
        parentMessageId: 'msg-parent',
        parentToolCallId: secondToolCallId
      },
      task: 'inspect second'
    })
    const secondIdentity = createSpawnIdentity(secondCommand)
    const second = service.spawn(secondCommand, {
      invocationRef: { ...invocationRef(), toolCallId: secondToolCallId },
      waitForCapacity: true
    })
    await vi.waitFor(() => expect(scheduler.snapshot().queued).toBe(1))
    expect(coordinator.getSnapshot(secondIdentity.spawnRunId)?.status).toBe('queued')

    release()
    await Promise.all([first, second])
    expect(prepareTurn).toHaveBeenCalledTimes(2)
    expect(scheduler.snapshot()).toEqual(expect.objectContaining({ activeGlobal: 0, queued: 0 }))
  })

  it('排队中的 child 可按 runId 单独取消且不影响兄弟执行', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolveWait) => { release = resolveWait })
    const scheduler = new SubagentScheduler({ globalLimit: 1, perRootLimit: 1, waitTimeoutMs: 1_000 })
    const { service, prepareTurn, registry } = createService({ wait, scheduler })
    const first = service.spawn(command(), { invocationRef: invocationRef() })
    await vi.waitFor(() => expect(prepareTurn).toHaveBeenCalledTimes(1))

    const toolCallId = 'call-task-queued-cancel'
    const queuedCommand = command({
      invocation: {
        kind: 'task_tool',
        parentMessageId: 'msg-parent',
        parentToolCallId: toolCallId
      },
      task: 'cancel queued child'
    })
    const queuedIdentity = createSpawnIdentity(queuedCommand)
    const queued = service.spawn(queuedCommand, {
      invocationRef: { ...invocationRef(), toolCallId },
      waitForCapacity: true
    })
    await vi.waitFor(() => expect(scheduler.snapshot().queued).toBe(1))

    const lifecycle = new SubagentLifecycleCoordinator(sessionStore, coordinator, registry, scheduler)
    await lifecycle.cancelRunTree(queuedIdentity.spawnRunId, 'cancel_queued_child')
    await expect(queued).resolves.toEqual(expect.objectContaining({ status: 'cancelled' }))
    expect(coordinator.getSnapshot('run-parent')?.status).toBe('running')

    release()
    await first
  })

  it('interrupted resume 无 permit 时保持 interrupted，不留下假 resuming', async () => {
    const spawnCommand = command()
    const identity = createSpawnIdentity(spawnCommand)
    const child = sessionStore.createChildIfAbsent({
      childSessionId: deriveChildSessionId(identity.spawnKey),
      workspaceRoot: workspace,
      mode: 'default',
      permissionMode: 'request_approval',
      task: spawnCommand.task,
      subagent: {
        lineage: {
          parentSessionId,
          parentRunId: 'run-parent',
          rootRunId: 'run-parent',
          depth: 1,
          spawnKey: identity.spawnKey,
          spawnRunId: identity.spawnRunId,
          origin: spawnCommand.invocation
        },
        profile: resolveSubagentProfileSnapshot(profile, 'explore'),
        header: modelHeader
      }
    }).session
    coordinator.startRun({
      kind: 'agent',
      runId: identity.spawnRunId,
      workspaceId: workspace,
      sessionId: child.id
    })
    coordinator.markRunning(identity.spawnRunId)
    coordinator.commitTerminal({ runId: identity.spawnRunId, status: 'interrupted' })
    const scheduler = new SubagentScheduler({ globalLimit: 1, perRootLimit: 1 })
    const occupied = await scheduler.acquire({
      runId: 'run-occupied',
      capacityKey: parentSessionId,
      requestKey: 'occupied'
    })
    const { service } = createService({ scheduler })

    await expect(service.spawn(spawnCommand, { invocationRef: invocationRef() }))
      .rejects.toMatchObject({
        name: 'SubagentScheduleRejectedError',
        rejection: expect.objectContaining({ code: 'global_limit' })
      })
    expect(coordinator.getSnapshot(identity.spawnRunId)?.status).toBe('interrupted')
    if (occupied.ok) occupied.permit.release()
  })

  it('首次 spawn 被调度器拒绝时写入 terminal run，不留下 record_missing 子会话', async () => {
    const scheduler = new SubagentScheduler({ globalLimit: 1, perRootLimit: 1 })
    const occupied = await scheduler.acquire({
      runId: 'run-occupied',
      capacityKey: parentSessionId,
      requestKey: 'occupied'
    })
    const spawnCommand = command()
    const identity = createSpawnIdentity(spawnCommand)
    const { service } = createService({ scheduler })

    const result = await service.spawn(spawnCommand, { invocationRef: invocationRef() })

    expect(result).toEqual(expect.objectContaining({
      childRunId: identity.spawnRunId,
      status: 'failed',
      failure: expect.objectContaining({ code: 'scheduler' })
    }))
    expect(coordinator.getSnapshot(identity.spawnRunId)?.status).toBe('failed')
    if (occupied.ok) occupied.permit.release()
  })

  it('同一 stable childRunId 已由其他服务持有 permit 时无副作用地结构化拒绝', async () => {
    const scheduler = new SubagentScheduler({ globalLimit: 2, perRootLimit: 2 })
    const spawnCommand = command()
    const identity = createSpawnIdentity(spawnCommand)
    const authoritative = await scheduler.acquire({
      runId: identity.spawnRunId,
      capacityKey: parentSessionId,
      requestKey: 'authoritative-service'
    })
    if (!authoritative.ok) throw new Error('expected permit')
    const { service } = createService({ scheduler })

    await expect(service.spawn(spawnCommand, { invocationRef: invocationRef() }))
      .rejects.toMatchObject({
        name: 'SubagentScheduleRejectedError',
        rejection: expect.objectContaining({ code: 'run_active' })
      })
    expect(coordinator.getSnapshot(identity.spawnRunId)).toBeNull()

    authoritative.permit.release()
  })

  it('两个服务实例竞争同一 command 时不会把权威执行的 Run 改写为失败', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolveWait) => { release = resolveWait })
    const scheduler = new SubagentScheduler({ globalLimit: 2, perRootLimit: 2 })
    const registry = new RunExecutionRegistry()
    const firstHost = createService({ wait, scheduler, registry })
    const secondHost = createService({ scheduler, registry })
    const spawnCommand = command()
    const identity = createSpawnIdentity(spawnCommand)

    const first = firstHost.service.spawn(spawnCommand, { invocationRef: invocationRef() })
    await vi.waitFor(() => expect(firstHost.prepareTurn).toHaveBeenCalledTimes(1))
    await expect(secondHost.service.spawn(spawnCommand, { invocationRef: invocationRef() }))
      .rejects.toThrow(`child run ${identity.spawnRunId} 已有活跃执行句柄`)

    expect(coordinator.getSnapshot(identity.spawnRunId)?.status).toBe('running')
    release()
    await expect(first).resolves.toEqual(expect.objectContaining({ status: 'completed' }))
    expect(coordinator.getSnapshot(identity.spawnRunId)?.status).toBe('completed')
  })

  it('拒绝新的 workflow 子代理 spawn，只保留历史只读兼容', async () => {
    const { service } = createService()
    await expect(
      service.spawn(
        command({
          invocation: {
            kind: 'workflow',
            workflowRunId: 'wf-1',
            phase: 'research',
            parentMessageId: 'msg-parent',
            parentToolCallId: 'call-task'
          }
        }),
        { invocationRef: invocationRef() }
      )
    ).rejects.toThrow(/workflow 子代理入口已移除/)
  })

  it('接力轮派遣的 child 把来源归一到最近的真实用户消息，而不是接力消息', async () => {
    // 真实用户消息 U → 上一轮 assistant A → 内部接力消息 R（role user 但非用户输入）
    sessionStore.appendMessageFast(parentSessionId, {
      id: 'msg-user-origin', role: 'user', content: '继续推进', timestamp: 1
    })
    sessionStore.appendMessageFast(parentSessionId, {
      id: 'msg-assistant-prev', role: 'assistant', content: '上一轮回答', timestamp: 2
    })
    sessionStore.appendMessageFast(parentSessionId, {
      id: 'msg-relay-internal',
      role: 'user',
      content: '',
      blocks: [{
        type: 'runtime_input',
        version: 1,
        inputKind: 'subagent_notification',
        notificationId: 'ntf_child_origin',
        sourceRunId: 'run-child-origin',
        afterStep: -1,
        order: 0,
        content: '后台子任务通知正文'
      }],
      internalSource: 'runtime_input',
      timestamp: 3
    })

    // 活跃接力轮：turnDraft 的投递事实指向接力消息，派遣发生在该轮内
    const relayRunId = 'run-parent-relay'
    coordinator.startRun({
      kind: 'agent',
      runId: relayRunId,
      workspaceId: workspace,
      sessionId: parentSessionId,
      messageId: 'msg-relay-internal'
    })
    coordinator.markRunning(relayRunId, 'msg-relay-internal')
    // 派遣要求 root run 有可用的执行栅栏
    coordinator.bindExecutionGeneration(relayRunId, 77)
    coordinator.upsertTurnDraft(relayRunId, {
      messageId: 'msg-relay-internal',
      userDelivery: {
        userMessageId: 'msg-relay-internal',
        modeInstruction: '',
        sessionPrefix: null
      },
      blocks: []
    })

    const { service } = createService()
    const spawnCommand = command({
      parentRunId: relayRunId,
      invocation: {
        kind: 'task_tool',
        parentMessageId: 'msg-relay-internal',
        parentToolCallId: 'call-relay-task'
      }
    })
    const result = await service.spawn(spawnCommand, {
      invocationRef: invocationRef({
        runId: relayRunId,
        messageId: 'msg-relay-internal',
        toolCallId: 'call-relay-task'
      })
    })

    const dispatch = coordinator.getSnapshot(result.childRunId)?.dispatch
    // 接力消息不是用户授权来源：预算链必须归到真实用户消息，否则每轮接力都会新开一条链
    expect(dispatch?.originUserMessageId).toBe('msg-user-origin')
    expect(dispatch?.originUserMessageId).not.toBe('msg-relay-internal')
    expect(dispatch?.parentMessageId).toBe('msg-relay-internal')
  })

  describe('followup', () => {
    function createTargetChild(options: {
      readonly parentId?: string
      readonly hasHeader?: boolean
      readonly rawProfile?: typeof profile
      readonly key?: string
    } = {}) {
      const key = options.key ?? 'followup-target-key'
      const rawProfile = options.rawProfile ?? profile
      return sessionStore.createChildIfAbsent({
        childSessionId: deriveChildSessionId(key),
        workspaceRoot: workspace,
        mode: 'default',
        permissionMode: 'request_approval',
        task: 'initial birth task',
        subagent: {
          lineage: {
            parentSessionId: options.parentId ?? parentSessionId,
            parentRunId: 'run-parent',
            rootRunId: 'run-parent',
            depth: 1,
            spawnKey: key,
            spawnRunId: 'run-birth-followup-target',
            origin: {
              kind: 'task_tool',
              parentMessageId: 'msg-parent',
              parentToolCallId: 'call-birth'
            }
          },
          profile: resolveSubagentProfileSnapshot(rawProfile, rawProfile.id),
          ...(options.hasHeader === false ? {} : { header: modelHeader })
        }
      }).session
    }

    function followupCommand(
      previousChildSessionId: string,
      overrides: Partial<FollowupSubagentCommand> = {}
    ): FollowupSubagentCommand {
      return {
        parentSessionId,
        parentRunId: 'run-parent',
        previousChildSessionId,
        parentMessageId: 'msg-parent',
        parentToolCallId: 'call-followup',
        task: 'continue the earlier work',
        ...overrides
      }
    }

    function followupRef(toolCallId = 'call-followup') {
      return {
        sessionId: parentSessionId,
        runId: 'run-parent',
        messageId: 'msg-parent',
        toolCallId
      }
    }

    it('子会话未被打开过也会在 followup 前恢复中断输出', async () => {
      const child = createTargetChild()
      const runId = child.subagent.lineage.spawnRunId
      coordinator.startRun({ runId, kind: 'agent', sessionId: child.id, workspaceId: workspace })
      coordinator.markRunning(runId, 'interrupted-child-output')
      coordinator.upsertTurnDraft(runId, { messageId: 'interrupted-child-output', userDelivery: {
        userMessageId: child.messages[0].id, sessionPrefix: null, modeInstruction: ''
      }, blocks: [{ type: 'text', content: '已检查首页，尚未检查移动端' }] })
      coordinator.commitTerminal({ runId, status: 'interrupted', reason: 'process_exit' })
      const { service, prepareTurn } = createService()
      await service.followup(followupCommand(child.id), { invocationRef: followupRef() })
      const restored = prepareTurn.mock.calls[0][0].childSession.messages
      expect(restored.map(message => message.id).slice(0, 2)).toEqual([child.messages[0].id, 'interrupted-child-output'])
      expect(restored[1].blocks).toContainEqual({ type: 'text', content: '已检查首页，尚未检查移动端' })
      expect(coordinator.getSnapshot(runId)?.turnDraft).toBeNull()
    })

    it('复用既有 childSessionId，产生与出生 spawnRunId 不同的新 run', async () => {
      const { service } = createService()
      const birth = await service.spawn(command(), { invocationRef: invocationRef() })

      const followupCmd = followupCommand(birth.childSessionId)
      const identity = createFollowupSpawnIdentity(followupCmd)
      const result = await service.followup(followupCmd, {
        invocationRef: followupRef()
      })

      expect(result.childSessionId).toBe(birth.childSessionId)
      expect(result.childRunId).not.toBe(birth.childRunId)
      expect(result.childRunId).toBe(identity.spawnRunId)
      expect(result.status).toBe('completed')
      expect(coordinator.getSnapshot(identity.spawnRunId)?.status).toBe('completed')
      expect(coordinator.getSnapshot(birth.childRunId)?.status).toBe('completed')
    })

    it('切换分支后模型追问与侧栏追问都拒绝已失效来源，且不写入子会话', async () => {
      sessionStore.appendMessageFast(parentSessionId, { id: 'original-user', role: 'user', content: '旧分支', timestamp: 1 })
      sessionStore.appendMessageFast(parentSessionId, { id: 'msg-parent', role: 'assistant', content: '旧派遣', timestamp: 2 })
      const { service } = createService()
      const birth = await service.spawn(command(), { invocationRef: invocationRef() })
      const active = await service.followup(followupCommand(birth.childSessionId), { invocationRef: followupRef() })
      expect(active.status).toBe('completed')

      sessionStore.setCurrentLeaf(parentSessionId, null)
      sessionStore.appendMessageFast(parentSessionId, { id: 'new-user', role: 'user', content: '新分支', timestamp: 3 })
      coordinator.updateDeliveryBinding(active.childRunId, { invalidatedReason: 'branch_invalidate:switched' })
      const recorded = sessionStore.load(birth.childSessionId)?.messages
      const runs = coordinator.listSnapshotsForSession(birth.childSessionId)
      await expect(service.followup(followupCommand(birth.childSessionId, { parentToolCallId: 'call-stale' }), {
        invocationRef: followupRef('call-stale')
      })).rejects.toThrow('当前分支没有该子任务')
      await expect(service.followupDirect({
        kind: 'followup', parentSessionId, childSessionId: birth.childSessionId,
        expectedRunId: active.childRunId, content: '旧分支的新指令'
      })).resolves.toMatchObject({ kind: 'rejected', code: 'not_found' })
      expect(sessionStore.load(birth.childSessionId)?.messages).toEqual(recorded)
      expect(coordinator.listSnapshotsForSession(birth.childSessionId)).toEqual(runs)
    })

    it('两次同文追问分别绑定自己的持久化用户消息', async () => {
      const { service, prepareTurn } = createService()
      const birth = await service.spawn(command(), { invocationRef: invocationRef() })
      for (const callId of ['same-text-1', 'same-text-2']) {
        await service.followup(followupCommand(birth.childSessionId, { parentToolCallId: callId, task: '重复文字' }), {
          invocationRef: followupRef(callId)
        })
      }
      const users = sessionStore.load(birth.childSessionId)!.messages.filter(message => message.role === 'user')
      expect(users.map(message => message.content)).toEqual(['inspect runtime', '重复文字', '重复文字'])
      expect(new Set(users.map(message => message.id)).size).toBe(3)
      for (const [index, [prepared]] of prepareTurn.mock.calls.entries()) {
        expect(prepared).toMatchObject({ userMessageId: users[index].id })
      }
    })

    it('侧栏追问将图片写入同一子会话，并随新轮次发给模型', async () => {
      sessionStore.appendMessageFast(parentSessionId, {
        id: 'msg-parent', role: 'user', content: 'inspect', timestamp: 1
      })
      const { service, prepareTurn } = createService()
      const birth = await service.spawn(command(), { invocationRef: invocationRef() })
      coordinator.commitTerminal({ runId: 'run-parent', status: 'completed' })
      const dataUrl = `nova-image://${birth.childSessionId}/image.png`
      const modelUrl = 'data:image/png;base64,AQID'
      const result = await service.followupDirect({
        kind: 'followup', parentSessionId, childSessionId: birth.childSessionId,
        expectedRunId: birth.childRunId, content: '核对截图'
      }, [{ dataUrl, mimeType: 'image/png', fileName: 'image.png', modelUrl }])
      if (result.kind !== 'accepted') throw new Error(`追问未接纳: ${JSON.stringify(result)}`)
      await vi.waitFor(() => expect(coordinator.getSnapshot(result.runId)?.status).toBe('completed'))
      const child = sessionStore.load(birth.childSessionId)
      expect(child?.messages.find(message => message.role === 'user' && message.blocks?.some(block => block.type === 'image'))?.blocks).toEqual([
        { type: 'text', content: '核对截图' }, { type: 'image', dataUrl, fileName: 'image.png', mimeType: 'image/png' }
      ])
      expect(prepareTurn.mock.results[1]?.value.agentLoop.sendMessage).toHaveBeenCalledWith([
        { type: 'text', text: '核对截图' }, { type: 'image_url', image_url: { url: modelUrl } }
      ], expect.anything(), expect.anything())
    })

    it('followup 后既有 subagent metadata 逐字段保持出生记录不变', async () => {
      const { service } = createService()
      const birth = await service.spawn(command(), { invocationRef: invocationRef() })
      const before = sessionStore.load(birth.childSessionId)
      if (before?.kind !== 'subagent') throw new Error('expected Child Session')
      const frozenMetadata = JSON.parse(JSON.stringify(before.subagent)) as typeof before.subagent
      const initialMessage = JSON.parse(JSON.stringify(before.messages[0])) as typeof before.messages[0]

      await service.followup(followupCommand(birth.childSessionId), {
        invocationRef: followupRef()
      })

      const after = sessionStore.load(birth.childSessionId)
      if (after?.kind !== 'subagent') throw new Error('expected Child Session')
      expect(after.subagent).toEqual(frozenMetadata)
      expect(after.subagent.lineage).toEqual(frozenMetadata.lineage)
      expect(after.subagent.profile).toEqual(frozenMetadata.profile)
      expect(after.subagent.header).toEqual(frozenMetadata.header)
      expect(after.messages[0]).toEqual(initialMessage)
    })

    it('同一 followup 命令在途共享 promise、冲突命令被拒、终态后重放不产生新 run', async () => {
      let release!: () => void
      const wait = new Promise<void>((resolveWait) => { release = resolveWait })
      const { service, prepareTurn } = createService({ wait })
      const child = createTargetChild()
      const followupCmd = followupCommand(child.id)
      const context = { invocationRef: followupRef() }

      const first = service.followup(followupCmd, context)
      const second = service.followup(followupCmd, context)
      expect(first).toBe(second)
      await expect(
        service.followup({ ...followupCmd, task: 'conflicting followup task' }, context)
      ).rejects.toThrow(/metadata 冲突/)
      release()
      const firstResult = await first

      const replayed = await service.followup(followupCmd, context)
      expect(replayed).toEqual(firstResult)
      expect(prepareTurn).toHaveBeenCalledTimes(1)
      expect(sessionStore.list().filter((item) => item.kind === 'subagent')).toHaveLength(1)
    })

    it('目标子会话不存在、指向 primary 或指向别的父会话均 fail closed', async () => {
      const { service, prepareTurn } = createService()
      const primary = sessionStore.create(workspace)
      const otherParent = sessionStore.create(workspace)
      const foreignChild = createTargetChild({
        parentId: otherParent.id,
        key: 'foreign-child-key'
      })

      await expect(
        service.followup(followupCommand('sess_sub_missing'), { invocationRef: followupRef() })
      ).rejects.toThrow(/目标子会话 sess_sub_missing 不存在/)
      await expect(
        service.followup(followupCommand(primary.id), { invocationRef: followupRef() })
      ).rejects.toThrow(/不是子代理会话/)
      await expect(
        service.followup(followupCommand(foreignChild.id), { invocationRef: followupRef() })
      ).rejects.toThrow(/不属于父会话/)
      expect(prepareTurn).not.toHaveBeenCalled()
    })

    it('无模型 header 的历史子会话被拒并提示重新派遣', async () => {
      const { service, prepareTurn } = createService()
      const legacy = createTargetChild({ hasHeader: false })

      await expect(
        service.followup(followupCommand(legacy.id), { invocationRef: followupRef() })
      ).rejects.toThrow(/缺少模型 header.*重新派遣/)
      expect(prepareTurn).not.toHaveBeenCalled()
    })

    it('上一轮 failed 或 cancelled 的子会话均可被 followup 续跑', async () => {
      for (const terminal of ['failed', 'cancelled'] as const) {
        const { service } = createService()
        const child = createTargetChild({ key: `followup-${terminal}-key` })
        const birthRunId = `run-birth-${terminal}`
        const started = coordinator.startRun({
          kind: 'agent',
          runId: birthRunId,
          workspaceId: workspace,
          sessionId: child.id
        })
        coordinator.markRunning(started.runId)
        coordinator.commitTerminal({ runId: birthRunId, status: terminal, reason: '上一轮结束' })

        const result = await service.followup(
          followupCommand(child.id, { parentToolCallId: `call-followup-${terminal}` }),
          { invocationRef: followupRef(`call-followup-${terminal}`) }
        )
        expect(result.status).toBe('completed')
        expect(result.childSessionId).toBe(child.id)
      }
    })

    it('模型 entry 漂移导致 header 无法路由时 followup 被拒且不产生 run', async () => {
      const child = createTargetChild()
      const followupCmd = followupCommand(child.id)
      const identity = createFollowupSpawnIdentity(followupCmd)
      const resolveExecutionTarget = vi.fn((input: { header?: unknown }) => {
        expect(input).toEqual({ header: modelHeader })
        throw new Error('provider 已禁用')
      })
      const { service, prepareTurn } = createService({ resolveExecutionTarget })

      await expect(
        service.followup(followupCmd, { invocationRef: followupRef() })
      ).rejects.toThrow(/已禁用/)
      expect(coordinator.getSnapshot(identity.spawnRunId)).toBeNull()
      expect(prepareTurn).not.toHaveBeenCalled()
    })

    it('isolation 按冻结 ceiling 派生：read_only 收到 readonly，workspace_write 收到 shared', async () => {
      const { service, prepareTurn } = createService()
      const readOnlyChild = createTargetChild()
      const codeProfile = {
        id: 'code',
        name: 'code',
        description: 'workspace writer',
        allowedTools: ['read', 'write'],
        prompt: 'implement changes',
        maxToolRounds: 30
      }
      const writeChild = createTargetChild({
        rawProfile: codeProfile,
        key: 'followup-write-target-key'
      })

      await service.followup(
        followupCommand(readOnlyChild.id, { parentToolCallId: 'call-followup-readonly' }),
        { invocationRef: followupRef('call-followup-readonly') }
      )
      await service.followup(
        followupCommand(writeChild.id, { parentToolCallId: 'call-followup-shared' }),
        { invocationRef: followupRef('call-followup-shared') }
      )

      expect(prepareTurn.mock.calls[0][0].isolation).toBe('readonly')
      expect(prepareTurn.mock.calls[1][0].isolation).toBe('shared')
    })

    it('followup 执行完整 turn 后在初始消息之后追加指令与回复并提交终态 run', async () => {
      const { service, prepareTurn } = createService()
      const child = createTargetChild()
      const followupCmd = followupCommand(child.id)
      const identity = createFollowupSpawnIdentity(followupCmd)

      const result = await service.followup(followupCmd, {
        invocationRef: followupRef()
      })

      expect(result.status).toBe('completed')
      expect(coordinator.getSnapshot(identity.spawnRunId)?.status).toBe('completed')
      const reloaded = sessionStore.load(child.id)
      if (reloaded?.kind !== 'subagent') throw new Error('expected Child Session')
      expect(reloaded.messages).toHaveLength(3)
      expect(reloaded.messages[0]).toEqual(
        expect.objectContaining({ role: 'user', content: 'initial birth task' })
      )
      expect(reloaded.messages[1]).toEqual(
        expect.objectContaining({ role: 'user', content: followupCmd.task })
      )
      expect(reloaded.messages[2]).toEqual(
        expect.objectContaining({ role: 'assistant', content: 'child summary' })
      )
      expect(prepareTurn).toHaveBeenCalledTimes(1)
    })

    it('追加指令以确定性身份持久化，终态重放不产生第二条指令消息', async () => {
      const { service } = createService()
      const child = createTargetChild()
      const followupCmd = followupCommand(child.id)

      const first = await service.followup(followupCmd, { invocationRef: followupRef() })
      const replayed = await service.followup(followupCmd, { invocationRef: followupRef() })
      expect(replayed.childRunId).toBe(first.childRunId)

      const reloaded = sessionStore.load(child.id)
      if (reloaded?.kind !== 'subagent') throw new Error('expected Child Session')
      const instructions = reloaded.messages.filter(
        (message) => message.role === 'user' && message.content === followupCmd.task
      )
      expect(instructions).toHaveLength(1)
    })

    it('目标子会话仍有其它 running run 时拒绝 followup，防双执行并发写同一会话历史', async () => {
      const child = createTargetChild()
      coordinator.startRun({
        kind: 'agent',
        runId: 'run-followup-occupied',
        workspaceId: workspace,
        sessionId: child.id
      })
      coordinator.markRunning('run-followup-occupied')
      const { service, prepareTurn } = createService()

      await expect(
        service.followup(followupCommand(child.id), { invocationRef: followupRef() })
      ).rejects.toThrow(/正在执行/)
      expect(prepareTurn).not.toHaveBeenCalled()
      expect(coordinator.getSnapshot('run-followup-occupied')?.status).toBe('running')
    })

    it('durable 已终态但进程内句柄未收敛时仍拒绝，防短暂终态窗口内放行', async () => {
      const child = createTargetChild()
      coordinator.startRun({
        kind: 'agent',
        runId: 'run-followup-lingering',
        workspaceId: workspace,
        sessionId: child.id
      })
      coordinator.markRunning('run-followup-lingering')
      coordinator.commitTerminal({ runId: 'run-followup-lingering', status: 'completed' })
      const { service, prepareTurn } = createService({
        hasSessionExecutionHandle: () => true
      })

      await expect(
        service.followup(followupCommand(child.id), { invocationRef: followupRef() })
      ).rejects.toThrow(/尚未收敛/)
      expect(prepareTurn).not.toHaveBeenCalled()
    })

    it('最近一轮 interrupted 且仍留 pending 交互时拒绝，防带着未答授权继续执行', async () => {
      const child = createTargetChild()
      coordinator.startRun({
        kind: 'agent',
        runId: 'run-followup-pending-auth',
        workspaceId: workspace,
        sessionId: child.id
      })
      coordinator.markRunning('run-followup-pending-auth')
      coordinator.inbox.enqueue({
        runId: 'run-followup-pending-auth',
        sessionId: child.id,
        messageId: '',
        type: 'permission',
        interactionId: 'interaction-followup-pending',
        payload: { toolName: 'bash' }
      })
      coordinator.commitTerminal({
        runId: 'run-followup-pending-auth',
        status: 'interrupted',
        reason: 'process_exit'
      })
      const { service, prepareTurn } = createService()

      await expect(
        service.followup(followupCommand(child.id), { invocationRef: followupRef() })
      ).rejects.toThrow(/待处理的授权/)
      expect(prepareTurn).not.toHaveBeenCalled()
    })

    it('挂起交互已 answered 时放行，不把已处理交互误当阻塞', async () => {
      const child = createTargetChild()
      coordinator.startRun({
        kind: 'agent',
        runId: 'run-followup-answered-auth',
        workspaceId: workspace,
        sessionId: child.id
      })
      coordinator.markRunning('run-followup-answered-auth')
      coordinator.inbox.enqueue({
        runId: 'run-followup-answered-auth',
        sessionId: child.id,
        messageId: '',
        type: 'permission',
        interactionId: 'interaction-followup-answered',
        payload: { toolName: 'bash' }
      })
      coordinator.updateInteraction('run-followup-answered-auth', 'interaction-followup-answered', {
        status: 'answered',
        version: 2
      })
      coordinator.commitTerminal({
        runId: 'run-followup-answered-auth',
        status: 'interrupted',
        reason: 'process_exit'
      })
      const { service, prepareTurn } = createService()

      const result = await service.followup(followupCommand(child.id), {
        invocationRef: followupRef()
      })

      expect(result.status).toBe('completed')
      expect(prepareTurn).toHaveBeenCalledTimes(1)
    })

    it('句柄释放且无活跃 run 后放行，不因短暂占用永久卡死', async () => {
      const child = createTargetChild()
      coordinator.startRun({
        kind: 'agent',
        runId: 'run-followup-handle-release',
        workspaceId: workspace,
        sessionId: child.id
      })
      coordinator.markRunning('run-followup-handle-release')
      coordinator.commitTerminal({ runId: 'run-followup-handle-release', status: 'completed' })
      let handleActive = true
      const { service, prepareTurn } = createService({
        hasSessionExecutionHandle: () => handleActive
      })

      await expect(
        service.followup(followupCommand(child.id), { invocationRef: followupRef() })
      ).rejects.toThrow(/尚未收敛/)

      handleActive = false
      const result = await service.followup(followupCommand(child.id), {
        invocationRef: followupRef()
      })
      expect(result.status).toBe('completed')
      expect(prepareTurn).toHaveBeenCalledTimes(1)
    })

    it('并发两次不同 toolCallId 的 followup 指向同一子会话时只放行一个，另一个被拒', async () => {
      let release!: () => void
      const wait = new Promise<void>((resolveWait) => { release = resolveWait })
      const child = createTargetChild()
      const { service, prepareTurn } = createService({ wait })
      const firstCommand = followupCommand(child.id, { parentToolCallId: 'call-followup-a' })
      const firstIdentity = createFollowupSpawnIdentity(firstCommand)

      const first = service.followup(firstCommand, {
        invocationRef: followupRef('call-followup-a')
      })
      await vi.waitFor(() =>
        expect(coordinator.getSnapshot(firstIdentity.spawnRunId)?.status).toBe('running')
      )
      await expect(
        service.followup(
          followupCommand(child.id, { parentToolCallId: 'call-followup-b' }),
          { invocationRef: followupRef('call-followup-b') }
        )
      ).rejects.toThrow(/正在执行/)
      expect(prepareTurn).toHaveBeenCalledTimes(1)

      release()
      const firstResult = await first
      expect(firstResult.status).toBe('completed')
    })

    it('本次 followup 自己的 run 崩溃残留为 running 且无句柄时，重试不被忙检查误拒并收敛恢复', async () => {
      const child = createTargetChild()
      const followupCmd = followupCommand(child.id)
      const identity = createFollowupSpawnIdentity(followupCmd)
      coordinator.startRun({
        kind: 'agent',
        runId: identity.spawnRunId,
        workspaceId: workspace,
        sessionId: child.id
      })
      coordinator.markRunning(identity.spawnRunId)
      const { service, prepareTurn } = createService()

      const result = await service.followup(followupCmd, { invocationRef: followupRef() })

      expect(result.status).toBe('completed')
      expect(result.childRunId).toBe(identity.spawnRunId)
      expect(coordinator.getSnapshot(identity.spawnRunId)?.status).toBe('completed')
      expect(prepareTurn).toHaveBeenCalledTimes(1)
    })

    it('createFollowupSpawnIdentity 同输入同输出、关键字段变化即换身份且不与 task_tool 冲突', () => {
      const followupCmd = followupCommand('sess_sub_target')
      const identity = createFollowupSpawnIdentity(followupCmd)
      expect(createFollowupSpawnIdentity(followupCmd)).toEqual(identity)

      const toolChanged = createFollowupSpawnIdentity({
        ...followupCmd,
        parentToolCallId: 'call-followup-other'
      })
      expect(toolChanged.spawnKey).not.toBe(identity.spawnKey)
      expect(toolChanged.spawnRunId).not.toBe(identity.spawnRunId)

      const childChanged = createFollowupSpawnIdentity({
        ...followupCmd,
        previousChildSessionId: 'sess_sub_other'
      })
      expect(childChanged.spawnKey).not.toBe(identity.spawnKey)
      expect(childChanged.spawnRunId).not.toBe(identity.spawnRunId)

      expect(identity.spawnKey.startsWith('task_followup:')).toBe(true)
      const taskToolIdentity = createSpawnIdentity(command())
      expect(taskToolIdentity.spawnKey.startsWith('task_tool:')).toBe(true)
      expect(identity.spawnKey).not.toBe(taskToolIdentity.spawnKey)
      expect(identity.spawnRunId).not.toBe(taskToolIdentity.spawnRunId)
    })
  })

  describe('resume', () => {
    function createTargetChild(options: {
      readonly key?: string
    } = {}) {
      const key = options.key ?? `resume-target-${Date.now()}-${Math.random()}`
      return sessionStore.createChildIfAbsent({
        childSessionId: deriveChildSessionId(key),
        workspaceRoot: workspace,
        mode: 'default',
        permissionMode: 'request_approval',
        task: 'initial birth task',
        subagent: {
          lineage: {
            parentSessionId,
            parentRunId: 'run-parent',
            rootRunId: 'run-parent',
            depth: 1,
            spawnKey: key,
            spawnRunId: `run-birth-${key}`,
            origin: {
              kind: 'task_tool',
              parentMessageId: 'msg-parent',
              parentToolCallId: 'call-birth'
            }
          },
          profile: resolveSubagentProfileSnapshot(profile, profile.id),
          header: modelHeader
        }
      }).session
    }

    function followupCmd(
      previousChildSessionId: string,
      overrides: Partial<FollowupSubagentCommand> = {}
    ): FollowupSubagentCommand {
      return {
        parentSessionId,
        parentRunId: 'run-parent',
        previousChildSessionId,
        parentMessageId: 'msg-parent',
        parentToolCallId: 'call-followup-resume',
        task: 'resume the interrupted work',
        ...overrides
      }
    }

    function ref(toolCallId = 'call-followup-resume') {
      return {
        sessionId: parentSessionId,
        runId: 'run-parent',
        messageId: 'msg-parent',
        toolCallId
      }
    }

    it('指定 run 不存在时拒绝', async () => {
      const child = createTargetChild({ key: 'resume-nonexistent' })
      const { service } = createService()
      await expect(
        service.followup(
          followupCmd(child.id, { resumeRunId: 'run-no-such' }),
          { invocationRef: ref() }
        )
      ).rejects.toThrow('不存在')
    })

    it('指定 run 不属于该子会话时拒绝', async () => {
      const childA = createTargetChild({ key: 'resume-wrong-child-a' })
      const childB = createTargetChild({ key: 'resume-wrong-child-b' })
      coordinator.startRun({ kind: 'agent', runId: 'run-b-child', sessionId: childB.id, workspaceId: workspace })
      coordinator.commitTerminal({ runId: 'run-b-child', status: 'interrupted' })
      const { service } = createService()
      await expect(
        service.followup(
          followupCmd(childA.id, { resumeRunId: 'run-b-child' }),
          { invocationRef: ref() }
        )
      ).rejects.toThrow('不属于该子会话')
    })

    it('指定 run 非 interrupted 状态时拒绝', async () => {
      const child = createTargetChild({ key: 'resume-not-inter' })
      coordinator.startRun({ kind: 'agent', runId: 'run-not-inter', sessionId: child.id, workspaceId: workspace })
      coordinator.commitTerminal({ runId: 'run-not-inter', status: 'completed' })
      const { service } = createService()
      await expect(
        service.followup(
          followupCmd(child.id, { resumeRunId: 'run-not-inter' }),
          { invocationRef: ref() }
        )
      ).rejects.toThrow('只能恢复中断或因停止被取消的子 run（当前 completed）')
    })

    it('指定 run 有活跃执行句柄时拒绝', async () => {
      const child = createTargetChild({ key: 'resume-active-handle' })
      coordinator.startRun({ kind: 'agent', runId: 'run-active-handle', sessionId: child.id, workspaceId: workspace })
      coordinator.commitTerminal({ runId: 'run-active-handle', status: 'interrupted' })
      const registry = new RunExecutionRegistry()
      const release = vi.fn()
      // provide proper settled promise so registry.register() doesn't throw
      registry.register({ runId: 'run-active-handle', generation: 1, release, settled: Promise.resolve() })
      const { service } = createService({
        registry,
        isRunExecutionActive: (runId) => registry.get(runId) !== null
      })
      await expect(
        service.followup(
          followupCmd(child.id, { resumeRunId: 'run-active-handle' }),
          { invocationRef: ref() }
        )
      ).rejects.toThrow('仍有活跃执行句柄')
    })

    it('指定 run 有 pending 交互时拒绝', async () => {
      const child = createTargetChild({ key: 'resume-pending' })
      // 恢复目标：旧 run 带未决交互
      coordinator.startRun({ kind: 'agent', runId: 'run-pending', sessionId: child.id, workspaceId: workspace })
      coordinator.inbox.enqueue({
        interactionId: 'i-pending',
        runId: 'run-pending',
        sessionId: child.id,
        messageId: 'msg-pending',
        type: 'permission',
        status: 'pending',
        payload: {},
        version: 1
      })
      coordinator.commitTerminal({ runId: 'run-pending', status: 'interrupted' })
      // 子会话最新 run 无未决交互：既有会话级检查放行，由 resume 校验链拒绝
      coordinator.startRun({ kind: 'agent', runId: 'run-latest-clean', sessionId: child.id, workspaceId: workspace })
      coordinator.commitTerminal({ runId: 'run-latest-clean', status: 'interrupted' })

      const { service } = createService()
      await expect(
        service.followup(
          followupCmd(child.id, { resumeRunId: 'run-pending' }),
          { invocationRef: ref() }
        )
      ).rejects.toThrow('有待处理交互')
    })

    it('resume 使用旧 run 事实：新 run 的 dispatch.sourceChildRunId 指向旧 run；旧 run 仍 interrupted', async () => {
      const child = createTargetChild({ key: 'resume-use-facts' })
      const oldRunId = `run-resume-old-${Date.now()}`
      // old run 有 committed 和 executing tool 记录，但不留 turnDraft（防止 recoverSessionTurnDrafts 触发）
      coordinator.startRun({ kind: 'agent', runId: oldRunId, sessionId: child.id, workspaceId: workspace })
      coordinator.markRunning(oldRunId, 'msg-old')
      coordinator.recordToolPhase(oldRunId, 'read-1', 'read', 'committed', { idempotent: true })
      coordinator.recordToolPhase(oldRunId, 'write-1', 'write', 'executing', { idempotent: false })
      coordinator.commitTerminal({ runId: oldRunId, status: 'interrupted' })

      const { service, prepareTurn } = createService()
      const result = await service.followup(
        followupCmd(child.id, { resumeRunId: oldRunId }),
        { invocationRef: ref() }
      )
      expect(result.status).toBe('completed')
      const newRunId = result.childRunId
      expect(newRunId).not.toBe(oldRunId)

      const newSnap = coordinator.getSnapshot(newRunId)
      expect(newSnap?.dispatch?.sourceChildRunId).toBe(oldRunId)
      expect(newSnap?.dispatch?.callKind).toBe('task_followup')
      expect(newSnap?.dispatch?.execution).toBe('sync')
      expect(newSnap?.dispatch?.parentSessionId).toBe(parentSessionId)

      const oldSnap = coordinator.getSnapshot(oldRunId)
      expect(oldSnap?.status).toBe('interrupted')

      const preparedResult = prepareTurn.mock.results.at(-1)?.value as { agentLoop: AgentLoop }
      expect(preparedResult).toBeDefined()
      const sendMessageMock = preparedResult.agentLoop.sendMessage as unknown as Mock
      const sentTask = sendMessageMock.mock.calls.at(-1)?.[0] as string
      expect(sentTask).toContain('read')
      expect(sentTask).toContain('禁止自动重放')
    })

    it('同一命令重试幂等：第一次 resume 后收敛新 run 为 interrupted，再用同一命令 followup → 复用同一新 run', async () => {
      const child = createTargetChild({ key: 'resume-idempotent' })
      const oldRunId = `run-resume-idempotent-old-${Date.now()}`
      coordinator.startRun({ kind: 'agent', runId: oldRunId, sessionId: child.id, workspaceId: workspace })
      coordinator.commitTerminal({ runId: oldRunId, status: 'interrupted' })

      const { service } = createService()
      const first = await service.followup(
        followupCmd(child.id, { resumeRunId: oldRunId }),
        { invocationRef: ref() }
      )
      const newRunId = first.childRunId

      coordinator.commitTerminal({ runId: newRunId, status: 'interrupted' })

      const second = await service.followup(
        followupCmd(child.id, { resumeRunId: oldRunId }),
        { invocationRef: ref() }
      )
      expect(second.childRunId).toBe(newRunId)
      const snap = coordinator.getSnapshot(newRunId)
      expect(snap?.status).toBe('completed')
    })

    it('直连恢复被连带停止的子任务，确认未提交工具后在原会话接纳一次', async () => {
      const child = createTargetChild()
      const sourceId = 'stopped-child'
      sessionStore.appendMessageFast(parentSessionId, {
        role: 'user', id: 'parent-input', content: '检查工作区', timestamp: 1
      })
      coordinator.startRun({
        kind: 'agent', runId: sourceId, sessionId: child.id, workspaceId: workspace,
        dispatch: {
          version: 1, callKind: 'task', execution: 'sync', parentSessionId, parentRunId: 'run-parent',
          parentMessageId: 'msg-parent', originUserMessageId: 'parent-input', topParentSessionId: parentSessionId
        }
      })
      coordinator.markRunning(sourceId, 'stopped-message')
      coordinator.recordToolPhase(sourceId, 'read-finished', 'read', 'committed', { idempotent: true })
      coordinator.recordToolPhase(sourceId, 'write-uncertain', 'write', 'executing', { idempotent: false })
      coordinator.updateDeliveryBinding(sourceId, { invalidatedReason: 'control_intent:stop:run-parent' })
      coordinator.commitTerminal({ runId: sourceId, status: 'cancelled' })
      const { service, prepareTurn } = createService()
      const request = { kind: 'resume' as const, parentSessionId, childSessionId: child.id, resumeRunId: sourceId }

      expect(await service.resumeDirect(request)).toEqual({
        kind: 'needs_confirmation', uncertainTools: [{ toolName: 'write', target: 'write-uncertain' }]
      })
      expect(coordinator.listSnapshotsForSession(child.id)).toHaveLength(1)
      expect(prepareTurn).not.toHaveBeenCalled()

      const result = await service.resumeDirect({ ...request, acknowledgeUncertainTools: true })
      expect(result.kind).toBe('accepted')
      if (result.kind !== 'accepted') throw new Error('子任务恢复未接纳')
      await vi.waitFor(() => expect(coordinator.getSnapshot(result.runId)?.status).toBe('completed'))
      const resumed = coordinator.getSnapshot(result.runId)!
      expect(resumed.sessionId).toBe(child.id)
      expect(resumed.dispatch).toMatchObject({ callKind: 'direct_resume', sourceChildRunId: sourceId, execution: 'sync' })
      expect(resumed.deliveryBinding?.invalidatedReason).toBeUndefined()
      expect(resumed.toolCommits ?? []).toEqual([])
      expect(sessionStore.load(parentSessionId)?.messages.map(message => message.id)).toEqual(['parent-input'])
      expect(await service.resumeDirect(request)).toMatchObject({ kind: 'rejected', code: 'stale_run' })
    })

    it('普通 followup（无 resumeRunId）行为完全不变：新 run 不带 sourceChildRunId', async () => {
      const child = createTargetChild({ key: 'resume-normal' })
      coordinator.startRun({ kind: 'agent', runId: 'run-normal-followup', sessionId: child.id, workspaceId: workspace })
      coordinator.commitTerminal({ runId: 'run-normal-followup', status: 'interrupted' })

      const { service } = createService()
      const result = await service.followup(followupCmd(child.id), { invocationRef: ref() })
      const snap = coordinator.getSnapshot(result.childRunId)
      expect(snap?.dispatch?.sourceChildRunId).toBeUndefined()
      expect(snap?.dispatch?.callKind).toBe('task_followup')
    })

    it('模型失效时 resume 失败，旧 run 状态不变', async () => {
      const child = createTargetChild({ key: 'resume-model-fail' })
      coordinator.startRun({ kind: 'agent', runId: 'run-model-fail', sessionId: child.id, workspaceId: workspace })
      coordinator.commitTerminal({ runId: 'run-model-fail', status: 'interrupted' })

      const resolveExecutionTarget = vi.fn(() => { throw new Error('provider 已禁用') })
      const { service } = createService({ resolveExecutionTarget })

      await expect(
        service.followup(
          followupCmd(child.id, { resumeRunId: 'run-model-fail' }),
          { invocationRef: ref() }
        )
      ).rejects.toThrow('provider 已禁用')

      const oldSnap = coordinator.getSnapshot('run-model-fail')
      expect(oldSnap?.status).toBe('interrupted')
    })

    it('普通 spawn 的 child run 带 dispatch（callKind task；topParentSessionId 正确）', async () => {
      const { service } = createService()
      coordinator.bindExecutionGeneration('run-parent', 99)
      const result = await service.spawn(command(), { invocationRef: invocationRef() })
      const snap = coordinator.getSnapshot(result.childRunId)
      expect(snap?.dispatch?.callKind).toBe('task')
      expect(snap?.dispatch?.execution).toBe('sync')
      expect(snap?.dispatch?.topParentSessionId).toBe(parentSessionId)
    })

    it('batch_tool 派生的 spawn 带 callKind batch_task', async () => {
      const { service } = createService()
      coordinator.bindExecutionGeneration('run-parent', 99)
      const result = await service.spawn(
        command({
          invocation: { kind: 'task_tool', parentToolCallId: 'call:batch:task_1', parentMessageId: 'msg-parent' },
          parentToolCallId: 'call:batch:task_1'
        }),
        { invocationRef: invocationRef({ toolCallId: 'call:batch:task_1' }) }
      )
      const snap = coordinator.getSnapshot(result.childRunId)
      expect(snap?.dispatch?.callKind).toBe('batch_task')
    })
  })

  describe('settleSubagentToolCall', () => {
    let settlementCallCount = 0

    async function makeSettledTask(opts: {
      sessionStore: SessionStore
      coordinator: ReturnType<typeof createRunCoordinator>
      parentSessionId: string
      childFinalText?: string
      status?: RunSnapshot['status']
      terminalReason?: string
      incompleteReason?: RunSnapshot['incompleteReason']
      invocationRefOverride?: { messageId: string; toolCallId: string }
    }) {
      const { sessionStore, coordinator, parentSessionId, childFinalText = 'done', status = 'completed', terminalReason, incompleteReason, invocationRefOverride } = opts
      const ref = invocationRef(invocationRefOverride ?? {})
      const cmd = command({
        invocation: {
          kind: 'task_tool',
          parentMessageId: ref.messageId,
          parentToolCallId: ref.toolCallId
        }
      })
      const { service } = createService({ childFinalText })
      const exec = await service.spawn(cmd, { invocationRef: ref })
      // Use terminalTransitionId to force override even if already terminal
      coordinator.commitTerminal({
        runId: exec.childRunId,
        status,
        terminalTransitionId: 'forced-' + Math.random(),
        ...(terminalReason ? { reason: terminalReason } : {}),
        ...(incompleteReason ? { incompleteReason } : {})
      })
      return { exec, cmd }
    }

    it('followup 不污染旧 task：不同 toolCallId 独立结算，互不干扰', async () => {
      const unique = `settle1-${++settlementCallCount}`
      const { service } = createService({ childFinalText: 'spawn result' })
      const cmd = command({ invocation: { kind: 'task_tool', parentMessageId: 'msg-parent', parentToolCallId: `call-${unique}` } })
      const exec = await service.spawn(cmd, { invocationRef: { sessionId: parentSessionId, runId: 'run-parent', messageId: 'msg-parent', toolCallId: `call-${unique}` } })
      coordinator.commitTerminal({ runId: exec.childRunId, status: 'completed' })

      // 结算 task 调用（unique toolCallId）
      const settlement = settleSubagentToolCall(
        { sessionStore, runCoordinator: coordinator },
        { sessionId: parentSessionId, parentRunId: 'run-parent', parentMessageId: 'msg-parent', toolCallId: `call-${unique}`, toolName: 'task', args: { subagent_type: 'explore', task: 'inspect runtime' } }
      )
      expect(settlement).not.toBeNull()
      expect(settlement!.status).toBe('success')
      expect(settlement!.result).toContain('spawn result')
    })

    it('恢复与正常路径一致：真实 spawn 到 completed，settlement.status === success 且 result 与 buildSubagentToolResult 逐字节相等', async () => {
      const unique = `settle2-${++settlementCallCount}`
      const { exec } = await makeSettledTask({
        sessionStore, coordinator, parentSessionId,
        childFinalText: 'real result text',
        status: 'completed',
        invocationRefOverride: { messageId: 'msg-parent', toolCallId: `call-${unique}` }
      })
      const child = sessionStore.load(exec.childSessionId)!
      const run = coordinator.getSnapshot(exec.childRunId)!
      const projected = projectSubagentExecutionResult({ childSession: child, runSnapshot: run })
      expect(projected.nickname).toBeTruthy()
      const expectedResult = buildSubagentToolResult(
        `[子代理 ${projected.nickname}(explore) / 会话 ${exec.childSessionId} / run ${exec.childRunId}]`,
        projected
      ).output
      const settlement = settleSubagentToolCall(
        { sessionStore, runCoordinator: coordinator },
        { sessionId: parentSessionId, parentRunId: 'run-parent', parentMessageId: 'msg-parent', toolCallId: `call-${unique}`, toolName: 'task', args: { subagent_type: 'explore', task: 'inspect runtime' } }
      )
      expect(settlement).not.toBeNull()
      expect(settlement!.status).toBe('success')
      expect(settlement!.result).toBe(expectedResult)
    })

    it('interrupted child 结算：error 文本含 nickname/childSessionId/runId/已提交计数/resume 入口提示', async () => {
      const unique = `settle3-${++settlementCallCount}`
      // makeSettledTask creates child + run but commits 'completed' via reconcileAgentTurnTerminal.
      // Override to 'interrupted' by mutating the stored snapshot directly (commitTerminal
      // after 'completed' is a no-op since completed is terminal).
      const { exec } = await makeSettledTask({
        sessionStore, coordinator, parentSessionId,
        invocationRefOverride: { messageId: 'msg-parent', toolCallId: `call-${unique}` }
      })
      // Directly mutate stored snapshot — bypass commitTerminal's terminal guard
      const stored = (coordinator as unknown as Record<string, unknown>).runs.get(exec.childRunId) as Record<string, unknown> | undefined
      expect(stored).toBeDefined()
      stored!.status = 'interrupted'
      stored!.terminalReason = 'process_exit'

      const settlement = settleSubagentToolCall(
        { sessionStore, runCoordinator: coordinator },
        { sessionId: parentSessionId, parentRunId: 'run-parent', parentMessageId: 'msg-parent', toolCallId: `call-${unique}`, toolName: 'task', args: { subagent_type: 'explore', task: 'inspect runtime' } }
      )
      expect(settlement).not.toBeNull()
      expect(settlement!.status).toBe('error')
      expect(settlement!.result).toContain(`子代理「${exec.nickname}」`)
      expect(settlement!.result).toContain(`child_session_id="${exec.childSessionId}"`)
      expect(settlement!.result).toContain(exec.childRunId)
      expect(settlement!.result).toContain('task_followup')
      expect(settlement!.result).toContain('已提交工具调用')
    })

    it('未创建（child 与 run 均无）返回精确缺失文案，不伪造成功', async () => {
      const unique = `settle4-${++settlementCallCount}`
      const neverCreated = settleSubagentToolCall(
        { sessionStore, runCoordinator: coordinator },
        { sessionId: parentSessionId, parentRunId: 'run-parent', parentMessageId: 'msg-parent', toolCallId: `call-${unique}`, toolName: 'task', args: { subagent_type: 'explore', task: 'inspect runtime' } }
      )
      expect(neverCreated).not.toBeNull()
      expect(neverCreated!.status).toBe('error')
      expect(neverCreated!.result).toContain('均不存在')
      expect(neverCreated!.result).toContain('未被执行')
    })

    it('batch 结算：两项均未创建，整体 error 且结果为 JSON 格式含 rejected', async () => {
      const unique = `settle5-${++settlementCallCount}`
      const settlement = settleSubagentToolCall(
        { sessionStore, runCoordinator: coordinator },
        {
          sessionId: parentSessionId,
          parentRunId: 'run-parent',
          parentMessageId: 'msg-parent',
          toolCallId: `call-${unique}`,
          toolName: 'batch_task',
          args: {
            items: [
              { itemId: 'a', profileId: 'explore', task: 'inspect runtime' },
              { itemId: 'b', profileId: 'explore', task: 'inspect runtime 2' }
            ]
          }
        }
      )
      expect(settlement).not.toBeNull()
      expect(settlement!.status).toBe('error')
      expect(settlement!.result).toContain('工具执行失败:')
      expect(settlement!.result).toContain('批次部分失败')
      const jsonStart = settlement!.result.indexOf('{')
      const parsed = JSON.parse(settlement!.result.slice(jsonStart))
      expect(parsed.results).toBeDefined()
      expect(Array.isArray(parsed.results)).toBe(true)
      expect(parsed.results.length).toBe(2)
    })

    it('followup 不依赖父消息归档：直接以坐标+参数结算 followup run', async () => {
      const unique = `settle6-${++settlementCallCount}`
      coordinator.markRunning('run-parent', 'msg-parent')
      coordinator.bindExecutionGeneration('run-parent', 41)
      coordinator.startRun({ kind: 'agent', runId: `run-followup-${unique}`, workspaceId: workspace, sessionId: parentSessionId })
      coordinator.markRunning(`run-followup-${unique}`, `msg-followup-${unique}`)
      coordinator.commitTerminal({ runId: `run-followup-${unique}`, status: 'completed' })

      const settlement = settleSubagentToolCall(
        { sessionStore, runCoordinator: coordinator },
        { sessionId: parentSessionId, parentRunId: `run-followup-${unique}`, parentMessageId: `msg-followup-${unique}`, toolCallId: `call-followup-${unique}`, toolName: 'task_followup', args: { child_session_id: 'sess-sub-nonexistent', task: 'continue' } }
      )
      expect(settlement).not.toBeNull()
      expect(settlement!.status).toBe('error')
    })

    it('结算幂等无副作用：连续两次调用结果相等，且不改变 store/coordinator 内容', async () => {
      const unique = `settle7-${++settlementCallCount}`
      const svc = createService({ childFinalText: 'idempotency check' })
      coordinator.bindExecutionGeneration('run-parent', 99)
      const cmd = command({ invocation: { kind: 'task_tool', parentMessageId: 'msg-parent', parentToolCallId: `call-${unique}` } })
      const exec = await svc.service.spawn(cmd, {
        invocationRef: { sessionId: parentSessionId, runId: 'run-parent', messageId: 'msg-parent', toolCallId: `call-${unique}` }
      })
      coordinator.commitTerminal({ runId: exec.childRunId, status: 'completed' })

      const snapshotStore = JSON.stringify([...sessionStore.listInternal()])
      const snapshotRuns = coordinator.getSnapshot(exec.childRunId)

      const first = settleSubagentToolCall(
        { sessionStore, runCoordinator: coordinator },
        { sessionId: parentSessionId, parentRunId: 'run-parent', parentMessageId: 'msg-parent', toolCallId: `call-${unique}`, toolName: 'task', args: { subagent_type: 'explore', task: 'inspect runtime' } }
      )
      const second = settleSubagentToolCall(
        { sessionStore, runCoordinator: coordinator },
        { sessionId: parentSessionId, parentRunId: 'run-parent', parentMessageId: 'msg-parent', toolCallId: `call-${unique}`, toolName: 'task', args: { subagent_type: 'explore', task: 'inspect runtime' } }
      )
      expect(first).toEqual(second)
      expect(JSON.stringify([...sessionStore.listInternal()])).toBe(snapshotStore)
      const afterRuns = coordinator.getSnapshot(exec.childRunId)
      expect(afterRuns?.updatedAt ?? 0).toBe(snapshotRuns?.updatedAt ?? 0)
    })
  })

  describe('子代理名字分配与冻结', () => {
    it('新建子会话冻结 presentation 到 session.json 且 session.title 等于归一化短标题', async () => {
      const allocator = new SubagentNicknameAllocator({
        listSessions: () => sessionStore.listInternal(),
        random: () => 0
      })
      const { service } = createService({ nicknameAllocator: allocator })

      const explicit = await service.spawn(
        command({
          title: '  梳理\n  后端基础设施  ',
          task: '请完整检查后端所有服务模块',
          invocation: { kind: 'task_tool', parentMessageId: 'msg-parent', parentToolCallId: 'call-title-explicit' }
        }),
        { invocationRef: invocationRef({ toolCallId: 'call-title-explicit' }) }
      )
      const explicitDisk = JSON.parse(
        fs.readFileSync(join(tempRoot, 'sessions', explicit.childSessionId, 'session.json'), 'utf-8')
      ) as { title?: string; subagent?: { presentation?: { nickname: string; title: string } } }
      expect(explicitDisk.subagent?.presentation).toEqual({
        nickname: '柠檬',
        title: '梳理 后端基础设施'
      })
      expect(explicitDisk.title).toBe('梳理 后端基础设施')

      const fallback = await service.spawn(
        command({
          task: '\n  \n  检查   重试逻辑  \n后续详细说明',
          invocation: { kind: 'task_tool', parentMessageId: 'msg-parent', parentToolCallId: 'call-title-fallback' }
        }),
        { invocationRef: invocationRef({ toolCallId: 'call-title-fallback' }) }
      )
      const fallbackChild = sessionStore.load(fallback.childSessionId)
      expect(fallbackChild?.kind).toBe('subagent')
      if (fallbackChild?.kind === 'subagent') {
        expect(fallbackChild.subagent.presentation).toEqual({
          nickname: '草莓',
          title: '检查 重试逻辑'
        })
        expect(fallbackChild.title).toBe('检查 重试逻辑')
      }
    })

    it('同一 spawnKey 重试沿用已冻结名字，旧会话无 presentation 时也能幂等重放', async () => {
      const allocator = new SubagentNicknameAllocator({
        listSessions: () => sessionStore.listInternal(),
        random: () => 0
      })
      const allocateSpy = vi.spyOn(allocator, 'allocate')
      const { service } = createService({ nicknameAllocator: allocator })

      const cmd = command({
        title: '核对边界',
        invocation: { kind: 'task_tool', parentMessageId: 'msg-parent', parentToolCallId: 'call-idempotent' }
      })
      const ref = invocationRef({ toolCallId: 'call-idempotent' })
      const first = await service.spawn(cmd, { invocationRef: ref })
      const replayed = await service.spawn(cmd, { invocationRef: ref })

      expect(replayed.childSessionId).toBe(first.childSessionId)
      expect(allocateSpy).toHaveBeenCalledTimes(1)
      const persisted = sessionStore.load(first.childSessionId)
      expect(persisted?.kind === 'subagent' ? persisted.subagent.presentation : undefined).toEqual({
        nickname: '柠檬',
        title: '核对边界'
      })

      // 历史子会话（无 presentation）重放时不重新分配且不触发 metadata 冲突
      const legacyCmd = command({
        invocation: { kind: 'task_tool', parentMessageId: 'msg-parent', parentToolCallId: 'call-legacy-replay' }
      })
      const legacyIdentity = createSpawnIdentity(legacyCmd)
      const legacySessionId = deriveChildSessionId(legacyIdentity.spawnKey)
      const legacyProfile = resolveSubagentProfileSnapshot(profile, 'explore', {})
      sessionStore.createChildIfAbsent({
        childSessionId: legacySessionId,
        workspaceRoot: workspace,
        mode: 'default',
        permissionMode: 'request_approval',
        task: legacyCmd.task,
        codeIndexEnabled: true,
        subagent: {
          lineage: {
            parentSessionId,
            parentRunId: 'run-parent',
            rootRunId: 'run-parent',
            depth: 1,
            spawnKey: legacyIdentity.spawnKey,
            spawnRunId: legacyIdentity.spawnRunId,
            origin: legacyCmd.invocation
          },
          profile: legacyProfile,
          header: modelHeader
        }
      })

      const legacyResult = await service.spawn(legacyCmd, {
        invocationRef: invocationRef({ toolCallId: 'call-legacy-replay' })
      })
      expect(legacyResult.childSessionId).toBe(legacySessionId)
      expect(allocateSpy).toHaveBeenCalledTimes(1)
      const legacyAfter = sessionStore.load(legacySessionId)
      expect(legacyAfter?.kind === 'subagent' ? legacyAfter.subagent.presentation : 'invalid').toBeUndefined()
    })

    it('batch_task 4 项并行派发同步分配拿到 4 个互不相同且避开近期色相的名字', async () => {
      const allocator = new SubagentNicknameAllocator({
        listSessions: () => sessionStore.listInternal(),
        random: () => 0
      })
      const { service } = createService({
        nicknameAllocator: allocator,
        scheduler: new SubagentScheduler({ globalLimit: 4, perRootLimit: 4 })
      })
      const batchTool = createBatchTaskTool({
        getSpawnSubagentPort: () => service,
        loadProfile: (id) => (id === 'explore' ? profile : undefined)
      })

      const result = await batchTool.execute(
        {
          items: [
            { itemId: 'item-1', profileId: 'explore', task: 'check 1', description: '看模块一' },
            { itemId: 'item-2', profileId: 'explore', task: 'check 2', description: '看模块二' },
            { itemId: 'item-3', profileId: 'explore', task: 'check 3', description: '看模块三' },
            { itemId: 'item-4', profileId: 'explore', task: 'check 4', description: '看模块四' }
          ]
        },
        {
          workingDir: workspace,
          workspaceRoot: workspace,
          runId: 'run-parent',
          resourceOwnerRunId: 'run-parent',
          readState: createReadState(),
          invocationRef: invocationRef({ toolCallId: 'call-batch-4' })
        }
      )

      expect(result.success).toBe(true)
      const parsed = JSON.parse(result.output) as { results: Array<{ childSessionId: string }> }
      expect(parsed.results).toHaveLength(4)

      const nicknames = parsed.results.map((entry) => {
        const child = sessionStore.load(entry.childSessionId)
        expect(child?.kind).toBe('subagent')
        return child?.kind === 'subagent' ? child.subagent.presentation?.nickname : undefined
      })
      expect(nicknames).toEqual(['柠檬', '草莓', '橘子', '葡萄'])
      expect(new Set(nicknames).size).toBe(4)
      expect(new Set(nicknames.map((n) => resolveNicknameHue(n!))).size).toBe(4)
    })

    it('同根会话树含嵌套子代理不重名，冷重启水合后延续占用与近期色相，且追问沿用名字', async () => {
      const allocator = new SubagentNicknameAllocator({
        listSessions: () => sessionStore.listInternal(),
        random: () => 0
      })
      const { service } = createService({ nicknameAllocator: allocator, allowRecursion: true })

      const childRes = await service.spawn(
        command({
          title: '一级探索',
          invocation: { kind: 'task_tool', parentMessageId: 'msg-parent', parentToolCallId: 'call-tree-root' }
        }),
        { invocationRef: invocationRef({ toolCallId: 'call-tree-root' }) }
      )

      // 嵌套子代理（depth = 2）与一级子代理归属同一根会话树
      coordinator.startRun({
        kind: 'agent',
        runId: 'run-child-active',
        workspaceId: workspace,
        sessionId: childRes.childSessionId
      })
      coordinator.markRunning('run-child-active', 'msg-child-turn')
      const grandchildRes = await service.spawn(
        command({
          parentSessionId: childRes.childSessionId,
          parentRunId: 'run-child-active',
          title: '二级深挖',
          invocation: { kind: 'task_tool', parentMessageId: 'msg-child-turn', parentToolCallId: 'call-grandchild' }
        }),
        {
          invocationRef: {
            sessionId: childRes.childSessionId,
            runId: 'run-child-active',
            messageId: 'msg-child-turn',
            toolCallId: 'call-grandchild'
          }
        }
      )
      coordinator.commitTerminal({ runId: 'run-child-active', status: 'completed' })

      const childBefore = sessionStore.load(childRes.childSessionId)
      const grandchild = sessionStore.load(grandchildRes.childSessionId)
      const childNickname = childBefore?.kind === 'subagent' ? childBefore.subagent.presentation?.nickname : undefined
      const grandchildNickname = grandchild?.kind === 'subagent' ? grandchild.subagent.presentation?.nickname : undefined
      expect(childNickname).toBe('柠檬')
      expect(grandchildNickname).toBe('草莓')

      // 模拟冷重启：全新的服务与分配器从持久化 sessionStore 水合，既跳过已用名也避开近期色相
      const restartedAllocator = new SubagentNicknameAllocator({
        listSessions: () => sessionStore.listInternal(),
        random: () => 0
      })
      const { service: restartedService } = createService({ nicknameAllocator: restartedAllocator })
      const afterRestart = await restartedService.spawn(
        command({
          title: '重启后续派',
          invocation: { kind: 'task_tool', parentMessageId: 'msg-parent', parentToolCallId: 'call-after-restart' }
        }),
        { invocationRef: invocationRef({ toolCallId: 'call-after-restart' }) }
      )
      const restartedChild = sessionStore.load(afterRestart.childSessionId)
      expect(restartedChild?.kind === 'subagent' ? restartedChild.subagent.presentation?.nickname : undefined).toBe('橘子')

      // 另一棵独立主会话树不受当前树占用影响
      const otherPrimaryId = sessionStore.create(workspace, 'default').id
      coordinator.startRun({ kind: 'agent', runId: 'run-other', workspaceId: workspace, sessionId: otherPrimaryId })
      coordinator.markRunning('run-other', 'msg-other')
      coordinator.bindExecutionGeneration('run-other', 1)
      const otherTreeRes = await restartedService.spawn(
        command({
          parentSessionId: otherPrimaryId,
          parentRunId: 'run-other',
          title: '另一棵树',
          invocation: { kind: 'task_tool', parentMessageId: 'msg-other', parentToolCallId: 'call-other-tree' }
        }),
        { invocationRef: { sessionId: otherPrimaryId, runId: 'run-other', messageId: 'msg-other', toolCallId: 'call-other-tree' } }
      )
      const otherChild = sessionStore.load(otherTreeRes.childSessionId)
      expect(otherChild?.kind === 'subagent' ? otherChild.subagent.presentation?.nickname : undefined).toBe('柠檬')

      // 追问/续跑沿用已冻结名字与标题
      await restartedService.followup(
        {
          parentSessionId,
          parentRunId: 'run-parent',
          previousChildSessionId: childRes.childSessionId,
          parentMessageId: 'msg-parent',
          parentToolCallId: 'call-followup-pres',
          task: '补充核对边界'
        },
        { invocationRef: invocationRef({ toolCallId: 'call-followup-pres' }) }
      )
      const childAfterFollowup = sessionStore.load(childRes.childSessionId)
      expect(childAfterFollowup?.kind === 'subagent' ? childAfterFollowup.subagent.presentation : undefined).toEqual({
        nickname: '柠檬',
        title: '一级探索'
      })
    })

    it('持久化子会话前失败时释放已占用名字，后续派发可重新分配该名字', async () => {
      const allocator = new SubagentNicknameAllocator({
        listSessions: () => sessionStore.listInternal(),
        random: () => 0
      })
      const releaseSpy = vi.spyOn(allocator, 'release')
      const { service } = createService({ nicknameAllocator: allocator })

      const persistSpy = vi
        .spyOn(sessionStore, 'createChildIfAbsent')
        .mockImplementationOnce(() => {
          throw new Error('disk full')
        })

      await expect(
        service.spawn(
          command({
            title: '将失败的派发',
            invocation: { kind: 'task_tool', parentMessageId: 'msg-parent', parentToolCallId: 'call-fail-persist' }
          }),
          { invocationRef: invocationRef({ toolCallId: 'call-fail-persist' }) }
        )
      ).rejects.toThrow('disk full')

      expect(releaseSpy).toHaveBeenCalledWith(parentSessionId, SUBAGENT_NICKNAME_LEXICON[0])
      persistSpy.mockRestore()

      const recovered = await service.spawn(
        command({
          title: '恢复后派发',
          invocation: { kind: 'task_tool', parentMessageId: 'msg-parent', parentToolCallId: 'call-after-fail' }
        }),
        { invocationRef: invocationRef({ toolCallId: 'call-after-fail' }) }
      )
      const recoveredChild = sessionStore.load(recovered.childSessionId)
      expect(recoveredChild?.kind === 'subagent' ? recoveredChild.subagent.presentation?.nickname : undefined).toBe(
        SUBAGENT_NICKNAME_LEXICON[0]
      )
    })
  })
})
