import { createHash } from 'node:crypto'
import type { KnowledgeEdgeView } from '../../../shared/learning/knowledgeProjection'
import type { LearningProfile } from '../../../shared/learning/profile'
import type {
  LearningMisconceptionView,
  LearningNodeProgressView,
  LearningProjectProgressView
} from '../../../shared/learning/surface'

export interface LearningProgressTopic {
  readonly nodeId: string
  readonly title: string
}

export interface LearningSnapshotView {
  readonly hash: string
  readonly text: string
  readonly shouldAttach: boolean
}

const PROGRESS_LABEL: Record<LearningNodeProgressView['state'], string> = {
  explained: '讲过',
  understanding_observed: '理解到位',
  needs_clarification: '还差一点',
  pending_review: '等待复核'
}

const DEPTH_LABEL = { beginner: '从零讲', default: '默认', experienced: '我有基础' } as const

export function deriveLearningProjectProgress(input: {
  readonly nodes: readonly LearningProgressTopic[]
  readonly edges: readonly KnowledgeEdgeView[]
  readonly selectedNodeId: string | null
  readonly nodeProgress: readonly LearningNodeProgressView[]
  readonly misconceptions: readonly LearningMisconceptionView[]
}): LearningProjectProgressView {
  const learned = new Set(input.nodeProgress.map(item => item.nodeId))
  const progressOrder = new Map(input.nodes.map((node, index) => [node.nodeId, index]))
  const byFlowOrder = (left: string, right: string) =>
    (progressOrder.get(left) ?? Number.MAX_SAFE_INTEGER) - (progressOrder.get(right) ?? Number.MAX_SAFE_INTEGER)
  const flowNext = input.edges
    .filter(edge => edge.edgeKind === 'flow_next' && edge.fromNodeId === input.selectedNodeId && !learned.has(edge.toNodeId))
    .map(edge => edge.toNodeId)
    .sort(byFlowOrder)
  const ready = input.nodes.find(node =>
    !learned.has(node.nodeId) &&
    input.edges
      .filter(edge => edge.edgeKind === 'prerequisite' && edge.fromNodeId === node.nodeId)
      .every(edge => learned.has(edge.toNodeId))
  )
  const missingPrerequisiteNodeIds = input.selectedNodeId
    ? input.edges
        .filter(edge =>
          edge.edgeKind === 'prerequisite' &&
          edge.fromNodeId === input.selectedNodeId &&
          !learned.has(edge.toNodeId)
        )
        .map(edge => edge.toNodeId)
        .sort(byFlowOrder)
    : []
  return {
    suggestedNodeId: flowNext[0] ?? ready?.nodeId ?? null,
    missingPrerequisiteNodeIds,
    misconceptions: input.misconceptions.slice(0, 3)
  }
}

/** 快照哈希只覆盖内容，不含每轮递增的游标，避免普通追问重复注入。 */
export function buildLearningSnapshot(input: {
  readonly profile: LearningProfile
  readonly cursorVersion: number
  readonly lastDeliveredHash: string | null
  readonly nodes: readonly LearningProgressTopic[]
  readonly selectedNodeId: string | null
  readonly nodeProgress: readonly LearningNodeProgressView[]
  readonly project: LearningProjectProgressView
  readonly crossProjectConcepts?: readonly string[]
}): LearningSnapshotView {
  const titles = new Map(input.nodes.map(node => [node.nodeId, node.title]))
  const states = new Map(input.nodeProgress.map(item => [item.nodeId, item.state]))
  const selected = input.selectedNodeId ? titles.get(input.selectedNodeId) : null
  const selectedState = input.selectedNodeId ? states.get(input.selectedNodeId) : undefined
  const listTitles = (nodeIds: readonly string[], limit: number) =>
    nodeIds.map(nodeId => titles.get(nodeId)).filter((title): title is string => Boolean(title)).slice(0, limit)
  const understood = input.nodeProgress
    .filter(item => item.state === 'understanding_observed')
    .map(item => titles.get(item.nodeId))
    .filter((title): title is string => Boolean(title))
    .slice(0, 5)
  const needs = input.project.misconceptions.map(item => {
    const title = titles.get(item.nodeId) ?? '未命名主题'
    return `${title}——${item.summary.slice(0, 120)}`
  })
  const body = [
    `学习者: ${input.profile.background ?? '未设置背景'}；目标是${input.profile.goal ?? '未设置'}；讲解深度：${DEPTH_LABEL[input.profile.depth]}`,
    `当前主题: ${selected ? `${selected}（${selectedState ? PROGRESS_LABEL[selectedState] : '还没学'}）` : '未选择'}`,
    `前置未学: ${listTitles(input.project.missingPrerequisiteNodeIds, 3).join('；') || '无'}`,
    `已理解: ${understood.join('；') || '暂无记录'}`,
    `还差一点: ${needs.join('；') || '暂无记录'}`,
    `建议下一步: ${titles.get(input.project.suggestedNodeId ?? '') ?? '按当前问题继续'}`,
    ...(input.crossProjectConcepts?.length
      ? [`用户在别的项目里已理解: ${input.crossProjectConcepts.slice(0, 5).join('；')}`]
      : [])
  ].join('\n').slice(0, 1_200)
  const hash = createHash('sha256').update(body).digest('hex')
  return {
    hash,
    text: `[学情 · 游标 ${input.cursorVersion} · 以最新一份为准]\n${body}`,
    shouldAttach: hash !== input.lastDeliveredHash
  }
}
