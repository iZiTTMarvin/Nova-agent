/**
 * 按主会话树分配并占用子代理名字的唯一写入 Owner。
 * 每棵主会话树首次分配时从持久化会话摘要一次性同步水合，之后仅在进程内维护占用与近期色相窗口。
 */
import { pickSubagentNickname } from '../../shared/subagents'
import type { InternalSessionSummary } from '../sessions/types'

export interface SubagentNicknameAllocatorDeps {
  /** 读取持久化会话摘要用于冷启动水合；仅在每棵主会话树首次使用时调用一次。 */
  readonly listSessions: () => readonly InternalSessionSummary[]
  /** 返回 [0, 1) 的随机源，默认 Math.random；便于测试确定性分配。 */
  readonly random?: () => number
}

interface TreeNicknameState {
  readonly used: Set<string>
  readonly recent: string[]
}

export class SubagentNicknameAllocator {
  private readonly trees = new Map<string, TreeNicknameState>()

  constructor(private readonly deps: SubagentNicknameAllocatorDeps) {}

  /** 同步分配并占用一个在该主会话树内未使用的名字；内部不得包含异步让渡。 */
  allocate(rootSessionId: string): string {
    let state = this.trees.get(rootSessionId)
    if (!state) {
      state = this.hydrateTree(rootSessionId)
      this.trees.set(rootSessionId, state)
    }
    const nickname = pickSubagentNickname({
      used: state.used,
      recent: state.recent,
      random: this.deps.random
    })
    state.used.add(nickname)
    state.recent.push(nickname)
    return nickname
  }

  /** 子会话持久化前失败时回滚占用，同时撤销对应的近期色相记录。 */
  release(rootSessionId: string, nickname: string): void {
    const state = this.trees.get(rootSessionId)
    if (!state) return
    state.used.delete(nickname)
    const lastIndex = state.recent.lastIndexOf(nickname)
    if (lastIndex !== -1) {
      state.recent.splice(lastIndex, 1)
    }
  }

  private hydrateTree(rootSessionId: string): TreeNicknameState {
    const summaries = this.deps.listSessions()
    const byId = new Map<string, InternalSessionSummary>()
    for (const summary of summaries) {
      byId.set(summary.id, summary)
    }

    const persisted: Array<{
      readonly createdAt: number
      readonly id: string
      readonly nickname: string
    }> = []
    for (const summary of summaries) {
      if (summary.kind !== 'subagent') continue
      const nickname = summary.subagent.presentation?.nickname
      if (!nickname) continue
      if (resolveSummaryRootSessionId(summary, byId) !== rootSessionId) continue
      persisted.push({ createdAt: summary.createdAt, id: summary.id, nickname })
    }

    // 按创建时间升序恢复，保持 recent 末尾最新以匹配近期色相避重语义
    persisted.sort((a, b) =>
      a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id)
    )
    const used = new Set<string>()
    const recent: string[] = []
    for (const entry of persisted) {
      used.add(entry.nickname)
      recent.push(entry.nickname)
    }
    return { used, recent }
  }
}

function resolveSummaryRootSessionId(
  summary: Extract<InternalSessionSummary, { kind: 'subagent' }>,
  byId: ReadonlyMap<string, InternalSessionSummary>,
  maxDepth = 20
): string {
  let currentId = summary.subagent.lineage.parentSessionId
  const visited = new Set<string>([summary.id])
  let depth = 0
  while (depth < maxDepth && currentId && !visited.has(currentId)) {
    visited.add(currentId)
    const parent = byId.get(currentId)
    if (!parent || parent.kind === 'primary') {
      return currentId
    }
    const nextParentId = parent.subagent.lineage.parentSessionId
    if (!nextParentId) return currentId
    currentId = nextParentId
    depth += 1
  }
  return currentId
}
