/**
 * IPC channel 名称常量
 * 所有 channel 统一在此定义，避免字符串硬编码
 */

// ── renderer → main（invoke 命令） ──────────────────────

export const PING = 'ping' as const
/** 开发环境：主进程 event-loop lag 快照（仅 dev） */
export const DEV_MAIN_LOOP_LAG_SNAPSHOT = 'dev:main-loop-lag-snapshot' as const
export const DEV_MAIN_LOOP_LAG_RESET = 'dev:main-loop-lag-reset' as const
export const RESUME_TURN = 'resume-turn' as const
export const SUBAGENT_STOP_ALL = 'subagent:stop-all' as const
export const SUBAGENT_INTERACT = 'subagent:interact' as const
export const SEND_MESSAGE = 'send-message' as const
export const INPUT_QUEUE_SUBMIT = 'input-queue:submit' as const
export const INPUT_QUEUE_COMMAND = 'input-queue:command' as const
export const INPUT_QUEUE_CHANGED = 'input-queue:changed' as const
/** Skill 管理 IPC（renderer → main） */
export const SKILL_LIST = 'skill:list' as const
export const SKILL_GET = 'skill:get' as const
export const SKILL_GET_BODY = 'skill:get-body' as const
export const SKILL_CREATE = 'skill:create' as const
export const SKILL_DELETE = 'skill:delete' as const
export const SKILL_IMPORT = 'skill:import' as const
export const SKILL_EXPORT = 'skill:export' as const
export const SKILL_RELOAD = 'skill:reload' as const
export const SKILL_PICK_IMPORT = 'skill:pick-import' as const
/** 应用设置 */
export const SETTINGS_GET = 'settings:get' as const
export const SETTINGS_SET = 'settings:set' as const
/** 目录选择对话框（纯取路径，无会话副作用；用于默认工作区设置） */
export const SETTINGS_PICK_DIRECTORY = 'settings:pick-directory' as const
/** 诊断包导出（保存对话框由主进程负责） */
export const DIAGNOSTICS_EXPORT = 'diagnostics:export' as const
/** 工作区文件搜索（@ 引用候选） */
export const WORKSPACE_SEARCH_FILES = 'workspace:search-files' as const
/** 会话导出 Markdown（剪贴板或存文件） */
export const SESSION_EXPORT_MARKDOWN = 'session:export-markdown' as const
/** 代码索引状态与用户控制 */
export const CODEINDEX_GET_STATUS = 'codeindex:get-status' as const
export const CODEINDEX_REBUILD = 'codeindex:rebuild' as const
export const CODEINDEX_OPEN_DIR = 'codeindex:open-dir' as const
/** 学习表面：投影、节点材料与学习命令 */
export const LEARNING_GET_SURFACE = 'learning:get-surface' as const
export const LEARNING_LIST_CHANGES = 'learning:list-changes' as const
export const LEARNING_USAGE_DIAGNOSTICS = 'learning:usage-diagnostics' as const
export const LEARNING_GET_NODE_MATERIAL = 'learning:get-node-material' as const
export const LEARNING_COMMAND = 'learning:command' as const
export const LEARNING_BUILD = 'learning:build' as const
export const LEARNING_CANCEL_BUILD = 'learning:cancel-build' as const
export const LEARNING_GET_SOURCE = 'learning:get-source' as const
export const LEARNING_GET_WORKSPACE_SLICE = 'learning:get-workspace-slice' as const
export const LEARNING_RUN_PYTHON = 'learning:run-python' as const
export const LEARNING_UPDATE_PROFILE = 'learning:update-profile' as const
export const LEARNING_CLEAR_PROFILE = 'learning:clear-profile' as const
export const LEARNING_DISMISS_PROFILE_ONBOARDING = 'learning:dismiss-profile-onboarding' as const
export const LEARNING_CLEAR_PROJECT = 'learning:clear-project-progress' as const
/** Rules 管理 */
export const RULES_LIST = 'rules:list' as const
export const RULES_READ = 'rules:read' as const
export const RULES_WRITE = 'rules:write' as const
export const RULES_CREATE = 'rules:create' as const
/** Subagents 管理 */
export const SUBAGENTS_LIST = 'subagents:list' as const
export const SUBAGENTS_CREATE = 'subagents:create' as const
export const SUBAGENTS_UPDATE = 'subagents:update' as const
export const SUBAGENTS_SET_ENABLED = 'subagents:set-enabled' as const
export const SUBAGENTS_DELETE = 'subagents:delete' as const
export const CANCEL_EXECUTION = 'cancel-execution' as const
/** 查询 Run 权威快照（snapshot-first） */
export const RUN_GET_SNAPSHOT = 'run:get-snapshot' as const
/** 列出各会话等待用户处理的徽标数据 */
export const RUN_LIST_WAITING = 'run:list-waiting' as const
/** 强制终止仍未退出的 run（grace 超时后） */
export const RUN_FORCE_TERMINATE = 'run:force-terminate' as const
export const SAVE_MODEL_CONFIG = 'save-model-config' as const
export const LOAD_MODEL_CONFIG = 'load-model-config' as const
/** LLM 多服务商注册表 */
export const LOAD_LLM_REGISTRY = 'load-llm-registry' as const
export const SAVE_LLM_REGISTRY = 'save-llm-registry' as const
export const SET_ACTIVE_MODEL = 'set-active-model' as const
export const FETCH_PROVIDER_MODELS = 'fetch-provider-models' as const
export const SET_MODE = 'set-mode' as const
export const ACCEPT_FILE = 'accept-file' as const
export const REJECT_FILE = 'reject-file' as const
export const RESPOND_PERMISSION = 'respond-permission' as const
export const RESPOND_PLAN_REVIEW = 'respond-plan-review' as const
export const RESPOND_ASK_QUESTION = 'respond-ask-question' as const
export const LOAD_SESSIONS = 'load-sessions' as const
export const LOAD_SESSION = 'load-session' as const
export const LOAD_SESSION_MESSAGES = 'load-session-messages' as const
export const CREATE_SESSION = 'create-session' as const
export const DELETE_SESSION = 'delete-session' as const
export const SUBAGENT_LIST_PROJECTIONS = 'subagent:list-projections' as const
export const SUBAGENT_LIST_PROJECTION_SUMMARIES = 'subagent:list-projection-summaries' as const
export const SUBAGENT_GET_PROJECTION = 'subagent:get-projection' as const
export const GET_MESSAGE_DIFFS = 'get-message-diffs' as const
/** 会话级 diff 聚合：跨消息合并净变化 + messageIdByFile 路由表 */
export const GET_SESSION_DIFFS = 'get-session-diffs' as const
/** 会话总览：后台任务列表（含已退出未清理记录） */
export const PROCESS_LIST = 'process:list' as const
/** 会话总览：后台任务日志只读快照（不推进读取游标） */
export const PROCESS_PEEK = 'process:peek' as const
/** 会话总览：终止后台任务（保留记录与输出） */
export const PROCESS_STOP = 'process:stop' as const
export const WINDOW_MINIMIZE = 'window-minimize' as const
export const WINDOW_MAXIMIZE = 'window-maximize' as const
export const WINDOW_CLOSE = 'window-close' as const
export const WINDOW_IS_MAXIMIZED = 'window-is-maximized' as const
export const WINDOW_RENDERER_READY = 'window:renderer-ready' as const
export const WINDOW_BRAND_FRAME_READY = 'window:brand-frame-ready' as const
// ── Workspace 单一事实源（PRD §5.1） ──────────────────────
/** 读取当前工作区状态 */
export const WORKSPACE_GET = 'workspace:get' as const
/** 选择项目（弹文件夹对话框或指定路径），自动创建会话 */
export const WORKSPACE_SELECT_PROJECT = 'workspace:select-project' as const
/** 显式创建新会话 */
export const WORKSPACE_CREATE_SESSION = 'workspace:create-session' as const
/** 删除会话（删除当前会话时自动切到下一条或清空） */
export const WORKSPACE_DELETE_SESSION = 'workspace:delete-session' as const
/** 重命名会话标题 */
export const WORKSPACE_RENAME_SESSION = 'workspace:rename-session' as const
/** 设置会话置顶标记（侧边栏置顶分区） */
export const WORKSPACE_SET_SESSION_PINNED = 'workspace:set-session-pinned' as const
/** 切换当前会话 */
export const WORKSPACE_SELECT_SESSION = 'workspace:select-session' as const
/** 切换运行模式 */
export const WORKSPACE_SET_MODE = 'workspace:set-mode' as const
/** 切换当前会话的权限模式 */
export const WORKSPACE_SET_PERMISSION_MODE = 'workspace:set-permission-mode' as const
/** 设置当前会话的思考强度覆盖（null 清除） */
export const WORKSPACE_SET_REASONING_EFFORT = 'workspace:set-reasoning-effort' as const
/** 设置当前会话的模型（同时回写全局最近选择） */
export const WORKSPACE_SET_SESSION_MODEL = 'workspace:set-session-model' as const
/** 读取当前会话 active plan 的完整 Markdown，用于计划审阅卡 */
export const WORKSPACE_READ_ACTIVE_PLAN = 'workspace:read-active-plan' as const
/** 在系统默认应用中打开当前会话 active plan 文件 */
export const WORKSPACE_OPEN_ACTIVE_PLAN = 'workspace:open-active-plan' as const
/** 在系统文件管理器中打开指定目录（项目根目录） */
export const WORKSPACE_OPEN_DIRECTORY = 'workspace:open-directory' as const
/** 重新生成助手消息（分叉准备：undo 文件 + 倒回 currentLeafId 到父 user） */
/** 切换兄弟分支（LCA 文件 undo + setCurrentLeaf） */
export const WORKSPACE_SWITCH_BRANCH = 'workspace:switch-branch' as const
/** 递增 messagesRevision，触发 renderer 同会话重拉（分叉完成补 branch 元信息 / desync 纠正） */
export const WORKSPACE_BUMP_MESSAGES_REVISION = 'workspace:bump-messages-revision' as const
/** 编辑用户消息并重发（分叉准备：undo 文件 + 倒回 currentLeafId 到分叉点） */
/** 使用 Nova 默认工作区（未选项目时的固定目录），自动创建会话 */
export const WORKSPACE_SELECT_DEFAULT = 'workspace:select-default' as const
/** 查询当前或指定已登记工作区的信任状态 */
export const WORKSPACE_GET_TRUST = 'workspace:get-trust' as const
/** 切换当前或指定已登记工作区的信任状态（可撤销） */
export const WORKSPACE_SET_TRUST = 'workspace:set-trust' as const
// ── Git 上下文（Composer 分支 chip） ──────────────────────
/** 当前工作区 Git 摘要（分支 / 未提交数） */
export const GIT_GET_STATUS = 'git:get-status' as const
/** 本地分支列表（含同一快照的 Git 摘要） */
export const GIT_LIST_BRANCHES = 'git:list-branches' as const
/** 切换分支（结构化 issue 返回） */
export const GIT_SWITCH_BRANCH = 'git:switch-branch' as const
/** 创建并检出新分支 */
export const GIT_CREATE_BRANCH = 'git:create-branch' as const
// ── 存储治理（WS3 后端） ──────────────────────
export const STORAGE_USAGE = 'storage:usage' as const
export const STORAGE_PRUNE_SESSION_CHECKPOINTS = 'storage:prune-session-checkpoints' as const
export const STORAGE_PRUNE_ALL_CHECKPOINTS = 'storage:prune-all-checkpoints' as const
export const STORAGE_DELETE_SESSION = 'storage:delete-session' as const
export const STORAGE_RUN_GC = 'storage:run-gc' as const
// ── 权限持久化规则（PRD §5.2） ──────────────────────
export const PERMISSION_LIST = 'permission:list' as const
export const PERMISSION_UPSERT = 'permission:upsert' as const
export const PERMISSION_DELETE = 'permission:delete' as const
export const PERMISSION_GRANT_SESSION_SCOPE = 'permission:grant-session-scope' as const
export const PERMISSION_GRANT_SESSION_PATH = 'permission:grant-session-path' as const
export const PERMISSION_INSPECT_LEGACY = 'permission:inspect-legacy' as const
export const PERMISSION_IMPORT_LEGACY = 'permission:import-legacy' as const
// ── DiffViewer 批量审阅（PRD §5.3） ──────────────────────
export const ACCEPT_ALL_FILES = 'accept-all-files' as const
export const REJECT_ALL_FILES = 'reject-all-files' as const
/** 跨会话记忆：列出 scope 下 md 文件 */
export const MEMORY_LIST_FILES = 'memory:list-files' as const
export const MEMORY_READ_FILE = 'memory:read-file' as const
export const MEMORY_WRITE_FILE = 'memory:write-file' as const
export const MEMORY_RECONCILE = 'memory:reconcile' as const
export const MEMORY_STATS = 'memory:stats' as const
/** 结构化长期记忆：按 scope 列举记录 / 忘记单条记录 */
export const MEMORY_LIST_ENTRIES = 'memory:list-entries' as const
export const MEMORY_FORGET_ENTRY = 'memory:forget-entry' as const
export const MEMORY_SET_ENTRY_PINNED = 'memory:set-entry-pinned' as const
export const MEMORY_DECIDE_INBOX = 'memory:decide-inbox' as const
export const MEMORY_SNAPSHOT_PREVIEW = 'memory:snapshot-preview' as const
export const MEMORY_CONSOLIDATE = 'memory:consolidate' as const
export const MEMORY_CLEAR_EPISODIC = 'memory:clear-episodic' as const
export const MEMORY_LIST_LEGACY = 'memory:list-legacy' as const
export const MEMORY_DELETE_LEGACY = 'memory:delete-legacy' as const
export const SESSION_SET_MEMORY_OPT_OUT = 'session:set-memory-opt-out' as const
/** 在系统文件管理器中打开当前 scope 记忆目录 */
export const MEMORY_OPEN_DIR = 'memory:open-dir' as const
/** 当前项目：单层目录列举（只读） */
export const FS_LIST_DIRECTORY = 'fs:list-directory' as const
/** 当前项目：文件预览（只读，有大小上限） */
export const FS_READ_FILE_PREVIEW = 'fs:read-file-preview' as const
/** 应用更新状态与用户控制 */
export const GET_APP_UPDATE_STATE = 'app:update:get-state' as const
export const CHECK_APP_UPDATE = 'app:update:check' as const
export const DOWNLOAD_APP_UPDATE = 'app:update:download' as const
export const INSTALL_APP_UPDATE = 'app:update:install' as const
/** 图片落盘：用户上传的 base64 data URL → 主进程写盘 → 返回 nova-image:// URL */
export const IMAGE_SAVE = 'image:save' as const
export const EVIDENCE_READ_ARTIFACT = 'evidence:read-artifact' as const
export const EVIDENCE_OPEN_BROWSER = 'evidence:open-browser' as const
/** 内置浏览器：人工浏览命令（AI 工具不走这些通道） */
export const BROWSER_OPEN = 'browser:open' as const
export const BROWSER_NAVIGATE = 'browser:navigate' as const
export const BROWSER_CLOSE = 'browser:close' as const
export const BROWSER_GET_SNAPSHOT = 'browser:get-snapshot' as const
export const BROWSER_CLAIM = 'browser:claim' as const
export const BROWSER_RELEASE = 'browser:release' as const
/** 用户页 guest 配对上报（多个用户页共享同一 partition，需要界面指认归属） */
export const BROWSER_ATTACH = 'browser:attach' as const
/** 页面观察、操作与截图。脚本只在主进程的隔离世界执行。 */
export const BROWSER_OBSERVE = 'browser:observe' as const
export const BROWSER_ACT = 'browser:act' as const
export const BROWSER_CAPTURE = 'browser:capture' as const

