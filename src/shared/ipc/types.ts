import type { SubagentInteractCommand, SubagentInteractResult } from '../subagents/interaction'
import type { InputQueueImage } from '../session/inputQueue'
/**
 * IPC 命令和事件的类型定义
 * 保证 renderer → main 命令和 main → renderer 事件的端到端类型安全
 */
import type { Mode, Message, Session, SessionDetail, SessionLoadFailure } from '../session'
import type { PermissionDecision, PathAccessKind } from '../permissions/types'
import type { ModelConfig, LlmRegistry } from '../config'
import type {
  DiffEntry,
  DiffReviewStatus,
  MessageDiffsState,
  SessionMessageDiffsState
} from '../diff'
import type { ProcessLogView, ProcessSessionState, ProcessSummary } from '../process'
import type { ChatRequestPurpose } from '../model/types'
import type { HookEvent } from '../agent/types'
import type { ToolTruncationMeta } from '../tools/types'
import type { TodoItem, TodoViewInfo } from '../todo/types'
import type {
  SkillCatalogSnapshot,
  SkillCatalogQuery,
  SkillSlashRejection,
  SkillSummary,
  SkillCreateInput,
  SkillExportInput,
  SkillExportResult,
  SkillImportInput,
  SkillReloadResult
} from '../skills/types'
import type {
  NovaSettingsDto,
  RuleFileEntry,
  RulesListParams,
  RulesReadParams,
  RulesWriteParams,
  RulesCreateParams,
  SubagentListItem,
  SubagentsListParams,
  SubagentsListResult,
  SubagentPresetCreateParams,
  SubagentPresetUpdateParams,
  SubagentPresetSetEnabledParams,
  SubagentsDeleteParams
} from '../settings/types'
import type { CodeIndexStatusDto } from '../code-index'
import type {
  WorkspaceState,
  SelectProjectParams,
  CreateSessionParams,
  SetModeParams,
  SetPermissionModeParams,
  SetReasoningEffortParams,
  SetSessionModelParams,
  ActivePlanDocument,
  ReadActivePlanParams,
  WorkspaceTrustStatus,
  GetWorkspaceTrustParams,
  SetWorkspaceTrustParams
} from '../workspace/types'
import type {
  StorageUsageReport,
  StorageCleanupResult
} from '../storage/types'
import type {
  PermissionRuleDto,
  PermissionListParams,
  PermissionUpsertParams,
  PermissionDeleteParams,
  LegacyPermissionInspectResult,
  LegacyPermissionImportParams,
  LegacyPermissionImportResult
} from '../permissions/types'
import type { AskQuestionItem, AskQuestionAnswer } from '../askQuestion/types'
import type {
  GitStatusSummary,
  GitBranchListResult,
  GitBranchMutationResult
} from '../git/types'
import type {
  RunSnapshot,
  InteractionAnswerResult
} from '../run/types'
import type {
  MemoryFileDto,
  MemoryScopeStats,
  MemoryReadFileParams,
  MemoryWriteFileParams,
  MemoryScopeParams,
  MemoryListEntriesParams,
  MemoryEntryParams,
  MemorySetEntryPinnedParams,
  MemoryDecideInboxParams,
  MemoryEntryDto,
  MemorySnapshotPreview,
  MemoryOrganizationResult,
  MemoryLegacyDto,
  ReconcileStats
} from '../memory/types'
import type {
  FsListDirectoryParams,
  FsListDirectoryResult,
  FsReadFilePreviewParams,
  FsReadFilePreviewResult
} from '../fs/types'
import type { MainLoopLagSnapshot } from '../diagnostics/mainLoopLagTypes'
import type { AppUpdateSnapshot } from '../update'
import type {
  LearningSurfaceProjection,
  LearningNodeMaterialResult
} from '../learning/surface'
import type { LearningCommandReceipt } from '../learning/command'
import type { LearningChangeSummary } from '../learning/changes'
import type { LearningUsageDiagnostics } from '../learning/usage'
import type { LearningProfile, LearningProfileUpdate } from '../learning/profile'
import type {
  ActionOutcome,
  BrowserActIpcParams,
  BrowserCaptureIpcParams,
  BrowserCaptureResult,
  BrowserObserveIpcParams,
  BrowserObserveResult,
  BrowserAttachIpcParams,
  BrowserAttachResult,
  BrowserClaimIpcParams,
  BrowserClaimResult,
  BrowserCloseIpcParams,
  BrowserCloseResult,
  BrowserGuestMountSnapshot,
  BrowserListResult,
  BrowserNavigateIpcParams,
  BrowserNavigateResult,
  BrowserOpenIpcParams,
  BrowserOpenResult,
  BrowserSnapshotIpcParams,
  BrowserSurfaceSnapshot
} from '../browser'
import {
  APP_UPDATE_STATE_CHANGED,
  BROWSER_ACT,
  BROWSER_ATTACH,
  BROWSER_CAPTURE,
  BROWSER_CLAIM,
  BROWSER_CLOSE,
  BROWSER_GET_SNAPSHOT,
  BROWSER_GUEST_MOUNT,
  BROWSER_NAVIGATE,
  BROWSER_OBSERVE,
  BROWSER_OPEN,
  BROWSER_RELEASE,
  BROWSER_SNAPSHOT,
  CHECK_APP_UPDATE,
  DOWNLOAD_APP_UPDATE,
  GET_APP_UPDATE_STATE,
  INSTALL_APP_UPDATE
} from './channels'
import type { SubagentActivityProjection } from '../subagents'
import type { NativeCommandCompletion, NativeCommandRejection } from '../commands'
import type { InputQueueItemView, InputQueueMode, SessionInputQueueView } from '../session/inputQueue'
import type { INPUT_QUEUE_SUBMIT, INPUT_QUEUE_COMMAND, INPUT_QUEUE_CHANGED } from './channels'

