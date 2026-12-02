import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { evaluateTeachingTurn, runTeachingEval } from '../../../eval/learning/teachingEval'
import { TEACHING_EVAL_CASES } from '../../../eval/learning/teachingCases'
import { getLearnCoachRoleMaterial } from '../../../../src/runtime/learning/teaching/coachRoleMaterial'

describe('学习教学离线评测', () => {
  it('固定场景通过确定性检查，并可归档原始输入输出', async () => {
    const results = await runTeachingEval()
    expect(results).toHaveLength(13)
    expect(results.filter(result => !result.passed)).toEqual([])
    expect(results.find(result => result.caseId === 'select-topic')?.modelInput).toContain('先核对出处范围')
    expect(results.find(result => result.caseId === 'recent-change')?.modelInput).toContain('原来是什么行为')
    expect(results.find(result => result.caseId === 'experienced-tradeoff')?.modelInput).toContain('我有基础')
    expect(results.filter(result => result.caseId === 'followup-sequence').slice(1).every(result => result.passed)).toBe(true)

    const reportPath = process.env.NOVA_LEARNING_EVAL_REPORT
    if (reportPath) {
      mkdirSync(dirname(reportPath), { recursive: true })
      writeFileSync(reportPath, JSON.stringify({
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        source: 'offline-fixed-output',
        tokenMetric: 'src/runtime/agent/tokenEstimator 估算，不是供应商真实用量',
        caseCount: TEACHING_EVAL_CASES.length,
        turnCount: results.length,
        passed: results.every(result => result.passed),
        results
      }, null, 2))
    }
  })

  it('检查器能识别推荐缺失和连续追问重读教材', async () => {
    const testCase = TEACHING_EVAL_CASES.find(item => item.id === 'followup-sequence')!
    const result = await evaluateTeachingTurn(testCase, {
      ...testCase.turns[1],
      output: '直接回答，但没有推荐块。',
      learningContextReads: 1
    }, 1)
    expect(result.passed).toBe(false)
    expect(result.issues).toContain('末尾推荐不是 2–3 条')
    expect(result.issues).toContain('连续追问重复读取 learning_context')
  })

  it('角色材料区分档案深度、通用知识和仅新课使用的骨架', () => {
    const material = getLearnCoachRoleMaterial()
    expect(material).toContain('【新课骨架】')
    expect(material).toContain('普通追问不套骨架')
    expect(material).toContain('【档案深度】')
    expect(material).toContain('【通用知识】')
    expect(material).toContain('没用到就纯讲通用知识')
    expect(material).toContain('最后这句是允许的唯一总结式结尾')
  })
})
