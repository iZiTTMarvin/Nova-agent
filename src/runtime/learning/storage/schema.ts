/** 学习库 schema 版本；与 SessionStore 独立版本化。 */
export const CURRENT_LEARNING_SCHEMA_VERSION = 8

export const LEARNING_SCHEMA_META_KEY = 'schema_version'

/** v1 初始 DDL，在单事务内应用。 */
export function learningSchemaV1Statements(): readonly string[] {
  return [
    `CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS projects (
      project_id TEXT PRIMARY KEY NOT NULL,
      workspace_path TEXT NOT NULL,
      workspace_path_hash TEXT NOT NULL UNIQUE,
      clear_generation INTEGER NOT NULL DEFAULT 0,
      current_knowledge_revision TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS knowledge_versions (
      project_id TEXT NOT NULL,
      knowledge_revision TEXT NOT NULL,
      parent_revision TEXT,
      input_fingerprint TEXT NOT NULL,
      coverage_json TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, knowledge_revision),
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS node_versions (
      project_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      node_revision TEXT NOT NULL,
      title TEXT NOT NULL,
      body_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, node_id, node_revision),
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS version_members (
      project_id TEXT NOT NULL,
      knowledge_revision TEXT NOT NULL,
      node_id TEXT NOT NULL,
      node_revision TEXT NOT NULL,
      PRIMARY KEY (project_id, knowledge_revision, node_id),
      FOREIGN KEY (project_id, knowledge_revision)
        REFERENCES knowledge_versions(project_id, knowledge_revision) ON DELETE CASCADE,
      FOREIGN KEY (project_id, node_id, node_revision)
        REFERENCES node_versions(project_id, node_id, node_revision) ON DELETE RESTRICT
    )`,
    `CREATE TABLE IF NOT EXISTS knowledge_edges (
      project_id TEXT NOT NULL,
      knowledge_revision TEXT NOT NULL,
      from_node_id TEXT NOT NULL,
      to_node_id TEXT NOT NULL,
      edge_kind TEXT NOT NULL,
      PRIMARY KEY (project_id, knowledge_revision, from_node_id, to_node_id, edge_kind),
      FOREIGN KEY (project_id, knowledge_revision)
        REFERENCES knowledge_versions(project_id, knowledge_revision) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS source_receipts (
      receipt_id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS node_sources (
      project_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      node_revision TEXT NOT NULL,
      receipt_id TEXT NOT NULL,
      PRIMARY KEY (project_id, node_id, node_revision, receipt_id),
      FOREIGN KEY (project_id, node_id, node_revision)
        REFERENCES node_versions(project_id, node_id, node_revision) ON DELETE CASCADE,
      FOREIGN KEY (receipt_id) REFERENCES source_receipts(receipt_id) ON DELETE RESTRICT
    )`,
    `CREATE TABLE IF NOT EXISTS learning_cursors (
      session_id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      cursor_version INTEGER NOT NULL DEFAULT 0,
      selected_node_id TEXT,
      knowledge_revision TEXT,
      current_checkpoint_id TEXT,
      clear_generation INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS checkpoints (
      checkpoint_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      cursor_version INTEGER NOT NULL,
      question TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN (
        'awaiting_answer','answer_pending','answered','skipped','superseded'
      )),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES learning_cursors(session_id) ON DELETE CASCADE,
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS attempts (
      attempt_id TEXT PRIMARY KEY NOT NULL,
      checkpoint_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      answer_excerpt TEXT,
      source_message_ref TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (checkpoint_id) REFERENCES checkpoints(checkpoint_id) ON DELETE CASCADE,
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS learning_observations (
      observation_id TEXT PRIMARY KEY NOT NULL,
      attempt_id TEXT,
      checkpoint_id TEXT,
      session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS learning_commands (
      command_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      clear_generation INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS outbox (
      outbox_id TEXT PRIMARY KEY NOT NULL,
      command_id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      user_message_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','delivered','cancelled')),
      created_at INTEGER NOT NULL,
      FOREIGN KEY (command_id) REFERENCES learning_commands(command_id) ON DELETE CASCADE,
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS knowledge_builds (
      build_id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      knowledge_revision TEXT,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_knowledge_versions_project
      ON knowledge_versions(project_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_learning_cursors_project
      ON learning_cursors(project_id, session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_checkpoints_session
      ON checkpoints(session_id, state)`,
    `CREATE INDEX IF NOT EXISTS idx_checkpoints_project
      ON checkpoints(project_id, session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_learning_commands_session
      ON learning_commands(session_id, command_id)`,
    `CREATE INDEX IF NOT EXISTS idx_outbox_session
      ON outbox(session_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_node_versions_project
      ON node_versions(project_id, node_id)`,
    `CREATE INDEX IF NOT EXISTS idx_source_receipts_project_path
      ON source_receipts(project_id, file_path)`
  ]
}

