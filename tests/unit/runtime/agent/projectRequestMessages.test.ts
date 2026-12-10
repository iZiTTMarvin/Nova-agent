import { describe, it, expect } from 'vitest'
import {
  createRequestProjectionArchiveCache,
  estimateDeliveredMessageTokens,
  IMAGE_OVERFLOW_OMITTED_PLACEHOLDER,
  IMAGE_REQUEST_BUDGET_PLACEHOLDER,
  imageBlockFingerprint,
  MAX_PROVIDER_IMAGE_REQUEST_BYTES,
  projectRequestMessages
} from '../../../../src/runtime/request-projection'
import type { ChatMessage, ContentBlock } from '../../../../src/runtime/model/types'

function imageWithRequestBytes(bytes: number): Extract<ContentBlock, { type: 'image_url' }> {
  const block = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,' } }
  const overhead = Buffer.byteLength(JSON.stringify(block), 'utf8')
  return { ...block, image_url: { url: block.image_url.url + 'A'.repeat(bytes - overhead) } }
}

describe('projectRequestMessages', () => {
  it('policy.enabled=false 时原样返回，诊断全为零', async () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello' },
      { role: 'tool', content: 'big output', toolCallId: 'tc1' }
    ]
    const result = await projectRequestMessages({
      messages,
      policy: { enabled: false },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => null
    })
    expect(result.messages).toEqual(messages)
    expect(result.diagnostics).toEqual({ prunedCount: 0, archiveFailures: 0, estimatedTokensSaved: 0, batch: null })
  })

  it('投影不 mutate 输入消息', async () => {
    const messages: ChatMessage[] = [
      { role: 'tool', content: 'x'.repeat(10000), toolCallId: 'tc1' }
    ]
    const snapshot = JSON.parse(JSON.stringify(messages))
    await projectRequestMessages({
      messages,
      policy: { enabled: false },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => null
    })
    expect(JSON.parse(JSON.stringify(messages))).toEqual(snapshot)
  })

  it('连续投影两次结果相同（幂等）', async () => {
    const messages: ChatMessage[] = [
      { role: 'tool', content: 'x'.repeat(10000), toolCallId: 'tc1' }
    ]
    const first = await projectRequestMessages({
      messages,
      policy: { enabled: false },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => null
    })
    const second = await projectRequestMessages({
      messages: first.messages,
      policy: { enabled: false },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => null
    })
    expect(second.messages).toEqual(first.messages)
  })

  it('policy.enabled=false 时不调用 archive 回调', async () => {
    let called = false
    await projectRequestMessages({
      messages: [{ role: 'user', content: 'hi' }],
      policy: { enabled: false },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => { called = true; return null }
    })
    expect(called).toBe(false)
  })

  it.each([
    { enabled: false },
    { enabled: true }
  ])('图片预算不依赖工具归档开关，且优先保留最新截图：%o', async ({ enabled }) => {
    const first = imageWithRequestBytes(6 * 1024 * 1024)
    const overflow = imageWithRequestBytes(7 * 1024 * 1024)
    const later = imageWithRequestBytes(1024)
    const messages: ChatMessage[] = [
      { role: 'user', content: [first] },
      { role: 'tool', toolCallId: 'read-image', content: [
        { type: 'text', text: '保留说明' }, overflow, later
      ] }
    ]
    const input = {
      messages,
      policy: { enabled },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => { throw new Error('图片投影不应写归档') }
    }
    const result = await projectRequestMessages(input)
    // 最新两张图（later + overflow ≈ 7 MiB）优先保留，最旧的 first 被替换为预算占位符，原消息和块顺序不变
    expect(result.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: IMAGE_REQUEST_BUDGET_PLACEHOLDER }] },
      { role: 'tool', toolCallId: 'read-image', content: [
        { type: 'text', text: '保留说明' }, overflow, later
      ] }
    ])
    expect(messages[0].content).toEqual([first])
    expect(messages[1].content).toEqual([{ type: 'text', text: '保留说明' }, overflow, later])
    expect((await projectRequestMessages({ ...input, messages: result.messages })).messages)
      .toEqual(result.messages)
    expect((await projectRequestMessages(input)).messages).toEqual(result.messages)
  })

  it('图片 JSON 的 UTF-8 字节恰好达到上限仍保留，超出时省略最旧图片并保持块顺序', async () => {
    const older: ContentBlock = { type: 'image_url', image_url: { url: 'https://example.test/old.png' } }
    const remote: ContentBlock = { type: 'image_url', image_url: { url: 'https://example.test/图.png' } }
    const remoteBytes = Buffer.byteLength(JSON.stringify(remote), 'utf8')
    const latest = imageWithRequestBytes(MAX_PROVIDER_IMAGE_REQUEST_BYTES - remoteBytes)
    const result = await projectRequestMessages({
      messages: [{ role: 'user', content: [older, remote, latest] }],
      policy: { enabled: false },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => null
    })
    expect(result.messages[0].content).toEqual([
      { type: 'text', text: IMAGE_REQUEST_BUDGET_PLACEHOLDER }, remote, latest
    ])
  })

  it('estimateDeliveredMessageTokens 复用图片视觉估算而非把 base64 当文本', () => {
    const largeImage = imageWithRequestBytes(512 * 1024)
    const tokens = estimateDeliveredMessageTokens({
      role: 'user',
      content: [{ type: 'text', text: '看看这张截图' }, largeImage]
    })
    // 512 KiB base64 若按文本计会超过 130,000 token；复用视觉估算应稳定在硬帽附近
    expect(tokens).toBeLessThan(2000)
    expect(tokens).toBeGreaterThan(100)
  })
})

