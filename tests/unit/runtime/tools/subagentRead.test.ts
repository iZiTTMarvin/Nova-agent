import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { ArtifactStore } from '../../../../src/runtime/artifacts/ArtifactStore'
import { RunCoordinator, RunStore } from '../../../../src/runtime/run'
import { SessionStore, deriveChildSessionId } from '../../../../src/runtime/sessions/SessionStore'
import { resetSessionIndexHostForTests } from '../../../../src/runtime/sessions/SessionIndexHost'
import { createReadState } from '../../../../src/runtime/tools/editTool'
import { createSubagentReadTool, subagentReadTool } from '../../../../src/runtime/tools/subagentRead'

let root: string

beforeEach(() => {
  resetSessionIndexHostForTests()
  root = mkdtempSync(join(tmpdir(), 'nova-subagent-read-'))
})

afterEach(() => {
  resetSessionIndexHostForTests()
  rmSync(root, { recursive: true, force: true })
})

function createChild(
  store: SessionStore,
  parentSessionId: string,
  spawnKey: string,
  task = 'inspect auth runtime'
) {
  return store.createChildIfAbsent({
    childSessionId: deriveChildSessionId(spawnKey),
    workspaceRoot: resolve(root, 'workspace'),
    mode: 'default',
    permissionMode: 'request_approval',
    task,
    subagent: {
      lineage: {
        parentSessionId,
        parentRunId: `run-parent-${spawnKey}`,
        rootRunId: `run-root-${spawnKey}`,
        depth: 1,
        spawnKey,
        spawnRunId: '11111111-2222-3333-4444-555555555555',
        origin: {
          kind: 'task_tool',
          parentMessageId: `msg-parent-${spawnKey}`,
          parentToolCallId: `call-task-${spawnKey}`
        }
      },
      profile: {
        profileId: 'explore',
        name: 'explore',
        description: 'read only',
        systemPrompt: 'inspect evidence',
        toolNames: ['read', 'grep'],
        permissionCeiling: 'read_only',
        maxToolRounds: 20,
        configHash: 'a'.repeat(64)
      }
    }
  }).session
}

function context(
  store: SessionStore,
  sessionId: string,
  artifactStore?: ArtifactStore
) {
  return {
    workingDir: resolve(root, 'workspace'),
    readState: createReadState(),
    sessionStore: store,
    sessionId,
    ...(artifactStore ? { artifactStore } : {})
  }
}

