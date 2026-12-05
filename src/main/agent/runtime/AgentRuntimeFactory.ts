/**
 * AgentRuntimeFactory — 装配单轮执行所需的模型、工具、权限、prompt、cache、memory、skill 与 AgentLoop。
 * 不创建 run、不写用户消息、不发 terminal。
 */
import { app } from 'electron'
import { join } from 'path'
import {
  AgentLoop,
  EventBus,
  renderModeToolInventory,
  estimateTokens,
  resolveSessionRuleText,
  projectEffectiveToolDefinitions,
  projectBaselineToolDefinitions,
  applyLedgerToolVisibility,
  xmlToolDisclosureCovers,
  getSubAgentSpec,
  listSubAgents,
  composeAssistantCompletionPolicies,
  createAcceptanceClosurePolicy,
  createAssistantCompletionPolicy,
  createInlineUiRepairPolicy,
  createPostWriteVerificationPolicy,
  createPostWriteVerificationTracker,
  normalizeFrozenSystemPrompt
} from '../../../runtime/agent'
import { SystemPromptBuilder } from '../../../runtime/agent/promptBuilder/SystemPromptBuilder'
import { renderCompactedSystem } from '../../../runtime/agent/core/renderHandoffPacket'
import { TurnDispatcher } from '../../../runtime/agent/turn'
import { runSkillFork } from '../../../runtime/skills/runSkillFork'
import { loadLlmRegistry, loadModelConfig } from '../../../runtime/model/config'
import { resolveContextWindow, resolveSupportsVision } from '../../../shared/config/types'
import type { ModelConfig } from '../../../shared/config'
import { preferredToolDialect } from '../../../runtime/model/dialect'
import { resolveCacheProfile } from '../../../runtime/model/cacheProfile'
import type { OpenAICompatibleModelClient } from '../../../runtime/model/OpenAICompatibleModelClient'
import { createModelClient, getProviderCircuitBreaker } from '../../services/createModelClient'
import { ModelClientPool } from '../../../runtime/model/ModelClientPool'
import { ToolRegistry } from '../../../runtime/tools/ToolRegistry'
import { ToolAvailability, resolveToolEconomyMode } from '../../../runtime/tools/availability'
import { getToolGroup, listGroupToolNames } from '../../../runtime/tools/catalog'
import type { ToolDefinition } from '../../../runtime/model/types'
import {
  getProcessToolPresentationMode,
  renderCodeModeSdkSection,
  resolveCodeModeToolBindings
} from '../../../runtime/code-mode'
import type { ReadState } from '../../../runtime/tools/editTool'
import {
  PermissionManager,
  hydrateSessionWhitelistFromSession
} from '../../../runtime/permissions/PermissionManager'
import type { ToolAuthorizationPolicy } from '../../../runtime/permissions/PermissionCoordinator'
import { listPermissionRules } from '../../../runtime/permissions/PermissionService'
import { isWorkspaceTrusted } from '../../../runtime/workspace'
import {
  registerPreparedMcpTools,
  type McpApprovalLedger,
  type PreparedMcpServerTools
} from '../../../runtime/mcp'
import {
  CheckpointManager,
  collectTouchedFilesForSession
} from '../../../runtime/checkpoints'
import type { ModelClient } from '../../../runtime/model/ModelClient'
import {
  getSessionActiveMessages,
  extractTextFromSerializableContent,
  type SessionData,
  type SessionStore
} from '../../../runtime/sessions'
import {
  restoreOrInjectHistory
} from '../../../runtime/sessions/contextSnapshot'
import type { ImageStore } from '../../../runtime/storage/ImageStore'
import { listSessionEvidence } from '../evidence'
import { ArtifactStore } from '../../../runtime/artifacts/ArtifactStore'
import { setPersistentShellEnabled } from '../../../runtime/tools/bash'
import type { NovaSettings } from '../../../runtime/settings/novaSettings'
import { loadNovaSettings } from '../../../runtime/settings/novaSettings'
import {
  MEMORY_POLICY_PROMPT
} from '../../../runtime/memory'
import type { SkillRegistry } from '../../../runtime/skills/SkillRegistry'
import type { RunCoordinator } from '../../../runtime/run/RunCoordinator'
import { ensureSkillRegistryForWorkspace } from '../../services/SkillServiceHost'
import { getMemoryRetrievalService } from '../../services/MemoryServiceHost'
import { isMemoryExcludedSessionState } from '../../../runtime/memory/MemorySessionExclusion'
import { getSessionMemorySnapshotText } from '../../../runtime/sessions/memorySnapshot'
import { getWorkspaceService } from '../../services/WorkspaceService'
import { createAskQuestionHandler, type PendingAskQuestionEntry } from '../interaction/askQuestionWaiters'
import { resolveToDataUrl } from './imageResolve'
import { resolveHistoryProjection } from './historyProjection'
import { createActiveTurnDraftReader } from './activeTurnDraft'
import { persistToolDeliveryFact } from '../events'
import { registerBuiltinTools } from './registerBuiltinTools'
import { resolveSessionAgentBinding } from './sessionAgentBinding/resolveSessionAgentBinding'
import { assertLearningModuleAvailable } from './learningModuleGate'
import { noteLearningCompaction } from '../../learning/LearningUsageDiagnostics'
import { getLearningProgressOrNull } from '../../learning/LearningDbHost'
import { loadDiagnosticState, saveDiagnosticState } from './diagnosticPersistence'
import { isReadablePlanInWorkspace } from '../../../runtime/plans'
import {
  buildSubagentCatalog,
  type SpawnSubagentPort
} from '../../../runtime/subagents'
import type { CodeContextQueryPort } from '../../../runtime/code-graph'
import { writerLeaseRegistry } from '../../../runtime/workspace'
import { getBrowserSessionHost } from '../../browser/hostRef'

