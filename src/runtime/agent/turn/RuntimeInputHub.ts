import type { RuntimeInputBlock } from '../../../shared/session/types'
import type { ChatMessage } from '../../model/types'
import { projectRuntimeInput } from '../../sessions/conversationContext'
import type { SessionInputQueueStore } from './SessionInputQueueStore'

type Boundary = { readonly messageId: string; readonly afterStep: number }
type Receiver = (boundary: Boundary) => Promise<readonly ChatMessage[]>

export class RuntimeInputHub {
  constructor(private readonly queue: Pick<SessionInputQueueStore, 'listPendingSteer' | 'removeConsumed'>) {}

  createReceiver(options: {
    readonly sessionId: string
    readonly isExecutionCurrent: () => boolean
    readonly persistence: {
      readonly persist: (messageId: string, input: RuntimeInputBlock) => void
      readonly nextOrder: (boundary: Boundary) => number
    }
    readonly sources: {
      readonly recovery: readonly RuntimeInputBlock[]
      readonly notifications: Receiver
      readonly goal?: Receiver
    }
    readonly resolveImageUrl?: (url: string) => string
  }): Receiver {
    const { sessionId, isExecutionCurrent, persistence, sources, resolveImageUrl } = options
    let recovery = sources.recovery
    return async boundary => {
      if (!isExecutionCurrent()) return []
      const messages: ChatMessage[] = []
      const commit = (block: RuntimeInputBlock): void => {
        persistence.persist(boundary.messageId, block)
        messages.push(projectRuntimeInput(block, boundary.messageId, resolveImageUrl))
      }
      recovery.forEach(commit)
      recovery = []
      messages.push(...await sources.notifications(boundary))
      if (!isExecutionCurrent()) return messages

      const consumed: string[] = []
      try {
        let order = persistence.nextOrder(boundary)
        for (const item of this.queue.listPendingSteer(sessionId)) {
          commit({
            type: 'runtime_input', version: 2, inputKind: 'user_steering',
            submissionId: item.submissionId, actor: item.actor ?? 'user',
            content: item.content, ...(item.imageRefs ? { imageRefs: item.imageRefs } : {}),
            afterStep: boundary.afterStep, order: order++
          })
          consumed.push(item.id)
        }
      } finally {
        if (consumed.length) this.queue.removeConsumed(sessionId, consumed)
      }
      if (sources.goal) messages.push(...await sources.goal(boundary))
      return messages
    }
  }
}