/**
 * 渲染端恢复状态（runtime RecoveryState 的 UI 子集）。
 * recovering 不含 snapshot: ChatMessage[]，避免大对象无意义穿透 IPC。
 */
export type RendererRecoveryState =
  | { kind: 'continuing' }
  | { kind: 'retrying'; attempt: number; lastError: string; maxAttempts: number }
  | { kind: 'recovering'; fromMessageId: string }
  | { kind: 'failed'; error: string }

// ── renderer → main 命令的参数和返回值 ──────────────────────

export type UserMessageSubmission = {
  sessionId: string
  content: string
  userMessageId?: string
  mode?: InputQueueMode
  images?: InputQueueImage[]
  branch?: { kind: 'edit' | 'regenerate'; messageId: string }
}

export type InputQueueSubmission = Pick<UserMessageSubmission, 'sessionId' | 'content' | 'images'> & {
  submissionId: string
  mode: InputQueueMode
  expectedRunId?: string
  expectedGeneration?: number
}

export type InputQueueCommand = { sessionId: string } & (
  | { action: 'list' | 'resume_paused' | 'clear' }
  | { action: 'set_mode'; id: string; mode: InputQueueMode }
  | { action: 'take_for_edit' | 'remove'; id: string }
  | { action: 'reorder'; id: string; beforeId: string | null }
)

export type InputQueueSubmitResult =
  | { kind: 'started' | 'consumed' }
  | { kind: 'queued'; item: InputQueueItemView }
  | { kind: 'rejected'; message: string }

export type InputQueueCommandResult =
  | { kind: 'view'; view: SessionInputQueueView }
  | { kind: 'edit'; item: InputQueueItemView }
  | { kind: 'rejected'; code: 'already_consumed' }

