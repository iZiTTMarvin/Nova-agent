/**
 * workspaceDispatcher — workspace:changed 事件的唯一副作用入口（PRD §5.1）
 *
 * 数据流（单向，无乐观更新）：
 *   UI action → useWorkspaceStore.selectXxx（转发 IPC）
 *     → 主进程 WorkspaceService 操作 → workspace:changed 广播
 *       → 本 dispatcher 把状态分发到各自的可重建 Renderer 投影
 *
 * 这是消除 split-brain 的关键：各职责 store 不再互相反向 import，
 * 而是由本模块统一在工作区变更时做必要的派生同步。
 * workspace store 的 action 发起 IPC 后不做乐观更新，统一等广播回来再分发，
 * 保证只有一个数据流方向，无双重分发歧义。
 */
import type { WorkspaceState } from '../../shared/workspace/types'
import { useWorkspaceStore } from './useWorkspaceStore'
import { useChatStore } from './useChatStore'
import { useSettingsStore } from './useSettingsStore'
import { useAgentStore } from './useAgentStore'
import { useSubagentProjectionStore } from '../features/subagents/projection'
import { useCodeIndexStore } from './useCodeIndexStore'
import { useRunStore } from './useRunStore'
import { useFileTreeStore } from '../features/inspector/useFileTreeStore'
import { useTodoStore } from '../features/todo/useTodoStore'
import { useBackgroundTaskStore } from '../features/background-tasks/useBackgroundTaskStore'
import { pruneInterfaceStateSessions } from '../lib/interfaceStateOutbox'

/** 上一次处理的 currentSessionId，用于判断是否需要 resetAgentRuntime */
let lastDispatchedSessionId: string | null | undefined = undefined
let lastDispatchedState: WorkspaceState | null = null
let activeCleanup: (() => void) | null = null

function sameWorkspaceState(a: WorkspaceState | null, b: WorkspaceState): boolean {
  if (!a || !b || !Array.isArray(b.availableSessions)) return false
  if (
    a.currentProjectPath !== b.currentProjectPath ||
    a.currentSessionId !== b.currentSessionId ||
    a.defaultWorkspacePath !== b.defaultWorkspacePath ||
    a.currentMode !== b.currentMode ||
    a.reasoningEffortOverride !== b.reasoningEffortOverride ||
    a.activeModelRef?.providerId !== b.activeModelRef?.providerId ||
    a.activeModelRef?.modelEntryId !== b.activeModelRef?.modelEntryId ||
    a.messagesRevision !== b.messagesRevision ||
    a.availableSessions.length !== b.availableSessions.length
  ) {
    return false
  }
  for (let i = 0; i < a.availableSessions.length; i++) {
    const sa = a.availableSessions[i]!
    const sb = b.availableSessions[i]!
    if (
      sa.id !== sb.id ||
      sa.kind !== sb.kind ||
      sa.workspaceRoot !== sb.workspaceRoot ||
      sa.createdAt !== sb.createdAt ||
      sa.updatedAt !== sb.updatedAt ||
      sa.title !== sb.title ||
      sa.pinned !== sb.pinned ||
      sa.mode !== sb.mode ||
      sa.permissionMode !== sb.permissionMode ||
      sa.messageCount !== sb.messageCount ||
      sa.memoryOptOut !== sb.memoryOptOut ||
      sa.loadError !== sb.loadError ||
      sa.memorySnapshot?.capturedAt !== sb.memorySnapshot?.capturedAt ||
      sa.memorySnapshot?.globalCoreCount !== sb.memorySnapshot?.globalCoreCount ||
      sa.memorySnapshot?.projectCoreCount !== sb.memorySnapshot?.projectCoreCount ||
      sa.memorySnapshot?.omittedCoreCount !== sb.memorySnapshot?.omittedCoreCount
    ) {
      return false
    }
    if (sa.kind === 'primary' && sb.kind === 'primary') {
      if (sa.isDraft !== sb.isDraft) return false
    } else if (sa.kind === 'subagent' && sb.kind === 'subagent') {
      if (
        sa.subagent.lineage.parentSessionId !== sb.subagent.lineage.parentSessionId ||
        sa.subagent.lineage.depth !== sb.subagent.lineage.depth ||
        sa.subagent.profile.profileId !== sb.subagent.profile.profileId ||
        sa.subagent.profile.name !== sb.subagent.profile.name ||
        sa.subagent.profile.permissionCeiling !== sb.subagent.profile.permissionCeiling
      ) {
        return false
      }
    }
  }
  return true
}

