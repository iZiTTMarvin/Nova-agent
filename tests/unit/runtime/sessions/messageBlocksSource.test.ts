import { decodeRuntimeInputBlock } from '../../../../src/shared/session/types'
/**
 * 消息 block 单一事实源 + schema v8 迁移
 */
import { describe, it, expect } from 'vitest'
import {
  migrateSessionData,
  CURRENT_SESSION_SCHEMA_VERSION
} from '../../../../src/runtime/sessions/migrations'
import {
  normalizeMessageToBlocksSource,
  projectContentFromBlocks,
  projectToolCallsFromBlocks,
  projectAssistantFieldsFromBlocks,
  buildBlocksFromLegacyFields,
  serializeMessageForDisk,
  MESSAGE_SCHEMA_VERSION_BLOCKS_SOURCE
} from '../../../../src/runtime/sessions/messageProjection'
import type { SessionMessage } from '../../../../src/runtime/sessions/types'
import type { MessageBlock } from '../../../../src/shared/session'
import { projectUserMessages } from '../../../../src/runtime/request-projection'

describe('消息 block 单一事实源', () => {
  it('证据引用随 ToolBlock 往返保存，拒绝损坏引用和夹带 Base64', () => {
    const evidence = [{ kind: 'artifact' as const, artifactId: 'a'.repeat(12), mimeType: 'text/plain' as const,
      bytes: 4, sourceTool: 'bash', description: '命令失败日志' }]
    const disk = serializeMessageForDisk({ id: 'evidence', role: 'assistant', content: '', timestamp: 1,
      blocks: [{ type: 'tool', toolCallId: 'delivery', toolName: 'present_evidence', arguments: {}, status: 'success', evidence }] })
    expect(normalizeMessageToBlocksSource(JSON.parse(JSON.stringify(disk))).blocks?.[0]).toMatchObject({ evidence })
    for (const invalid of [{ ...evidence[0], artifactId: '../secret' }, { ...evidence[0], data: 'base64' }]) {
      const broken = JSON.parse(JSON.stringify(disk))
      broken.blocks[0].evidence = [invalid]
      expect(() => normalizeMessageToBlocksSource(broken)).toThrow('Invalid tool evidence')
    }
  })

  it('schema 升级到当前版本（含 v8 blocks 源）', () => {
    const v7 = {
      schemaVersion: 7,
      id: 'sess',
      workspaceRoot: '/ws',
      mode: 'default',
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 2
    }
    const migrated = migrateSessionData(v7)
    // v7→v8 引入 blocks 源；后续版本（如 v9 cacheRoutingKey）只升 schema，不改消息语义
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(CURRENT_SESSION_SCHEMA_VERSION).toBeGreaterThanOrEqual(8)
  })

  it('有 blocks 时 content/toolCalls 由投影派生', () => {
    const blocks: MessageBlock[] = [
      { type: 'text', content: 'hello ' },
      { type: 'text', content: 'world' },
      {
        type: 'tool',
        toolCallId: 'tc1',
        toolName: 'bash',
        arguments: { command: 'ls' },
        status: 'success',
        result: 'ok'
      }
    ]
    expect(projectContentFromBlocks(blocks)).toBe('hello world')
    const tcs = projectToolCallsFromBlocks(blocks)
    expect(tcs).toHaveLength(1)
    expect(tcs![0].name).toBe('bash')
    expect(tcs![0].result).toBe('ok')
  })

  it('旧消息无 blocks 时按需构造，不强制写盘语义', () => {
    const legacy: SessionMessage = {
      id: 'm1',
      parentId: null,
      role: 'assistant',
      content: 'hi',
      toolCalls: [{ id: 'tc', name: 'read', arguments: '{"path":"a"}', result: 'x' }],
      timestamp: 1
    }
    const normalized = normalizeMessageToBlocksSource(legacy)
    expect(normalized.blocks).toBeDefined()
    expect(normalized.blocks!.length).toBeGreaterThanOrEqual(2)
    expect(normalized.messageSchemaVersion).toBe(1)
    expect(normalized.userDelivery).toBeUndefined()
    expect(normalized.blocks!.every(b => !('responseStep' in b))).toBe(true)
    expect(normalized.content).toBe('hi')
  })

  it.each([undefined, 1, 2, 3, 4, 5])('读取旧消息版本 %s 不补写历史技能，新写入标记当前版本', messageSchemaVersion => {
    const legacy: SessionMessage = { id: 'answer', role: 'assistant', content: '已处理', timestamp: 1,
      messageSchemaVersion, userDelivery: { userMessageId: 'u', sessionPrefix: null, modeInstruction: '' } }
    const normalized = normalizeMessageToBlocksSource(legacy)
    expect(normalized.userDelivery?.skillInput).toBeUndefined()
    expect(projectUserMessages('/skill 原文', 'u', normalized.userDelivery)).toEqual([
      { role: 'user', content: '/skill 原文', origin: { messageId: 'u', step: 0 } }
    ])
    expect(serializeMessageForDisk(normalized).messageSchemaVersion).toBe(6)
  })

  it('结构化进程退出事实能往返保存，损坏事实不能降级成文本成功', () => {
    const message: SessionMessage = {
      id: 'process-result', role: 'assistant', content: '', timestamp: 1,
      blocks: [{ type: 'tool', toolCallId: 'bash-1', toolName: 'bash', arguments: {}, status: 'success',
        result: '任意展示文案', processOutcome: { state: 'exited', exitCode: 0 } }]
    }
    const disk = serializeMessageForDisk(message)
    const restored = normalizeMessageToBlocksSource(JSON.parse(JSON.stringify(disk)))
    expect(restored.blocks?.[0]).toMatchObject({ processOutcome: { state: 'exited', exitCode: 0 } })
    const invalid = JSON.parse(JSON.stringify(disk))
    invalid.blocks[0].processOutcome = { state: 'running', exitCode: 0 }
    expect(() => normalizeMessageToBlocksSource(invalid)).toThrow('Invalid tool process outcome')
  })

  it('projectAssistantFieldsFromBlocks 只从 blocks 投影', () => {
    const blocks: MessageBlock[] = [
      { type: 'thinking', content: '...' },
      { type: 'text', content: 'answer' },
      {
        type: 'tool',
        toolCallId: 't1',
        toolName: 'edit',
        arguments: {},
        status: 'success',
        result: 'done'
      }
    ]
    const projected = projectAssistantFieldsFromBlocks(blocks)
    expect(projected.content).toBe('answer')
    expect(projected.toolCalls).toHaveLength(1)
    expect(projected.blocks).toBe(blocks)
  })

  it('blocks 源序列化保留回合起止时刻', () => {
    const persisted = serializeMessageForDisk({
      id: 'm_timing',
      parentId: null,
      role: 'assistant',
      content: 'answer',
      blocks: [{ type: 'text', content: 'answer' }],
      turnStartedAt: 10,
      turnEndedAt: 25,
      timestamp: 25
    })

    expect(persisted.turnStartedAt).toBe(10)
    expect(persisted.turnEndedAt).toBe(25)
  })

  it('buildBlocksFromLegacyFields 保留 tool 状态', () => {
    const blocks = buildBlocksFromLegacyFields({
      role: 'assistant',
      content: 'x',
      toolCalls: [
        { id: '1', name: 'bash', arguments: '{}', result: '工具执行失败: boom' }
      ]
    })
    const tool = blocks.find(b => b.type === 'tool')
    expect(tool?.status).toBe('error')
  })

  it('新事实版本往返只保存一份工具正文并保留 step、reasoning 与注入归属', () => {
    const original: SessionMessage = { id: 'a', parentId: 'u', role: 'assistant', content: '', timestamp: 1,
      messageSchemaVersion: MESSAGE_SCHEMA_VERSION_BLOCKS_SOURCE,
      userDelivery: { userMessageId: 'u', sessionPrefix: '当时目录', modeInstruction: '当时模式',
        skillInput: { assistantPrelude: '冻结技能', userContent: '当时实际任务' } },
      blocks: [{ type: 'thinking', content: '推理', providerId: 'deepseek', responseStep: 0 },
        { type: 'tool', toolCallId: 't', toolName: 'read', arguments: { path: 'a' }, status: 'success',
          result: '完整正文', artifactId: 'abc123', responseStep: 0 }] }
    const disk = serializeMessageForDisk(original)
    expect(disk.content).toBe('')
    expect(disk.toolCalls).toBeUndefined()
    const restored = normalizeMessageToBlocksSource(JSON.parse(JSON.stringify(disk)))
    expect(restored.blocks).toEqual(original.blocks)
    expect(restored.userDelivery).toEqual(original.userDelivery)
    expect(restored.toolCalls![0]).toMatchObject({ result: '完整正文', artifactId: 'abc123' })
  })

  it.each([99, -1])('未知消息版本 %s 拒绝读取而非降级成旧版', version => {
    expect(() => normalizeMessageToBlocksSource({ id: 'a', parentId: null, role: 'assistant',
      content: '', timestamp: 1, messageSchemaVersion: version })).toThrow('Unsupported message schema')
  })

  it.each([
    { userDelivery: { userMessageId: 'u', modeInstruction: 4, sessionPrefix: null } },
    ...[null, {}, { assistantPrelude: '正文' }, { assistantPrelude: 4, userContent: '任务' }, { assistantPrelude: '正文', userContent: [] }].map(skillInput => ({
      userDelivery: { userMessageId: 'u', modeInstruction: '', sessionPrefix: null, skillInput }
    })),
    { blocks: [{ type: 'text', content: 'x', responseStep: -1 }] },
    { blocks: [{ type: 'text', content: 'x', responseStep: 2 }, { type: 'text', content: 'y', responseStep: 1 }] },
    { blocks: [{ type: 'tool', toolCallId: 't', toolName: 'read', arguments: [], status: 'success' }] },
    { blocks: [{ type: 'runtime_input', version: 3, inputKind: 'subagent_notification', notificationId: 'n', sourceRunId: 'r', afterStep: 0, order: 0, content: 'x' }] },
    { internalSource: 'runtime_input', blocks: [{ type: 'text', content: '伪装用户输入' }] }
  ])('损坏的新事实元数据拒绝提交 %#', invalid => {
    const message = JSON.parse(JSON.stringify({ id: 'a', parentId: null, role: 'assistant',
      content: '', timestamp: 1, messageSchemaVersion: 2, ...invalid }))
    expect(() => serializeMessageForDisk(message)).toThrow(/Invalid|runtime_input/)
  })

  it('旧 tool block 缺省 subagentNotificationIds 可正常加载', () => {
    const message: SessionMessage = {
      id: 'old', role: 'assistant', content: '', timestamp: 1,
      blocks: [{ type: 'tool', toolCallId: 't1', toolName: 'task_wait', arguments: {}, status: 'success', result: 'ok' }]
    }
    const disk = serializeMessageForDisk(message)
    const restored = normalizeMessageToBlocksSource(JSON.parse(JSON.stringify(disk)))
    const block = restored.blocks![0] as Extract<MessageBlock, { type: 'tool' }>
    expect(block.subagentNotificationIds).toBeUndefined()
  })

  it('合法 subagentNotificationIds 序列化与校验后保留', () => {
    const message: SessionMessage = {
      id: 'tw', role: 'assistant', content: '', timestamp: 1,
      blocks: [{
        type: 'tool', toolCallId: 'tw1', toolName: 'task_wait', arguments: {}, status: 'success',
        result: 'ok', subagentNotificationIds: ['ntf_run-1_t-1', 'ntf_run-2_t-2']
      }]
    }
    const disk = serializeMessageForDisk(message)
    const restored = normalizeMessageToBlocksSource(JSON.parse(JSON.stringify(disk)))
    const block = restored.blocks![0] as Extract<MessageBlock, { type: 'tool' }>
    expect(block.subagentNotificationIds).toEqual(['ntf_run-1_t-1', 'ntf_run-2_t-2'])
  })

  it.each([
    { label: '空数组', ids: [] },
    { label: '空字符串', ids: [''] },
    { label: '重复 ID', ids: ['ntf_x_t-1', 'ntf_x_t-1'] }
  ])('损坏的 subagentNotificationIds 拒绝提交：$label', ({ ids }) => {
    const message: SessionMessage = {
      id: 'bad', role: 'assistant', content: '', timestamp: 1,
      blocks: [{
        type: 'tool', toolCallId: 'tw1', toolName: 'task_wait', arguments: {}, status: 'success',
        result: 'ok', subagentNotificationIds: ids
      }]
    }
    expect(() => serializeMessageForDisk(message)).toThrow(/Invalid|Duplicate/)
  })

  it('非 task_wait 工具携带 subagentNotificationIds 拒绝提交', () => {
    const message: SessionMessage = {
      id: 'other', role: 'assistant', content: '', timestamp: 1,
      blocks: [{
        type: 'tool', toolCallId: 'r1', toolName: 'read', arguments: {}, status: 'success',
        result: 'ok', subagentNotificationIds: ['ntf_run-1_t-1']
      }]
    }
    expect(() => serializeMessageForDisk(message)).toThrow('subagentNotificationIds only allowed on task_wait success')
  })

  it.each([
    { label: 'running', status: 'running' },
    { label: 'error', status: 'error' }
  ])('task_wait $label 状态携带 subagentNotificationIds 拒绝提交', ({ status }) => {
    const message: SessionMessage = {
      id: `tw-${status}`, role: 'assistant', content: '', timestamp: 1,
      blocks: [{
        type: 'tool', toolCallId: 'tw1', toolName: 'task_wait', arguments: {}, status: status as 'running' | 'error',
        result: 'ok', subagentNotificationIds: ['ntf_run-1_t-1']
      }]
    }
    expect(() => serializeMessageForDisk(message)).toThrow('subagentNotificationIds only allowed on task_wait success')
  })
})

