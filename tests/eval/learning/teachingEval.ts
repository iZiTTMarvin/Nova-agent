import { estimateTokens } from '../../../src/runtime/agent/tokenEstimator'
import { resolveLearningDelivery } from '../../../src/main/learning/LearningDelivery'
import { buildLearningSnapshot } from '../../../src/runtime/learning/progress/deriveLearningProgress'
import { parseLearningSuggestions } from '../../../src/shared/learning/suggestions'
import type { LearningDepth } from '../../../src/shared/learning/profile'
import { TEACHING_EVAL_CASES, type TeachingEvalCase, type TeachingEvalTurn } from './teachingCases'

const BANNED_PATTERNS = [
  /好问题/u, /本质上/u, /值得注意的是/u, /学习者/u, /心智模型/u, /因果链/u,
  /作为.{0,8}(导师|教练)/u, /不是.{1,40}而是/u
]
const OPENING_CODE_LOCATION = /(?:^|[\s`])(?:[\w./-]+\.(?:ts|tsx|js|jsx|json|md|py|java|go|rs|css|html))(?::\d+)?/i

export interface TeachingEvalResult {
  readonly caseId: string
  readonly turn: number
  readonly passed: boolean
  readonly inputTokenEstimate: number
  readonly issues: readonly string[]
  readonly output: string
  readonly modelInput: string
}

function snapshotText(depth: LearningDepth): string {
  return buildLearningSnapshot({
    profile: { background: null, goal: null, depth, onboardingSeen: true },
    cursorVersion: 1,
    lastDeliveredHash: null,
    nodes: [],
    selectedNodeId: null,
    nodeProgress: [],
    project: { suggestedNodeId: null, missingPrerequisiteNodeIds: [], misconceptions: [] }
  }).text
}

export async function evaluateTeachingTurn(testCase: TeachingEvalCase, turn: TeachingEvalTurn, index: number): Promise<TeachingEvalResult> {
  const delivery = await resolveLearningDelivery(JSON.stringify({ kind: 'deliver_command', action: turn.action }), {
    loadTopicTitle: async () => '保存路径',
    loadChange: async source => ({
      ok: true,
      context: {
        source,
        title: '保存顺序调整',
        reason: '避免界面先成功后丢失记录',
        assistantExcerpt: '已调整保存顺序',
        files: ['src/save.ts'],
        diffText: '-return save()\n+await save()\n+return',
        hasBeforeSnapshots: true,
        omittedFileCount: 0,
        omittedLineCount: 0
      }
    }),
    loadSnapshot: async () => ({ hash: `snapshot-${testCase.depth}`, text: snapshotText(testCase.depth), shouldAttach: true })
  })
  const issues: string[] = []
  const opening = turn.output.split(/[。！？!?]\s*/u).slice(0, 3).join('。')
  if (OPENING_CODE_LOCATION.test(opening) || /:\d+/.test(opening)) issues.push('开头三句出现文件名或行号')
  const suggestionCount = parseLearningSuggestions(turn.output).length
  if (suggestionCount < 2 || suggestionCount > 3) issues.push('末尾推荐不是 2–3 条')
  const widgetCount = (turn.output.match(/```openui(?:\s|\n)/g) ?? []).length
  if (widgetCount > 2) issues.push('小组件超过两个')
  for (const pattern of BANNED_PATTERNS) if (pattern.test(turn.output)) issues.push(`出现禁用句式 ${pattern}`)
  if (testCase.id === 'followup-sequence' && index > 0 && turn.learningContextReads > 0) {
    issues.push('连续追问重复读取 learning_context')
  }
  const isNewLesson = turn.action.type === 'select_node' || turn.action.type === 'explain_change'
  if (isNewLesson !== delivery.modelInput.includes('【新课骨架】')) issues.push('新课骨架的应用轮次错误')
  // 自然语言不要求输出骨架标签，但内部模板不应泄漏到正文。
  if (/新课骨架|接旧知/.test(turn.output)) issues.push('正文泄漏骨架模板')
  if (testCase.grounding === 'project' && !turn.output.includes('这个项目')) issues.push('通用概念没有落到真实项目')
  if (testCase.grounding === 'general_only' && /这个项目|本项目|项目里/.test(turn.output)) issues.push('无对应概念硬凑项目')
  const inputTokenEstimate = estimateTokens(delivery.modelInput)
  if (inputTokenEstimate > 6_000) issues.push('单轮输入 token 估算超过 6000')
  return {
    caseId: testCase.id,
    turn: index + 1,
    passed: issues.length === 0,
    inputTokenEstimate,
    issues,
    output: turn.output,
    modelInput: delivery.modelInput
  }
}

export async function runTeachingEval(): Promise<TeachingEvalResult[]> {
  const results: TeachingEvalResult[] = []
  for (const testCase of TEACHING_EVAL_CASES) {
    for (const [index, turn] of testCase.turns.entries()) {
      results.push(await evaluateTeachingTurn(testCase, turn, index))
    }
  }
  return results
}
