import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { AssistantCompletionPolicy, ShouldStopArgs, StopDecision } from './core/loopTypes'
import type { AgentEvent } from './types'
import type { TodoItem } from '../../shared/todo/types'
import {
  findUnresolvedInlineUiRefs,
  inlineUiChildren,
  initialInlineUiVars,
  parseInlineUiWithDiagnostics,
  renderInlineUi,
  type InlineUiNode
} from '../../shared/inline-ui/inlineUiLanguage'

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

export type PostTurnAdvisoryPolicy = (
  args: ShouldStopArgs
) => Promise<StopDecision | null> | StopDecision | null

export type ClosureAdjudicationChoice = 'deliver' | 'silence' | 'dismissed'

export interface AcceptanceClosureTodoState {
  readonly todos: readonly TodoItem[]
  readonly runId?: string | null
  readonly archivedReason?: import('../../shared/todo/types').TodoArchiveReason
}

export interface AcceptanceClosurePolicyDeps {
  readonly tracker: PostWriteVerificationTracker
  readonly getMode: () => string
  readonly getCurrentRunId: () => string
  readonly getTodoState: () => AcceptanceClosureTodoState
  readonly adjudicateClosure?: (roundsSinceReady: number) => Promise<ClosureAdjudicationChoice>
  readonly adjudicateAfterRounds?: number
}

const DEFAULT_POST_CLOSURE_ADJUDICATE_ROUNDS = 5

/**
 * 领航模式宿主侧收口策略（挂在 shouldStopAfterTurn，避免污染 AgentLoop kernel）：
 * - 仅消费归属当前 runId 且未归档的任务清单，绝不因上一轮遗留待办误催交付；
 * - 当全部高优先级验收项已完成（无高优项时看全部非取消项）且最新源码改动已验证通过时，
 *   注入一次收口提醒，建议立即交付；
 * - 若提醒后仍继续调用工具达到阈值轮次，通过现有 askQuestion 通道交由用户裁决：
 *   选「先交付」则要求下轮直接交付，若模型仍继续调工具则以正常 completed 终态收尾；
 *   选「继续打磨，本轮不再提醒」则本轮静默；关闭弹窗不替用户结束任务。
 */
export function createAcceptanceClosurePolicy(
  deps: AcceptanceClosurePolicyDeps
): PostTurnAdvisoryPolicy {
  const adjudicateLimit = deps.adjudicateAfterRounds ?? DEFAULT_POST_CLOSURE_ADJUDICATE_ROUNDS
  let boundMessageId: string | null = null
  let closurePromptedAtVerifyStep = 0
  let roundsAfterClosurePrompt = 0
  let userSilenced = false
  let deliverRequested = false

  const resetFor = (messageId: string): void => {
    if (boundMessageId === messageId) return
    boundMessageId = messageId
    closurePromptedAtVerifyStep = 0
    roundsAfterClosurePrompt = 0
    userSilenced = false
    deliverRequested = false
  }

  const areCurrentRunAcceptanceTodosDone = (): boolean => {
    const currentRunId = deps.getCurrentRunId()
    if (!currentRunId) return false
    const state = deps.getTodoState()
    if (state.archivedReason || state.runId !== currentRunId) return false
    const active = state.todos.filter(item => item.status !== 'cancelled')
    if (active.length === 0) return false
    const highPriority = active.filter(item => item.priority === 'high')
    const required = highPriority.length > 0 ? highPriority : active
    return required.every(item => item.status === 'completed')
  }

  return async (args: ShouldStopArgs): Promise<StopDecision | null> => {
    if (deps.getMode() !== 'pilot') return null

    const messageId = args.messageId ?? ''
    resetFor(messageId)
    if (userSilenced) return null

    const snapshot = deps.tracker.getSnapshot(messageId)
    const verifiedAfterLastWrite =
      snapshot.lastCodeWriteStep > 0 &&
      snapshot.lastVerifyOutcome === 'passed' &&
      snapshot.lastVerifyAttemptStep >= snapshot.lastCodeWriteStep
    const acceptanceDone = areCurrentRunAcceptanceTodosDone()

    if (!verifiedAfterLastWrite || !acceptanceDone) {
      // 有新的未完成验收项或验证失败时重新武装，不误伤正常迭代
      if (snapshot.lastVerifyOutcome === 'failed' || !acceptanceDone) {
        closurePromptedAtVerifyStep = 0
        roundsAfterClosurePrompt = 0
        deliverRequested = false
      }
      return null
    }

    if (deliverRequested) {
      return {
        stop: true,
        notice: '核心验收项与验证均已通过，已按你的选择结束继续打磨并保留当前已验证的改动。'
      }
    }

    if (closurePromptedAtVerifyStep === 0) {
      closurePromptedAtVerifyStep = snapshot.lastVerifyAttemptStep
      roundsAfterClosurePrompt = 0
      return {
        stop: false,
        instruction:
          '[Runtime] 核心验收待办已全部完成且最新验证已通过。现在请直接向用户交付结果与验证证据，把剩余非必需的细节优化列为可选下一步，不要继续无止境打磨。'
      }
    }

    roundsAfterClosurePrompt += 1
    if (roundsAfterClosurePrompt < adjudicateLimit) return null

    const choice = deps.adjudicateClosure
      ? await deps.adjudicateClosure(roundsAfterClosurePrompt)
      : 'deliver'
    if (choice === 'silence') {
      userSilenced = true
      return null
    }
    if (choice === 'dismissed') {
      roundsAfterClosurePrompt = 0
      return null
    }

    deliverRequested = true
    return {
      stop: false,
      instruction:
        '[Runtime] 用户已选择先交付当前成果。请立即停止调用工具，直接汇总改动与验证结果回复用户。'
    }
  }
}

