/**
 * steering queue 单测：同会话连发消息按 FIFO 排队。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  enqueueSteeringMessage,
  startSteeringHead,
  rejectSteeringHead,
  listSteeringQueue,
  removeSteeringMessage,
  dequeueSteeringMessage,
  hasSteeringMessage,
  clearSteeringQueue,
  resetSteeringQueueForTests
} from '../../../src/main/agent/turn/SteeringQueue'

describe('SteeringQueue', () => {
  beforeEach(() => {
    resetSteeringQueueForTests()
  })
  afterEach(() => {
    resetSteeringQueueForTests()
  })

  it('空队列 dequeue 返回 undefined', () => {
    expect(dequeueSteeringMessage('s1')).toBeUndefined()
    expect(hasSteeringMessage('s1')).toBe(false)
  })

  it('enqueue / dequeue 保持 FIFO 顺序', () => {
    enqueueSteeringMessage('s1', { sessionId: 's1', content: 'first' })
    enqueueSteeringMessage('s1', { sessionId: 's1', content: 'second' })
    expect(hasSteeringMessage('s1')).toBe(true)

    expect(dequeueSteeringMessage('s1')?.content).toBe('first')
    expect(dequeueSteeringMessage('s1')?.content).toBe('second')
    expect(dequeueSteeringMessage('s1')).toBeUndefined()
    expect(hasSteeringMessage('s1')).toBe(false)
  })

  it('不同会话队列互不影响', () => {
    enqueueSteeringMessage('s1', { sessionId: 's1', content: 'a' })
    enqueueSteeringMessage('s2', { sessionId: 's2', content: 'b' })

    expect(dequeueSteeringMessage('s1')?.content).toBe('a')
    expect(hasSteeringMessage('s1')).toBe(false)
    expect(hasSteeringMessage('s2')).toBe(true)
    expect(dequeueSteeringMessage('s2')?.content).toBe('b')
  })

  it('clearSteeringQueue 清空指定会话', () => {
    enqueueSteeringMessage('s1', { sessionId: 's1', content: 'a' })
    enqueueSteeringMessage('s2', { sessionId: 's2', content: 'b' })
    clearSteeringQueue('s1')
    expect(hasSteeringMessage('s1')).toBe(false)
    expect(hasSteeringMessage('s2')).toBe(true)
  })

  it('enqueue 锁定归属会话', () => {
    enqueueSteeringMessage('s1', { sessionId: 'wrong', content: 'a' })
    const head = dequeueSteeringMessage('s1')
    expect(head?.sessionId).toBe('s1')
  })

  it('同 userMessageId 去重：相同 sessionId + userMessageId 的重复入队只保留一条', () => {
    const msg = { sessionId: 's1', content: 'hello', userMessageId: 'msg-123' }
    enqueueSteeringMessage('s1', msg)
    enqueueSteeringMessage('s1', msg)
    expect(dequeueSteeringMessage('s1')?.content).toBe('hello')
    expect(dequeueSteeringMessage('s1')).toBeUndefined()
  })

  it('不同 userMessageId 不去重', () => {
    enqueueSteeringMessage('s1', { sessionId: 's1', content: 'first', userMessageId: 'msg-a' })
    enqueueSteeringMessage('s1', { sessionId: 's1', content: 'second', userMessageId: 'msg-b' })
    expect(dequeueSteeringMessage('s1')?.content).toBe('first')
    expect(dequeueSteeringMessage('s1')?.content).toBe('second')
  })

  it('无 userMessageId 不去重', () => {
    enqueueSteeringMessage('s1', { sessionId: 's1', content: 'no-id-1' })
    enqueueSteeringMessage('s1', { sessionId: 's1', content: 'no-id-2' })
    expect(dequeueSteeringMessage('s1')?.content).toBe('no-id-1')
    expect(dequeueSteeringMessage('s1')?.content).toBe('no-id-2')
  })
  it('开始派发保留队首，受理后才移除，被拒则暂停且保留附件', () => {
    enqueueSteeringMessage('s1', { sessionId: 's1', content: '图片', images: [
      { fileName: 'diagram.png', data: 'nova-image://s1/diagram.png', mimeType: 'image/png' }
    ] })
    enqueueSteeringMessage('s1', { sessionId: 's1', content: '下一条' })
    const first = startSteeringHead('s1', false)!
    expect(listSteeringQueue('s1')[0]).toMatchObject({ sending: true, imageNames: ['diagram.png'] })
    expect(startSteeringHead('s1', true)).toBeUndefined()
    rejectSteeringHead('s1', first.id, '模型不支持图片')
    expect(listSteeringQueue('s1')[0]).toMatchObject({ content: '图片', imageNames: ['diagram.png'], error: '模型不支持图片' })
    expect(startSteeringHead('s1', false)).toBeUndefined()
    expect(startSteeringHead('s1', true)?.id).toBe(first.id)
    removeSteeringMessage('s1', first.id)
    expect(startSteeringHead('s1', false)?.content).toBe('下一条')
  })

})
