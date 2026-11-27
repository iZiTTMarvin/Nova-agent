import { describe, expect, it, vi } from 'vitest'
import { createTaskTool } from '../../../../src/runtime/tools/task'
import { createReadState } from '../../../../src/runtime/tools/editTool'
import {
  SUBAGENT_WALL_CLOCK_TIMEOUT_MS,
  type SpawnSubagentPort
} from '../../../../src/runtime/subagents'
import type { ToolContext } from '../../../../src/runtime/tools/types'

const invocationRef = {
  sessionId: 'sess-parent',
  runId: 'run-parent',
  messageId: 'msg-parent',
  toolCallId: 'call-task'
} as const

function context(signal?: AbortSignal): ToolContext {
  return {
    workingDir: process.cwd(),
    workspaceRoot: process.cwd(),
    runId: invocationRef.runId,
    resourceOwnerRunId: invocationRef.runId,
    readState: createReadState(),
    invocationRef,
    ...(signal ? { abortSignal: signal } : {})
  }
}

function result(overrides: Record<string, unknown> = {}) {
  return {
    childSessionId: 'sess_sub_1234',
    childRunId: '11111111-2222-3333-4444-555555555555',
    status: 'completed' as const,
    summary: 'found todos',
    artifactIds: [],
    startedAt: 1,
    completedAt: 2,
    ...overrides
  }
}

function setup(port?: SpawnSubagentPort) {
  const spawn = vi.fn(async () => result())
  const resolvedPort = port ?? ({ spawn } as SpawnSubagentPort)
  return {
    spawn,
    tool: createTaskTool({ getSpawnSubagentPort: () => resolvedPort })
  }
}

