import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { AssistantCompletionPolicy } from './core/loopTypes'
import type { AgentEvent } from './types'

export const ASSISTANT_CONTINUATION_INSTRUCTION =
  '[Runtime] The task has not produced a final response or tool action. Continue working on the same task. Use tools to inspect, implement, and verify the solution; only finish after the work is complete.'

/** 与无界面运行共用的指令文案。 */
export const HEADLESS_CONTINUATION_INSTRUCTION = ASSISTANT_CONTINUATION_INSTRUCTION

/**
 * 无工具时的续做策略：length/max_tokens 仍补全；
 * stop 且仅有思考、无正文时最多续做一次。
 */
export function createAssistantCompletionPolicy(): AssistantCompletionPolicy {
  let boundMessageId: string | null = null
  let reasoningContinuations = 0

  return ({ messageId, assistantContent, reasoningContent, finishReason }) => {
    if (boundMessageId !== messageId) {
      boundMessageId = messageId
      reasoningContinuations = 0
    }

    const hasFinalText = assistantContent.trim().length > 0
    const hasReasoning = Boolean(reasoningContent?.trim())
    const outputExhausted = finishReason === 'length' || finishReason === 'max_tokens'

    if (outputExhausted) {
      return { instruction: ASSISTANT_CONTINUATION_INSTRUCTION }
    }
    if (finishReason === 'stop' && !hasFinalText && hasReasoning) {
      if (reasoningContinuations >= 1) return undefined
      reasoningContinuations += 1
      return { instruction: ASSISTANT_CONTINUATION_INSTRUCTION }
    }
    return undefined
  }
}

/** 按顺序组合多个完成策略，返回首个命中的续做决定。 */
export function composeAssistantCompletionPolicies(
  ...policies: ReadonlyArray<AssistantCompletionPolicy | null | undefined>
): AssistantCompletionPolicy {
  return async args => {
    for (const policy of policies) {
      if (!policy) continue
      const decision = await policy(args)
      if (decision?.instruction.trim()) return decision
    }
    return undefined
  }
}

const DOC_ONLY_EXTENSIONS = new Set([
  '.md', '.mdx', '.markdown', '.txt', '.rst', '.adoc', '.org', '.tex', '.pdf', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif'
])

/** 判断路径是否属于纯文档/非源码变更（不触发源码验证续做）。 */
export function isDocOnlyFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').trim().toLowerCase()
  if (!normalized) return true
  if (normalized.startsWith('.nova/plans/') || normalized.includes('/.nova/plans/')) return true
  const base = normalized.split('/').pop() ?? normalized
  if (base === 'license' || base === 'copying' || base === 'notice' || base.startsWith('readme') || base.startsWith('changelog')) {
    return true
  }
  return DOC_ONLY_EXTENSIONS.has(extname(base))
}

/** 从项目根目录只读识别默认验证命令；识别不到返回 null。 */
export function detectProjectVerificationCommand(workspaceRoot: string | null | undefined): string | null {
  if (!workspaceRoot) return null
  const pkgPath = join(workspaceRoot, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> }
      const scripts = parsed?.scripts
      if (scripts && typeof scripts === 'object') {
        const testScript = typeof scripts.test === 'string' ? scripts.test.trim() : ''
        if (testScript && !/no test specified/i.test(testScript)) {
          return 'npm test'
        }
        if (typeof scripts.typecheck === 'string' && scripts.typecheck.trim()) {
          return 'npm run typecheck'
        }
        if (typeof scripts.lint === 'string' && scripts.lint.trim()) {
          return 'npm run lint'
        }
        if (typeof scripts.build === 'string' && scripts.build.trim()) {
          return 'npm run build'
        }
      }
    } catch {
      return null
    }
  }
  if (existsSync(join(workspaceRoot, 'Cargo.toml'))) return 'cargo test'
  if (existsSync(join(workspaceRoot, 'go.mod'))) return 'go test ./...'
  if (existsSync(join(workspaceRoot, 'pyproject.toml')) || existsSync(join(workspaceRoot, 'pytest.ini'))) {
    return 'pytest'
  }
  return null
}

export function isVerificationBashCommand(command: string): boolean {
  const normalized = command.trim()
  if (!normalized) return false
  return /\b(?:vitest|jest|mocha|pytest|ava|tap|tsc|eslint|biome|ruff|mypy|pyright|flake8|ctest)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|typecheck|check|lint|build|verify)\S*)|\bcargo\s+(?:test|check|clippy|build)\b|\bgo\s+(?:test|vet|build)\b|\b(?:mvn|gradle|gradlew)\s+(?:test|check|build)\b|\bdotnet\s+(?:test|build)\b|\bmake\s+(?:test|check)\b|\bnode\s+--test\b/i.test(
    normalized
  )
}

export type PostWriteVerifyOutcome = 'none' | 'passed' | 'failed' | 'denied' | 'cancelled'

export interface PostWriteVerificationSnapshot {
  readonly messageId: string | null
  readonly step: number
  readonly lastCodeWriteStep: number
  readonly lastVerifyAttemptStep: number
  readonly lastVerifyOutcome: PostWriteVerifyOutcome
  readonly continuationUsed: boolean
  readonly touchedCodeFiles: readonly string[]
}