export interface IpcCommands {
  ping: {
    params: void
    result: string
  }
  'dev:main-loop-lag-snapshot': {
    params: void
    result: MainLoopLagSnapshot
  }
  'dev:main-loop-lag-reset': {
    params: void
    result: void
  }
  'codeindex:get-status': {
    params: void
    result: CodeIndexStatusDto
  }
  'codeindex:rebuild': {
    params: void
    result: { accepted: boolean }
  }
  'codeindex:open-dir': {
    params: void
    result: void
  }
  'learning:get-surface': {
    params: { sessionId: string }
    result: LearningSurfaceProjection
  }
  'learning:list-changes': {
    params: { sessionId: string }
    result: LearningChangeSummary[]
  }
  'learning:usage-diagnostics': {
    params: void
    result: LearningUsageDiagnostics
  }
  'learning:get-node-material': {
    params: { sessionId: string; nodeId: string }
    result: LearningNodeMaterialResult
  }
  'learning:build': { params: { sessionId: string; nodeId?: string }; result: void }
  'learning:cancel-build': { params: { sessionId: string }; result: void }
  'learning:update-profile': {
    params: { sessionId: string; update: LearningProfileUpdate }
    result: LearningProfile
  }
  'learning:clear-profile': { params: { sessionId: string }; result: LearningProfile }
  'learning:dismiss-profile-onboarding': { params: { sessionId: string }; result: void }
  'learning:clear-project-progress': { params: { sessionId: string }; result: void }
  'learning:get-source': {
    params: { sessionId: string; nodeId: string; receiptId: string }
    result: import('../learning/surface').LearningSourceResult
  }
  'learning:get-workspace-slice': {
    params: { sessionId: string; fileRef: string }
    result: import('../learning/surface').LearningSourceResult
  }
  'learning:run-python': {
    params: { sessionId: string; code: string; trace?: boolean; maxSteps?: number; stdin?: string }
    result: import('../learning/pythonSandbox').PythonRunResult
  }
  'learning:command': {
    params: {
      sessionId: string
      command: unknown
    }
    result: LearningCommandReceipt
  }
  'resume-turn': {
    params: { sessionId: string; expectedLastRunId: string | null }
    result:
      | { kind: 'accepted' }
      | {
          kind: 'rejected'
          code: 'invalid_request' | 'not_found' | 'busy' | 'stale_run' | 'not_resumable' | 'pending_interaction' | 'model_unavailable' | 'start_failed'
          message: string
        }
  }
  'subagent:interact': { params: SubagentInteractCommand; result: SubagentInteractResult }
  'subagent:stop-all': { params: { parentSessionId: string; confirmedWrites: boolean }; result: { stopped: number; requiresConfirmation: boolean } }
  'send-message': {
    params: UserMessageSubmission
    /**
     * accepted 为 false 时输入未落盘、未建 run、未调模型；
     * renderer 回滚乐观消息、恢复草稿并展示 rejection。
     */
    result:
      | { accepted: true; completion?: NativeCommandCompletion; queued?: true }
      | { accepted: false; rejection: SkillSlashRejection | NativeCommandRejection }
      | { accepted: false; queueError: string }
  }
  [INPUT_QUEUE_SUBMIT]: { params: InputQueueSubmission; result: InputQueueSubmitResult }
  [INPUT_QUEUE_COMMAND]: { params: InputQueueCommand; result: InputQueueCommandResult }
  'cancel-execution': {
    /** 精确取消指定 run tree；缺少身份时拒绝，不推断当前执行。 */
    params: { runId: string }
    /** 返回权威快照状态；后续变化通过 run:snapshot 发布。 */
    result: { runId: string; status: string }
  }
  /** snapshot-first：按 session 拉取权威 Run 快照 */
  'run:get-snapshot': {
    params: { sessionId: string; runId?: string }
    result: {
      snapshot: RunSnapshot | null
      latestEffectiveRun?: RunSnapshot | null
      /** 该会话后代子代理中仍在等待交互的权威快照（重载与切回恢复用） */
      descendantSnapshots?: RunSnapshot[]
      /** 同会话其他仍在等待的交互数（侧边栏徽标用全局 list-waiting） */
      waitingSessions: Array<{ sessionId: string; runId: string; pendingCount: number }>
    }
  }
  'run:list-waiting': {
    params: void
    result: Array<{ sessionId: string; runId: string; pendingCount: number }>
  }
  'run:force-terminate': {
    params: { runId: string }
    result: { ok: boolean; snapshot: RunSnapshot | null }
  }
  'save-model-config': {
    params: ModelConfig
    result: void
  }
  'load-model-config': {
    params: void
    result: ModelConfig | null
  }
  'load-llm-registry': {
    params: void
    result: LlmRegistry | null
  }
  'save-llm-registry': {
    params: LlmRegistry
    result: void
  }
  'set-active-model': {
    params: { providerId: string; modelEntryId: string }
    result: void
  }
  'fetch-provider-models': {
    params: { baseUrl: string; apiKey: string; providerId?: string }
    result: { ok: true; modelIds: string[] } | { ok: false; message: string }
  }
  'set-mode': {
    params: { mode: Mode; sessionId?: string }
    result: void
  }
  'accept-file': {
    params: { sessionId: string; messageId: string; filePath: string }
    result: void
  }
  'get-message-diffs': {
    params: { sessionId: string; messageId: string }
    result: MessageDiffsState
  }
  'get-session-diffs': {
    params: { sessionId: string }
    result: SessionMessageDiffsState
  }
  'process:list': {
    params: { sessionId: string }
    result: readonly ProcessSummary[]
  }
  'process:peek': {
    params: { sessionId: string; ref: string }
    result: ProcessLogView
  }
  'process:stop': {
    params: { sessionId: string; ref: string }
    result: { state: ProcessSessionState; exitCode: number | null }
  }
  'reject-file': {
    /**
     * expectedDigest：调用方审阅时看到的文件版本摘要（工作区字节 sha256，
     * null 表示当时不存在）。主进程据此在恢复前比对，防止覆盖用户之后的新改动。
     */
    params: { sessionId: string; messageId: string; filePath: string; expectedDigest: string | null }
    result: void
  }
  'respond-permission': {
    params: {
      requestId: string
      decision: PermissionDecision
      /** exactly-once 命令 id（可选，兼容旧调用） */
      commandId?: string
      expectedVersion?: number
      interactionId?: string
    }
    result: void | InteractionAnswerResult
  }
  'respond-plan-review': {
    params: unknown
    result: InteractionAnswerResult
  }
  'respond-ask-question': {
    params: {
      requestId: string
      /** 用户提交的答案列表；用户 dismiss 时传空数组 */
      answers: AskQuestionAnswer[]
      commandId?: string
      expectedVersion?: number
      interactionId?: string
    }
    /** 旧调用方可忽略；新路径根据 ok 决定是否清除 pending */
    result: void | InteractionAnswerResult
  }
  'load-sessions': {
    params: void
    result: Session[]
  }
  'session:export-markdown': {
    params: { sessionId: string; target: 'clipboard' | 'file' }
    result:
      | { status: 'copied' }
      | { status: 'saved'; filePath: string }
      | { status: 'cancelled' }
      | { status: 'failed'; error: string }
  }
  'diagnostics:export': {
    params: void
    result:
      | { status: 'saved'; filePath: string }
      | { status: 'cancelled' }
      | { status: 'failed'; error: string }
  }
  'load-session': {
    params: { sessionId: string }
    /** 会话文件读不出来时返回 SessionLoadFailure（带原因类别），成功时是 SessionDetail */
    result: SessionDetail | SessionLoadFailure
  }
  'load-session-messages': {
    params: { sessionId: string; beforeId?: string; limit: number }
    result: { messages: Message[]; hasMore: boolean }
  }
  'create-session': {
    params: { workspaceRoot: string; mode?: Mode }
    result: SessionDetail
  }
  'delete-session': {
    params: { sessionId: string }
    result: void
  }
  'subagent:list-projections': {
    params: { parentSessionId: string }
    result: SubagentActivityProjection[]
  }
  'subagent:list-projection-summaries': {
    params: { parentSessionIds: string[] }
    result: SubagentActivityProjection[]
  }
  'subagent:get-projection': {
    params: { parentSessionId: string; parentToolCallId: string }
    result: SubagentActivityProjection | null
  }
  'window-minimize': {
    params: void
    result: void
  }
  'window-maximize': {
    params: void
    result: void
  }
  'window-close': {
    params: void
    result: void
  }
  'window-is-maximized': {
    params: void
    result: boolean
  }
  'window:renderer-ready': {
    params: void
    result: void
  }
  'window:brand-frame-ready': {
    params: void
    result: void
  }
  'skill:list': {
    params: SkillCatalogQuery | undefined
    result: SkillCatalogSnapshot
  }
  'skill:get': {
    params: string
    result: SkillSummary | null
  }
  'skill:get-body': {
    params: string
    result: string | null
  }
  'skill:create': {
    params: SkillCreateInput
    result: SkillSummary
  }
  'skill:delete': {
    params: string
    result: void
  }
  'skill:import': {
    params: SkillImportInput
    result: SkillSummary
  }
  'skill:export': {
    params: SkillExportInput
    result: SkillExportResult
  }
  'skill:reload': {
    params: string | null | undefined
    result: SkillReloadResult
  }
  'skill:pick-import': {
    params: void
    result: string | null
  }
  'settings:get': {
    params: void
    result: NovaSettingsDto
  }
  'settings:set': {
    params: Partial<NovaSettingsDto>
    result: NovaSettingsDto
  }
  'settings:pick-directory': {
    params: void
    result: string | null
  }
  'rules:list': {
    params: RulesListParams
    result: RuleFileEntry[]
  }
  'rules:read': {
    params: RulesReadParams
    result: string
  }
  'rules:write': {
    params: RulesWriteParams
    result: void
  }
  'rules:create': {
    params: RulesCreateParams
    result: RuleFileEntry
  }
  'subagents:list': {
    params: SubagentsListParams
    result: SubagentsListResult
  }
  'subagents:create': {
    params: SubagentPresetCreateParams
    result: SubagentListItem
  }
  'subagents:update': {
    params: SubagentPresetUpdateParams
    result: SubagentListItem
  }
  'subagents:set-enabled': {
    params: SubagentPresetSetEnabledParams
    result: SubagentListItem
  }
  'subagents:delete': {
    params: SubagentsDeleteParams
    result: void
  }
  // ── Workspace 单一事实源（PRD §5.1） ──
  'workspace:search-files': {
    params: { workspaceRoot: string; query: string }
    result: { files: string[]; source: 'git' | 'recursive' }
  }
  'workspace:get': {
    params: void
    result: WorkspaceState
  }
  'workspace:select-project': {
    params: SelectProjectParams | void
    /** 返回新的工作区状态；用户取消选择对话框时仍返回当前状态 */
    result: WorkspaceState
  }
  'workspace:create-session': {
    params: CreateSessionParams
    result: WorkspaceState
  }
  'workspace:delete-session': {
    params: { sessionId: string }
    result: WorkspaceState
  }
  'workspace:rename-session': {
    params: { sessionId: string; title: string }
    result: WorkspaceState
  }
  'workspace:set-session-pinned': {
    params: { sessionId: string; pinned: boolean }
    result: WorkspaceState
  }
  'workspace:select-session': {
    params: { sessionId: string }
    result: WorkspaceState
  }
  'workspace:set-mode': {
    params: SetModeParams
    result: WorkspaceState
  }
  'workspace:set-permission-mode': {
    params: SetPermissionModeParams
    result: WorkspaceState
  }
  'workspace:set-reasoning-effort': {
    params: SetReasoningEffortParams
    result: WorkspaceState
  }
  'workspace:set-session-model': {
    params: SetSessionModelParams
    result: WorkspaceState
  }
  'workspace:read-active-plan': {
    params: ReadActivePlanParams
    result: ActivePlanDocument | null
  }
  'workspace:open-active-plan': {
    params: { sessionId: string }
    result: void
  }
  'workspace:open-directory': {
    params: { path: string }
    result: void
  }
  'workspace:switch-branch': {
    params: { sessionId: string; targetMessageId: string }
    result: WorkspaceState
  }
  'workspace:bump-messages-revision': {
    params: void
    result: WorkspaceState
  }
  'workspace:select-default': {
    params: void
    result: WorkspaceState
  }
  'workspace:get-trust': {
    params: GetWorkspaceTrustParams | void
    result: WorkspaceTrustStatus
  }
  'workspace:set-trust': {
    params: SetWorkspaceTrustParams
    result: WorkspaceTrustStatus
  }
  // ── Git 上下文（Composer 分支 chip） ──
  'git:get-status': {
    params: { workspaceRoot: string }
    result: GitStatusSummary
  }
  'git:list-branches': {
    params: { workspaceRoot: string }
    result: GitBranchListResult
  }
  'git:switch-branch': {
    params: { workspaceRoot: string; branchName: string }
    result: GitBranchMutationResult
  }
  'git:create-branch': {
    params: { workspaceRoot: string; branchName: string }
    result: GitBranchMutationResult
  }
  // ── 权限持久化规则（PRD §5.2） ──
  'permission:list': {
    params: PermissionListParams
    result: PermissionRuleDto[]
  }
  'permission:upsert': {
    params: PermissionUpsertParams
    result: PermissionRuleDto
  }
  'permission:delete': {
    params: PermissionDeleteParams
    result: { deleted: boolean }
  }
  'permission:grant-session-scope': {
    params: { sessionId: string; commandPrefix: string }
    result: void
  }
  'permission:grant-session-path': {
    params: { sessionId: string; requestId: string; canonicalPath: string; access: PathAccessKind }
    result: void
  }
  'permission:inspect-legacy': {
    params: PermissionListParams | void
    result: LegacyPermissionInspectResult
  }
  'permission:import-legacy': {
    params: LegacyPermissionImportParams
    result: LegacyPermissionImportResult
  }
  // ── DiffViewer 批量审阅（PRD §5.3） ──
  'accept-all-files': {
    params: { sessionId: string; messageId: string; filePaths: string[] }
    result: void
  }
  'reject-all-files': {
    /** files 携带每个文件审阅时看到的摘要，语义同 reject-file.expectedDigest */
    params: {
      sessionId: string
      messageId: string
      files: Array<{ filePath: string; expectedDigest: string | null }>
    }
    result: { restored: string[]; failed: Array<{ filePath: string; error: string }> }
  }
  // ── 存储治理（WS3 后端） ──
  'storage:usage': {
    params: void
    result: StorageUsageReport
  }
  'storage:prune-session-checkpoints': {
    params: { sessionId: string }
    result: StorageCleanupResult
  }
  'storage:prune-all-checkpoints': {
    params: void
    result: StorageCleanupResult
  }
  'storage:delete-session': {
    params: { sessionId: string }
    result: StorageCleanupResult
  }
  'storage:run-gc': {
    params: { snapshotRetentionDays?: number }
    result: StorageCleanupResult
  }
  // ── 跨会话记忆（可观测/可编辑）──
  'memory:list-files': {
    params: MemoryScopeParams
    result: MemoryFileDto[]
  }
  'memory:read-file': {
    params: MemoryReadFileParams
    result: string
  }
  'memory:write-file': {
    params: MemoryWriteFileParams
    result: { parseIssues: number }
  }
  'memory:reconcile': {
    params: MemoryScopeParams | void
    result: ReconcileStats
  }
  'memory:stats': {
    params: MemoryScopeParams | void
    result: MemoryScopeStats
  }
  'memory:list-entries': { params: MemoryListEntriesParams; result: MemoryEntryDto[] }
  'memory:forget-entry': { params: MemoryEntryParams; result: void }
  'memory:set-entry-pinned': { params: MemorySetEntryPinnedParams; result: void }
  'memory:decide-inbox': { params: MemoryDecideInboxParams; result: void }
  'memory:snapshot-preview': { params: void; result: MemorySnapshotPreview }
  'memory:consolidate': { params: MemoryReadFileParams; result: MemoryOrganizationResult }
  'memory:clear-episodic': { params: void; result: void }
  'memory:list-legacy': { params: void; result: MemoryLegacyDto[] }
  'memory:delete-legacy': { params: { oldHash: string }; result: void }
  'session:set-memory-opt-out': { params: { sessionId: string; optOut: boolean }; result: void }
  'memory:open-dir': {
    params: MemoryScopeParams | void
    result: void
  }
  'fs:list-directory': {
    params: FsListDirectoryParams
    result: FsListDirectoryResult
  }
  'fs:read-file-preview': {
    params: FsReadFilePreviewParams
    result: FsReadFilePreviewResult
  }
  [GET_APP_UPDATE_STATE]: {
    params: void
    result: AppUpdateSnapshot
  }
  [CHECK_APP_UPDATE]: {
    params: void
    result: AppUpdateSnapshot
  }
  [DOWNLOAD_APP_UPDATE]: {
    params: void
    result: AppUpdateSnapshot
  }
  [INSTALL_APP_UPDATE]: {
    params: void
    result: void
  }
  'evidence:read-artifact': {
    params: { sessionId: string; id: string }
    result: import('../evidence').EvidenceReadResult
  }
  'evidence:open-browser': {
    params: { sessionId: string; id: string }
    result: import('../browser').BrowserNavigateResult
  }
  'image:save': {
    params: {
      sessionId: string
      fileName: string
      /** base64 data URL（data:{mime};base64,...），主进程写盘后不再持有 */
      dataUrl: string
      mimeType: string
    }
    result: {
      /** nova-image:// URL，渲染层 <img src> 与持久化引用 */
      url: string
    }
  }
  [BROWSER_OPEN]: {
    params: BrowserOpenIpcParams
    result: BrowserOpenResult
  }
  [BROWSER_NAVIGATE]: {
    params: BrowserNavigateIpcParams
    result: BrowserNavigateResult
  }
  [BROWSER_CLOSE]: {
    params: BrowserCloseIpcParams
    result: BrowserCloseResult
  }
  [BROWSER_GET_SNAPSHOT]: {
    params: BrowserSnapshotIpcParams
    result: BrowserListResult
  }
  [BROWSER_CLAIM]: {
    params: BrowserClaimIpcParams
    result: BrowserClaimResult
  }
  [BROWSER_RELEASE]: {
    params: BrowserClaimIpcParams
    result: BrowserClaimResult
  }
  [BROWSER_ATTACH]: {
    params: BrowserAttachIpcParams
    result: BrowserAttachResult
  }
  [BROWSER_OBSERVE]: {
    params: BrowserObserveIpcParams
    result: BrowserObserveResult
  }
  [BROWSER_ACT]: {
    params: BrowserActIpcParams
    result: ActionOutcome
  }
  [BROWSER_CAPTURE]: {
    params: BrowserCaptureIpcParams
    result: BrowserCaptureResult
  }
}

