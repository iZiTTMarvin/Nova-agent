import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import {
  initSessionStoreHost,
  resetSessionStoreHostForTests
} from '../../../../src/main/services/SessionStoreHost'
import { verifyDevLinkReference } from '../../../../src/main/learning/LearningSurfaceHost'
import { listNovaLearningChanges, verifyNovaLearningChange } from '../../../../src/main/learning/LearningChangeHost'
import { resolveLearningDelivery } from '../../../../src/main/learning/LearningDelivery'
import { readWorkspaceSourceSlice } from '../../../../src/runtime/learning/knowledge/evidence/WorkspaceEvidencePort'
import { getFilesDir, getForwardDir, writeManifest } from '../../../../src/runtime/checkpoints/manifest'

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'nova-devlink-app-')) }
}))

describe('学习侧 Nova 改动来源', () => {
  let sessionsRoot: string
  let workspaceRoot: string

  beforeEach(() => {
    sessionsRoot = mkdtempSync(join(tmpdir(), 'nova-devlink-sess-'))
    workspaceRoot = join(sessionsRoot, 'workspace')
    mkdirSync(workspaceRoot, { recursive: true })
    resetSessionStoreHostForTests()
    initSessionStoreHost(sessionsRoot)
  })

  afterEach(() => {
    resetSessionStoreHostForTests()
    rmSync(sessionsRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })

  function createDevSession(withChanges: boolean, backupPruned = false): { sessionId: string; messageId: string } {
    const store = initSessionStoreHost(sessionsRoot)
    const session = store.create(workspaceRoot, 'default')
    store.updateTitle(session.id, '保存流程重构', 'manual')
    store.appendMessage(session.id, {
      id: 'msg-user-1', parentId: null, role: 'user', content: '改一下保存入口',
      messageSchemaVersion: 1
    })
    const messageId = 'msg-assistant-1'
    store.appendMessage(session.id, {
      id: messageId,
      parentId: 'msg-user-1',
      role: 'assistant',
      content: '已经把保存入口改成先写库再返回。',
      blocks: [
        { type: 'tool', toolCallId: 'fake', toolName: 'write', arguments: { path: 'src/not-authoritative.ts' }, status: 'error' },
        { type: 'text', content: '已经把保存入口改成先写库再返回。' }
      ],
      messageSchemaVersion: 1
    })
    if (withChanges) {
      writeManifest(join(sessionsRoot, 'sessions'), {
        sessionId: session.id,
        messageId,
        workspaceRoot,
        createdFiles: ['src/api.ts'],
        modifiedFiles: ['src/db.ts'],
        deletedFiles: [],
        status: 'active',
        createdAt: 1_700_000_000_000,
        ...(backupPruned ? { backupPruned: true, forwardPruned: true } : {})
      })
      if (!backupPruned) {
        const before = join(getFilesDir(join(sessionsRoot, 'sessions'), session.id, messageId), 'src/db.ts')
        const afterDb = join(getForwardDir(join(sessionsRoot, 'sessions'), session.id, messageId), 'src/db.ts')
        const afterApi = join(getForwardDir(join(sessionsRoot, 'sessions'), session.id, messageId), 'src/api.ts')
        for (const path of [before, afterDb, afterApi]) mkdirSync(dirname(path), { recursive: true })
        writeFileSync(before, 'return save()\n')
        writeFileSync(afterDb, 'await save()\nreturn\n')
        writeFileSync(afterApi, 'export const saved = true\n')
      }
    }
    return { sessionId: session.id, messageId }
  }

  it('文件只来自检查点清单，原因、回复摘录和前后差异来自持久化记录', async () => {
    const { sessionId, messageId } = createDevSession(true)
    const verified = verifyDevLinkReference(workspaceRoot, sessionId, messageId)
    expect(verified.ok).toBe(true)
    if (verified.ok) {
      expect(verified.context.files).toEqual(['src/api.ts', 'src/db.ts'])
      expect(verified.context.title).toBe('改一下保存入口')
      expect(verified.context.reason).toBe('改一下保存入口')
      expect(verified.context.assistantExcerpt).toContain('先写库再返回')
      expect(verified.context.files).not.toContain('src/not-authoritative.ts')
      expect(verified.context.diffText).toContain('-return save()')
      expect(verified.context.diffText).toContain('+await save()')
      expect(verified.context.hasBeforeSnapshots).toBe(true)
    }
    expect(verifyNovaLearningChange(workspaceRoot, sessionId, messageId)).toEqual({ ok: true })
    expect(await listNovaLearningChanges(workspaceRoot)).toEqual([
      expect.objectContaining({
        source: { source: 'nova_turn', devSessionId: sessionId, devMessageId: messageId },
        title: '改一下保存入口', fileCount: 2, hasCompleteDiff: true
      })
    ])
  })

  it('备份已清理时保留改动记录，并明确差异不完整', async () => {
    const { sessionId, messageId } = createDevSession(true, true)
    const verified = verifyDevLinkReference(workspaceRoot, sessionId, messageId)
    expect(verified.ok).toBe(true)
    if (verified.ok) {
      expect(verified.context.diffText).toBe('')
      expect(verified.context.hasBeforeSnapshots).toBe(false)
      expect(verified.context.omittedFileCount).toBe(2)
    }
    expect((await listNovaLearningChanges(workspaceRoot))[0]?.hasCompleteDiff).toBe(false)
  })

  it('超过阈值的大改动只生成目录概览，不再读取全部快照算 diff', () => {
    const store = initSessionStoreHost(sessionsRoot)
    const session = store.create(workspaceRoot, 'default')
    store.appendMessage(session.id, {
      id: 'msg-user-big', parentId: null, role: 'user', content: '重构整个子代理系统',
      messageSchemaVersion: 1
    })
    const messageId = 'msg-assistant-big'
    store.appendMessage(session.id, {
      id: messageId, parentId: 'msg-user-big', role: 'assistant', content: '已完成模块拆分',
      blocks: [{ type: 'text', content: '已完成模块拆分' }], messageSchemaVersion: 1
    })
    const modifiedFiles = Array.from({ length: 18 }, (_, i) =>
      i < 12 ? `src/runtime/subagents/part${i}.ts` : `src/renderer/subagents/view${i}.tsx`
    )
    writeManifest(join(sessionsRoot, 'sessions'), {
      sessionId: session.id,
      messageId,
      workspaceRoot,
      createdFiles: [],
      modifiedFiles,
      deletedFiles: [],
      status: 'active',
      createdAt: 1_700_000_000_001
    })
    const loaded = verifyDevLinkReference(workspaceRoot, session.id, messageId)
    expect(loaded.ok).toBe(true)
    if (loaded.ok) {
      expect(loaded.context.summaryOnly).toBe(true)
      expect(loaded.context.totalFileCount).toBe(18)
      expect(loaded.context.diffText).toContain('src/runtime/subagents（12 个文件）')
      expect(loaded.context.diffText).toContain('src/renderer/subagents（6 个文件）')
    }
  })

  it('没改过代码、会话不存在、跨项目、非开发会话、消息不存在都被拒绝', () => {
    const plain = createDevSession(false)
    expect(verifyDevLinkReference(workspaceRoot, plain.sessionId, plain.messageId).ok).toBe(false)
    const { sessionId, messageId } = createDevSession(true)
    expect(verifyDevLinkReference(workspaceRoot, 'missing', messageId).ok).toBe(false)
    expect(verifyDevLinkReference(join(sessionsRoot, 'other'), sessionId, messageId).ok).toBe(false)
    expect(verifyDevLinkReference(workspaceRoot, sessionId, 'missing-message').ok).toBe(false)

    const store = initSessionStoreHost(sessionsRoot)
    const learn = store.create(workspaceRoot, 'learn')
    store.appendMessage(learn.id, {
      id: 'learn-msg', parentId: null, role: 'assistant', content: '讲解',
      blocks: [{ type: 'text', content: '讲解' }], messageSchemaVersion: 1
    })
    expect(verifyDevLinkReference(workspaceRoot, learn.id, 'learn-msg').ok).toBe(false)
  })

  it('用户看到短话，原始请求与差异只进模型输入', async () => {
    const { sessionId, messageId } = createDevSession(true)
    const text = await resolveLearningDelivery(
      JSON.stringify({ kind: 'deliver_command', action: {
        type: 'explain_change', source: 'nova_turn', devSessionId: sessionId, devMessageId: messageId
      } }),
      {
        loadTopicTitle: async () => null,
        loadChange: async source => source.source === 'nova_turn'
          ? verifyDevLinkReference(workspaceRoot, source.devSessionId, source.devMessageId)
          : { ok: false, message: 'unused' },
        loadSnapshot: async () => null
      }
    )
    expect(text.displayText).toBe('帮我搞懂「改一下保存入口」里的这次改动')
    expect(text.modelInput).toContain('src/db.ts')
    expect(text.modelInput).toContain('先写库再返回')
    expect(text.modelInput).toContain('原来是什么行为')
    expect(text.modelInput).toContain('+await save()')
    for (const leaked of [sessionId, messageId]) {
      expect(text.displayText).not.toContain(leaked)
      expect(text.modelInput).not.toContain(leaked)
    }
  })

  it('超过 1000 行的大文件改动仍输出带上下文的真实 hunk 差异，多处分散改动与裁剪省略均可见', async () => {
    const store = initSessionStoreHost(sessionsRoot)
    const session = store.create(workspaceRoot, 'default')
    store.appendMessage(session.id, {
      id: 'msg-user-large-file',
      parentId: null,
      role: 'user',
      content: '修复大文件里的状态同步逻辑',
      messageSchemaVersion: 1
    })
    const messageId = 'msg-assistant-large-file'
    store.appendMessage(session.id, {
      id: messageId,
      parentId: 'msg-user-large-file',
      role: 'assistant',
      content: '已修复顶部超时常量与底部取消清理路径。',
      blocks: [{ type: 'text', content: '已修复顶部超时常量与底部取消清理路径。' }],
      messageSchemaVersion: 1
    })

    // 构造 1400 行大文件，在第 60 行和第 1320 行各做一次分散改动（头尾跨度 > 1200 行）
    const beforeLines = Array.from({ length: 1400 }, (_, i) => `export const line_${i + 1} = ${i + 1} // anchor-${i + 1}`)
    const afterLines = [...beforeLines]
    afterLines[59] = 'export const line_60 = 6000 // updated-timeout'
    afterLines[1319] = 'export const line_1320 = 0 // fixed-cleanup'

    // 再构造一个 1200 行大文件，中间 400 行整体重写以验证裁剪后省略提示可见
    const bigBefore = Array.from({ length: 1200 }, (_, i) => `const row_${i + 1} = "old_${i + 1}"`)
    const bigAfter = bigBefore.map((line, i) => (i >= 400 && i < 800 ? `const row_${i + 1} = "new_${i + 1}"` : line))

    writeManifest(join(sessionsRoot, 'sessions'), {
      sessionId: session.id,
      messageId,
      workspaceRoot,
      createdFiles: [],
      modifiedFiles: ['src/largeEngine.ts', 'src/hugeRewrite.ts'],
      deletedFiles: [],
      status: 'active',
      createdAt: 1_700_000_000_002
    })
    for (const [rel, oldContent, newContent] of [
      ['src/largeEngine.ts', beforeLines.join('\n'), afterLines.join('\n')],
      ['src/hugeRewrite.ts', bigBefore.join('\n'), bigAfter.join('\n')]
    ] as const) {
      const beforePath = join(getFilesDir(join(sessionsRoot, 'sessions'), session.id, messageId), rel)
      const afterPath = join(getForwardDir(join(sessionsRoot, 'sessions'), session.id, messageId), rel)
      mkdirSync(dirname(beforePath), { recursive: true })
      mkdirSync(dirname(afterPath), { recursive: true })
      writeFileSync(beforePath, oldContent)
      writeFileSync(afterPath, newContent)
    }

    const verified = verifyDevLinkReference(workspaceRoot, session.id, messageId)
    expect(verified.ok).toBe(true)
    if (!verified.ok) return
    expect(verified.context.omittedFileCount).toBe(0)
    expect(verified.context.diffText).toContain('--- a/src/largeEngine.ts')
    expect(verified.context.diffText).toContain('-export const line_60 = 60 // anchor-60')
    expect(verified.context.diffText).toContain('+export const line_60 = 6000 // updated-timeout')
    expect(verified.context.diffText).toContain('-export const line_1320 = 1320 // anchor-1320')
    expect(verified.context.diffText).toContain('+export const line_1320 = 0 // fixed-cleanup')
    // 保留 3 行周边上下文
    expect(verified.context.diffText).toContain(' export const line_59 = 59 // anchor-59')
    expect(verified.context.diffText).toContain(' export const line_1321 = 1321 // anchor-1321')
    // 大段重写被预算裁剪并显式提示省略行数
    expect(verified.context.diffText).toContain('--- a/src/hugeRewrite.ts')
    expect(verified.context.diffText).toMatch(/未展示|省略/)
    expect(verified.context.omittedLineCount).toBeGreaterThan(0)

    // 真实学习拆解链路：大文件 hunk 差异完整进入模型输入
    const delivery = await resolveLearningDelivery(
      JSON.stringify({
        kind: 'deliver_command',
        action: { type: 'explain_change', source: 'nova_turn', devSessionId: session.id, devMessageId: messageId }
      }),
      {
        loadTopicTitle: async () => null,
        loadChange: async source => source.source === 'nova_turn'
          ? verifyDevLinkReference(workspaceRoot, source.devSessionId, source.devMessageId)
          : { ok: false, message: 'unused' },
        loadSnapshot: async () => null
      }
    )
    expect(delivery.modelInput).toContain('updated-timeout')
    expect(delivery.modelInput).toContain('fixed-cleanup')
  })

  it('从开发轮次已落盘的命令输出提取只读实测摘录，并支持安全读取工作区源码片段', async () => {
    const store = initSessionStoreHost(sessionsRoot)
    const session = store.create(workspaceRoot, 'default')
    store.appendMessage(session.id, {
      id: 'msg-user-run', parentId: null, role: 'user', content: '补齐检索器并验证输出',
      messageSchemaVersion: 1
    })
    const messageId = 'msg-assistant-run'
    store.appendMessage(session.id, {
      id: messageId,
      parentId: 'msg-user-run',
      role: 'assistant',
      content: '已完成检索器实现。',
      blocks: [
        {
          type: 'tool',
          toolCallId: 'cmd-1',
          toolName: 'bash',
          arguments: { command: 'pytest -q tests/test_rag.py' },
          status: 'success',
          result: '12 passed in 0.42s\nTop-1 score: 0.91'
        },
        { type: 'text', content: '已完成检索器实现。' }
      ],
      messageSchemaVersion: 1
    })
    writeManifest(join(sessionsRoot, 'sessions'), {
      sessionId: session.id,
      messageId,
      workspaceRoot,
      createdFiles: ['src/rag.py'],
      modifiedFiles: [],
      deletedFiles: [],
      status: 'active',
      createdAt: 1_700_000_000_009
    })
    const afterPath = join(getForwardDir(join(sessionsRoot, 'sessions'), session.id, messageId), 'src/rag.py')
    mkdirSync(dirname(afterPath), { recursive: true })
    writeFileSync(afterPath, 'def retrieve(q):\n    return [q]\n')

    const verified = verifyDevLinkReference(workspaceRoot, session.id, messageId)
    expect(verified.ok).toBe(true)
    if (verified.ok) {
      expect(verified.context.runOutputs).toEqual([
        expect.objectContaining({
          command: 'pytest -q tests/test_rag.py',
          output: expect.stringContaining('12 passed')
        })
      ])
    }

    const delivery = await resolveLearningDelivery(
      JSON.stringify({
        kind: 'deliver_command',
        action: { type: 'explain_change', source: 'nova_turn', devSessionId: session.id, devMessageId: messageId }
      }),
      {
        loadTopicTitle: async () => null,
        loadChange: async source => source.source === 'nova_turn'
          ? verifyDevLinkReference(workspaceRoot, source.devSessionId, source.devMessageId)
          : { ok: false, message: 'unused' },
        loadSnapshot: async () => null
      }
    )
    expect(delivery.modelInput).toContain('开发阶段实测运行记录')
    expect(delivery.modelInput).toContain('Top-1 score: 0.91')

    // 工作区源码片段读取：允许合法路径与行范围，拦截路径穿越、跳过目录(.git)、大小写敏感文件与指向敏感文件的符号链接
    mkdirSync(join(workspaceRoot, 'src'), { recursive: true })
    mkdirSync(join(workspaceRoot, '.git'), { recursive: true })
    writeFileSync(join(workspaceRoot, 'src/demo.ts'), 'line1\nline2\nline3\nline4\n')
    writeFileSync(join(workspaceRoot, '.env'), 'SECRET=1\n')
    writeFileSync(join(workspaceRoot, '.git/config'), '[core]\n\trepositoryformatversion = 0\n')
    writeFileSync(join(workspaceRoot, 'Credentials.json'), '{"token":"secret"}\n')

    const okSlice = await readWorkspaceSourceSlice(workspaceRoot, 'src/demo.ts:2-3')
    expect(okSlice).toEqual({
      ok: true,
      filePath: 'src/demo.ts',
      startLine: 2,
      text: 'line2\nline3',
      changed: false
    })
    const traversal = await readWorkspaceSourceSlice(workspaceRoot, '../outside.ts:1-5')
    expect(traversal.ok).toBe(false)
    const secret = await readWorkspaceSourceSlice(workspaceRoot, '.env:1-5')
    expect(secret).toEqual(expect.objectContaining({ ok: false, reason: 'denied' }))
    const gitConfig = await readWorkspaceSourceSlice(workspaceRoot, '.git/config:1-5')
    expect(gitConfig).toEqual(expect.objectContaining({ ok: false, reason: 'denied' }))
    const upperCred = await readWorkspaceSourceSlice(workspaceRoot, 'Credentials.json:1-5')
    expect(upperCred).toEqual(expect.objectContaining({ ok: false, reason: 'denied' }))

    let symlinkCreated = false
    try {
      symlinkSync(join(workspaceRoot, '.env'), join(workspaceRoot, 'src/alias.ts'))
      symlinkCreated = true
    } catch {
      // Windows 非管理员/未开开发者模式可能无法建文件符号链接，跳过该子断言
    }
    if (symlinkCreated) {
      const symlinkSecret = await readWorkspaceSourceSlice(workspaceRoot, 'src/alias.ts:1-5')
      expect(symlinkSecret).toEqual(expect.objectContaining({ ok: false, reason: 'denied' }))
    }
  })
})
