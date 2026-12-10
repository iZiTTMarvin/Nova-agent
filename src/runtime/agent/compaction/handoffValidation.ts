import { createHash } from 'crypto'
import { extractTextFromContent, isSameMessageOrigin, type ChatMessage } from '../../model/types'
import { hasHandoffFactSource, parseStructuredHandoff, type HandoffFact, type StructuredHandoff } from '../../sessions'

function parseRawCandidateObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed)
  try {
    const parsed: unknown = JSON.parse(fenced ? fenced[1] : trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function parseCandidate(text: string): StructuredHandoff | null {
  const obj = parseRawCandidateObject(text)
  return obj ? parseStructuredHandoff(obj) : null
}

/** 从单次压缩 JSON 候选中提取可选的折叠条目简报；缺省或非法时返回 null（不阻塞结构化交接校验）。 */
export function extractEntryStubFromCandidate(text: string): string | null {
  const obj = parseRawCandidateObject(text)
  if (!obj) return null
  const stub = obj.entryStub
  if (typeof stub !== 'string') return null
  const trimmed = stub.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** 模型未输出 entryStub 时的确定性提取降级，避免发起第二次摘要请求并保留条目 touchedFiles 渲染。 */
export function buildFallbackEntryStub(
  messages: readonly ChatMessage[],
  handoff: StructuredHandoff
): string | null {
  const pick = (text: string | undefined, maxChars: number): string => {
    const trimmed = text?.trim().replace(/\s+/g, ' ') ?? ''
    if (!trimmed || trimmed === '(none)' || trimmed === '·') return ''
    return trimmed.slice(0, maxChars)
  }
  const summary = pick(handoff.progress, 80) || pick(handoff.goal, 80)
  if (summary) return summary
  const firstUser = messages.find(
    m => m.role === 'user' && !m.internal && !m.contextInstruction
  )
  const userSnippet = firstUser ? pick(extractTextFromContent(firstUser.content), 80) : ''
  return userSnippet || null
}

/** 必需原句由程序填入；模型提供的事实仍须逐项核验，不覆盖冲突字段。 */
export function completeHandoff(text: string, messages: readonly ChatMessage[], required: readonly HandoffFact[], previous: readonly HandoffFact[]): StructuredHandoff | null {
  const candidate = parseCandidate(text)
  if (!candidate) return null
  const ids = new Set(candidate.facts.map(fact => fact.id))
  candidate.facts.push(...required.filter(fact => !ids.has(fact.id)))
  return validateHandoff(JSON.stringify(candidate), messages, required, previous)
}

/** 原始用户约束逐句保留；模型不能自行缩减必需集合。 */
export function collectRequiredFacts(messages: readonly ChatMessage[], previous: readonly HandoffFact[]): HandoffFact[] {
  const facts = new Map(previous.filter(fact => fact.required).map(fact => [fact.id, fact]))
  const task = messages.find(message => message.role === 'user' && !message.internal && !message.contextInstruction)
  for (const message of messages) {
    if (message.role !== 'user' || message.internal || message.contextInstruction || !message.origin) continue
    const text = extractTextFromContent(message.content)
    const steering = !!message.origin.runtimeInputId
    const sentences = (steering ? [text] : text.split(/\n|(?<=[。！？])\s*/u)).map(line => line.trim()).filter(Boolean)
    for (const [index, quote] of sentences.entries()) {
      const constraint = /必须|禁止|不得|不要|务必|要求|约束|保留|记住|校验|\b(must|never|required|constraint|remember)\b/i.test(quote)
      if (!steering && !constraint && (message !== task || index !== 0)) continue
      const category = constraint ? 'constraint' : 'task'
      const id = createHash('sha256').update(JSON.stringify([message.origin, category, quote])).digest('hex').slice(0, 24)
      facts.set(id, { id, category, owner: message.origin.messageId, value: quote, quote, origin: { ...message.origin }, required: true })
    }
  }
  return [...facts.values()]
}

export function validateHandoff(text: string, messages: readonly ChatMessage[], required: readonly HandoffFact[], previous: readonly HandoffFact[]): StructuredHandoff | null {
  const doc = parseCandidate(text)
  if (!doc) return null
  const same = (a: HandoffFact, b: HandoffFact): boolean => a.id === b.id && a.category === b.category && a.owner === b.owner && a.value === b.value && a.quote === b.quote && a.required === b.required && isSameMessageOrigin(a.origin, b.origin)
  if (required.some(fact => !doc.facts.some(candidate => same(candidate, fact)))) return null
  for (const fact of doc.facts) {
    if (previous.some(old => same(old, fact))) continue
    if (!hasHandoffFactSource(fact, messages)) return null
  }
  return doc
}
