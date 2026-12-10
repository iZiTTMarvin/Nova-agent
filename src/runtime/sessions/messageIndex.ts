/**
 * 大会话消息索引 — messageId → offset / parentId / activeDepth
 *
 * 热追加路径只维护索引增量，避免每次 append 全量扫 messages.jsonl。
 * 索引文件损坏时可从 jsonl 全量重建。
 */
import * as fs from 'fs'
import * as path from 'path'
import type { SessionMessage } from './types'

/** 单条消息在索引中的元信息（不含正文） */
export interface MessageIndexEntry {
  /** 该行在 messages.jsonl 中的字节偏移（UTF-8） */
  offset: number
  /** 该行字节长度（含末尾 \\n） */
  length: number
  parentId: string | null
  /** 在激活路径上的深度（根=0）；非激活分支节点为 -1 */
  activeDepth: number
}

/** 磁盘上的索引快照 */
export interface MessageIndexSnapshot {
  version: 1
  /** 当前激活叶子；与 session.json.currentLeafId 对齐 */
  currentLeafId: string | null
  /** 激活路径长度（= messageCount） */
  activeCount: number
  /** messages.jsonl 总字节数（用于校验是否过期） */
  fileSize: number
  entries: Record<string, MessageIndexEntry>
}

export const SESSION_MESSAGE_INDEX_FILE = 'messages.index.json'

/**
 * 从已解析的消息数组重建索引。
 * offsets 需与 jsonl 实际字节布局一致（每行 JSON.stringify(msg) + '\\n'）。
 */
export function buildMessageIndex(
  messages: SessionMessage[],
  currentLeafId: string | null
): MessageIndexSnapshot {
  const entries: Record<string, MessageIndexEntry> = {}
  let offset = 0

  for (const msg of messages) {
    const line = JSON.stringify(msg) + '\n'
    const length = Buffer.byteLength(line, 'utf8')
    entries[msg.id] = {
      offset,
      length,
      parentId: msg.parentId ?? null,
      activeDepth: -1
    }
    offset += length
  }

  // 沿激活路径回填 depth
  const activeIds: string[] = []
  let id: string | null = currentLeafId
  const seen = new Set<string>()
  while (id !== null && entries[id] && !seen.has(id)) {
    seen.add(id)
    activeIds.push(id)
    id = entries[id].parentId
  }
  activeIds.reverse()
  for (let depth = 0; depth < activeIds.length; depth++) {
    const entry = entries[activeIds[depth]!]
    if (entry) entry.activeDepth = depth
  }

  return {
    version: 1,
    currentLeafId,
    activeCount: activeIds.length,
    fileSize: offset,
    entries
  }
}

/** 读索引；优先 meta+entries.jsonl，回退 legacy 整文件 JSON */
export function loadMessageIndex(sessionDir: string): MessageIndexSnapshot | null {
  const metaPath = path.join(sessionDir, 'messages.index.meta.json')
  const entriesPath = path.join(sessionDir, 'messages.index.entries.jsonl')
  const legacyPath = path.join(sessionDir, SESSION_MESSAGE_INDEX_FILE)

  if (fs.existsSync(metaPath) && fs.existsSync(entriesPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        version: number
        currentLeafId: string | null
        activeCount: number
        fileSize: number
      }
      if (meta.version !== 1) return null
      const entries: Record<string, MessageIndexEntry> = {}
      const raw = fs.readFileSync(entriesPath, 'utf8')
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try {
          const row = JSON.parse(line) as MessageIndexEntry & { id: string }
          const { id, ...entry } = row
          entries[id] = entry
        } catch {
          /* skip bad line */
        }
      }
      return {
        version: 1,
        currentLeafId: meta.currentLeafId,
        activeCount: meta.activeCount,
        fileSize: meta.fileSize,
        entries
      }
    } catch {
      /* fall through to legacy */
    }
  }

  if (!fs.existsSync(legacyPath)) return null
  try {
    const raw = JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as MessageIndexSnapshot
    if (raw.version !== 1 || typeof raw.entries !== 'object' || !raw.entries) return null
    return raw
  } catch {
    return null
  }
}

/**
 * 校验索引与 jsonl 文件大小是否一致；不一致则视为过期。
 */
export function isIndexFresh(index: MessageIndexSnapshot, jsonlFileSize: number): boolean {
  return index.fileSize === jsonlFileSize
}
