import { describe, it, expect } from 'vitest'
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  migrateSessionData,
  migrateSessionFile,
  migrateV3ToV4,
  migrateV16ToV17,
  CURRENT_SESSION_SCHEMA_VERSION
} from '../../../../src/runtime/sessions/migrations'
import type { SessionMigrationIo } from '../../../../src/runtime/sessions/migrations'
import { atomicWriteFileSync } from '../../../../src/runtime/storage/atomicFile'
import {
  SESSION_DATA_FILE,
  SESSION_BACKUP_FILE,
  SESSION_MESSAGES_FILE,
  decodeSessionControlIntent
} from '../../../../src/runtime/sessions/types'
import { SESSION_MIGRATED_EMPTY_TITLE } from '../../../../src/shared/session/title'

describe('migrateSessionData', () => {
  it('v1 会话自动升级到当前版本，原有字段不丢失', () => {
    const v1 = {
      schemaVersion: 1,
      id: 'sess_test',
      workspaceRoot: '/tmp/project',
      mode: 'default',
      messages: [
        {
          id: 'msg_1',
          parentId: null,
          role: 'assistant',
          content: 'hello',
          timestamp: 1,
          turnStartedAt: 10,
          turnEndedAt: 25,
          toolCalls: [
            {
              id: 'tc_1',
              name: 'bash',
              arguments: '{"command":"echo hi"}',
              result: 'hi'
            }
          ]
        }
      ],
      currentLeafId: 'msg_1',
      createdAt: 100,
      updatedAt: 200,
      frozenSystemPrompt: 'frozen',
      todos: []
    }

    const migrated = migrateSessionData(v1)
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.id).toBe('sess_test')
    expect(migrated.messages[0].toolCalls?.[0].result).toBe('hi')
    expect(migrated.frozenSystemPrompt).toBe('frozen')
    expect(migrated.messages[0].parentId).toBe(null)
    expect(migrated.currentLeafId).toBe('msg_1')
    expect(migrated.messages[0].turnStartedAt).toBe(10)
    expect(migrated.messages[0].turnEndedAt).toBe(25)
  })

  it('无 schemaVersion 的旧数据经迁移链升级到当前版本', () => {
    const legacy = {
      id: 'legacy',
      workspaceRoot: '/ws',
      mode: 'plan',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    }

    const migrated = migrateSessionData(legacy)
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.mode).toBe('plan')
  })

  it('无 artifactId 字段时不报错', () => {
    const v1 = {
      schemaVersion: 1,
      id: 'x',
      workspaceRoot: '/ws',
      mode: 'default',
      messages: [{ id: 'm', role: 'tool', content: 'out', timestamp: 1 }],
      createdAt: 1,
      updatedAt: 2
    }

    expect(() => migrateSessionData(v1)).not.toThrow()
    expect(migrateSessionData(v1).schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
  })

  it('v3 线性会话经 migrateV3ToV4 串成 parentId 链', () => {
    const v3 = {
      schemaVersion: 3,
      id: 'sess_v3',
      workspaceRoot: '/ws',
      mode: 'default',
      messages: [
        { id: 'm1', parentId: null, role: 'user', content: 'hi', timestamp: 1 },
        { id: 'm2', parentId: null, role: 'assistant', content: 'yo', timestamp: 2 }
      ],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 2
    }

    const v4 = migrateV3ToV4(v3)
    expect(v4.schemaVersion).toBe(4)
    expect(v4.messages[0].parentId).toBe(null)
    expect(v4.messages[1].parentId).toBe('m1')
    expect(v4.currentLeafId).toBe('m2')
  })

  it('v4 会话经完整迁移链补全标题字段', () => {
    const v4 = {
      schemaVersion: 4,
      id: 'sess_v4',
      workspaceRoot: '/ws',
      mode: 'default',
      messages: [
        { id: 'm1', parentId: null, role: 'user', content: '帮我写一个登录页面', timestamp: 1 }
      ],
      currentLeafId: 'm1',
      createdAt: 1,
      updatedAt: 2
    }

    const migrated = migrateSessionData(v4)
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.title).toBe('帮我写一个登录页面')
    expect(migrated.titleSource).toBe('generated')
  })

  it('v4 无用户消息的会话迁移后写入占位标题', () => {
    const v4 = {
      schemaVersion: 4,
      id: 'sess_empty',
      workspaceRoot: '/ws',
      mode: 'default',
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 2
    }

    const migrated = migrateSessionData(v4)
    expect(migrated.title).toBe(SESSION_MIGRATED_EMPTY_TITLE)
    expect(migrated.titleSource).toBe('placeholder')
  })

  it('v4 空 v3+ 会话缺 messages 字段也能迁移（消息在 jsonl 的空会话不崩迁移链）', () => {
    const v4 = {
      schemaVersion: 4,
      id: 'sess_no_messages_field',
      workspaceRoot: '/ws',
      mode: 'default',
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 2
    }

    const migrated = migrateSessionData(v4)
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.messages).toEqual([])
    expect(migrated.title).toBe(SESSION_MIGRATED_EMPTY_TITLE)
  })

  it('v4 空 v3+ 会话物理文件缺 messages.jsonl 时 migrateSessionFile 成功且备份不堆积', () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'nova-session-v4-empty-'))
    const sessionId = 'sess_v4_empty'
    const sessionDir = join(sessionsDir, sessionId)
    mkdirSync(sessionDir)
    writeFileSync(
      join(sessionDir, SESSION_DATA_FILE),
      JSON.stringify({
        schemaVersion: 4,
        id: sessionId,
        workspaceRoot: '/ws',
        mode: 'default',
        currentLeafId: null,
        createdAt: 1,
        updatedAt: 2
      }),
      'utf-8'
    )

    try {
      const migrated = migrateSessionFile(sessionsDir, sessionId)
      expect(migrated?.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
      expect(migrated?.messages).toEqual([])

      // 已是当前版本后再次迁移不再产生新备份：固定名覆盖，不按时间戳堆积
      migrateSessionFile(sessionsDir, sessionId)
      const backups = readdirSync(sessionDir).filter(name => name.startsWith(`${SESSION_DATA_FILE}.backup`))
      expect(backups).toEqual([`${SESSION_DATA_FILE}.backup`])
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  })

  it('v8 会话升级到当前版本，不强制生成 cacheRoutingKey', () => {
    const v8 = {
      schemaVersion: 8,
      id: 'sess_v8',
      workspaceRoot: '/ws',
      mode: 'default' as const,
      permissionMode: 'request_approval' as const,
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 2
    }
    const migrated = migrateSessionData(v8)
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.cacheRoutingKey).toBeUndefined()
  })

  it('v9 fixture 迁移为 v10 primary，且不伪造 child metadata', () => {
    const fixturePath = join(__dirname, '../../../fixtures/sessions/v9-primary-session.json')
    const v9 = JSON.parse(readFileSync(fixturePath, 'utf-8')) as unknown

    const migrated = migrateSessionData(v9)

    expect(migrated).toMatchObject({
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
      kind: 'primary',
      id: 'sess_v9_primary',
      messages: []
    })
    expect('subagent' in migrated).toBe(false)
  })

  it('v9 物理 session 文件迁移后写回 v10，并保留迁移前备份', () => {
    const fixturePath = join(__dirname, '../../../fixtures/sessions/v9-primary-session.json')
    const sessionsDir = mkdtempSync(join(tmpdir(), 'nova-session-v10-'))
    const sessionId = 'sess_v9_primary'
    const sessionDir = join(sessionsDir, sessionId)
    mkdirSync(sessionDir)
    writeFileSync(join(sessionDir, SESSION_DATA_FILE), readFileSync(fixturePath, 'utf-8'), 'utf-8')

    try {
      const migrated = migrateSessionFile(sessionsDir, sessionId)
      expect(migrated).toMatchObject({ schemaVersion: CURRENT_SESSION_SCHEMA_VERSION, kind: 'primary', messages: [] })

      const persisted = JSON.parse(
        readFileSync(join(sessionDir, SESSION_DATA_FILE), 'utf-8')
      ) as Record<string, unknown>
      expect(persisted.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
      expect(persisted.kind).toBe('primary')
      expect('messages' in persisted).toBe(false)
      expect(existsSync(join(sessionDir, `${SESSION_DATA_FILE}.backup`))).toBe(true)
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  })

  it('合法 v10 subagent 只接受完整、可判别的 metadata', () => {
    const metadata = {
      lineage: {
        parentSessionId: 'sess_parent',
        parentRunId: 'run_parent',
        rootRunId: 'run_root',
        depth: 1,
        spawnKey: 'spawn_key',
        spawnRunId: 'run_child',
        origin: {
          kind: 'task_tool' as const,
          parentMessageId: 'msg_parent',
          parentToolCallId: 'tc_parent'
        }
      },
      profile: {
        profileId: 'explore',
        name: 'Explore',
        description: 'Read-only review',
        systemPrompt: 'Read only.',
        toolNames: ['read', 'grep'],
        permissionCeiling: 'read_only' as const,
        maxToolRounds: 20,
        configHash: 'cfg_hash'
      }
    }
    const input = {
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
      kind: 'subagent' as const,
      id: 'sess_child',
      workspaceRoot: '/ws',
      mode: 'default' as const,
      permissionMode: 'request_approval' as const,
      codeIndexEnabled: false,
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 2,
      subagent: metadata
    }

    expect(migrateSessionData(input)).toEqual(input)
    const header = {
      providerId: 'provider', modelEntryId: 'entry', modelId: 'api-model', reasoningEffort: 'auto'
    }
    const bound = {
      ...input,
      subagent: {
        ...metadata,
        profile: { ...metadata.profile, model: { providerId: 'provider', modelEntryId: 'entry' } },
        header
      }
    }
    expect(migrateSessionData(bound)).toEqual(bound)
    for (const invalidHeader of [
      { ...header, modelEntryId: '' },
      { ...header, reasoningEffort: 'unknown' }
    ]) {
      expect(() => migrateSessionData({ ...bound, subagent: { ...bound.subagent, header: invalidHeader } }))
        .toThrow(/合法的 subagent metadata/)
    }
  })

  it('skill fork 持久化根必须绑定 skill_fork origin 且为绝对路径', () => {
    const base = {
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
      kind: 'subagent' as const,
      id: 'sess_skill_child',
      workspaceRoot: join(tmpdir(), 'workspace'),
      mode: 'default' as const,
      permissionMode: 'request_approval' as const,
      codeIndexEnabled: false,
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 2,
      subagent: {
        lineage: {
          parentSessionId: 'sess_parent',
          parentRunId: 'run_parent',
          rootRunId: 'run_root',
          depth: 1,
          spawnKey: 'spawn_skill',
          spawnRunId: 'run_skill',
          origin: {
            kind: 'skill_fork' as const,
            parentMessageId: 'msg_parent',
            skillName: 'inspect'
          }
        },
        profile: {
          profileId: 'inspect',
          name: 'inspect',
          description: 'Inspect references',
          systemPrompt: 'Inspect.',
          toolNames: ['read'],
          permissionCeiling: 'read_only' as const,
          maxToolRounds: 20,
          skillRoots: [join(tmpdir(), 'skills', 'inspect')],
          configHash: 'cfg_skill'
        }
      }
    }

    expect(migrateSessionData(base)).toEqual(base)
    expect(() => migrateSessionData({
      ...base,
      subagent: {
        ...base.subagent,
        lineage: {
          ...base.subagent.lineage,
          origin: {
            kind: 'task_tool',
            parentMessageId: 'msg_parent',
            parentToolCallId: 'tool_parent'
          }
        }
      }
    })).toThrow('subagent 会话必须携带合法的 subagent metadata')
    expect(() => migrateSessionData({
      ...base,
      subagent: {
        ...base.subagent,
        profile: { ...base.subagent.profile, skillRoots: ['relative/path'] }
      }
    })).toThrow('subagent 会话必须携带合法的 subagent metadata')
  })

  it('损坏的 v10 discriminant 输入 fail closed，不静默伪造 lineage', () => {
    const base = {
      schemaVersion: 10,
      id: 'sess_bad',
      workspaceRoot: '/ws',
      mode: 'default',
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 2
    }

    expect(() => migrateSessionData({ ...base, kind: 'primary', subagent: {} }))
      .toThrow('primary 会话不得携带 subagent metadata')
    expect(() => migrateSessionData({ ...base, kind: 'subagent' }))
      .toThrow('subagent 会话必须携带合法的 subagent metadata')
    expect(() => migrateSessionData({
      ...base,
      kind: 'subagent',
      subagent: {
        lineage: { depth: 'not-a-number' },
        profile: {}
      }
    })).toThrow('subagent 会话必须携带合法的 subagent metadata')
  })

  it('v11 会话迁移到当前版本后不报错、不造阶段表', () => {
    const v11 = {
      schemaVersion: 11,
      kind: 'primary',
      id: 'sess_v11',
      workspaceRoot: '/tmp/ws',
      mode: 'default',
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 1
    }

    const migrated = migrateSessionData(v11)
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.composeStages).toBeUndefined()
    expect(migrated.kind).toBe('primary')
  })

  it('v12 会话的阶段表与循环计数在 v23 迁移后移除', () => {
    const v12 = {
      schemaVersion: 12,
      kind: 'primary',
      id: 'sess_v12',
      workspaceRoot: '/tmp/ws',
      mode: 'compose',
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 1,
      composeStages: [
        { id: 'brainstorm', status: 'completed', completedAt: 1 },
        { id: 'plan', status: 'completed', completedAt: 2 },
        { id: 'implement', status: 'in_progress', note: '复审后返工' },
        { id: 'verify', status: 'pending' },
        { id: 'review', status: 'pending' },
        { id: 'report', status: 'pending' }
      ],
      composeReviewLoops: 1
    }

    const migrated = migrateSessionData(v12)
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.mode).toBe('pilot')
    expect(migrated.composeStages).toBeUndefined()
    expect(migrated.composeReviewLoops).toBeUndefined()
  })

  it('v13 会话的计划确认门状态在 v23 迁移后移除', () => {
    const v13 = {
      schemaVersion: 13,
      kind: 'primary',
      id: 'sess_v13',
      workspaceRoot: '/tmp/ws',
      mode: 'compose',
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 1,
      composePlanApproval: { status: 'approved', approvedAt: 5, auto: true }
    }

    const migrated = migrateSessionData(v13)
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.mode).toBe('pilot')
    expect(migrated.composePlanApproval).toBeUndefined()
  })

  it('v13 会话未含计划确认门状态：迁移后不凭空造出该字段', () => {
    const v13 = {
      schemaVersion: 13,
      kind: 'primary',
      id: 'sess_v13_bare',
      workspaceRoot: '/tmp/ws',
      mode: 'default',
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 1
    }

    const migrated = migrateSessionData(v13)
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.composePlanApproval).toBeUndefined()
  })

  it('旧会话迁移时固定关闭代码索引，当前会话保留已写入快照', () => {
    const base = {
      kind: 'primary',
      id: 'sess_code_index_snapshot',
      workspaceRoot: '/tmp/ws',
      mode: 'default',
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 1
    }
    expect(migrateSessionData({ ...base, schemaVersion: 15 }).codeIndexEnabled).toBe(false)
    expect(migrateSessionData({
      ...base,
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
      permissionMode: 'request_approval',
      codeIndexEnabled: true
    }).codeIndexEnabled).toBe(true)
  })

  it('v16 会话按设置默认值补权限模式且不改消息与会话树', () => {
    const messages = [
      { id: 'm1', parentId: null, role: 'user', content: 'hello', timestamp: 1 }
    ]
    const migrated = migrateV16ToV17({
      schemaVersion: 16,
      kind: 'primary',
      id: 'sess_v16',
      workspaceRoot: '/ws',
      mode: 'default',
      codeIndexEnabled: true,
      messages,
      currentLeafId: 'm1',
      createdAt: 1,
      updatedAt: 2
    }, 'auto')

    expect(migrated).toMatchObject({
      schemaVersion: 17,
      permissionMode: 'auto',
      currentLeafId: 'm1',
      messages
    })
  })

  it('v16 子会话同样补权限模式并保留 lineage 与 profile', () => {
    const subagent = {
      lineage: { parentSessionId: 'parent', depth: 1 },
      profile: { profileId: 'explore', name: 'Explore', permissionCeiling: 'read_only' }
    }
    const migrated = migrateV16ToV17({
      schemaVersion: 16,
      kind: 'subagent',
      id: 'child',
      workspaceRoot: '/ws',
      mode: 'plan',
      codeIndexEnabled: false,
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 2,
      subagent
    }, 'request_approval')

    expect(migrated).toMatchObject({
      schemaVersion: 17,
      permissionMode: 'request_approval',
      subagent
    })
  })

  it('v17 仅归一化子会话的伪 Plan 模式，主会话真实 Plan 保持不变', () => {
    const messages = [
      { id: 'm1', parentId: null, role: 'user' as const, content: 'hello', timestamp: 1 }
    ]
    const base = {
      schemaVersion: 17,
      id: 'session',
      workspaceRoot: '/ws',
      mode: 'plan' as const,
      permissionMode: 'auto' as const,
      codeIndexEnabled: false,
      messages,
      currentLeafId: 'm1',
      createdAt: 1,
      updatedAt: 2
    }
    const subagent = {
      lineage: {
        parentSessionId: 'parent',
        parentRunId: 'run-parent',
        rootRunId: 'run-parent',
        depth: 1,
        spawnKey: 'spawn-key',
        spawnRunId: 'run-child',
        origin: {
          kind: 'task_tool' as const,
          parentMessageId: 'message-parent',
          parentToolCallId: 'tool-parent'
        }
      },
      profile: {
        profileId: 'explore',
        name: 'Explore',
        description: 'Read-only exploration',
        systemPrompt: 'Inspect and report.',
        toolNames: ['read', 'grep'],
        permissionCeiling: 'read_only' as const,
        maxToolRounds: 20,
        configHash: 'profile-hash'
      }
    }

    const primary = migrateSessionData({ ...base, kind: 'primary' })
    const child = migrateSessionData({ ...base, kind: 'subagent', subagent })
    const historicalComposeChild = migrateSessionData({
      ...base,
      kind: 'subagent',
      mode: 'compose',
      subagent
    })

    expect(primary).toMatchObject({ schemaVersion: 23, mode: 'plan' })
    expect(child).toMatchObject({
      schemaVersion: 23,
      mode: 'default',
      messages,
      currentLeafId: 'm1',
      subagent
    })
    expect(historicalComposeChild).toMatchObject({ schemaVersion: 23, mode: 'pilot' })
  })

  it('完全访问持久值按当前 schema 原样恢复', () => {
    const migrated = migrateSessionData({
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
      kind: 'primary',
      id: 'sess_full_access',
      workspaceRoot: '/ws',
      mode: 'default',
      permissionMode: 'full_access',
      codeIndexEnabled: false,
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 2
    })

    expect(migrated.permissionMode).toBe('full_access')
  })

  it('v18 旧六阶段表在迁移到 v23 后不残留，其他历史字段保留', () => {
    const migrated = migrateSessionData({
      schemaVersion: 18,
      kind: 'primary',
      id: 'sess_v18_standard',
      workspaceRoot: '/tmp/ws',
      mode: 'compose',
      permissionMode: 'auto',
      codeIndexEnabled: false,
      messages: [
        { id: 'm1', parentId: null, role: 'user', content: '保留我', timestamp: 1 }
      ],
      currentLeafId: 'm1',
      createdAt: 1,
      updatedAt: 1,
      todos: [{ content: '保留待办', status: 'pending' }],
      activePlan: { path: '.nova/plans/2026-01-01-plan.md', title: '旧计划', updatedAt: 1 },
      composeStages: [
        { id: 'brainstorm', status: 'completed', completedAt: 10 },
        { id: 'plan', status: 'in_progress', note: '正在写方案' },
        { id: 'implement', status: 'pending' },
        { id: 'verify', status: 'pending' },
        { id: 'review', status: 'pending' },
        { id: 'report', status: 'pending' }
      ]
    })

    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.mode).toBe('pilot')
    expect(migrated.composeStages).toBeUndefined()
    expect(migrated.messages).toHaveLength(1)
    expect(migrated.todos).toEqual([{ content: '保留待办', status: 'pending' }])
    expect(migrated.activePlan?.path).toBe('.nova/plans/2026-01-01-plan.md')
  })

  it('v19 会话升级到当前版本，controlIntent 缺省即无意图', () => {
    const v19 = {
      schemaVersion: 19,
      kind: 'primary',
      id: 'sess_v19',
      workspaceRoot: '/tmp/ws',
      mode: 'default',
      permissionMode: 'auto',
      codeIndexEnabled: false,
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 1
    }

    const migrated = migrateSessionData(v19)
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.controlIntent).toBeUndefined()
  })

  it('v20 带合法 controlIntent 升级后原样保留；非法版本由 decoder 拒绝', () => {
    const controlIntent = {
      version: 1,
      operationId: 'op1',
      kind: 'stop',
      targetRunIds: ['r1'],
      targetSessionIds: [],
      requestedAt: 1
    }
    const migrated = migrateSessionData({
      schemaVersion: 20,
      kind: 'primary',
      id: 'sess_v20_intent',
      workspaceRoot: '/ws',
      mode: 'default',
      permissionMode: 'auto',
      codeIndexEnabled: false,
      messages: [],
      currentLeafId: null,
      createdAt: 1,
      updatedAt: 1,
      controlIntent
    })

    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.controlIntent).toEqual(controlIntent)
    expect(() => decodeSessionControlIntent({ ...controlIntent, version: 2 })).toThrow()
    expect(decodeSessionControlIntent(null)).toBeUndefined()
  })

  it('v22 compose 会话迁移为 pilot：移除阶段状态，保留消息、待办与计划', () => {
    const messages = [
      { id: 'm1', parentId: null, role: 'user', content: '做这个功能', timestamp: 1 },
      {
        id: 'm2',
        parentId: 'm1',
        role: 'assistant',
        content: '完成',
        timestamp: 2,
        blocks: [
          { type: 'tool', toolCallId: 't1', toolName: 'browser_capture', status: 'success', result: '截图已保存', artifactId: 'artifact-1' }
        ]
      }
    ]
    const v22 = {
      schemaVersion: 22,
      kind: 'primary',
      id: 'sess_v22',
      workspaceRoot: '/tmp/ws',
      mode: 'compose',
      permissionMode: 'auto',
      codeIndexEnabled: true,
      messages,
      currentLeafId: 'm2',
      todos: [{ content: '实现功能', status: 'completed' }],
      activePlan: { path: '.nova/plans/2026-01-01-plan.md', title: '旧计划', updatedAt: 3 },
      composeStages: [{ id: 'interview', status: 'completed' }],
      composeReviewLoops: 2,
      composePlanApproval: { status: 'approved', approvedAt: 5 },
      createdAt: 1,
      updatedAt: 2
    }

    const migrated = migrateSessionData(v22)
    expect(migrated.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    expect(migrated.mode).toBe('pilot')
    expect(migrated.composeStages).toBeUndefined()
    expect(migrated.composeReviewLoops).toBeUndefined()
    expect(migrated.composePlanApproval).toBeUndefined()
    expect(migrated.messages).toEqual(messages)
    expect(migrated.todos).toEqual(v22.todos)
    expect(migrated.activePlan).toEqual(v22.activePlan)
    expect(migrated.codeIndexEnabled).toBe(true)
    // 迁移后的会话再次读取仍是同一结果，不会重复改写终态
    expect(migrateSessionData(migrated)).toEqual(migrated)
  })

  it('当前 schema 不再接受 compose', () => {
    expect(() =>
      migrateSessionData({
        schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
        kind: 'primary',
        id: 'sess_current_compose',
        workspaceRoot: '/ws',
        mode: 'compose',
        permissionMode: 'auto',
        messages: [],
        createdAt: 1,
        updatedAt: 1
      })
    ).toThrow(/会话 mode 非法/)
  })

  it('未来 schemaVersion fail closed，绝不被降级为当前版本', () => {
    expect(() => migrateSessionData({ schemaVersion: CURRENT_SESSION_SCHEMA_VERSION + 1 })).toThrow(
      `会话 schemaVersion ${CURRENT_SESSION_SCHEMA_VERSION + 1} 高于当前支持的 ${CURRENT_SESSION_SCHEMA_VERSION}，拒绝降级读取`
    )
  })
})

