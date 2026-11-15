import { randomUUID } from 'node:crypto'
import type BetterSqlite3 from 'better-sqlite3'
import type { LearningCommand, LearningCommandReceipt } from '../../../shared/learning/command'
import { parseLearningAssessSubmission } from '../../../shared/learning/rubric'
import type { KnowledgeEdgeKind } from '../../../shared/learning/knowledgeProjection'
import {
  DEFAULT_LEARNING_PROFILE,
  type LearningProfile
} from '../../../shared/learning/profile'
import type {
  LearningNodeProgressView,
  LearningProjectProgressView
} from '../../../shared/learning/surface'
import { nodeSummaryFromBody, parsePublishedNodeBody, type PublishedNodeBody } from '../knowledge/nodeBody'
import {
  buildLearningSnapshot,
  deriveLearningProjectProgress
} from '../progress/deriveLearningProgress'
import {
  deriveProjectId,
  normalizeWorkspaceForProject,
  stablePayloadHash,
  type LearningDbWorkerOp,
  type LearningDbWorkerResult,
  type PersistedCheckpointView
} from './workerCommand'

const ALLOWED_EDGE_KINDS = new Set<KnowledgeEdgeKind>(['prerequisite', 'related', 'flow_next'])
const CONTEXT_PAGE_CHARS = 2_048

function recordHelpEvent(
  db: BetterSqlite3.Database,
  checkpointId: string,
  sessionId: string,
  projectId: string,
  kind: 'hint' | 'explain' | 'skip',
  now: number
): void {
  db.prepare(
    `INSERT INTO learning_observations (
      observation_id, attempt_id, checkpoint_id, session_id, project_id, kind, payload_json, created_at
    ) VALUES (?, NULL, ?, ?, ?, 'help_event', ?, ?)`
  ).run(randomUUID(), checkpointId, sessionId, projectId, JSON.stringify({ kind }), now)
}

function countHelpEvents(db: BetterSqlite3.Database, checkpointId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS c FROM learning_observations
       WHERE checkpoint_id = ? AND kind = 'help_event'`
    )
    .get(checkpointId) as { c: number }
  return row.c
}

function ensureProject(
  db: BetterSqlite3.Database,
  workspaceRoot: string,
  now: number
): { projectId: string; clearGeneration: number } {
  const normalized = normalizeWorkspaceForProject(workspaceRoot)
  const projectId = deriveProjectId(normalized)
  const hash = projectId
  const existing = db
    .prepare(`SELECT clear_generation FROM projects WHERE project_id = ?`)
    .get(projectId) as { clear_generation: number } | undefined
  if (existing) {
    const row = db
      .prepare(`SELECT workspace_path_hash FROM projects WHERE project_id = ?`)
      .get(projectId) as { workspace_path_hash: string }
    if (row.workspace_path_hash !== hash) {
      throw new Error('项目路径身份不匹配')
    }
    const identity = db.prepare('SELECT workspace_path FROM projects WHERE project_id = ?').get(projectId) as { workspace_path: string }
    if (identity.workspace_path !== normalized) throw new Error('项目路径身份不匹配')
    return { projectId, clearGeneration: existing.clear_generation }
  }
  db.prepare(
    `INSERT INTO projects (
      project_id, workspace_path, workspace_path_hash,
      clear_generation, current_knowledge_revision, created_at, updated_at
    ) VALUES (?, ?, ?, 0, NULL, ?, ?)`
  ).run(projectId, normalized, hash, now, now)
  return { projectId, clearGeneration: 0 }
}

function ensureCursor(
  db: BetterSqlite3.Database,
  sessionId: string,
  projectId: string,
  clearGeneration: number,
  now: number
): { cursorVersion: number; clearGeneration: number } {
  const row = db
    .prepare(
      `SELECT cursor_version, clear_generation, project_id FROM learning_cursors WHERE session_id = ?`
    )
    .get(sessionId) as { cursor_version: number; clear_generation: number; project_id: string } | undefined
  if (row) {
    if (row.project_id !== projectId) throw new Error('会话不属于当前项目')
    if (row.clear_generation !== clearGeneration) {
      throw new Error('游标 clearGeneration 与项目不一致')
    }
    return { cursorVersion: row.cursor_version, clearGeneration: row.clear_generation }
  }
  db.prepare(
    `INSERT INTO learning_cursors (
      session_id, project_id, cursor_version, clear_generation, updated_at
    ) VALUES (?, ?, 0, ?, ?)`
  ).run(sessionId, projectId, clearGeneration, now)
  return { cursorVersion: 0, clearGeneration }
}

function executeSaveCheckpoint(
  db: BetterSqlite3.Database,
  op: Extract<LearningDbWorkerOp, { op: 'save_checkpoint' }>
): PersistedCheckpointView {
  const now = op.createdAt
  const { projectId, clearGeneration } = ensureProject(db, op.workspaceRoot, now)
  const cursor = ensureCursor(db, op.sessionId, projectId, clearGeneration, now)
  const cursorRow = db
    .prepare(`SELECT selected_node_id FROM learning_cursors WHERE session_id = ?`)
    .get(op.sessionId) as { selected_node_id: string | null }

  if (op.nodeId !== undefined) {
    const validMember = db
      .prepare(
        `SELECT 1 FROM version_members vm
         INNER JOIN projects p
           ON p.project_id = vm.project_id
          AND p.current_knowledge_revision = vm.knowledge_revision
         WHERE vm.project_id = ? AND vm.node_id = ?`
      )
      .get(projectId, op.nodeId)
    if (!validMember) {
      throw new Error(`nodeId 不属于当前有效大纲: ${op.nodeId}`)
    }
  }

  const resolvedNodeId = op.nodeId ?? cursorRow.selected_node_id ?? null

  const existing = db
    .prepare(`SELECT * FROM checkpoints WHERE checkpoint_id = ?`)
    .get(op.checkpointId) as Record<string, unknown> | undefined
  if (existing) {
    if (
      existing.session_id === op.sessionId &&
      existing.question === op.question &&
      existing.run_id === op.runId &&
      (existing.rubric_json as string | null) === op.rubricJson &&
      ((existing.node_id as string | null) ?? null) === resolvedNodeId &&
      (existing.cursor_version as number) === op.cursorVersion
    ) {
      return {
        checkpointId: op.checkpointId,
        sessionId: op.sessionId,
        runId: op.runId,
        cursorVersion: existing.cursor_version as number,
        question: existing.question as string,
        rubricJson: (existing.rubric_json as string | null) ?? null,
        createdAt: existing.created_at as number,
        state: existing.state as string
      }
    }
    throw new Error('checkpointId 已被不同内容占用')
  }

  if (op.cursorVersion !== cursor.cursorVersion) {
    throw new Error('cursorVersion 不匹配')
  }

  const active = db
    .prepare(
      `SELECT checkpoint_id FROM checkpoints
       WHERE session_id = ? AND state IN ('awaiting_answer','answer_pending')`
    )
    .all(op.sessionId) as { checkpoint_id: string }[]
  if (active.length > 0 && active[0]!.checkpoint_id !== op.checkpointId) {
    throw new Error('会话已有进行中的停点')
  }

  db.prepare(
    `INSERT INTO checkpoints (
      checkpoint_id, session_id, project_id, run_id, cursor_version,
      question, rubric_json, node_id, state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_answer', ?, ?)`
  ).run(
    op.checkpointId,
    op.sessionId,
    projectId,
    op.runId,
    op.cursorVersion,
    op.question,
    op.rubricJson,
    resolvedNodeId,
    now,
    now
  )

  const nextVersion = op.cursorVersion + 1
  db.prepare(
    `UPDATE learning_cursors SET
      cursor_version = ?, current_checkpoint_id = ?, updated_at = ?
     WHERE session_id = ?`
  ).run(nextVersion, op.checkpointId, now, op.sessionId)

  return {
    checkpointId: op.checkpointId,
    sessionId: op.sessionId,
    runId: op.runId,
    cursorVersion: op.cursorVersion,
    question: op.question,
    rubricJson: op.rubricJson,
    createdAt: now,
    state: 'awaiting_answer'
  }
}

function executeGetCheckpoint(
  db: BetterSqlite3.Database,
  sessionId: string
): PersistedCheckpointView | null {
  const row = db
    .prepare(
      `SELECT c.* FROM checkpoints c
       INNER JOIN learning_cursors lc ON lc.current_checkpoint_id = c.checkpoint_id
       WHERE lc.session_id = ?`
    )
    .get(sessionId) as Record<string, unknown> | undefined
  if (!row) return null
  return {
    checkpointId: row.checkpoint_id as string,
    sessionId: row.session_id as string,
    runId: row.run_id as string,
    cursorVersion: row.cursor_version as number,
    question: row.question as string,
    rubricJson: (row.rubric_json as string | null) ?? null,
    createdAt: row.created_at as number,
    state: row.state as string
  }
}

