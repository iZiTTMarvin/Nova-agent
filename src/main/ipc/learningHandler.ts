/**
 * 学习表面 IPC Handler
 * 纯 IPC 适配层：Renderer 只提交未知载荷，会话身份与项目归属一律由主进程从
 * SessionStore 解析；学习命令经 LearningSurfaceHost 校验后交接给受信任教练 turn。
 */
import { BrowserWindow } from 'electron'
import { handle } from './secureIpc'
import {
  LEARNING_COMMAND,
  LEARNING_BUILD,
  LEARNING_CANCEL_BUILD,
  LEARNING_GET_SOURCE,
  LEARNING_GET_WORKSPACE_SLICE,
  LEARNING_RUN_PYTHON,
  LEARNING_GET_NODE_MATERIAL,
  LEARNING_GET_SURFACE,
  LEARNING_LIST_CHANGES,
  LEARNING_USAGE_DIAGNOSTICS,
  LEARNING_SURFACE_CHANGED,
  LEARNING_UPDATE_PROFILE,
  LEARNING_CLEAR_PROFILE,
  LEARNING_DISMISS_PROFILE_ONBOARDING,
  LEARNING_CLEAR_PROJECT
} from '../../shared/ipc/channels'
import type { ModelClient } from '../../runtime/model/ModelClient'
import { ImageStore } from '../../runtime/storage/ImageStore'
import { getSessionStore } from '../services/SessionStoreHost'
import { resolveSessionModelConfig } from '../services/sessionModelConfig'
import { createModelClient } from '../services/createModelClient'
import { readLearningUsageDiagnostics } from '../learning/LearningUsageDiagnostics'
import { runLearningPython } from '../learning/PythonSandboxHost'
import {
  loadLearningNodeMaterial,
  loadLearningSource,
  loadLearningWorkspaceSlice,
  listLearningChanges,
  startLearningBuild,
  stopLearningBuild,
  loadLearningSurface,
  setLearningSurfaceBroadcaster,
  submitLearningSurfaceCommand,
  updateLearningProfile,
  clearLearningProfile,
  dismissLearningProfileOnboarding,
  clearLearningProjectProgress
} from '../learning/LearningSurfaceHost'

export function registerLearningHandler(
  getMainWindow: () => BrowserWindow | null,
  getModelClient: () => ModelClient | null,
  getImageStore: () => ImageStore
): void {
  setLearningSurfaceBroadcaster((sessionId: string | null, workspaceRoot: string) => {
    const window = getMainWindow()
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
    window.webContents.send(LEARNING_SURFACE_CHANGED, { sessionId, workspaceRoot })
  })

  handle(LEARNING_BUILD, async (_event, params: { sessionId: string; nodeId?: string }) => {
    const session = getSessionStore().loadMetadata(params.sessionId)
    const sessionConfig = session ? resolveSessionModelConfig(session) : null
    const model = sessionConfig ? createModelClient(sessionConfig) : getModelClient()
    return startLearningBuild(params.sessionId, model, params.nodeId)
  })
  handle(LEARNING_CANCEL_BUILD, async (_event, params: { sessionId: string }) => stopLearningBuild(params.sessionId))
  handle(LEARNING_GET_SOURCE, async (_event, params: { sessionId: string; nodeId: string; receiptId: string }) =>
    loadLearningSource(params.sessionId, params.nodeId, params.receiptId))
  handle(LEARNING_GET_WORKSPACE_SLICE, async (_event, params: { sessionId: string; fileRef: string }) =>
    loadLearningWorkspaceSlice(params.sessionId, params.fileRef))
  handle(LEARNING_RUN_PYTHON, async (_event, params: { sessionId: string; code: string; trace?: boolean; maxSteps?: number; stdin?: string }) => {
    const session = getSessionStore().loadMetadata(params.sessionId)
    if (!session || session.mode !== 'learn') {
      return {
        ok: false as const,
        stdout: '',
        stderr: '',
        error: '仅学习会话可运行离线 Python 沙箱',
        errorLine: null,
        steps: [],
        durationMs: 0
      }
    }
    return runLearningPython({
      code: params.code,
      trace: params.trace,
      maxSteps: params.maxSteps,
      stdin: params.stdin
    })
  })

  handle(LEARNING_GET_SURFACE, async (_event, params: { sessionId: string }) => {
    return loadLearningSurface(params.sessionId)
  })

  handle(LEARNING_LIST_CHANGES, async (_event, params: { sessionId: string }) => {
    return listLearningChanges(params.sessionId)
  })

  handle(LEARNING_USAGE_DIAGNOSTICS, async () => readLearningUsageDiagnostics())

  handle(LEARNING_GET_NODE_MATERIAL, async (_event, params: { sessionId: string; nodeId: string }) => {
    return loadLearningNodeMaterial(params.sessionId, params.nodeId)
  })

  handle(LEARNING_COMMAND, async (_event, params: { sessionId: string; command: unknown }) => {
    return submitLearningSurfaceCommand(
      { sessionId: params.sessionId, command: params.command },
      { getMainWindow, getModelClient, getImageStore }
    )
  })
  handle(LEARNING_UPDATE_PROFILE, async (_event, params: { sessionId: string; update: unknown }) =>
    updateLearningProfile(params.sessionId, params.update))
  handle(LEARNING_CLEAR_PROFILE, async (_event, params: { sessionId: string }) =>
    clearLearningProfile(params.sessionId))
  handle(LEARNING_DISMISS_PROFILE_ONBOARDING, async (_event, params: { sessionId: string }) =>
    dismissLearningProfileOnboarding(params.sessionId))
  handle(LEARNING_CLEAR_PROJECT, async (_event, params: { sessionId: string }) =>
    clearLearningProjectProgress(params.sessionId))
}
