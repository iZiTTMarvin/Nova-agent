/**
 * 工作区 checkpoint 快照清单查询
 */
import { existsSync, readdirSync } from 'fs'
import { join } from 'path'
import type { CheckpointManifest } from './types'
import { readManifest } from './manifest'

/**
 * 列出指定会话的所有 manifest（按 createdAt 升序）
 */
export function listManifests(
  checkpointRoot: string,
  sessionId: string
): CheckpointManifest[] {
  const sessionDir = join(checkpointRoot, sessionId)
  if (!existsSync(sessionDir)) return []

  const manifests: CheckpointManifest[] = []

  try {
    const entries = readdirSync(sessionDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const manifest = readManifest(checkpointRoot, sessionId, entry.name)
      if (manifest) {
        manifests.push(manifest)
      }
    }
  } catch {
    // 目录读取失败时静默返回空列表
  }

  return manifests.sort((a, b) => a.createdAt - b.createdAt)
}