describe('projectRequestMessages omittedImages 溢出降级', () => {
  const imageUrl = 'data:image/png;base64,q93JpYWdl'
  const imageBlock: ContentBlock = { type: 'image_url', image_url: { url: imageUrl } }
  const omittedKey = (toolCallId: string, url = imageUrl): string => `${toolCallId}:${imageBlockFingerprint(url)}`

  it.each([{ enabled: false }, { enabled: true }])('命中复合键的 tool 图片块替换为固定占位文本（policy=%o）', async policy => {
    const messages: ChatMessage[] = [
      { role: 'tool', toolCallId: 'read-1', content: [{ type: 'text', text: '截图' }, imageBlock] }
    ]
    const result = await projectRequestMessages({
      messages,
      policy,
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => null,
      omittedImages: new Set([omittedKey('read-1')])
    })
    expect(result.messages[0].content).toEqual([
      { type: 'text', text: '截图' },
      { type: 'text', text: IMAGE_OVERFLOW_OMITTED_PLACEHOLDER }
    ])
    // 权威原文未被改写
    expect(messages[0].content).toEqual([{ type: 'text', text: '截图' }, imageBlock])
  })

  it('空集合与缺省省略逐字节恒等', async () => {
    const messages: ChatMessage[] = [
      { role: 'tool', toolCallId: 'read-1', content: [imageBlock] }
    ]
    const base = {
      messages,
      policy: { enabled: false },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => null
    }
    const [none, empty] = await Promise.all([
      projectRequestMessages(base),
      projectRequestMessages({ ...base, omittedImages: new Set<string>() })
    ])
    expect(JSON.stringify(empty.messages)).toBe(JSON.stringify(none.messages))
    expect(JSON.stringify(none.messages)).toBe(JSON.stringify(messages))
  })

  it('同一集合跨重试投影幂等（字节稳定）', async () => {
    const messages: ChatMessage[] = [
      { role: 'tool', toolCallId: 'read-1', content: [{ type: 'text', text: 'a' }, imageBlock] }
    ]
    const input = {
      policy: { enabled: false },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => null,
      omittedImages: new Set([omittedKey('read-1')])
    }
    const first = await projectRequestMessages({ ...input, messages })
    const second = await projectRequestMessages({ ...input, messages: first.messages })
    expect(JSON.stringify(second.messages)).toBe(JSON.stringify(first.messages))
  })

  it('user 图片与无 toolCallId 的 tool 消息不受影响', async () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: [imageBlock] },
      { role: 'tool', content: [imageBlock] },
      { role: 'assistant', content: '普通历史' }
    ]
    const result = await projectRequestMessages({
      messages,
      policy: { enabled: false },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => null,
      omittedImages: new Set([omittedKey('read-1'), omittedKey('')])
    })
    expect(result.messages).toEqual(messages)
  })

  it('同 URL 不同 toolCallId 只替换目标块', async () => {
    const messages: ChatMessage[] = [
      { role: 'tool', toolCallId: 'old', content: [imageBlock] },
      { role: 'tool', toolCallId: 'new', content: [imageBlock] }
    ]
    const result = await projectRequestMessages({
      messages,
      policy: { enabled: false },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => null,
      // 只降级旧批次：新结果同 URL 也保持完整
      omittedImages: new Set([omittedKey('old')])
    })
    expect(result.messages[0].content).toEqual([{ type: 'text', text: IMAGE_OVERFLOW_OMITTED_PLACEHOLDER }])
    expect(result.messages[1].content).toEqual([imageBlock])
  })

  it('与 12 MiB 预算叠加：默认保留最新图；降级最新图释放空间后，较旧图重新进入请求', async () => {
    const oldImage = imageWithRequestBytes(6 * 1024 * 1024)
    const nextImage = imageWithRequestBytes(7 * 1024 * 1024)
    const messages: ChatMessage[] = [
      { role: 'tool', toolCallId: 'old', content: [oldImage] },
      { role: 'tool', toolCallId: 'new', content: [nextImage] }
    ]
    const base = {
      messages,
      policy: { enabled: false },
      archiveCache: createRequestProjectionArchiveCache(),
      archive: async () => null
    }
    const untouched = await projectRequestMessages(base)
    expect(untouched.messages[0].content).toEqual([{ type: 'text', text: IMAGE_REQUEST_BUDGET_PLACEHOLDER }])
    expect(untouched.messages[1].content).toEqual([nextImage])

    const degraded = await projectRequestMessages({
      ...base,
      omittedImages: new Set([omittedKey('new', nextImage.image_url.url)])
    })
    // 释放的额度让较旧图重新进入请求；是否为净收益由 Owner 的重试守卫兜底
    expect(degraded.messages[0].content).toEqual([oldImage])
    expect(degraded.messages[1].content).toEqual([{ type: 'text', text: IMAGE_OVERFLOW_OMITTED_PLACEHOLDER }])
  })
})
