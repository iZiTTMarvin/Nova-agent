import { describe, expect, it, vi } from 'vitest'
import type { SpawnSubagentPort } from '../../../../src/runtime/subagents'
import { createReadState } from '../../../../src/runtime/tools/editTool'
import { createBatchTaskTool } from '../../../../src/runtime/tools/batch_task'
import type { ToolContext } from '../../../../src/runtime/tools/types'

const invocationRef = {
  sessionId: 'sess-parent',
  runId: 'run-parent',
  messageId: 'msg-parent',
  toolCallId: 'call-batch'
} as const

function context(abortSignal?: AbortSignal): ToolContext {
  return {
    workingDir: 'D:\\workspace',
    workspaceRoot: 'D:\\workspace',
    runId: invocationRef.runId,
    resourceOwnerRunId: invocationRef.runId,
    readState: createReadState(),
    invocationRef,
    ...(abortSignal ? { abortSignal } : {})
  }
}

describe('batch_task tool', () => {
  it('按当前工作区解析 profile，并要求执行服务等待容量', async () => {
    const profile = {
      id: 'project-review',
      name: 'project review',
      description: 'read only',
      allowedTools: ['read'],
      prompt: 'review',
      maxToolRounds: 10
    }
    const loadProfile = vi.fn((_profileId: string, _workspaceRoot: string) => profile)
    const spawn = vi.fn(async () => ({
      childSessionId: 'sess-child',
      childRunId: 'run-child',
      status: 'completed' as const,
      summary: 'done',
      artifactIds: [],
      startedAt: 1,
      completedAt: 2,
      hasResultMessage: true
    }))
    const tool = createBatchTaskTool({
      getSpawnSubagentPort: () => ({ spawn } as SpawnSubagentPort),
      loadProfile
    })

    const result = await tool.execute({
      items: [
        { itemId: 'first', profileId: 'project-review', task: 'check first' },
        { itemId: 'second', profileId: 'project-review', task: 'check second' }
      ]
    }, context())

    expect(result.success).toBe(true)
    expect(loadProfile).toHaveBeenCalledWith('project-review', 'D:\\workspace')
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(spawn.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      profile,
      waitForCapacity: true
    }))
  })

  it('后台批次先检查全部写集，目录与子文件重叠时整批拒绝', async () => {
    const spawn = vi.fn<SpawnSubagentPort['spawn']>()
    const tool = createBatchTaskTool({
      getSpawnSubagentPort: () => ({ spawn, followup: vi.fn() }),
      loadProfile: () => ({ id: 'code', name: 'code', description: 'write', allowedTools: ['write'], prompt: 'write' })
    })
    const result = await tool.execute({ background: true, items: [
      { itemId: 'folder', profileId: 'code', task: 'edit folder', write_scope: ['src'] },
      { itemId: 'file', profileId: 'code', task: 'edit file', write_scope: ['src/file.ts'] }
    ] }, { ...context(), workspaceRoot: process.cwd(), workingDir: process.cwd() })
    expect(result.output).toContain('scope_reserved')
    expect(result.output).toContain('src')
    expect(spawn).not.toHaveBeenCalled()
  })

  it.each(['incomplete', 'interrupted'] as const)('子项为 %s 时批次不报告成功', async (status) => {
    const profile = {
      id: 'review',
      name: 'review',
      description: 'read only',
      allowedTools: ['read'],
      prompt: 'review',
      maxToolRounds: 10
    }
    const spawn = vi.fn(async () => ({
      childSessionId: 'sess-child',
      childRunId: 'run-child',
      status,
      summary: 'partial',
      artifactIds: [],
      startedAt: 1,
      completedAt: 2,
      hasResultMessage: true
    }))
    const tool = createBatchTaskTool({
      getSpawnSubagentPort: () => ({ spawn } as SpawnSubagentPort),
      loadProfile: () => profile
    })

    const result = await tool.execute({
      items: [
        { itemId: 'first', profileId: 'review', task: 'check first' },
        { itemId: 'second', profileId: 'review', task: 'check second' }
      ]
    }, context())

    expect(result.success).toBe(false)
    expect(result.error).toContain(`first:${status}`)
  })

  it('父取消传播到所有未完成项，并保留已完成结果', async () => {
    const profile = {
      id: 'review',
      name: 'review',
      description: 'read only',
      allowedTools: ['read'],
      prompt: 'review',
      maxToolRounds: 10
    }
    const spawn = vi.fn<SpawnSubagentPort['spawn']>(async (command, spawnContext) => {
      if (command.task === 'finish first') {
        return {
          childSessionId: 'sess-first',
          childRunId: 'run-first',
          status: 'completed',
          summary: 'done',
          artifactIds: [],
          startedAt: 1,
          completedAt: 2,
          hasResultMessage: true
        }
      }
      return await new Promise((resolve) => {
        spawnContext?.abortSignal?.addEventListener('abort', () => resolve({
          childSessionId: 'sess-second',
          childRunId: 'run-second',
          status: 'cancelled',
          summary: 'cancelled',
          artifactIds: [],
          startedAt: 1,
          completedAt: 3,
          hasResultMessage: true
        }), { once: true })
      })
    })
    const tool = createBatchTaskTool({
      getSpawnSubagentPort: () => ({ spawn }),
      loadProfile: () => profile
    })
    const controller = new AbortController()

    const execution = tool.execute({
      items: [
        { itemId: 'first', profileId: 'review', task: 'finish first' },
        { itemId: 'second', profileId: 'review', task: 'wait second' }
      ]
    }, context(controller.signal))
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2))
    controller.abort()
    const result = await execution

    expect(result.success).toBe(false)
    expect(result.output).toContain('"itemId": "first"')
    expect(result.output).toContain('"status": "completed"')
    expect(result.output).toContain('"itemId": "second"')
    expect(result.output).toContain('"status": "cancelled"')
  })

  it('schema 支持可选 description 并映射为 SpawnSubagentCommand.title，超长截断不拒绝且无 nickname 入参', async () => {
    const profile = {
      id: 'review',
      name: 'review',
      description: 'read only',
      allowedTools: ['read'],
      prompt: 'review',
      maxToolRounds: 10
    }
    const spawn = vi.fn<SpawnSubagentPort['spawn']>(async () => ({
      childSessionId: 'sess-child',
      childRunId: 'run-child',
      status: 'completed',
      summary: 'done',
      artifactIds: [],
      startedAt: 1,
      completedAt: 2,
      hasResultMessage: true
    }))
    const tool = createBatchTaskTool({
      getSpawnSubagentPort: () => ({ spawn }),
      loadProfile: () => profile
    })

    const itemSchema = (tool.parameters as {
      properties: { items: { items: { properties: Record<string, unknown>; additionalProperties: boolean } } }
    }).properties.items.items
    expect(itemSchema.properties).toHaveProperty('description')
    expect(itemSchema.properties).not.toHaveProperty('nickname')
    expect(itemSchema.additionalProperties).toBe(false)

    const longDesc = '梳理模块'.repeat(12)
    const result = await tool.execute({
      items: [
        { itemId: 'a', profileId: 'review', task: 'check a', description: '  梳理后端  ' },
        { itemId: 'b', profileId: 'review', task: 'check b' },
        { itemId: 'c', profileId: 'review', task: 'check c', description: longDesc }
      ]
    }, context())

    expect(result.success).toBe(true)
    expect(spawn).toHaveBeenCalledTimes(3)
    const commandsByTask = new Map(spawn.mock.calls.map(([cmd]) => [cmd.task, cmd]))
    expect(commandsByTask.get('check a')?.title).toBe('梳理后端')
    expect(commandsByTask.get('check b')).not.toHaveProperty('title')
    const truncated = commandsByTask.get('check c')?.title ?? ''
    expect(Array.from(truncated)).toHaveLength(30)
  })

  it('输出 JSON 透传每项 nickname 与 title，工具描述包含称呼规则', async () => {
    const profile = {
      id: 'review',
      name: 'review',
      description: 'read only',
      allowedTools: ['read'],
      prompt: 'review',
      maxToolRounds: 10
    }
    const spawn = vi.fn<SpawnSubagentPort['spawn']>(async (cmd) => ({
      childSessionId: `sess-${cmd.task}`,
      childRunId: `run-${cmd.task}`,
      nickname: cmd.task === 'check a' ? '柠檬' : '草莓',
      title: cmd.title ?? cmd.task,
      status: 'completed',
      summary: 'done',
      artifactIds: [],
      startedAt: 1,
      completedAt: 2,
      hasResultMessage: true
    }))
    const tool = createBatchTaskTool({
      getSpawnSubagentPort: () => ({ spawn }),
      loadProfile: () => profile
    })

    expect(tool.description).toContain('nickname')
    const result = await tool.execute({
      items: [
        { itemId: 'a', profileId: 'review', task: 'check a', description: '梳理后端' },
        { itemId: 'b', profileId: 'review', task: 'check b', description: '梳理前端' }
      ]
    }, context())

    expect(result.success).toBe(true)
    const parsed = JSON.parse(result.output) as { results: Array<Record<string, unknown>> }
    expect(parsed.results[0]).toEqual(expect.objectContaining({ itemId: 'a', nickname: '柠檬', title: '梳理后端' }))
    expect(parsed.results[1]).toEqual(expect.objectContaining({ itemId: 'b', nickname: '草莓', title: '梳理前端' }))
  })
})