function staleReceipt(message: string): LearningCommandReceipt {
  return { ok: false, code: 'stale', message }
}

function invalidReceipt(message: string): LearningCommandReceipt {
  return { ok: false, code: 'invalid', message }
}

interface CommandMutation {
  readonly receipt: LearningCommandReceipt
  readonly outbox?: {
    readonly userMessageId: string
    readonly payloadJson: string
  }
}

function mutation(receipt: LearningCommandReceipt): CommandMutation {
  return { receipt }
}

function executeApplyCommand(
  db: BetterSqlite3.Database,
  command: LearningCommand
): LearningCommandReceipt {
  const now = Date.now()
  const payloadHash = stablePayloadHash(command)
  const projectRow = db
    .prepare(
      `SELECT p.project_id, p.clear_generation, lc.cursor_version, lc.clear_generation AS cursor_clear
       FROM learning_cursors lc
       INNER JOIN projects p ON p.project_id = lc.project_id
       WHERE lc.session_id = ?`
    )
    .get(command.sessionId) as
    | {
        project_id: string
        clear_generation: number
        cursor_version: number
        cursor_clear: number
      }
    | undefined

  if (!projectRow) {
    return invalidReceipt('学习记录还没准备好，请再试一次')
  }
  if (projectRow.clear_generation !== projectRow.cursor_clear) {
    return staleReceipt('内容已更新，请再试一次')
  }
  if (command.expectedClearGeneration !== projectRow.clear_generation) {
    return staleReceipt('内容已更新，请再试一次')
  }

  const existing = db
    .prepare(`SELECT payload_hash, receipt_json FROM learning_commands WHERE command_id = ?`)
    .get(command.commandId) as { payload_hash: string; receipt_json: string } | undefined
  if (existing) {
    if (existing.payload_hash !== payloadHash) {
      return invalidReceipt('这次操作和之前的记录冲突，请再试一次')
    }
    return JSON.parse(existing.receipt_json) as LearningCommandReceipt
  }

  if (command.expectedCursorVersion !== projectRow.cursor_version) {
    return staleReceipt('内容已更新，请再试一次')
  }

  const changed = applyCommandMutation(db, command, projectRow.project_id, now)
  const resumesPending = command.action.type === 'resume' && executeGetPendingOutbox(db, command.sessionId) !== null
  const applied = changed.receipt.ok && !changed.outbox && !resumesPending
    ? { ...changed, outbox: { userMessageId: randomUUID(), payloadJson: JSON.stringify({ kind: 'deliver_command', action: command.action }) } }
    : changed
  if (applied.receipt.ok === true) {
    db.prepare(
      `INSERT INTO learning_commands (
        command_id, session_id, project_id, payload_hash, receipt_json,
        clear_generation, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      command.commandId,
      command.sessionId,
      projectRow.project_id,
      payloadHash,
      JSON.stringify(applied.receipt),
      projectRow.clear_generation,
      now
    )
    if (applied.outbox) {
      db.prepare(
        `INSERT INTO outbox (
          outbox_id, command_id, session_id, project_id, user_message_id,
          payload_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
      ).run(
        randomUUID(),
        command.commandId,
        command.sessionId,
        projectRow.project_id,
        applied.outbox.userMessageId,
        applied.outbox.payloadJson,
        now
      )
    }
  }
  return applied.receipt
}

