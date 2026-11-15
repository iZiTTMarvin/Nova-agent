import { describe, expect, it } from 'vitest'
import { listReviewTopics } from '../../../src/renderer/features/learning/outline/reviewTopics'
import type { KnowledgeNodeSummaryView } from '../../../src/shared/learning/knowledgeProjection'

function node(nodeId: string, materialStatus: KnowledgeNodeSummaryView['materialStatus'] = 'verified'): KnowledgeNodeSummaryView {
  return {
    nodeId,
    nodeRevision: `${nodeId}-r1`,
    title: nodeId,
    summary: '',
    materialStatus,
    navDimension: null,
    parentNodeId: null
  }
}

describe('待巩固主题', () => {
  it('合并需澄清与理解后过期的主题，不重复也不误收其他状态', () => {
    const tree = {
      knowledgeRevision: 'r1',
      nodes: [node('needs'), node('stale', 'stale'), node('not-learned-stale', 'stale'), node('done')],
      edges: []
    }
    const result = listReviewTopics(tree, [
      { nodeId: 'needs', state: 'needs_clarification' },
      { nodeId: 'stale', state: 'understanding_observed' },
      { nodeId: 'done', state: 'understanding_observed' }
    ])
    expect(result.map(item => [item.node.nodeId, item.reason])).toEqual([
      ['needs', '还差一点，建议再讲一次'],
      ['stale', '理解后出处已变化，需要核对']
    ])
  })
})
