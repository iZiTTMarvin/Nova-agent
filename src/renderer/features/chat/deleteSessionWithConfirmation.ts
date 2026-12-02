import type { PrimarySession, Session } from '../../../shared/session/types'
import { SESSION_PLACEHOLDER_TITLE } from '../../../shared/session/title'
import { confirmDialog } from '../confirm/confirmDialog'

interface DeleteSessionWithConfirmationParams {
  session: PrimarySession
  sessions: readonly Session[]
  deleteSession: (sessionId: string) => Promise<void>
}

export async function deleteSessionWithConfirmation({
  session,
  sessions,
  deleteSession
}: DeleteSessionWithConfirmationParams): Promise<boolean> {
  const title = (session.title ?? '').trim() || SESSION_PLACEHOLDER_TITLE
  const hasDuplicateTitle = sessions.some(candidate =>
    candidate.kind === 'primary' &&
    candidate.id !== session.id &&
    ((candidate.title ?? '').trim() || SESSION_PLACEHOLDER_TITLE) === title
  )
  const createdAt = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric'
  }).format(session.createdAt)
  const response = await confirmDialog({
    type: 'warning',
    title: `删除“${title}”？`,
    message: '删除后无法恢复。',
    detail: hasDuplicateTitle ? `工作区：${session.workspaceRoot}\n创建日期：${createdAt}` : undefined,
    buttons: ['取消', '删除'],
    defaultId: 0,
    cancelId: 0
  })
  if (response !== 1) return false

  try {
    await deleteSession(session.id)
    return true
  } catch (error) {
    await confirmDialog({
      type: 'error',
      title: '无法删除会话',
      message: error instanceof Error ? error.message : '删除会话失败',
      detail: '请先停止该会话的任务，再重试删除。',
      buttons: ['确定'],
      defaultId: 0,
      cancelId: 0
    })
    return false
  }
}
