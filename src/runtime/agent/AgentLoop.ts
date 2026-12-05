import { projectUserMessages } from '../request-projection'
/**
 * AgentLoop — 核心消息-模型-工具循环的门面类。
 * 接收用户消息，组织上下文，调用模型，处理工具调用，通过 EventBus 向外发射流式事件。
 * 纯循环驱动已下沉到 runAgentLoop，本类负责服务装配和消息生命周期收尾。
 */
import type { ModelClient } from '../model/ModelClient'
import { ModelClientPool } from '../model/ModelClientPool'
import type { ChatMessage, ChatToolCall, ContentBlock, ToolDefinition } from '../model/types'
import { extractTextFromContent } from '../model/types'
import type { AgentState, AgentLoopConfig } from './types'
import { ToolRegistry } from '../tools/ToolRegistry'
import type { CheckpointManager } from '../checkpoints'
import type { PermissionManager } from '../permissions/PermissionManager'
import {
  PermissionCoordinator,
  type ToolAuthorizationPolicy
} from '../permissions/PermissionCoordinator'
import { replaceSkillPathGrants } from '../permissions/pathAccess'
import type { CompactionLedger, SessionStore } from '../sessions'
import type { Mode, UserDeliveryFacts } from '../../shared/session/types'
import { truncateInlineToolOutput } from '../tools/OutputSink'
import { EventBus } from './EventBus'
import { createProductionContextBudgetManager, type ContextBudgetManager } from './ContextBudgetManager'
import { CacheDiagnostics } from '../model/cacheDiagnostics'
import { randomUUID } from 'crypto'
import { executeToolBatch } from './execution/toolBatchExecutor'
import { resolveCacheProfile } from '../model/cacheProfile'
import { HookManager } from './core/HookManager'
import { RecoveryStateMachine } from './recovery/RecoveryStateMachine'
import { SystemPromptBuilder } from './promptBuilder/SystemPromptBuilder'
import {
  buildSessionContext,
  hasValidSessionContextAnchor
} from './context/sessionContext'
import { calculateContextBreakdown } from './context/contextBreakdownCalculator'
import { preferredToolDialect, type ToolDialect } from '../model/dialect'
import { createReadState, type ReadState } from '../tools/editTool'
import type { ArtifactStore } from '../artifacts/ArtifactStore'
import type { AskQuestionItem, AskQuestionAnswer } from '../../shared/askQuestion/types'
import type { PlanReviewResolution } from '../../shared/planReview'
import type { ExecutionIdentity, ToolContext } from '../tools/types'
import { isReadablePlanInWorkspace } from '../plans'
import { isDevelopmentMode } from '../../shared/session/mode'
import { isToolDirectlyPresented } from '../code-mode'

import { TurnDispatcher } from './turn'
import type { AgentTurnRoute, AgentTurnOutcome } from './turn'
import { getModeInstruction } from './promptBuilder/modeInstruction'
import {
  createAgentContext,
  getBaselineToolDefinitions,
  getEffectiveToolDefinitions,
  type AgentContext
} from './core/AgentContext'
import { resolveRequestProjectionPolicy } from '../request-projection'
import { StreamProcessor } from './stream/StreamProcessor'
import type { RunRequestBudgetGuard } from './stream/streamTypes'
import { createSummaryProjection, runAgentLoop, type LoopEndResult } from './core/runAgentLoop'
import { CompactionService } from './compaction/CompactionService'
import {
  NO_PROGRESS_ROUND_LIMIT,
  StopPolicyExtension,
  type NoProgressAdjudicator,
  type NoProgressChoice
} from './extensions/stopPolicyExtension'
import type {
  AgentLoopConfig as LoopConfig,
  AssistantCompletionPolicy
} from './core/loopTypes'
import type { ToolDeliveryTarget } from '../../shared/session/types'

export class AgentLoop {
  /** 模型客户端池，统一包装成 ModelClientPool（即使无 fallback 也包一层，对外接口不变） */
  private modelPool: ModelClientPool
  private eventBus: EventBus
  private config: AgentLoopConfig
  private state: AgentState = 'idle'
  /** 独立的取消标志，因为 cancel() 可从外部异步调用，TS 控制流无法感知 */
  private cancelled = false
  private abortController: AbortController | null = null

  /** 循环共享状态；生命周期服务持有同一实例，不向外暴露可变引用。 */
  private ctx: AgentContext = createAgentContext({ readState: createReadState() })

  /** checkpoint 管理器（可选） */
  private checkpointManager: CheckpointManager | null = null
  /** 权限交互协调器：规则判定委托 PermissionManager，pending resolver 的唯一 owner */
  private readonly permissionCoordinator: PermissionCoordinator

  /** 轮数上限；null = 不限制（主会话），由停止策略的循环检测兜底 */
  private maxToolRounds: number | null

  /** 生产路径上下文硬预算（按 contextWindow 配置） */
  private contextBudgetManager: ContextBudgetManager

  /** 压缩策略、空闲生命周期与压缩簿记的唯一 owner */
  private readonly compactionService: CompactionService

  /** 缓存诊断跟踪器：检测 system prompt / 工具定义变化导致的缓存失效 */
  private cacheDiagnostics = new CacheDiagnostics()

  /** Hook 编排层（与 EventBus 并行，负责干预） */
  private hookManager: HookManager

  /**
   * StreamProcessor：流消费 / 事件发射 / 方言策略 / 三层兜底解析 /
   * 重试 / 降级 / 溢出压缩全部下沉至此。惰性创建以复用当前 modelPool / recovery /
   * cacheDiagnostics / hookManager / eventBus。
   */
  private streamProcessor: StreamProcessor | null = null
  private requestBudgetGuard: RunRequestBudgetGuard | null = null
  private getStreamProcessor(): StreamProcessor {
    if (!this.streamProcessor) {
      this.streamProcessor = new StreamProcessor({
        modelPool: this.modelPool,
        recovery: this.recovery,
        cacheDiagnostics: this.cacheDiagnostics,
        emit: (event) => this.eventBus.emit(event),
        emitContextBreakdown: (messageId, promptTokens) => this.emitContextBreakdown(messageId, promptTokens),
        runOverflowCompaction: (mode, projection) =>
          this.compactionService.runOverflowCompaction(mode, projection, this.abortController?.signal),
        hookManager: this.hookManager,
        promptCacheKey: this.config.promptCacheKey,
        reasoningEffort: this.config.reasoningEffort,
        requestBudgetGuard: this.requestBudgetGuard,
        syncToolDialect: (context) => {
          this.syncToolDialectFromActiveProvider()
          context.dialect = this.ctx.dialect
        }
      })
    }
    return this.streamProcessor
  }

  /**
   * 按 ModelClientPool 当前 active provider 重算工具方言。
   * fallback 切换后必须调用，避免沿用主模型 dialect。
   */
  private syncToolDialectFromActiveProvider(): void {
    const provider = this.modelPool.getActiveProvider()
    const override = this.config.toolDialectOverride ?? provider.toolDialect
    this.ctx.dialect = preferredToolDialect(
      provider.modelId,
      provider.baseUrl,
      override
    )
  }

  /**
   * StopPolicyExtension：熔断计数 + maxRounds 提示。
   * 实例态持有熔断计数 Map，每条用户消息开始时 clear()。
   * 构造时按配置的受众选择停止通知文案。
   */
  private readonly stopPolicy: StopPolicyExtension
  private assistantCompletionPolicy: AssistantCompletionPolicy | null = null