// ── main → renderer（事件推送） ──────────────────────

export const AGENT_MESSAGE_START = 'agent:message-start' as const
export const AGENT_TEXT_DELTA = 'agent:text-delta' as const
export const AGENT_TOOL_CALL_START = 'agent:tool-call-start' as const
export const AGENT_TOOL_CALL_DELTA = 'agent:tool-call-delta' as const
export const AGENT_TOOL_CALL = 'agent:tool-call' as const
export const AGENT_TOOL_OUTPUT_DELTA = 'agent:tool-output-delta' as const
export const AGENT_TOOL_RESULT = 'agent:tool-result' as const
export const AGENT_PERMISSION_REQUEST = 'agent:permission-request' as const
export const AGENT_ASK_QUESTION_REQUEST = 'agent:ask-question-request' as const
export const AGENT_ASK_QUESTION_RESOLVED = 'agent:ask-question-resolved' as const
export const AGENT_DIFF_UPDATE = 'agent:diff-update' as const
export const AGENT_TODOS_UPDATED = 'agent:todos-updated' as const
export const AGENT_ERROR = 'agent:error' as const
export const AGENT_MESSAGE_END = 'agent:message-end' as const
export const AGENT_THINKING_DELTA = 'agent:thinking-delta' as const
export const AGENT_USAGE = 'agent:usage' as const
export const AGENT_CONTEXT_BREAKDOWN = 'agent:context-breakdown' as const
export const AGENT_COMPACTION_STATUS = 'agent:compaction-status' as const
export const AGENT_HOOK_ERROR = 'agent:hook-error' as const
export const AGENT_RECOVERY_STATE = 'agent:recovery-state' as const
export const AGENT_MODEL_SWITCHED = 'agent:model-switched' as const
/** 某次模型 attempt 失败（将重试/切 fallback）；renderer 应丢弃该 attempt 临时流式块 */
export const AGENT_ATTEMPT_FAILED = 'agent:attempt-failed' as const
/** RunCoordinator 权威快照推送（带 sequence） */
export const RUN_SNAPSHOT = 'run:snapshot' as const
/** 工作区代码索引状态投影（带单调 sequence） */
export const CODEINDEX_STATUS = 'codeindex:status' as const
/** Child relation 已持久化；renderer 收到后重拉权威投影。 */
export const SUBAGENT_LINKED = 'subagent:linked' as const
/** 后台任务状态变更（登记/退出/移除，100ms 合并）；renderer 收到后重拉 process:list。 */
export const PROCESS_CHANGED = 'process:changed' as const
/** 学习投影失效通知；Renderer 收到后按 sessionId 重拉权威投影。 */
export const LEARNING_SURFACE_CHANGED = 'learning:surface-changed' as const
export const WINDOW_MAXIMIZE_CHANGE = 'window:maximize-change' as const
export const SKILL_CHANGED = 'skill:changed' as const
/** 工作区状态变更广播（PRD §5.1） */
export const WORKSPACE_CHANGED = 'workspace:changed' as const
/** 主进程应用更新状态投影 */
export const APP_UPDATE_STATE_CHANGED = 'app:update:state-changed' as const
/** 内置浏览器页面状态投影（小字段；宿主是唯一写入方） */
export const BROWSER_SNAPSHOT = 'browser:snapshot' as const
/** renderer 挂载 webview 所需的 guest 描述（partition / 可见性） */
export const BROWSER_GUEST_MOUNT = 'browser:guest-mount' as const
