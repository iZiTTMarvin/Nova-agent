import { SessionInputQueueStore } from '../../runtime/agent/turn/SessionInputQueueStore'
import { ImageStore } from '../../runtime/storage/ImageStore'
import { getSessionActiveMessages } from '../../runtime/sessions/tree'
import { selectLatestEffectiveRunOnActiveBranch } from '../../shared/run/canResume'
import type { InputQueuePauseReason } from '../../shared/session/inputQueue'
import { getSessionStore } from './SessionStoreHost'
import { getRunCoordinator } from './RunCoordinatorHost'

const queuesByStore = new WeakMap<ReturnType<typeof getSessionStore>, SessionInputQueueStore>()

export function getSessionInputQueue(store = getSessionStore()): SessionInputQueueStore {
  let queue = queuesByStore.get(store)
  if (!queue) {
    const dir = store.getSessionsDir()
    const images = new ImageStore(dir)
    queue = new SessionInputQueueStore(dir, (sessionId, refs) => {
      for (const ref of refs) {
        try { images.discardQueuedCopy(sessionId, ref.dataUrl) } catch (error) {
          console.error('[SessionInputQueueHost] 清理图片失败:', error)
        }
      }
    })
    queuesByStore.set(store, queue)
  }
  return queue
}

export function pauseSessionInputQueue(sessionId: string, reason: InputQueuePauseReason, store?: ReturnType<typeof getSessionStore>): void {
  try { getSessionInputQueue(store).pause(sessionId, reason) } catch (error) {
    console.error('[SessionInputQueueHost] 暂停队列失败:', error)
  }
}

export function readSessionInputFacts(sessionId: string) {
  const session = getSessionStore().load(sessionId)
  if (!session) return
  const runs = getRunCoordinator().listSnapshotsForSession(sessionId)
  const latest = selectLatestEffectiveRunOnActiveBranch(runs, new Set(getSessionActiveMessages(session).map(m => m.id)))
  const pauseReason = latest?.status === 'interrupted' ? 'run_interrupted'
    : latest?.status === 'cancelled' ? 'user_stopped'
      : latest?.status === 'failed' ? 'run_failed' : undefined
  const steeringIds = new Set<string>()
  const collect = (blocks: readonly import('../../shared/session/types').MessageBlock[] = []) => {
    for (const block of blocks) if (block.type === 'runtime_input' && block.inputKind === 'user_steering') {
      steeringIds.add(block.submissionId)
    }
  }
  for (const message of session.messages) collect(message.blocks)
  for (const run of runs) collect(run.turnDraft?.blocks)
  return { steeringIds, messageIds: new Set(session.messages.map(message => message.id)), pauseReason } as const
}
