import type { InputQueueImage } from '../../../shared/session/inputQueue'

/** 运行中的子会话引导入口，由应用层校验执行身份后写入队列。 */
export type RuntimeInputSteerPort = (input: {
  readonly sessionId: string
  readonly runId: string
  readonly executionGeneration: number
  readonly submissionId: string
  readonly actor: 'user' | 'parent_agent'
  readonly content: string
  readonly images?: readonly InputQueueImage[]
  readonly imageSourceSessionId?: string
}) => void