export interface PostWriteVerificationTracker {
  recordEvent: (event: AgentEvent) => void
  markContinuationUsed: (messageId: string) => void
  getSnapshot: (messageId: string) => PostWriteVerificationSnapshot
}

/** 产品宿主侧记录单轮内源码写入与验证尝试顺序，不把产品状态放进 Agent kernel。 */
export function createPostWriteVerificationTracker(): PostWriteVerificationTracker {
  let boundMessageId: string | null = null
  let step = 0
  let lastCodeWriteStep = 0
  let lastVerifyAttemptStep = 0
  let lastVerifyOutcome: PostWriteVerifyOutcome = 'none'
  let continuationUsed = false
  const touchedCodeFiles = new Set<string>()
  const pendingCalls = new Map<string, { toolName: string; args: Record<string, unknown> }>()

  const resetFor = (messageId: string): void => {
    if (boundMessageId === messageId) return
    boundMessageId = messageId
    step = 0
    lastCodeWriteStep = 0
    lastVerifyAttemptStep = 0
    lastVerifyOutcome = 'none'
    continuationUsed = false
    touchedCodeFiles.clear()
    pendingCalls.clear()
  }

  return {
    recordEvent(event: AgentEvent) {
      if (event.type === 'message_start') {
        resetFor(event.messageId)
        return
      }
      if (event.type === 'tool_call') {
        resetFor(event.messageId)
        pendingCalls.set(event.toolCallId, { toolName: event.toolName, args: event.args })
        return
      }
      if (event.type !== 'tool_result') return
      resetFor(event.messageId)
      const call = pendingCalls.get(event.toolCallId)
      pendingCalls.delete(event.toolCallId)
      const toolName = call?.toolName ?? event.toolName
      const args = call?.args ?? {}

      step += 1
      const failed = Boolean(event.failed)
      if ((toolName === 'edit' || toolName === 'write') && !failed) {
        const rawPath = args.path ?? args.file_path ?? args.filePath
        if (typeof rawPath === 'string' && !isDocOnlyFilePath(rawPath)) {
          lastCodeWriteStep = step
          touchedCodeFiles.add(rawPath)
        }
        return
      }

      if (toolName === 'bash' || toolName === 'run_code') {
        const command = typeof args.command === 'string' ? args.command : ''
        const resultText = event.result ?? ''
        const denied =
          failed &&
          /(?:用户拒绝|拒绝授权|权限被拒绝|受限工作区|permission denied|rejected by user|not allowed)/i.test(resultText)
        const cancelled =
          failed &&
          /(?:已取消|被取消|cancelled|aborted)/i.test(resultText)
        if (denied || cancelled || toolName === 'run_code' || isVerificationBashCommand(command)) {
          lastVerifyAttemptStep = step
          lastVerifyOutcome = denied ? 'denied' : cancelled ? 'cancelled' : failed ? 'failed' : 'passed'
        }
      }
    },

    markContinuationUsed(messageId: string) {
      resetFor(messageId)
      continuationUsed = true
    },

    getSnapshot(messageId: string): PostWriteVerificationSnapshot {
      resetFor(messageId)
      return {
        messageId: boundMessageId,
        step,
        lastCodeWriteStep,
        lastVerifyAttemptStep,
        lastVerifyOutcome,
        continuationUsed,
        touchedCodeFiles: [...touchedCodeFiles]
      }
    }
  }
}

export interface PostWriteVerificationPolicyDeps {
  readonly tracker: PostWriteVerificationTracker
  readonly getWorkspaceRoot: () => string | null
  readonly isWorkspaceTrusted: () => boolean
  readonly getMode: () => string
  readonly detectCommand?: (workspaceRoot: string) => string | null
}

/**
 * 可信工作区内改完源码后的有界验证续做策略：
 * - 纯文档、无验证命令、未信任工作区、非执行模式、已尝试验证或已拒绝/取消时直接完成
 * - 单轮至多续做一次；沿用原 bash 权限与取消通路，只允许软阈值压缩让路
 */
export function createPostWriteVerificationPolicy(
  deps: PostWriteVerificationPolicyDeps
): AssistantCompletionPolicy {
  const detect = deps.detectCommand ?? detectProjectVerificationCommand

  return ({ messageId, finishReason }) => {
    if (finishReason !== 'stop') return undefined
    const mode = deps.getMode()
    if (mode !== 'default' && mode !== 'pilot') return undefined
    if (!deps.isWorkspaceTrusted()) return undefined

    const snapshot = deps.tracker.getSnapshot(messageId)
    if (snapshot.continuationUsed) return undefined
    if (snapshot.lastCodeWriteStep <= 0) return undefined
    if (snapshot.lastVerifyAttemptStep >= snapshot.lastCodeWriteStep) return undefined

    const workspaceRoot = deps.getWorkspaceRoot()
    if (!workspaceRoot) return undefined
    const command = detect(workspaceRoot)
    if (!command) return undefined

    deps.tracker.markContinuationUsed(messageId)
    const files = snapshot.touchedCodeFiles.slice(0, 5).join(', ')
    return {
      instruction:
        `[Runtime] 本轮修改了源码文件（${files}），尚未在最新改动后执行验证。请通过 bash 运行项目验证命令（如 \`${command}\`）并依据真实输出汇报结果；若命令失败、被取消或用户拒绝授权，不要声称通过，直接如实收尾。`,
      suppressThresholdCompaction: true
    }
  }
}
