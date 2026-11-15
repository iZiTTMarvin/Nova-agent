import { describe, expect, it } from 'vitest'
import { buildLearningSnapshot, deriveLearningProjectProgress } from '../../../../src/runtime/learning/progress/deriveLearningProgress'
import { DEFAULT_LEARNING_PROFILE } from '../../../../src/shared/learning/profile'

const nodes = [{ nodeId: 'a', title: '入口' }, { nodeId: 'b', title: '流转' }]
const edges = [
  { fromNodeId: 'a', toNodeId: 'b', edgeKind: 'flow_next' as const },
  { fromNodeId: 'b', toNodeId: 'a', edgeKind: 'prerequisite' as const }
]

describe('学习进度与快照', () => {
  it('前置未学来自真实边，下一步优先流程中的未学主题', () => {
    const initial = deriveLearningProjectProgress({
      nodes, edges, selectedNodeId: 'b', nodeProgress: [], misconceptions: []
    })
    expect(initial.missingPrerequisiteNodeIds).toEqual(['a'])
    expect(initial.suggestedNodeId).toBe('a')

    const learned = deriveLearningProjectProgress({
      nodes,
      edges,
      selectedNodeId: 'a',
      nodeProgress: [{ nodeId: 'a', state: 'explained' }],
      misconceptions: []
    })
    expect(learned.suggestedNodeId).toBe('b')
    expect(learned.missingPrerequisiteNodeIds).toEqual([])
  })

  it('游标递增不改变快照内容哈希，档案变化才产生新哈希', () => {
    const input = {
      profile: DEFAULT_LEARNING_PROFILE,
      lastDeliveredHash: null,
      nodes,
      selectedNodeId: 'a',
      nodeProgress: [{ nodeId: 'a', state: 'explained' as const }],
      project: deriveLearningProjectProgress({
        nodes,
        edges,
        selectedNodeId: 'a',
        nodeProgress: [{ nodeId: 'a', state: 'explained' }],
        misconceptions: []
      })
    }
    const first = buildLearningSnapshot({ ...input, cursorVersion: 1 })
    const second = buildLearningSnapshot({ ...input, cursorVersion: 2, lastDeliveredHash: first.hash })
    expect(second.hash).toBe(first.hash)
    expect(second.shouldAttach).toBe(false)
    const changed = buildLearningSnapshot({
      ...input,
      profile: { ...DEFAULT_LEARNING_PROFILE, background: '会 Java' },
      cursorVersion: 3,
      lastDeliveredHash: first.hash
    })
    expect(changed.hash).not.toBe(first.hash)
    expect(changed.shouldAttach).toBe(true)
    expect(changed.text).toContain('会 Java')
  })
})
