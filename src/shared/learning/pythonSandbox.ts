/**
 * 学习模式离线 Python 沙箱执行契约（共享层，纯类型与入参校验）。
 */
import type { InlineUiCodeTraceStep } from '../inline-ui/inlineUiLanguage'

export const MAX_PYTHON_CODE_CHARS = 8_000
export const MAX_PYTHON_STDIN_CHARS = 2_000
export const MAX_PYTHON_TRACE_STEPS = 80

export interface PythonRunRequest {
  readonly code: string
  readonly trace?: boolean
  readonly maxSteps?: number
  readonly stdin?: string
}

export type PythonRunResult =
  | {
      readonly ok: true
      readonly stdout: string
      readonly stderr: string
      readonly steps: readonly InlineUiCodeTraceStep[]
      readonly durationMs: number
      readonly truncatedSteps: boolean
    }
  | {
      readonly ok: false
      readonly stdout: string
      readonly stderr: string
      readonly error: string
      readonly errorLine: number | null
      readonly steps: readonly InlineUiCodeTraceStep[]
      readonly durationMs: number
    }

const PYTHON_LANGS = new Set(['py', 'py3', 'python', 'python3'])

export function isPythonLanguage(lang: string | null | undefined): boolean {
  if (!lang) return false
  return PYTHON_LANGS.has(lang.trim().toLowerCase())
}

export function codeUsesStdin(code: string): boolean {
  return /\binput\s*\(|\bsys\.stdin\b/.test(code)
}

export function parsePythonRunRequest(raw: unknown): PythonRunRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (typeof record.code !== 'string') return null
  const code = record.code
  if (code.trim().length === 0 || code.length > MAX_PYTHON_CODE_CHARS) return null
  const trace = record.trace === true
  const rawMaxSteps = typeof record.maxSteps === 'number' && Number.isInteger(record.maxSteps)
    ? record.maxSteps
    : MAX_PYTHON_TRACE_STEPS
  const maxSteps = Math.min(MAX_PYTHON_TRACE_STEPS, Math.max(1, rawMaxSteps))
  const stdin = typeof record.stdin === 'string' && record.stdin.length > 0
    ? record.stdin.slice(0, MAX_PYTHON_STDIN_CHARS)
    : undefined
  return stdin !== undefined ? { code, trace, maxSteps, stdin } : { code, trace, maxSteps }
}
