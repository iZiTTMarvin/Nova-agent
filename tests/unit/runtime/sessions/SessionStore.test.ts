import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import {
  SessionStore,
  deriveChildSessionId,
  __takeMetadataDiskReads,
  __takeJsonlFullReads
} from '../../../../src/runtime/sessions/SessionStore'
import { CURRENT_SESSION_SCHEMA_VERSION } from '../../../../src/runtime/sessions/migrations'
import { resetSessionIndexHostForTests, getSessionIndex, sessionIndexCacheSizeForTests } from '../../../../src/runtime/sessions/SessionIndexHost'
import type { Mode } from '../../../../src/shared/session'

/** 创建临时目录用于测试 */
let tmpDir: string

beforeEach(() => {
  // 防止 SessionIndexHost 模块级缓存跨测试文件泄漏
  resetSessionIndexHostForTests()
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-session-test-'))
})

afterEach(() => {
  // 先关索引连接，再删临时目录，避免 Windows 上 messages-index.sqlite EBUSY
  resetSessionIndexHostForTests()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('SessionStore', () => {
  describe('内存草稿', () => {
    it('回收草稿只删除草稿附件，保留正式历史与附件', () => {
      const store = new SessionStore(tmpDir)
      const draft = store.create('/workspace', 'default', { deferPersistence: true })
      const saved = store.create('/workspace')
      for (const session of [draft, saved]) {
        const images = path.join(tmpDir, 'sessions', session.id, 'images')
        fs.mkdirSync(images, { recursive: true })
        fs.writeFileSync(path.join(images, 'attachment.png'), 'image')
      }
      store.discardDrafts()
      expect(store.load(draft.id)).toBeNull()
      expect(fs.existsSync(path.join(tmpDir, 'sessions', draft.id))).toBe(false)
      expect(store.load(saved.id)?.id).toBe(saved.id)
      expect(fs.existsSync(path.join(tmpDir, 'sessions', saved.id, 'images', 'attachment.png'))).toBe(true)
    })
    it('配置和预热保存只留在内存，首条消息连同图片目录成为可恢复历史', () => {
      const store = new SessionStore(tmpDir)
      const draft = store.create('/workspace', 'default', { deferPersistence: true })
      store.updateMode(draft.id, 'plan')
      store.updatePermissionMode(draft.id, 'auto')
      store.updateReasoningEffortOverride(draft.id, 'high')
      const loaded = store.load(draft.id)!
      loaded.frozenSystemPrompt = 'frozen'
      store.save(loaded)
      loaded.mode = 'default'
      expect(store.load(draft.id)?.mode).toBe('plan')
      expect(store.loadForDisplay(draft.id, { tailLimit: 20 })?.hasMore).toBe(false)
      expect(store.list()).toEqual([])
      expect(new SessionStore(tmpDir).load(draft.id)).toBeNull()
      const images = path.join(tmpDir, 'sessions', draft.id, 'images')
      fs.mkdirSync(images, { recursive: true })
      fs.writeFileSync(path.join(images, 'attachment.png'), 'image')
      const message = { id: 'user-first', role: 'user' as const, content: 'hello', timestamp: 1 }
      expect(store.appendMessageFast(draft.id, message)).toMatchObject({ ok: true, status: 'appended' })
      expect(store.appendMessageFast(draft.id, message)).toMatchObject({ ok: true, status: 'already_exists' })
      const recovered = new SessionStore(tmpDir).load(draft.id)!
      expect(recovered).toMatchObject({ mode: 'plan', permissionMode: 'auto', reasoningEffortOverride: 'high', frozenSystemPrompt: 'frozen', messageCount: 1 })
      expect(recovered.messages.map(item => item.content)).toEqual(['hello'])
      expect(fs.readFileSync(path.join(images, 'attachment.png'), 'utf8')).toBe('image')
      expect(store.listDrafts()).toEqual([])
    })

    it('首发发布失败保留草稿与配置，重试只提交一条消息', () => {
      const store = new SessionStore(tmpDir)
      const draft = store.create('/workspace', 'learn', { deferPersistence: true })
      const blockedMetadata = path.join(tmpDir, 'sessions', draft.id, 'session.json')
      fs.mkdirSync(blockedMetadata, { recursive: true })
      const message = { id: 'first', role: 'user' as const, content: 'question', timestamp: 1 }
      expect(store.appendMessageFast(draft.id, message)).toMatchObject({ ok: false, status: 'failed' })
      fs.rmdirSync(blockedMetadata)
      expect(store.isDraft(draft.id)).toBe(true)
      expect(store.list()).toEqual([])
      expect(store.load(draft.id)?.messages).toEqual([])
      expect(store.appendMessageFast(draft.id, message).ok).toBe(true)
      expect(new SessionStore(tmpDir).load(draft.id)?.messages).toHaveLength(1)
    })
  })
  describe('createChildIfAbsent', () => {
    const spawnKey = 'task_tool:stable-spawn-key'
    const createCommand = () => ({
      childSessionId: deriveChildSessionId(spawnKey),
      workspaceRoot: path.resolve(tmpDir, 'workspace'),
      mode: 'default' as const,
      permissionMode: 'request_approval' as const,
      task: 'inspect the runtime',
      subagent: {
        lineage: {
          parentSessionId: 'sess-parent',
          parentRunId: 'run-parent',
          rootRunId: 'run-parent',
          depth: 1,
          spawnKey,
          spawnRunId: '11111111-2222-3333-4444-555555555555',
          origin: {
            kind: 'task_tool' as const,
            parentMessageId: 'msg-parent',
            parentToolCallId: 'call-task'
          }
        },
        profile: {
          profileId: 'explore',
          name: 'explore',
          description: 'read only',
          systemPrompt: 'private prompt',
          toolNames: ['read', 'grep'],
          permissionCeiling: 'read_only' as const,
          maxToolRounds: 20,
          configHash: 'a'.repeat(64)
        }
      }
    })

    it('使用传入的 childSessionId 发布稳定身份，并把原始 task 作为唯一首条 user message 原子发布', () => {
      const store = new SessionStore(tmpDir)
      const first = store.createChildIfAbsent(createCommand())

      expect(first.created).toBe(true)
      expect(first.session.id).toBe(deriveChildSessionId(spawnKey))
      expect(first.session.kind).toBe('subagent')
      expect(first.session.messages).toHaveLength(1)
      expect(first.session.messages[0]).toEqual(
        expect.objectContaining({ role: 'user', content: 'inspect the runtime' })
      )
      expect(store.load(first.session.id)?.messages).toHaveLength(1)
    })

    it('childSessionId 与 deriveChildSessionId(spawnKey) 一致时创建结果与旧行为等价', () => {
      const store = new SessionStore(tmpDir)
      const first = store.createChildIfAbsent(createCommand())
      const second = store.createChildIfAbsent(createCommand())

      expect(first.created).toBe(true)
      expect(first.session.id).toBe(deriveChildSessionId(spawnKey))
      expect(first.session.messages[0]).toEqual(
        expect.objectContaining({ role: 'user', content: 'inspect the runtime' })
      )
      expect(first.session.currentLeafId).toBe(first.session.messages[0].id)
      expect(second.created).toBe(false)
      expect(second.session.id).toBe(first.session.id)
      expect(second.session.messages[0]).toEqual(
        expect.objectContaining({ role: 'user', content: 'inspect the runtime' })
      )
      expect(store.load(first.session.id)?.messages).toHaveLength(1)
    })

    it('两个独立 Store owner 竞争同一 spawnKey 时保持 create-if-absent 幂等', async () => {
      const firstOwner = new SessionStore(tmpDir)
      const secondOwner = new SessionStore(tmpDir)
      const [first, second] = await Promise.all([
        Promise.resolve().then(() => firstOwner.createChildIfAbsent(createCommand())),
        Promise.resolve().then(() => secondOwner.createChildIfAbsent(createCommand()))
      ])

      expect([first.created, second.created].sort()).toEqual([false, true])
      expect(first.session.id).toBe(second.session.id)
      expect(secondOwner.load(first.session.id)?.messages).toHaveLength(1)
    })

    it('同一 spawnKey 的 metadata 或初始 task 冲突时 fail closed', () => {
      const store = new SessionStore(tmpDir)
      store.createChildIfAbsent(createCommand())

      const conflictingMetadata = createCommand()
      conflictingMetadata.subagent.profile.systemPrompt = 'different prompt'
      expect(() => store.createChildIfAbsent(conflictingMetadata)).toThrow(/冲突/)

      const conflictingTask = createCommand()
      conflictingTask.task = 'different task'
      expect(() => store.createChildIfAbsent(conflictingTask)).toThrow(/冲突/)
    })

    it('list 只暴露窄 lineage/profile，普通会话保持 primary', () => {
      const store = new SessionStore(tmpDir)
      const primary = store.create(path.resolve(tmpDir, 'workspace'))
      const child = store.createChildIfAbsent(createCommand()).session
      const summaries = store.list()

      expect(summaries.find((item) => item.id === primary.id)).toEqual(
        expect.objectContaining({ kind: 'primary' })
      )
      const childSummary = summaries.find((item) => item.id === child.id)
      expect(childSummary).toEqual(expect.objectContaining({
        kind: 'subagent',
        subagent: {
          lineage: {
            parentSessionId: child.subagent.lineage.parentSessionId,
            depth: child.subagent.lineage.depth
          },
          profile: {
            profileId: 'explore',
            name: 'explore',
            permissionCeiling: 'read_only'
          }
        }
      }))
      expect(JSON.stringify(childSummary)).not.toContain('private prompt')
      expect(JSON.stringify(childSummary)).not.toContain('toolNames')
      expect(JSON.stringify(childSummary)).not.toContain('spawnRunId')
      expect(JSON.stringify(childSummary)).not.toContain('parentMessageId')
    })

    it('带 presentation 创建子会话时使用短标题落盘，重复创建幂等，且仅 listInternal 暴露 presentation', () => {
      const store = new SessionStore(tmpDir)
      const withPresentation = () => ({
        ...createCommand(),
        subagent: {
          ...createCommand().subagent,
          presentation: {
            nickname: '柠檬',
            title: '梳理后端基础设施'
          }
        }
      })

      const first = store.createChildIfAbsent(withPresentation())
      const replay = store.createChildIfAbsent(withPresentation())

      expect(first.created).toBe(true)
      expect(first.session.title).toBe('梳理后端基础设施')
      expect(first.session.subagent.presentation).toEqual({
        nickname: '柠檬',
        title: '梳理后端基础设施'
      })
      expect(replay.created).toBe(false)
      expect(replay.session.id).toBe(first.session.id)
      expect(replay.session.subagent.presentation).toEqual(first.session.subagent.presentation)

      const mismatched = withPresentation()
      mismatched.subagent.presentation = { nickname: '草莓', title: '梳理后端基础设施' }
      expect(() => store.createChildIfAbsent(mismatched)).toThrow(/冲突/)

      const internal = store.listInternal().find((item) => item.id === first.session.id)
      expect(internal?.kind).toBe('subagent')
      if (internal?.kind === 'subagent') {
        expect(internal.subagent.presentation).toEqual({
          nickname: '柠檬',
          title: '梳理后端基础设施'
        })
      }

      const publicSummary = store.list().find((item) => item.id === first.session.id)
      expect(publicSummary?.kind).toBe('subagent')
      if (publicSummary?.kind === 'subagent') {
        expect(publicSummary.subagent).not.toHaveProperty('presentation')
      }
      expect(JSON.stringify(publicSummary)).not.toContain('柠檬')
    })
  })

  describe('create', () => {
    it('创建新会话并返回完整数据', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      expect(session.id).toMatch(/^sess_/)
      expect(session.kind).toBe('primary')
      expect(session.workspaceRoot).toBe('/project/root')
      expect(session.mode).toBe('default')
      expect(session.messages).toHaveLength(0)
      expect(session.currentLeafId).toBeNull()
      expect(session.title).toBe('新会话')
      expect(session.titleSource).toBe('placeholder')
      expect(session.createdAt).toBeGreaterThan(0)
      expect(session.updatedAt).toBe(session.createdAt)
      expect(session.codeIndexEnabled).toBe(false)
      expect(fs.readFileSync(path.join(tmpDir, 'sessions', session.id, 'session.json'), 'utf-8'))
        .toContain('"kind": "primary"')
    })

    it('新会话只在创建时写入代码索引快照', () => {
      const store = new SessionStore(tmpDir)
      const enabled = store.create('/project/enabled', 'default', {
        codeIndexEnabled: true
      })
      const disabled = store.create('/project/disabled')

      expect(store.load(enabled.id)?.codeIndexEnabled).toBe(true)
      expect(store.load(disabled.id)?.codeIndexEnabled).toBe(false)
    })

    it('创建会话时可以指定模式', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root', 'pilot' as Mode)

      expect(session.mode).toBe('pilot')
    })

    it('非法 mode 在创建入口即拒绝，不落盘', () => {
      const store = new SessionStore(tmpDir)
      expect(() => store.create('/project/root', 'nope' as unknown as Mode)).toThrow(/mode 非法/)
      expect(store.list()).toHaveLength(0)
    })

    it('创建后会话数据保存到磁盘', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      const sessionDir = path.join(tmpDir, 'sessions', session.id)
      expect(fs.existsSync(sessionDir)).toBe(true)

      const filePath = path.join(sessionDir, 'session.json')
      expect(fs.existsSync(filePath)).toBe(true)

      const content = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      expect(content.id).toBe(session.id)
    })
  })

  describe('load', () => {
    it('加载存在的会话', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const loaded = store.load(session.id)

      expect(loaded).not.toBeNull()
      expect(loaded!.id).toBe(session.id)
      expect(loaded!.workspaceRoot).toBe('/project/root')
    })

    it('加载不存在的会话返回 null', () => {
      const store = new SessionStore(tmpDir)
      const loaded = store.load('non-existent-id')
      expect(loaded).toBeNull()
    })

    it('加载含消息的会话', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.appendMessage(session.id, {
        id: 'msg_1',
        role: 'user',
        content: 'hello',
        timestamp: Date.now()
      })

      const loaded = store.load(session.id)
      expect(loaded!.messages).toHaveLength(1)
      expect(loaded!.messages[0].content).toBe('hello')
    })
  })

  describe('list', () => {
    it('空目录返回空列表', () => {
      const store = new SessionStore(tmpDir)
      expect(store.list()).toHaveLength(0)
    })

    it('返回所有会话摘要按 updatedAt 降序排列', async () => {
      const store = new SessionStore(tmpDir)
      const s1 = store.create('/project/a')
      // 确保 s2 的 updatedAt 严格大于 s1，避免 Date.now() 相同导致排序不稳定
      await new Promise(r => setTimeout(r, 15))
      const s2 = store.create('/project/b')

      const list = store.list()
      expect(list).toHaveLength(2)
      // 新创建的排在前面（updatedAt 降序）
      expect(list[0].id).toBe(s2.id)
      expect(list[1].id).toBe(s1.id)
    })

    it('摘要不含消息体但含正确消息数', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.appendMessage(session.id, {
        id: 'msg_1',
        role: 'user',
        content: 'hello',
        timestamp: Date.now()
      })

      const list = store.list()
      expect(list[0].messageCount).toBe(1)
    })

    it('读不出来的会话留在列表里并带原因，正常会话不受影响', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const store = new SessionStore(tmpDir)
      const healthy = store.create('/project/root')
      const tooNew = store.create('/project/root')
      const corrupt = store.create('/project/root')
      const sessionsDir = store.getSessionsDir()
      store.updateTitle(tooNew.id, '来自更新版本', 'manual')
      store.updateTitle(corrupt.id, '消息损坏的会话', 'manual')

      // 更新版本写出的会话：元数据可读，但 schemaVersion 高于当前
      const tooNewFile = path.join(sessionsDir, tooNew.id, 'session.json')
      fs.writeFileSync(tooNewFile, JSON.stringify({
        ...JSON.parse(fs.readFileSync(tooNewFile, 'utf8')),
        schemaVersion: CURRENT_SESSION_SCHEMA_VERSION + 1
      }))
      // 旧版本会话 + 消息中间坏行：迁移入口拒绝，原文件不动
      for (let i = 0; i < 3; i++) {
        store.appendMessage(corrupt.id, { id: `c_${i}`, role: 'user', content: `c${i}`, timestamp: i + 1 })
      }
      const corruptDir = path.join(sessionsDir, corrupt.id)
      const corruptMessages = path.join(corruptDir, 'messages.jsonl')
      const corruptLines = fs.readFileSync(corruptMessages, 'utf8').trimEnd().split('\n')
      corruptLines[1] = '{not json'
      const corruptBytes = corruptLines.join('\n') + '\n'
      fs.writeFileSync(corruptMessages, corruptBytes)
      const corruptFile = path.join(corruptDir, 'session.json')
      fs.writeFileSync(corruptFile, JSON.stringify({
        ...JSON.parse(fs.readFileSync(corruptFile, 'utf8')),
        schemaVersion: 3
      }))

      const list = store.list()
      expect(list.map(item => item.id).sort()).toEqual([healthy.id, tooNew.id, corrupt.id].sort())
      expect(list.find(item => item.id === healthy.id)?.loadError).toBeUndefined()
      expect(list.find(item => item.id === tooNew.id)).toMatchObject({
        kind: 'primary',
        loadError: 'version-too-new',
        title: '来自更新版本',
        workspaceRoot: '/project/root'
      })
      expect(list.find(item => item.id === corrupt.id)).toMatchObject({
        loadError: 'corrupt-messages',
        title: '消息损坏的会话'
      })
      // 连续两次列表读取都不改动损坏文件
      store.list()
      expect(fs.readFileSync(corruptMessages, 'utf8')).toBe(corruptBytes)
    })

    it('元数据也解析不了时优先恢复备份中的项目归属，无备份也保留条目', () => {
      const store = new SessionStore(tmpDir)
      const withBackup = store.create('/project/backup')
      const orphan = store.create('/project/orphan')
      const sessionsDir = store.getSessionsDir()
      for (const id of [withBackup.id, orphan.id]) {
        fs.writeFileSync(path.join(sessionsDir, id, 'session.json'), '{ broken json')
      }
      fs.writeFileSync(
        path.join(sessionsDir, withBackup.id, 'session.json.backup'),
        JSON.stringify({ id: withBackup.id, kind: 'primary', workspaceRoot: '/project/backup', title: '备份里的会话', createdAt: 5, updatedAt: 6 })
      )

      const list = store.list()
      expect(list.find(item => item.id === withBackup.id)).toMatchObject({
        kind: 'primary',
        workspaceRoot: '/project/backup',
        title: '备份里的会话',
        createdAt: 5,
        updatedAt: 6,
        loadError: 'corrupt-metadata'
      })
      expect(list.find(item => item.id === orphan.id)).toMatchObject({
        workspaceRoot: '', loadError: 'corrupt-metadata'
      })
    })
  })

  describe('delete', () => {
    it('删除存在的会话返回 true', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      expect(store.delete(session.id)).toBe(true)
      expect(store.load(session.id)).toBeNull()
    })

    it('删除不存在的会话返回 false', () => {
      const store = new SessionStore(tmpDir)
      expect(store.delete('non-existent')).toBe(false)
    })

    it('删除后会话目录从磁盘移除', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const sessionDir = path.join(tmpDir, 'sessions', session.id)

      expect(fs.existsSync(sessionDir)).toBe(true)
      store.delete(session.id)
      expect(fs.existsSync(sessionDir)).toBe(false)
    })

    it('索引连接已打开时仍能删除（先 close 再 rm，避免 Windows EBUSY）', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.appendMessage(session.id, {
        id: 'msg_1',
        role: 'user',
        content: 'hello',
        timestamp: Date.now()
      })

      const sessionDir = path.join(tmpDir, 'sessions', session.id)
      // 显式打开并缓存索引连接（模拟 list/load 后句柄仍占用）
      getSessionIndex(sessionDir)
      expect(sessionIndexCacheSizeForTests()).toBeGreaterThan(0)

      expect(store.delete(session.id)).toBe(true)
      expect(fs.existsSync(sessionDir)).toBe(false)
      expect(sessionIndexCacheSizeForTests()).toBe(0)
    })
  })

  describe('appendMessage', () => {
    it('追加消息到会话并自动更新 updatedAt', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const originalUpdatedAt = session.updatedAt

      // 确保有微小时间差
      const result = store.appendMessage(session.id, {
        id: 'msg_1',
        role: 'user',
        content: 'hello',
        timestamp: Date.now()
      })

      expect(result).not.toBeNull()
      expect(result!.messages).toHaveLength(1)
      expect(result!.updatedAt).toBeGreaterThanOrEqual(originalUpdatedAt)
    })

    it('追加消息到不存在的会话返回 null', () => {
      const store = new SessionStore(tmpDir)
      const result = store.appendMessage('non-existent', {
        id: 'msg_1',
        role: 'user',
        content: 'hello',
        timestamp: Date.now()
      })
      expect(result).toBeNull()
    })

    it('追加多条消息', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      store.appendMessage(session.id, {
        id: 'msg_1',
        role: 'user',
        content: 'hello',
        timestamp: Date.now()
      })
      store.appendMessage(session.id, {
        id: 'msg_2',
        role: 'assistant',
        content: 'world',
        timestamp: Date.now()
      })

      const loaded = store.load(session.id)
      expect(loaded!.messages).toHaveLength(2)
    })

    it('追加消息自动设置 parentId 链并推进 currentLeafId', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      store.appendMessage(session.id, {
        id: 'msg_1',
        role: 'user',
        content: 'hello',
        timestamp: 1
      })
      store.appendMessage(session.id, {
        id: 'msg_2',
        role: 'assistant',
        content: 'world',
        timestamp: 2
      })

      const loaded = store.load(session.id)!
      expect(loaded.messages[0].parentId).toBe(null)
      expect(loaded.messages[1].parentId).toBe('msg_1')
      expect(loaded.currentLeafId).toBe('msg_2')

      const meta = JSON.parse(
        fs.readFileSync(path.join(tmpDir, 'sessions', session.id, 'session.json'), 'utf8')
      )
      expect(meta.currentLeafId).toBe('msg_2')
    })
  })

  describe('setCurrentLeaf', () => {
    it('倒回 null 后激活路径为空，下次 append 挂为新根', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      store.appendMessage(session.id, {
        id: 'u1',
        role: 'user',
        content: 'hello',
        timestamp: 1
      })
      store.appendMessage(session.id, {
        id: 'a1',
        role: 'assistant',
        content: 'world',
        timestamp: 2
      })

      store.setCurrentLeaf(session.id, null)

      const afterFork = store.load(session.id)!
      expect(afterFork.currentLeafId).toBe(null)
      expect(afterFork.messages).toHaveLength(2)

      store.appendMessage(session.id, {
        id: 'u2',
        role: 'user',
        content: 'hello again',
        timestamp: 3
      })

      const loaded = store.load(session.id)!
      expect(loaded.messages).toHaveLength(3)
      const u2 = loaded.messages.find(m => m.id === 'u2')!
      expect(u2.parentId).toBe(null)
      expect(loaded.currentLeafId).toBe('u2')
    })

    it('倒回到中间节点后下次 append 挂为其子节点', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      store.appendMessage(session.id, { id: 'u1', role: 'user', content: 'a', timestamp: 1 })
      store.appendMessage(session.id, { id: 'a1', role: 'assistant', content: 'b', timestamp: 2 })
      store.appendMessage(session.id, { id: 'u2', role: 'user', content: 'c', timestamp: 3 })

      store.setCurrentLeaf(session.id, 'a1')
      store.appendMessage(session.id, { id: 'a1b', role: 'assistant', content: 'branch', timestamp: 4 })

      const loaded = store.load(session.id)!
      const branch = loaded.messages.find(m => m.id === 'a1b')!
      expect(branch.parentId).toBe('a1')
      expect(loaded.currentLeafId).toBe('a1b')
    })
  })

  describe('updateMode', () => {
    it('更新会话模式并持久化到磁盘', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root', 'default')

      const updated = store.updateMode(session.id, 'pilot')

      expect(updated).not.toBeNull()
      expect(updated!.mode).toBe('pilot')
      expect(store.load(session.id)!.mode).toBe('pilot')
    })

    it('更新不存在的会话模式返回 null', () => {
      const store = new SessionStore(tmpDir)
      expect(store.updateMode('missing-session', 'plan')).toBeNull()
    })
  })

  describe('updateTitle', () => {
    it('自动生成标题写入并持久化', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      const updated = store.updateTitle(session.id, '帮我写登录页', 'generated')

      expect(updated!.title).toBe('帮我写登录页')
      expect(updated!.titleSource).toBe('generated')
      expect(store.load(session.id)!.title).toBe('帮我写登录页')
    })

    it('manual 标题后 generated 不再覆盖', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      store.updateTitle(session.id, '自定义标题', 'manual')
      const after = store.updateTitle(session.id, '自动标题', 'generated')

      expect(after!.title).toBe('自定义标题')
      expect(after!.titleSource).toBe('manual')
    })

    it('list 摘要透传 title 字段', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.updateTitle(session.id, '列表标题', 'generated')

      const summaries = store.list()
      const found = summaries.find(s => s.id === session.id)
      expect(found?.title).toBe('列表标题')
      expect(found?.titleSource).toBe('generated')
    })
  })

  describe('updatePinned', () => {
    it('置顶写入并持久化', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      const updated = store.updatePinned(session.id, true)

      expect(updated!.pinned).toBe(true)
      expect(store.load(session.id)!.pinned).toBe(true)
    })

    it('取消置顶后落盘为 false', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.updatePinned(session.id, true)

      store.updatePinned(session.id, false)

      expect(store.load(session.id)!.pinned).toBe(false)
    })

    it('置顶不刷新 updatedAt（不改变最近活跃排序）', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const before = store.load(session.id)!.updatedAt

      const updated = store.updatePinned(session.id, true)

      expect(updated!.updatedAt).toBe(before)
    })

    it('置顶不存在的会话返回 null', () => {
      const store = new SessionStore(tmpDir)
      expect(store.updatePinned('missing-session', true)).toBeNull()
    })

    it('list 摘要透传 pinned，未置顶会话不携带该字段', () => {
      const store = new SessionStore(tmpDir)
      const pinned = store.create('/project/root')
      const normal = store.create('/project/root')
      store.updatePinned(pinned.id, true)

      const summaries = store.list()
      expect(summaries.find(s => s.id === pinned.id)?.pinned).toBe(true)
      expect(summaries.find(s => s.id === normal.id)?.pinned).toBeUndefined()
    })
  })

  describe('save', () => {
    it('保存覆盖已有数据', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      // 修改并保存
      session.workspaceRoot = '/updated/path'
      store.save(session)

      const loaded = store.load(session.id)
      expect(loaded!.workspaceRoot).toBe('/updated/path')
    })
  })

  describe('getSessionsDir', () => {
    it('返回正确的 sessions 目录路径', () => {
      const store = new SessionStore(tmpDir)
      expect(store.getSessionsDir()).toBe(path.join(tmpDir, 'sessions'))
    })
  })

  describe('grantedSkillRoots 持久化', () => {
    it('addGrantedSkillRoot 幂等写入并跨 load 恢复', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const root = '/skills/nova-frontend'

      const once = store.addGrantedSkillRoot(session.id, root)
      expect(once?.grantedSkillRoots).toEqual([root])

      const twice = store.addGrantedSkillRoot(session.id, root)
      expect(twice?.grantedSkillRoots).toEqual([root])

      const reloaded = store.load(session.id)
      expect(reloaded?.grantedSkillRoots).toEqual([root])
      expect(reloaded?.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    })

    it('空白路径忽略', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.addGrantedSkillRoot(session.id, '   ')
      expect(store.load(session.id)?.grantedSkillRoots).toBeUndefined()
    })
  })

  describe('bashSessionAllowPrefixes 持久化', () => {
    it('addBashSessionAllowPrefix 幂等写入并跨 load 恢复', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      const once = store.addBashSessionAllowPrefix(session.id, 'git')
      expect(once?.bashSessionAllowPrefixes).toEqual(['git'])

      const twice = store.addBashSessionAllowPrefix(session.id, ' git ')
      expect(twice?.bashSessionAllowPrefixes).toEqual(['git'])

      const npm = store.addBashSessionAllowPrefix(session.id, 'npm')
      expect(npm?.bashSessionAllowPrefixes).toEqual(['git', 'npm'])

      const reloaded = store.load(session.id)
      expect(reloaded?.bashSessionAllowPrefixes).toEqual(['git', 'npm'])
      expect(reloaded?.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    })

    it('空白前缀忽略，旧会话缺省视为未放行', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.addBashSessionAllowPrefix(session.id, '   ')
      expect(store.load(session.id)?.bashSessionAllowPrefixes).toBeUndefined()
    })

    it('会话不存在时返回 null', () => {
      const store = new SessionStore(tmpDir)
      expect(store.addBashSessionAllowPrefix('missing', 'git')).toBeNull()
    })
  })

  describe('todo 持久化', () => {
    it('初始会话 getTodos 返回空数组', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      expect(store.getTodos(session.id)).toEqual([])
    })

    it('updateTodos 全量替换并返回 { session, previousTodos }', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const todos = [
        { content: 'A', status: 'pending' as const, priority: 'high' as const },
        { content: 'B', status: 'in_progress' as const, priority: 'medium' as const }
      ]

      const result = store.updateTodos(session.id, todos)

      expect(result).not.toBeNull()
      // 返回值新结构：{ session, previousTodos }
      expect(result!.session.todos).toEqual(todos)
      expect(result!.previousTodos).toEqual([]) // 首次写入，旧值为空
      // 落盘后 getTodos 也能读出来
      expect(store.getTodos(session.id)).toEqual(todos)
    })

    it('updateTodos 写入后 JSON 包含 todos 字段', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.updateTodos(session.id, [
        { content: 'A', status: 'pending', priority: 'high' }
      ])

      const filePath = path.join(tmpDir, 'sessions', session.id, 'session.json')
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      expect(raw.todos).toEqual([
        { content: 'A', status: 'pending', priority: 'high' }
      ])
    })

    it('updateTodos 不存在的会话返回 null', () => {
      const store = new SessionStore(tmpDir)
      const result = store.updateTodos('non-existent', [])
      expect(result).toBeNull()
    })

    it('updateTodos 传空数组可清空 todo', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.updateTodos(session.id, [
        { content: 'A', status: 'pending', priority: 'high' }
      ])

      store.updateTodos(session.id, [])

      expect(store.getTodos(session.id)).toEqual([])
    })

    it('updateTodos 返回的 previousTodos 是写入前的快照（连续两次写入）', () => {
      // 验证 previousTodos 的语义：第二次调用时 previousTodos 应等于第一次写入的内容
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const firstTodos = [{ content: 'A', status: 'pending' as const, priority: 'high' as const }]
      const secondTodos = [{ content: 'B', status: 'pending' as const, priority: 'medium' as const }]

      const firstResult = store.updateTodos(session.id, firstTodos)
      expect(firstResult!.previousTodos).toEqual([])

      const secondResult = store.updateTodos(session.id, secondTodos)
      expect(secondResult!.previousTodos).toEqual(firstTodos)
      expect(secondResult!.session.todos).toEqual(secondTodos)
    })

    it('旧会话（无 todos 字段）updateTodos 返回 previousTodos 为空数组', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      // 模拟旧格式：直接写一个没有 todos 字段的 session.json
      const legacySession = {
        id: session.id,
        workspaceRoot: session.workspaceRoot,
        mode: session.mode,
        messages: [],
        createdAt: session.createdAt,
        updatedAt: session.updatedAt
      }
      const dir = path.join(tmpDir, 'sessions', session.id)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'session.json'),
        JSON.stringify(legacySession),
        'utf8'
      )

      const result = store.updateTodos(session.id, [
        { content: 'A', status: 'pending', priority: 'high' }
      ])

      // 旧格式的 todos 字段缺失，previousTodos 兜底为 []
      expect(result).not.toBeNull()
      expect(result!.previousTodos).toEqual([])
      expect(result!.session.todos).toEqual([
        { content: 'A', status: 'pending', priority: 'high' }
      ])
    })

    it('旧会话（无 todos 字段）getTodos 返回空数组', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      // 模拟旧格式：直接写一个没有 todos 字段的 session.json
      const legacySession = {
        id: session.id,
        workspaceRoot: session.workspaceRoot,
        mode: session.mode,
        messages: [],
        createdAt: session.createdAt,
        updatedAt: session.updatedAt
      }
      const dir = path.join(tmpDir, 'sessions', session.id)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'session.json'),
        JSON.stringify(legacySession),
        'utf8'
      )

      expect(store.getTodos(session.id)).toEqual([])
    })
  })

  describe('artifactId 持久化', () => {
    it('含 artifactId 的 toolCall 可保存并重新加载', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')

      store.appendMessage(session.id, {
        id: 'msg_user',
        role: 'user',
        content: 'run grep',
        timestamp: Date.now()
      })
      store.appendMessage(session.id, {
        id: 'msg_asst',
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        toolCalls: [{
          id: 'tc_grep',
          name: 'grep',
          arguments: '{"pattern":"foo"}',
          result: 'head...\nartifact://abc123def456',
          artifactId: 'abc123def456',
          truncationMeta: {
            totalBytes: 80_000,
            totalLines: 500,
            shownLines: 120,
            truncated: true
          }
        }]
      })

      const loaded = store.load(session.id)
      expect(loaded).not.toBeNull()
      const tc = loaded!.messages[1].toolCalls![0]
      expect(tc.artifactId).toBe('abc123def456')
      expect(tc.truncationMeta).toEqual({
        totalBytes: 80_000,
        totalLines: 500,
        shownLines: 120,
        truncated: true
      })
    })

    it('cancel 场景：未持久化的流式消息不入库，已落盘 artifact 文件不丢', async () => {
      const { ArtifactStore } = await import('../../../../src/runtime/artifacts/ArtifactStore')
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const artifactStore = new ArtifactStore(store.getSessionsDir())
      const artifactId = 'cafebabefeed'

      // 模拟 bash 大输出已落盘
      const artifactDir = path.join(store.getSessionsDir(), session.id, 'artifacts')
      fs.mkdirSync(artifactDir, { recursive: true })
      fs.writeFileSync(
        path.join(artifactDir, artifactId),
        'full bash output line1\nline2\n',
        'utf8'
      )

      // 仅持久化已完成的 assistant 消息（cancel 后流式中间态不入库）
      store.appendMessage(session.id, {
        id: 'msg_done',
        role: 'assistant',
        content: 'partial reply before cancel',
        timestamp: Date.now(),
        interrupted: true,
        toolCalls: [{
          id: 'tc_bash',
          name: 'bash',
          arguments: '{"command":"echo big"}',
          result: 'truncated...\nartifact://' + artifactId,
          artifactId
        }]
      })

      const loaded = store.load(session.id)
      expect(loaded!.messages).toHaveLength(1)
      expect(loaded!.messages[0].interrupted).toBe(true)
      expect(loaded!.messages[0].toolCalls![0].artifactId).toBe(artifactId)

      // artifact 文件仍在磁盘，可被续读
      const full = await artifactStore.read(session.id, artifactId)
      expect(full).toContain('full bash output')
    })
  })

  describe('上下文快照（context-snapshot.json）', () => {
    it.each([{ touchedFiles: ['a.ts', '…另 3 个文件'] }, { touchedFiles: { paths: ['a.ts'], omittedCount: 3 } }])('两种旧账本在唯一入口迁移，不改原始字节 %#', ({ touchedFiles }) => {
      const store = new SessionStore(tmpDir), session = store.create('/project/root')
      const file = path.join(tmpDir, 'sessions', session.id, 'context-snapshot.json')
      const origin = { messageId: 'u', step: 0 }
      const raw = JSON.stringify({ version: 2, entries: [{ id: 'c1', shadows: { from: origin, to: origin }, stub: 'pointer', touchedFiles, trigger: 'threshold', createdAt: 1 }], state: { text: 'legacy unverified', coversThrough: origin, taskVerbatim: null, realityLine: '', revision: 1 }, tailFrom: null, updatedAt: 1 })
      fs.writeFileSync(file, raw)
      const migrated = store.loadContextSnapshot(session.id)!
      expect(migrated.version).toBe(4)
      expect(migrated.entries[0].touchedFiles).toEqual({ paths: ['a.ts'], omittedCount: 3 })
      expect(migrated.state?.text).toBe('legacy unverified')
      expect(migrated.budgetAnchor).toBeUndefined()
      expect(fs.readFileSync(file, 'utf8')).toBe(raw)
      store.saveContextSnapshot(session.id, migrated)
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(4)
    })
    it('saveContextSnapshot 写入后可 loadContextSnapshot 读回', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const snapshot = {
        version: 2,
        entries: [
          {
            id: 'c1',
            shadows: {
              from: { messageId: 'u0', step: 0 },
              to: { messageId: 'a0', step: 0 }
            },
            stub: '[c1: 折叠]',
            touchedFiles: { paths: [], omittedCount: 0 },
            trigger: 'threshold' as const,
            createdAt: 0
          }
        ],
        state: {
          text: '对话摘要',
          coversThrough: { messageId: 'a0', step: 0 },
          taskVerbatim: null,
          realityLine: '',
          revision: 1
        },
        tailFrom: { messageId: 'u1', step: 0 },
        updatedAt: Date.now()
      }

      store.saveContextSnapshot(session.id, snapshot)
      const loaded = store.loadContextSnapshot(session.id)

      expect(loaded).toEqual({ ...snapshot, version: 4, revision: 0, state: { ...snapshot.state, validation: 'legacy-unverified' } })
    })

    it('版本不符的快照返回 null', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const dir = path.join(tmpDir, 'sessions', session.id)
      fs.writeFileSync(
        path.join(dir, 'context-snapshot.json'),
        JSON.stringify({ version: 999, summary: '旧版' }),
        'utf8'
      )

      expect(store.loadContextSnapshot(session.id)).toBeNull()
    })

    it('嵌套结构损坏的账本返回 null', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const filePath = path.join(tmpDir, 'sessions', session.id, 'context-snapshot.json')
      const validEntry = {
        id: 'c1',
        shadows: {
          from: { messageId: 'u1', step: 0 },
          to: { messageId: 'a1', step: 0 }
        },
        stub: 'stub',
        touchedFiles: { paths: [], omittedCount: 0 },
        trigger: 'threshold',
        createdAt: 1
      }
      const validState = {
        text: 'state',
        coversThrough: { messageId: 'a1', step: 0 },
        taskVerbatim: null,
        realityLine: '',
        revision: 1
      }
      const malformedLedgers: unknown[] = [
        { version: 2, entries: [{}], state: null, tailFrom: null, updatedAt: 1 },
        {
          version: 2,
          entries: [{
            id: 'c1',
            shadows: { from: { messageId: 'u1', step: -1 }, to: { messageId: 'a1', step: 0 } },
            stub: 'stub',
            touchedFiles: { paths: [], omittedCount: 0 },
            trigger: 'unknown',
            createdAt: 1
          }],
          state: null,
          tailFrom: null,
          updatedAt: 1
        },
        { version: 2, entries: [], state: { text: 'missing fields' }, tailFrom: null, updatedAt: 1 },
        { version: 2, entries: [], state: null, tailFrom: { messageId: '', step: 0 }, updatedAt: 1 },
        {
          version: 2,
          entries: [validEntry],
          state: null,
          tailFrom: null,
          updatedAt: 1
        },
        {
          version: 2,
          entries: [validEntry],
          state: { ...validState, revision: 2 },
          tailFrom: null,
          updatedAt: 1
        }
      ]

      for (const malformed of malformedLedgers) {
        fs.writeFileSync(filePath, JSON.stringify(malformed), 'utf8')
        expect(store.loadContextSnapshot(session.id)).toBeNull()
      }
    })

    it('clearContextSnapshot 后 load 返回 null', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.saveContextSnapshot(session.id, {
        version: 2,
        entries: [],
        state: null,
        tailFrom: null,
        updatedAt: 1
      })

      store.clearContextSnapshot(session.id)
      expect(store.loadContextSnapshot(session.id)).toBeNull()
    })
  })

  describe('JSONL 追加存储', () => {
    it('appendMessage 后消息写入 messages.jsonl，session.json 只含元数据', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.appendMessage(session.id, {
        id: 'msg_1',
        role: 'user',
        content: 'hello',
        timestamp: Date.now()
      })

      const sessionDir = path.join(tmpDir, 'sessions', session.id)
      const metadata = JSON.parse(fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8'))
      expect(metadata.messages).toBeUndefined()
      expect(metadata.id).toBe(session.id)

      const jsonl = fs.readFileSync(path.join(sessionDir, 'messages.jsonl'), 'utf8')
      const lines = jsonl.trim().split('\n')
      expect(lines).toHaveLength(1)
      const diskMsg = JSON.parse(lines[0])
      // v8 落盘：content 可为空，正文在 blocks；加载投影后仍可读
      expect(
        diskMsg.content === 'hello' ||
          (Array.isArray(diskMsg.blocks) &&
            diskMsg.blocks.some((b: { type: string; content?: string }) => b.type === 'text' && b.content === 'hello'))
      ).toBe(true)
      const loaded = store.load(session.id)
      expect(loaded!.messages[0].content).toBe('hello')
    })

    it('load 从 messages.jsonl 重组完整消息历史', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.appendMessage(session.id, { id: 'msg_1', role: 'user', content: 'a', timestamp: 1 })
      store.appendMessage(session.id, { id: 'msg_2', role: 'assistant', content: 'b', timestamp: 2 })

      const loaded = store.load(session.id)
      expect(loaded!.messages).toHaveLength(2)
      expect(loaded!.messages[0].content).toBe('a')
      expect(loaded!.messages[1].content).toBe('b')
    })

    it('当前格式存在损坏行时保留字节，并向列表、打开详情和分页报告失败', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const filePath = path.join(tmpDir, 'sessions', session.id, 'messages.jsonl')

      store.appendMessage(session.id, { id: 'msg_1', role: 'user', content: 'ok', timestamp: 1 })
      store.appendMessage(session.id, { id: 'msg_2', role: 'assistant', content: 'still here', timestamp: 2 })
      const original = fs.readFileSync(filePath, 'utf8')
      const [first, second] = original.trimEnd().split('\n')
      const corrupt = `${first}\nnot-valid-json\n${second}\n`
      fs.writeFileSync(filePath, corrupt)
      const changed = new Date(Date.now() + 2_000)
      fs.utimesSync(filePath, changed, changed)

      for (let attempt = 0; attempt < 2; attempt++) {
        expect(store.load(session.id)).toBeNull()
        expect(store.list().find(item => item.id === session.id)?.loadError).toBe('corrupt-messages')
        expect(store.loadForDisplay(session.id, { tailLimit: 10 })).toMatchObject({
          loadError: { category: 'corrupt-messages' }
        })
        expect(() => store.loadMessagesPage(session.id, { limit: 10 })).toThrow('第 2 行损坏')
        expect(fs.readFileSync(filePath, 'utf8')).toBe(corrupt)
      }
    })

    it('可读历史末尾截断时继续追加，保留损坏字节和此前消息', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const sessionDir = path.join(tmpDir, 'sessions', session.id)
      const filePath = path.join(sessionDir, 'messages.jsonl')
      store.appendMessage(session.id, { id: 'msg_1', role: 'user', content: 'ok', timestamp: 1 })
      fs.appendFileSync(filePath, '{"id":"cut"')
      expect(store.loadForDisplay(session.id, { tailLimit: 10 })).toMatchObject({
        session: { messages: [{ id: 'msg_1' }] }
      })
      expect(store.appendMessageFast(session.id, { id: 'msg_2', role: 'assistant', content: 'continued', timestamp: 2 })).toMatchObject({ ok: true })
      expect(store.load(session.id)?.messages.map(message => message.id)).toEqual(['msg_1', 'msg_2'])
      const backup = fs.readdirSync(sessionDir).find(name => name.startsWith('messages.jsonl.truncated-'))
      expect(fs.readFileSync(path.join(sessionDir, backup!), 'utf8')).toBe('{"id":"cut"')
    })

    it('save 重写 messages.jsonl 实现截断回退', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.appendMessage(session.id, { id: 'msg_1', role: 'user', content: 'a', timestamp: 1 })
      store.appendMessage(session.id, { id: 'msg_2', role: 'assistant', content: 'b', timestamp: 2 })

      const loaded = store.load(session.id)!
      loaded.messages = loaded.messages.slice(0, 1)
      store.save(loaded)

      const reloaded = store.load(session.id)
      expect(reloaded!.messages).toHaveLength(1)
      expect(reloaded!.messages[0].id).toBe('msg_1')
    })

    it('updateTodos 只改 session.json，不碰 messages.jsonl', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.appendMessage(session.id, { id: 'msg_1', role: 'user', content: 'a', timestamp: 1 })

      const sessionDir = path.join(tmpDir, 'sessions', session.id)
      const jsonlBefore = fs.readFileSync(path.join(sessionDir, 'messages.jsonl'), 'utf8')

      store.updateTodos(session.id, [{ content: 'todo', status: 'pending', priority: 'high' }])

      const jsonlAfter = fs.readFileSync(path.join(sessionDir, 'messages.jsonl'), 'utf8')
      expect(jsonlAfter).toBe(jsonlBefore)

      const metadata = JSON.parse(fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8'))
      expect(metadata.todos).toHaveLength(1)
    })

    it('updateMode 只改 session.json，不碰 messages.jsonl', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.appendMessage(session.id, { id: 'msg_1', role: 'user', content: 'a', timestamp: 1 })

      const sessionDir = path.join(tmpDir, 'sessions', session.id)
      const jsonlBefore = fs.readFileSync(path.join(sessionDir, 'messages.jsonl'), 'utf8')

      store.updateMode(session.id, 'pilot' as Mode)

      const jsonlAfter = fs.readFileSync(path.join(sessionDir, 'messages.jsonl'), 'utf8')
      expect(jsonlAfter).toBe(jsonlBefore)

      const metadata = JSON.parse(fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8'))
      expect(metadata.mode).toBe('pilot')
    })

    it('appendMessage 对未迁移的旧版会话直接追加，旧消息不丢', () => {
      const sessionId = 'sess_append_legacy'
      const sessionDir = path.join(tmpDir, 'sessions', sessionId)
      fs.mkdirSync(sessionDir, { recursive: true })

      const legacy = {
        schemaVersion: 2,
        id: sessionId,
        workspaceRoot: '/legacy',
        mode: 'default',
        messages: [
          { id: 'm1', role: 'user', content: 'legacy old', timestamp: 1 }
        ],
        createdAt: 1,
        updatedAt: 2
      }
      fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify(legacy, null, 2), 'utf8')

      const store = new SessionStore(tmpDir)
      // 不先调用 load，直接 appendMessage
      store.appendMessage(sessionId, { id: 'm2', role: 'assistant', content: 'new appended', timestamp: 3 })

      const loaded = store.load(sessionId)
      expect(loaded!.messages).toHaveLength(2)
      expect(loaded!.messages[0].content).toBe('legacy old')
      expect(loaded!.messages[1].content).toBe('new appended')

      // 旧版内联消息应已拆出
      const metadata = JSON.parse(fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8'))
      expect(metadata.messages).toBeUndefined()
      expect(metadata.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    })
  })

  describe('旧版会话懒迁移', () => {
    it('v2 含内联 messages 的旧版 session.json 加载时自动拆出到 messages.jsonl', () => {
      const sessionId = 'sess_legacy_v2'
      const sessionDir = path.join(tmpDir, 'sessions', sessionId)
      fs.mkdirSync(sessionDir, { recursive: true })

      const legacy = {
        schemaVersion: 2,
        id: sessionId,
        workspaceRoot: '/legacy',
        mode: 'default',
        messages: [
          { id: 'm1', role: 'user', content: 'v2 message', timestamp: 1 }
        ],
        createdAt: 1,
        updatedAt: 2
      }
      fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify(legacy, null, 2), 'utf8')

      const store = new SessionStore(tmpDir)
      const loaded = store.load(sessionId)
      expect(loaded!.messages).toHaveLength(1)
      expect(loaded!.messages[0].content).toBe('v2 message')
      expect(loaded!.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)

      const metadata = JSON.parse(fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8'))
      expect(metadata.messages).toBeUndefined()
      expect(metadata.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    })

    it('v1 含内联 messages 的旧版 session.json 加载时自动拆出到 messages.jsonl', () => {
      const sessionId = 'sess_legacy_v1'
      const sessionDir = path.join(tmpDir, 'sessions', sessionId)
      fs.mkdirSync(sessionDir, { recursive: true })

      const legacy = {
        schemaVersion: 1,
        id: sessionId,
        workspaceRoot: '/legacy',
        mode: 'default',
        messages: [
          { id: 'm1', role: 'user', content: 'v1 message a', timestamp: 1 },
          { id: 'm2', role: 'assistant', content: 'v1 message b', timestamp: 2 }
        ],
        createdAt: 1,
        updatedAt: 2
      }
      fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify(legacy, null, 2), 'utf8')

      const store = new SessionStore(tmpDir)
      const loaded = store.load(sessionId)
      expect(loaded!.messages).toHaveLength(2)
      expect(loaded!.messages[0].content).toBe('v1 message a')
      expect(loaded!.messages[1].content).toBe('v1 message b')
      expect(loaded!.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)

      const metadata = JSON.parse(fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8'))
      expect(metadata.messages).toBeUndefined()
      expect(metadata.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    })

    it('无 schemaVersion 的旧版 session.json 加载时自动拆出到 messages.jsonl', () => {
      const sessionId = 'sess_legacy_v0'
      const sessionDir = path.join(tmpDir, 'sessions', sessionId)
      fs.mkdirSync(sessionDir, { recursive: true })

      const legacy = {
        id: sessionId,
        workspaceRoot: '/legacy',
        mode: 'plan',
        messages: [
          { id: 'm1', role: 'user', content: 'v0 message', timestamp: 1 }
        ],
        createdAt: 1,
        updatedAt: 2
      }
      fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify(legacy, null, 2), 'utf8')

      const store = new SessionStore(tmpDir)
      const loaded = store.load(sessionId)
      expect(loaded!.messages).toHaveLength(1)
      expect(loaded!.messages[0].content).toBe('v0 message')
      expect(loaded!.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
      expect(loaded!.mode).toBe('plan')

      const metadata = JSON.parse(fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8'))
      expect(metadata.messages).toBeUndefined()
      expect(metadata.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
    })

    it('v3 messages.jsonl 会话加载时迁移到 v4 并补 parentId', () => {
      const sessionId = 'sess_legacy_v3_jsonl'
      const sessionDir = path.join(tmpDir, 'sessions', sessionId)
      fs.mkdirSync(sessionDir, { recursive: true })

      const v3meta = {
        schemaVersion: 3,
        id: sessionId,
        workspaceRoot: '/legacy',
        mode: 'default',
        createdAt: 1,
        updatedAt: 2
      }
      fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify(v3meta, null, 2), 'utf8')
      const jsonl = [
        JSON.stringify({ id: 'm1', role: 'user', content: 'a', timestamp: 1 }),
        JSON.stringify({ id: 'm2', role: 'assistant', content: 'b', timestamp: 2 })
      ].join('\n') + '\n'
      fs.writeFileSync(path.join(sessionDir, 'messages.jsonl'), jsonl, 'utf8')

      const store = new SessionStore(tmpDir)
      const loaded = store.load(sessionId)!
      expect(loaded.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)
      expect(loaded.messages[0].parentId).toBe(null)
      expect(loaded.messages[1].parentId).toBe('m1')
      expect(loaded.currentLeafId).toBe('m2')
    })
  })

  describe('loadMessagesPage', () => {
    function appendMessages(store: SessionStore, sessionId: string, count: number) {
      for (let i = 0; i < count; i++) {
        store.appendMessage(sessionId, {
          id: `msg_${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `content-${i}`,
          timestamp: i + 1
        })
      }
    }

    it('空会话返回空页', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const page = store.loadMessagesPage(session.id, { limit: 20 })
      expect(page).toEqual({ messages: [], hasMore: false })
    })

    it('无 beforeId 时返回最新 limit 条', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      appendMessages(store, session.id, 30)

      const page = store.loadMessagesPage(session.id, { limit: 20 })
      expect(page!.messages).toHaveLength(20)
      expect(page!.messages[0].id).toBe('msg_10')
      expect(page!.messages[19].id).toBe('msg_29')
      expect(page!.hasMore).toBe(true)
    })

    it('不足一页时 hasMore 为 false', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      appendMessages(store, session.id, 5)

      const page = store.loadMessagesPage(session.id, { limit: 20 })
      expect(page!.messages).toHaveLength(5)
      expect(page!.hasMore).toBe(false)
    })

    it('beforeId 返回其之前的 limit 条', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      appendMessages(store, session.id, 50)

      const page = store.loadMessagesPage(session.id, { beforeId: 'msg_30', limit: 10 })
      expect(page!.messages.map(m => m.id)).toEqual([
        'msg_20', 'msg_21', 'msg_22', 'msg_23', 'msg_24',
        'msg_25', 'msg_26', 'msg_27', 'msg_28', 'msg_29'
      ])
      expect(page!.hasMore).toBe(true)
    })

    it('beforeId 不存在时返回空且 hasMore=false', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      appendMessages(store, session.id, 3)

      const page = store.loadMessagesPage(session.id, { beforeId: 'missing', limit: 10 })
      expect(page).toEqual({ messages: [], hasMore: false })
    })

    it('会话不存在返回 null', () => {
      const store = new SessionStore(tmpDir)
      expect(store.loadMessagesPage('no-such', { limit: 10 })).toBeNull()
    })
  })

  describe('loadForDisplay', () => {
    it('不足一页时 hasMore 为 false，messageCount 等于尾页条数', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      for (let i = 0; i < 5; i++) {
        store.appendMessage(session.id, {
          id: `msg_${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `content-${i}`,
          timestamp: i + 1
        })
      }
      const display = store.loadForDisplay(session.id, { tailLimit: 20 })
      expect(display).not.toBeNull()
      if (!display || 'loadError' in display) throw new Error('正常会话不应读取失败')
      expect(display.session.messages).toHaveLength(5)
      expect(display.session.messageCount).toBe(5)
      expect(display.hasMore).toBe(false)
    })

    it('不存在的会话返回 null', () => {
      const store = new SessionStore(tmpDir)
      expect(store.loadForDisplay('no-such', { tailLimit: 20 })).toBeNull()
    })

    it('真正空的会话可正常打开，不是读取失败', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const display = store.loadForDisplay(session.id, { tailLimit: 20 })
      expect(display).not.toHaveProperty('loadError')
      if (!display || 'loadError' in display) throw new Error('空会话不应读取失败')
      expect(display.session.messages).toEqual([])
      expect(display.hasMore).toBe(false)
    })

    it('读不出来的会话返回带类别的原因：元数据损坏、消息损坏、版本过新', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const store = new SessionStore(tmpDir)
      const corruptMetadata = store.create('/project/root')
      const corruptMessages = store.create('/project/root')
      const tooNew = store.create('/project/root')
      const sessionsDir = store.getSessionsDir()
      fs.writeFileSync(path.join(sessionsDir, corruptMetadata.id, 'session.json'), '{ broken json')
      fs.writeFileSync(path.join(sessionsDir, tooNew.id, 'session.json'), JSON.stringify({
        id: tooNew.id, kind: 'primary', workspaceRoot: '/project/root', mode: 'default',
        schemaVersion: CURRENT_SESSION_SCHEMA_VERSION + 1, createdAt: 1, updatedAt: 1
      }))
      for (let i = 0; i < 3; i++) {
        store.appendMessage(corruptMessages.id, { id: `m_${i}`, role: 'user', content: `m${i}`, timestamp: i + 1 })
      }
      const messagesPath = path.join(sessionsDir, corruptMessages.id, 'messages.jsonl')
      const lines = fs.readFileSync(messagesPath, 'utf8').trimEnd().split('\n')
      lines[1] = '{not json'
      const bytes = lines.join('\n') + '\n'
      fs.writeFileSync(messagesPath, bytes)
      fs.writeFileSync(path.join(sessionsDir, corruptMessages.id, 'session.json'), JSON.stringify({
        id: corruptMessages.id, kind: 'primary', workspaceRoot: '/project/root', mode: 'default',
        schemaVersion: 3, createdAt: 1, updatedAt: 1
      }))

      const expectCategory = (sessionId: string, category: string): void => {
        const display = store.loadForDisplay(sessionId, { tailLimit: 20 })
        expect(display).not.toBeNull()
        if (!display || !('loadError' in display)) throw new Error(`${sessionId} 应返回读取失败原因`)
        expect(display.loadError.category).toBe(category)
        expect(display.loadError.message).toContain(sessionId)
      }
      expectCategory(corruptMetadata.id, 'corrupt-metadata')
      expectCategory(corruptMessages.id, 'corrupt-messages')
      expectCategory(tooNew.id, 'version-too-new')
      // 两个周期读取都不改动损坏文件
      expectCategory(corruptMessages.id, 'corrupt-messages')
      expect(fs.readFileSync(messagesPath, 'utf8')).toBe(bytes)
    })

    it('loadMetadata 不含消息体', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      store.appendMessage(session.id, {
        id: 'u1',
        role: 'user',
        content: 'hello',
        timestamp: 1
      })
      const meta = store.loadMetadata(session.id)
      expect(meta).not.toBeNull()
      expect(meta!.messages).toEqual([])
      expect(meta!.id).toBe(session.id)
      expect(meta!.workspaceRoot).toBe('/project/root')
    })
  })

  describe('findSubagentNotificationReceipt', () => {
    it('仅匹配当前激活路径 task_wait success block', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const r1 = store.appendMessageFast(session.id, {
        id: 'assistant-1', role: 'assistant', content: '', timestamp: 1,
        blocks: [{
          type: 'tool', toolCallId: 'tw1', toolName: 'task_wait', arguments: {}, status: 'success',
          result: 'ok', subagentNotificationIds: ['ntf_run-1_t-1']
        }]
      })
      expect(r1.ok).toBe(true)
      const receipt = store.findSubagentNotificationReceipt(session.id, 'ntf_run-1_t-1')
      expect(receipt).toEqual({ messageId: 'assistant-1', toolCallId: 'tw1' })
    })

    it('running 状态的 task_wait block 不匹配', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const r1 = store.appendMessageFast(session.id, {
        id: 'assistant-1', role: 'assistant', content: '', timestamp: 1,
        blocks: [{
          type: 'tool', toolCallId: 'tw1', toolName: 'task_wait', arguments: {}, status: 'running'
        }]
      })
      expect(r1.ok).toBe(true)
      expect(store.findSubagentNotificationReceipt(session.id, 'ntf_run-1_t-1')).toBeNull()
    })

    it('error 状态的 task_wait block 不匹配', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      const r1 = store.appendMessageFast(session.id, {
        id: 'assistant-1', role: 'assistant', content: '', timestamp: 1,
        blocks: [{
          type: 'tool', toolCallId: 'tw1', toolName: 'task_wait', arguments: {}, status: 'error',
          result: 'failed'
        }]
      })
      expect(r1.ok).toBe(true)
      expect(store.findSubagentNotificationReceipt(session.id, 'ntf_run-1_t-1')).toBeNull()
    })

    it('切 leaf 后旧分支 receipt 不命中，新分支命中', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      // 旧分支：u1 → a1(task_wait receipt)
      const ru1 = store.appendMessage(session.id, { id: 'u1', role: 'user', content: 'q', timestamp: 1 })
      expect(ru1).not.toBeNull()
      const ra1 = store.appendMessageFast(session.id, {
        id: 'a1', role: 'assistant', content: '', timestamp: 2,
        blocks: [{
          type: 'tool', toolCallId: 'tw1', toolName: 'task_wait', arguments: {}, status: 'success',
          result: 'ok', subagentNotificationIds: ['ntf_run-1_t-1']
        }]
      })
      expect(ra1.ok).toBe(true)
      // 倒回到 u1，新分支挂为其子节点
      const leaf = store.setCurrentLeaf(session.id, 'u1')
      expect(leaf).not.toBeNull()
      const ra2 = store.appendMessageFast(session.id, {
        id: 'a2', role: 'assistant', content: '', timestamp: 3,
        blocks: [{
          type: 'tool', toolCallId: 'tw2', toolName: 'task_wait', arguments: {}, status: 'success',
          result: 'ok', subagentNotificationIds: ['ntf_run-2_t-2']
        }]
      })
      expect(ra2.ok).toBe(true)
      // 旧分支的 receipt 不再命中
      expect(store.findSubagentNotificationReceipt(session.id, 'ntf_run-1_t-1')).toBeNull()
      // 新分支的 receipt 命中
      expect(store.findSubagentNotificationReceipt(session.id, 'ntf_run-2_t-2')).toEqual({ messageId: 'a2', toolCallId: 'tw2' })
    })

    it('空 notificationId 返回 null', () => {
      const store = new SessionStore(tmpDir)
      const session = store.create('/project/root')
      expect(store.findSubagentNotificationReceipt(session.id, '')).toBeNull()
    })
  })

  describe('热路径摘要缓存与失效', () => {
    it('热 list() 与 loadMetadata() 命中缓存时不重新解析元数据', () => {
      const writer = new SessionStore(tmpDir)
      const ids: string[] = []
      for (let i = 0; i < 8; i++) {
        const s = writer.create('/project/root')
        writer.appendMessageFast(s.id, { id: `m_${i}`, role: 'user', content: `hello ${i}`, timestamp: i + 1 })
        ids.push(s.id)
      }

      const reader = new SessionStore(tmpDir)
      __takeMetadataDiskReads()
      __takeJsonlFullReads()
      const cold = reader.list()
      expect(cold).toHaveLength(8)
      expect(__takeMetadataDiskReads()).toBe(8)

      const hot = reader.list()
      expect(hot).toEqual(cold)
      for (const id of ids) {
        const meta = reader.loadMetadata(id)
        expect(meta?.id).toBe(id)
        expect(meta?.messageCount).toBe(1)
      }
      expect(__takeMetadataDiskReads()).toBe(0)
      expect(__takeJsonlFullReads()).toBe(0)
    })

    it('保存、迁移、外部修改、消息文件异常与删除均准确失效缓存', () => {
      const store = new SessionStore(tmpDir)
      const s1 = store.create('/project/root')
      const s2 = store.create('/project/root')
      store.appendMessageFast(s1.id, { id: 'm1', role: 'user', content: 'first', timestamp: 1 })

      // 首次预热缓存（含空会话 s2 与非空会话 s1）
      const initial = store.list()
      expect(initial.find(item => item.id === s1.id)?.messageCount).toBe(1)
      expect(initial.find(item => item.id === s2.id)?.messageCount).toBe(0)

      // 1. 内部写入：updateTitle 写通后无陈旧值且不需二次读盘
      store.updateTitle(s1.id, '新标题', 'manual')
      __takeMetadataDiskReads()
      const afterTitle = store.list()
      expect(afterTitle.find(item => item.id === s1.id)?.title).toBe('新标题')
      expect(__takeMetadataDiskReads()).toBe(0)

      // 2. 外部修改 session.json（改标题并增加字节长度，确保时间戳/大小变化）
      const s1MetaPath = path.join(store.getSessionsDir(), s1.id, 'session.json')
      const rawS1 = JSON.parse(fs.readFileSync(s1MetaPath, 'utf8')) as Record<string, unknown>
      rawS1.title = '外部改写后的标题-v2'
      rawS1.updatedAt = Date.now() + 5000
      fs.writeFileSync(s1MetaPath, JSON.stringify(rawS1, null, 2), 'utf8')
      expect(store.list().find(item => item.id === s1.id)?.title).toBe('外部改写后的标题-v2')
      expect(store.loadMetadata(s1.id)?.title).toBe('外部改写后的标题-v2')

      // 3. 外部仅改坏 s1 的 messages.jsonl（不碰 session.json）：双戳校对立即失效并识别损坏
      const s1JsonlPath = path.join(store.getSessionsDir(), s1.id, 'messages.jsonl')
      const originalS1Jsonl = fs.readFileSync(s1JsonlPath, 'utf8')
      fs.writeFileSync(s1JsonlPath, '{corrupted jsonl line\n', 'utf8')
      const futureTime = new Date(Date.now() + 10_000)
      fs.utimesSync(s1JsonlPath, futureTime, futureTime)
      expect(store.list().find(item => item.id === s1.id)?.loadError).toBe('corrupt-messages')
      // 外部恢复完好 messages.jsonl 后列表再次刷新恢复正常
      fs.writeFileSync(s1JsonlPath, originalS1Jsonl, 'utf8')
      const recoveredTime = new Date(Date.now() - 10_000)
      fs.utimesSync(s1JsonlPath, recoveredTime, recoveredTime)
      expect(store.list().find(item => item.id === s1.id)?.loadError).toBeUndefined()
      expect(store.list().find(item => item.id === s1.id)?.messageCount).toBe(1)

      // 4. 外部注入旧 schemaVersion=2 会话并触发迁移：迁移后写通并刷新
      const legacyId = 'sess_legacy_cache_01'
      const legacyDir = path.join(store.getSessionsDir(), legacyId)
      fs.mkdirSync(legacyDir, { recursive: true })
      fs.writeFileSync(
        path.join(legacyDir, 'session.json'),
        JSON.stringify({
          id: legacyId,
          workspaceRoot: '/project/root',
          mode: 'default',
          schemaVersion: 2,
          createdAt: 1,
          updatedAt: 2,
          messages: [{ id: 'leg_1', role: 'user', content: 'from v2', timestamp: 2 }]
        }),
        'utf8'
      )
      const afterLegacy = store.list()
      expect(afterLegacy.find(item => item.id === legacyId)?.messageCount).toBe(1)
      expect(store.loadMetadata(legacyId)?.schemaVersion).toBe(CURRENT_SESSION_SCHEMA_VERSION)

      // 5. 外部删除 messages.jsonl：已缓存的非空会话立即识别为损坏
      fs.unlinkSync(path.join(store.getSessionsDir(), s1.id, 'messages.jsonl'))
      const afterCorrupt = store.list()
      expect(afterCorrupt.find(item => item.id === s1.id)?.loadError).toBe('corrupt-messages')

      // 6. 内部 delete 与外部删目录均正确清除
      expect(store.delete(s2.id)).toBe(true)
      resetSessionIndexHostForTests()
      fs.rmSync(legacyDir, { recursive: true, force: true })
      const finalList = store.list()
      expect(finalList.map(item => item.id)).toEqual([s1.id])
      expect(store.loadMetadata(s2.id)).toBeNull()
      expect(store.loadMetadata(legacyId)).toBeNull()
    })
  })
})
