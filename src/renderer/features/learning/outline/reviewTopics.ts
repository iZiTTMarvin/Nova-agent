import type { KnowledgeNodeSummaryView, KnowledgeTreeProjectionView } from '../../../../shared/learning/knowledgeProjection'
import type { LearningNodeProgressView } from '../../../../shared/learning/surface'

export interface LearningReviewTopic {
  readonly node: KnowledgeNodeSummaryView
  readonly reason: '还差一点，建议再讲一次' | '理解后出处已变化，需要核对'
}

export function listReviewTopics(
  tree: KnowledgeTreeProjectionView,
  nodeProgress: readonly LearningNodeProgressView[]
): LearningReviewTopic[] {
  const progress = new Map(nodeProgress.map(item => [item.nodeId, item.state]))
  return tree.nodes.flatMap<LearningReviewTopic>(node => {
    const state = progress.get(node.nodeId)
    if (state === 'needs_clarification') return [{ node, reason: '还差一点，建议再讲一次' as const }]
    if (state === 'understanding_observed' && node.materialStatus === 'stale') {
      return [{ node, reason: '理解后出处已变化，需要核对' as const }]
    }
    return []
  })
}
