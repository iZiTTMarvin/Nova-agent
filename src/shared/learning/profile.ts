export type LearningDepth = 'beginner' | 'default' | 'experienced'

/** 用户明确声明的全局学习偏好；模型和项目进度都不能改写。 */
export interface LearningProfile {
  readonly background: string | null
  readonly goal: string | null
  readonly depth: LearningDepth
  readonly onboardingSeen: boolean
}

export interface LearningProfileUpdate {
  readonly background?: string | null
  readonly goal?: string | null
  readonly depth?: LearningDepth
}

export const DEFAULT_LEARNING_PROFILE: LearningProfile = Object.freeze({
  background: null,
  goal: null,
  depth: 'default',
  onboardingSeen: false
})

function readOptionalText(value: unknown, field: string, maxLength: number): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') throw new Error(`learning: ${field} 必须是字符串或 null`)
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLength) : null
}

export function parseLearningProfileUpdate(raw: unknown): LearningProfileUpdate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('learning: 档案更新必须是对象')
  }
  const value = raw as Record<string, unknown>
  const depth = value.depth
  if (depth !== undefined && depth !== 'beginner' && depth !== 'default' && depth !== 'experienced') {
    throw new Error('learning: depth 无效')
  }
  return {
    ...(value.background !== undefined ? { background: readOptionalText(value.background, 'background', 300) } : {}),
    ...(value.goal !== undefined ? { goal: readOptionalText(value.goal, 'goal', 120) } : {}),
    ...(depth !== undefined ? { depth } : {})
  }
}