  /** 错误恢复状态机 */
  private recovery = new RecoveryStateMachine()

  /** 当前轮次 messageId（cancel / onCancel 使用） */
  private currentMessageId: string | null = null

  /**
   * 本会话已触发 skill 的目录集合，随 executeBatch 透传给只读工具。
   * 写入口仅限 addSkillRoot（inject / fork / invoke_skill），不接受模型参数直接注入。
   * 实例内累积；跨轮由宿主从 session.grantedSkillRoots 经 restoreSkillRoots 恢复，
   * 新登记经 onSkillRootAdded 写回会话元数据。
   */
  private skillRoots = new Set<string>()
  /** 新 skill 根登记时通知宿主持久化（restore 路径不触发） */
  private onSkillRootAdded: ((dir: string) => void) | null = null
  /**
   * 产品分派器：按已解析 route 调用 Fork 执行器。
   * 默认无执行器（仅 agent route 可用，供子 agent / 测试裸构造）；
   * 宿主（AgentRuntimeFactory / 测试）通过 setTurnDispatcher 装配完整执行器。
   * dispatcher 只返回数据，不拥有生命周期；abortSignal 在分派时透传——
   * 停止按钮 → cancel() → abortController.abort()，执行器必须消费该信号才能真正终止。
   */
  private turnDispatcher = new TurnDispatcher({})
  private modeInstructionProvider: (() => string) | null = null
  private postTurnAdvisoryPolicy: import('./assistantCompletionPolicy').PostTurnAdvisoryPolicy | null = null
  private acceptanceClosurePromptSeq = 0

  /**
   * 执行 generation fencing：副作用前校验（由 agentHandler 注入）。
   * 绑定当前 runId/generation；grace 超时或 interrupted 后拒绝写文件与 checkpoint。
   */
  private assertExecutionCurrent: (() => boolean) | null = null
  private readActiveTurnDraft?: import('../sessions').ReadActiveTurnDraft
  private persistToolDelivery?: (target: ToolDeliveryTarget) => boolean

  /**
   * askQuestion 阻塞回调（可选）。
   * 由 agentHandler 通过 setAskQuestionHandler 注入；executeBatch 时透传给
   * toolBatchExecutor → ToolContext.askQuestion，供 askQuestion 工具发起提问。
   * 不调用时 askQuestion 工具降级为 no-op，主要用于子 agent / 测试场景。
   */
  private askQuestionHandler?: (requestId: string, questions: AskQuestionItem[]) => Promise<AskQuestionAnswer[]>
  private planReviewHandler?: ToolContext['requestPlanReview']
  /** 经 PermissionManager 批准后，由宿主同步会话、WorkspaceService 与当前循环。 */
  private switchModeHandler?: ToolContext['switchMode']
  /** 本轮构造时捕获的 active plan；计划正文仍以工作区文件为真源。 */
  private activePlanPath?: string

  setRuntimeInputReceiver(
    receiver: NonNullable<AgentLoopConfig['receiveRuntimeInputs']>
  ): void {
    this.config.receiveRuntimeInputs = receiver
  }

  constructor(
    modelClient: ModelClient | ModelClientPool,
    eventBus: EventBus,
    config: AgentLoopConfig
  ) {
    if (!config.permissionManager) {
      throw new Error('AgentLoop requires a PermissionManager')
    }
    // 统一包装成 ModelClientPool（单个 ModelClient 时无 fallback）
    // 从 client 自身的 config 读取 modelId/baseUrl 用于 dialect 判定
    const clientConfig = (modelClient as { config?: { modelId?: string; baseUrl?: string } }).config
    this.modelPool = modelClient instanceof ModelClientPool
      ? modelClient
      : new ModelClientPool({
        primary: modelClient,
        primaryConfig: {
          baseUrl: clientConfig?.baseUrl ?? '',
          apiKey: '',
          modelId: clientConfig?.modelId ?? 'primary',
          ...(config.contextWindow !== undefined ? { contextWindow: config.contextWindow } : {})
        }
      })
    this.eventBus = eventBus
    // 循环检测命中两次后请用户裁决，走与 askQuestion 工具同一套界面；
    // 没有裁决通道时（子代理 / headless）才直接停止。
    this.stopPolicy = new StopPolicyExtension({
      audience: config?.stopNoticeAudience,
      adjudicateNoProgress: request => this.adjudicateNoProgress(request),
      isProgressNeutralTool: (name, args) =>
        this.ctx.toolRegistry?.getTool(name)?.isProgressNeutral?.(args) === true
    })
    this.permissionCoordinator = new PermissionCoordinator({
      permissionManager: config.permissionManager,
      emit: (event) => this.eventBus.emit(event),
      getMode: () => this.ctx.mode,
      getPermissionRuntimeSnapshot: () => ({
        sessionId: this.ctx.sessionId ?? '',
        workspaceRoot: this.ctx.workspaceRoot ?? this.ctx.workingDir ?? process.cwd(),
        permissionMode: this.ctx.permissionMode,
        shellPath: this.ctx.shellPath,
        capabilityCeiling: this.ctx.permissionCeiling
      }),
      ...(config?.permissionAskDeniedReason !== undefined
        ? { askDeniedReason: config.permissionAskDeniedReason }
        : {})
    })
    this.config = {
      systemPrompt: config?.systemPrompt ?? '你是 Nova 的编程助手。',
      systemPromptLayers: config?.systemPromptLayers,
      toolSummaryRenderer: config?.toolSummaryRenderer,
      reuseFrozenSystemPrompt: config?.reuseFrozenSystemPrompt,
      // 不传即不限制：主会话的轮次边界由循环检测兜底，上限只来自显式配置
      maxToolRounds: config?.maxToolRounds ?? null,
      contextWindow: config?.contextWindow,
      supportsVision: config?.supportsVision ?? true,
      toolExecution: config?.toolExecution ?? 'parallel',
      maxParallelToolCalls: Math.max(1, config?.maxParallelToolCalls ?? 4),
      onCompaction: config?.onCompaction,
      onIdleSettled: config?.onIdleSettled,
      onToolResultCommitted: config?.onToolResultCommitted,
      receiveRuntimeInputs: config?.receiveRuntimeInputs,
      skillsTokenEstimate: config?.skillsTokenEstimate,
      toolDialectOverride: config?.toolDialectOverride,
      promptCacheKey: config?.promptCacheKey,
      reasoningEffort: config?.reasoningEffort,
      projectionEconomics: config?.projectionEconomics,
      permissionManager: config.permissionManager,
      requestBudgetGuard: config?.requestBudgetGuard ?? null
    }
    this.requestBudgetGuard = config?.requestBudgetGuard ?? null
    // 按当前 active provider 判定方言；fallback 切换后由 StreamProcessor 重算
    this.syncToolDialectFromActiveProvider()
    /** 技能正文独立 token 桶（来自 skillContext 拼装时一次性估算） */
    this.ctx.skillsTokenBudget = Math.max(0, config?.skillsTokenEstimate ?? 0)
    this.ctx.permissionMode = config?.permissionMode ?? 'request_approval'
    this.ctx.permissionCeiling = config?.permissionCeiling ?? null
    this.maxToolRounds = this.config.maxToolRounds ?? null
    this.contextBudgetManager = createProductionContextBudgetManager({
      contextWindow: this.config.contextWindow ?? 200_000,
      resolveModelId: () => this.modelPool.getActiveProvider().modelId
    })
    this.compactionService = new CompactionService({
      context: this.ctx,
      modelClient: this.modelPool,
      contextBudgetManager: this.contextBudgetManager,
      cacheDiagnostics: this.cacheDiagnostics,
      contextWindow: this.config.contextWindow ?? 200_000,
      onCompaction: this.config.onCompaction,
      onCompactionLifecycle: event => {
        const messageId = this.currentMessageId
        if (!messageId) return
        this.eventBus.emit({
          type: 'compaction_status',
          messageId,
          ...event
        })
      },
      onIdleSettled: this.config.onIdleSettled,
      getSystemPrompt: entryCount => this.buildFrozenSystemPrompt(entryCount),
      canWrite: () => !this.cancelled && (this.assertExecutionCurrent?.() ?? true),
      measureRequest: (messages, tools, options) => this.modelPool.measureRequest(messages, tools, {
        purpose: 'main',
        promptCacheKey: this.config.promptCacheKey,
        reasoningEffort: this.config.reasoningEffort,
        ...options
      }),
      getIdleCacheProfile: () => this.currentCacheProfile(),
      // 空闲压缩没有活跃轮次可借用缓存：独立缓存投影，取舍见 SummaryProjection 契约
      idleProjection: createSummaryProjection({
        context: this.ctx,
        policy: () => this.currentRequestProjectionPolicy()
      }),
      promptCacheKey: this.config.promptCacheKey,
      getReasoningEffort: () => this.config.reasoningEffort,
      collectTouchedFiles: this.config.collectCompactionTouchedFiles,
      getRealityAnchors: () => ({
        workspacePath: this.ctx.workingDir,
        activePlanPath: this.activePlanPath ?? null
      }),
      getRequestBudgetGuard: () => this.requestBudgetGuard
    })
    this.hookManager = new HookManager(eventBus)
    this.ctx.systemPrompt = config?.reuseFrozenSystemPrompt ?? this.buildFrozenSystemPrompt()

    if (this.ctx.systemPrompt) {
      this.ctx.messages.push({
        role: 'system',
        content: this.ctx.systemPrompt
      })
    }
  }
  /** 当前 active provider 的缓存档案；fallback 切换后随之变化 */
  private currentCacheProfile() {
    const provider = this.modelPool.getActiveProvider()
    return resolveCacheProfile(provider.baseUrl, provider.modelId, {
      cacheProfile: provider.cacheProfile,
      cacheStrategy: provider.cacheStrategy
    })
  }