export interface AgentRuntimeRunRefs {
  runId: string
  resourceOwnerRunId: string
  executionGeneration: number
}

export interface PreparedAgentRuntime {
  eventBus: EventBus
  permissionManager: PermissionManager
  toolRegistry: ToolRegistry
  agentLoop: AgentLoop
  modelPool: ModelClient | ModelClientPool
  checkpointManager: CheckpointManager
  skillRegistry: SkillRegistry
  artifactStore: ArtifactStore
  contextWindow: number
  supportsVision: boolean
  /** 稳定 system prompt；由 TurnService 决定是否写回 session */
  frozenPrompt: string
  /** 由 TurnService / agentHandler 在 startRun 后填入；runners / askQuestion 读取 */
  runRefs: AgentRuntimeRunRefs
  setAskQuestionHandler: AgentLoop['setAskQuestionHandler']
  /** 工具授权 overlay；学习会话提供策略，开发会话为 null。子代理派生时继承。 */
  toolAuthorizationPolicy: ToolAuthorizationPolicy | null
}

/**
 * 为主 modelClient 构建 ModelClientPool。
 * - 读取磁盘 ModelConfig，若有 fallbacks 则为每个 fallback 创建 client 并组装 pool。
 * - 无 fallbacks 时返回单个 client（AgentLoop 构造函数会自动包装成无 fallback 的 pool）。
 * - fallback client 创建失败（配置非法）时跳过该条，不阻塞主流程。
 */
export function buildModelPoolWithFallbacks(
  primary: ModelClient,
  primaryConfig?: ModelConfig
): ModelClient | ModelClientPool {
  try {
    const cfg = primaryConfig ?? loadModelConfig(app.getPath('userData'))
    if (!cfg || !cfg.fallbacks || cfg.fallbacks.length === 0) {
      return primary
    }

    const fallbackSlots: Array<{ config: typeof cfg; client: OpenAICompatibleModelClient }> = []
    for (const fb of cfg.fallbacks) {
      try {
        if (!fb.baseUrl || !fb.apiKey || !fb.modelId) continue
        const fbClient = createModelClient(fb)
        // 按 fallback 自身 baseUrl/modelId 解析 profile，禁止沿用主模型
        const fbProfile = resolveCacheProfile(fb.baseUrl, fb.modelId, {
          cacheProfile: fb.cacheProfile,
          cacheStrategy: fb.cacheStrategy
        })
        fbClient.setCacheStrategy(fbProfile.marker === 'cache_control' ? 'anthropic' : 'auto')
        fallbackSlots.push({ config: fb, client: fbClient })
      } catch (err) {
        console.error('[AgentRuntimeFactory] 创建 fallback client 失败，已跳过:', err)
      }
    }

    if (fallbackSlots.length === 0) return primary

    return new ModelClientPool({
      primary,
      primaryConfig: cfg,
      fallbacks: fallbackSlots.map((s) => ({ config: s.config, client: s.client })),
      circuitBreaker: getProviderCircuitBreaker()
    })
  } catch (err) {
    console.error('[AgentRuntimeFactory] 构建 fallback pool 失败，回退单 client:', err)
    return primary
  }
}