function applyCommandMutation(
  db: BetterSqlite3.Database,
  command: LearningCommand,
  projectId: string,
  now: number
): CommandMutation {
  const action = command.action
  if (action.type === 'resume') {
    const cursor = db
      .prepare(`SELECT cursor_version FROM learning_cursors WHERE session_id = ?`)
      .get(command.sessionId) as { cursor_version: number }
    return mutation({
      ok: true,
      commandId: command.commandId,
      cursorVersion: cursor.cursor_version,
      applied: true
    })
  }

  if (action.type === 'answer') {
    const claimed = db
      .prepare(
        `UPDATE checkpoints SET state = 'answer_pending', updated_at = ?
         WHERE checkpoint_id = ? AND session_id = ? AND state = 'awaiting_answer'`
      )
      .run(now, action.checkpointId, command.sessionId)
    if (claimed.changes === 0) {
      return mutation(staleReceipt('这道题已经不能回答了'))
    }
    const attemptId = randomUUID()
    const userMessageId = randomUUID()
    db.prepare(
      `INSERT INTO attempts (
        attempt_id, checkpoint_id, session_id, project_id, answer_excerpt, source_message_ref, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(attemptId, action.checkpointId, command.sessionId, projectId, action.text, userMessageId, now)
    const nextVersion = (command.expectedCursorVersion as number) + 1
    db.prepare(
      `UPDATE learning_cursors SET cursor_version = ?, updated_at = ? WHERE session_id = ?`
    ).run(nextVersion, now, command.sessionId)
    return {
      receipt: {
        ok: true,
        commandId: command.commandId,
        cursorVersion: nextVersion,
        applied: true
      },
      outbox: {
        userMessageId,
        payloadJson: JSON.stringify({
          kind: 'deliver_answer',
          attemptId,
          checkpointId: action.checkpointId,
          text: action.text,
          optionIds: action.optionIds
        })
      }
    }
  }

  if (action.type === 'skip' || action.type === 'hint' || action.type === 'explain') {
    const checkpoint = db
      .prepare(`SELECT state FROM checkpoints WHERE checkpoint_id = ? AND session_id = ?`)
      .get(action.checkpointId, command.sessionId) as { state: string } | undefined
    if (!checkpoint || checkpoint.state !== 'awaiting_answer') {
      return mutation(staleReceipt('这道题已经不在等你回答了'))
    }
    recordHelpEvent(db, action.checkpointId, command.sessionId, projectId, action.type, now)
    // §9.3：跳过与直接讲解都记为 skipped 的明确原因，同时记入帮助事件；提示不消费问题
    if (
      (action.type === 'skip' || action.type === 'explain') &&
      checkpoint.state === 'awaiting_answer'
    ) {
      db.prepare(
        `UPDATE checkpoints SET state = 'skipped', updated_at = ? WHERE checkpoint_id = ?`
      ).run(now, action.checkpointId)
    }
    const nextVersion = command.expectedCursorVersion + 1
    db.prepare(
      `UPDATE learning_cursors SET cursor_version = ?, updated_at = ? WHERE session_id = ?`
    ).run(nextVersion, now, command.sessionId)
    return mutation({
      ok: true,
      commandId: command.commandId,
      cursorVersion: nextVersion,
      applied: true
    })
  }

  if (action.type === 'dispute') {
    // 质疑保留原评估，另立 dispute 记录；不得静默篡改历史。
    const assessment = db
      .prepare(
        `SELECT observation_id, checkpoint_id FROM learning_observations
         WHERE observation_id = ? AND session_id = ? AND kind = 'assessment'`
      )
      .get(action.assessmentId, command.sessionId) as { observation_id: string; checkpoint_id: string } | undefined
    if (!assessment) {
      return mutation(staleReceipt('找不到这次判断'))
    }
    db.prepare(
      `INSERT INTO learning_observations (
        observation_id, attempt_id, checkpoint_id, session_id, project_id, kind, payload_json, created_at
      ) VALUES (?, NULL, NULL, ?, ?, 'dispute', ?, ?)`
    ).run(
      randomUUID(),
      command.sessionId,
      projectId,
      JSON.stringify({ assessmentId: assessment.observation_id, reason: action.reason }),
      now
    )
    db.prepare(
      'DELETE FROM learner_concept_mastery WHERE project_id = ? AND source_assessment_id = ?'
    ).run(projectId, assessment.observation_id)
    db.prepare(`UPDATE checkpoints SET state = 'superseded', updated_at = ?
      WHERE session_id = ? AND checkpoint_id <> ? AND state IN ('awaiting_answer', 'answer_pending')`
    ).run(now, command.sessionId, assessment.checkpoint_id)
    const nextVersion = command.expectedCursorVersion + 1
    // 复核回到出题停点；停点可能没有关联主题（自由提问），此时保留当前选中的主题
    db.prepare(
      `UPDATE learning_cursors SET cursor_version = ?, updated_at = ?, current_checkpoint_id = ?,
       selected_node_id = COALESCE((SELECT node_id FROM checkpoints WHERE checkpoint_id = ?), selected_node_id)
       WHERE session_id = ?`
    ).run(nextVersion, now, assessment.checkpoint_id, assessment.checkpoint_id, command.sessionId)
    return mutation({
      ok: true,
      commandId: command.commandId,
      cursorVersion: nextVersion,
      applied: true
    })
  }

  if (action.type === 'select_node' || action.type === 'message' || action.type === 'explain_change') {
    const nextVersion = command.expectedCursorVersion + 1
    if (action.type === 'select_node') {
      const member = db.prepare(
        `SELECT vm.knowledge_revision FROM version_members vm
         JOIN projects p ON p.project_id = vm.project_id AND p.current_knowledge_revision = vm.knowledge_revision
         WHERE vm.project_id = ? AND vm.node_id = ?`
      ).get(projectId, action.nodeId) as { knowledge_revision: string } | undefined
      if (!member) return mutation(invalidReceipt('这个主题还没有内容'))
      db.prepare(`UPDATE checkpoints SET state = 'superseded', updated_at = ?
        WHERE session_id = ? AND state IN ('awaiting_answer', 'answer_pending')`).run(now, command.sessionId)
      db.prepare(`UPDATE outbox SET status = 'cancelled' WHERE session_id = ? AND status = 'pending'`).run(command.sessionId)
      db.prepare(
        `UPDATE learning_cursors SET
          selected_node_id = ?, knowledge_revision = ?, current_checkpoint_id = NULL,
          cursor_version = ?, updated_at = ? WHERE session_id = ?`
      ).run(action.nodeId, member.knowledge_revision, nextVersion, now, command.sessionId)
    } else {
      db.prepare(
        `UPDATE learning_cursors SET cursor_version = ?, updated_at = ? WHERE session_id = ?`
      ).run(nextVersion, now, command.sessionId)
    }
    return mutation({
      ok: true,
      commandId: command.commandId,
      cursorVersion: nextVersion,
      applied: true
    })
  }

  return mutation(invalidReceipt('这个操作暂不支持'))
}

function executeClearPersonal(
  db: BetterSqlite3.Database,
  workspaceRoot: string,
  sessionId: string
): { clearGeneration: number } {
  const now = Date.now()
  const { projectId } = ensureProject(db, workspaceRoot, now)
  const project = db
    .prepare(`SELECT clear_generation FROM projects WHERE project_id = ?`)
    .get(projectId) as { clear_generation: number }
  const nextGen = project.clear_generation + 1
  db.prepare(
    `UPDATE projects SET clear_generation = ?, updated_at = ? WHERE project_id = ?`
  ).run(nextGen, now, projectId)

  db.prepare(`DELETE FROM outbox WHERE session_id = ?`).run(sessionId)
  db.prepare(`DELETE FROM learning_turn_results WHERE session_id = ?`).run(sessionId)
  db.prepare(`DELETE FROM learning_commands WHERE session_id = ?`).run(sessionId)
  db.prepare(`DELETE FROM learning_observations WHERE session_id = ?`).run(sessionId)
  db.prepare(`DELETE FROM attempts WHERE session_id = ?`).run(sessionId)
  db.prepare(`DELETE FROM checkpoints WHERE session_id = ?`).run(sessionId)
  db.prepare(`DELETE FROM learning_cursors WHERE session_id = ?`).run(sessionId)
  db.prepare(
    `INSERT INTO learning_cursors (
      session_id, project_id, cursor_version, clear_generation, updated_at
    ) VALUES (?, ?, 0, ?, ?)`
  ).run(sessionId, projectId, nextGen, now)
  return { clearGeneration: nextGen }
}

function executeClearProject(
  db: BetterSqlite3.Database,
  workspaceRoot: string
): { clearGeneration: number } {
  const now = Date.now()
  const { projectId } = ensureProject(db, workspaceRoot, now)
  const project = db.prepare(`SELECT clear_generation FROM projects WHERE project_id = ?`).get(projectId) as { clear_generation: number }
  const sessionIds = (db.prepare(`SELECT session_id FROM learning_cursors WHERE project_id = ?`).all(projectId) as { session_id: string }[])
    .map(row => row.session_id)
  const nextGen = project.clear_generation + 1
  db.prepare(`UPDATE projects SET clear_generation = ?, updated_at = ? WHERE project_id = ?`).run(nextGen, now, projectId)
  db.prepare(`DELETE FROM outbox WHERE project_id = ?`).run(projectId)
  db.prepare(`DELETE FROM learning_turn_results WHERE project_id = ?`).run(projectId)
  db.prepare(`DELETE FROM learning_stale_candidates WHERE project_id = ?`).run(projectId)
  db.prepare(`DELETE FROM learning_source_changes WHERE project_id = ?`).run(projectId)
  db.prepare(`DELETE FROM learner_concept_mastery WHERE project_id = ?`).run(projectId)
  db.prepare(`DELETE FROM learning_observations WHERE project_id = ?`).run(projectId)
  db.prepare(`DELETE FROM attempts WHERE project_id = ?`).run(projectId)
  db.prepare(`DELETE FROM checkpoints WHERE project_id = ?`).run(projectId)
  db.prepare(`DELETE FROM learning_commands WHERE project_id = ?`).run(projectId)
  db.prepare(`DELETE FROM learning_cursors WHERE project_id = ?`).run(projectId)
  const insert = db.prepare(
    `INSERT INTO learning_cursors (session_id, project_id, cursor_version, clear_generation, updated_at)
     VALUES (?, ?, 0, ?, ?)`
  )
  for (const sessionId of sessionIds) insert.run(sessionId, projectId, nextGen, now)
  return { clearGeneration: nextGen }
}

function executePublishVersion(
  db: BetterSqlite3.Database,
  op: Extract<LearningDbWorkerOp, { op: 'publish_version' }>
): { knowledgeRevision: string } {
  const now = Date.now()
  const { projectId } = ensureProject(db, op.workspaceRoot, now)
  const project = db
    .prepare(`SELECT current_knowledge_revision FROM projects WHERE project_id = ?`)
    .get(projectId) as { current_knowledge_revision: string | null }

  if (project.current_knowledge_revision !== op.expectedCurrentRevision) {
    throw new Error('当前教材 revision 与预期不符，拒绝覆盖')
  }
  if (project.current_knowledge_revision === op.knowledgeRevision) {
    throw new Error('revision 已存在，拒绝覆盖旧基线')
  }

  for (const edge of op.edges) {
    if (!ALLOWED_EDGE_KINDS.has(edge.edgeKind as KnowledgeEdgeKind)) {
      throw new Error('边类型无效')
    }
  }

  const publish = db.transaction(() => {
    db.prepare(
      `INSERT INTO knowledge_versions (
        project_id, knowledge_revision, parent_revision, input_fingerprint, created_at
      ) VALUES (?, ?, ?, ?, ?)`
    ).run(
      projectId,
      op.knowledgeRevision,
      op.parentRevision,
      op.inputFingerprint,
      now
    )

    for (const node of op.nodes) {
      // node_revision 是 body 内容哈希：重新生成大纲可能产出完全相同的节点，
      // 同键覆盖标题即可（body 按哈希本就一致），不能让整次发布撞主键失败
      db.prepare(
        `INSERT INTO node_versions (
          project_id, node_id, node_revision, title, body_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, node_id, node_revision) DO UPDATE SET
          title = excluded.title,
          body_json = excluded.body_json`
      ).run(projectId, node.nodeId, node.nodeRevision, node.title, node.bodyJson, now)
    }
    for (const member of op.members) {
      db.prepare(
        `INSERT INTO version_members (
          project_id, knowledge_revision, node_id, node_revision
        ) VALUES (?, ?, ?, ?)`
      ).run(projectId, op.knowledgeRevision, member.nodeId, member.nodeRevision)
    }
    for (const edge of op.edges) {
      db.prepare(
        `INSERT INTO knowledge_edges (
          project_id, knowledge_revision, from_node_id, to_node_id, edge_kind
        ) VALUES (?, ?, ?, ?, ?)`
      ).run(
        projectId,
        op.knowledgeRevision,
        edge.fromNodeId,
        edge.toNodeId,
        edge.edgeKind
      )
    }
    for (const receipt of op.sourceReceipts) {
      db.prepare(
        `INSERT INTO source_receipts (
          receipt_id, project_id, file_path, start_line, end_line,
          content_hash, snippet_hash, strategy_version, symbol_label, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        receipt.receiptId,
        projectId,
        receipt.filePath,
        receipt.startLine,
        receipt.endLine,
        receipt.contentHash,
        receipt.snippetHash,
        receipt.strategyVersion,
        receipt.symbolLabel,
        receipt.collectedAt
      )
    }
    for (const link of op.nodeSources) {
      db.prepare(
        `INSERT INTO node_sources (
          project_id, node_id, node_revision, receipt_id
        ) VALUES (?, ?, ?, ?)`
      ).run(projectId, link.nodeId, link.nodeRevision, link.receiptId)
    }

    db.prepare(
      `UPDATE projects SET current_knowledge_revision = ?, updated_at = ? WHERE project_id = ?`
    ).run(op.knowledgeRevision, now, projectId)
    const clearCandidate = db.prepare(`DELETE FROM learning_stale_candidates WHERE project_id = ? AND node_id = ?`)
    for (const node of op.nodes) clearCandidate.run(projectId, node.nodeId)
    db.prepare(`DELETE FROM learning_stale_candidates WHERE project_id = ? AND node_id NOT IN (
      SELECT node_id FROM version_members WHERE project_id = ? AND knowledge_revision = ?
    )`).run(projectId, projectId, op.knowledgeRevision)
    db.prepare(`DELETE FROM learning_source_changes WHERE project_id = ?`).run(projectId)
  })

  // 约束冲突是输入问题而非存储不可用，单独标记供上层区分
  try {
    publish()
  } catch (error) {
    if (isSqliteConstraintError(error)) {
      throw new KnowledgeConstraintError(
        `大纲数据违反存储约束：${error instanceof Error ? error.message : String(error)}`
      )
    }
    throw error
  }
  return { knowledgeRevision: op.knowledgeRevision }
}

