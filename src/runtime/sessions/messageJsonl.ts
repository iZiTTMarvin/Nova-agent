import { readFileSync } from 'fs'
import { basename, join } from 'path'
import { SessionFileError } from './sessionFileError'
import { SESSION_MESSAGES_FILE, type SessionMessage } from './types'

type MessagesJsonlReadResult =
  | { status: 'missing'; messages: []; content: null }
  | { status: 'empty' | 'valid' | 'trailing-truncated'; messages: SessionMessage[]; content: string }
  | { status: 'middle-corrupt'; line: number; reason: string }
  | { status: 'read-failed'; reason: string }

export function decodeSessionMessageLine(line: string): SessionMessage {
  const value: unknown = JSON.parse(line)
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' ||
      !value.id || !('role' in value) ||
      (value.role !== 'user' && value.role !== 'assistant' && value.role !== 'system' && value.role !== 'tool')) {
    throw new Error('缺少合法的消息 ID 或角色')
  }
  return value as SessionMessage
}

export function inspectSessionMessages(
  filePath: string,
  read: (path: string) => string = path => readFileSync(path, 'utf8')
): MessagesJsonlReadResult {
  let content: string
  try {
    content = read(filePath)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { status: 'missing', messages: [], content: null }
    }
    return { status: 'read-failed', reason: error instanceof Error ? error.message : String(error) }
  }
  if (!content.trim()) return { status: 'empty', messages: [], content }

  const messages: SessionMessage[] = []
  const lines = content.split('\n')
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue
    try {
      messages.push(decodeSessionMessageLine(line))
    } catch (error) {
      if (error instanceof SyntaxError && index === lines.length - 1 && !content.endsWith('\n')) {
        return { status: 'trailing-truncated', messages, content }
      }
      return { status: 'middle-corrupt', line: index + 1, reason: error instanceof Error ? error.message : String(error) }
    }
  }
  return { status: 'valid', messages, content }
}

export function requireReadableMessages(sessionId: string, result: MessagesJsonlReadResult): SessionMessage[] {
  if (result.status === 'middle-corrupt') {
    throw new SessionFileError('corrupt-messages',
      `会话 ${sessionId} 的 messages.jsonl 第 ${result.line} 行损坏: ${result.reason}`)
  }
  if (result.status === 'read-failed') {
    throw new SessionFileError('io-error', `会话 ${sessionId} 的 messages.jsonl 读取失败: ${result.reason}`)
  }
  return result.messages
}

export function readSessionHistory(sessionDir: string): SessionMessage[] {
  return requireReadableMessages(basename(sessionDir), inspectSessionMessages(join(sessionDir, SESSION_MESSAGES_FILE)))
}