describe('subagent_read', () => {
  it('从权威 child session 回读摘要之外的原始工具证据，并保留 toolCall 来源', async () => {
    const store = new SessionStore(root)
    const parent = store.create(resolve(root, 'workspace'))
    const child = createChild(store, parent.id, 'task_tool:evidence')
    const evidence = `${'x'.repeat(9_000)}REFRESH_RACE_EVIDENCE`

    const append = store.appendMessageFast(child.id, {
      id: 'msg-child-final',
      role: 'assistant',
      content: '发现 refresh token 并发覆盖。',
      toolCalls: [{
        id: 'call-read-auth',
        name: 'read',
        arguments: '{"path":"src/auth.ts"}',
        result: evidence
      }],
      timestamp: 2
    })
    expect(append.ok).toBe(true)

    const search = await subagentReadTool.execute(
      {
        child_session_id: child.id,
        operation: 'search',
        query: 'REFRESH_RACE_EVIDENCE'
      },
      context(store, parent.id)
    )

    expect(search.success).toBe(true)
    const payload = JSON.parse(search.output)
    expect(payload.totalMatches).toBe(1)
    expect(payload.matches[0].offset).toBeGreaterThan(8_000)
    expect(payload.matches[0].snippet).toContain('REFRESH_RACE_EVIDENCE')

    const sourceSearch = await subagentReadTool.execute(
      {
        child_session_id: child.id,
        operation: 'search',
        query: 'call-read-auth'
      },
      context(store, parent.id)
    )
    expect(sourceSearch.success).toBe(true)
    expect(sourceSearch.output).toContain('name=read')
    expect(sourceSearch.output).toContain('src/auth.ts')
  })

  it('能在验证 child 归属与 toolCall 引用后读取 child 自己 spill 的大输出 artifact', async () => {
    const store = new SessionStore(root)
    const parent = store.create(resolve(root, 'workspace'))
    const child = createChild(store, parent.id, 'task_tool:artifact')
    const artifactStore = new ArtifactStore(join(root, 'sessions'))
    const rawEvidence = `${'z'.repeat(60_000)}FULL_CHILD_ARTIFACT_EVIDENCE`
    const artifact = await artifactStore.write(child.id, rawEvidence, {
      toolName: 'grep',
      truncated: true
    })
    const unreferenced = await artifactStore.write(child.id, 'internal-only', {
      toolName: 'internal',
      truncated: false
    })

    const append = store.appendMessageFast(child.id, {
      id: 'msg-child-artifact',
      role: 'assistant',
      content: '大输出已经落盘。',
      toolCalls: [{
        id: 'call-grep-large',
        name: 'grep',
        arguments: '{"pattern":"race"}',
        result: `[输出已截断]\n完整输出: artifact://${artifact.id}`,
        artifactId: artifact.id
      }],
      timestamp: 2
    })
    expect(append.ok).toBe(true)

    const inspect = await subagentReadTool.execute(
      { child_session_id: child.id, operation: 'inspect' },
      context(store, parent.id, artifactStore)
    )
    expect(inspect.success).toBe(true)
    expect(JSON.parse(inspect.output).artifactIds).toContain(artifact.id)
    expect(JSON.parse(inspect.output).artifactIds).not.toContain(unreferenced.id)

    const sourceSearch = await subagentReadTool.execute(
      { child_session_id: child.id, operation: 'search', query: artifact.id },
      context(store, parent.id, artifactStore)
    )
    expect(sourceSearch.success).toBe(true)
    expect(sourceSearch.output).toContain('name=grep')
    expect(sourceSearch.output).toContain(`artifact=${artifact.id}`)

    const artifactRead = await subagentReadTool.execute(
      {
        child_session_id: child.id,
        operation: 'artifact_read',
        artifact_id: artifact.id,
        offset: 59_980,
        limit: 100
      },
      context(store, parent.id, artifactStore)
    )
    expect(artifactRead.success).toBe(true)
    const payload = JSON.parse(artifactRead.output)
    expect(payload.artifactId).toBe(artifact.id)
    expect(payload.content).toContain('FULL_CHILD_ARTIFACT_EVIDENCE')

    // 从 0 沿 nextOffset 读穿全文，证明 spill 原文完整可回读而非只有局部抽查
    let cursor = 0
    let collected = ''
    for (let page = 0; page < 10; page++) {
      const pageResult = await subagentReadTool.execute(
        {
          child_session_id: child.id,
          operation: 'artifact_read',
          artifact_id: artifact.id,
          offset: cursor,
          limit: 16_000
        },
        context(store, parent.id, artifactStore)
      )
      const pagePayload = JSON.parse(pageResult.output)
      expect(pagePayload.totalChars).toBe(rawEvidence.length)
      collected += pagePayload.content
      if (!pagePayload.hasMore) break
      cursor = pagePayload.nextOffset
    }
    expect(collected.length).toBe(rawEvidence.length)
    expect(collected.endsWith('FULL_CHILD_ARTIFACT_EVIDENCE')).toBe(true)

    const denied = await subagentReadTool.execute(
      {
        child_session_id: child.id,
        operation: 'artifact_read',
        artifact_id: unreferenced.id
      },
      context(store, parent.id, artifactStore)
    )
    expect(denied.success).toBe(false)
    expect(denied.error).toContain('未被该子代理当前 toolCall 记录引用')
  })

  it('拒绝读取不属于当前会话树的子代理', async () => {
    const store = new SessionStore(root)
    const parent = store.create(resolve(root, 'workspace-a'))
    const otherParent = store.create(resolve(root, 'workspace-b'))
    const foreignChild = createChild(store, otherParent.id, 'task_tool:foreign')

    const result = await subagentReadTool.execute(
      { child_session_id: foreignChild.id, operation: 'inspect' },
      context(store, parent.id)
    )

    expect(result.success).toBe(false)
    expect(result.error).toContain('只能读取当前会话派生出的子代理记录')
  })

  it('read 使用字符 offset 分页，能从 search 命中位置继续核对原文', async () => {
    const store = new SessionStore(root)
    const parent = store.create(resolve(root, 'workspace'))
    const child = createChild(store, parent.id, 'task_tool:paging')
    store.appendMessageFast(child.id, {
      id: 'msg-child-final',
      role: 'assistant',
      content: 'alpha EVIDENCE_TARGET omega',
      timestamp: 2
    })

    const search = await subagentReadTool.execute(
      { child_session_id: child.id, operation: 'search', query: 'EVIDENCE_TARGET' },
      context(store, parent.id)
    )
    const hit = JSON.parse(search.output).matches[0]

    const read = await subagentReadTool.execute(
      {
        child_session_id: child.id,
        operation: 'read',
        offset: Math.max(0, hit.offset - 6),
        limit: 40
      },
      context(store, parent.id)
    )

    expect(read.success).toBe(true)
    expect(JSON.parse(read.output).content).toContain('EVIDENCE_TARGET')
  })

  it('search 命中偏移与原文严格对齐，不受大小写折叠变长字符影响', async () => {
    const store = new SessionStore(root)
    const parent = store.create(resolve(root, 'workspace'))
    const child = createChild(store, parent.id, 'task_tool:unicode')
    store.appendMessageFast(child.id, {
      id: 'msg-child-unicode',
      role: 'assistant',
      content: `${'İ'.repeat(40)}EVIDENCE_OFFSET_TARGET`,
      timestamp: 2
    })

    const search = await subagentReadTool.execute(
      {
        child_session_id: child.id,
        operation: 'search',
        query: 'evidence_offset_target'
      },
      context(store, parent.id)
    )
    expect(search.success).toBe(true)
    const hit = JSON.parse(search.output).matches[0]
    // İ 在 toLowerCase 下从 1 个代码单元展开为 2 个；命中偏移若取自折叠副本，
    // 这里会向右漂移 40 字符、读不到目标原文
    const read = await subagentReadTool.execute(
      {
        child_session_id: child.id,
        operation: 'read',
        offset: hit.offset,
        limit: 30
      },
      context(store, parent.id)
    )
    const payload = JSON.parse(read.output)
    expect(payload.content.startsWith('EVIDENCE_OFFSET_TARGET')).toBe(true)
    expect(payload.content).not.toContain('İ')
  })

  it('不声明通用截断上限，长分页结果在执行器路径保持完整 JSON', () => {
    // 执行器对声明了 maxResultSizeChars 的结果按 1000 字符切长行；
    // 本工具输出是单行 JSON，被切即不可解析。单测直连 execute 覆盖不到该路径，
    // 在此钉住契约
    expect(subagentReadTool.maxResultSizeChars).toBeUndefined()
  })

  it('子会话带 presentation 时所有回读操作的结果头均携带 nickname 与 title', async () => {
    const store = new SessionStore(root)
    const parent = store.create(resolve(root, 'workspace'))
    const spawnKey = 'task_tool:named-read'
    const child = store.createChildIfAbsent({
      childSessionId: deriveChildSessionId(spawnKey),
      workspaceRoot: resolve(root, 'workspace'),
      mode: 'default',
      permissionMode: 'request_approval',
      task: 'inspect named evidence',
      subagent: {
        lineage: {
          parentSessionId: parent.id,
          parentRunId: 'run-parent',
          rootRunId: 'run-parent',
          depth: 1,
          spawnKey,
          spawnRunId: '11111111-2222-3333-4444-555555555555',
          origin: {
            kind: 'task_tool',
            parentMessageId: 'msg-parent',
            parentToolCallId: 'call-named'
          }
        },
        profile: {
          profileId: 'explore',
          name: 'explore',
          description: 'read only',
          systemPrompt: 'inspect',
          toolNames: ['read'],
          permissionCeiling: 'read_only',
          maxToolRounds: 20,
          configHash: 'a'.repeat(64)
        },
        presentation: {
          nickname: '橘子',
          title: '核对证据回读'
        }
      }
    }).session
    const artifactStore = new ArtifactStore(join(root, 'sessions'))
    const artifact = await artifactStore.write(child.id, 'artifact body', {
      toolName: 'read',
      truncated: false
    })
    store.appendMessageFast(child.id, {
      id: 'msg-child-named',
      role: 'assistant',
      content: 'NAMED_EVIDENCE_LINE',
      toolCalls: [{ id: 'tc-1', name: 'read', arguments: '{}', result: 'ok', artifactId: artifact.id }],
      timestamp: 2
    })

    const inspectOut = JSON.parse(
      (await subagentReadTool.execute({ child_session_id: child.id, operation: 'inspect' }, context(store, parent.id))).output
    )
    const readOut = JSON.parse(
      (await subagentReadTool.execute({ child_session_id: child.id, operation: 'read' }, context(store, parent.id))).output
    )
    const searchOut = JSON.parse(
      (await subagentReadTool.execute({ child_session_id: child.id, operation: 'search', query: 'NAMED_EVIDENCE' }, context(store, parent.id))).output
    )
    const artifactOut = JSON.parse(
      (await subagentReadTool.execute(
        { child_session_id: child.id, operation: 'artifact_read', artifact_id: artifact.id },
        context(store, parent.id, artifactStore)
      )).output
    )

    for (const payload of [inspectOut, readOut, searchOut, artifactOut]) {
      expect(payload.nickname).toBe('橘子')
      expect(payload.title).toBe('核对证据回读')
    }
  })

  it('operation=list 列出当前活动分支派生子代理及结论优先摘要，跨重启可用并过滤旧分支、他会话与兄弟会话', async () => {
    const store = new SessionStore(root)
    const runsRoot = join(root, 'runs')
    const coordinator = new RunCoordinator({ store: new RunStore({ runsRoot }) })
    const workspace = resolve(root, 'workspace')
    const parent = store.create(workspace)
    const otherParent = store.create(workspace)

    // 旧分支消息与当前活动分支消息
    store.appendMessageFast(parent.id, {
      id: 'parent-user-old',
      role: 'user',
      content: '旧分支任务',
      timestamp: 1
    })
    store.appendMessageFast(parent.id, {
      id: 'parent-msg-old',
      role: 'assistant',
      content: '已派旧分支子代理',
      timestamp: 2
    })
    store.appendMessageFast(
      parent.id,
      {
        id: 'parent-user-active',
        role: 'user',
        content: '当前分支任务',
        timestamp: 10
      },
      { parentId: null, activeCount: 0 }
    )
    store.appendMessageFast(parent.id, {
      id: 'parent-msg-active',
      role: 'assistant',
      content: '已派当前分支子代理',
      timestamp: 11
    })

    const createNamedChild = (
      ownerParentId: string,
      spawnKey: string,
      parentMessageId: string,
      presentation: { nickname: string; title: string },
      profileId = 'review'
    ) =>
      store.createChildIfAbsent({
        childSessionId: deriveChildSessionId(spawnKey),
        workspaceRoot: workspace,
        mode: 'default',
        permissionMode: 'request_approval',
        task: `task ${spawnKey}`,
        subagent: {
          lineage: {
            parentSessionId: ownerParentId,
            parentRunId: `run-${parentMessageId}`,
            rootRunId: `run-${parentMessageId}`,
            depth: 1,
            spawnKey,
            spawnRunId: '11111111-2222-3333-4444-555555555555',
            origin: {
              kind: 'task_tool',
              parentMessageId,
              parentToolCallId: `call-${spawnKey}`
            }
          },
          profile: {
            profileId,
            name: profileId,
            description: 'subagent',
            systemPrompt: 'work',
            toolNames: ['read'],
            permissionCeiling: 'read_only',
            maxToolRounds: 20,
            configHash: 'a'.repeat(64)
          },
          presentation
        }
      }).session

    // 1. 当前分支已完成（经历首轮 + followup 两轮，长早期进展 + 最终结论 + 内部思考）
    const reviewer = createNamedChild(parent.id, 'task_tool:reviewer', 'parent-msg-active', {
      nickname: '柠檬',
      title: '审查构建'
    })
    coordinator.startRun({
      kind: 'agent',
      runId: 'run-reviewer-1',
      workspaceId: workspace,
      sessionId: reviewer.id,
      dispatch: {
        version: 1,
        callKind: 'task',
        parentSessionId: parent.id,
        parentRunId: 'run-parent-msg-active',
        parentMessageId: 'parent-msg-active',
        execution: 'background_read_only',
        topParentSessionId: parent.id,
        originUserMessageId: 'parent-user-active'
      }
    })
    coordinator.markRunning('run-reviewer-1', 'msg-reviewer-1')
    store.appendMessageFast(reviewer.id, {
      id: 'msg-reviewer-1',
      role: 'assistant',
      content: '第一轮结论',
      timestamp: 12
    })
    coordinator.commitTerminal({ runId: 'run-reviewer-1', status: 'completed', terminalTransitionId: 'term-r1' })

    coordinator.startRun({
      kind: 'agent',
      runId: 'run-reviewer-2',
      workspaceId: workspace,
      sessionId: reviewer.id,
      dispatch: {
        version: 1,
        callKind: 'task_followup',
        parentSessionId: parent.id,
        parentRunId: 'run-parent-msg-active',
        parentMessageId: 'parent-msg-active',
        execution: 'background_read_only',
        topParentSessionId: parent.id,
        originUserMessageId: 'parent-user-active'
      }
    })
    coordinator.markRunning('run-reviewer-2', 'msg-reviewer-2')
    store.appendMessageFast(reviewer.id, {
      id: 'msg-reviewer-2',
      role: 'assistant',
      content: '早期进展 + 最终结论',
      blocks: [
        { type: 'thinking', content: 'SECRET_REASONING_SHOULD_NOT_LEAK', responseStep: 0 },
        { type: 'text', content: 'EARLY_PROGRESS '.repeat(80), responseStep: 0 },
        { type: 'text', content: 'FINAL_REVIEW_VERDICT_BUILD_FAILED', responseStep: 1 }
      ],
      timestamp: 20
    })
    coordinator.commitTerminal({ runId: 'run-reviewer-2', status: 'completed', terminalTransitionId: 'term-r2' })

    // 2. 当前分支运行中（只有草稿可见文本与思考块）
    const activeWorker = createNamedChild(parent.id, 'task_tool:running', 'parent-msg-active', {
      nickname: '草莓',
      title: '运行中检查'
    }, 'explore')
    coordinator.startRun({
      kind: 'agent',
      runId: 'run-running-1',
      workspaceId: workspace,
      sessionId: activeWorker.id,
      dispatch: {
        version: 1,
        callKind: 'task',
        parentSessionId: parent.id,
        parentRunId: 'run-parent-msg-active',
        parentMessageId: 'parent-msg-active',
        execution: 'background_read_only',
        topParentSessionId: parent.id,
        originUserMessageId: 'parent-user-active'
      }
    })
    coordinator.markRunning('run-running-1', 'msg-running-1')
    coordinator.upsertTurnDraft('run-running-1', {
      messageId: 'msg-running-1',
      attemptId: 'attempt-1',
      blocks: [
        { type: 'thinking', content: 'HIDDEN_DRAFT_REASONING' },
        { type: 'text', content: '正在核对路由表' }
      ],
      finalized: false
    })

    // 3. 当前分支失败（带失败原因，无文本输出）
    const failedChild = createNamedChild(parent.id, 'task_tool:failed', 'parent-msg-active', {
      nickname: '橘子',
      title: '失败任务'
    })
    coordinator.startRun({
      kind: 'agent',
      runId: 'run-failed-1',
      workspaceId: workspace,
      sessionId: failedChild.id,
      dispatch: {
        version: 1,
        callKind: 'task',
        parentSessionId: parent.id,
        parentRunId: 'run-parent-msg-active',
        parentMessageId: 'parent-msg-active',
        execution: 'background_read_only',
        topParentSessionId: parent.id,
        originUserMessageId: 'parent-user-active'
      }
    })
    coordinator.markRunning('run-failed-1', 'msg-failed-1')
    coordinator.commitTerminal({
      runId: 'run-failed-1',
      status: 'failed',
      reason: 'model timeout on step 2',
      terminalTransitionId: 'term-f1'
    })

    // 4. 旧分支子代理（应被过滤）
    const oldBranchChild = createNamedChild(parent.id, 'task_tool:old-branch', 'parent-msg-old', {
      nickname: '旧桃',
      title: '旧分支任务'
    })
    coordinator.startRun({
      kind: 'agent',
      runId: 'run-old-branch',
      workspaceId: workspace,
      sessionId: oldBranchChild.id,
      dispatch: {
        version: 1,
        callKind: 'task',
        parentSessionId: parent.id,
        parentRunId: 'run-parent-msg-old',
        parentMessageId: 'parent-msg-old',
        execution: 'background_read_only',
        topParentSessionId: parent.id,
        originUserMessageId: 'parent-user-old'
      }
    })
    coordinator.commitTerminal({ runId: 'run-old-branch', status: 'completed', terminalTransitionId: 'term-old' })

    // 5. 标记为 branch_invalidate 的子代理（即使挂载在当前分支消息也应被过滤）
    const invalidatedChild = createNamedChild(parent.id, 'task_tool:branch-invalidated', 'parent-msg-active', {
      nickname: '失效果',
      title: '失效任务'
    })
    coordinator.startRun({
      kind: 'agent',
      runId: 'run-invalidated',
      workspaceId: workspace,
      sessionId: invalidatedChild.id,
      dispatch: {
        version: 1,
        callKind: 'task',
        parentSessionId: parent.id,
        parentRunId: 'run-parent-msg-active',
        parentMessageId: 'parent-msg-active',
        execution: 'background_read_only',
        topParentSessionId: parent.id,
        originUserMessageId: 'parent-user-active'
      }
    })
    coordinator.updateDeliveryBinding('run-invalidated', { invalidatedReason: 'branch_invalidate:op-1' })

    // 6. 其他主会话的子代理（应被过滤）
    createNamedChild(otherParent.id, 'task_tool:other-parent', 'other-msg', {
      nickname: '外人',
      title: '他会话任务'
    })

    // 运行中检查：先验证非终态运行草稿文本可见且不泄漏思考
    const liveTool = createSubagentReadTool({ getRunCoordinator: () => coordinator })
    const liveRes = await liveTool.execute({ operation: 'list' }, context(store, parent.id))
    expect(liveRes.success).toBe(true)
    const livePayload = JSON.parse(liveRes.output)
    expect(livePayload.total).toBe(3)
    const liveRunning = livePayload.subagents.find((item: { childSessionId: string }) => item.childSessionId === activeWorker.id)
    expect(liveRunning).toMatchObject({
      childSessionId: activeWorker.id,
      latestRunId: 'run-running-1',
      status: 'running',
      summary: '正在核对路由表'
    })
    expect(liveRes.output).not.toContain('HIDDEN_DRAFT_REASONING')

    // 模拟重启：重建 SessionStore 与 RunCoordinator
    const rebootedStore = new SessionStore(root)
    const rebootedCoordinator = new RunCoordinator({ store: new RunStore({ runsRoot }) })
    rebootedCoordinator.reconcileOnStartup()
    const rebootedTool = createSubagentReadTool({ getRunCoordinator: () => rebootedCoordinator })

    const listed = await rebootedTool.execute({ operation: 'list' }, context(rebootedStore, parent.id))
    expect(listed.success).toBe(true)
    const payload = JSON.parse(listed.output)
    expect(payload.operation).toBe('list')
    expect(payload.total).toBe(3)
    expect(payload.hasMore).toBe(false)
    const ids = payload.subagents.map((item: { childSessionId: string }) => item.childSessionId)
    expect(ids).toEqual(expect.arrayContaining([reviewer.id, activeWorker.id, failedChild.id]))
    expect(ids).not.toContain(oldBranchChild.id)
    expect(ids).not.toContain(invalidatedChild.id)

    const reviewerItem = payload.subagents.find((item: { childSessionId: string }) => item.childSessionId === reviewer.id)
    expect(reviewerItem).toMatchObject({
      childSessionId: reviewer.id,
      latestRunId: 'run-reviewer-2',
      runCount: 2,
      nickname: '柠檬',
      title: '审查构建',
      profileId: 'review',
      status: 'completed'
    })
    expect(reviewerItem.summary).toContain('FINAL_REVIEW_VERDICT_BUILD_FAILED')
    expect(reviewerItem.summary).not.toContain('SECRET_REASONING_SHOULD_NOT_LEAK')
    expect(reviewerItem.summary.length).toBeLessThanOrEqual(400)

    const failedItem = payload.subagents.find((item: { childSessionId: string }) => item.childSessionId === failedChild.id)
    expect(failedItem).toMatchObject({
      childSessionId: failedChild.id,
      latestRunId: 'run-failed-1',
      status: 'failed',
      failureReason: 'model timeout on step 2'
    })

    // 分页校验
    const page1 = JSON.parse((await rebootedTool.execute({ operation: 'list', offset: 0, limit: 2 }, context(rebootedStore, parent.id))).output)
    const page2 = JSON.parse((await rebootedTool.execute({ operation: 'list', offset: 2, limit: 2 }, context(rebootedStore, parent.id))).output)
    expect(page1.subagents).toHaveLength(2)
    expect(page1.hasMore).toBe(true)
    expect(page1.nextOffset).toBe(2)
    expect(page2.subagents).toHaveLength(1)
    expect(page2.hasMore).toBe(false)
    expect(page2.nextOffset).toBeNull()

    // 兄弟子会话隔离：由子代理调用 list 不返回同级兄弟子代理
    const siblingList = await rebootedTool.execute({ operation: 'list' }, context(rebootedStore, activeWorker.id))
    expect(siblingList.success).toBe(true)
    expect(JSON.parse(siblingList.output)).toMatchObject({ total: 0, subagents: [] })

    // 参数边界：list 不接受 child_session_id；inspect 仍要求 child_session_id
    const invalidList = await rebootedTool.execute(
      { operation: 'list', child_session_id: reviewer.id },
      context(rebootedStore, parent.id)
    )
    expect(invalidList.success).toBe(false)
    const missingId = await rebootedTool.execute({ operation: 'inspect' }, context(rebootedStore, parent.id))
    expect(missingId.success).toBe(false)
  })
})
