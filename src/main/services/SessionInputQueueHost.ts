import { SessionInputQueueStore } from '../../runtime/agent/turn/SessionInputQueueStore'
import { ImageStore } from '../../runtime/storage/ImageStore'
import { getSessionActiveMessages } from '../../runtime/sessions/tree'
import { selectLatestEffectiveRunOnActiveBranch } from '../../shared/run/canResume'
import type { InputQueuePauseReason } from '../../shared/session/inputQueue'
import type { MessageBlock } from '../../shared/session/types'
import { getSessionStore } from './SessionStoreHost'
import { getRunCoordinator } from './RunCoordinatorHost'

const queuesByStore = new WeakMap<ReturnType<typeof getSessionStore>, SessionInputQueueStore>()

export function getSessionInputQueue(store = getSessionStore()): SessionInputQueueStore {
  let queue = queuesByStore.get(store)
  if (!queue) {
    const dir = store.getSessionsDir()
    const images = new ImageStore(dir)
    queue = new SessionInputQueueStore(dir, (sessionId, refs) => {
      if (!refs.length) return
      const candidates = new Set(refs.map(ref => ref.dataUrl))
      const retainReferenced = (blocks: readonly MessageBlock[] = []): void => {
        for (const block of blocks) {
          if (block.type === 'image') candidates.delete(block.dataUrl)
          if (block.type === 'runtime_input' && block.inputKind === 'user_steering') {
            for (const ref of block.imageRefs ?? []) candidates.delete(ref.dataUrl)
          }
        }
      }
      const session = store.load(sessionId)
      if (!session) return
      for (const message of session.messages) retainReferenced(message.blocks)
      for (const run of getRunCoordinator().listSnapshotsForSession(sessionId)) retainReferenced(run.turnDraft?.blocks)
      for (const url of candidates) {
        try { images.discardQueuedCopy(sessionId, url) } catch (error) {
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
  const collect = (blocks: readonly MessageBlock[] = []) => {
    for (const block of blocks) if (block.type === 'runtime_input' && block.inputKind === 'user_steering') {
      steeringIds.add(block.submissionId)
    }
  }
  const messageIds = new Set<string>()
  const acceptedMessageIds = new Set<string>()
  for (const message of session.messages) {
    collect(message.blocks)
    if (message.role === 'user') messageIds.add(message.id)
    if (message.role === 'assistant') {
      const acceptedId = message.userDelivery?.userMessageId ?? message.parentId
      if (acceptedId) acceptedMessageIds.add(acceptedId)
    }
  }
  for (const run of runs) {
    collect(run.turnDraft?.blocks)
    const acceptedId = run.turnDraft?.userDelivery?.userMessageId
    if (acceptedId) acceptedMessageIds.add(acceptedId)
  }
  return { steeringIds, messageIds, acceptedMessageIds, pauseReason } as const
}