/**
 * 分发工作区状态变更到各职责 store。
 * - workspace: 更新事实源（applyWorkspaceState）
 * - chat: 同步 sessions 列表 + currentSessionId，按需重载消息
 * - settings: 同步 currentProject/currentMode 镜像
 * - code index: 切换当前工作区桶并补拉权威快照
 * - file tree: 工作区变化时清空旧目录与预览选择
 * - agent: 会话切换时清空挂起的权限弹窗
 */
export function dispatchWorkspaceChange(state: WorkspaceState): void {
  if (!state) return
  const wasInitialized = useWorkspaceStore.getState().initialized
  if (wasInitialized && sameWorkspaceState(lastDispatchedState, state)) {
    return
  }
  const previousSessions = lastDispatchedState?.availableSessions
  lastDispatchedState = state
  const sessionChanged = lastDispatchedSessionId !== state.currentSessionId
  const previousWorkspaceRoot = useCodeIndexStore.getState().currentWorkspaceRoot
  const workspaceChanged = previousWorkspaceRoot !== state.currentProjectPath

  // 0. workspace store：更新事实源（幂等）
  useWorkspaceStore.setState({ ...state, initialized: true, initError: null })
  useSubagentProjectionStore.getState().syncSessionList(state.availableSessions)
  if (workspaceChanged) useFileTreeStore.getState().reset()

  // 精确按「从前一份列表中消失的会话 ID」回收缓存，既覆盖删建并发，也不误伤尚未入表的新子代理
  if (Array.isArray(previousSessions) && previousSessions.length > 0 && Array.isArray(state.availableSessions)) {
    const nextIds = new Set(state.availableSessions.map(s => s.id))
    if (state.currentSessionId) nextIds.add(state.currentSessionId)
    const deletedIds = new Set<string>()
    for (const prev of previousSessions) {
      if (!nextIds.has(prev.id)) deletedIds.add(prev.id)
    }
    if (deletedIds.size > 0) {
      useRunStore.getState().pruneDeletedSessions(deletedIds)
      useTodoStore.getState().pruneSessions(deletedIds)
      useBackgroundTaskStore.getState().pruneSessions(deletedIds)
      pruneInterfaceStateSessions(deletedIds)
    }
  }

  // 1. chat store：同步 sessions + currentSessionId（内部按需重载消息）
  useChatStore.getState().syncFromWorkspace({
    currentSessionId: state.currentSessionId,
    availableSessions: state.availableSessions,
    messagesRevision: state.messagesRevision
  })

  // 2. settings store：同步镜像（currentProject / currentMode）
  useSettingsStore.getState().syncFromWorkspace(state.currentProjectPath, state.currentMode)
  useCodeIndexStore.getState().syncWorkspace(state.currentProjectPath, {
    resetForSessionChange: sessionChanged,
    refreshStatus: wasInitialized && (sessionChanged || workspaceChanged)
  })

  // 3. agent store：会话切换时清空挂起权限投影。
  // snapshot-first 恢复由 chat store 的单一 hydration 流程完成，避免重复拉取与顺序竞争。
  if (sessionChanged) {
    useAgentStore.getState().resetAgentRuntime()
    useSettingsStore.getState().resetSessionUsage(state.currentSessionId)
    lastDispatchedSessionId = state.currentSessionId
  }
}

/**
 * 启动 dispatcher：订阅 workspace:changed 事件。
 * 幂等返回当前活跃句柄；清理后支持重新挂载订阅，旧句柄不会使后续新绑定失效。
 */
export function startWorkspaceDispatcher(): () => void {
  if (activeCleanup) return activeCleanup

  const unsubEvent = window.api.on('workspace:changed', (data) => {
    dispatchWorkspaceChange(data.state)
  })

  let cleaned = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    if (activeCleanup === cleanup) {
      activeCleanup = null
    }
    unsubEvent()
  }
  activeCleanup = cleanup
  return cleanup
}

/** 重置 dispatcher 内部状态。供测试使用。 */
export function resetWorkspaceDispatcherForTests(): void {
  lastDispatchedSessionId = undefined
  lastDispatchedState = null
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
}