describe('task tool spawn adapter', () => {
  it('保持工具名、描述、schema 与串行执行契约', () => {
    const { tool } = setup()
    expect(tool.name).toBe('task')
    expect(tool.description).toBe(
      'Launch a subagent asynchronously by default. Continue unrelated work immediately. Use task_wait only if the next step truly depends on the result. Assign non-overlapping write_scope paths and ask each writer to list changed files. Review its changes and diff before integrating and verifying. Prefer explore/code/review for specialized tasks; general-purpose is only for mixed tasks that do not fit pure exploration/coding/review. Use critic to challenge a proposed plan and inspector for independent verification. Always pass description: a 3-8 character label of what this subagent does, in the user\'s language (e.g. 梳理后端基础设施). The user sees each subagent as an assigned nickname plus your label. When speaking to the user, refer to subagents by their nickname (e.g. 柠檬已完成梳理); keep using session IDs and run IDs in tool calls.'
    )
    expect(tool.parameters).toEqual({
      type: 'object',
      properties: {
        subagent_type: { type: 'string', description: 'The subagent type, e.g. explore / code / review / general-purpose / critic / inspector' },
        task: { type: 'string', description: 'The subtask description' },
        description: {
          type: 'string',
          description: 'A short 3-8 character label of what this subagent does, in the user\'s language (e.g. 梳理后端基础设施)'
        },
        background: {
          type: 'boolean',
          default: true,
          description: 'Return an acceptance handle immediately. Set false only for a short task that blocks the next step.'
        },
        write_scope: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Required for an asynchronous writer. Workspace-relative paths to files or directories.' },
        model: {
          type: 'object',
          description: 'Optional canonical model override; changes only model routing, not the profile prompt/tools/permissions/isolation',
          properties: {
            providerId: { type: 'string', description: 'The target providerId' },
            modelEntryId: { type: 'string', description: 'The target modelEntryId' }
          },
          required: ['providerId', 'modelEntryId'],
          additionalProperties: false
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional reasoning control; use model_list to check supported choices',
          enum: ['auto', 'enabled', 'none', 'low', 'medium', 'high', 'xhigh', 'max']
        }
      },
      required: ['subagent_type', 'task'],
      additionalProperties: false
    })
    expect(tool.executionMode).toBe('sequential')
  })

  it('用完整 invocationRef 构造 task_tool origin 并提交 spawn 命令', async () => {
    const { tool, spawn } = setup()
    const executionContext = context()

    const output = await tool.execute(
      { subagent_type: 'explore', task: 'find TODOs', background: false },
      executionContext
    )

    expect(spawn).toHaveBeenCalledWith(
      {
        parentSessionId: invocationRef.sessionId,
        parentRunId: invocationRef.runId,
        invocation: {
          kind: 'task_tool',
          parentMessageId: invocationRef.messageId,
          parentToolCallId: invocationRef.toolCallId
        },
        profileId: 'explore',
        task: 'find TODOs',
        workingDirectory: process.cwd(),
        isolation: 'readonly',
        background: false,
        timeoutMs: SUBAGENT_WALL_CLOCK_TIMEOUT_MS
      },
      { invocationRef }
    )
    expect(output).toEqual({
      success: true,
      output:
        '[子代理 explore / 会话 sess_sub_1234 / run 11111111-2222-3333-4444-555555555555]\nfound todos'
    })
  })

  it('code 与自定义 profile 默认沿 shared isolation，权限上限由服务校验', async () => {
    const { tool, spawn } = setup()
    await tool.execute({ subagent_type: 'code', task: 'edit file' }, context())
    await tool.execute({ subagent_type: 'custom', task: 'inspect' }, context())

    expect(spawn.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ isolation: 'shared' })
    )
    expect(spawn.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ isolation: 'shared' })
    )
  })

  it('默认后台接纳，显式 false 走同步，非法类型失败关闭', async () => {
    const { tool, spawn } = setup()
    await tool.execute({ subagent_type: 'explore', task: 'survey' }, context())
    await tool.execute({ subagent_type: 'explore', task: 'survey', background: false }, context())
    const rejected = await tool.execute(
      { subagent_type: 'explore', task: 'survey', background: 'yes' },
      context()
    )

    expect(spawn.mock.calls[0]?.[0]).toHaveProperty('background', true)
    expect(spawn.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ background: false })
    )
    expect(rejected.success).toBe(false)
    expect(rejected.error).toContain('background')
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('critic 走 readonly isolation，inspector 走 shared isolation', async () => {
    const { tool, spawn } = setup()
    await tool.execute({ subagent_type: 'explore', task: 'survey' }, context())
    await tool.execute({ subagent_type: 'critic', task: 'critique plan' }, context())
    await tool.execute({ subagent_type: 'inspector', task: 'verify plan' }, context())
    await tool.execute({ subagent_type: 'code', task: 'edit file' }, context())

    expect(spawn.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ profileId: 'explore', isolation: 'readonly' })
    )
    expect(spawn.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ profileId: 'critic', isolation: 'readonly' })
    )
    expect(spawn.mock.calls[2]?.[0]).toEqual(
      expect.objectContaining({ profileId: 'inspector', isolation: 'shared' })
    )
    expect(spawn.mock.calls[3]?.[0]).toEqual(
      expect.objectContaining({ profileId: 'code', isolation: 'shared' })
    )
  })

  it('父 abortSignal 原样传给执行服务', async () => {
    const controller = new AbortController()
    const { tool, spawn } = setup()
    await tool.execute({ subagent_type: 'explore', task: 'wait' }, context(controller.signal))
    expect(spawn.mock.calls[0]?.[1]).toEqual({
      invocationRef,
      abortSignal: controller.signal
    })
  })

  it('失败结果仍保留兼容的父模型文本，同时返回失败语义', async () => {
    const spawn = vi.fn(async () => result({
      status: 'failed',
      summary: 'partial evidence',
      failure: { code: 'tool', message: 'tool failed' }
    }))
    const tool = createTaskTool({
      getSpawnSubagentPort: () => ({ spawn } as SpawnSubagentPort)
    })

    const output = await tool.execute(
      { subagent_type: 'code', task: 'change file' },
      context()
    )

    expect(output.success).toBe(false)
    expect(output.output).toContain('[子代理 code / 会话 sess_sub_1234 / run 11111111-2222-3333-4444-555555555555]')
    expect(output.output).toContain('partial evidence')
    expect(output.error).toBe('tool failed')
  })

  it('incomplete 子代理 → 失败语义，保留部分摘要并说明截断原因', async () => {
    const spawn = vi.fn(async () => result({
      status: 'incomplete',
      summary: '部分工作已做',
      incompleteReason: 'max_rounds'
    }))
    const tool = createTaskTool({
      getSpawnSubagentPort: () => ({ spawn } as SpawnSubagentPort)
    })

    const output = await tool.execute(
      { subagent_type: 'code', task: 'keep going' },
      context()
    )

    expect(output.success).toBe(false)
    expect(output.output).toContain('部分工作已做')
    expect(output.error).toBe('子代理未完成任务（已达工具轮数上限）')
  })

  it('缺少参数、durable 调用身份或服务装配时 fail closed', async () => {
    const { tool } = setup()
    expect((await tool.execute({ subagent_type: '', task: 'x' }, context())).success).toBe(false)
    expect((await tool.execute({ subagent_type: 'explore', task: '' }, context())).success).toBe(false)
    expect((await tool.execute(
      { subagent_type: 'explore', task: 'x' },
      { workingDir: process.cwd(), readState: createReadState() }
    )).error).toContain('durable')

    const unavailable = createTaskTool({ getSpawnSubagentPort: () => undefined })
    expect((await unavailable.execute(
      { subagent_type: 'explore', task: 'x' },
      context()
    )).error).toContain('尚未装配')
  })

  it('支持可选 canonical 模型覆盖与 effort，严格拒绝非法 effort 与未知字段', async () => {
    const { tool, spawn } = setup()
    const withOverride = await tool.execute(
      {
        subagent_type: 'explore',
        task: 'inspect',
        model: { providerId: 'glm', modelEntryId: 'glm-52' },
        reasoningEffort: 'max'
      },
      context()
    )
    expect(withOverride.success).toBe(true)
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: 'explore',
        modelOverride: { providerId: 'glm', modelEntryId: 'glm-52' },
        reasoningEffort: 'max'
      }),
      expect.anything()
    )

    expect((await tool.execute(
      { subagent_type: 'explore', task: 'inspect', reasoningEffort: 'ultra' },
      context()
    )).error).toContain('reasoningEffort')

    expect((await tool.execute(
      { subagent_type: 'explore', task: 'inspect', unknownField: 1 } as Record<string, unknown>,
      context()
    )).error).toContain('未知字段')

    expect((await tool.execute(
      { subagent_type: 'explore', task: 'inspect', model: { providerId: '', modelEntryId: '' } },
      context()
    )).error).toContain('model')
  })

  it('模型覆盖不改变 profile 的 tool/权限/isolation', async () => {
    const { tool, spawn } = setup()
    // explore 覆盖 GLM 仍保持 readonly isolation；code 覆盖仍保持 shared
    await tool.execute(
      { subagent_type: 'explore', task: 'inspect', model: { providerId: 'glm', modelEntryId: 'm1' } },
      context()
    )
    expect(spawn.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ profileId: 'explore', isolation: 'readonly', modelOverride: expect.any(Object) })
    )
    await tool.execute(
      { subagent_type: 'code', task: 'edit', model: { providerId: 'glm', modelEntryId: 'm1' } },
      context()
    )
    expect(spawn.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ profileId: 'code', isolation: 'shared', modelOverride: expect.any(Object) })
    )
  })

  it('支持可选 description 短标题：缺省透传空、非字符串拒绝、超长不拒绝并按码点截断，且不接受 nickname', async () => {
    const { tool, spawn } = setup()

    await tool.execute({ subagent_type: 'explore', task: 'inspect config' }, context())
    expect(spawn.mock.calls[0]?.[0]).not.toHaveProperty('title')

    await tool.execute(
      { subagent_type: 'explore', task: 'inspect config', description: '  梳理\n  后端基础设施  ' },
      context()
    )
    expect(spawn.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ title: '梳理 后端基础设施' })
    )

    const longEmoji = '🚀'.repeat(35)
    const longResult = await tool.execute(
      { subagent_type: 'explore', task: 'inspect config', description: longEmoji },
      context()
    )
    expect(longResult.success).toBe(true)
    const longTitle = spawn.mock.calls[2]?.[0]?.title ?? ''
    expect(Array.from(longTitle)).toHaveLength(30)
    expect(longTitle).toBe('🚀'.repeat(30))

    const invalidDesc = await tool.execute(
      { subagent_type: 'explore', task: 'inspect config', description: 123 },
      context()
    )
    expect(invalidDesc.success).toBe(false)
    expect(invalidDesc.error).toBe('description 必须是字符串')

    const withNickname = await tool.execute(
      { subagent_type: 'explore', task: 'inspect config', nickname: '柠檬' } as Record<string, unknown>,
      context()
    )
    expect(withNickname.success).toBe(false)
    expect(withNickname.error).toContain('未知字段')
  })

  it('带 nickname/title 时后台接纳 JSON 包含两者，同步表头用新格式且可被会话正则解析', async () => {
    const acceptedSpawn = vi.fn(async () =>
      result({
        status: 'accepted',
        execution: 'background_read_only',
        nickname: '柠檬',
        title: '梳理后端基础设施'
      })
    )
    const acceptedTool = createTaskTool({
      getSpawnSubagentPort: () => ({ spawn: acceptedSpawn } as SpawnSubagentPort)
    })
    const acceptedOut = await acceptedTool.execute(
      { subagent_type: 'explore', task: 'inspect backend', description: '梳理后端基础设施' },
      context()
    )
    expect(acceptedOut.success).toBe(true)
    expect(JSON.parse(acceptedOut.output)).toEqual({
      childSessionId: 'sess_sub_1234',
      childRunId: '11111111-2222-3333-4444-555555555555',
      nickname: '柠檬',
      title: '梳理后端基础设施',
      status: 'accepted',
      execution: 'background_read_only'
    })

    const syncSpawn = vi.fn(async () =>
      result({
        nickname: '柠檬',
        title: '梳理后端基础设施'
      })
    )
    const syncTool = createTaskTool({
      getSpawnSubagentPort: () => ({ spawn: syncSpawn } as SpawnSubagentPort)
    })
    const syncOut = await syncTool.execute(
      { subagent_type: 'explore', task: 'inspect backend', background: false },
      context()
    )
    expect(syncOut.success).toBe(true)
    const headerLine = syncOut.output.split('\n')[0] ?? ''
    expect(headerLine).toBe(
      '[子代理 柠檬(explore) / 会话 sess_sub_1234 / run 11111111-2222-3333-4444-555555555555]'
    )
    // 钉住中断结算对新表头的会话 id 正则提取仍成立
    expect(headerLine.match(/会话 ([^/]+)/)?.[1]?.trim()).toBe('sess_sub_1234')
  })
})
