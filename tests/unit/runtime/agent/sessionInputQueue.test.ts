import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SessionInputQueueStore } from '../../../../src/runtime/agent/turn/SessionInputQueueStore'
import { RuntimeInputHub } from '../../../../src/runtime/agent/turn/RuntimeInputHub'
import { ImageStore } from '../../../../src/runtime/storage/ImageStore'
import type { RuntimeInputBlock } from '../../../../src/shared/session/types'

const sessionId = 'session-queue'
let root: string
let queue: SessionInputQueueStore
const submit = (submissionId: string, mode: 'queue' | 'steer' = 'queue', id = sessionId) =>
  queue.submit({ sessionId: id, submissionId, content: submissionId, mode })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nova-input-queue-'))
  queue = new SessionInputQueueStore(root)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('持久输入队列', () => {
  it('按会话隔离，重排和幂等提交在重新打开后仍有效', () => {
    const first = submit('first')
    const second = submit('second')
    const other = submit('other', 'queue', 'different-session')
    expect(submit('first')).toEqual(first)
    queue.reorder(sessionId, second.id, first.id)
    const restored = new SessionInputQueueStore(root)
    expect(restored.list(sessionId)).toEqual([second, first])
    expect(restored.list(other.sessionId)).toEqual([other])
  })

  it('未知版本隔离，重试写入仍拒绝且保留原始文件', () => {
    submit('before')
    const file = join(root, sessionId, 'input-queue.json')
    const bad = '{"version":99}'
    writeFileSync(file, bad)
    expect(() => queue.view(sessionId)).toThrow('已隔离')
    expect(() => submit('after')).toThrow('已隔离')
    expect(existsSync(file)).toBe(false)
    expect(readFileSync(file + '.corrupt', 'utf8')).toBe(bad)
  })

  it('原子取回保护附件，消费与编辑只能有一方取走条目', () => {
    const imageStore = new ImageStore(root)
    queue = new SessionInputQueueStore(root, (id, refs) => {
      refs.forEach(ref => imageStore.discardQueuedCopy(id, ref.dataUrl))
    })
    const original = imageStore.save(sessionId, 'data:image/png;base64,AQID')
    const enqueue = (submissionId: string) => {
      const dataUrl = imageStore.copyForInputQueue(sessionId, original.url)
      return queue.submit({ sessionId, submissionId, content: '', mode: 'steer',
        imageRefs: [{ dataUrl, fileName: 'test.png', mimeType: 'image/png' }] })
    }
    const editing = enqueue('editing')
    const consumed = enqueue('consumed')
    const removed = enqueue('removed')
    expect(queue.takeForEdit(sessionId, editing.id)?.imageRefs).toEqual(editing.imageRefs)
    queue.removeConsumed(sessionId, [editing.id, consumed.id])
    expect(queue.takeForEdit(sessionId, consumed.id)).toBeUndefined()
    queue.clear(sessionId)
    const imageExists = (url: string) => existsSync(imageStore.resolveUrl(url)!.filePath)
    expect(imageExists(editing.imageRefs![0].dataUrl)).toBe(true)
    expect(imageExists(consumed.imageRefs![0].dataUrl)).toBe(true)
    expect(imageExists(removed.imageRefs![0].dataUrl)).toBe(false)
    expect(imageExists(original.url)).toBe(true)
  })

  it('转交失败恢复原条目，成功后主队列不会再接纳同一条', () => {
    const item = submit('to-child', 'steer')
    const next = submit('next', 'steer')
    expect(queue.transferSteering(sessionId, item.id, 'child', () => undefined)).toBeUndefined()
    expect(queue.list(sessionId)).toEqual([item, next])
    expect(queue.transferSteering(sessionId, item.id, 'child', entry =>
      queue.submit({ ...entry, sessionId: 'child' }))).toMatchObject({ submissionId: item.submissionId })
    expect(queue.listPendingSteer(sessionId)).toEqual([next])
    expect(queue.transferSteering(sessionId, item.id, 'child', () => { throw new Error('already consumed') })).toBeUndefined()
  })

  it.each(['未接纳', '子队列已接纳', '子会话已消费'])('重启恢复转交期间退出的引导（%s）', receipt => {
    const item = submit('steering-to-child', 'steer')
    const parentFile = join(root, sessionId, 'input-queue.json')
    let transferring = ''
    queue.transferSteering(sessionId, item.id, 'child', entry => {
      transferring = readFileSync(parentFile, 'utf8')
      expect(queue.listPendingSteer(sessionId)).toEqual([])
      return receipt === '子队列已接纳' ? queue.submit({ ...entry, sessionId: 'child' }) : undefined
    })
    writeFileSync(parentFile, transferring)
    const readFacts = (id: string) => ({
      steeringIds: new Set(id === 'child' && receipt === '子会话已消费' ? [item.submissionId] : []),
      messageIds: new Set<string>(),
      acceptedMessageIds: new Set<string>()
    })
    const restored = new SessionInputQueueStore(root)
    restored.reconcileOnStartup(readFacts)
    restored.reconcileOnStartup(readFacts)
    expect(restored.list(sessionId)).toEqual(receipt === '未接纳' ? [item] : [])
    expect(restored.list('child').map(entry => entry.submissionId))
      .toEqual(receipt === '子队列已接纳' ? [item.submissionId] : [])
  })

  it('主会话只有用户消息时保留待执行条目，且不再按同轮引导注入', () => {
    const item = submit('persisted-before-turn', 'steer')
    queue.markSending(sessionId, item.id)
    const restored = new SessionInputQueueStore(root)
    restored.reconcileOnStartup(() => ({
      steeringIds: new Set(),
      messageIds: new Set([item.userMessageId]),
      acceptedMessageIds: new Set()
    }))
    expect(restored.view(sessionId)).toMatchObject({
      paused: { reason: 'run_interrupted' },
      items: [{ id: item.id, mode: 'queue', status: 'pending' }]
    })
    restored.resumePaused(sessionId)
    expect(restored.listPendingSteer(sessionId)).toEqual([])
    expect(restored.markSending(sessionId, item.id)?.userMessageId).toBe(item.userMessageId)
  })

  it('启动去重覆盖引导已落盘、发送已接纳和发送尚未接纳', () => {
    const accepted = submit('accepted')
    queue.markSending(sessionId, accepted.id)
    submit('steering', 'steer')
    const retained = submit('still-in-flight', 'queue', 'other')
    queue.markSending(retained.sessionId, retained.id)
    const pending = submit('pending-steering', 'steer')
    const restored = new SessionInputQueueStore(root)
    restored.reconcileOnStartup(() => ({
      steeringIds: new Set(['steering']),
      messageIds: new Set([accepted.userMessageId]),
      acceptedMessageIds: new Set([accepted.userMessageId]),
      pauseReason: 'run_interrupted'
    }))
    expect(restored.view(sessionId)).toMatchObject({
      paused: { reason: 'run_interrupted' }, items: [{ id: pending.id, status: 'pending' }]
    })
    expect(restored.listPendingSteer(sessionId)).toEqual([])
    expect(restored.list(retained.sessionId)).toMatchObject([{ id: retained.id, status: 'pending' }])
    restored.resumePaused(sessionId)
    expect(restored.listPendingSteer(sessionId)).toEqual([pending])
  })

  it('安全边界在通知之后接纳引导，失败条目继续留队且拒绝旧执行', async () => {
    const first = submit('first', 'steer')
    const second = submit('second', 'steer')
    submit('next turn')
    let current = false
    const committed: RuntimeInputBlock[] = []
    const receive = new RuntimeInputHub(queue).createReceiver({
      sessionId,
      isExecutionCurrent: () => current,
      persistence: {
        nextOrder: () => 1,
        persist: (_messageId, block) => {
          if (block.content === second.content) throw new Error('disk write')
          expect(queue.list(sessionId)[0]).toEqual(first)
          committed.push(block)
        }
      },
      sources: { recovery: [], notifications: async () => [{ role: 'user', content: 'notification', contextInstruction: true }] }
    })
    const boundary = { messageId: 'msg-assistant', afterStep: 2 }
    expect(await receive(boundary)).toEqual([])
    current = true
    await expect(receive(boundary)).rejects.toThrow('disk write')
    expect(committed).toMatchObject([{ inputKind: 'user_steering', submissionId: 'first', afterStep: 2, order: 1 }])
    expect(queue.list(sessionId).map(item => item.submissionId)).toEqual(['second', 'next turn'])
    queue.remove(sessionId, second.id)
    submit('live', 'steer')
    const messages = await new RuntimeInputHub(queue).createReceiver({
      sessionId, isExecutionCurrent: () => true,
      persistence: { nextOrder: () => 1, persist: (_id, block) => { committed.push(block) } },
      sources: { recovery: [], notifications: async () => [{ role: 'user', content: 'notification', contextInstruction: true }] }
    })(boundary)
    expect(messages).toEqual([
      { role: 'user', content: 'notification', contextInstruction: true },
      { role: 'user', content: 'live', origin: { messageId: boundary.messageId, step: 2, runtimeInputId: 'live' } }
    ])
    expect(queue.list(sessionId).map(item => item.mode)).toEqual(['queue'])
  })
})