describe('持久运行时输入', () => {
  const position = { type: 'runtime_input', afterStep: -1, order: 0, content: 'fact' } as const
  const notification = { ...position, inputKind: 'subagent_notification', notificationId: 'n', sourceRunId: 'r' }
  const steering = {
    ...position, version: 2, inputKind: 'user_steering', submissionId: 'submit', actor: 'user',
    imageRefs: [{ fileName: 'a.png', dataUrl: 'nova-image://session/a.png', mimeType: 'image/png' }]
  }

  it.each([
    { ...notification, version: 1 },
    { ...notification, version: 2 },
    {
      ...notification,
      version: 2,
      subject: 'user_steer',
      childSessionId: 'sess_sub_1',
      nickname: '柠檬',
      userMessage: '先看报错日志'
    },
    { ...notification, version: 2, subject: 'user_steer' },
    steering,
    { ...steering, content: '' },
    ...['turn_aborted', 'interrupted_subagents', 'goal_steering'].map(inputKind => ({
      ...position, version: 2, inputKind, entryId: 'entry'
    }))
  ])('无损解码 $version $inputKind', input => {
    expect(decodeRuntimeInputBlock(JSON.parse(JSON.stringify(input)))).toEqual(input)
  })

  it.each([
    { ...notification, version: 3 },
    { ...notification, version: 2, subject: 'unknown' },
    { ...notification, version: 1, subject: 'user_steer' },
    { ...notification, version: 2, nickname: '柠檬' },
    { ...notification, version: 2, subject: 'user_steer', nickname: '' },
    { ...notification, version: 2, subject: 'user_steer', childSessionId: '   ' },
    { ...notification, version: 2, subject: 'user_steer', userMessage: 123 },
    { ...position, version: 2, inputKind: 'future' },
    { ...position, version: 1, inputKind: 'turn_aborted', entryId: 'entry' },
    { ...position, version: 2, inputKind: 'turn_aborted' },
    { ...steering, actor: 'unknown' },
    { ...steering, imageRefs: [null] }
  ])('拒绝未知版本与损坏字段 %#', input => {
    expect(() => decodeRuntimeInputBlock(input)).toThrow(/runtime_input/)
  })
})
