import type { ToolProcessOutcome } from './types'

export function isToolProcessOutcome(value: unknown): value is ToolProcessOutcome {
  if (!value || typeof value !== 'object' || !('state' in value)) return false
  if (value.state === 'running' || value.state === 'unconfirmed') return !('exitCode' in value)
  return value.state === 'exited' && 'exitCode' in value &&
    (value.exitCode === null || (typeof value.exitCode === 'number' && Number.isInteger(value.exitCode)))
}