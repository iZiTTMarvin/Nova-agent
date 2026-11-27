import { describe, expect, it } from 'vitest'
import { ProcessRegistry } from '../../../../src/runtime/process'
import type { BrowserPageControl } from '../../../../src/main/browser/controlPort'
import {
  createPreviewGrantStore,
  type PreviewGrantStore
} from '../../../../src/main/browser/previewGrants'
import { findOwnedPreviewRef } from '../../../../src/main/browser/previewProcess'
import { createBrowserPartitionSlotPool, type BrowserPartitionSlotPool } from '../../../../src/main/browser/partitionSlots'
import {
  createBrowserSessionHost,
  type BrowserSessionHost
} from '../../../../src/main/browser/sessionHost'
import type { BrowserGuestContents, BrowserGuestEvent } from '../../../../src/main/browser/guestContents'
import type { BrowserGuestMountSnapshot, BrowserSurfaceSnapshot } from '../../../../src/shared/browser'
import type { BrowserCommandContext } from '../../../../src/runtime/browser'

class FakeGuest implements BrowserGuestContents {
  readonly id: number
  type: string
  destroyed = false
  crashed = false
  url: string
  title = ''
  loading = false
  debuggerAttached: boolean
  detachImpl: () => void
  private readonly listeners = new Map<BrowserGuestEvent, Set<(...args: unknown[]) => void>>()

  constructor(init: {
    id: number
    type?: string
    url?: string
    debuggerAttached?: boolean
    detachImpl?: () => void
  }) {
    this.id = init.id
    this.type = init.type ?? 'webview'
    this.url = init.url ?? 'https://example.com'
    this.debuggerAttached = init.debuggerAttached ?? false
    this.detachImpl = init.detachImpl ?? (() => { this.debuggerAttached = false })
  }

  getType(): string {
    return this.type
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isCrashed(): boolean {
    return this.crashed
  }

  getURL(): string {
    return this.url
  }

  getTitle(): string {
    return this.title
  }

  isLoading(): boolean {
    return this.loading
  }

  async loadURL(url: string): Promise<void> {
    this.url = url
  }

  /** 可后退到的地址；null 表示没有历史 */
  backTarget: string | null = null

  goBack(): void {
    if (this.backTarget === null) return
    this.url = this.backTarget
    this.backTarget = null
    this.emit('did-navigate')
  }
  goForward(): void {}
  historyTarget(direction: 'back' | 'forward'): string | null {
    return direction === 'back' ? this.backTarget : null
  }
  reload(): void {
    this.emit('did-navigate')
  }
  stop(): void {}
  setWindowOpenHandler(): void {}

  debugger = {
    isAttached: (): boolean => this.debuggerAttached,
    attach: (protocol: string): void => {
      void protocol
      this.debuggerAttached = true
    },
    detach: (): void => {
      this.detachImpl()
    },
    sendCommand: async (): Promise<unknown> => {
      throw new Error('sendCommand 未实现')
    },
    on: (): void => {},
    off: (): void => {}
  }

  async capturePage(): Promise<{ toPNG(): Buffer; getSize(): { width: number; height: number } }> {
    throw new Error('capturePage 未实现')
  }

  on(event: BrowserGuestEvent, listener: (...args: unknown[]) => void): void {
    const set = this.listeners.get(event) ?? new Set()
    set.add(listener)
    this.listeners.set(event, set)
  }

  off(event: BrowserGuestEvent, listener: (...args: unknown[]) => void): void {
    this.listeners.get(event)?.delete(listener)
  }

  emit(event: BrowserGuestEvent, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener(...args)
    }
  }

  destroy(): void {
    this.destroyed = true
    const listeners = [...(this.listeners.get('destroyed') ?? [])]
    for (const listener of listeners) listener()
  }

  crash(): void {
    this.crashed = true
    this.emit('render-process-gone')
  }
}

function createClock(): {
  delay: (ms: number) => Promise<void>
  flush: (maxMs?: number) => void
} {
  const pending: Array<{ ms: number; resolve: () => void }> = []
  return {
    delay: (ms) => new Promise((resolve) => {
      pending.push({ ms, resolve })
    }),
    flush: (maxMs) => {
      const keep: typeof pending = []
      for (const item of pending.splice(0)) {
        if (maxMs === undefined || item.ms <= maxMs) item.resolve()
        else keep.push(item)
      }
      pending.push(...keep)
    }
  }
}

function createHarness(
  guests: Map<number, FakeGuest>,
  control?: BrowserPageControl,
  extras?: {
    previewGrants?: PreviewGrantStore
    readDisplayScale?: () => number | null
    userPartition?: string
    guestPartitions?: Map<number, string>
    slotPool?: BrowserPartitionSlotPool
  }
): {
  host: BrowserSessionHost
  snapshots: BrowserSurfaceSnapshot[]
  mounts: BrowserGuestMountSnapshot[]
  clock: ReturnType<typeof createClock>
} {
  const clock = createClock()
  const snapshots: BrowserSurfaceSnapshot[] = []
  const mounts: BrowserGuestMountSnapshot[] = []
  const userPartition = extras?.userPartition ?? 'persist:nova-browser-user'
  const slotPool = extras?.slotPool
  const host = createBrowserSessionHost({
    resolveWorkspaceKey: (sessionId) => (sessionId.startsWith('sess') ? 'ws_a' : null),
    lookupGuest: (id) => guests.get(id),
    isGuestOfPartition: (id, partition) =>
      (extras?.guestPartitions?.get(id) ?? (partition === userPartition ? null : partition)) === partition,
    ...(slotPool ? {
      allocatePartition: (browserId: string) => {
        const allocated = slotPool.acquire(browserId)
        return allocated.ok ? allocated : { error: allocated.code }
      },
      releasePartition: async (browserId: string) => { await slotPool.release(browserId) }
    } : {}),
    delay: clock.delay,
    control,
    previewGrants: extras?.previewGrants,
    readDisplayScale: extras?.readDisplayScale,
    userPartition,
    onSnapshot: (snapshot) => {
      snapshots.push(snapshot)
    },
    onGuestMount: (snapshot) => {
      mounts.push(snapshot)
    },
  })
  return { host, snapshots, mounts, clock }
}

async function openReady(
  harness: ReturnType<typeof createHarness>,
  webContentsId: number,
  url = 'https://example.com/app'
): Promise<string> {
  const opening = harness.host.open({ url }, { sessionId: 'sess_1' })
  await Promise.resolve()
  const browserId = latestBrowserId(harness.snapshots)
  const attached = await harness.host.attach({
    browserId,
    webContentsId
  })
  expect(attached.status).toBe('applied')
  const opened = await opening
  expect(opened.status).toBe('applied')
  return browserId
}