export interface PrepareAgentRuntimeInput {
  session: SessionData
  ignoreContextSnapshot?: boolean
  sessionStore: SessionStore
  sessionId: string
  projectPath: string
  sessionsDir: string
  novaSettings: NovaSettings
  modelClient: ModelClient
  /** 会话有效模型配置（含 fallback 链）；缺省时回退读全局配置 */
  modelConfig?: ModelConfig
  getImageStore: () => ImageStore
  readState: ReadState
  pendingAskQuestions: Map<string, PendingAskQuestionEntry>
  runCoordinator: RunCoordinator
  /** 由 TurnService 预先 ensure 的 cache routing key；factory 不写 session */
  promptCacheKey?: string
  /** 空闲压缩完全结算后，由 TurnService 回收仍受托管的本轮实例。 */
  onIdleSettled?: () => void
  /** task 工具执行时读取；装配完成后由 TurnService 绑定本 turn 的执行服务。 */
  getSpawnSubagentPort?: () => SpawnSubagentPort | undefined
  /** 只读索引查询端由 Main Host 按 workspace 提供；缺席时工具返回可恢复状态。 */
  getCodeContextQueryPort?: () => CodeContextQueryPort | null
  /** 主进程按工作区预先拉起并发现的 MCP 工具与审批账本（可信且非学习会话生效）。 */
  mcpTools?: {
    readonly servers: readonly PreparedMcpServerTools[]
    readonly approvalLedger: McpApprovalLedger
  }
}

