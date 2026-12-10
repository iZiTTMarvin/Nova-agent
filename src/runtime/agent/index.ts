export { AgentLoop } from './AgentLoop'
export { EventBus } from './EventBus'
export type { AgentEvent, AgentEventCallback, AgentState, AgentLoopConfig, SystemPromptLayers } from './types'

// 主进程公共契约：以下符号被 main/ipc 消费，收敛走 barrel 以与 agent 内部布局解耦。
// 渲染进程不消费本 barrel（含运行时值会破坏 renderer bundle tree-shaking）。
export {
  renderModeToolInventory,
  renderToolInventory,
  renderXmlToolContracts,
  xmlToolDisclosureCovers
} from './promptBuilder/toolPromptRenderer'
export { buildStableSystemPrompt, buildDomainAgentRole, normalizeFrozenSystemPrompt, getStableSystemPrompt } from './promptBuilder/modePrompt'
export { getHeadlessExecutionInstruction } from './promptBuilder/modeInstruction'
export type { RecoveryState } from './recovery/RecoveryStateMachine'
export {
  buildSkillContext,
  buildSkillContextForMode
} from './promptBuilder/buildSkillContext'
export { estimateTokens, estimateContextTokens, estimateChatMessageTokens } from './tokenEstimator'
export { resolveSessionRuleText, PROJECT_RULE_FILES } from './context/projectRulesDiscovery'
export { renderBaseRules, renderMinimalEngineeringPolicy } from './promptRenderer'
export { calculateContextBreakdown } from './context/contextBreakdownCalculator'
export {
  projectEffectiveToolDefinitions,
  projectBaselineToolDefinitions,
  applyLedgerToolVisibility
} from './core/AgentContext'
export {
  listRuleFiles,
  readRuleFile,
  writeRuleFile,
  buildNewGlobalRulePath,
  buildNewWorkspaceRulePath,
  type RuleFileEntry,
  type RuleScope
} from './context/rulesDiscovery'
export { BUILTIN_SUBAGENTS, getSubAgentSpec, listSubAgents } from './core/SubAgentConfig'
export type { SubAgentSpec } from './core/SubAgentConfig'
export {
  createAssistantCompletionPolicy,
  composeAssistantCompletionPolicies,
  createPostWriteVerificationTracker,
  createPostWriteVerificationPolicy,
  createAcceptanceClosurePolicy,
  createInlineUiRepairPolicy,
  inspectInlineUiFences,
  detectProjectVerificationCommand,
  isDocOnlyFilePath,
  isVerificationBashCommand,
  ASSISTANT_CONTINUATION_INSTRUCTION,
  HEADLESS_CONTINUATION_INSTRUCTION,
  type PostWriteVerifyOutcome,
  type PostWriteVerificationSnapshot,
  type PostWriteVerificationTracker,
  type PostWriteVerificationPolicyDeps,
  type PostTurnAdvisoryPolicy,
  type ClosureAdjudicationChoice,
  type AcceptanceClosurePolicyDeps
} from './assistantCompletionPolicy'
export {
  resolveTaskPolicy,
  buildEconomyHardConstraints,
  buildHeavyGuidance
} from './taskPolicy'
export type {
  TaskPolicyTier,
  TaskPolicySurface,
  TaskPolicyMatchSource,
  TaskPolicySignals,
  ResolvedTaskPolicy
} from './taskPolicy'
