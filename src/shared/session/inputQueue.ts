import type { PersistedQueueImageRef } from './types'

export interface InputQueueImage {
  fileName: string
  data: string
  mimeType: string
}

export type InputQueueMode = 'steer' | 'queue'
export type InputQueuePauseReason = 'user_stopped' | 'run_interrupted' | 'run_failed' | 'branch_changed'

export interface InputQueuePause {
  readonly reason: InputQueuePauseReason
  readonly at: number
}

export interface InputQueueItemView {
  readonly id: string
  readonly content: string
  readonly imageRefs?: readonly PersistedQueueImageRef[]
  readonly mode: InputQueueMode
  readonly status: 'pending' | 'sending'
  readonly error?: string
}

export interface SessionInputQueueView {
  readonly sessionId: string
  readonly paused: InputQueuePause | null
  readonly items: readonly InputQueueItemView[]
}

export function isInputQueueMode(value: unknown): value is InputQueueMode {
  return value === 'steer' || value === 'queue'
}