export function prepareAgentRuntime(input: PrepareAgentRuntimeInput): PreparedAgentRuntime {
  const {
    session,
    sessionStore,
    sessionId,
    projectPath,
    sessionsDir,
    novaSettings,
    modelClient,
    modelConfig,
    getImageStore,
    readState,
    pendingAskQuestions,
    runCoordinator,
    promptCacheKey,
    onIdleSettled,
    getSpawnSubagentPort,
    getCodeContextQueryPort,
    mcpTools
  } = input

  const runRefs: AgentRuntimeRunRefs = {
    runId: '',
    resourceOwnerRunId: '',
    executionGeneration: 0
  }

  const artifactStore = new ArtifactStore(sessionsDir)

  const persistedConfig = modelConfig ?? loadModelConfig(app.getPath('userData'))
  const contextWindow = resolveContextWindow(
    persistedConfig?.modelId ?? '',
    persistedConfig?.contextWindow
  )
  const supportsVision = resolveSupportsVision(
    persistedConfig?.modelId ?? '',
    persistedConfig?.supportsVision
  )

  const workspaceTrusted = isWorkspaceTrusted(projectPath)
  const skillRegistry = ensureSkillRegistryForWorkspace(projectPath)

  const projectRules = resolveSessionRuleText(projectPath, session.frozenSystemPrompt, {
    trusted: workspaceTrusted
  })

  // 记忆层为固定 policy 文本：记忆数据变化不改变稳定 system prefix（缓存前缀契约）；
  // 动态记忆通过 memory_search 工具结果进入追加式历史。learn 会话不进入通用记忆体系。
  const memoryContext =
    novaSettings.memoryEnabled && !isMemoryExcludedSessionState(session) ? MEMORY_POLICY_PROMPT : null

  const eventBus = new EventBus()
  const permissionManager = new PermissionManager()
  permissionManager.setRules(listPermissionRules(projectPath))
  hydrateSessionWhitelistFromSession(session)

  const toolRegistry = new ToolRegistry()
  // Tool Economy 三态由内部策略决定（默认 off = 全量工具面，行为与历史一致）；
  // 激活态在注册完成后从会话持久化恢复，缺旧会话则回退消息 marker 回填。
  const toolAvailability = new ToolAvailability()
  toolAvailability.setEconomyMode(resolveToolEconomyMode())
  // 两阶段局部持有：invoke_skill 创建早于 AgentLoop，执行时惰性读取
  let loop: AgentLoop | null = null

  assertLearningModuleAvailable(session.mode)

  registerBuiltinTools(toolRegistry, {
    mode: session.mode,
    skillRegistry,
    getAgentLoop: () => loop,
    getMemoryRetrievalService,
    loadSettings: loadNovaSettings,
    getSpawnSubagentPort,
    getRunCoordinator: () => runCoordinator,
    getSubagentCatalog: () =>
      buildSubagentCatalog(
        listSubAgents(projectPath),
        loadLlmRegistry(app.getPath('userData'))
      ),
    loadSubagentProfile: (profileId, workspaceRoot) =>
      getSubAgentSpec(profileId, workspaceRoot),
    getToolAvailability: () => toolAvailability,
    // 构建产物 out/main/codeModeWorker.js；缺失时 run_code 回退进程内沙箱
    codeModeWorkerPath: join(__dirname, 'codeModeWorker.js'),
    memoryEnabled: novaSettings.memoryEnabled && !isMemoryExcludedSessionState(session),
    codeIndexEnabled: session.codeIndexEnabled === true,
    getCodeContextQueryPort: getCodeContextQueryPort ?? (() => null),
    getBrowserPort: () => getBrowserSessionHost(),
    evidence: {
      getImageStore,
      getReferences: context => context.sessionId
        ? listSessionEvidence(sessionStore, runCoordinator, context.sessionId)
        : []
    },
    saveBrowserCaptureEvidence: async ({ sessionId, mimeType, base64 }) => {
      try {
        if (!sessionStore.loadMetadata(sessionId)) return null
        const saved = getImageStore().save(sessionId, `data:${mimeType};base64,${base64}`)
        return { ...await getImageStore().resolveEvidence(sessionId, saved.url), sourceTool: 'browser_capture', description: '浏览器截图' }
      } catch (error) {
        console.error('[browser_capture] 截图证据落盘失败:', error)
        return null
      }
    },
  })

  const sessionBinding = resolveSessionAgentBinding(session.mode)
  sessionBinding.registerDomainTools(toolRegistry, {
    sessionStore,
    sessionId,
    projectPath
  })

  const mcpRegisteredByName = new Map<string, { workspaceRoot: string; definitionHash: string }>()
  if (mcpTools && mcpTools.servers.length > 0) {
    const mcpRes = registerPreparedMcpTools({
      registry: toolRegistry,
      preparedServers: mcpTools.servers,
      trustedWorkspace: workspaceTrusted,
      mode: session.mode,
      permissionMode: session.permissionMode,
      permissionManager,
      approvalLedger: mcpTools.approvalLedger,
      requestReapproval: async ({ toolName, args, reason, messageId, toolCallId }) => {
        if (!loop) return false
        return loop.requestExplicitToolApproval({
          toolName,
          args,
          reason,
          messageId,
          toolCallId,
          riskLevel: 'high'
        })
      }
    })
    for (const tool of mcpRes.registered) {
      const server = mcpTools.servers.find(s => s.client.serverId === tool.serverId)
      if (server) {
        mcpRegisteredByName.set(tool.qualifiedName, {
          workspaceRoot: server.client.workspaceRoot,
          definitionHash: tool.definitionHash
        })
      }
    }
  }

  const promptProfile = sessionBinding.buildPromptProfile({
    sessionStore,
    sessionId,
    projectPath,
    listSkillsForContext: profile => skillRegistry.listForContext(profile)
  })
  /** 技能正文独立 token 估算(传入 AgentLoop,作为"技能"分项桶) */
  const skillsTokenEstimate = estimateTokens(promptProfile.skillContext)

  toolAvailability.bindRegisteredToolNames(
    toolRegistry.getToolDefinitions().map(def => def.name)
  )
  let availabilityOrderMigrated = false
  if (session.toolAvailability !== undefined) {
    const restored = toolAvailability.restoreFromSessionState(
      session.toolAvailability,
      session.messages
    )
    if (restored.usable) {
      availabilityOrderMigrated =
        session.toolAvailability.version === 1 && restored.restoredGroups.length > 0
      if (restored.restoredGroups.length > 0 && toolAvailability.getEconomyMode() !== 'off') {
        console.log(
          `[tool-economy] session-restore groups=${restored.restoredGroups.join(',')} mode=${toolAvailability.getEconomyMode()}`
        )
      }
      const persistable = toolAvailability.getPersistableState()
      const persistedVersion = session.toolAvailability.version
      if (persistedVersion === 1) {
        sessionStore.updateToolAvailability(sessionId, persistable)
      }
    } else {
      toolAvailability.backfillFromMessages(session.messages)
      sessionStore.updateToolAvailability(sessionId, toolAvailability.getPersistableState())
    }
  } else {
    const { restoredGroups } = toolAvailability.backfillFromMessages(session.messages)
    if (restoredGroups.length > 0) {
      sessionStore.updateToolAvailability(sessionId, toolAvailability.getPersistableState())
    }
  }
  toolAvailability.setPersistCallback(state => {
    sessionStore.updateToolAvailability(sessionId, state)
  })

  const modelPool = buildModelPoolWithFallbacks(modelClient, persistedConfig ?? undefined)
  const activeProvider =
    modelPool instanceof ModelClientPool
      ? modelPool.getActiveProvider()
      : {
          modelId: persistedConfig?.modelId ?? '',
          baseUrl: persistedConfig?.baseUrl ?? '',
          toolDialect: persistedConfig?.toolDialect
        }
  const toolDialect = preferredToolDialect(
    activeProvider.modelId,
    activeProvider.baseUrl,
    persistedConfig?.toolDialect ?? activeProvider.toolDialect
  )
  // 呈现模式进程级一次解析（会话内稳定）：code-readonly 时只读探索工具改由 SDK 暴露
  const toolPresentation = getProcessToolPresentationMode()
  const contextSnapshot = input.ignoreContextSnapshot ? null : sessionStore.loadContextSnapshot(sessionId)
  const ledgerEntryCount = contextSnapshot?.entries.length ?? 0
  const baselineToolDefinitions = applyLedgerToolVisibility(
    projectBaselineToolDefinitions(
      session.mode,
      toolRegistry.getToolDefinitions(),
      toolAvailability,
      toolPresentation
    ),
    ledgerEntryCount
  )
  const effectiveToolDefinitions = applyLedgerToolVisibility(
    projectEffectiveToolDefinitions(
      session.mode,
      toolRegistry.getToolDefinitions(),
      toolAvailability,
      toolPresentation
    ),
    ledgerEntryCount
  )
  let sdkSection = ''
  if (toolPresentation === 'code-readonly') {
    const sandboxToolNames = new Set(resolveCodeModeToolBindings(session.mode, new Set(toolAvailability.getActiveToolNames())))
    const sandboxToolDefinitions = projectEffectiveToolDefinitions(
      session.mode,
      toolRegistry.getToolDefinitions(),
      toolAvailability
    )
      .filter(def => sandboxToolNames.has(def.name))
      .map(def => ({
        ...def,
        codeModeResultSchema: toolRegistry.getTool(def.name)?.codeModeResultSchema
      }))
    sdkSection = `\n\n${renderCodeModeSdkSection(sandboxToolDefinitions)}`
  }

  const toolSummaryRenderer = (definitions: typeof effectiveToolDefinitions) =>
    renderModeToolInventory(session.mode, definitions, { dialect: toolDialect }) + sdkSection
  const baselineToolSummary = toolSummaryRenderer(baselineToolDefinitions)
  const effectiveToolSummary = toolSummaryRenderer(effectiveToolDefinitions)
  const stableToolSummaries = [baselineToolSummary]
  if (toolAvailability.getEconomyMode() === 'on') {
    const baselineNames = new Set(baselineToolDefinitions.map(def => def.name))
    const groups = toolAvailability.getActivatedGroupOrder()
    for (let count = 1; count <= groups.length; count++) {
      const allowedGroups = new Set(groups.slice(0, count))
      const prefixDefinitions = effectiveToolDefinitions.filter(def => {
        if (baselineNames.has(def.name)) return true
        const group = getToolGroup(def.name)
        return group !== null && allowedGroups.has(group)
      })
      stableToolSummaries.push(toolSummaryRenderer(prefixDefinitions))
    }
  }
  const baseSystemPromptLayers = {
    agentRole: promptProfile.agentRole,
    baseRules: promptProfile.baseRules,
    projectRules,
    memoryContext,
    skillContext: promptProfile.skillContext,
    taskPolicy: promptProfile.taskPolicy,
    memorySnapshot: getSessionMemorySnapshotText(session, novaSettings.memoryEnabled)
  }
  const stableSystemPrompts = stableToolSummaries.flatMap(toolSummary => {
    const prompt = SystemPromptBuilder.build({ ...baseSystemPromptLayers, toolSummary })
    return contextSnapshot ? [prompt, renderCompactedSystem(prompt, contextSnapshot)] : [prompt]
  })
  const frozenSystemPrompt = session.frozenSystemPrompt
    ? normalizeFrozenSystemPrompt(session.frozenSystemPrompt)
    : undefined
  const systemPromptEpoch = needsFrozenSystemPromptEpoch({
    dialect: toolDialect,
    availability: toolAvailability,
    session,
    frozenSystemPrompt,
    ledgerDisclosure: contextSnapshot?.activatedToolDisclosure,
    effectiveToolDefinitions,
    stableSystemPrompts
  })
  const toolSummary = systemPromptEpoch && toolDialect === 'xml'
    ? effectiveToolSummary
    : baselineToolSummary

  const reuseFrozenSystemPrompt =
    !systemPromptEpoch && frozenSystemPrompt ? frozenSystemPrompt : undefined
  const agentLoop = new AgentLoop(modelPool, eventBus, {
    ...(reuseFrozenSystemPrompt ? { reuseFrozenSystemPrompt } : {}),
    systemPromptLayers: {
      ...baseSystemPromptLayers,
      toolSummary
    },
    toolSummaryRenderer,
    skillsTokenEstimate,
    contextWindow,
    supportsVision,
    maxToolRounds: novaSettings.maxToolRounds,
    toolDialectOverride: persistedConfig?.toolDialect,
    promptCacheKey,
    onIdleSettled,
    onCompaction: () => {
      if (session.mode !== 'learn') return
      noteLearningCompaction(sessionId)
      const progress = getLearningProgressOrNull()
      if (progress) void progress.invalidateSnapshot(sessionId).catch(() => undefined)
    },
    reasoningEffort: session.reasoningEffortOverride,
    permissionMode: session.permissionMode,
    permissionManager,
    collectCompactionTouchedFiles: messageIds =>
      collectTouchedFilesForSession(sessionsDir, sessionId, messageIds)
  })
  loop = agentLoop
  if (mcpTools && mcpRegisteredByName.size > 0) {
    agentLoop.onToolApproved((toolName) => {
      const meta = mcpRegisteredByName.get(toolName)
      if (!meta) return
      const existing = mcpTools.approvalLedger.verify(
        meta.workspaceRoot,
        toolName,
        meta.definitionHash
      )
      if (existing.status === 'unapproved') {
        mcpTools.approvalLedger.approve(meta.workspaceRoot, toolName, meta.definitionHash)
      }
    })
  }
  const postWriteVerificationTracker = createPostWriteVerificationTracker()
  let observedTodoState: {
    todos: readonly import('../../../shared/todo/types').TodoItem[]
    runId?: string | null
    archivedReason?: import('../../../shared/todo/types').TodoArchiveReason
  } = {
    todos: session.todos ?? [],
    runId: session.todoMeta?.runId ?? null,
    archivedReason: session.todoMeta?.archivedReason
  }
  eventBus.on(event => {
    postWriteVerificationTracker.recordEvent(event)
    if (event.type === 'todos_updated' && event.sessionId === sessionId) {
      observedTodoState = {
        todos: event.todos,
        runId: event.meta?.runId,
        archivedReason: event.meta?.archivedReason
      }
    }
  })
  agentLoop.setAssistantCompletionPolicy(
    composeAssistantCompletionPolicies(
      createAssistantCompletionPolicy(),
      createPostWriteVerificationPolicy({
        tracker: postWriteVerificationTracker,
        getWorkspaceRoot: () => projectPath,
        isWorkspaceTrusted: () => isWorkspaceTrusted(projectPath),
        getMode: () => agentLoop.getMode()
      }),
      createInlineUiRepairPolicy({
        getMode: () => agentLoop.getMode()
      })
    )
  )
  agentLoop.setPostTurnAdvisoryPolicy(
    createAcceptanceClosurePolicy({
      tracker: postWriteVerificationTracker,
      getMode: () => agentLoop.getMode(),
      getCurrentRunId: () => runRefs.runId,
      getTodoState: () => observedTodoState,
      adjudicateClosure: rounds => agentLoop.adjudicateAcceptanceClosure(rounds)
    })
  )

  agentLoop.setWorkingDir(projectPath)
  // 工作区根供写者租约按工作区分桶；runId 在 startRun 后由 AgentTurnService 注入
  agentLoop.setWorkspaceRoot(projectPath)
  agentLoop.setToolRegistry(toolRegistry)
  agentLoop.setToolAvailability(toolAvailability)
  agentLoop.setToolPresentation(toolPresentation)
  agentLoop.setBashEnvironment({
    binDirs: [join(projectPath, 'node_modules', '.bin')]
  })
  // 部署开关随设置生效：关闭时 bash 到前台等待边界退回强制终止语义
  setPersistentShellEnabled(novaSettings.persistentShellSessions)
  agentLoop.setMode(session.mode)
  // 每轮指令来源由 Binding 的类型契约保证；provider 在每轮开始时才被调用
  agentLoop.setModeInstructionProvider(promptProfile.modeInstruction)
  const toolAuthorizationPolicy = sessionBinding.applyToAgentLoop(agentLoop, {
    sessionStore,
    sessionId,
    projectPath
  })
  agentLoop.restoreSkillRoots(session.grantedSkillRoots)
  agentLoop.setOnSkillRootAdded((dir) => {
    sessionStore.addGrantedSkillRoot(sessionId, dir)
  })
  agentLoop.setActivePlanPath(session.activePlan?.path)
  agentLoop.setSwitchModeHandler(async (targetMode, _reason) => {
    const currentSession = sessionStore.loadMetadata(sessionId)
    if (!currentSession) {
      throw new Error('当前会话不存在')
    }
    if (currentSession.mode === 'plan' && targetMode === 'default') {
      const activePath = currentSession.activePlan?.path
      const hasReadableActivePlan = isReadablePlanInWorkspace(projectPath, activePath)
      if (!hasReadableActivePlan) {
        throw new Error('进入 default 前必须先用 save_plan 保存可读取的 active plan')
      }
      agentLoop.setActivePlanPath(activePath)
    }
    if (currentSession.mode === targetMode) {
      return { previousMode: currentSession.mode, currentMode: targetMode }
    }

    const previousMode = currentSession.mode
    getWorkspaceService().setMode({ mode: targetMode, sessionId, source: 'agent' })
    agentLoop.setMode(targetMode)
    return { previousMode, currentMode: targetMode }
  })
  agentLoop.setArtifactStore(artifactStore)
  agentLoop.setReadState(readState)

  agentLoop.setAskQuestionHandler(createAskQuestionHandler({
    sessionId,
    getRunRefs: () => runRefs,
    runCoordinator,
    pending: pendingAskQuestions,
    eventBus
  }))
  const providerForCache =
    modelPool instanceof ModelClientPool
      ? modelPool.getActiveProvider()
      : {
          baseUrl: persistedConfig?.baseUrl ?? '',
          modelId: persistedConfig?.modelId ?? '',
          cacheProfile: persistedConfig?.cacheProfile,
          cacheStrategy: persistedConfig?.cacheStrategy
        }
  const historyProjection = resolveHistoryProjection(
    providerForCache,
    url => resolveToDataUrl(getImageStore(), url)
  )
  agentLoop.setSessionContext(sessionStore, sessionId, historyProjection,
    createActiveTurnDraftReader(runCoordinator, sessionId, () => runRefs))
  agentLoop.setToolDeliveryPersistence(target => persistToolDeliveryFact(sessionId, runRefs, target))
  restoreOrInjectHistory(agentLoop, session, contextSnapshot, { ...historyProjection, sessionStore })

  // 跨回合诊断快照：读回上一轮状态并绑定持久化回调
  const prevDiagState = loadDiagnosticState(sessionsDir, sessionId)
  if (prevDiagState) {
    agentLoop.restoreDiagnosticPersistState(prevDiagState)
  }
  if (availabilityOrderMigrated || systemPromptEpoch) {
    agentLoop.bumpCacheEpoch(availabilityOrderMigrated ? 'session_init' : 'toolset_change')
  }
  agentLoop.setDiagnosticPersistCallback((state) => {
    saveDiagnosticState(sessionsDir, sessionId, state)
  })

  const checkpointManager = new CheckpointManager({
    checkpointDir: sessionsDir,
    sessionId,
    workspaceRoot: projectPath,
    getActivePathMessageIds: () => {
      const s = sessionStore.loadActivePath(sessionId)
      if (!s) return undefined
      return new Set(getSessionActiveMessages(s).map((m) => m.id))
    }
  })
  agentLoop.setCheckpointManager(checkpointManager)

  // fork skill 与 task 共用 durable child 执行基座。
  agentLoop.setTurnDispatcher(new TurnDispatcher({
    compactRunner: (signal, focus) => agentLoop.compactNow(signal, focus),
    skillForkRunner: (request) =>
      runSkillFork(
        {
          getSpawnSubagentPort: getSpawnSubagentPort ?? (() => undefined)
        },
        {
          skill: request.skill,
          args: request.args,
          parentSessionId: sessionId,
          parentRunId: runRefs.runId,
          parentMessageId: request.ctx.messageId,
          workingDirectory: request.ctx.workingDir,
          ...(request.ctx.abortSignal ? { abortSignal: request.ctx.abortSignal } : {}),
          templateContext: request.templateContext
        }
      )
  }))

  return {
    eventBus,
    permissionManager,
    toolRegistry,
    agentLoop,
    modelPool,
    checkpointManager,
    skillRegistry,
    artifactStore,
    contextWindow,
    supportsVision,
    frozenPrompt: agentLoop.getFrozenSystemPrompt(),
    runRefs,
    setAskQuestionHandler: (handler) => agentLoop.setAskQuestionHandler(handler),
    toolAuthorizationPolicy
  }
}