describe('migrateSessionFile 数据完整性', () => {
  const messages = [
    { id: 'm1', role: 'user', content: '第一条', timestamp: 1 },
    { id: 'm2', role: 'assistant', content: '第二条', timestamp: 2 }
  ]
  const v22Messages = [
    { ...messages[0], parentId: null },
    { ...messages[1], parentId: 'm1' }
  ]

  function createSession(
    schemaVersion: number,
    options: { inlineMessages?: unknown[]; jsonl?: string } = {}
  ) {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'nova-session-migration-integrity-'))
    const sessionId = `sess_v${schemaVersion}`
    const sessionDir = join(sessionsDir, sessionId)
    mkdirSync(sessionDir)
    writeFileSync(
      join(sessionDir, SESSION_DATA_FILE),
      JSON.stringify({
        schemaVersion,
        kind: 'primary',
        id: sessionId,
        workspaceRoot: '/ws',
        mode: 'default',
        permissionMode: 'auto',
        codeIndexEnabled: false,
        ...(options.inlineMessages ? { messages: options.inlineMessages } : {}),
        currentLeafId: 'm2',
        createdAt: 1,
        updatedAt: 2
      }),
      'utf8'
    )
    if (options.jsonl !== undefined) {
      writeFileSync(join(sessionDir, SESSION_MESSAGES_FILE), options.jsonl, 'utf8')
    }
    return { sessionsDir, sessionId, sessionDir }
  }

  it('v2 内联消息拆出后按迁移后的消息树写入叶节点与计数', () => {
    const { sessionsDir, sessionId, sessionDir } = createSession(2, { inlineMessages: messages })
    try {
      const migrated = migrateSessionFile(sessionsDir, sessionId)
      expect(migrated?.messages.map(message => message.id)).toEqual(['m1', 'm2'])
      expect(migrated?.messages.map(message => message.parentId)).toEqual([null, 'm1'])
      expect(migrated?.currentLeafId).toBe('m2')
      expect(migrated?.messageCount).toBe(2)
      const metadata = JSON.parse(readFileSync(join(sessionDir, SESSION_DATA_FILE), 'utf8')) as {
        messageCount?: number
        currentLeafId?: string
      }
      expect(metadata).toMatchObject({ messageCount: 2, currentLeafId: 'm2' })
      expect(readFileSync(join(sessionDir, SESSION_MESSAGES_FILE), 'utf8').trim().split('\n'))
        .toHaveLength(2)
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  })

  it('v3 JSONL 补 parentId 后保留原消息备份并计算激活路径计数', () => {
    const originalJsonl = messages.map(message => JSON.stringify(message)).join('\n') + '\n'
    const { sessionsDir, sessionId, sessionDir } = createSession(3, { jsonl: originalJsonl })
    try {
      const migrated = migrateSessionFile(sessionsDir, sessionId)
      expect(migrated?.messages.map(message => message.parentId)).toEqual([null, 'm1'])
      expect(migrated?.messageCount).toBe(2)
      const persisted = readFileSync(join(sessionDir, SESSION_MESSAGES_FILE), 'utf8')
        .trim().split('\n').map(line => JSON.parse(line) as { parentId?: string | null })
      expect(persisted.map(message => message.parentId)).toEqual([null, 'm1'])
      expect(readFileSync(join(sessionDir, `${SESSION_MESSAGES_FILE}.backup`), 'utf8')).toBe(originalJsonl)
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  })

  it('v22 纯元数据迁移不改写消息文件字节', () => {
    const originalJsonl = v22Messages.map(message => `  ${JSON.stringify(message)}  `).join('\n')
    const { sessionsDir, sessionId, sessionDir } = createSession(22, { jsonl: originalJsonl })
    try {
      const migrated = migrateSessionFile(sessionsDir, sessionId)
      expect(migrated?.messages.map(message => message.id)).toEqual(['m1', 'm2'])
      expect(migrated?.messageCount).toBe(2)
      expect(readFileSync(join(sessionDir, SESSION_MESSAGES_FILE), 'utf8')).toBe(originalJsonl)
      expect(readFileSync(join(sessionDir, `${SESSION_MESSAGES_FILE}.backup`), 'utf8')).toBe(originalJsonl)
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  })

  it('v22 中间坏行使迁移失败且两个事实文件保持原字节', () => {
    const originalJsonl = `${JSON.stringify(messages[0])}\nnot-json\n${JSON.stringify(messages[1])}\n`
    const { sessionsDir, sessionId, sessionDir } = createSession(22, { jsonl: originalJsonl })
    const metadataPath = join(sessionDir, SESSION_DATA_FILE)
    const originalMetadata = readFileSync(metadataPath, 'utf8')
    try {
      expect(() => migrateSessionFile(sessionsDir, sessionId)).toThrow(new RegExp(sessionId))
      expect(readFileSync(metadataPath, 'utf8')).toBe(originalMetadata)
      expect(readFileSync(join(sessionDir, SESSION_MESSAGES_FILE), 'utf8')).toBe(originalJsonl)
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  })

  it('v22 末行截断沿用运行时跳过语义但绝不重写原消息文件', () => {
    const originalJsonl = `${JSON.stringify(v22Messages[0])}\n${JSON.stringify(v22Messages[1])}\n{"id":"cut"`
    const { sessionsDir, sessionId, sessionDir } = createSession(22, { jsonl: originalJsonl })
    try {
      const migrated = migrateSessionFile(sessionsDir, sessionId)
      expect(migrated?.messages.map(message => message.id)).toEqual(['m1', 'm2'])
      expect(migrated?.messageCount).toBe(2)
      expect(readFileSync(join(sessionDir, SESSION_MESSAGES_FILE), 'utf8')).toBe(originalJsonl)
      migrateSessionFile(sessionsDir, sessionId)
      expect(readFileSync(join(sessionDir, SESSION_MESSAGES_FILE), 'utf8')).toBe(originalJsonl)
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  })

  it('未来版本不做任何写盘或备份', () => {
    const originalJsonl = messages.map(message => JSON.stringify(message)).join('\n') + '\n'
    const { sessionsDir, sessionId, sessionDir } = createSession(
      CURRENT_SESSION_SCHEMA_VERSION + 1,
      { jsonl: originalJsonl }
    )
    const metadataPath = join(sessionDir, SESSION_DATA_FILE)
    const originalMetadata = readFileSync(metadataPath, 'utf8')
    try {
      expect(() => migrateSessionFile(sessionsDir, sessionId)).toThrow(/高于当前支持/)
      expect(readFileSync(metadataPath, 'utf8')).toBe(originalMetadata)
      expect(readFileSync(join(sessionDir, SESSION_MESSAGES_FILE), 'utf8')).toBe(originalJsonl)
      expect(existsSync(join(sessionDir, `${SESSION_DATA_FILE}.backup`))).toBe(false)
      expect(existsSync(join(sessionDir, `${SESSION_MESSAGES_FILE}.backup`))).toBe(false)
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  })

  const realIo: SessionMigrationIo = {
    readFile: filePath => readFileSync(filePath, 'utf8'),
    atomicWrite: (filePath, content) => atomicWriteFileSync(filePath, content, 'utf8'),
    copyFile: (source, destination) => copyFileSync(source, destination, fsConstants.COPYFILE_EXCL)
  }

  it('消息读取失败连续两个周期都保持事实文件不变并报告会话与原因', () => {
    const originalJsonl = v22Messages.map(message => JSON.stringify(message)).join('\n') + '\n'
    const { sessionsDir, sessionId, sessionDir } = createSession(22, { jsonl: originalJsonl })
    const metadataPath = join(sessionDir, SESSION_DATA_FILE)
    const originalMetadata = readFileSync(metadataPath, 'utf8')
    const io: SessionMigrationIo = {
      ...realIo,
      readFile: filePath => {
        if (filePath.endsWith(SESSION_MESSAGES_FILE)) {
          const error = new Error('injected read failure') as Error & { code?: string }
          error.code = 'EIO'
          throw error
        }
        return realIo.readFile(filePath)
      }
    }
    try {
      for (let cycle = 0; cycle < 2; cycle++) {
        expect(() => migrateSessionFile(sessionsDir, sessionId, io))
          .toThrow(new RegExp(`${sessionId}.*injected read failure`))
        expect(readFileSync(metadataPath, 'utf8')).toBe(originalMetadata)
        expect(readFileSync(join(sessionDir, SESSION_MESSAGES_FILE), 'utf8')).toBe(originalJsonl)
      }
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true })
    }
  })

  it.each([
    ['session-backup', SESSION_BACKUP_FILE],
    ['messages-backup', `${SESSION_MESSAGES_FILE}.backup`],
    ['messages-write', SESSION_MESSAGES_FILE],
    ['metadata-write', SESSION_DATA_FILE]
  ] as const)('写入边界 %s 中断后可恢复且重复迁移不再改写事实', (boundary, targetName) => {
    const originalJsonl = messages.map(message => JSON.stringify(message)).join('\n') + '\n'
    const actual = createSession(3, { jsonl: originalJsonl })
    const expected = createSession(3, { jsonl: originalJsonl })
    const roots = [actual.sessionsDir, expected.sessionsDir]
    try {
      migrateSessionFile(expected.sessionsDir, expected.sessionId, realIo)
      let faultPending = true
      const failingIo: SessionMigrationIo = {
        ...realIo,
        atomicWrite: (filePath, content) => {
          if (faultPending && filePath.endsWith(targetName) &&
            ((boundary === 'messages-write' && targetName === SESSION_MESSAGES_FILE) ||
              (boundary === 'metadata-write' && targetName === SESSION_DATA_FILE))) {
            faultPending = false
            throw new Error(`injected ${boundary}`)
          }
          realIo.atomicWrite(filePath, content)
        },
        copyFile: (source, destination) => {
          if (faultPending && destination.endsWith(targetName) &&
            (boundary === 'session-backup' || boundary === 'messages-backup')) {
            faultPending = false
            throw new Error(`injected ${boundary}`)
          }
          realIo.copyFile(source, destination)
        }
      }
      expect(() => migrateSessionFile(actual.sessionsDir, actual.sessionId, failingIo)).toThrow(boundary)

      let messageWrites = 0
      const retryIo: SessionMigrationIo = {
        ...realIo,
        atomicWrite: (filePath, content) => {
          if (filePath.endsWith(SESSION_MESSAGES_FILE)) messageWrites += 1
          realIo.atomicWrite(filePath, content)
        }
      }
      migrateSessionFile(actual.sessionsDir, actual.sessionId, retryIo)
      const names = [
        SESSION_DATA_FILE,
        SESSION_MESSAGES_FILE,
        SESSION_BACKUP_FILE,
        `${SESSION_MESSAGES_FILE}.backup`
      ]
      const snapshot = (sessionDir: string) => names.map(name =>
        readFileSync(join(sessionDir, name), 'utf8'))
      expect(snapshot(actual.sessionDir)).toEqual(snapshot(expected.sessionDir))
      expect(readFileSync(join(actual.sessionDir, `${SESSION_MESSAGES_FILE}.backup`), 'utf8'))
        .toBe(originalJsonl)
      if (boundary === 'metadata-write') expect(messageWrites).toBe(0)

      const committed = snapshot(actual.sessionDir)
      migrateSessionFile(actual.sessionsDir, actual.sessionId, retryIo)
      expect(snapshot(actual.sessionDir)).toEqual(committed)
    } finally {
      for (const root of roots) rmSync(root, { recursive: true, force: true })
    }
  })
})
