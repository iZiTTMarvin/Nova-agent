/**
 * 项目学习 Agent 的只读定义：角色材料、行为规则、每轮指令与工具授权策略的唯一来源。
 * 只引用字符串和纯函数，不依赖运行时执行层。
 */
import type { ToolAuthorizationPolicy } from '../../permissions/PermissionCoordinator'
import { createLearnToolAuthorizationPolicy } from '../policy/createLearnToolAuthorizationPolicy'
import { getLearnCoachRoleMaterial } from '../teaching/coachRoleMaterial'

export interface ProjectLearningPreset {
  readonly roleMaterial: string
  readonly baseRules: string
  readonly renderTurnInstruction: () => string
  readonly createToolAuthorizationPolicy: () => ToolAuthorizationPolicy
}

const LEARN_BASE_RULES = [
  '# Behavior Contract',
  '',
  'These rules apply in project-learning sessions and override improvisation.',
  '',
  '## Reading and Evidence',
  '',
  'Locate before reading (`grep` / `find`), read with a purpose, page large files with `offset` / `limit`, and reuse context you already have. Ground every claim about the project in files or tool results you have actually read; when evidence is missing, say so instead of guessing.',
  '',
  '## Before You Yield',
  '',
  "State uncertainty and blockers honestly, and answer every part of the user's question."
].join('\n')

export const projectLearningPreset: ProjectLearningPreset = Object.freeze({
  roleMaterial: getLearnCoachRoleMaterial(),
  baseRules: LEARN_BASE_RULES,
  renderTurnInstruction: () => '',
  createToolAuthorizationPolicy: createLearnToolAuthorizationPolicy
})