const OPENUI_FENCE_RE = /```openui[^\r\n]*\r?\n([\s\S]*?)```/g

export interface InlineUiBlockIssue {
  blockIndex: number
  reasons: string[]
}

const MAX_OPENUI_BLOCKS_PER_REPLY = 2

function countNodesOfType(node: InlineUiNode, targetType: InlineUiNode['type']): number {
  let total = node.type === targetType ? 1 : 0
  for (const child of inlineUiChildren(node)) {
    total += countNodesOfType(child, targetType)
  }
  return total
}

/** 校验助手回复中的全部 openui 交互组件围栏：检查语法解析、未定义引用、求值非空及重复/超量块。 */
export function inspectInlineUiFences(assistantContent: string): InlineUiBlockIssue[] {
  if (!assistantContent.includes('```openui')) return []
  const issues: InlineUiBlockIssue[] = []
  let match: RegExpExecArray | null
  let blockIndex = 0
  let quizCount = 0
  const seenNormalizedScripts = new Set<string>()
  let hasDuplicateScript = false
  OPENUI_FENCE_RE.lastIndex = 0
  while ((match = OPENUI_FENCE_RE.exec(assistantContent)) !== null) {
    blockIndex += 1
    const code = match[1] ?? ''
    const normalized = code.replace(/\s+/g, ' ').trim()
    if (normalized) {
      if (seenNormalizedScripts.has(normalized)) hasDuplicateScript = true
      else seenNormalizedScripts.add(normalized)
    }
    const parsed = parseInlineUiWithDiagnostics(code)
    if (!parsed.program) {
      const reasons = parsed.errors.length > 0
        ? parsed.errors.slice(0, 4).map(err => `第 ${err.line} 行：${err.reason}`)
        : ['缺少可渲染的 root 定义']
      issues.push({ blockIndex, reasons })
      continue
    }
    const unresolved = findUnresolvedInlineUiRefs(parsed.program)
    if (unresolved.length > 0) {
      issues.push({
        blockIndex,
        reasons: [`引用了未定义的标识：${unresolved.slice(0, 6).join('、')}（围栏可能提前闭合或漏写定义）`]
      })
      continue
    }
    const rendered = renderInlineUi(parsed.program, initialInlineUiVars(parsed.program))
    if (!rendered) {
      issues.push({
        blockIndex,
        reasons: ['root 表达式求值结果为空或包含非法组件参数，请核对组件名与必填参数']
      })
      continue
    }
    quizCount += countNodesOfType(rendered, 'quiz')
  }
  if (blockIndex > MAX_OPENUI_BLOCKS_PER_REPLY) {
    issues.push({
      blockIndex,
      reasons: [`单条回复最多包含 ${MAX_OPENUI_BLOCKS_PER_REPLY} 个 openui 块（当前有 ${blockIndex} 个），请删掉草稿或重复块`]
    })
  } else if (quizCount > 1 || hasDuplicateScript) {
    issues.push({
      blockIndex,
      reasons: ['存在重复的 Quiz 或重复 openui 块，请合并为单个完整块并删去旧草稿']
    })
  }
  return issues
}

export interface InlineUiRepairPolicyDeps {
  readonly getMode: () => string
}

/**
 * 交互组件编译校验与自动补修策略（仅学习模式生效）：流式回复落定后校验 ```openui 代码块；
 * 若解析、引用或结构校验失败，单轮至多补修 1 次并携带精确错因，要求输出完整修复稿以接替主展示。
 */
export function createInlineUiRepairPolicy(
  deps: InlineUiRepairPolicyDeps
): AssistantCompletionPolicy {
  const repairedMessages = new Set<string>()
  return ({ messageId, finishReason, assistantContent }) => {
    if (deps.getMode() !== 'learn') return undefined
    if (finishReason !== 'stop' || !assistantContent) return undefined
    if (repairedMessages.has(messageId)) return undefined
    const issues = inspectInlineUiFences(assistantContent)
    if (issues.length === 0) return undefined
    repairedMessages.add(messageId)
    const detail = issues
      .map(issue => `- 第 ${issue.blockIndex} 个 openui 块：${issue.reasons.join('；')}`)
      .join('\n')
    return {
      instruction:
        `[Runtime] 你刚刚输出的 \`\`\`openui 交互组件未通过校验：\n${detail}\n` +
        '请重新输出一份完整、可直接展示给用户的最终回复：保留原有的正文讲解与数据，删掉重复或残缺的草稿块，只输出完整且所有引用都已定义的 ```openui 块，不要提及、道歉或解释上面的报错或重复过程。',
      suppressThresholdCompaction: true
    }
  }
}