/** 所有命令 channel 名称 */
export type IpcCommandChannel = keyof IpcCommands

/** 缺省参数的目录查询可省略入参，其余命令保持既有必填约束。 */
export type IpcInvokeArgs<C extends IpcCommandChannel> = IpcCommands[C]['params'] extends void
  ? []
  : undefined extends IpcCommands[C]['params']
    ? [params?: IpcCommands[C]['params']]
    : [params: IpcCommands[C]['params']]

// ── main → renderer 事件的数据类型 ──────────────────────

/**
 * 运行中进程会话句柄。与 runtime 的 ToolProcessHandle 契约对齐：
 * shared 不 import runtime，两边字段形状必须同步维护。
 */
export interface AgentToolProcessHandle {
  ref: string
  state: 'running' | 'exited'
}

export interface IpcEvents {
  [INPUT_QUEUE_CHANGED]: SessionInputQueueView
  'agent:message-start': {
    messageId: string
  }
  'agent:user-steering': {
    messageId: string
    sessionId: string
    block: Extract<import('../session/types').RuntimeInputBlock, { inputKind: 'user_steering' }>
  }
  'agent:text-delta': {
    messageId: string
    delta: string
  }
  'agent:tool-call-start': {
    messageId: string
    toolCallId: string
    toolName: string
  }
  'agent:tool-call-delta': {
    messageId: string
    toolCallId: string
    argumentsDelta: string
  }
  'agent:tool-call': {
    messageId: string
    toolCallId: string
    toolName: string
    args: Record<string, unknown>
    /** 嵌套工具调用（run_code 沙箱内）的父调用 ID；顶层调用不带 */
    parentToolCallId?: string
  }
  /** 运行中工具的瞬态输出增量（仅屏幕阅读缓冲，绝不落会话盘） */
  'agent:tool-output-delta': {
    messageId: string
    toolCallId: string
    toolName: string
    delta: string
    truncated?: boolean
    sessionId?: string
  }
  'agent:tool-result': {
    evidence?: import('../evidence').EvidenceReference[]
    messageId: string
    toolCallId: string
    toolName: string
    result: string
    sessionId?: string
    /** 工具流水线给出的结构化终态；旧事件缺失时 renderer 才回退文案兼容。 */
    failed?: boolean
    /** 大输出落盘后的 artifact ID，供 UI「查看完整输出」入口使用 */
    artifactId?: string
    /** 截断元数据（共 N 行 / 展示 M 行），与 ToolResult.truncationMeta 对齐 */
    truncationMeta?: ToolTruncationMeta
    /** 嵌套工具调用（run_code 沙箱内）的父调用 ID；顶层调用不带 */
    parentToolCallId?: string
    /** 运行中进程会话句柄；缺失表示进程已随工具调用结束（跑完了） */
    processHandle?: AgentToolProcessHandle
  }
  'agent:permission-request': {
    messageId: string
    requestId: string
    toolName: string
    args: Record<string, unknown>
    riskLevel: 'low' | 'high'
    reason: string
    commands?: string[]
    /** 本次请求对应的工具卡片 id 列表，渲染层据此把放行卡片内联到消息流（锚点取末尾一张） */
    toolCallIds?: string[]
    /** 归属会话；子代理请求为 child session id */
    sessionId?: string
    /** 子代理请求的直接父会话归属；renderer 会话门控据此放行到父会话视图 */
    parentSessionId?: string
    /** 工作区外路径访问请求：canonical path 列表 */
    externalPaths?: string[]
    pathAccess?: PathAccessKind
  }
  'agent:diff-update': {
    messageId: string
    /** live: 工具执行后实时占位信号（无 hunks）；final: 最终数据（含 hunks） */
    phase: 'live' | 'final'
    /**
     * 文件级元数据。
     * phase === 'live' 时 hunks 字段保证为空数组；
     * phase === 'final' 时携带完整 hunks。
     */
    diffs: Array<{
      filePath: string
      status: DiffEntry['status']
      added?: number
      removed?: number
      hunks?: DiffEntry['hunks']
    }>
    reviews: Record<string, DiffReviewStatus>
  }
  'agent:ask-question-request': {
    requestId: string
    questions: AskQuestionItem[]
    /** 可选归属字段；旧事件可能缺失 */
    sessionId?: string
    messageId?: string
    runId?: string
    interactionId?: string
    version?: number
  }
  'agent:ask-question-resolved': {
    requestId: string
  }
  /** RunCoordinator 权威快照推送 */
  'run:snapshot': {
    snapshot: RunSnapshot
    event: {
      sequence: number
      type: string
      at: number
    }
  }
  'codeindex:status': CodeIndexStatusDto
  /** 仅表示父子关系已变化；状态仍需从 projection IPC / run snapshot 读取。 */
  'subagent:linked': {
    parentSessionId: string
    childSessionId: string
  }
  /** 仅表示该会话的后台任务集合已变化；列表仍需从 process:list 读取。 */
  'process:changed': {
    sessionId: string
  }
  'learning:surface-changed': {
    /** null 表示整个项目的学习状态变化（例如大纲生成），同项目的学习会话都应刷新 */
    sessionId: string | null
    workspaceRoot: string
  }
  'agent:todos-updated': {
    sessionId: string
    todos: TodoItem[]
    view: TodoViewInfo
    meta?: import('../todo/types').TodoListMeta
  }
  'agent:error': {
    messageId: string
    error: string
    sessionId?: string
  }
  'notifications:navigate': {
    sessionId: string
  }
  'agent:message-end': {
    messageId: string
    sessionId?: string
    /**
     * true 表示本轮 message-end 是由 cancel 触发的（用户主动中断），
     * renderer 据此把消息标记为 interrupted 状态。
     * 正常完成的消息不写此字段。
     */
    interrupted?: boolean
  }
  'agent:thinking-delta': {
    messageId: string
    delta: string
  }
  'agent:usage': {
    messageId: string
    snapshot: import('../session/usage').SessionUsageSnapshot
  }
  'agent:cache-diagnostic': {
    messageId: string
    diagnostic: {
      cacheBreakDetected: boolean
      reason?: string
      suggestion?: string
      tokenDelta?: number
      firstDiffIndex?: number | null
      firstDiffPart?: string | null
      epochId?: string
      expectedReuseTokens?: number
      actualCacheReadTokens?: number
      prefixDiff?: {
        epochId: string
        firstDiffIndex: number | null
        firstDiffPart: string | null
        previousMessageCount: number
        currentMessageCount: number
        commonPrefixBytes: number
        invalidatedSuffixBytes: number
        estimatedInvalidatedTokens: number
        expectedReuseTokens: number
        /** 请求用途标记（压缩摘要等受控内部调用）；主对话为 undefined */
        purpose?: ChatRequestPurpose
        actualCacheReadTokens?: number
      }
    }
  }
  'agent:context-breakdown': {
    sessionId: string
    messageId: string
    /** 五类分项 token,均为本轮 LLM 调用实际发送给模型的拆分估算 */
    breakdown: {
      systemPrompt: number
      skills: number
      tools: number
      messages: number
      other: number
    }
    /** 五项合计,与 usage.promptTokens 同口径对账 */
    totalEstimated: number
    /** API 真实回传的 prompt_tokens(若有,无则 0),用于校验估算偏差 */
    promptTokensActual: number
    /** 时间戳,renderer 用来节流或丢弃过期帧 */
    capturedAt: number
    /** 计算时使用的上下文窗口上限(部分场景需要覆盖 store 默认值) */
    contextLimit?: number
  }
  'agent:compaction-status': {
    sessionId?: string
    messageId: string
    compactionId: string
    phase: 'started' | 'completed' | 'aborted'
    trigger: import('../session/types').CompactionDividerTrigger
    beforePercent?: number
    afterPercent?: number
    beforeTokens?: number
    afterTokens?: number
    contextWindow?: number
    createdAt: number
  }
  'agent:hook-error': {
    messageId: string
    hookEvent: HookEvent
    error: string
  }
  'agent:recovery-state': {
    messageId: string
    state: RendererRecoveryState
  }
  'agent:model-switched': {
    messageId: string
    modelId: string
    fallbackIndex: number
    reason: string
  }
  /** 失败 attempt 的临时流式块应回滚，避免与下一次 attempt 文本重复 */
  'agent:attempt-failed': {
    messageId: string
    attemptId: string
    error: string
  }
  'window:maximize-change': {
    isMaximized: boolean
  }
  'skill:changed': {
    snapshot: SkillCatalogSnapshot
  }
  /** 工作区状态变更广播（PRD §5.1）。主进程是唯一写入方。 */
  'workspace:changed': {
    state: WorkspaceState
  }
  /**
   * @deprecated 不再广播。轮次归属请订阅 `run:snapshot`。
   * 类型保留一版，避免旧 preload 监听方类型报错。
   */
  'agent:turn-state': {
    inProgress: boolean
    sessionId: string | null
  }
  [APP_UPDATE_STATE_CHANGED]: AppUpdateSnapshot
  [BROWSER_SNAPSHOT]: {
    snapshot: BrowserSurfaceSnapshot
  }
  [BROWSER_GUEST_MOUNT]: {
    snapshot: BrowserGuestMountSnapshot
  }
}

/** 所有事件 channel 名称 */
export type IpcEventChannel = keyof IpcEvents

/** 事件监听回调类型 */
export type IpcEventCallback<T extends IpcEventChannel> = (data: IpcEvents[T]) => void
