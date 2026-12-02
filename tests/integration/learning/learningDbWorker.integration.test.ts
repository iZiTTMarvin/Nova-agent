import { mkdtempSync, rmSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { afterEach, describe, expect, it } from 'vitest'
import { LearningDbWorkerClient } from '../../../src/runtime/learning/storage/LearningDbWorkerClient'
import {
  CURRENT_LEARNING_SCHEMA_VERSION,
  learningSchemaV1Statements
} from '../../../src/runtime/learning/storage/schema'
import { LearningProgress } from '../../../src/runtime/learning/progress/LearningProgress'
import { LearningProgressRepository } from '../../../src/runtime/learning/progress/LearningProgressRepository'
import { createLearningDbHarness, learningWorkerJs } from './learningTestHarness'

describe('learningDbWorker integration', () => {
  let tempDir: string

  afterEach(() => {
    if (!tempDir) return
    try {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      // Windows 上 WAL 句柄释放可能略滞后
    }
  })

  it('加载原生模块、迁移 schema、ACK 后重开可恢复游标', async () => {
    if (!existsSync(learningWorkerJs)) {
      throw new Error(`缺少构建产物 ${learningWorkerJs}，请先 npm run build`)
    }
    tempDir = mkdtempSync(join(tmpdir(), 'nova-learning-db-'))
    const dbPath = join(tempDir, 'learning.db')
    const workspace = join(tempDir, 'ws')

    const harness = await createLearningDbHarness(dbPath)
    await harness.progress.saveCheckpoint({
      workspaceRoot: workspace,
      sessionId: 'sess-1',
      runId: 'run-1',
      checkpointId: 'ckpt-1',
      cursorVersion: 0,
      question: 'Q?',
      rubricJson:
        '{"targetClaim":"t","knowledgeRevision":null,"verificationMethod":"open","criteria":"c"}'
    })
    await harness.close()

    const harness2 = await createLearningDbHarness(dbPath)
    const loaded = await harness2.progress.getCheckpointForSession('sess-1')
    expect(loaded?.checkpointId).toBe('ckpt-1')
    await harness2.close()

    const Database = (await import('better-sqlite3')).default
    const version = new Database(dbPath)
      .prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`)
      .get() as { value: string }
    expect(Number.parseInt(version.value, 10)).toBe(CURRENT_LEARNING_SCHEMA_VERSION)
  }, 30_000)

  it('拒绝非临时目录的数据库路径', async () => {
    if (!existsSync(learningWorkerJs)) {
      throw new Error(`缺少构建产物 ${learningWorkerJs}，请先 npm run build`)
    }
    tempDir = mkdtempSync(join(tmpdir(), 'nova-learning-db-'))
    const client = new LearningDbWorkerClient(learningWorkerJs)
    await client.start()
    await expect(client.open(join(process.cwd(), 'learning-forbidden.db'))).rejects.toThrow(
      /临时或测试目录/
    )
    await client.close()
  }, 30_000)

  it('宿主声明的用户学习目录可以打开数据库', async () => {
    if (!existsSync(learningWorkerJs)) {
      throw new Error(`缺少构建产物 ${learningWorkerJs}，请先 npm run build`)
    }
    // 普通用户目录（如 userData/learning）不是临时目录；
    // 必须经初始化契约传入后可用，否则真实应用启动即失败
    tempDir = mkdtempSync(join(process.cwd(), 'nova-learning-userroot-'))
    const client = new LearningDbWorkerClient(learningWorkerJs, tempDir)
    await client.start()
    const dbPath = join(tempDir, 'learning.db')
    await client.open(dbPath)
    const progress = new LearningProgress(
      new LearningProgressRepository(client)
    )
    await progress.saveCheckpoint({
      workspaceRoot: join(tempDir, 'ws'),
      sessionId: 'sess-user-root',
      runId: 'run-1',
      checkpointId: 'ckpt-user-root',
      cursorVersion: 0,
      question: 'Q?',
      rubricJson:
        '{"targetClaim":"t","knowledgeRevision":null,"verificationMethod":"open","criteria":"c"}'
    })
    const loaded = await progress.getCheckpointForSession('sess-user-root')
    expect(loaded?.checkpointId).toBe('ckpt-user-root')
    await client.close()
  }, 30_000)

  it('旧 schema 库逐级升级到当前版本，不停在半迁移状态', async () => {
    if (!existsSync(learningWorkerJs)) {
      throw new Error(`缺少构建产物 ${learningWorkerJs}，请先 npm run build`)
    }
    tempDir = mkdtempSync(join(tmpdir(), 'nova-learning-db-'))
    const dbPath = join(tempDir, 'legacy.db')

    // 手工构造 v1 库：只有初始 DDL，schema_meta 记 1
    const Database = (await import('better-sqlite3')).default
    const legacy = new Database(dbPath)
    for (const sql of learningSchemaV1Statements()) {
      legacy.exec(sql)
    }
    legacy
      .prepare(`INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1')`)
      .run()
    legacy.close()

    const harness = await createLearningDbHarness(dbPath)
    await harness.close()

    const upgraded = new Database(dbPath)
    const version = upgraded
      .prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`)
      .get() as { value: string }
    expect(Number.parseInt(version.value, 10)).toBe(CURRENT_LEARNING_SCHEMA_VERSION)
    // v3 的停点判据列与 v4 的观察索引都应在升级后存在
    const checkpointColumns = upgraded
      .prepare(`PRAGMA table_info(checkpoints)`)
      .all()
      .map((row: Record<string, unknown>) => String(row.name))
    expect(checkpointColumns).toContain('rubric_json')
    expect(checkpointColumns).toContain('node_id')
    const checkpointIndexes = upgraded
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='checkpoints'`)
      .all()
      .map((row: Record<string, unknown>) => String(row.name))
    expect(checkpointIndexes).toContain('idx_checkpoints_project_node')
    const observationIndexes = upgraded
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='learning_observations'`
      )
      .all()
      .map((row: Record<string, unknown>) => String(row.name))
    expect(observationIndexes).toContain('idx_learning_observations_session_kind')
    const tables = upgraded.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all()
      .map((row: Record<string, unknown>) => String(row.name))
    expect(tables).toContain('learning_source_changes')
    expect(tables).toContain('learning_stale_candidates')
    expect(tables).toContain('learner_concept_mastery')
    upgraded.close()
  }, 30_000)

  it('开发改动形成主题候选，下一次完整发布后清除', async () => {
    if (!existsSync(learningWorkerJs)) throw new Error(`缺少构建产物 ${learningWorkerJs}`)
    tempDir = mkdtempSync(join(tmpdir(), 'nova-learning-stale-'))
    const workspace = join(tempDir, 'ws')
    const harness = await createLearningDbHarness(join(tempDir, 'learning.db'))
    const publish = (revision: string) => harness.knowledge.publishVersion({
      workspaceRoot: workspace,
      knowledgeRevision: revision,
      parentRevision: revision === 'rev-1' ? null : 'rev-1',
      inputFingerprint: `fp-${revision}`,
      expectedCurrentRevision: revision === 'rev-1' ? null : 'rev-1',
      nodes: [{
        nodeId: 'node-save', nodeRevision: `nr-${revision}`, title: '保存路径',
        bodyJson: JSON.stringify({
          materialStatus: 'verified', navDimension: 'data_flow', parentNodeId: null,
          paragraphs: [{ kind: 'text', text: '数据写入 sqlite' }]
        })
      }],
      members: [{ nodeId: 'node-save', nodeRevision: `nr-${revision}` }],
      sourceReceipts: [{
        receiptId: `receipt-${revision}`, filePath: 'src/db.ts', startLine: 1, endLine: 1,
        contentHash: 'content', snippetHash: 'snippet', symbolLabel: null,
        strategyVersion: 'learning-evidence-v1', collectedAt: Date.now()
      }],
      nodeSources: [{ nodeId: 'node-save', nodeRevision: `nr-${revision}`, receiptId: `receipt-${revision}` }]
    })
    await publish('rev-1')
    const recorded = await harness.reader.recordSourceChanges({
      workspaceRoot: workspace, devMessageId: 'dev-message-1', filePaths: ['src/db.ts', 'src/other.ts']
    })
    expect(recorded.candidateCount).toBe(1)
    expect(await harness.reader.getSourceChecks(workspace)).toEqual([
      expect.objectContaining({ nodeId: 'node-save', filePath: 'src/db.ts', hasChangeCandidate: true })
    ])
    await publish('rev-2')
    expect((await harness.reader.getSourceChecks(workspace))[0]?.hasChangeCandidate).toBe(false)
    await harness.close()
  }, 30_000)

  it('概念掌握跨项目复用但不误报同项目，全局清除后失效', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nova-learning-concepts-'))
    const workspaceA = join(tempDir, 'ws-a')
    const workspaceB = join(tempDir, 'ws-b')
    const harness = await createLearningDbHarness(join(tempDir, 'learning.db'))
    const publish = (workspaceRoot: string, revision: string) => harness.knowledge.publishVersion({
      workspaceRoot,
      knowledgeRevision: revision,
      parentRevision: null,
      inputFingerprint: `fp-${revision}`,
      expectedCurrentRevision: null,
      nodes: [{
        nodeId: 'node-ipc', nodeRevision: `nr-${revision}`, title: '进程通信',
        bodyJson: JSON.stringify({
          materialStatus: 'verified', navDimension: 'module_roles', parentNodeId: null,
          concepts: ['IPC'], paragraphs: [{ kind: 'text', text: '进程之间交换数据' }]
        })
      }],
      members: [{ nodeId: 'node-ipc', nodeRevision: `nr-${revision}` }]
    })
    await publish(workspaceA, 'rev-a')
    await harness.progress.getSurface(workspaceA, 'sess-a')
    await harness.progress.applyCommand({
      commandId: 'select-a', sessionId: 'sess-a', expectedClearGeneration: 0, expectedCursorVersion: 0,
      action: { type: 'select_node', nodeId: 'node-ipc' }
    })
    await harness.progress.completeDelivery({ commandId: 'select-a', outcome: 'completed' })
    await harness.progress.saveCheckpoint({
      workspaceRoot: workspaceA, sessionId: 'sess-a', runId: 'run-a', checkpointId: 'ckpt-a',
      cursorVersion: 1, nodeId: 'node-ipc', question: 'IPC 解决什么问题？',
      rubricJson: '{"targetClaim":"t","knowledgeRevision":null,"verificationMethod":"open","criteria":"c"}'
    })
    await harness.progress.applyCommand({
      commandId: 'answer-a', sessionId: 'sess-a', expectedClearGeneration: 0, expectedCursorVersion: 2,
      action: { type: 'answer', checkpointId: 'ckpt-a', text: '让不同进程交换数据', optionIds: [] }
    })
    const outbox = await harness.progress.getPendingOutbox('sess-a', 'answer-a')
    const attemptId = outbox ? (JSON.parse(outbox.payload_json) as { attemptId: string }).attemptId : ''
    const { assessmentId } = await harness.progress.submitAssessment({
      workspaceRoot: workspaceA, sessionId: 'sess-a', runId: 'run-assess-a', cursorVersion: 3,
      submissionJson: JSON.stringify({
        attemptId, checkpointId: 'ckpt-a', verdict: 'understanding_observed', summary: '理解到位', factReferences: []
      })
    })
    expect(await harness.progress.getTopicRepeat(workspaceA, 'sess-a', 'node-ipc', 'select-a')).toEqual({
      completedInCurrentSession: true, completedInOtherSession: false, hasTerminalSelectionResult: true
    })
    expect(await harness.progress.getTopicRepeat(workspaceA, 'sess-b', 'node-ipc', 'select-b')).toEqual({
      completedInCurrentSession: false, completedInOtherSession: true, hasTerminalSelectionResult: false
    })
    const sameProject = await harness.progress.getSnapshot(workspaceA, 'sess-a')
    expect(sameProject.text).not.toContain('别的项目')

    await publish(workspaceB, 'rev-b')
    await harness.progress.getSurface(workspaceB, 'sess-b')
    await harness.progress.applyCommand({
      commandId: 'select-b', sessionId: 'sess-b', expectedClearGeneration: 0, expectedCursorVersion: 0,
      action: { type: 'select_node', nodeId: 'node-ipc' }
    })
    const otherProject = await harness.progress.getSnapshot(workspaceB, 'sess-b')
    expect(otherProject.text).toContain('用户在别的项目里已理解: 进程间通信')
    await harness.progress.applyCommand({
      commandId: 'dispute-a', sessionId: 'sess-a', expectedClearGeneration: 0, expectedCursorVersion: 4,
      action: { type: 'dispute', assessmentId, reason: '这处理解还需要复核' }
    })
    expect((await harness.progress.getSnapshot(workspaceB, 'sess-b')).text).not.toContain('用户在别的项目里已理解')
    await harness.progress.submitAssessment({
      workspaceRoot: workspaceA, sessionId: 'sess-a', runId: 'run-assess-a-2', cursorVersion: 5,
      submissionJson: JSON.stringify({
        attemptId, checkpointId: 'ckpt-a', verdict: 'understanding_observed', summary: '复核后理解到位', factReferences: []
      })
    })
    expect((await harness.progress.getSnapshot(workspaceB, 'sess-b')).text).toContain('用户在别的项目里已理解: 进程间通信')
    await harness.profile.clear()
    const cleared = await harness.progress.getSnapshot(workspaceB, 'sess-b')
    expect(cleared.text).not.toContain('用户在别的项目里已理解')

    await harness.progress.getSurface(workspaceA, 'sess-help')
    await harness.progress.applyCommand({
      commandId: 'select-help', sessionId: 'sess-help', expectedClearGeneration: 0, expectedCursorVersion: 0,
      action: { type: 'select_node', nodeId: 'node-ipc' }
    })
    await harness.progress.saveCheckpoint({
      workspaceRoot: workspaceA, sessionId: 'sess-help', runId: 'run-help', checkpointId: 'ckpt-help',
      cursorVersion: 1, nodeId: 'node-ipc', question: 'IPC 解决什么问题？',
      rubricJson: '{"targetClaim":"t","knowledgeRevision":null,"verificationMethod":"open","criteria":"c"}'
    })
    await harness.progress.applyCommand({
      commandId: 'hint-help', sessionId: 'sess-help', expectedClearGeneration: 0, expectedCursorVersion: 2,
      action: { type: 'hint', checkpointId: 'ckpt-help' }
    })
    await harness.progress.applyCommand({
      commandId: 'answer-help', sessionId: 'sess-help', expectedClearGeneration: 0, expectedCursorVersion: 3,
      action: { type: 'answer', checkpointId: 'ckpt-help', text: '让不同进程交换数据', optionIds: [] }
    })
    const helpOutbox = await harness.progress.getPendingOutbox('sess-help', 'answer-help')
    const helpAttemptId = helpOutbox ? (JSON.parse(helpOutbox.payload_json) as { attemptId: string }).attemptId : ''
    await harness.progress.submitAssessment({
      workspaceRoot: workspaceA, sessionId: 'sess-help', runId: 'run-assess-help', cursorVersion: 4,
      submissionJson: JSON.stringify({
        attemptId: helpAttemptId, checkpointId: 'ckpt-help', verdict: 'understanding_observed', summary: '提示后答对', factReferences: []
      })
    })
    expect((await harness.progress.getSnapshot(workspaceB, 'sess-b')).text).not.toContain('用户在别的项目里已理解')
    await harness.close()
  }, 30_000)
})
