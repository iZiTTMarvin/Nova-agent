import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ObservationCapture,
  getObservationCaptureForSession,
  resetObservationCapturesForTests
} from '../../../../src/runtime/memory/ObservationCapture'
import { MemoryExtractor } from '../../../../src/runtime/memory/extraction/MemoryExtractor'
import { MemoryCandidateProcessor } from '../../../../src/runtime/memory/policy/MemoryCandidateProcessor'
import { MemoryEntryStore } from '../../../../src/runtime/memory/markdown/MemoryEntryStore'
import { MarkdownMemoryRepository } from '../../../../src/runtime/memory/repository/MarkdownMemoryRepository'
import { computeWorkspaceHash } from '../../../../src/runtime/memory/MemoryPaths'
import {
  clearObservationsForExtract,
  peekObservationsForExtract
} from '../../../../src/main/services/MemoryConsolidationHost'
import type { MemoryCandidate } from '../../../../src/runtime/memory/types'

let tempRoot: string

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'nova-memory-dedup-'))
  resetObservationCapturesForTests()
  clearObservationsForExtract()
})

afterEach(() => {
  resetObservationCapturesForTests()
  clearObservationsForExtract()
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('记忆观察消费、项目隔离与跨 key 去重', () => {
  it('观察捕获经工具轨迹校验进入提炼，严格遵守工作区项目隔离', async () => {
    const wsA = join(tempRoot, 'proj-a')
    const wsB = join(tempRoot, 'proj-b')
    const capture = getObservationCaptureForSession('sess-1')
    capture.setWorkspaceRoot(wsA)
    capture.onToolCall({
      sessionId: 'sess-1',
      messageId: 'm1',
      toolCallId: 'tc1',
      toolName: 'bash',
      args: { command: 'pnpm test:unit' }
    })
    capture.onToolResult({
      sessionId: 'sess-1',
      messageId: 'm1',
      toolCallId: 'tc1',
      toolName: 'bash',
      output: 'Vitest unit suite passed in 1.2s with pnpm test:unit',
      isError: false
    })
    // 记忆内部工具的调用结果不得作为提炼输入（防自我污染）
    capture.onToolCall({
      sessionId: 'sess-1',
      messageId: 'm1',
      toolCallId: 'tc2',
      toolName: 'memory_read',
      args: { file: 'project/facts.md' }
    })
    capture.onToolResult({
      sessionId: 'sess-1',
      messageId: 'm1',
      toolCallId: 'tc2',
      toolName: 'memory_read',
      output: 'old memory text',
      isError: false
    })

    const obsA = peekObservationsForExtract('sess-1', wsA)
    const obsB = peekObservationsForExtract('sess-1', wsB)
    expect(obsA).toHaveLength(1)
    expect(obsA[0]?.toolName).toBe('bash')
    expect(obsB).toHaveLength(0)

    const extractor = new MemoryExtractor({
      chat: async () => JSON.stringify([
        {
          kind: 'project_fact',
          scopeHint: 'project',
          key: 'unit-test-command',
          content: '本项目使用 pnpm test:unit 运行单元测试',
          explicitness: 'observed',
          confidence: 0.85,
          intent: 'assert',
          evidence: [{ type: 'tool_result', excerpt: obsA[0]!.facts[0] ?? obsA[0]!.title }]
        }
      ])
    })
    const candidates = await extractor.extract({
      sessionId: 'sess-1',
      recentMessages: [],
      observations: obsA
    })
    expect(candidates).toHaveLength(1)
    expect(candidates?.[0]?.memoryKey).toBe('unit-test-command')
  })

  it('固定样本：同义 key / keyless 等价事实合并去重，同 key 低优先级冲突保留为 pending 不覆盖权威记忆', () => {
    const memoryRoot = join(tempRoot, 'memory')
    const store = new MemoryEntryStore(memoryRoot)
    const repo = new MarkdownMemoryRepository(store, null, () => {}, () => false)
    let step = 0
    const processor = new MemoryCandidateProcessor({
      repository: repo,
      now: () => 1_700_000_000_000 + (++step) * 1_000
    })
    const scopeIdA = computeWorkspaceHash(join(tempRoot, 'proj-a'))
    const scopeIdB = computeWorkspaceHash(join(tempRoot, 'proj-b'))
    const scopeA = { scopeKind: 'project' as const, scopeId: scopeIdA }
    const scopeB = { scopeKind: 'project' as const, scopeId: scopeIdB }

    const samples: Array<{ sessionId: string; scopeId: string; candidate: MemoryCandidate }> = [
      // 1. 权威用户明确事实
      {
        sessionId: 's1',
        scopeId: scopeIdA,
        candidate: {
          kind: 'project_fact',
          scopeHint: 'project',
          memoryKey: 'build-command',
          content: '生产包统一通过 pnpm build 构建并校验产物',
          explicitness: 'user_explicit',
          confidence: 0.9,
          intent: 'assert',
          aliases: ['build'],
          evidence: [{ type: 'user_message', excerpt: '生产包统一通过 pnpm build 构建并校验产物' }]
        }
      },
      // 2. 跨会话不同同义 key 的等价观察 → 应合并到第 1 条，不产生重复记录
      {
        sessionId: 's2',
        scopeId: scopeIdA,
        candidate: {
          kind: 'project_fact',
          scopeHint: 'project',
          memoryKey: 'build_cmd',
          content: '生产包统一通过 pnpm build 构建并校验产物',
          explicitness: 'observed',
          confidence: 0.8,
          intent: 'assert',
          aliases: [],
          evidence: [{ type: 'tool_result', excerpt: 'pnpm build completed' }]
        }
      },
      // 3. keyless 的等价事实 → 也应合并到第 1 条
      {
        sessionId: 's3',
        scopeId: scopeIdA,
        candidate: {
          kind: 'project_fact',
          scopeHint: 'project',
          memoryKey: null,
          content: '生产包统一通过 pnpm build 构建并校验产物',
          explicitness: 'observed',
          confidence: 0.8,
          intent: 'assert',
          aliases: [],
          evidence: [{ type: 'tool_result', excerpt: 'pnpm build ok' }]
        }
      },
      // 4. 同 key 但内容冲突的低优先级观察 → 保留冲突为 pending，不得覆盖既有 active
      {
        sessionId: 's4',
        scopeId: scopeIdA,
        candidate: {
          kind: 'project_fact',
          scopeHint: 'project',
          memoryKey: 'build-command',
          content: '构建改为使用 yarn dist 打包发布',
          explicitness: 'observed',
          confidence: 0.75,
          intent: 'assert',
          aliases: [],
          evidence: [{ type: 'tool_result', excerpt: 'yarn dist output' }]
        }
      },
      // 5. 另一个项目的独立事实 → 必须隔离在 scopeB
      {
        sessionId: 's5',
        scopeId: scopeIdB,
        candidate: {
          kind: 'project_fact',
          scopeHint: 'project',
          memoryKey: 'build-command',
          content: '项目 B 使用 cargo build --release 构建',
          explicitness: 'user_explicit',
          confidence: 0.9,
          intent: 'assert',
          aliases: [],
          evidence: [{ type: 'user_message', excerpt: '项目 B 使用 cargo build --release 构建' }]
        }
      }
    ]

    const totals = { added: 0, merged: 0, superseded: 0, failed: 0 }
    for (const item of samples) {
      const counts = processor.process({
        sessionId: item.sessionId,
        projectScopeId: item.scopeId,
        candidates: [item.candidate],
        via: 'extract'
      })
      totals.added += counts.added
      totals.merged += counts.merged
      totals.superseded += counts.superseded
      totals.failed += counts.failed
    }

    expect(totals).toEqual({ added: 3, merged: 2, superseded: 0, failed: 0 })

    const recordsA = repo.listByScope(scopeA, { kind: 'project_fact' })
    const activeA = recordsA.filter(r => r.status === 'active')
    const pendingA = recordsA.filter(r => r.status === 'pending')
    // 项目 A 只有 1 条权威 active（已合并 3 个会话证据）+ 1 条冲突 pending（未覆盖权威记忆）
    expect(activeA).toHaveLength(1)
    expect(activeA[0]?.content).toContain('pnpm build')
    expect(activeA[0]?.distinctSessionCount).toBe(3)
    expect(repo.listEvidence(activeA[0]!.id)).toHaveLength(3)

    expect(pendingA).toHaveLength(1)
    expect(pendingA[0]?.content).toContain('yarn dist')

    // 项目 B 严格隔离，只含 cargo 构建记忆
    const recordsB = repo.listByScope(scopeB, { kind: 'project_fact' })
    expect(recordsB).toHaveLength(1)
    expect(recordsB[0]?.content).toContain('cargo build')

    // 确认 ObservationCapture 单实例无残留
    const standalone = new ObservationCapture()
    standalone.clearAll()
  })

  it('同项目存在 50+ 及 200+ 条更新的同类记忆时，旧记忆的同 key 精确合并与替代不漏查不失败', () => {
    const memoryRoot = join(tempRoot, 'memory-many')
    const store = new MemoryEntryStore(memoryRoot)
    const repo = new MarkdownMemoryRepository(store, null, () => {}, () => false)
    let tick = 1_700_000_000_000
    const processor = new MemoryCandidateProcessor({
      repository: repo,
      now: () => {
        tick += 1_000
        return tick
      }
    })
    const scopeId = computeWorkspaceHash(join(tempRoot, 'proj-large'))
    const scope = { scopeKind: 'project' as const, scopeId }

    // 1. 先落盘较旧的目标 key 记忆
    const first = processor.process({
      sessionId: 's0',
      projectScopeId: scopeId,
      candidates: [{
        kind: 'project_fact',
        scopeHint: 'project',
        memoryKey: 'deploy.target',
        content: '默认发布到 staging 集群',
        explicitness: 'user_explicit',
        confidence: 0.9,
        intent: 'assert',
        aliases: [],
        evidence: [{ type: 'user_message', excerpt: '默认发布到 staging 集群' }]
      }],
      via: 'extract'
    })
    expect(first).toMatchObject({ added: 1, merged: 0, failed: 0 })

    // 2. 写入 210 条内容各异且更新的同类其他 key 记忆（同时越过 50 与 200 两条截断边界）
    const domains = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar']
    const actions = ['compile', 'lint', 'migrate', 'seed', 'bundle', 'sign', 'verify', 'probe', 'hydrate', 'archive', 'rotate', 'vacuum', 'snapshot', 'index']
    const fillerCandidates: MemoryCandidate[] = Array.from({ length: 210 }, (_, idx) => {
      const domain = domains[idx % domains.length]!
      const action = actions[Math.floor(idx / domains.length) % actions.length]!
      const token = `${domain}_${action}_v${idx}_${(idx * 7919).toString(36)}`
      return {
        kind: 'project_fact',
        scopeHint: 'project',
        memoryKey: `other.${domain}.${action}.${idx}`,
        content: `Module ${token} binds port ${4000 + idx} via adapter-${token}`,
        explicitness: 'user_explicit',
        confidence: 0.9,
        intent: 'assert',
        aliases: [],
        evidence: [{ type: 'user_message', excerpt: token }]
      }
    })
    const filler = processor.process({
      sessionId: 's-filler',
      projectScopeId: scopeId,
      candidates: fillerCandidates,
      via: 'extract'
    })
    expect(filler).toMatchObject({ added: 210, failed: 0 })

    // 3. 再次提炼旧 key 等价事实：必须精确命中并合并，不得漏查导致 insertRecord 失败
    const repeat = processor.process({
      sessionId: 's1',
      projectScopeId: scopeId,
      candidates: [{
        kind: 'project_fact',
        scopeHint: 'project',
        memoryKey: 'deploy.target',
        content: '默认发布到 staging 集群',
        explicitness: 'observed',
        confidence: 0.85,
        intent: 'assert',
        aliases: [],
        evidence: [{ type: 'tool_result', excerpt: 'deployed to staging' }]
      }],
      via: 'extract'
    })
    expect(repeat).toMatchObject({ added: 0, merged: 1, superseded: 0, failed: 0 })
    const active = repo.findActiveByKey(scope, 'project_fact', 'deploy.target')
    expect(active?.distinctSessionCount).toBe(2)

    // 4. 再次提炼旧 key 的高优先级变更事实：必须触发精确 supersede 而非重复插入失败
    const update = processor.process({
      sessionId: 's2',
      projectScopeId: scopeId,
      candidates: [{
        kind: 'project_fact',
        scopeHint: 'project',
        memoryKey: 'deploy.target',
        content: '默认发布改为 prod-eu 集群',
        explicitness: 'user_explicit',
        confidence: 0.95,
        intent: 'assert',
        aliases: [],
        evidence: [{ type: 'user_message', excerpt: '现在默认发布改到 prod-eu 集群' }]
      }],
      via: 'extract'
    })
    expect(update).toMatchObject({ added: 0, merged: 0, superseded: 1, failed: 0 })
    expect(repo.findActiveByKey(scope, 'project_fact', 'deploy.target')?.content).toBe('默认发布改为 prod-eu 集群')
  })

  it('同项目存在 60 条更新的带键记忆时，旧的无键记忆仍能被等价召回并合并', () => {
    const memoryRoot = join(tempRoot, 'memory-keyless')
    const store = new MemoryEntryStore(memoryRoot)
    const repo = new MarkdownMemoryRepository(store, null, () => {}, () => false)
    let tick = 1_710_000_000_000
    const processor = new MemoryCandidateProcessor({
      repository: repo,
      now: () => {
        tick += 1_000
        return tick
      }
    })
    const scopeId = computeWorkspaceHash(join(tempRoot, 'proj-keyless'))
    const scope = { scopeKind: 'project' as const, scopeId }

    // 1. 先落盘 1 条无 memoryKey 的项目事实
    const initial = processor.process({
      sessionId: 'k0',
      projectScopeId: scopeId,
      candidates: [{
        kind: 'project_fact',
        scopeHint: 'project',
        memoryKey: null,
        content: '排查串口超时前需先确认波特率固定为 115200',
        explicitness: 'user_explicit',
        confidence: 0.9,
        intent: 'assert',
        aliases: [],
        evidence: [{ type: 'user_message', excerpt: '排查串口超时前需先确认波特率固定为 115200' }]
      }],
      via: 'extract'
    })
    expect(initial).toMatchObject({ added: 1, merged: 0, failed: 0 })

    // 2. 写入 60 条更新的不同带键同 kind 记忆，将旧无键记忆挤出全局前 50 窗口
    const domains = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet']
    const actions = ['compile', 'lint', 'migrate', 'seed', 'bundle', 'sign']
    const keyedFillers: MemoryCandidate[] = Array.from({ length: 60 }, (_, idx) => {
      const domain = domains[idx % domains.length]!
      const action = actions[Math.floor(idx / domains.length) % actions.length]!
      const token = `${domain}_${action}_k${idx}_${(idx * 3571).toString(36)}`
      return {
        kind: 'project_fact',
        scopeHint: 'project',
        memoryKey: `keyed.${domain}.${action}.${idx}`,
        content: `Service ${token} exposes endpoint /v${idx}/${token}`,
        explicitness: 'user_explicit',
        confidence: 0.9,
        intent: 'assert',
        aliases: [],
        evidence: [{ type: 'user_message', excerpt: token }]
      }
    })
    const fillCounts = processor.process({
      sessionId: 'k-fill',
      projectScopeId: scopeId,
      candidates: keyedFillers,
      via: 'extract'
    })
    expect(fillCounts).toMatchObject({ added: 60, failed: 0 })

    // 3. 再次提炼相同内容的无键候选：必须召回旧无键记忆并合并，而非重复新增
    const repeat = processor.process({
      sessionId: 'k1',
      projectScopeId: scopeId,
      candidates: [{
        kind: 'project_fact',
        scopeHint: 'project',
        memoryKey: null,
        content: '排查串口超时前需先确认波特率固定为 115200',
        explicitness: 'observed',
        confidence: 0.85,
        intent: 'assert',
        aliases: [],
        evidence: [{ type: 'tool_result', excerpt: 'baud rate 115200' }]
      }],
      via: 'extract'
    })
    expect(repeat).toMatchObject({ added: 0, merged: 1, superseded: 0, failed: 0 })
    const keylessRecords = repo.listByScope(scope, { kind: 'project_fact', memoryKey: null })
    expect(keylessRecords).toHaveLength(1)
    expect(keylessRecords[0]?.distinctSessionCount).toBe(2)
  })
})