describe('BrowserSessionHost 生命周期', () => {
  it('实时证据只恢复同会话、同身份且未改变地址的存活页面', async () => {
    const guest = new FakeGuest({ id: 80, url: 'https://example.com/app' })
    const harness = createHarness(new Map([[80, guest]]))
    const browserId = await openReady(harness, 80)
    const page = harness.snapshots.at(-1)!.pages.find(page => page.browserId === browserId)!
    const target = { browserId, generation: page.generation, documentEpoch: page.documentEpoch, url: page.url }
    expect(await harness.host.openEvidence('sess_other', target)).toMatchObject({ status: 'not_applied', code: 'not_owner' })
    expect(await harness.host.openEvidence('sess_1', { ...target, generation: page.generation + 1 })).toMatchObject({ status: 'not_applied' })
    await harness.host.hide(browserId, 'sess_1')
    expect(await harness.host.openEvidence('sess_1', target)).toMatchObject({ status: 'applied', page: { browserId } })
    guest.url = 'https://example.com/replaced'
    expect(await harness.host.openEvidence('sess_1', target)).toMatchObject({ status: 'not_applied', code: 'stale_observation' })
    guest.url = page.url
    guest.emit('did-navigate')
    expect(await harness.host.openEvidence('sess_1', target)).toMatchObject({ status: 'not_applied', code: 'stale_observation' })
    harness.host.revokeSession('sess_1')
    expect(await harness.host.openEvidence('sess_1', target)).toMatchObject({ status: 'not_applied' })
  })

  it('会话页的挂载回执必须匹配宿主分配的隔离槽', async () => {
    const guest = new FakeGuest({ id: 42, url: '' })
    guest.loading = true
    const guestPartitions = new Map([[42, 'unowned-partition']])
    const harness = createHarness(new Map([[42, guest]]), undefined, { guestPartitions })
    const opening = harness.host.open({ url: 'https://example.com/stall' }, { sessionId: 'sess_1' })
    await Promise.resolve()
    const { browserId, partition } = harness.mounts.at(-1)!.guests[0]!
    const receipt = { browserId, webContentsId: 42 }
    await expect(harness.host.attach(receipt)).resolves.toMatchObject({
      status: 'not_applied', code: 'unavailable'
    })
    expect(harness.host.inspectBinding(browserId)?.webContentsId).toBeNull()
    guestPartitions.set(42, partition)
    await expect(harness.host.attach(receipt)).resolves.toMatchObject({ status: 'applied' })
    await expect(opening).resolves.toMatchObject({
      status: 'applied', page: { browserId, sessionId: 'sess_1', loading: true }
    })
  })

  it('程序化打开、隐藏、恢复、关闭，关闭后确认 destroyed', async () => {
    const guest = new FakeGuest({ id: 2, url: 'https://example.com/app' })
    const harness = createHarness(new Map([[2, guest]]))
    const browserId = await openReady(harness, 2)
    expect(latestLifecycle(harness.snapshots, browserId)).toBe('ready')
    expect(harness.mounts.at(-1)?.guests[0]).toMatchObject({
      browserId,
      src: 'https://example.com/app',
      visible: true
    })
    expect(harness.host.inspectBinding(browserId)).toMatchObject({
      webContentsId: 2,
      type: 'webview',
      destroyed: false
    })

    expect(await harness.host.hide(browserId, 'sess_1')).toMatchObject({
      status: 'applied',
      page: { lifecycle: 'hidden' }
    })
    expect(harness.mounts.at(-1)?.guests[0]?.visible).toBe(false)

    expect(await harness.host.restore(browserId, 'sess_1')).toMatchObject({
      status: 'applied',
      page: { lifecycle: 'ready' }
    })

    const closing = harness.host.close({ browserId }, { sessionId: 'sess_1' })
    await Promise.resolve()
    await Promise.resolve()
    harness.clock.flush(1000)
    await Promise.resolve()
    expect(harness.mounts.at(-1)?.guests).toEqual([])
    guest.destroy()
    await expect(closing).resolves.toEqual({ status: 'applied', browserId })
    expect(harness.host.inspectBinding(browserId)).toBeNull()
    expect(guest.destroyed).toBe(true)
  })

  it('getType 不是 webview 时 fail closed，不绑定', async () => {
    const guest = new FakeGuest({ id: 7, type: 'window' })
    const harness = createHarness(new Map([[7, guest]]))
    const opening = harness.host.open({ url: 'https://example.com' }, { sessionId: 'sess_1' })
    await Promise.resolve()
    const browserId = latestBrowserId(harness.snapshots)
    const attached = await harness.host.attach({
      browserId,
      webContentsId: 7
    })
    expect(attached).toMatchObject({ status: 'not_applied', code: 'unavailable' })
    expect(harness.host.inspectBinding(browserId)?.webContentsId).toBeNull()
    void opening
  })

  it('崩溃按 pending 收敛 → detach → 确认后才换代', async () => {
    const guest = new FakeGuest({ id: 3, debuggerAttached: true })
    const harness = createHarness(new Map([[3, guest]]))
    const browserId = await openReady(harness, 3, 'https://example.com')
    expect(harness.host.inspectBinding(browserId)?.generation).toBe(1)
    guest.crash()
    harness.clock.flush(1000)
    await Promise.resolve()
    await Promise.resolve()
    expect(guest.debuggerAttached).toBe(false)
    expect(harness.host.inspectBinding(browserId)).toMatchObject({
      lifecycle: 'crashed',
      debuggerAttached: false,
      generation: 2
    })
  })

  it('debugger 仍 attached 时拒绝换代', async () => {
    const guest = new FakeGuest({
      id: 4,
      debuggerAttached: true,
      detachImpl: () => {
        /* 保持 attached */
      }
    })
    const harness = createHarness(new Map([[4, guest]]))
    const browserId = await openReady(harness, 4, 'https://example.com')
    guest.crash()
    harness.clock.flush(1000)
    await Promise.resolve()
    await Promise.resolve()
    expect(guest.debuggerAttached).toBe(true)
    expect(harness.host.inspectBinding(browserId)).toMatchObject({
      lifecycle: 'crashed',
      generation: 1,
      debuggerAttached: true
    })
  })

  it('renderer reload 后必须用新的 webContentsId 重绑', async () => {
    const first = new FakeGuest({ id: 2 })
    const second = new FakeGuest({ id: 3 })
    const harness = createHarness(new Map([[2, first], [3, second]]))
    const browserId = await openReady(harness, 2, 'https://example.com')
    expect(harness.host.inspectBinding(browserId)?.webContentsId).toBe(2)

    first.destroy()
    harness.host.noteRendererReloading()
    expect(harness.host.inspectBinding(browserId)).toMatchObject({
      webContentsId: null,
      lifecycle: 'opening'
    })

    const rebound = await harness.host.attach({
      browserId,
      webContentsId: 3
    })
    expect(rebound).toMatchObject({
      status: 'applied',
      page: { browserId, lifecycle: 'ready' }
    })
    expect(harness.host.inspectBinding(browserId)?.webContentsId).toBe(3)

    const stolen = await harness.host.attach({
      browserId,
      webContentsId: 2
    })
    expect(stolen.status).toBe('not_applied')
    expect(harness.host.inspectBinding(browserId)?.webContentsId).toBe(3)
  })

  it('弹窗只记在来源页上，确认时页面身份变了就不再打开', async () => {
    const harness = createHarness(new Map([
      [11, new FakeGuest({ id: 11 })],
      [12, new FakeGuest({ id: 12 })]
    ]))
    const id1 = await openReady(harness, 11, 'https://example.com/one')
    const second = harness.host.open({ url: 'https://example.com/two' }, { sessionId: 'sess_1' })
    await Promise.resolve()
    const id2 = harness.snapshots.at(-1)?.pages.find((page) => page.browserId !== id1)?.browserId
    expect(id2).toBeTruthy()
    await harness.host.attach({ browserId: id2!, webContentsId: 12 })
    await second
    harness.host.handlePopup('https://example.com/three', 12)
    harness.host.handlePopup('file:///tmp/x', 11)
    const pages = harness.snapshots.at(-1)?.pages ?? []
    const source = pages.find((page) => page.browserId === id2)
    const other = pages.find((page) => page.browserId === id1)
    expect(source?.notice).toMatchObject({
      kind: 'popup',
      sourceUrl: 'https://example.com',
      targetUrl: 'https://example.com/three'
    })
    expect(other?.notice?.targetUrl).toBeNull()
    expect(pages).toHaveLength(2)
    const opened = await harness.host.navigate(
      { browserId: id2!, action: { kind: 'accept-popup' } },
      { sessionId: 'sess_1' }
    )
    expect(opened.status).toBe('applied')
    if (opened.status === 'applied') expect(opened.page.url).toBe('https://example.com/three')
    harness.host.handlePopup('https://example.com/four', 12)
    await harness.host.claim({ browserId: id2! }, { sessionId: 'sess_1' })
    const stale = await harness.host.navigate(
      { browserId: id2!, action: { kind: 'accept-popup' } },
      { sessionId: 'sess_1' }
    )
    expect(stale).toMatchObject({ status: 'not_applied', code: 'stale_observation' })
  })

  it('关闭后释放隔离槽，清理失败则不能把旧槽发给新页', async () => {
    const guests = new Map<number, FakeGuest>([
      [21, new FakeGuest({ id: 21 })],
      [22, new FakeGuest({ id: 22 })]
    ])
    const cleaned: string[] = []
    let failCleanup = false
    const pool = (await import('../../../../src/main/browser/partitionSlots')).createBrowserPartitionSlotPool(
      async (partition) => {
        if (failCleanup) throw new Error('cleanup failed')
        cleaned.push(partition)
      }
    )
    const clock = createClock()
    const snapshots: BrowserSurfaceSnapshot[] = []
    const host = createBrowserSessionHost({
      resolveWorkspaceKey: () => 'ws_a',
      lookupGuest: (id) => guests.get(id),
      isGuestOfPartition: (id, partition) => guests.has(id) && pool.inspect().some(slot => slot.partition === partition),
      delay: clock.delay,
      onSnapshot: (snapshot) => {
        snapshots.push(snapshot)
      },
      allocatePartition: (browserId) => {
        const got = pool.acquire(browserId)
        if (!got.ok) return { error: 'resource_limit' }
        return { partition: got.partition }
      },
      releasePartition: async (browserId) => {
        await pool.release(browserId)
      }
    })
    const opening = host.open({ url: 'https://example.com/a' }, { sessionId: 'sess_1' })
    await Promise.resolve()
    const browserId = snapshots.at(-1)?.pages[0]?.browserId
    expect(browserId).toBeTruthy()
    await host.attach({ browserId: browserId!, webContentsId: 21 })
    await opening
    const partition = pool.inspect()[0]?.partition
    expect(partition).toBeDefined()
    expect(pool.inspect()[0]?.ownerBrowserId).toBe(browserId)

    const closing = host.close({ browserId: browserId! }, { sessionId: 'sess_1' })
    await Promise.resolve()
    await Promise.resolve()
    clock.flush(1000)
    await Promise.resolve()
    guests.get(21)?.destroy()
    await closing
    expect(cleaned).toEqual([partition])
    expect(pool.inspect()[0]?.state).toBe('idle')

    failCleanup = true
    const opening2 = host.open({ url: 'https://example.com/b' }, { sessionId: 'sess_1' })
    await Promise.resolve()
    const browserId2 = snapshots.at(-1)?.pages.find((page) => page.lifecycle === 'opening')?.browserId
    expect(browserId2).toBeTruthy()
    await host.attach({ browserId: browserId2!, webContentsId: 22 })
    await opening2
    expect(pool.inspect()[0]?.ownerBrowserId).toBe(browserId2)
    const closing2 = host.close({ browserId: browserId2! }, { sessionId: 'sess_1' })
    await Promise.resolve()
    await Promise.resolve()
    clock.flush(1000)
    await Promise.resolve()
    guests.get(22)?.destroy()
    await closing2
    expect(pool.inspect()[0]?.state).toBe('unusable')
    const third = host.open({ url: 'https://example.com/c' }, { sessionId: 'sess_1' })
    await Promise.resolve()
    const browserId3 = snapshots.at(-1)?.pages.find((page) => page.browserId !== browserId2)?.browserId
    expect(browserId3).toBeTruthy()
    expect(pool.inspect()[1]?.ownerBrowserId).toBe(browserId3)
    expect(pool.inspect()[1]?.partition).toBeDefined()
    expect(pool.inspect()[0]?.state).toBe('unusable')
    clock.flush(15_000)
    await expect(third).resolves.toMatchObject({ status: 'not_applied', code: 'timeout' })
  })

  it('挂载超时归还隔离槽，复用后迟到回执仍不能绑定到新会话', async () => {
    const slotPool = createBrowserPartitionSlotPool(async () => {})
    const grants = createPreviewGrantStore({ findRunning: () => null })
    const staleGuest = new FakeGuest({ id: 31, url: 'https://example.com/old' })
    const newGuest = new FakeGuest({ id: 32, url: 'https://example.com/new' })
    const harness = createHarness(new Map([[31, staleGuest], [32, newGuest]]), undefined, {
      previewGrants: grants, slotPool
    })

    for (const sessionId of ['sess_1', 'sess_2']) {
      const opening = harness.host.open({ url: staleGuest.url }, { sessionId })
      await Promise.resolve()
      const expired = harness.mounts.at(-1)!.guests[0]!
      harness.clock.flush(15_000)
      await expect(opening).resolves.toMatchObject({ status: 'not_applied', code: 'timeout' })
      expect(harness.host.inspectBinding(expired.browserId)).toBeNull()

      const replacement = harness.host.open({ url: newGuest.url }, { sessionId: 'sess_next' })
      await Promise.resolve()
      const current = harness.mounts.at(-1)!.guests[0]!
      expect(current.partition).toBe(expired.partition)
      expect(harness.host.livePageCount()).toBe(1)
      await expect(harness.host.attach({ browserId: expired.browserId, webContentsId: 31 }))
        .resolves.toMatchObject({ status: 'not_applied', code: 'page_closed' })
      expect(harness.host.inspectBinding(current.browserId)?.webContentsId).toBeNull()
      harness.clock.flush(15_000)
      await expect(replacement).resolves.toMatchObject({ status: 'not_applied', code: 'timeout' })
    }
    const opening = harness.host.open({ url: newGuest.url }, { sessionId: 'sess_next' })
    await Promise.resolve()
    const browserId = latestBrowserId(harness.snapshots)
    await harness.host.attach({ browserId, webContentsId: 32 })
    await expect(opening).resolves.toMatchObject({
      status: 'applied', page: { browserId, url: newGuest.url, sessionId: 'sess_next' }
    })
  })

  it('page-favicon-updated 投影 URL；主 frame 致命错误进 loadError，子资源与中止忽略', async () => {
    const guest = new FakeGuest({ id: 41, url: 'https://example.com/app' })
    const harness = createHarness(new Map([[41, guest]]))
    const browserId = await openReady(harness, 41, 'https://example.com/app')

    guest.emit('page-favicon-updated', {}, ['https://example.com/favicon.ico'])
    expect(latestPage(harness.snapshots, browserId)?.faviconUrl).toBe('https://example.com/favicon.ico')

    guest.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://missing.test/img.png', false)
    expect(latestPage(harness.snapshots, browserId)?.loadError).toBeNull()

    guest.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://example.com/app', true)
    expect(latestPage(harness.snapshots, browserId)?.loadError).toBeNull()

    guest.emit('did-fail-load', {}, -201, 'ERR_CERT_DATE_INVALID', 'https://bad-cert.test/', true)
    expect(latestPage(harness.snapshots, browserId)).toMatchObject({
      url: 'https://bad-cert.test/',
      loading: false,
      loadError: {
        errorCode: -201,
        message: 'ERR_CERT_DATE_INVALID',
        url: 'https://bad-cert.test/',
        isCertificateError: true
      }
    })

    guest.emit('did-start-loading')
    expect(latestPage(harness.snapshots, browserId)?.loadError).toBeNull()
    expect(latestPage(harness.snapshots, browserId)?.loading).toBe(true)
  })

  it('第三页打开被拒绝并提示最多两个页面', async () => {
    const harness = createHarness(new Map([
      [51, new FakeGuest({ id: 51 })],
      [52, new FakeGuest({ id: 52 })]
    ]))
    await openReady(harness, 51, 'https://example.com/one')
    const second = harness.host.open({ url: 'https://example.com/two' }, { sessionId: 'sess_1' })
    await Promise.resolve()
    const id2 = harness.snapshots.at(-1)?.pages.find((page) => page.url.includes('/two'))?.browserId
    expect(id2).toBeTruthy()
    await harness.host.attach({ browserId: id2!, webContentsId: 52 })
    await second
    await expect(harness.host.open({ url: 'https://example.com/three' }, { sessionId: 'sess_1' })).resolves.toMatchObject({
      status: 'not_applied',
      code: 'resource_limit',
      detail: '最多同时两个页面'
    })
  })

  it('未装配控制端口时观察返回未装配，而不是抛错', async () => {
    const harness = createHarness(new Map([[3, new FakeGuest({ id: 3 })]]))
    const browserId = await openReady(harness, 3)
    await expect(harness.host.observe({ browserId }, { sessionId: 'sess_1' })).resolves.toMatchObject({
      status: 'not_applied',
      code: 'unsupported'
    })
  })

  it('观察进行中被接管后，迟到结果不会记成已应用', async () => {
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let markEntered = (): void => {}
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const control: BrowserPageControl = {
      observe: async (_guest, fence) => {
        markEntered()
        await gate
        const current = fence.stillCurrent()
        if (!current.ok) return { status: 'not_applied', code: current.code, detail: '过期' }
        return {
          status: 'applied',
          read: {
            snapshot: {
              url: 'https://example.com/app',
              title: 'late',
              truncated: false,
              viewport: {
                width: 800,
                height: 600,
                device: 'desktop',
                deviceScaleFactor: 1,
                simulated: false,
                displayScale: null
              },
              dom: '- heading "late"',
              elements: [],
              limits: []
            },
            refs: {}
          }
        }
      },
      act: async () => ({ status: 'not_applied', code: 'unavailable', detail: '无' }),
      capture: async () => ({ status: 'not_applied', code: 'unavailable', detail: '无' }),
      load: async () => ({ status: 'applied' }),
      bindRefs: () => {},
      release: () => {}
    }
    const harness = createHarness(new Map([[4, new FakeGuest({ id: 4 })]]), control)
    const browserId = await openReady(harness, 4)
    const pending = harness.host.observe({ browserId }, { sessionId: 'sess_1' })
    await entered
    await harness.host.claim({ browserId }, { sessionId: 'sess_1' })
    release()
    await expect(pending).resolves.toMatchObject({ status: 'not_applied', code: 'taken_over' })
  })

  it('动作进行中被接管后，已发出的结果不会写回当前页', async () => {
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let markEntered = (): void => {}
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const harness = createHarness(new Map([[12, new FakeGuest({ id: 12 })]]), {
      ...immediateControl(),
      act: async (_guest, fence) => {
        markEntered()
        await gate
        const current = fence.stillCurrent()
        if (!current.ok) return { status: 'not_applied', code: current.code, detail: '过期' }
        return { status: 'applied', summary: 'clicked' }
      }
    })
    const browserId = await openReady(harness, 12)
    const observed = await harness.host.observe({ browserId }, agentContext())
    expect(observed.status).toBe('applied')
    if (observed.status !== 'applied') return
    const pending = harness.host.act(
      { observation: observed.observation, action: { kind: 'click', ref: 'e1' } },
      agentContext()
    )
    await entered
    await harness.host.claim({ browserId }, { sessionId: 'sess_1' })
    release()
    await expect(pending).resolves.toMatchObject({
      status: 'not_applied',
      code: 'taken_over'
    })
  })

  it('待执行超过四个时，后续代理命令返回 busy', async () => {
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let markEntered = (): void => {}
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const harness = createHarness(new Map([[8, new FakeGuest({ id: 8 })]]), gatedControl(gate, markEntered))
    const browserId = await openReady(harness, 8)
    const ctx = agentContext()
    const first = harness.host.observe({ browserId }, ctx)
    await entered
    const queued = [0, 1, 2, 3].map(() => harness.host.observe({ browserId }, ctx))
    await expect(harness.host.observe({ browserId }, ctx)).resolves.toMatchObject({
      status: 'not_applied',
      code: 'busy'
    })
    release()
    await expect(first).resolves.toMatchObject({ status: 'applied' })
    await Promise.all(queued)
  })

  it('取消会拒绝待执行，并让进行中的观察以 cancelled 结束', async () => {
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let markEntered = (): void => {}
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const harness = createHarness(new Map([[9, new FakeGuest({ id: 9 })]]), gatedControl(gate, markEntered))
    const browserId = await openReady(harness, 9)
    const ctx = agentContext()
    const inFlight = harness.host.observe({ browserId }, ctx)
    await entered
    const pending = harness.host.observe({ browserId }, ctx)
    harness.host.cancelRun('run_1')
    await expect(pending).resolves.toMatchObject({ status: 'not_applied', code: 'cancelled' })
    release()
    await expect(inFlight).resolves.toMatchObject({ status: 'not_applied', code: 'cancelled' })
    expect(latestPage(harness.snapshots, browserId)?.lifecycle).toBe('ready')
  })

  it('关闭进行中的观察会结束命令且页面关掉', async () => {
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let markEntered = (): void => {}
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const guest = new FakeGuest({ id: 12 })
    const harness = createHarness(new Map([[12, guest]]), gatedControl(gate, markEntered))
    const browserId = await openReady(harness, 12)
    const inFlight = harness.host.observe({ browserId }, agentContext())
    await entered
    const closing = harness.host.close({ browserId }, { sessionId: 'sess_1' })
    release()
    const observed = await inFlight
    expect(observed.status).toBe('not_applied')
    if (observed.status === 'not_applied') {
      expect(['page_closed', 'cancelled']).toContain(observed.code)
    }
    harness.clock.flush(1000)
    guest.destroy()
    await expect(closing).resolves.toEqual({ status: 'applied', browserId })
  })

  it('用户导航会提升 generation 并接管；代理不能隐式夺回', async () => {
    const harness = createHarness(new Map([[10, new FakeGuest({ id: 10 })]]))
    const browserId = await openReady(harness, 10)
    expect(harness.host.inspectBinding(browserId)?.generation).toBe(1)
    await harness.host.navigate({ browserId, action: { kind: 'reload' } }, { sessionId: 'sess_1' })
    expect(harness.host.inspectBinding(browserId)?.generation).toBe(2)
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({ holder: 'user' })

    await expect(harness.host.navigate(
      { browserId, action: { kind: 'reload' } },
      agentContext()
    )).resolves.toMatchObject({ status: 'not_applied', code: 'taken_over' })

    // 用户交还后代理才能取得租约；交还也提升世代
    await harness.host.release({ browserId }, { sessionId: 'sess_1' })
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({ holder: 'none' })
    await harness.host.navigate({ browserId, action: { kind: 'reload' } }, agentContext())
    expect(harness.host.inspectBinding(browserId)?.generation).toBe(3)
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({
      holder: 'agent',
      runId: 'run_1'
    })
  })

  it('代理打开页面等首个文档提交后才回报，回报的是真实地址与标题', async () => {
    const guest = new FakeGuest({ id: 30, url: 'about:blank' })
    guest.loading = true
    const harness = createHarness(new Map([[30, guest]]))
    let settled = false
    const opening = harness.host.open({ url: 'https://example.com/app' }, agentContext())
    void opening.then(() => {
      settled = true
    })
    await Promise.resolve()
    const browserId = latestBrowserId(harness.snapshots)
    await harness.host.attach({ browserId, webContentsId: 30 })
    harness.clock.flush(50)
    await Promise.resolve()
    expect(settled).toBe(false)

    guest.url = 'https://example.com/app'
    guest.title = 'App'
    guest.loading = false
    guest.emit('did-stop-loading')
    harness.clock.flush(50)
    await expect(opening).resolves.toMatchObject({
      status: 'applied',
      page: { url: 'https://example.com/app', title: 'App', loading: false }
    })
  })

  it('代理后退：没有历史时如实失败；有历史时等新文档提交后回报新地址', async () => {
    const guest = new FakeGuest({ id: 31, url: 'https://example.com/next' })
    const harness = createHarness(new Map([[31, guest]]))
    const browserId = await openReady(harness, 31)

    await expect(harness.host.navigate({ browserId, action: { kind: 'back' } }, agentContext()))
      .resolves.toMatchObject({ status: 'not_applied', code: 'navigation_failed' })

    guest.backTarget = 'https://example.com/app'
    const epochBefore = latestPage(harness.snapshots, browserId)?.documentEpoch ?? 0
    const back = await harness.host.navigate({ browserId, action: { kind: 'back' } }, agentContext())
    expect(back).toMatchObject({ status: 'applied', page: { url: 'https://example.com/app' } })
    if (back.status === 'applied') expect(back.page.documentEpoch).toBeGreaterThan(epochBefore)
  })

  it('用户接管后 AI 重新观察也拿不到写资格；交还后重新观察可继续', async () => {
    const harness = createHarness(new Map([[24, new FakeGuest({ id: 24 })]]), {
      ...immediateControl(),
      act: async () => ({ status: 'applied', summary: 'clicked' })
    })
    const browserId = await openReady(harness, 24)
    const observed = await harness.host.observe({ browserId }, agentContext())
    expect(observed.status).toBe('applied')
    if (observed.status !== 'applied') return

    await harness.host.claim({ browserId }, { sessionId: 'sess_1' })
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({ holder: 'user' })

    // 接管期间观察保持只读：可用，但不取得控制权
    const reObserved = await harness.host.observe({ browserId }, agentContext())
    expect(reObserved.status).toBe('applied')
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({ holder: 'user' })
    if (reObserved.status !== 'applied') return
    await expect(harness.host.act(
      { observation: reObserved.observation, action: { kind: 'click', ref: 'e1' } },
      agentContext()
    )).resolves.toMatchObject({ status: 'not_applied', code: 'taken_over' })
    await expect(harness.host.navigate(
      { browserId, action: { kind: 'reload' } },
      agentContext()
    )).resolves.toMatchObject({ status: 'not_applied', code: 'taken_over' })
    await expect(harness.host.close({ browserId }, agentContext()))
      .resolves.toMatchObject({ status: 'not_applied', code: 'taken_over' })

    // 用户自己关闭不受影响
    // （关闭路径由既有用例覆盖，这里验证交还链路）
    await harness.host.release({ browserId }, { sessionId: 'sess_1' })
    // 交还后旧观察失效，必须重新观察
    await expect(harness.host.act(
      { observation: reObserved.observation, action: { kind: 'click', ref: 'e1' } },
      agentContext()
    )).resolves.toMatchObject({ status: 'not_applied', code: 'taken_over' })
    const fresh = await harness.host.observe({ browserId }, agentContext())
    expect(fresh.status).toBe('applied')
    if (fresh.status !== 'applied') return
    await expect(harness.host.act(
      { observation: fresh.observation, action: { kind: 'click', ref: 'e1' } },
      agentContext()
    )).resolves.toMatchObject({ status: 'applied' })
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({
      holder: 'agent',
      runId: 'run_1'
    })
  })

  it('等待打开确认期间取消运行或离开会话，不再创建页面', async () => {
    const openGated = (): { grants: PreviewGrantStore; release: () => void } => {
      let release = (): void => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      return {
        grants: {
          confirm: async () => {
            await gate
            return { ok: true as const, restricted: false as const }
          },
          activate: () => {},
          release: () => {},
          grantedOrigins: () => [],
          inspect: () => []
        },
        release
      }
    }

    // 取消运行
    const cancelledGate = openGated()
    const harnessA = createHarness(new Map(), undefined, { previewGrants: cancelledGate.grants })
    const openingA = harnessA.host.open({ url: 'https://example.com' }, agentContext())
    await Promise.resolve()
    harnessA.host.cancelRun('run_1')
    cancelledGate.release()
    await expect(openingA).resolves.toMatchObject({ status: 'not_applied', code: 'cancelled' })
    expect(harnessA.host.livePageCount()).toBe(0)

    // 离开会话
    const sessionGate = openGated()
    const harnessB = createHarness(new Map(), undefined, { previewGrants: sessionGate.grants })
    const openingB = harnessB.host.open({ url: 'https://example.com' }, agentContext())
    await Promise.resolve()
    harnessB.host.revokeSession('sess_1')
    sessionGate.release()
    await expect(openingB).resolves.toMatchObject({ status: 'not_applied', code: 'taken_over' })
    expect(harnessB.host.livePageCount()).toBe(0)
  })

  it('等待打开确认期间工作区失效或命令取消，提交前拒绝', async () => {
    let gateRelease = (): void => {}
    const gate = new Promise<void>((resolve) => {
      gateRelease = resolve
    })
    let workspaceBound = true
    const grants: PreviewGrantStore = {
      confirm: async () => {
        await gate
        return { ok: true as const, restricted: false as const }
      },
      activate: () => {},
      release: () => {},
      grantedOrigins: () => [],
      inspect: () => []
    }
    const guests = new Map<number, FakeGuest>([[71, new FakeGuest({ id: 71 })]])
    const host = createBrowserSessionHost({
      resolveWorkspaceKey: (sessionId) => (sessionId.startsWith('sess') && workspaceBound ? 'ws_a' : null),
      lookupGuest: (id) => guests.get(id),
      isGuestOfPartition: () => false,
      previewGrants: grants
    })
    const opening = host.open({ url: 'https://example.com' }, { sessionId: 'sess_1' })
    await Promise.resolve()
    workspaceBound = false
    gateRelease()
    await expect(opening).resolves.toMatchObject({ status: 'not_applied', code: 'not_owner' })
    expect(host.livePageCount()).toBe(0)

    // 命令自身的取消信号在提交前同样生效
    let gateRelease2 = (): void => {}
    const gate2 = new Promise<void>((resolve) => {
      gateRelease2 = resolve
    })
    const abort = new AbortController()
    abort.abort()
    const grants2: PreviewGrantStore = {
      confirm: async () => {
        await gate2
        return { ok: true as const, restricted: false as const }
      },
      activate: () => {},
      release: () => {},
      grantedOrigins: () => [],
      inspect: () => []
    }
    workspaceBound = true
    const host2 = createBrowserSessionHost({
      resolveWorkspaceKey: () => 'ws_a',
      lookupGuest: (id) => guests.get(id),
      isGuestOfPartition: () => false,
      previewGrants: grants2
    })
    const opening2 = host2.open(
      { url: 'https://example.com' },
      { sessionId: 'sess_1', abortSignal: abort.signal }
    )
    await Promise.resolve()
    gateRelease2()
    await expect(opening2).resolves.toMatchObject({ status: 'not_applied', code: 'cancelled' })
    expect(host2.livePageCount()).toBe(0)
  })

  it('导航等待域名确认期间被接管，复核后不再执行导航', async () => {
    let gateRelease = (): void => {}
    const gate = new Promise<void>((resolve) => {
      gateRelease = resolve
    })
    let markEntered = (): void => {}
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const loadedUrls: string[] = []
    const grants: PreviewGrantStore = {
      confirm: async (input) => {
        if (input.url === 'https://example.com/app') return { ok: true as const, restricted: false as const }
        markEntered()
        await gate
        return { ok: true as const, restricted: false as const }
      },
      activate: () => {},
      release: () => {},
      grantedOrigins: () => [],
      inspect: () => []
    }
    const harness = createHarness(
      new Map([[72, new FakeGuest({ id: 72 })]]),
      {
        ...immediateControl(),
        load: async (_guest, fence, url) => {
          loadedUrls.push(url)
          const current = fence.stillCurrent()
          if (!current.ok) return { status: 'not_applied', code: current.code, detail: '过期' }
          return { status: 'applied' }
        }
      },
      { previewGrants: grants }
    )
    const browserId = await openReady(harness, 72)
    const navigating = harness.host.navigate(
      { browserId, action: { kind: 'url', url: 'https://target.test/page' } },
      agentContext()
    )
    await entered
    await harness.host.claim({ browserId }, { sessionId: 'sess_1' })
    gateRelease()
    await expect(navigating).resolves.toMatchObject({ status: 'not_applied', code: 'taken_over' })
    expect(loadedUrls).toEqual([])
    expect(latestPage(harness.snapshots, browserId)?.loading).toBe(false)
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({ holder: 'user' })
  })

  it('人工打开的页面从无人控制开始，AI 观察即可取得', async () => {
    const harness = createHarness(new Map([[25, new FakeGuest({ id: 25 })]]), immediateControl())
    const opening = harness.host.open({ url: 'https://example.com' }, { sessionId: 'sess_1' })
    await Promise.resolve()
    const browserId = latestBrowserId(harness.snapshots)
    await harness.host.attach({ browserId, webContentsId: 25 })
    await opening
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({ holder: 'none' })
    const observed = await harness.host.observe({ browserId }, agentContext())
    expect(observed.status).toBe('applied')
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({
      holder: 'agent',
      runId: 'run_1'
    })
  })

  it('列表只返回所属会话的页面；全局广播与名额仍覆盖全部页面', async () => {
    const guests = new Map<number, FakeGuest>([
      [61, new FakeGuest({ id: 61, url: 'https://a.test/one' })],
      [62, new FakeGuest({ id: 62, url: 'https://b.test/two' })]
    ])
    const harness = createHarness(guests)
    const pageA = await openReady(harness, 61, 'https://a.test/one')
    const openingB = harness.host.open({ url: 'https://b.test/two' }, { sessionId: 'sess_2' })
    await Promise.resolve()
    const pageB = harness.snapshots.at(-1)?.pages.find((page) => page.url.includes('/two'))?.browserId
    expect(pageB).toBeTruthy()
    await harness.host.attach({ browserId: pageB!, webContentsId: 62 })
    await openingB

    const listed = await harness.host.listPages({ sessionId: 'sess_1' }, { sessionId: 'sess_1' })
    expect(listed.status).toBe('applied')
    if (listed.status !== 'applied') return
    expect(listed.snapshot.pages).toHaveLength(1)
    expect(listed.snapshot.pages[0]?.browserId).toBe(pageA)
    expect(listed.snapshot.pages[0]?.url).toBe('https://a.test/one')
    expect(listed.snapshot.activeBrowserId).toBe(pageA)
    expect(listed.snapshot.maxLivePages).toBe(2)

    await expect(harness.host.listPages({ sessionId: 'sess_2' }, { sessionId: 'sess_1' }))
      .resolves.toMatchObject({ status: 'not_applied', code: 'not_owner' })

    expect(harness.snapshots.at(-1)?.pages).toHaveLength(2)
    expect(harness.mounts.at(-1)?.guests).toHaveLength(2)
    expect(harness.host.livePageCount()).toBe(2)
  })

  it('轮次结束释放租约但页面保留；会话切换撤销控制', async () => {
    const harness = createHarness(new Map([[11, new FakeGuest({ id: 11 })]]), immediateControl())
    const browserId = await openReady(harness, 11)
    await harness.host.observe({ browserId }, agentContext())
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({
      holder: 'agent',
      runId: 'run_1'
    })
    harness.host.releaseAgent('run_1')
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({ holder: 'none' })
    expect(latestLifecycle(harness.snapshots, browserId)).toBe('ready')

    const generation = harness.host.inspectBinding(browserId)?.generation
    harness.host.revokeSession('sess_1')
    expect(harness.host.inspectBinding(browserId)?.generation).toBe((generation ?? 0) + 1)
    expect(latestPage(harness.snapshots, browserId)?.control).toEqual({ holder: 'none' })
    expect(latestLifecycle(harness.snapshots, browserId)).toBe('ready')
  })

  it('云元数据地址不能打开，也不会占用页面名额', async () => {
    const harness = createHarness(new Map())
    const opened = await harness.host.open(
      { url: 'http://169.254.169.254/latest/meta-data' },
      { sessionId: 'sess_1' }
    )
    expect(opened).toMatchObject({ status: 'not_applied', code: 'invalid_request' })
    expect(harness.host.livePageCount()).toBe(0)
  })

  it('观察结果带上显示器缩放', async () => {
    const harness = createHarness(
      new Map([[21, new FakeGuest({ id: 21 })]]),
      immediateControl(),
      { readDisplayScale: () => 1.5 }
    )
    const browserId = await openReady(harness, 21)
    const observed = await harness.host.observe({ browserId }, { sessionId: 'sess_1' })
    expect(observed.status).toBe('applied')
    if (observed.status !== 'applied') return
    expect(observed.snapshot.viewport).toMatchObject({
      width: 800,
      height: 600,
      deviceScaleFactor: 1,
      simulated: false,
      displayScale: 1.5
    })
  })

  it('接管后旧的视口恢复不会再写到页面上', async () => {
    const applied: string[] = []
    const harness = createHarness(new Map([[22, new FakeGuest({ id: 22 })]]), {
      ...immediateControl(),
      act: async (_guest, fence, action) => {
        const current = fence.stillCurrent()
        if (!current.ok) return { status: 'not_applied', code: current.code, detail: '过期' }
        if (action.kind === 'viewport') applied.push(`${action.width}x${action.height}`)
        return { status: 'applied', summary: 'viewport' }
      }
    })
    const browserId = await openReady(harness, 22)
    const observed = await harness.host.observe({ browserId }, agentContext())
    expect(observed.status).toBe('applied')
    if (observed.status !== 'applied') return
    const set = await harness.host.act(
      {
        observation: observed.observation,
        action: { kind: 'viewport', width: 390, height: 844, device: 'mobile' }
      },
      agentContext()
    )
    expect(set.status).toBe('applied')
    await harness.host.claim({ browserId }, { sessionId: 'sess_1' })
    const restore = await harness.host.act(
      {
        observation: observed.observation,
        action: { kind: 'viewport', width: 1280, height: 800, device: 'desktop' }
      },
      agentContext()
    )
    expect(restore).toMatchObject({ status: 'not_applied', code: 'taken_over' })
    expect(applied).toEqual(['390x844'])
  })

  it('进行中的视口恢复被接管后，页面仍停在已验收的尺寸', async () => {
    let browserId = ''
    const harness = createHarness(new Map([[23, new FakeGuest({ id: 23 })]]), {
      ...immediateControl(),
      act: async (_guest, fence, action) => {
        if (action.kind === 'viewport' && action.width === 1280) {
          await harness.host.claim({ browserId }, { sessionId: 'sess_1' })
          const current = fence.stillCurrent()
          if (!current.ok) return { status: 'not_applied', code: current.code, detail: '过期' }
        }
        return { status: 'applied', summary: 'viewport' }
      }
    })
    browserId = await openReady(harness, 23)
    const observed = await harness.host.observe({ browserId }, agentContext())
    expect(observed.status).toBe('applied')
    if (observed.status !== 'applied') return
    const set = await harness.host.act(
      {
        observation: observed.observation,
        action: { kind: 'viewport', width: 390, height: 844, device: 'mobile' }
      },
      agentContext()
    )
    expect(set.status).toBe('applied')
    const restore = await harness.host.act(
      {
        observation: observed.observation,
        action: { kind: 'viewport', width: 1280, height: 800, device: 'desktop' }
      },
      agentContext()
    )
    expect(restore).toMatchObject({ status: 'not_applied', code: 'taken_over' })
    expect(harness.mounts.at(-1)?.guests[0]).toMatchObject({
      layoutWidth: 390,
      layoutHeight: 844
    })
  })

  it('关掉预览页不会终止已绑定的开发服务器', async () => {
    const registry = new ProcessRegistry({ terminateTimeoutMs: 20 })
    let kills = 0
    const child = {
      exitCode: null as number | null,
      signalCode: null as string | null,
      once() {}
    }
    const handle = registry.register({
      owner: { sessionId: 'sess_1', runId: 'run_1' },
      source: 'main-run',
      command: 'vite http://127.0.0.1:5173',
      workdir: 'D:/workspace',
      destructive: false,
      seedOutput: '',
      killTree: async () => {
        kills += 1
      },
      writeStdin: async () => {},
      child,
      checkpointBaseline: null
    })
    const grants = createPreviewGrantStore({
      findRunning: (sessionId, origin) => findOwnedPreviewRef(registry.listRunning(sessionId), origin)
    })
    const guest = new FakeGuest({ id: 23, url: 'http://127.0.0.1:5173/' })
    const harness = createHarness(new Map([[23, guest]]), undefined, { previewGrants: grants })
    const browserId = await openReady(harness, 23, 'http://127.0.0.1:5173/')
    expect(grants.inspect()).toEqual([
      expect.objectContaining({
        origin: 'http://127.0.0.1:5173',
        sessionId: 'sess_1',
        workspaceKey: 'ws_a',
        processRef: handle.ref
      })
    ])
    const closing = harness.host.close({ browserId }, { sessionId: 'sess_1' })
    await Promise.resolve()
    harness.clock.flush(1000)
    await Promise.resolve()
    guest.destroy()
    await expect(closing).resolves.toMatchObject({ status: 'applied' })
    expect(kills).toBe(0)
    expect(registry.describe(handle.ref, 'sess_1').state).toBe('running')
  })

  it('本地授权只属于成功创建的页面；页数上限失败不授权，关闭即撤销', async () => {
    const grants = createPreviewGrantStore({ findRunning: () => null })
    const localGuest = new FakeGuest({ id: 81, url: 'http://127.0.0.1:5173/' })
    const publicGuest = new FakeGuest({ id: 82, url: 'https://example.com/' })
    const harness = createHarness(new Map([[81, localGuest], [82, publicGuest]]), undefined, {
      previewGrants: grants
    })
    const localId = await openReady(harness, 81, 'http://127.0.0.1:5173/')
    const openingPublic = harness.host.open({ url: 'https://example.com/' }, { sessionId: 'sess_1' })
    await Promise.resolve()
    const publicId = harness.snapshots.at(-1)?.pages.at(-1)?.browserId
    expect(publicId).toBeDefined()
    await expect(harness.host.attach({
      browserId: publicId!, webContentsId: 82
    })).resolves.toMatchObject({ status: 'applied' })
    await expect(openingPublic).resolves.toMatchObject({ status: 'applied' })

    expect(harness.host.grantsForGuest(81)).toEqual(['http://127.0.0.1:5173'])
    expect(harness.host.grantsForGuest(82)).toEqual([])
    await expect(harness.host.navigate({
      browserId: localId, action: { kind: 'url', url: 'https://example.com/' }
    }, { sessionId: 'sess_1' })).resolves.toMatchObject({ status: 'applied' })
    localGuest.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'http://127.0.0.1:5173/probe', true)
    expect(harness.host.grantsForGuest(81)).toEqual([])
    await expect(harness.host.open({ url: 'http://127.0.0.1:5174/' }, { sessionId: 'sess_1' }))
      .resolves.toMatchObject({ status: 'not_applied', code: 'resource_limit' })
    expect(grants.inspect()).toEqual([
      expect.objectContaining({ origin: 'http://127.0.0.1:5173' })
    ])

    const closing = harness.host.close({ browserId: localId }, { sessionId: 'sess_1' })
    await Promise.resolve()
    harness.clock.flush(1000)
    await Promise.resolve()
    localGuest.destroy()
    await expect(closing).resolves.toMatchObject({ status: 'applied' })
    expect(grants.inspect()).toEqual([])
  })

  it('初次挂载仍在空白页时保留待加载的本机授权', async () => {
    const grants = createPreviewGrantStore({ findRunning: () => null })
    const guest = new FakeGuest({ id: 83, url: 'about:blank' })
    const harness = createHarness(new Map([[83, guest]]), undefined, { previewGrants: grants })
    const opening = harness.host.open({ url: 'http://127.0.0.1:5173/' }, { sessionId: 'sess_1' })
    await Promise.resolve()
    const browserId = latestBrowserId(harness.snapshots)
    await expect(harness.host.attach({
      browserId, webContentsId: 83
    })).resolves.toMatchObject({ status: 'applied' })
    await expect(opening).resolves.toMatchObject({ status: 'applied' })
    expect(harness.host.grantsForGuest(83)).toEqual(['http://127.0.0.1:5173'])
  })

  it('关闭未确认时也撤销本机授权', async () => {
    const grants = createPreviewGrantStore({ findRunning: () => null })
    const guest = new FakeGuest({
      id: 84,
      url: 'http://127.0.0.1:5173/',
      debuggerAttached: true,
      detachImpl: () => {}
    })
    const harness = createHarness(new Map([[84, guest]]), undefined, { previewGrants: grants })
    const browserId = await openReady(harness, 84, 'http://127.0.0.1:5173/')
    expect(grants.inspect()).toHaveLength(1)
    const closing = harness.host.close({ browserId }, { sessionId: 'sess_1' })
    await Promise.resolve()
    await Promise.resolve()
    harness.clock.flush(1000)
    await expect(closing)
      .resolves.toMatchObject({ status: 'outcome_unknown' })
    expect(grants.inspect()).toEqual([])
    expect(harness.host.grantsForGuest(84)).toEqual([])
  })

  it('域名确认期间取消打开请求不会留下本地授权', async () => {
    let finishLookup = (_addresses: readonly string[]): void => {}
    const lookup = new Promise<readonly string[]>((resolve) => { finishLookup = resolve })
    const grants = createPreviewGrantStore(
      { findRunning: () => null },
      { resolveHost: () => lookup }
    )
    const harness = createHarness(new Map(), undefined, { previewGrants: grants })
    const opening = harness.host.open({ url: 'http://preview.test:5173/' }, agentContext())
    harness.host.cancelRun('run_1')
    finishLookup(['127.0.0.1'])
    await expect(opening).resolves.toMatchObject({ status: 'not_applied', code: 'cancelled' })
    expect(grants.inspect()).toEqual([])
    expect(harness.host.livePageCount()).toBe(0)
  })
})


