import { describe, expect, it } from 'vitest'
import { resolveLearningDelivery, resolveLearningDeliveryOutcome, type LearningDeliveryPorts } from '../../../../src/main/learning/LearningDelivery'

const ports = {
  loadTopicTitle: async () => null,
  loadChange: async () => ({ ok: false as const, message: 'unused' }),
  loadSnapshot: async () => null
}

describe('学习投递的界面状态', () => {
  it('只有实际讲解与权威运行都完成才记为讲过，截断和落盘失败保留恢复资格', () => {
    expect(resolveLearningDeliveryOutcome('completed', { status: 'completed' })).toBe('completed')
    expect(resolveLearningDeliveryOutcome('incomplete', { status: 'completed', incompleteReason: 'max_rounds' })).toBe('interrupted')
    expect(resolveLearningDeliveryOutcome('completed', { status: 'completed', incompleteReason: 'max_rounds' })).toBe('interrupted')
    expect(resolveLearningDeliveryOutcome('completed', { status: 'interrupted' })).toBe('interrupted')
    expect(resolveLearningDeliveryOutcome('completed', null)).toBe('interrupted')
    expect(resolveLearningDeliveryOutcome('failed', { status: 'failed' })).toBe('failed')
    expect(resolveLearningDeliveryOutcome('cancelled', { status: 'cancelled' })).toBe('cancelled')
  })
  it('界面状态只进模型输入；Renderer 送来的脏数据在边界被截断或丢弃', async () => {
    const text = await resolveLearningDelivery(JSON.stringify({
      kind: 'deliver_command',
      action: {
        type: 'message',
        text: '为什么命中率掉了',
        interfaceState: {
          widgets: [
            { title: '缓存命中', values: [{ label: '前缀长度', value: '4k' }, { label: 42, value: 'x' }] },
            { title: '', values: [] },
            'junk',
            { title: '长值', values: [{ label: '说明', value: '很'.repeat(500) }] }
          ]
        }
      }
    }), ports)

    expect(text.displayText).toBe('为什么命中率掉了')
    const [question, note] = text.modelInput.split('\n\n')
    expect(question).toBe('为什么命中率掉了')
    expect(note).toContain('「缓存命中」：前缀长度 = 4k')
    expect(note).not.toContain('42')
    expect(note).toContain('「长值」：说明 = ')
    expect(note.length).toBeLessThan(400)
  })

  it('没有界面状态时 message 的模型输入与原文一致，不触发投递事实改写', async () => {
    const text = await resolveLearningDelivery(JSON.stringify({
      kind: 'deliver_command',
      action: { type: 'message', text: '继续', interfaceState: { widgets: [] } }
    }), ports)
    expect(text).toEqual({ displayText: '继续', modelInput: '继续', snapshotHash: null })
  })

  it('选点、直接讲解与改动讲解都不强制展示代码或配图', async () => {
    const deliver = (
      action: Record<string, unknown>,
      customPorts: LearningDeliveryPorts = ports
    ) => resolveLearningDelivery(
      JSON.stringify({ kind: 'deliver_command', action }),
      customPorts
    )

    const selected = await deliver({ type: 'select_node', nodeId: 'node-data' })
    expect(selected.modelInput).toContain('默认不展示代码位置')
    expect(selected.modelInput).toContain('是否配图按【可视化讲解】判断')
    expect(selected.modelInput).not.toContain('把它画出来')

    const explained = await deliver({ type: 'explain', checkpointId: 'checkpoint-data' })
    expect(explained.modelInput).toContain('把答案、运行过程和原因讲清楚')
    expect(explained.modelInput).toContain('用户明确要求看实现时再展开')
    expect(explained.modelInput).not.toContain('并给出代码位置')

    const changed = await deliver(
      { type: 'explain_change', source: 'nova_turn', devSessionId: 'dev-session', devMessageId: 'dev-message' },
      {
        loadTopicTitle: async () => null,
        loadChange: async () => ({
          ok: true as const,
          context: {
            source: { source: 'nova_turn' as const, devSessionId: 'dev-session', devMessageId: 'dev-message' },
            title: '保存数据', reason: '让保存结果可靠', assistantExcerpt: '完成保存',
            files: ['src/data.ts'], diffText: '+await save()', hasBeforeSnapshots: true,
            omittedFileCount: 0, omittedLineCount: 0
          }
        }),
        loadSnapshot: async () => null
      }
    )
    expect(changed.modelInput).toContain('默认不展示代码位置')
    expect(changed.modelInput).toContain('用户追问实现或证据时再给最少必要的位置')
    expect(changed.modelInput).not.toContain('再给出关键代码位置')

    const largeChange = await deliver(
      { type: 'explain_change', source: 'git_commit', sha: 'a'.repeat(40) },
      {
        loadTopicTitle: async () => null,
        loadChange: async () => ({
          ok: true as const,
          context: {
            source: { source: 'git_commit' as const, sha: 'a'.repeat(40) },
            title: '子代理重构', reason: '重构子代理协作', assistantExcerpt: '',
            files: Array.from({ length: 24 }, (_, i) => `src/subagents/f${i}.ts`),
            diffText: '- src/subagents（24 个文件）：f0.ts, f1.ts',
            hasBeforeSnapshots: true,
            omittedFileCount: 24,
            omittedLineCount: 0,
            summaryOnly: true,
            totalFileCount: 24
          }
        }),
        loadSnapshot: async () => null
      }
    )
    expect(largeChange.displayText).toBe('帮我搞懂「子代理重构」里的这次改动')
    expect(largeChange.modelInput).toContain('涉及文件总数: 24 个')
    expect(largeChange.modelInput).toContain('改动目录概览:')
    expect(largeChange.modelInput).toContain('默认不展示代码位置')
  })

  it('连续追问只在快照变化的第一轮附完整学情', async () => {
    const snapshots = [
      { hash: 'hash-a', text: '[学情 · 游标 1 · 以最新一份为准]\n学习者: 会 Java', shouldAttach: true },
      { hash: 'hash-a', text: '[学情 · 游标 2 · 以最新一份为准]\n学习者: 会 Java', shouldAttach: false },
      { hash: 'hash-a', text: '[学情 · 游标 3 · 以最新一份为准]\n学习者: 会 Java', shouldAttach: false }
    ]
    const changingPorts: LearningDeliveryPorts = {
      ...ports,
      loadSnapshot: async () => snapshots.shift() ?? null
    }
    const ask = (text: string) => resolveLearningDelivery(JSON.stringify({
      kind: 'deliver_command', action: { type: 'message', text }
    }), changingPorts)

    const first = await ask('第一问')
    const second = await ask('第二问')
    const third = await ask('第三问')
    expect(first.modelInput).toContain('学习者: 会 Java')
    expect(first.snapshotHash).toBe('hash-a')
    expect(second).toEqual({ displayText: '第二问', modelInput: '第二问', snapshotHash: null })
    expect(third).toEqual({ displayText: '第三问', modelInput: '第三问', snapshotHash: null })
  })
})