/** v1 → v2：出处 receipt 补片段 hash 与策略版本。 */
export function learningSchemaV2Statements(): readonly string[] {
  return [
    `ALTER TABLE source_receipts ADD COLUMN snippet_hash TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE source_receipts ADD COLUMN strategy_version TEXT NOT NULL DEFAULT 'learning-evidence-v1'`,
    `ALTER TABLE source_receipts ADD COLUMN symbol_label TEXT`
  ]
}

/** v2 → v3：停点冻结判据。 */
export function learningSchemaV3Statements(): readonly string[] {
  return [`ALTER TABLE checkpoints ADD COLUMN rubric_json TEXT`]
}

/** v3 → v4：观察与停点查询索引（get_surface 每次水合都按会话/停点过滤）。 */
export function learningSchemaV4Statements(): readonly string[] {
  return [
    `CREATE INDEX IF NOT EXISTS idx_learning_observations_session_kind
      ON learning_observations(session_id, kind, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_learning_observations_checkpoint_kind
      ON learning_observations(checkpoint_id, kind)`
  ]
}

export function learningSchemaV5Statements(): readonly string[] {
  return [
    `ALTER TABLE checkpoints ADD COLUMN node_id TEXT`,
    `CREATE INDEX idx_checkpoints_project_node ON checkpoints(project_id, node_id)`,
    `CREATE INDEX idx_learning_observations_project_kind ON learning_observations(project_id, kind, created_at)`
  ]
}

/** 全局用户声明与系统轮次结果分层保存；快照只在正常完成时记账。 */
export function learningSchemaV6Statements(): readonly string[] {
  return [
    `CREATE TABLE learner_profile (
      profile_id INTEGER PRIMARY KEY NOT NULL CHECK (profile_id = 1),
      background TEXT,
      goal TEXT,
      depth TEXT NOT NULL DEFAULT 'default' CHECK (depth IN ('beginner','default','experienced')),
      onboarding_seen INTEGER NOT NULL DEFAULT 0 CHECK (onboarding_seen IN (0,1)),
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE learning_turn_results (
      command_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      node_id TEXT,
      run_status TEXT NOT NULL CHECK (run_status IN ('completed','failed','cancelled','interrupted')),
      snapshot_hash TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE INDEX idx_learning_turn_results_project_node
      ON learning_turn_results(project_id, node_id, run_status)`,
    `CREATE INDEX idx_learning_turn_results_session_created
      ON learning_turn_results(session_id, created_at)`,
    `ALTER TABLE learning_cursors ADD COLUMN last_snapshot_hash TEXT`
  ]
}

/** 开发改动先形成候选，主进程核对真实出处后才呈现过期。 */
export function learningSchemaV7Statements(): readonly string[] {
  return [
    `CREATE TABLE learning_source_changes (
      project_id TEXT NOT NULL,
      dev_message_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, dev_message_id, file_path),
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE learning_stale_candidates (
      project_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      dev_message_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, node_id, dev_message_id, file_path),
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE INDEX idx_learning_stale_candidates_project_node
      ON learning_stale_candidates(project_id, node_id)`
  ]
}

/** 概念按项目聚合，跨项目只读理解记录；清除项目不会污染其他项目。 */
export function learningSchemaV8Statements(): readonly string[] {
  return [
    `CREATE TABLE learner_concept_mastery (
      project_id TEXT NOT NULL,
      concept TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('understanding_observed','needs_clarification')),
      source_assessment_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, concept),
      FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
    )`,
    `CREATE INDEX idx_learner_concept_mastery_global
      ON learner_concept_mastery(concept, state, project_id)`
  ]
}