function latestOpeningBrowserId(harness: ReturnType<typeof createHarness>): string {
  const pages = harness.snapshots.at(-1)?.pages ?? []
  const page = [...pages].reverse().find((item) => item.lifecycle === 'opening') ?? pages.at(-1)
  if (!page) throw new Error('没有待挂载页面')
  return page.browserId
}

describe('BrowserSessionHost 用户作用域页面', () => {
  it('无会话可打开用户页：跳过工作区与域名确认，生而为用户持有', async () => {
    const guest = new FakeGuest({ id: 51, url: '' })
    guest.loading = true
    // 域名确认一律拒绝的 store 也拦不住用户手输
    const denying: PreviewGrantStore = {
      confirm: async () => ({ ok: false, code: 'invalid_request', detail: '拒绝一切' }),
      activate: () => {},
      release: () => {},
      grantedOrigins: () => [],
      inspect: () => []
    }
    const harness = createHarness(new Map([[51, guest]]), undefined, {
      previewGrants: denying,
      guestPartitions: new Map([[51, 'persist:nova-browser-user']])
    })
    const opening = harness.host.open({ url: 'https://example.com/private-lan' }, { sessionId: null })
    await Promise.resolve()
    const browserId = latestOpeningBrowserId(harness)
    const attached = await harness.host.attach({ browserId, webContentsId: 51 })
    expect(attached.status).toBe('applied')
    const opened = await opening
    expect(opened).toMatchObject({
      status: 'applied',
      page: { browserId, sessionId: null, control: { holder: 'user' } }
    })
    const mount = harness.mounts.at(-1)!.guests[0]!
    expect(mount.partition).toBe('persist:nova-browser-user')
    expect(mount.sessionId).toBeNull()
  })

  it('用户页配错 partition 时拒绝绑定', async () => {
    const guest = new FakeGuest({ id: 52, url: '' })
    const harness = createHarness(new Map([[52, guest]]), undefined, {
      guestPartitions: new Map([[52, 'persist:nova-browser-slot-0']])
    })
    const opening = harness.host.open({ url: 'https://example.com' }, { sessionId: null })
    await Promise.resolve()
    const browserId = latestOpeningBrowserId(harness)
    const rejected = await harness.host.attach({ browserId, webContentsId: 52 })
    expect(rejected).toMatchObject({ status: 'not_applied', code: 'unavailable' })
    expect(harness.host.inspectBinding(browserId)?.webContentsId).toBeNull()
    void opening
  })

  it('AI 会话快照看不到用户页', async () => {
    const guest = new FakeGuest({ id: 53, url: '' })
    guest.loading = true
    const harness = createHarness(new Map([[53, guest]]))
    await openReady(harness, 53)
    // 全量快照含用户页（界面用），AI 会话快照只含会话页
    const userOpening = harness.host.open({ url: 'https://example.net' }, { sessionId: null })
    await Promise.resolve()
    const userBrowserId = latestOpeningBrowserId(harness)
    void userBrowserId
    const full = await harness.host.listPages({ sessionId: null }, { sessionId: null })
    expect(full.status).toBe('applied')
    if (full.status !== 'applied') return
    expect(full.snapshot.pages.some((page) => page.sessionId === null)).toBe(true)
    const sessionList = await harness.host.listPages({ sessionId: 'sess_1' }, { sessionId: 'sess_1' })
    expect(sessionList.status).toBe('applied')
    if (sessionList.status !== 'applied') return
    expect(sessionList.snapshot.pages.some((page) => page.sessionId === null)).toBe(false)
    void userOpening
  })

  it('用户页上限独立于 AI 页；到 4 个后拒绝并提示用户上限', async () => {
    const guests = new Map<number, FakeGuest>()
    const partitions = new Map<number, string>()
    for (let i = 0; i < 5; i++) {
      const guest = new FakeGuest({ id: 60 + i, url: '' })
      guests.set(60 + i, guest)
      partitions.set(60 + i, 'persist:nova-browser-user')
    }
    const harness = createHarness(guests, undefined, { guestPartitions: partitions })
    for (let i = 0; i < 4; i++) {
      const opening = harness.host.open({ url: 'https://example.com/tab' + i }, { sessionId: null })
      await Promise.resolve()
      const browserId = latestOpeningBrowserId(harness)
      await harness.host.attach({ browserId, webContentsId: 60 + i })
      expect(await opening).toMatchObject({ status: 'applied' })
    }
    const overflow = await harness.host.open({ url: 'https://example.com/tab5' }, { sessionId: null })
    expect(overflow).toMatchObject({
      status: 'not_applied',
      code: 'resource_limit',
      detail: '最多同时打开四个页面'
    })
  })

  it('加载一直不结束但文档已提交：observe 降级观测而不是超时', async () => {
    const guest = new FakeGuest({ id: 95, url: 'https://example.com/stream' })
    guest.loading = true
    const harness = createHarness(new Map([[95, guest]]), immediateControl())
    const browserId = await openReady(harness, 95, 'https://example.com/stream')
    const observing = harness.host.observe({ browserId }, { sessionId: 'sess_1' })
    let settled = false
    void observing.then(() => { settled = true }, () => { settled = true })
    // 加载门控的期限走真实时间，轮询暂停走注入时钟：两者都要推进
    const started = Date.now()
    while (!settled && Date.now() - started < 9_500) {
      harness.clock.flush()
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await expect(observing).resolves.toMatchObject({ status: 'applied' })
  }, 15_000)

  it('删除会话关闭它的 AI 页并归还名额，用户页不受影响', async () => {
    const aiGuest = new FakeGuest({ id: 90, url: 'https://example.com/ai' })
    const userGuest = new FakeGuest({ id: 91, url: 'https://example.com/user' })
    const harness = createHarness(new Map([[90, aiGuest], [91, userGuest]]), undefined, {
      guestPartitions: new Map([[91, 'persist:nova-browser-user']])
    })
    const aiId = await openReady(harness, 90)
    const userOpening = harness.host.open({ url: 'https://example.com/user' }, { sessionId: null })
    await Promise.resolve()
    const userId = latestOpeningBrowserId(harness)
    await harness.host.attach({ browserId: userId, webContentsId: 91 })
    await userOpening
    expect(harness.host.livePageCount()).toBe(2)

    harness.host.disposeSession('sess_1')
    await Promise.resolve()
    await Promise.resolve()
    harness.clock.flush(1000)
    await Promise.resolve()
    aiGuest.destroy()
    for (let i = 0; i < 8; i++) await Promise.resolve()

    expect(harness.host.inspectBinding(aiId)).toBeNull()
    expect(harness.host.livePageCount()).toBe(1)
    expect(harness.host.inspectBinding(userId)?.webContentsId).toBe(91)
  })

  it('revokeSession 不触碰用户页，AI 命令带 authority 不能打开用户页', async () => {
    const guest = new FakeGuest({ id: 70, url: '' })
    guest.loading = true
    const harness = createHarness(new Map([[70, guest]]), undefined, {
      guestPartitions: new Map([[70, 'persist:nova-browser-user']])
    })
    const opening = harness.host.open({ url: 'https://example.com' }, { sessionId: null })
    await Promise.resolve()
    const browserId = latestOpeningBrowserId(harness)
    await harness.host.attach({ browserId, webContentsId: 70 })
    await opening

    harness.host.revokeSession('sess_1')
    expect(harness.host.inspectBinding(browserId)?.webContentsId).toBe(70)
    expect(latestLifecycle(harness.snapshots, browserId)).toBe('ready')

    const aiOpen = await harness.host.open({ url: 'https://example.com' }, {
      sessionId: null,
      authority: { sessionId: 'sess_1', runId: 'run_1', resourceOwnerRunId: 'run_1', toolCallId: 'tc_1' }
    })
    expect(aiOpen).toMatchObject({ status: 'not_applied', code: 'invalid_request' })
  })

  it('用户页导航不走域名确认', async () => {
    const guest = new FakeGuest({ id: 71, url: 'https://example.com' })
    guest.loadURL = async (url) => {
      guest.url = url
      guest.emit('did-navigate')
    }
    const denying: PreviewGrantStore = {
      confirm: async () => ({ ok: false, code: 'invalid_request', detail: '拒绝一切' }),
      activate: () => {},
      release: () => {},
      grantedOrigins: () => [],
      inspect: () => []
    }
    const control = immediateControl()
    control.load = async () => ({ status: 'not_applied', code: 'timeout', detail: '页面没有在时限内就绪' })
    const harness = createHarness(new Map([[71, guest]]), control, {
      previewGrants: denying,
      guestPartitions: new Map([[71, 'persist:nova-browser-user']])
    })
    const opening = harness.host.open({ url: 'https://example.com' }, { sessionId: null })
    await Promise.resolve()
    const browserId = latestOpeningBrowserId(harness)
    await harness.host.attach({ browserId, webContentsId: 71 })
    await opening

    const navigated = await harness.host.navigate(
      { browserId, action: { kind: 'url', url: 'https://internal.local/admin' } },
      { sessionId: null }
    )
    expect(navigated).toMatchObject({ status: 'applied', page: { url: 'https://internal.local/admin' } })

    const closing = harness.host.close({ browserId }, { sessionId: null })
    await Promise.resolve()
    await Promise.resolve()
    harness.clock.flush(1000)
    await Promise.resolve()
    guest.destroy()
    await expect(closing).resolves.toEqual({ status: 'applied', browserId })
  })
})

function latestBrowserId(snapshots: BrowserSurfaceSnapshot[]): string {
  const page = snapshots.at(-1)?.pages[0]
  if (!page) throw new Error('没有页面快照')
  return page.browserId
}

function latestLifecycle(
  snapshots: BrowserSurfaceSnapshot[],
  browserId: string
): string | undefined {
  return latestPage(snapshots, browserId)?.lifecycle
}

function latestPage(
  snapshots: BrowserSurfaceSnapshot[],
  browserId: string
) {
  return snapshots.at(-1)?.pages.find((page) => page.browserId === browserId)
}

function agentContext(runId = 'run_1'): BrowserCommandContext {
  return {
    sessionId: 'sess_1',
    authority: {
      sessionId: 'sess_1',
      runId,
      resourceOwnerRunId: runId,
      toolCallId: 'call_1'
    }
  }
}

function appliedRead() {
  return {
    status: 'applied' as const,
    read: {
      snapshot: {
        url: 'https://example.com/app',
        title: 'ok',
        truncated: false,
        viewport: {
          width: 800,
          height: 600,
          device: 'desktop' as const,
          deviceScaleFactor: 1,
          simulated: false,
          displayScale: null
        },
        dom: '- heading "ok"',
        elements: [],
        limits: []
      },
      refs: {}
    }
  }
}

function immediateControl(): BrowserPageControl {
  return {
    observe: async (_guest, fence) => {
      const current = fence.stillCurrent()
      if (!current.ok) return { status: 'not_applied', code: current.code, detail: '过期' }
      return appliedRead()
    },
    act: async () => ({ status: 'not_applied', code: 'unavailable', detail: '无' }),
    capture: async () => ({ status: 'not_applied', code: 'unavailable', detail: '无' }),
    load: async () => ({ status: 'applied' }),
    bindRefs: () => {},
    release: () => {}
  }
}

function gatedControl(gate: Promise<void>, markEntered: () => void): BrowserPageControl {
  return {
    observe: async (_guest, fence) => {
      markEntered()
      await gate
      const current = fence.stillCurrent()
      if (!current.ok) return { status: 'not_applied', code: current.code, detail: '过期' }
      return appliedRead()
    },
    act: async () => ({ status: 'not_applied', code: 'unavailable', detail: '无' }),
    capture: async () => ({ status: 'not_applied', code: 'unavailable', detail: '无' }),
    load: async () => ({ status: 'applied' }),
    bindRefs: () => {},
    release: () => {}
  }
}