  /**
   * 当前应使用的投影归档策略：仅当模型具备 archive_read 时启用（含摘要投影）。
   * 每次模型请求前由 kernel 重解析——economics 随 provider，pressure 随最近预算评估。
   */
  private currentRequestProjectionPolicy() {
    const economicsOff = this.config.projectionEconomics === 'off'
    return resolveRequestProjectionPolicy(
      getEffectiveToolDefinitions(this.ctx).some(tool => tool.name === 'archive_read'),
      this.config.contextWindow ?? 200_000,
      economicsOff
        ? undefined
        : {
            economics: this.currentCacheProfile().economics,
            budget: this.compactionService.getBudget()
          }
    )
  }

  /** 从配置构建冻结 system prompt（根据模型方言注入工具目录格式） */
  private buildFrozenSystemPrompt(entryCount?: number): string {
    const layers = this.config.systemPromptLayers
    if (layers) {
      return SystemPromptBuilder.build({
        agentRole: layers.agentRole,
        baseRules: layers.baseRules ?? '',
        projectRules: layers.projectRules ?? '',
        memoryContext: layers.memoryContext ?? '',
        skillContext: layers.skillContext ?? '',
        modeInstruction: layers.modeInstruction ?? '',
        taskPolicy: layers.taskPolicy ?? '',
        toolSummary: entryCount !== undefined && this.config.toolSummaryRenderer
          ? this.config.toolSummaryRenderer(getBaselineToolDefinitions(this.ctx, entryCount))
          : layers.toolSummary ?? '',
        memorySnapshot: layers.memorySnapshot ?? ''
      })
    }
    return this.config.systemPrompt ?? ''
  }

  /** 构造时计算的完整 system prompt（含全部层），供主进程持久化到 session */
  getFrozenSystemPrompt(): string {
    return this.ctx.systemPrompt
  }

  /** 返回当前应使用的工具调用方言 */
  getToolDialect(): ToolDialect {
    return this.ctx.dialect
  }

  /** 返回当前运行模式，供执行期工具披露使用 */
  getMode(): Mode {
    return this.ctx.mode
  }