/** better-sqlite3 的约束冲突错误（主键/唯一/外键/非空）。 */
export function isSqliteConstraintError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')
}

/**
 * 发布时的约束冲突。与「数据库打不开 / Worker 挂了」区分开：
 * 前者重试重新生成即可，后者才需要用户介入。
 */
export class KnowledgeConstraintError extends Error {
  override readonly name = 'KnowledgeConstraintError'
  constructor(message: string) {
    super(message)
  }
}

function executeRecordSourceChanges(
  db: BetterSqlite3.Database,
  op: Extract<LearningDbWorkerOp, { op: 'record_source_changes' }>
): { candidateCount: number } {
  const now = Date.now()
  const { projectId } = ensureProject(db, op.workspaceRoot, now)
  let candidateCount = 0
  const record = db.transaction(() => {
    const insertChange = db.prepare(
      `INSERT INTO learning_source_changes (project_id, dev_message_id, file_path, created_at)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`
    )
    const findNodes = db.prepare(
      `SELECT DISTINCT vm.node_id
       FROM version_members vm
       INNER JOIN projects p ON p.project_id = vm.project_id
        AND p.current_knowledge_revision = vm.knowledge_revision
       INNER JOIN node_sources ns ON ns.project_id = vm.project_id
        AND ns.node_id = vm.node_id AND ns.node_revision = vm.node_revision
       INNER JOIN source_receipts sr ON sr.receipt_id = ns.receipt_id
       WHERE vm.project_id = ? AND sr.file_path = ?`
    )
    const insertCandidate = db.prepare(
      `INSERT INTO learning_stale_candidates (
        project_id, node_id, dev_message_id, file_path, created_at
      ) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
    )
    for (const rawPath of op.filePaths) {
      const filePath = rawPath.replace(/\\/g, '/')
      insertChange.run(projectId, op.devMessageId, filePath, now)
      const nodes = findNodes.all(projectId, filePath) as { node_id: string }[]
      for (const node of nodes) {
        const result = insertCandidate.run(projectId, node.node_id, op.devMessageId, filePath, now)
        candidateCount += result.changes
      }
    }
  })
  record()
  return { candidateCount }
}

function executeGetSourceChecks(db: BetterSqlite3.Database, workspaceRoot: string) {
  const now = Date.now()
  const { projectId } = ensureProject(db, workspaceRoot, now)
  const rows = db.prepare(
    `SELECT vm.node_id, sr.receipt_id, sr.file_path, sr.start_line, sr.end_line, sr.snippet_hash,
      EXISTS (
        SELECT 1 FROM learning_stale_candidates sc
        WHERE sc.project_id = vm.project_id AND sc.node_id = vm.node_id AND sc.file_path = sr.file_path
      ) AS has_candidate
     FROM version_members vm
     INNER JOIN projects p ON p.project_id = vm.project_id
      AND p.current_knowledge_revision = vm.knowledge_revision
     INNER JOIN node_sources ns ON ns.project_id = vm.project_id
      AND ns.node_id = vm.node_id AND ns.node_revision = vm.node_revision
     INNER JOIN source_receipts sr ON sr.receipt_id = ns.receipt_id
     WHERE vm.project_id = ?
     ORDER BY vm.node_id, sr.receipt_id
     LIMIT 500`
  ).all(projectId) as {
    node_id: string
    receipt_id: string
    file_path: string
    start_line: number
    end_line: number
    snippet_hash: string
    has_candidate: number
  }[]
  return rows.map(row => ({
    nodeId: row.node_id,
    receiptId: row.receipt_id,
    filePath: row.file_path,
    startLine: row.start_line,
    endLine: row.end_line,
    snippetHash: row.snippet_hash,
    hasChangeCandidate: row.has_candidate === 1
  }))
}

function executeGetCurrentRevision(
  db: BetterSqlite3.Database,
  workspaceRoot: string
): { revision: string | null } {
  const now = Date.now()
  const { projectId } = ensureProject(db, workspaceRoot, now)
  const project = db
    .prepare(`SELECT current_knowledge_revision FROM projects WHERE project_id = ?`)
    .get(projectId) as { current_knowledge_revision: string | null }
  return { revision: project.current_knowledge_revision }
}

function executeGetTreeProjection(db: BetterSqlite3.Database, workspaceRoot: string) {
  const now = Date.now()
  const { projectId } = ensureProject(db, workspaceRoot, now)
  const project = db
    .prepare(`SELECT current_knowledge_revision FROM projects WHERE project_id = ?`)
    .get(projectId) as { current_knowledge_revision: string | null }
  const revision = project.current_knowledge_revision
  if (!revision) {
    return { knowledgeRevision: null, nodes: [], edges: [] }
  }

  const memberRows = db
    .prepare(
      `SELECT vm.node_id, vm.node_revision, nv.title, nv.body_json
       FROM version_members vm
       INNER JOIN node_versions nv
         ON nv.project_id = vm.project_id
        AND nv.node_id = vm.node_id
        AND nv.node_revision = vm.node_revision
       WHERE vm.project_id = ? AND vm.knowledge_revision = ?`
    )
    .all(projectId, revision) as {
    node_id: string
    node_revision: string
    title: string
    body_json: string
  }[]

  // 单行 body 损坏只丢弃该节点，整棵大纲仍然可读；引用已丢节点的边一并过滤
  const nodes = memberRows.flatMap(row => {
    let body: PublishedNodeBody
    try {
      body = parsePublishedNodeBody(row.body_json)
    } catch {
      return []
    }
    return [{
      nodeId: row.node_id,
      nodeRevision: row.node_revision,
      title: row.title,
      summary: nodeSummaryFromBody(row.title, body),
      materialStatus: body.materialStatus,
      navDimension: body.navDimension,
      parentNodeId: body.parentNodeId
    }]
  })
  const readableNodeIds = new Set(nodes.map(node => node.nodeId))

  const edgeRows = db
    .prepare(
      `SELECT from_node_id, to_node_id, edge_kind FROM knowledge_edges
       WHERE project_id = ? AND knowledge_revision = ?`
    )
    .all(projectId, revision) as {
    from_node_id: string
    to_node_id: string
    edge_kind: string
  }[]

  const edges = edgeRows
    .filter(row => readableNodeIds.has(row.from_node_id) && readableNodeIds.has(row.to_node_id))
    .map(row => ({
      fromNodeId: row.from_node_id,
      toNodeId: row.to_node_id,
      edgeKind: row.edge_kind as KnowledgeEdgeKind
    }))

  return { knowledgeRevision: revision, nodes, edges }
}

function executeGetNodeMaterial(
  db: BetterSqlite3.Database,
  workspaceRoot: string,
  nodeId: string
) {
  const now = Date.now()
  const { projectId } = ensureProject(db, workspaceRoot, now)
  const project = db
    .prepare(`SELECT current_knowledge_revision FROM projects WHERE project_id = ?`)
    .get(projectId) as { current_knowledge_revision: string | null }
  const revision = project.current_knowledge_revision
  if (!revision) return null

  const member = db
    .prepare(
      `SELECT vm.node_revision, nv.title, nv.body_json
       FROM version_members vm
       INNER JOIN node_versions nv
         ON nv.project_id = vm.project_id
        AND nv.node_id = vm.node_id
        AND nv.node_revision = vm.node_revision
       WHERE vm.project_id = ? AND vm.knowledge_revision = ? AND vm.node_id = ?`
    )
    .get(projectId, revision, nodeId) as
    | { node_revision: string; title: string; body_json: string }
    | undefined
  if (!member) return null

  const sourceRows = db
    .prepare(
      `SELECT sr.receipt_id, sr.file_path, sr.start_line, sr.end_line, sr.snippet_hash
       FROM node_sources ns
       INNER JOIN source_receipts sr ON sr.receipt_id = ns.receipt_id
       WHERE ns.project_id = ? AND ns.node_id = ? AND ns.node_revision = ?`
    )
    .all(projectId, nodeId, member.node_revision) as {
    receipt_id: string
    file_path: string
    start_line: number
    end_line: number
    snippet_hash: string
  }[]

  let materialStatus: import('../../../shared/learning/knowledgeProjection').KnowledgeNodeMaterialStatus = 'unverified'
  try {
    materialStatus = parsePublishedNodeBody(member.body_json).materialStatus
  } catch {
    // Renderer 会继续显示材料损坏提示，状态只作保守回退。
  }

  return {
    nodeId,
    nodeRevision: member.node_revision,
    title: member.title,
    bodyJson: member.body_json,
    materialStatus,
    sources: sourceRows.map(row => ({
      receiptId: row.receipt_id,
      filePath: row.file_path,
      startLine: row.start_line,
      endLine: row.end_line,
      snippetHash: row.snippet_hash
    }))
  }
}

function recordConceptAssessment(
  db: BetterSqlite3.Database,
  projectId: string,
  checkpoint: Record<string, unknown>,
  verdict: string,
  assessmentId: string,
  helpCount: number,
  now: number
): void {
  if (verdict !== 'understanding_observed' && verdict !== 'needs_clarification') return
  const nodeId = checkpoint.node_id
  if (typeof nodeId !== 'string' || !nodeId) return
  const member = db.prepare(
    `SELECT nv.body_json FROM version_members vm
     INNER JOIN projects p ON p.project_id = vm.project_id
      AND p.current_knowledge_revision = vm.knowledge_revision
     INNER JOIN node_versions nv ON nv.project_id = vm.project_id
      AND nv.node_id = vm.node_id AND nv.node_revision = vm.node_revision
     WHERE vm.project_id = ? AND vm.node_id = ?`
  ).get(projectId, nodeId) as { body_json: string } | undefined
  if (!member) return
  let concepts: readonly string[]
  try {
    concepts = parsePublishedNodeBody(member.body_json).concepts
  } catch {
    return
  }
  const upsert = db.prepare(
    `INSERT INTO learner_concept_mastery (
      project_id, concept, state, source_assessment_id, updated_at
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(project_id, concept) DO UPDATE SET
      state = excluded.state,
      source_assessment_id = excluded.source_assessment_id,
      updated_at = excluded.updated_at`
  )
  const remove = db.prepare('DELETE FROM learner_concept_mastery WHERE project_id = ? AND concept = ?')
  for (const concept of concepts) {
    // 提示后答对只算讲过；若此前理解过，也不能让旧记录继续对外宣称已理解。
    if (verdict === 'understanding_observed' && helpCount > 0) remove.run(projectId, concept)
    else upsert.run(projectId, concept, verdict, assessmentId, now)
  }
}

function executeSubmitAssessment(
  db: BetterSqlite3.Database,
  op: Extract<LearningDbWorkerOp, { op: 'submit_assessment' }>
): { assessmentId: string } {
  const now = op.createdAt
  const { projectId, clearGeneration } = ensureProject(db, op.workspaceRoot, now)
  const cursor = ensureCursor(db, op.sessionId, projectId, clearGeneration, now)
  if (op.cursorVersion !== cursor.cursorVersion) {
    throw new Error('cursorVersion 不匹配')
  }
  const submission = parseLearningAssessSubmission(JSON.parse(op.submissionJson))
  const checkpoint = db
    .prepare(`SELECT * FROM checkpoints WHERE checkpoint_id = ? AND session_id = ?`)
    .get(submission.checkpointId, op.sessionId) as Record<string, unknown> | undefined
  if (!checkpoint) {
    throw new Error('停点不存在')
  }
  if (checkpoint.state !== 'answer_pending' && checkpoint.state !== 'answered') {
    throw new Error('停点尚未接纳回答')
  }
  const attempt = db
    .prepare(`SELECT answer_excerpt FROM attempts WHERE attempt_id = ? AND checkpoint_id = ?`)
    .get(submission.attemptId, submission.checkpointId) as { answer_excerpt: string } | undefined
  if (!attempt) {
    throw new Error('attempt 不存在')
  }
  // 原回答由 attempt 绑定、服务端持有；模型不复述原话，避免改写导致提交失败
  for (const ref of submission.factReferences) {
    const receipt = db
      .prepare(`SELECT receipt_id FROM source_receipts WHERE receipt_id = ? AND project_id = ?`)
      .get(ref.receiptId, projectId)
    if (!receipt) {
      throw new Error(`无效出处 ${ref.receiptId}；没有大纲时不要填 factReferences`)
    }
  }
  const skippedOrExplained = db
    .prepare(
      `SELECT 1 FROM learning_observations
       WHERE checkpoint_id = ? AND kind = 'help_event'
         AND json_extract(payload_json, '$.kind') IN ('skip', 'explain')
       LIMIT 1`
    )
    .get(submission.checkpointId)
  if (skippedOrExplained) {
    throw new Error('已跳过或直接讲解的问题不能再提交评估')
  }
  const helpCount = countHelpEvents(db, submission.checkpointId)
  const currentCheckpoint = db.prepare('SELECT current_checkpoint_id FROM learning_cursors WHERE session_id = ?').get(op.sessionId) as { current_checkpoint_id: string | null }
  if (currentCheckpoint.current_checkpoint_id !== submission.checkpointId) throw new Error('该问题已不是当前停点')
  const previous = latestAssessmentForSession(db, op.sessionId)
  if (previous?.checkpointId === submission.checkpointId && !previous.disputed) throw new Error('该回答已有有效评估；需要用户请求复核')
  const assessmentId = randomUUID()
  const payload = {
    ...submission,
    replacesAssessmentId: previous?.checkpointId === submission.checkpointId ? previous.assessmentId : null,
    derivedHelpEventCount: helpCount,
    rubricJson: checkpoint.rubric_json ?? null
  }
  db.prepare(
    `INSERT INTO learning_observations (
      observation_id, attempt_id, checkpoint_id, session_id, project_id, kind, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, 'assessment', ?, ?)`
  ).run(
    assessmentId,
    submission.attemptId,
    submission.checkpointId,
    op.sessionId,
    projectId,
    JSON.stringify(payload),
    now
  )
  recordConceptAssessment(db, projectId, checkpoint, submission.verdict, assessmentId, helpCount, now)
  db.prepare(
    `UPDATE checkpoints SET state = 'answered', updated_at = ? WHERE checkpoint_id = ?`
  ).run(now, submission.checkpointId)
  const nextVersion = op.cursorVersion + 1
  db.prepare(
    `UPDATE learning_cursors SET cursor_version = ?, updated_at = ? WHERE session_id = ?`
  ).run(nextVersion, now, op.sessionId)
  return { assessmentId }
}

function executeGetLearningContext(
  db: BetterSqlite3.Database,
  op: Extract<LearningDbWorkerOp, { op: 'get_learning_context' }>
) {
  const cursor = executeGetCursor(db, op.workspaceRoot, op.sessionId)
  const nodeId = op.nodeId ?? cursor.selectedNodeId
  const material = nodeId ? executeGetNodeMaterial(db, op.workspaceRoot, nodeId) : null
  const learning = readProjectLearningState(db, op.workspaceRoot, cursor.selectedNodeId)
  const states = new Map(learning.nodeProgress.map(item => [item.nodeId, item.state]))
  const allOutlineNodes = learning.tree.nodes.map(node => ({
    nodeId: node.nodeId,
    title: node.title,
    state: states.get(node.nodeId) ?? 'none'
  }))
  const outlineNodes = op.includeOutline === true ? allOutlineNodes : []
  const checkpoint = executeGetCheckpoint(db, op.sessionId)
  const attempt = checkpoint ? db.prepare(
    `SELECT attempt_id AS attemptId, answer_excerpt AS answer, source_message_ref AS messageId
     FROM attempts WHERE checkpoint_id = ? AND session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`
  ).get(checkpoint.checkpointId, op.sessionId) as { attemptId: string; answer: string; messageId: string | null } | undefined : undefined
  const assessment = latestAssessmentForSession(db, op.sessionId)
  const dispute = assessment?.disputed ? db.prepare(
    `SELECT json_extract(payload_json, '$.reason') AS reason FROM learning_observations
     WHERE session_id = ? AND kind = 'dispute' AND json_extract(payload_json, '$.assessmentId') = ?
     ORDER BY created_at DESC, rowid DESC LIMIT 1`
  ).get(op.sessionId, assessment.assessmentId) as { reason: string } | undefined : undefined
  const page = Math.max(0, op.page)
  return {
    status: material || checkpoint || allOutlineNodes.length > 0 ? 'ok' : 'empty',
    cursorVersion: cursor.cursorVersion,
    clearGeneration: cursor.clearGeneration,
    nodeId,
    knowledgeRevision: executeGetCurrentRevision(db, op.workspaceRoot).revision,
    outlineNodes,
    material: material ? {
      nodeId: material.nodeId, title: material.title, nodeRevision: material.nodeRevision,
      sources: material.sources, bodyPage: page,
      bodyTotalPages: Math.max(1, Math.ceil(material.bodyJson.length / CONTEXT_PAGE_CHARS)),
      bodySlice: material.bodyJson.slice(page * CONTEXT_PAGE_CHARS, (page + 1) * CONTEXT_PAGE_CHARS)
    } : null,
    checkpoint,
    attempt: attempt ?? null,
    assessment,
    disputeReason: dispute?.reason ?? null,
    helpRequestCount: checkpoint ? countHelpEvents(db, checkpoint.checkpointId) : 0
  }
}

function executeGetCursor(
  db: BetterSqlite3.Database,
  workspaceRoot: string,
  sessionId: string
): { cursorVersion: number; clearGeneration: number; selectedNodeId: string | null } {
  const now = Date.now()
  const { projectId, clearGeneration } = ensureProject(db, workspaceRoot, now)
  const cursor = ensureCursor(db, sessionId, projectId, clearGeneration, now)
  const row = db
    .prepare(`SELECT selected_node_id FROM learning_cursors WHERE session_id = ?`)
    .get(sessionId) as { selected_node_id: string | null }
  return {
    cursorVersion: cursor.cursorVersion,
    clearGeneration: cursor.clearGeneration,
    selectedNodeId: row.selected_node_id
  }
}

function latestAssessmentForSession(
  db: BetterSqlite3.Database,
  sessionId: string
): {
  assessmentId: string
  checkpointId: string
  verdict: string
  summary: string
  assisted: boolean
  disputed: boolean
  createdAt: number
} | null {
  const row = db
    .prepare(
      `SELECT observation_id, checkpoint_id, payload_json, created_at
       FROM learning_observations
       WHERE session_id = ? AND kind = 'assessment'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(sessionId) as
    | { observation_id: string; checkpoint_id: string; payload_json: string; created_at: number }
    | undefined
  if (!row) return null
  const rawPayload = JSON.parse(row.payload_json) as Record<string, unknown>
  const payload = parseLearningAssessSubmission(rawPayload)
  const assisted =
    typeof rawPayload.derivedHelpEventCount === 'number' && rawPayload.derivedHelpEventCount > 0
  const disputed =
    (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM learning_observations
           WHERE session_id = ? AND kind = 'dispute'
             AND json_extract(payload_json, '$.assessmentId') = ?`
        )
        .get(sessionId, row.observation_id) as { c: number }
    ).c > 0
  return {
    assessmentId: row.observation_id,
    checkpointId: row.checkpoint_id,
    verdict: typeof payload.verdict === 'string' ? payload.verdict : 'inconclusive',
    summary: typeof payload.summary === 'string' ? payload.summary : '',
    assisted,
    disputed,
    createdAt: row.created_at
  }
}

const PROGRESS_RANK = { explained: 0, understanding_observed: 1, needs_clarification: 2, pending_review: 3 }

function readProjectNodeProgress(
  db: BetterSqlite3.Database,
  projectId: string
): LearningNodeProgressView[] {
  const evidence = db.prepare(`
    WITH ranked AS (
      SELECT o.*, ROW_NUMBER() OVER (PARTITION BY o.checkpoint_id ORDER BY o.created_at DESC, o.rowid DESC) AS position
      FROM learning_observations o WHERE o.project_id = ? AND o.kind = 'assessment'
    )
    SELECT c.node_id,
      CASE
        WHEN EXISTS (SELECT 1 FROM learning_observations d
          WHERE d.session_id = o.session_id AND d.kind = 'dispute'
            AND json_extract(d.payload_json, '$.assessmentId') = o.observation_id)
        THEN 'pending_review'
        WHEN json_extract(o.payload_json, '$.verdict') = 'understanding_observed'
          AND COALESCE(json_extract(o.payload_json, '$.derivedHelpEventCount'), 0) > 0
        THEN 'explained'
        ELSE COALESCE(json_extract(o.payload_json, '$.verdict'), 'explained')
      END AS state
    FROM checkpoints c LEFT JOIN ranked o ON o.checkpoint_id = c.checkpoint_id AND o.position = 1
    WHERE c.project_id = ?
  `).all(projectId, projectId) as { node_id: string | null; state: string }[]
  const completed = db.prepare(
    `SELECT node_id FROM learning_turn_results
     WHERE project_id = ? AND action_type = 'select_node' AND run_status = 'completed' AND node_id IS NOT NULL`
  ).all(projectId) as { node_id: string }[]
  const states = new Map<string, LearningNodeProgressView['state']>()
  for (const row of [...evidence.map(item => ({ nodeId: item.node_id, state: item.state })), ...completed.map(item => ({ nodeId: item.node_id, state: 'explained' }))]) {
    if (!row.nodeId) continue
    const state = row.state === 'understanding_observed' || row.state === 'needs_clarification' || row.state === 'pending_review'
      ? row.state : 'explained'
    const previous = states.get(row.nodeId)
    if (!previous || PROGRESS_RANK[state] > PROGRESS_RANK[previous]) states.set(row.nodeId, state)
  }
  return [...states].map(([nodeId, state]) => ({ nodeId, state }))
}

function executeGetProfile(db: BetterSqlite3.Database): LearningProfile {
  const row = db.prepare(
    `SELECT background, goal, depth, onboarding_seen FROM learner_profile WHERE profile_id = 1`
  ).get() as { background: string | null; goal: string | null; depth: LearningProfile['depth']; onboarding_seen: number } | undefined
  return row ? {
    background: row.background,
    goal: row.goal,
    depth: row.depth,
    onboardingSeen: row.onboarding_seen === 1
  } : DEFAULT_LEARNING_PROFILE
}

function executeUpdateProfile(
  db: BetterSqlite3.Database,
  op: Extract<LearningDbWorkerOp, { op: 'update_profile' }>
): LearningProfile {
  const current = executeGetProfile(db)
  const next: LearningProfile = {
    background: op.update.background === undefined ? current.background : op.update.background,
    goal: op.update.goal === undefined ? current.goal : op.update.goal,
    depth: op.update.depth ?? current.depth,
    onboardingSeen: current.onboardingSeen
  }
  db.prepare(
    `INSERT INTO learner_profile (profile_id, background, goal, depth, onboarding_seen, updated_at)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(profile_id) DO UPDATE SET
       background = excluded.background, goal = excluded.goal, depth = excluded.depth,
       onboarding_seen = excluded.onboarding_seen, updated_at = excluded.updated_at`
  ).run(next.background, next.goal, next.depth, next.onboardingSeen ? 1 : 0, Date.now())
  return next
}

function executeDismissOnboarding(db: BetterSqlite3.Database): void {
  const current = executeGetProfile(db)
  db.prepare(
    `INSERT INTO learner_profile (profile_id, background, goal, depth, onboarding_seen, updated_at)
     VALUES (1, ?, ?, ?, 1, ?)
     ON CONFLICT(profile_id) DO UPDATE SET onboarding_seen = 1, updated_at = excluded.updated_at`
  ).run(current.background, current.goal, current.depth, Date.now())
}

function executeClearProfile(db: BetterSqlite3.Database): LearningProfile {
  const current = executeGetProfile(db)
  db.prepare(`DELETE FROM learner_concept_mastery`).run()
  db.prepare(
    `INSERT INTO learner_profile (profile_id, background, goal, depth, onboarding_seen, updated_at)
     VALUES (1, NULL, NULL, 'default', ?, ?)
     ON CONFLICT(profile_id) DO UPDATE SET
       background = NULL, goal = NULL, depth = 'default', updated_at = excluded.updated_at`
  ).run(current.onboardingSeen ? 1 : 0, Date.now())
  return { ...DEFAULT_LEARNING_PROFILE, onboardingSeen: current.onboardingSeen }
}

function readProjectLearningState(
  db: BetterSqlite3.Database,
  workspaceRoot: string,
  selectedNodeId: string | null
): {
  tree: ReturnType<typeof executeGetTreeProjection>
  nodeProgress: LearningNodeProgressView[]
  project: LearningProjectProgressView
} {
  const tree = executeGetTreeProjection(db, workspaceRoot)
  const nodeProgress = readProjectNodeProgress(db, deriveProjectId(workspaceRoot))
  const misconceptionRows = db.prepare(`
    WITH ranked AS (
      SELECT o.*, o.rowid AS observation_rowid,
        ROW_NUMBER() OVER (PARTITION BY o.checkpoint_id ORDER BY o.created_at DESC, o.rowid DESC) AS position
      FROM learning_observations o WHERE o.project_id = ? AND o.kind = 'assessment'
    )
    SELECT c.node_id, json_extract(r.payload_json, '$.summary') AS summary, r.created_at
    FROM checkpoints c JOIN ranked r ON r.checkpoint_id = c.checkpoint_id AND r.position = 1
    WHERE c.project_id = ? AND c.node_id IS NOT NULL
      AND json_extract(r.payload_json, '$.verdict') = 'needs_clarification'
      AND NOT EXISTS (SELECT 1 FROM learning_observations d
        WHERE d.session_id = r.session_id AND d.kind = 'dispute'
          AND json_extract(d.payload_json, '$.assessmentId') = r.observation_id)
    ORDER BY r.created_at DESC, r.observation_rowid DESC
  `).all(deriveProjectId(workspaceRoot), deriveProjectId(workspaceRoot)) as {
    node_id: string; summary: string | null; created_at: number
  }[]
  const seen = new Set<string>()
  const misconceptions = misconceptionRows.flatMap(row => {
    if (seen.has(row.node_id)) return []
    seen.add(row.node_id)
    return [{ nodeId: row.node_id, summary: row.summary?.trim() || '这一步还需要再讲清楚' }]
  })
  return {
    tree,
    nodeProgress,
    project: deriveLearningProjectProgress({
      nodes: tree.nodes,
      edges: tree.edges,
      selectedNodeId,
      nodeProgress,
      misconceptions
    })
  }
}

function executeGetSurface(
  db: BetterSqlite3.Database,
  op: Extract<LearningDbWorkerOp, { op: 'get_surface' }>
) {
  const cursor = executeGetCursor(db, op.workspaceRoot, op.sessionId)
  const current = db
    .prepare(`SELECT current_checkpoint_id FROM learning_cursors WHERE session_id = ?`)
    .get(op.sessionId) as { current_checkpoint_id: string | null } | undefined
  const questions = executeListSessionQuestions(db, op.sessionId)
  const topicStarts = (db.prepare(
    `SELECT user_message_id, json_extract(payload_json, '$.action.nodeId') AS node_id FROM outbox
     WHERE session_id = ? AND json_extract(payload_json, '$.kind') = 'deliver_command'
       AND json_extract(payload_json, '$.action.type') = 'select_node'
     ORDER BY created_at ASC, rowid ASC`
  ).all(op.sessionId) as { user_message_id: string; node_id: string }[]).flatMap(row =>
    typeof row.node_id === 'string' && row.node_id ? [{ messageId: row.user_message_id, nodeId: row.node_id }] : []
  )
  const learning = readProjectLearningState(db, op.workspaceRoot, cursor.selectedNodeId)

  return {
    cursorVersion: cursor.cursorVersion,
    clearGeneration: cursor.clearGeneration,
    selectedNodeId: cursor.selectedNodeId,
    currentCheckpointId: current?.current_checkpoint_id ?? null,
    questions,
    topicStarts,
    nodeProgress: learning.nodeProgress,
    project: learning.project,
    profile: executeGetProfile(db)
  }
}

const QUESTION_STATES = new Set(['awaiting_answer', 'answer_pending', 'answered', 'skipped', 'superseded'])

/** 会话内全部核对问题及各自最新评估；「被质疑」只看最新评估是否已有 dispute 记录。 */
function executeListSessionQuestions(
  db: BetterSqlite3.Database,
  sessionId: string
): import('../../../shared/learning/surface').LearningQuestionView[] {
  const rows = db.prepare(`
    WITH ranked AS (
      SELECT o.observation_id, o.checkpoint_id, o.payload_json,
        ROW_NUMBER() OVER (PARTITION BY o.checkpoint_id ORDER BY o.created_at DESC, o.rowid DESC) AS position
      FROM learning_observations o WHERE o.session_id = ? AND o.kind = 'assessment'
    )
    SELECT c.checkpoint_id, c.question, c.state, c.created_at,
      r.observation_id AS assessment_id,
      json_extract(r.payload_json, '$.verdict') AS verdict,
      json_extract(r.payload_json, '$.summary') AS summary,
      COALESCE(json_extract(r.payload_json, '$.derivedHelpEventCount'), 0) AS help_count,
      EXISTS (SELECT 1 FROM learning_observations d
        WHERE d.session_id = c.session_id AND d.kind = 'dispute'
          AND json_extract(d.payload_json, '$.assessmentId') = r.observation_id) AS disputed
    FROM checkpoints c
    LEFT JOIN ranked r ON r.checkpoint_id = c.checkpoint_id AND r.position = 1
    WHERE c.session_id = ?
    ORDER BY c.created_at ASC, c.rowid ASC
  `).all(sessionId, sessionId) as {
    checkpoint_id: string; question: string; state: string; created_at: number
    assessment_id: string | null; verdict: string | null; summary: string | null; help_count: number; disputed: number
  }[]
  return rows.map(row => {
    if (!QUESTION_STATES.has(row.state)) throw new Error(`学习停点状态非法: ${row.state}`)
    const verdict = row.verdict === 'understanding_observed' || row.verdict === 'needs_clarification'
      ? row.verdict : 'inconclusive'
    return {
      checkpointId: row.checkpoint_id,
      question: row.question,
      state: row.state as import('../../../shared/learning/surface').LearningCheckpointUiState,
      createdAt: row.created_at,
      assessment: row.assessment_id
        ? {
            assessmentId: row.assessment_id,
            verdict,
            summary: row.summary ?? '',
            assisted: Number(row.help_count ?? 0) > 0,
            disputed: row.disputed === 1
          }
        : null
    }
  })
}

function executeGetPendingOutbox(
  db: BetterSqlite3.Database,
  sessionId: string,
  commandId?: string
) {
  // 按 commandId 精确取：多条 pending 并存时各自命令只交付自己的意图；
  // 未指定 commandId（resume 续接）时取最早一条
  const row = commandId
    ? db
        .prepare(
          `SELECT command_id, user_message_id, payload_json FROM outbox
           WHERE session_id = ? AND command_id = ? AND status = 'pending'`
        )
        .get(sessionId, commandId) as
        | { command_id: string; user_message_id: string; payload_json: string }
        | undefined
    : db
        .prepare(
          `SELECT command_id, user_message_id, payload_json FROM outbox
           WHERE session_id = ? AND status = 'pending'
           ORDER BY created_at ASC LIMIT 1`
        )
        .get(sessionId) as
        | { command_id: string; user_message_id: string; payload_json: string }
        | undefined
  return row ?? null
}

function readCrossProjectConcepts(
  db: BetterSqlite3.Database,
  workspaceRoot: string,
  selectedNodeId: string | null
): string[] {
  if (!selectedNodeId) return []
  const now = Date.now()
  const { projectId } = ensureProject(db, workspaceRoot, now)
  const member = db.prepare(
    `SELECT nv.body_json FROM version_members vm
     INNER JOIN projects p ON p.project_id = vm.project_id
      AND p.current_knowledge_revision = vm.knowledge_revision
     INNER JOIN node_versions nv ON nv.project_id = vm.project_id
      AND nv.node_id = vm.node_id AND nv.node_revision = vm.node_revision
     WHERE vm.project_id = ? AND vm.node_id = ?`
  ).get(projectId, selectedNodeId) as { body_json: string } | undefined
  if (!member) return []
  let concepts: readonly string[]
  try {
    concepts = parsePublishedNodeBody(member.body_json).concepts
  } catch {
    return []
  }
  if (concepts.length === 0) return []
  const placeholders = concepts.map(() => '?').join(',')
  const rows = db.prepare(
    `SELECT DISTINCT concept FROM learner_concept_mastery
     WHERE project_id <> ? AND state = 'understanding_observed' AND concept IN (${placeholders})`
  ).all(projectId, ...concepts) as { concept: string }[]
  const understood = new Set(rows.map(row => row.concept))
  return concepts.filter(concept => understood.has(concept))
}

function executeGetSnapshot(
  db: BetterSqlite3.Database,
  op: Extract<LearningDbWorkerOp, { op: 'get_snapshot' }>
) {
  const cursor = executeGetCursor(db, op.workspaceRoot, op.sessionId)
  const row = db.prepare(`SELECT last_snapshot_hash FROM learning_cursors WHERE session_id = ?`)
    .get(op.sessionId) as { last_snapshot_hash: string | null }
  const learning = readProjectLearningState(db, op.workspaceRoot, cursor.selectedNodeId)
  return buildLearningSnapshot({
    profile: executeGetProfile(db),
    cursorVersion: cursor.cursorVersion,
    lastDeliveredHash: row.last_snapshot_hash,
    nodes: learning.tree.nodes,
    selectedNodeId: cursor.selectedNodeId,
    nodeProgress: learning.nodeProgress,
    project: learning.project,
    crossProjectConcepts: readCrossProjectConcepts(db, op.workspaceRoot, cursor.selectedNodeId)
  })
}

function executeGetTopicRepeat(
  db: BetterSqlite3.Database,
  op: Extract<LearningDbWorkerOp, { op: 'get_topic_repeat' }>
): { completedInCurrentSession: boolean; completedInOtherSession: boolean; hasTerminalSelectionResult: boolean } {
  const { projectId } = ensureProject(db, op.workspaceRoot, Date.now())
  const rows = db.prepare(
    `SELECT DISTINCT session_id FROM learning_turn_results
     WHERE project_id = ? AND node_id = ? AND action_type = 'select_node' AND run_status = 'completed'`
  ).all(projectId, op.nodeId) as { session_id: string }[]
  return {
    completedInCurrentSession: rows.some(row => row.session_id === op.sessionId),
    completedInOtherSession: rows.some(row => row.session_id !== op.sessionId),
    hasTerminalSelectionResult: db.prepare(
      'SELECT 1 FROM learning_turn_results WHERE command_id = ? LIMIT 1'
    ).get(op.commandId) !== undefined
  }
}

function executeCompleteDelivery(
  db: BetterSqlite3.Database,
  op: Extract<LearningDbWorkerOp, { op: 'complete_delivery' }>
): { delivered: boolean } {
  const outbox = db.prepare(
    `SELECT session_id, project_id, payload_json FROM outbox WHERE command_id = ?`
  ).get(op.commandId) as { session_id: string; project_id: string; payload_json: string } | undefined
  if (!outbox) throw new Error('学习交付意图不存在')
  const payload = JSON.parse(outbox.payload_json) as {
    kind?: unknown
    action?: { type?: unknown; nodeId?: unknown }
  }
  const actionType = payload.kind === 'deliver_answer'
    ? 'answer'
    : payload.kind === 'deliver_command' && typeof payload.action?.type === 'string'
      ? payload.action.type
      : null
  if (!actionType) throw new Error('学习交付意图无效')
  const nodeId = actionType === 'select_node' && typeof payload.action?.nodeId === 'string'
    ? payload.action.nodeId
    : null
  db.prepare(
    `INSERT INTO learning_turn_results (
      command_id, session_id, project_id, action_type, node_id, run_status, snapshot_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(command_id) DO UPDATE SET
      run_status = excluded.run_status,
      snapshot_hash = COALESCE(excluded.snapshot_hash, learning_turn_results.snapshot_hash),
      created_at = excluded.created_at
    WHERE learning_turn_results.run_status <> 'completed'`
  ).run(
    op.commandId,
    outbox.session_id,
    outbox.project_id,
    actionType,
    nodeId,
    op.outcome,
    op.snapshotHash ?? null,
    Date.now()
  )
  if (op.outcome !== 'completed') return { delivered: false }
  db.prepare(`UPDATE outbox SET status = 'delivered' WHERE command_id = ?`).run(op.commandId)
  if (op.snapshotHash) {
    db.prepare(`UPDATE learning_cursors SET last_snapshot_hash = ?, updated_at = ? WHERE session_id = ?`)
      .run(op.snapshotHash, Date.now(), outbox.session_id)
  }
  return { delivered: true }
}

export function executeLearningDbWorkerOp(
  db: BetterSqlite3.Database,
  op: LearningDbWorkerOp
): LearningDbWorkerResult {
  if (op.domain === 'progress' && op.op === 'save_checkpoint') {
    return { ok: true, result: executeSaveCheckpoint(db, op) }
  }
  if (op.domain === 'progress' && op.op === 'get_checkpoint') {
    return { ok: true, result: executeGetCheckpoint(db, op.sessionId) }
  }
  if (op.domain === 'progress' && op.op === 'apply_command') {
    return { ok: true, result: executeApplyCommand(db, op.command) }
  }
  if (op.domain === 'progress' && op.op === 'clear_personal') {
    return { ok: true, result: executeClearPersonal(db, op.workspaceRoot, op.sessionId) }
  }
  if (op.domain === 'progress' && op.op === 'clear_project') {
    return { ok: true, result: executeClearProject(db, op.workspaceRoot) }
  }
  if (op.domain === 'progress' && op.op === 'submit_assessment') {
    try {
      return { ok: true, result: executeSubmitAssessment(db, op) }
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error)
      }
    }
  }
  if (op.domain === 'progress' && op.op === 'get_learning_context') {
    return { ok: true, result: executeGetLearningContext(db, op) }
  }
  if (op.domain === 'progress' && op.op === 'get_cursor') {
    return { ok: true, result: executeGetCursor(db, op.workspaceRoot, op.sessionId) }
  }
  if (op.domain === 'progress' && op.op === 'get_surface') {
    return { ok: true, result: executeGetSurface(db, op) }
  }
  if (op.domain === 'progress' && op.op === 'get_pending_outbox') {
    return { ok: true, result: executeGetPendingOutbox(db, op.sessionId, op.commandId) }
  }
  if (op.domain === 'progress' && op.op === 'invalidate_snapshot') {
    db.prepare('UPDATE learning_cursors SET last_snapshot_hash = NULL, updated_at = ? WHERE session_id = ?')
      .run(Date.now(), op.sessionId)
    return { ok: true, result: { invalidated: true } }
  }
  if (op.domain === 'progress' && op.op === 'get_topic_repeat') {
    return { ok: true, result: executeGetTopicRepeat(db, op) }
  }
  if (op.domain === 'progress' && op.op === 'complete_delivery') {
    return { ok: true, result: executeCompleteDelivery(db, op) }
  }
  if (op.domain === 'progress' && op.op === 'get_snapshot') {
    return { ok: true, result: executeGetSnapshot(db, op) }
  }
  if (op.domain === 'profile' && op.op === 'get_profile') {
    return { ok: true, result: executeGetProfile(db) }
  }
  if (op.domain === 'profile' && op.op === 'update_profile') {
    return { ok: true, result: executeUpdateProfile(db, op) }
  }
  if (op.domain === 'profile' && op.op === 'dismiss_onboarding') {
    executeDismissOnboarding(db)
    return { ok: true, result: { dismissed: true } }
  }
  if (op.domain === 'profile' && op.op === 'clear_profile') {
    return { ok: true, result: executeClearProfile(db) }
  }
  if (op.domain === 'knowledge' && op.op === 'publish_version') {
    return { ok: true, result: executePublishVersion(db, op) }
  }
  if (op.domain === 'knowledge' && op.op === 'record_source_changes') {
    return { ok: true, result: executeRecordSourceChanges(db, op) }
  }
  if (op.domain === 'knowledge' && op.op === 'get_source_checks') {
    return { ok: true, result: executeGetSourceChecks(db, op.workspaceRoot) }
  }
  if (op.domain === 'knowledge' && op.op === 'get_current_revision') {
    return { ok: true, result: executeGetCurrentRevision(db, op.workspaceRoot) }
  }
  if (op.domain === 'knowledge' && op.op === 'get_tree_projection') {
    return { ok: true, result: executeGetTreeProjection(db, op.workspaceRoot) }
  }
  if (op.domain === 'knowledge' && op.op === 'get_node_material') {
    return { ok: true, result: executeGetNodeMaterial(db, op.workspaceRoot, op.nodeId) }
  }
  return { ok: false, message: '未知命令' }
}
