import { findNovaTurnChangesForUserMessage } from './LearningChangeHost'
import { ensureLearningDatabaseReady, getLearningKnowledgeReaderOrNull } from './LearningDbHost'

/** 开发终态只提交候选；真实出处是否过期由学习投影读取时核对。 */
export async function recordDevelopmentTurnChanges(input: {
  workspaceRoot: string
  sessionId: string
  userMessageId: string
}): Promise<void> {
  const change = findNovaTurnChangesForUserMessage(input.workspaceRoot, input.sessionId, input.userMessageId)
  if (!change) return
  await ensureLearningDatabaseReady()
  const reader = getLearningKnowledgeReaderOrNull()
  if (!reader) return
  await reader.recordSourceChanges({
    workspaceRoot: input.workspaceRoot,
    devMessageId: change.devMessageId,
    filePaths: change.filePaths.slice(0, 200)
  })
  const { notifyLearningWorkspaceChanged } = await import('./LearningSurfaceHost')
  notifyLearningWorkspaceChanged(input.workspaceRoot)
}