function needsFrozenSystemPromptEpoch(input: {
  dialect: ReturnType<typeof preferredToolDialect>
  availability: ToolAvailability
  session: SessionData
  /** 已过已知旧格式归一化的冻结提示词；由调用方统一处理，避免各消费者口径漂移。 */
  frozenSystemPrompt: string | undefined
  ledgerDisclosure: string | undefined
  effectiveToolDefinitions: readonly ToolDefinition[]
  stableSystemPrompts: readonly string[]
}): boolean {
  const frozen = input.frozenSystemPrompt
  if (frozen !== undefined) {
    const hasXmlCatalog = frozen.includes('## Tool catalog (XML inband calls)')
    if ((input.dialect === 'xml') !== hasXmlCatalog) return true
    if (!input.stableSystemPrompts.includes(frozen)) return true
  }
  if (input.dialect !== 'xml' || input.availability.getEconomyMode() !== 'on') return false

  const groups = input.availability.getActivatedGroupOrder()
  if (groups.length === 0) return false
  const wanted = new Set(groups.flatMap(group => [...listGroupToolNames(group)]))
  const activatedDefinitions = input.effectiveToolDefinitions.filter(def => wanted.has(def.name))
  const corpus = [
    frozen ?? '',
    input.ledgerDisclosure ?? '',
    ...getSessionActiveMessages(input.session).map(message =>
      message.role === 'tool' ? extractTextFromSerializableContent(message.content) : ''
    )
  ].join('\n')
  return !xmlToolDisclosureCovers(activatedDefinitions, corpus)
}