  /**
   * 计算本轮 prompt 的分项 token 估算并推 context_breakdown 事件。
   * 复用 contextBreakdownCalculator，保证 AgentLoop 内外口径一致。
   */
  private emitContextBreakdown(messageId: string, promptTokensActual: number): void {
    const result = calculateContextBreakdown({
      session: {
        id: this.ctx.sessionId ?? '',
        workspaceRoot: this.ctx.workingDir ?? '',
        mode: this.ctx.mode,
        permissionMode: this.ctx.permissionMode,
        messages: [],
        currentLeafId: null,
        frozenSystemPrompt: this.ctx.systemPrompt,
        schemaVersion: 2,
        kind: 'primary',
        codeIndexEnabled: false,
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      runtimeMessages: this.ctx.messages.filter(m => m.role !== 'system'),
      skills: this.ctx.skillsTokenBudget,
      toolDefinitions: getEffectiveToolDefinitions(this.ctx),
      contextLimit: this.config.contextWindow ?? 200_000
    })
    this.eventBus.emit({
      ...result.payload,
      type: 'context_breakdown',
      budget: this.compactionService.getBudget(),
      messageId,
      promptTokensActual
    })
  }

  restoreBudget(ledger: import('../sessions').CompactionLedger): void { this.compactionService.restoreBudget(ledger) }

  /** 注入自定义 HookManager（测试 / 扩展用） */
  setHookManager(hm: HookManager): void {
    this.hookManager = hm
  }

  /** 获取 HookManager 实例 */
  getHookManager(): HookManager {
    return this.hookManager
  }

  /**
   * 注入历史对话上下文（放在 system prompt 之后）
   * 用于每次 send-message 时从 session 恢复多轮历史
   */
  injectHistory(messages: ChatMessage[]): void {
    this.ctx.messages = [
      ...this.ctx.messages,
      ...messages
    ]
    this.ctx.toolAvailability?.backfillFromMessages(this.ctx.messages)
    // 恢复历史后立即推送一次上下文占用，让 renderer 无需等待下一轮 LLM 调用即可显示
    this.emitContextBreakdown('', 0)
  }

  /**
   * 用账本恢复压缩态运行时上下文。
   * 与 injectHistory 二选一：有可用账本走本方法，否则走 injectHistory。
   */
  restoreCompactedContext(ledger: CompactionLedger, tail: ChatMessage[]): void {
    this.compactionService.restoreCompactedContext(ledger, tail)
    this.ctx.toolAvailability?.backfillFromMessages(this.ctx.messages)
    this.emitContextBreakdown('', 0)
  }

  /** 设置工具注册表 */
  setToolRegistry(registry: ToolRegistry): void {
    this.ctx.toolRegistry = registry
  }

  /**
   * 注入工具分组可用性 Owner。
   * enabled=false 时投影隐藏 load_tools、其余全量可见；enabled=true 时按组过滤。
   */
  requireToolsForTurn(names: readonly string[]): void {
    const availability = this.ctx.toolAvailability
    if (availability?.getEconomyMode() === 'on') availability.setRequiredToolNames(names)
  }

  setToolAvailability(availability: import('../tools/availability').ToolAvailability | null): void {
    this.ctx.toolAvailability = availability
  }

  /**
   * 注入工具呈现模式（进程级实验配置）：direct 直调 / code-readonly 沙箱 SDK。
   * 只影响调用形式投影，能力边界仍由 mode 与 availability 决定。
   */
  setToolPresentation(presentation: import('../code-mode').ToolPresentationMode): void {
    this.ctx.toolPresentation = presentation
  }

  /** 设置本轮实际暴露给模型、缓存诊断和上下文拆分的工具定义来源。 */
  setEffectiveToolDefinitionsProvider(provider: (() => ToolDefinition[]) | null): void {
    this.ctx.effectiveToolDefinitions = provider
  }

  /** 外部触发 epoch 切换（例如工具集或运行阶段发生变化） */
  bumpCacheEpoch(reason: import('../model/cacheDiagnostics').EpochReason): void {
    this.cacheDiagnostics.bumpEpoch(reason)
  }

  getCacheDiagnosticObservation(): import('../model/cacheDiagnostics').CacheDiagnosticObservation {
    return this.cacheDiagnostics.getObservation()
  }

  /** 导出缓存诊断状态（供跨回合持久化） */
  getDiagnosticPersistState(): import('../model/cacheDiagnostics').DiagnosticPersistState {
    return this.cacheDiagnostics.getPersistState()
  }

  /** 从持久化状态恢复缓存诊断（loop 重建后调用） */
  restoreDiagnosticPersistState(state: import('../model/cacheDiagnostics').DiagnosticPersistState): void {
    this.cacheDiagnostics.restoreFromState(state)
  }

  /** 设置诊断状态持久化回调（每次快照更新后触发） */
  setDiagnosticPersistCallback(cb: ((state: import('../model/cacheDiagnostics').DiagnosticPersistState) => void) | null): void {
    this.cacheDiagnostics.setPersistCallback(cb)
  }

  setModeInstructionProvider(provider: (() => string) | null): void {
    this.modeInstructionProvider = provider
  }

  setAssistantCompletionPolicy(policy: AssistantCompletionPolicy | null): void {
    this.assistantCompletionPolicy = policy
  }

  /** 挂载宿主侧工具轮后建议策略（执行于 StopPolicyExtension 之后，kernel 不感知产品语义）。 */
  setPostTurnAdvisoryPolicy(policy: import('./assistantCompletionPolicy').PostTurnAdvisoryPolicy | null): void {
    this.postTurnAdvisoryPolicy = policy
  }

  /** 验收已达成但仍在继续打磨时，复用 askQuestion 通道交由用户裁决；关闭弹窗不替用户结束任务。 */
  async adjudicateAcceptanceClosure(
    roundsSinceReady: number
  ): Promise<import('./assistantCompletionPolicy').ClosureAdjudicationChoice> {
    const handler = this.askQuestionHandler
    if (!handler) return 'deliver'
    const promptSeq = ++this.acceptanceClosurePromptSeq
    const answers = await handler(`acceptance-closure-${this.currentMessageId ?? 'turn'}-${promptSeq}`, [
      {
        question: `核心验收项与验证均已通过，之后又持续执行了 ${roundsSinceReady} 轮工具调用。要怎么继续？`,
        header: '收口确认',
        options: [
          { label: '先交付结果', description: '停止继续打磨，直接总结当前成果与可选下一步', recommended: true },
          { label: '继续打磨，本轮不再提醒', description: '允许继续优化，本轮不再打断' }
        ],
        custom: false
      }
    ])
    const selected = answers[0]?.selectedLabels[0]
    if (selected === '先交付结果') return 'deliver'
    if (selected === '继续打磨，本轮不再提醒') return 'silence'
    // 直接关闭弹窗或未明确选择时按不终止处理，与循环检测裁决语义一致
    return 'dismissed'
  }

  /** 挂载任务树请求预算守卫（由宿主在 run 启动时注入，主/子代理共享根任务树额度）。 */
  setRequestBudgetGuard(guard: RunRequestBudgetGuard | null): void {
    this.requestBudgetGuard = guard
    this.streamProcessor?.setRequestBudgetGuard(guard)
  }

  /** 设置工作区路径（工具执行时的边界目录） */
  setWorkingDir(dir: string): void {
    this.ctx.workingDir = dir
    // 无须显式重置 session context：getSessionContextPrefix 扫描 context 时会
    // 发现旧锚点的 Working directory ≠ 新 dir，自动触发重新拼接。
  }

  /** 单 run 执行同时拥有自身资源；delegated execution 必须显式传入 root Owner。 */
  setRunRef(runId: string): void {
    this.setExecutionIdentity({ runId, resourceOwnerRunId: runId })
  }

  setExecutionIdentity(identity: ExecutionIdentity): void {
    this.ctx.runId = identity.runId
    this.ctx.resourceOwnerRunId = identity.resourceOwnerRunId
    this.ctx.treeRootRunId = identity.treeRootRunId
    this.ctx.writeScope = identity.writeScope
  }

  /** 绑定工作区根（与 workingDir 同义，专门给写者租约按工作区分桶）。 */
  setWorkspaceRoot(root: string): void {
    this.ctx.workspaceRoot = root
  }

  /**
   * 设置 bash 工具的执行环境（可选）。
   *
   * - shellPath：覆盖默认 Shell 发现
   * - binDirs：注入到 PATH 前面的目录列表
   *
   * 透传给 ToolContext，由 bash 工具读取。
   * 同时清空 bashTool.description 的懒缓存，让新 shellPath 生效。
   */
  setBashEnvironment(env: { shellPath?: string; binDirs?: string[] } = {}): void {
    this.ctx.shellPath = env.shellPath
    this.ctx.binDirs = env.binDirs ?? []
    if (env.shellPath) {
      // 动态 import 避免循环依赖（agent → tools → shellConfig 不会反向）
      import('../tools/bash').then((mod) => mod.invalidateBashDescriptionCache?.())
    }
  }

  /** 设置运行模式 */
  setMode(mode: Mode): void {
    this.ctx.mode = mode
  }

  /** 设置 checkpoint 管理器 */
  setCheckpointManager(manager: CheckpointManager): void {
    this.checkpointManager = manager
  }

  /**
   * 叠加在基础 PermissionManager 之前的运行时权限策略。
   * 用于阶段工作流等更窄的能力边界；拒绝项不会再弹基础权限确认。
   */
  setToolAuthorizationPolicy(policy: ToolAuthorizationPolicy | null): void {
    this.permissionCoordinator.setToolAuthorizationPolicy(policy)
  }

  /** 订阅工具获用户批准的回调（例如 MCP 定义哈希审批锚定）。 */
  onToolApproved(listener: (toolName: string) => void): () => void {
    return this.permissionCoordinator.onToolApproved(listener)
  }

  /** 发起显式交互式二次确认（绕过自动 allow，复用唯一权限交互通道）。 */
  async requestExplicitToolApproval(input: {
    toolName: string
    args: Record<string, unknown>
    messageId?: string
    toolCallId?: string
    riskLevel?: 'low' | 'high'
    reason: string
  }): Promise<boolean> {
    const result = await this.permissionCoordinator.requestExplicitApproval({
      toolName: input.toolName,
      args: input.args,
      messageId: input.messageId ?? this.currentMessageId ?? '',
      toolCallId: input.toolCallId,
      riskLevel: input.riskLevel ?? 'high',
      reason: input.reason
    })
    return result.allowed
  }

  /**
   * 设置会话上下文：把 SessionStore 与当前 sessionId 注入 AgentLoop，
   * 工具执行时由 toolBatchExecutor 透传到 ToolContext。
   * todo_write 等需要写会话元数据的工具会用到；其他工具不受影响。
   */
  setSessionContext(sessionStore: SessionStore, sessionId: string, historyProjection: import('../sessions').BuildConversationContextOptions = {}, readActiveTurnDraft?: import('../sessions').ReadActiveTurnDraft): void {
    this.ctx.sessionStore = sessionStore
    this.readActiveTurnDraft = readActiveTurnDraft
    this.compactionService.setHistoryProjection(historyProjection, readActiveTurnDraft)
    this.setSessionId(sessionId)
  }

  /** 设置当前运行的会话命名空间；不要求装配 SessionStore。 */
  setSessionId(sessionId: string): void {
    this.ctx.sessionId = sessionId
    this.syncSkillPathGrants()
  }

  setToolDeliveryPersistence(persist: (target: ToolDeliveryTarget) => boolean): void {
    this.persistToolDelivery = persist
  }

  /** 注入会话级 artifact 存储，供 bash / grep / read 大输出落盘 */
  setArtifactStore(store: ArtifactStore): void {
    this.ctx.artifactStore = store
  }

  /** 动态调整最大工具调用轮数；null 表示不限制 */
  setMaxToolRounds(n: number | null): void {
    this.maxToolRounds = n
  }


  /**
   * 注册一个 skill 目录为额外可读根（skill inject / fork / invoke_skill 工具触发时调用）。
   * 空串 / 空白忽略；幂等（Set）。
   * 新登记时回调 onSkillRootAdded，供宿主写入 session.grantedSkillRoots。
   */
  addSkillRoot(dir: string): void {
    const trimmed = dir.trim()
    if (!trimmed) return
    if (this.skillRoots.has(trimmed)) return
    this.skillRoots.add(trimmed)
    this.syncSkillPathGrants()
    this.onSkillRootAdded?.(trimmed)
  }

  /** 批量恢复会话级已授权 skill 根（不触发持久化回调，避免写放大） */
  restoreSkillRoots(dirs: string[] | undefined | null): void {
    if (!dirs || dirs.length === 0) return
    for (const dir of dirs) {
      const trimmed = dir.trim()
      if (trimmed) this.skillRoots.add(trimmed)
    }
    this.syncSkillPathGrants()
  }

  /** 当前已登记的 skill 可读根（只读快照） */
  getSkillRoots(): string[] {
    return [...this.skillRoots]
  }

  private syncSkillPathGrants(): void {
    const sessionId = this.ctx.sessionId
    if (!sessionId) return
    replaceSkillPathGrants(sessionId, [...this.skillRoots])
  }

  /**
   * 新 skill 根登记时的持久化钩子（如写入 SessionStore.grantedSkillRoots）。
   * restoreSkillRoots 不会触发此回调。
   */
  setOnSkillRootAdded(cb: ((dir: string) => void) | null): void {
    this.onSkillRootAdded = cb
  }

  /** 装配产品分派器（执行器由宿主注入） */
  setTurnDispatcher(dispatcher: TurnDispatcher): void {
    this.turnDispatcher = dispatcher
  }

  async compactNow(abortSignal?: AbortSignal, focus?: string) {
    const result = await this.compactionService.runManualCompaction(
      createSummaryProjection({
        context: this.ctx,
        policy: () => this.currentRequestProjectionPolicy()
      }),
      abortSignal ?? this.abortController?.signal,
      focus
    )
    if (result.status === 'compacted') {
      this.emitContextBreakdown('', 0)
      return { ...result, suppressTextReply: Boolean(this.currentMessageId) }
    }
    return result
  }

  /**
   * 注入主 readState（由 agentHandler 调用，跨 SEND_MESSAGE 复用）。
   * 不调用时使用 loop 自带的独立实例（用于 sub agent 隔离测试）。
   */
  setReadState(rs: ReadState): void {
    this.ctx.readState = rs
  }

  /**
   * 注入 askQuestion 阻塞回调（由 agentHandler 调用）。
   * 不调用时 askQuestion 工具降级为 no-op，主要用于子 agent / 测试场景。
   */
  setAskQuestionHandler(
    handler: (requestId: string, questions: AskQuestionItem[]) => Promise<AskQuestionAnswer[]>
  ): void {
    this.askQuestionHandler = handler
  }

  /**
   * 循环检测请用户裁决：复用 askQuestion 通道，用户没选就按停止处理。
   * 等待答案期间本轮挂起，不算失败。
   */
  private async adjudicateNoProgress(
    request: Parameters<NoProgressAdjudicator>[0]
  ): Promise<NoProgressChoice> {
    const handler = this.askQuestionHandler
    if (!handler) return 'stop'
    const subject = request.kind === 'repeated_call'
      ? `「${request.toolName ?? '当前工具'}」被反复重复调用`
      : `连续 ${NO_PROGRESS_ROUND_LIMIT} 轮没有新的进展`
    const answers = await handler(`no-progress-${this.currentMessageId ?? 'turn'}-${request.rounds}`, [
      {
        question: `${subject}。要怎么继续？`,
        header: '循环检测',
        options: [
          { label: '换个思路继续', description: '让模型换一种做法再试', recommended: true },
          { label: '继续，本轮不再提醒', description: '保持当前做法，本轮不再打断' },
          { label: '停止', description: '结束本轮，保留已有进展' }
        ],
        custom: false
      }
    ])
    const selected = answers[0]?.selectedLabels[0]
    if (selected === '继续，本轮不再提醒') return 'silence'
    if (selected === '停止') return 'stop'
    // 关闭 / 自定义回答都按换思路继续处理，不擅自替用户结束任务
    return 'redirect'
  }

  setPlanReviewHandler(handler: NonNullable<ToolContext['requestPlanReview']>): void {
    this.planReviewHandler = handler
  }

  setSwitchModeHandler(handler: NonNullable<ToolContext['switchMode']>): void {
    this.switchModeHandler = handler
  }

  setActivePlanPath(path: string | undefined): void {
    this.activePlanPath = path
  }

  private getCurrentModeInstruction(): string {
    if (this.modeInstructionProvider) return this.modeInstructionProvider()
    // 非开发模式的指令由宿主 Binding 注入；这里只拦截绕过 Binding 直接构造 AgentLoop 的装配错误
    const mode = this.ctx.mode
    if (!isDevelopmentMode(mode)) {
      throw new Error(`会话模式 ${mode} 需要宿主注入每轮指令`)
    }
    const hasReadableActivePlan =
      !!this.ctx.workingDir &&
      isReadablePlanInWorkspace(this.ctx.workingDir, this.activePlanPath)
    return getModeInstruction(mode, {
      ...(hasReadableActivePlan ? { activePlanPath: this.activePlanPath } : {})
    })
  }

  /**
   * 注入执行 generation fencing（由 agentHandler 在 bindExecutionGeneration 后调用）。
   * 不注入时工具/checkpoint 仅依赖 abortSignal（单测 / 子 agent 场景）。
   */
  setExecutionFence(assertCurrent: () => boolean): void {
    this.assertExecutionCurrent = assertCurrent
  }

  /** 获取当前 readState（供 toolBatchExecutor 注入到 ToolContext） */
  getReadState(): ReadState {
    return this.ctx.readState
  }

  /** 获取当前状态 */
  getState(): AgentState {
    return this.state
  }

  hasPendingIdleCompaction(): boolean {
    return this.compactionService.hasPendingIdleWork()
  }

  /** 获取事件总线实例 */
  getEventBus(): EventBus {
    return this.eventBus
  }

  /** 获取当前对话上下文的快照 */
  getContext(): ChatMessage[] {
    return [...this.ctx.messages]
  }

  /**
   * 发送用户消息并启动循环。
   * 发射 message_start → (流式 text_delta / tool_call / tool_result) → 终态事件。
   * route 由调用方在 startRun 前通过 resolveAgentTurnRoute 解析，本方法不再自行解析。
   *
   * 终态契约：轮次一旦开始，所有成功 / 取消 / 失败路径都经 finalizeTurn 统一收尾，
   * resolve 为结构化 AgentTurnOutcome；仅轮次副作用前的装配校验失败会 reject。
   */
  async sendMessage(
    content: string | ContentBlock[],
    route: AgentTurnRoute,
    options?: { userMessageId?: string; recordDeliveredInput?: boolean; continueFromHistory?: true }
  ): Promise<AgentTurnOutcome> {
    if (this.state === 'running') {
      const busy = '当前正在执行中，请先取消'
      this.eventBus.emit({ type: 'error', messageId: '', error: busy })
      return { status: 'failed', error: new Error(busy) }
    }

    // 执行能力校验：必须在任何轮次副作用（state/checkpoint/message_start/hook）之前。
    // 非 agent route 缺少对应执行器时 fail closed，避免留下半开生命周期。
    this.assertRouteExecutable(route)

    // active turn 开始前先让旧 idle generation 失效；idle controller 与本轮 controller 独立。
    this.compactionService.cancelIdle()

    const messageId = randomUUID()
    this.currentMessageId = messageId
    this.state = 'running'
    this.cancelled = false
    this.abortController = new AbortController()
    this.stopPolicy.clear()
    // 重试/降级/溢出压缩的单轮态由 StreamProcessor 自持，每条新消息开始时重置。
    // retry 重跑本轮时不重置——重试计数跨 retry 累积。
    this.getStreamProcessor().resetRetryState()
    // 每条新消息开始时重置回主模型（降级不影响下一轮）
    this.modelPool.resetToPrimary()

    // 显式记录 checkpoint 事务是否已开始：begin 前失败的轮次不得调用 endMessage
    let checkpointBegun = false
    let outcome: AgentTurnOutcome

    try {
      // 开启 checkpoint 事务边界（generation 失效时拒绝，避免假终止后仍建快照）
      if (this.assertExecutionCurrent && !this.assertExecutionCurrent()) {
        throw new Error('checkpoint 被拒绝：执行 generation 已失效')
      }
      this.checkpointManager?.beginMessage(messageId)
      checkpointBegun = true

      this.eventBus.emit({ type: 'message_start', messageId })
      if (route.kind === 'skill_fork' && options?.userMessageId) {
        this.eventBus.emit({
          type: 'user_delivery', messageId,
          facts: { userMessageId: options.userMessageId, sessionPrefix: null, modeInstruction: '' }
        })
      }

      if (this.cancelled) {
        outcome = { status: 'cancelled' }
      } else {
        outcome = await this.runTurn(content, route, messageId, options?.userMessageId, options?.recordDeliveredInput === true, options?.continueFromHistory === true)
      }
    } catch (err) {
      if (this.cancelled) {
        // 取消引发的执行中断（abort 拒绝等）按取消收尾，不伪装成失败
        outcome = { status: 'cancelled' }
      } else {
        const error = err instanceof Error ? err : new Error(String(err))
        // 模型终态错误的 onError 已在 StreamProcessor / runAgentLoop 内触发；
        // 此处只覆盖分派执行器、hook、checkpoint begin 等抛出路径。
        await this.notifyErrorHook(messageId, error.message)
        outcome = { status: 'failed', error }
      }
    }

    return this.finalizeTurn(messageId, outcome, checkpointBegun)
  }

  /**
   * 执行一轮消息的产品路径：按已解析 route 分派到 Fork 执行器，
   * 或准备上下文进入 Agent kernel。只返回轮次结果，不做任何终态收尾——
   * checkpoint、终态事件、state 与 idle timer 统一由 finalizeTurn 处理。
   */
  private async runTurn(
    content: string | ContentBlock[],
    route: AgentTurnRoute,
    messageId: string,
    userMessageId?: string,
    recordDeliveredInput = false,
    continueFromHistory = false
  ): Promise<AgentTurnOutcome> {
    let userText = typeof content === 'string'
      ? content
      : extractTextFromContent(content)

    const modeInstruction = this.getCurrentModeInstruction()

    // 已有有效锚点时不重复注入；当时的片段随完成消息事实保存，用户原文保持独立。
    const sessionPrefix = this.getSessionContextPrefix()
    await this.hookManager.trigger({ event: 'onMessageStart', messageId, text: userText })

    const deliverUser = (deliveredText: string, assistantPrelude?: string): void => {
      const facts: UserDeliveryFacts = {
        userMessageId: userMessageId ?? '', sessionPrefix, modeInstruction,
        ...(assistantPrelude !== undefined ? {
          skillInput: { assistantPrelude, userContent: deliveredText }
        } : {}),
        // 恢复时重放本轮实际输入，而不是重新解析落盘的 slash 原文。
        ...(recordDeliveredInput ? { deliveredInput: deliveredText } : {})
      }
      if (userMessageId) {
        this.eventBus.emit({ type: 'user_delivery', messageId, facts })
      }
      this.ctx.messages.push(...projectUserMessages(content, userMessageId, facts))
    }

    // 手动压缩必须把已持久化的当前叶子纳入同一份运行时上下文。
    if (route.kind === 'compact') {
      deliverUser(userText)
      this.compactionService.updateTokenEstimate()
    }

    // 产品分派下沉到 TurnDispatcher（路由在 startRun 前由 resolveAgentTurnRoute 确定）。
    // dispatcher 只返回数据；上下文写入、事件与终态仍由本类持有。
    const dispatched = await this.turnDispatcher.dispatch(content, route, {
      messageId,
      abortSignal: this.abortController?.signal,
      fork: {
        workingDir: this.ctx.workingDir ?? process.cwd(),
        workspacePath: this.ctx.workingDir ?? undefined
      }
    })

    if (dispatched.kind === 'handled') {
      // 执行器已完成产品路径：摘要写入上下文，仅未由结构化块替代时再推文本流
      this.ctx.messages.push({ role: 'assistant', content: dispatched.assistantSummary })
      if (!dispatched.suppressTextReply) {
        this.eventBus.emit({ type: 'text_delta', messageId, delta: dispatched.assistantSummary })
      }
      if (this.cancelled) return { status: 'cancelled' }
      if (dispatched.outcome.status === 'failed') await this.notifyErrorHook(messageId, dispatched.outcome.error.message)
      return dispatched.outcome
    }

    // continue：按规范化输入准备上下文，然后进入 runAgentLoop
    if (dispatched.grantedSkillRoot) {
      // slash / 自动路由 inject：把该 skill 目录登记为额外只读根
      this.addSkillRoot(dispatched.grantedSkillRoot)
    }
    userText = dispatched.userText
    if (!continueFromHistory) deliverUser(userText, dispatched.assistantPrelude)

    // 此处只估算，不抛硬预算：阈值压缩在 runAgentLoop 内先于模型调用执行。
    // 硬上限在压缩之后、发模型之前套用（见 runAgentLoop），避免大历史无法进入压缩。
    this.compactionService.updateTokenEstimate()

    // AgentLoop 装配 kernel 依赖，并在 kernel 返回后统一处理终态。
    const executeBatch = async (toolCalls: ChatToolCall[], mid: string) => {
      const result = await executeToolBatch({
        toolCalls,
        messageId: mid,
        toolRegistry: this.ctx.toolRegistry,
        workingDir: this.ctx.workingDir ?? process.cwd(),
        runId: this.ctx.runId ?? undefined,
        resourceOwnerRunId: this.ctx.resourceOwnerRunId ?? undefined,
        treeRootRunId: this.ctx.treeRootRunId,
        writeScope: this.ctx.writeScope,
        workspaceRoot: this.ctx.workspaceRoot ?? undefined,
        mode: this.ctx.mode,
        shellPath: this.ctx.shellPath,
        binDirs: this.ctx.binDirs,
        supportsVision: this.config.supportsVision ?? true,
        checkpointManager: this.checkpointManager,
        abortSignal: this.abortController?.signal,
        checkPermission: (toolName, args, msgId, toolCallId) =>
          this.permissionCoordinator.checkPermission(toolName, args, msgId, toolCallId),
        checkBatchPermission: (items, msgId) =>
          this.permissionCoordinator.checkBatchPermission(items, msgId),
        emit: (event) => this.eventBus.emit(event),
        applyTruncation: (output, maxSize, meta) => this.applyTruncation(output, maxSize, meta),
        maxParallelToolCalls: this.config.maxParallelToolCalls ?? 4,
        toolExecution: this.config.toolExecution ?? 'parallel',
        sessionStore: this.ctx.sessionStore,
        sessionId: this.ctx.sessionId,
        readActiveTurnDraft: this.readActiveTurnDraft,
        modelClient: this.modelPool,
        resolveTool: (name) => this.ctx.toolRegistry?.getTool(name),
        contextWindow: this.config.contextWindow,
        eventBus: this.eventBus,
        hookManager: this.hookManager,
        isToolAvailable: (name) =>
          this.ctx.toolAvailability ? this.ctx.toolAvailability.isToolAvailable(name) : true,
        isToolPresented: (name) =>
          isToolDirectlyPresented(this.ctx.toolPresentation, name),
        readState: this.ctx.readState,
        artifactStore: this.ctx.artifactStore,
        askQuestion: this.askQuestionHandler,
        requestPlanReview: this.planReviewHandler,
        switchMode: this.switchModeHandler,
        allowNestedToolDispatch: true,
        ...(this.assertExecutionCurrent
          ? { assertExecutionCurrent: this.assertExecutionCurrent }
          : {})
      })
      return result
    }

    const loopConfig: LoopConfig = {
      maxToolRounds: this.maxToolRounds,
      toolExecution: this.config.toolExecution ?? 'parallel',
      maxParallelToolCalls: this.config.maxParallelToolCalls ?? 4,
      supportsVision: this.config.supportsVision ?? true,
      shouldStopAfterTurn: async (args) => {
        const stopDecision = await this.stopPolicy.shouldStopAfterTurn(args)
        if (stopDecision) return stopDecision
        return (await this.postTurnAdvisoryPolicy?.(args)) ?? undefined
      },
      ...(this.assistantCompletionPolicy
        ? { assistantCompletionPolicy: this.assistantCompletionPolicy }
        : {}),
      getModeTransitionInstruction: () => this.getCurrentModeInstruction(),
      runOverflowCompaction: (mode, projection) =>
        this.compactionService.runOverflowCompaction(mode, projection, this.abortController?.signal),
      resolveRequestProjectionPolicy: () => this.currentRequestProjectionPolicy(),
    }

    // 模型终态错误只在此记录；错误事件与全部收尾由 finalizeTurn 统一执行，
    // 保证 checkpoint 在错误路径同样被关闭、终态事件恰好一个。
    let terminalError: string | null = null

    const endResult: LoopEndResult = await runAgentLoop({
      messageId,
      userText,
      context: this.ctx,
      config: loopConfig,
      streamProcessor: this.getStreamProcessor(),
      hookManager: this.hookManager,
      emit: (event) => this.eventBus.emit(event),
      emitContextBreakdown: (mid, promptTokens) => this.emitContextBreakdown(mid, promptTokens),
      signal: () => this.cancelled || (this.assertExecutionCurrent?.() === false),
      abortSignal: () => this.abortController?.signal,
      executeBatch,
      onToolResultCommitted: this.config.onToolResultCommitted,
      persistToolDelivery: this.persistToolDelivery,
      receiveRuntimeInputs: this.config.receiveRuntimeInputs,
      prepareMainRequest: async (messages, tools, projection, options) => {
        try {
          return await this.compactionService.prepareMainRequest(
            messages,
            tools,
            projection,
            this.abortController?.signal,
            options
          )
        } finally {
          this.emitContextBreakdown(messageId, 0)
        }
      },
      observeMainRequest: (inputTokens, request, source, revision) => {
        if (this.compactionService.observeMainRequest(inputTokens, request, source, revision)) {
          this.emitContextBreakdown(messageId, inputTokens)
        }
      },
      updateTokenEstimate: () => this.compactionService.updateTokenEstimate(),
      sleep: (ms: number) => this.sleep(ms),
      onTerminalError: (error) => {
        terminalError = error
      }
    })

    if (endResult.ended === 'error') {
      // onError hook 已在 StreamProcessor / runAgentLoop 内触发，此处不再重复
      return { status: 'failed', error: new Error(terminalError ?? '模型调用失败') }
    }

    // cancelled 标志由 runAgentLoop 在 StreamProcessor cancelled /
    // executeBatch abort 时通过 endResult.cancelled=true 透传。
    if (endResult.cancelled) {
      this.cancelled = true
    }

    return this.settledTurnOutcome(endResult)
  }

  /**
   * 正常返回路径的轮次结果：取消标志已置位时收敛为 cancelled；
   * kernel 报告停止原因（熔断 / 轮数耗尽 / 空参护栏）时收敛为 incomplete——
   * 轮次确实结束，仍发 message_end，只是不声称任务完成。
   */
  private settledTurnOutcome(endResult?: LoopEndResult): AgentTurnOutcome {
    if (this.cancelled) return { status: 'cancelled' }
    if (endResult?.stopReason) {
      return { status: 'incomplete', reason: endResult.stopReason }
    }
    return { status: 'completed' }
  }

  /** best-effort 触发 onError hook：hook 自身异常只记录，不得阻断终态收尾或覆盖原始错误 */
  private async notifyErrorHook(messageId: string, error: string): Promise<void> {
    try {
      await this.hookManager.trigger({ event: 'onError', messageId, error })
    } catch (hookErr) {
      console.error('[AgentLoop] onError hook 异常（已忽略，保留原始错误）:', hookErr)
    }
  }

  /**
   * 校验已解析 route 是否具备执行能力（委托 TurnDispatcher 的能力断言）。
   * 不产生副作用，可在轮次副作用前安全调用。
   */
  private assertRouteExecutable(route: AgentTurnRoute): void {
    this.turnDispatcher.assertRouteExecutable(route)
  }

  /**
   * 唯一的轮次终态收尾。所有开始过的轮次（成功 / 取消 / 失败）都必须经过这里：
   * - 只关闭确已开始的 checkpoint 事务；endMessage 失败不得阻断其余清理——
   *   成功轮次遇到关闭失败按 failed 收尾（forward 快照缺失会破坏分支重放），
   *   已失败轮次只记录次生错误，不覆盖原始错误；
   * - 清空本轮引用（currentMessageId / abortController）并收敛 state；
   * - 发出恰好一个持久化终态事件：failed → error，其余 → message_end，
   *   error 之后不得再补发 message_end；
   * - 只在 completed / incomplete 时启动空闲压缩计时器：cancel 通常意味着模型走偏，
   *   failed 的上下文已损坏，两者后台压缩都只会烧 token 或在用户不知情时改写历史。
   */
  private finalizeTurn(
    messageId: string,
    outcome: AgentTurnOutcome,
    checkpointBegun: boolean
  ): AgentTurnOutcome {
    if (checkpointBegun) {
      try {
        this.checkpointManager?.endMessage()
      } catch (err) {
        const endError = err instanceof Error ? err : new Error(String(err))
        if (outcome.status === 'failed') {
          console.error('[AgentLoop] checkpoint 收尾次生错误（保留原始错误）:', endError)
        } else {
          outcome = { status: 'failed', error: endError }
        }
      }
    }

    // onCancel 由 RunCoordinator.commitTerminal 统一触发（exactly-once）；
    // 此处不再重复 hook，避免 cancel() + 终态收尾双触发。
    this.modelPool.releasePendingProbes()
    this.currentMessageId = null
    this.abortController = null

    if (outcome.status === 'failed') {
      this.state = 'error'
    } else if (this.state === 'running') {
      this.state = 'idle'
    }

    if (outcome.status === 'failed') {
      // 发原始文本（可含 ModelFailure:<kind>: / ContextBudgetExceeded: 前缀）；
      // 翻译统一发生在展示边界（renderer 与主进程落盘共用 formatTerminalErrorMessage），
      // 在这里预翻译会让前缀到不了动作解析。
      this.eventBus.emit({
        type: 'error',
        messageId,
        error: outcome.error.message
      })
    } else {
      // incomplete 与 completed 一样发 message_end 且不带 interrupted：
      // 轮次确实结束了，只是任务未被声称完成。
      this.eventBus.emit({
        type: 'message_end',
        messageId,
        ...(outcome.status === 'cancelled' || outcome.status === 'interrupted' ? { interrupted: true } : {})
      })
    }

    // incomplete 轮次只是被停止策略截断，用户大概率会继续对话，
    // 与 completed 同样调度空闲压缩；cancelled / failed 不调度。
    if (outcome.status === 'completed' || outcome.status === 'incomplete') {
      this.compactionService.scheduleIdle()
    } else {
      this.compactionService.cancelIdle()
    }

    return outcome
  }

  /** 统一的工具输出兜底截断：遵守字节、行数与单行长度上限，命令/失败输出优先保留尾部。 */
  private applyTruncation(
    output: string,
    maxSize: number,
    meta?: { toolName?: string; preserveTail?: boolean }
  ): string {
    return truncateInlineToolOutput(output, {
      maxBytes: maxSize,
      toolName: meta?.toolName,
      preserveTail: meta?.preserveTail
    })
  }

  /** 异步 sleep（恢复重试用） */
  private sleep(ms: number): Promise<void> {
    const signal = this.abortController?.signal
    if (signal?.aborted) return Promise.resolve()
    return new Promise(resolve => {
      const finish = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, ms)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  /** 取消当前执行 */
  cancel(): void {
    if (this.state === 'running') {
      this.cancelled = true
      this.state = 'cancelled'
      this.abortController?.abort()
      // onCancel 改由 RunCoordinator 在 commitTerminal 时 exactly-once 触发；
      // 此处不再直接 hook，避免与 finishMessageRound 双触发。
      // 中止所有等待中的权限请求（PermissionAbortedError 语义，不生成权限拒绝 tool_result）
      this.permissionCoordinator.abortPending()
    }
  }

  /**
   * 彻底释放 AgentLoop 持有的所有资源。
   *
   * 与 cancel() 的区别：cancel() 只在 state==='running' 时生效，
   * 而 dispose() 在 idle 状态下也要清理后台压缩（否则 266 秒后会触发摘要请求，
   * 且 subLoop 对象图无法被 GC）。
   *
   * 调用场景：
   * - 独立装配的子 AgentLoop（subagent / skill / workflow）执行完后释放
   * - 主 turn 的 loop 在 idle 托管期结束后释放（下一 turn 装配 / 会话取消 / 会话删除）
   */
  dispose(): void {
    this.modelPool.releasePendingProbes()
    this.compactionService.dispose()

    // 兜底清理 pending permissions（cancel 在 idle 时跳过这一步）
    this.permissionCoordinator.abortPending()

    // running 状态还需要中止当前请求并更新本地状态。
    if (this.state === 'running') {
      this.cancel()
    }
  }

  /**
   * 批量权限检查入口（稳定代理：规则判定与交互等待由 PermissionCoordinator 持有）
   */
  public async checkBatchPermission(
    items: Array<{ toolCallId: string; toolName: string; args: Record<string, unknown> }>,
    messageId: string
  ): Promise<Map<string, { allowed: boolean; reason: string; aborted?: boolean }>> {
    return this.permissionCoordinator.checkBatchPermission(items, messageId)
  }

  /** 当前 loop 是否拥有指定权限请求的 resolver。 */
  hasPendingPermission(requestId: string): boolean {
    return this.permissionCoordinator.hasPendingPermission(requestId)
  }

  /**
   * 回应权限请求（由 IPC handler 调用）
   * @param requestId 权限请求 ID
   * @param granted 用户是否允许
   */
  respondPermission(requestId: string, granted: boolean): void {
    this.permissionCoordinator.respondPermission(requestId, granted)
  }

  respondPlanReview(requestId: string, resolution: PlanReviewResolution): void {
    this.permissionCoordinator.respondPlanReview(requestId, resolution)
  }

  /** 清空对话上下文 */
  reset(): void {
    this.ctx.messages = this.ctx.systemPrompt
      ? [{ role: 'system', content: this.ctx.systemPrompt }]
      : []
    this.state = 'idle'
    this.cancelled = false
    this.abortController = null
    this.compactionService.reset()
  }

  /**
   * 获取本轮 user 消息应拼接的 session context 前缀文本。
   *
   * 扫描当前 context，判断是否仍存在"与当前工作区/模型/日期完全一致"的 session context 前缀。
   * 只要有一条 user 消息仍保留这段前缀，就认为锚点仍在，无须重注。这统一处理所有生命周期场景：
   * - 同日首轮：context 中无锚点 → 注入
   * - 同日后续轮：锚点仍在 context 中 → 跳过
   * - 跨天 / reset() 后 / 压缩后 / setWorkingDir 后：旧锚点失效 → 重注
   *
   * @returns session context 文本，或 null（锚点仍在，跳过）
   */
  private getSessionContextPrefix(): string | null {
    const workingDir = this.ctx.workingDir ?? process.cwd()
    const model = this.modelPool.getActiveProvider().modelId
    const sessionContext = buildSessionContext({
      workingDir,
      model,
      date: this.getSessionContextDate()
    })

    if (hasValidSessionContextAnchor(this.ctx.messages, sessionContext)) return null

    return sessionContext
  }

  /**
   * 提供 session context 使用的"当前时间"。
   * 抽成独立方法便于测试覆盖（例如跨天重注场景可覆写固定日期）。
   */
  protected getSessionContextDate(date: Date = new Date()): Date {
    return date
  }
}
