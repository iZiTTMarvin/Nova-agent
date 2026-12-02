import { extractTextFromContent, isSameMessageOrigin, type ChatMessage } from '../model/types'
import { extractTextFromSerializableContent, type HandoffFact, type SessionMessage } from './types'

export function projectHandoffFactSources(
  messages: readonly ChatMessage[],
  archivedUsers: ReadonlyMap<string, Pick<SessionMessage, 'content'>>
): ChatMessage[] {
  return messages.map(message => {
    const raw = message.role === 'user' && !message.contextInstruction && message.origin && !message.origin.runtimeInputId
      ? archivedUsers.get(message.origin.messageId)
      : undefined
    return raw ? { ...message, content: extractTextFromSerializableContent(raw.content) } : message
  })
}

export function hasHandoffFactSource(fact: HandoffFact, messages: readonly ChatMessage[]): boolean {
  return fact.owner === fact.origin.messageId && fact.value === fact.quote && messages.some(message =>
    isSameMessageOrigin(message.origin, fact.origin) && message.role === 'user' &&
    !message.internal && !message.contextInstruction && extractTextFromContent(message.content).includes(fact.quote)
  )
}
