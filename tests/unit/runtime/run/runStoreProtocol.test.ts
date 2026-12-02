/**
 * RunStore 统一落盘协议：event→fsync→snapshot；尾部重放；非法 runId
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, writeFileSync, appendFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createRunCoordinator, RunCoordinator, RunStore, assertSafeRunId } from '../../../../src/runtime/run'

describe('RunStore 落盘协议与 sequence', () => {
  let tmp: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nova-runstore-'))
  })

  afterEach(() => {
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })

  it('非法 runId 拒绝访问 runsRoot 外部', () => {
    expect(() => assertSafeRunId('../escape')).toThrow()
    expect(() => assertSafeRunId('a/b')).toThrow()
    expect(() => assertSafeRunId('C:\\abs')).toThrow()
    const store = new RunStore({ runsRoot: tmp })
    expect(() => store.loadSnapshot('..')).toThrow()
  })

  it('clearTurnDraft 后重启 sequence 仍单调', () => {
    const coord = createRunCoordinator(tmp)
    const snap = coord.startRun({
      kind: 'agent',
      workspaceId: 'ws',
      sessionId: 's1',
      runId: 'run_seq1'
    })
    coord.markRunning(snap.runId, 'msg1')
    coord.upsertTurnDraft(snap.runId, {
      messageId: 'msg1',
      blocks: [{ type: 'text', content: 'hi' }]
    })
    const beforeClear = coord.getSnapshot(snap.runId)!.sequence
    coord.commitTerminal({ runId: snap.runId, status: 'completed' })
    coord.clearTurnDraft(snap.runId)
    const afterClear = coord.getSnapshot(snap.runId)!.sequence
    expect(afterClear).toBeGreaterThan(beforeClear)

    // 模拟重启：新 coordinator 从磁盘加载
    const coord2 = createRunCoordinator(tmp)
    const reloaded = coord2.getSnapshot('run_seq1')
    expect(reloaded).not.toBeNull()
    expect(reloaded!.sequence).toBe(afterClear)
    expect(reloaded!.turnDraft == null || reloaded!.turnDraft === null).toBe(true)
  })

  it('interrupted → resuming sequence 单调递增，不产生重复', () => {
    const coord = createRunCoordinator(tmp)
    const snap = coord.startRun({
      kind: 'agent',
      workspaceId: 'ws',
      sessionId: 's1',
      runId: 'run_resume1'
    })
    coord.markRunning(snap.runId)
    coord.commitTerminal({ runId: snap.runId, status: 'interrupted', reason: 'test' })
    const seq1 = coord.getSnapshot(snap.runId)!.sequence
    const next = coord.transition(snap.runId, 'resuming', 'user_continue')
    expect(next).not.toBeNull()
    expect(next!.status).toBe('resuming')
    expect(next!.sequence).toBeGreaterThan(seq1)
  })

  it('snapshot 落后 event 时能重放恢复', () => {
    const store = new RunStore({ runsRoot: tmp })
    const runId = 'run_replay1'
    // 先写一条完整事务
    store.commitTransaction(
      {
        runId,
        kind: 'agent',
        workspaceId: 'ws',
        sessionId: 's1',
        messageId: '',
        status: 'running',
        sequence: 1,
        pendingInteractions: [],
        currentAttempt: null,
        progress: null,
        lastHeartbeatAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      'run_started'
    )
    // 再追加一条领先的 event（模拟 snapshot 未写完就崩溃）
    const eventsPath = join(tmp, runId, 'events.jsonl')
    appendFileSync(
      eventsPath,
      JSON.stringify({
        sequence: 2,
        runId,
        type: 'terminal',
        at: Date.now(),
        payload: { status: 'interrupted', reason: 'crash' }
      }) + '\n',
      'utf8'
    )
    // snapshot 仍停在 sequence=1
    const snapPath = join(tmp, runId, 'snapshot.json')
    expect(JSON.parse(readFileSync(snapPath, 'utf8')).sequence).toBe(1)

    const replayed = store.loadSnapshotWithReplay(runId)!
    expect(replayed.sequence).toBe(2)
    expect(replayed.status).toBe('interrupted')
  })

  it('未知版本的投递事件重放失败关闭：不推进序号、不写回快照、保留事件', () => {
    const store = new RunStore({ runsRoot: tmp })
    const runId = 'run_unknown_bindver'
    store.commitTransaction(
      {
        runId,
        kind: 'agent',
        workspaceId: 'ws',
        sessionId: 's1',
        messageId: '',
        status: 'running',
        sequence: 1,
        pendingInteractions: [],
        currentAttempt: null,
        progress: null,
        lastHeartbeatAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      'run_started'
    )
    appendFileSync(
      join(tmp, runId, 'events.jsonl'),
      JSON.stringify({
        sequence: 2,
        runId,
        type: 'delivery_binding',
        at: Date.now(),
        payload: { binding: { version: 999, updatedAt: Date.now() } }
      }) + '\n',
      'utf8'
    )

    // 捕获后忽略并推进 sequence 会永久掩埋该控制事实；必须失败关闭
    expect(() => store.loadSnapshotWithReplay(runId)).toThrow(/unsupported version/)
    // 快照不推进、事件保留：新版本二进制仍可恢复
    expect(JSON.parse(readFileSync(join(tmp, runId, 'snapshot.json'), 'utf8')).sequence).toBe(1)
    const { events } = store.loadEvents(runId)
    expect(events).toHaveLength(2)
    // 启动扫描按单条 run 隔离腐坏记录，不抛错、不把它当作可对账记录
    expect(store.listNonTerminalSnapshots().map(snap => snap.runId)).not.toContain(runId)
    const coordinator = new RunCoordinator({ store })
    coordinator.convergeProtocolTailsOnStartup()
    expect(() => coordinator.updateDeliveryBinding(runId, { invalidatedReason: 'stop' }))
      .toThrow(/unsupported version/)
    expect(() => coordinator.getSnapshot(runId)).toThrow(/unsupported version/)
    expect(JSON.parse(readFileSync(join(tmp, runId, 'snapshot.json'), 'utf8')).sequence).toBe(1)
    expect(store.loadEvents(runId).events).toHaveLength(2)
    coordinator.startRun({ kind: 'agent', runId: 'healthy-run', workspaceId: 'ws', sessionId: 's2' })
    expect(coordinator.updateDeliveryBinding('healthy-run', { paused: true })?.deliveryBinding?.paused)
      .toBe(true)
  })

  it('terminal 事件领先时从 payload 重建 incompleteReason，未知字符串拒绝', () => {
    const store = new RunStore({ runsRoot: tmp })
    const runId = 'run_replay2'
    store.commitTransaction(
      {
        runId,
        kind: 'agent',
        workspaceId: 'ws',
        sessionId: 's1',
        messageId: '',
        status: 'running',
        sequence: 1,
        pendingInteractions: [],
        currentAttempt: null,
        progress: null,
        lastHeartbeatAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      'run_started'
    )
    const eventsPath = join(tmp, runId, 'events.jsonl')
    appendFileSync(
      eventsPath,
      JSON.stringify({
        sequence: 2,
        runId,
        type: 'terminal',
        at: Date.now(),
        payload: {
          status: 'completed',
          incompleteReason: 'max_rounds'
        }
      }) + '\n',
      'utf8'
    )

    const replayed = store.loadSnapshotWithReplay(runId)!
    expect(replayed.status).toBe('completed')
    expect(replayed.incompleteReason).toBe('max_rounds')

    // 未知字符串不得冒充截断原因
    appendFileSync(
      eventsPath,
      JSON.stringify({
        sequence: 3,
        runId,
        type: 'terminal',
        at: Date.now(),
        payload: {
          status: 'completed',
          incompleteReason: 'arbitrary-string'
        }
      }) + '\n',
      'utf8'
    )
    const replayedAgain = store.loadSnapshotWithReplay(runId)!
    expect(replayedAgain.incompleteReason).toBe('max_rounds')
  })

  it('saveSnapshot 直接调用被禁用', () => {
    const store = new RunStore({ runsRoot: tmp })
    expect(() =>
      store.saveSnapshot({
        runId: 'x',
        kind: 'agent',
        workspaceId: 'w',
        sessionId: 's',
        messageId: '',
        status: 'queued',
        sequence: 0,
        pendingInteractions: [],
        currentAttempt: null,
        progress: null,
        lastHeartbeatAt: 0,
        createdAt: 0,
        updatedAt: 0
      })
    ).toThrow(/commitTransaction/)
  })

  it('commandAck 走统一 commit，sequence 递增', () => {
    const coord = createRunCoordinator(tmp)
    const snap = coord.startRun({
      kind: 'agent',
      workspaceId: 'ws',
      sessionId: 's1',
      runId: 'run_ack1'
    })
    const seq0 = coord.getSnapshot(snap.runId)!.sequence
    coord.rememberCommandAck(snap.runId, {
      commandId: 'cmd1',
      interactionId: 'i1',
      at: Date.now(),
      ok: true
    })
    const after = coord.getSnapshot(snap.runId)!
    expect(after.sequence).toBeGreaterThan(seq0)
    expect(after.commandAcks?.some(a => a.commandId === 'cmd1')).toBe(true)
  })

  it('批量事务一次写入多行事件并只写一次快照，重放形状不变', () => {
    const store = new RunStore({ runsRoot: tmp })
    const base = {
      runId: 'run_batch1',
      kind: 'agent' as const,
      workspaceId: 'ws',
      sessionId: 's1',
      messageId: '',
      status: 'running' as const,
      sequence: 1,
      pendingInteractions: [],
      currentAttempt: null,
      progress: null,
      lastHeartbeatAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
    store.commitTransaction({ ...base }, 'run_started')
    expect(store.commitTransactionBatch({ ...base, sequence: 1 }, [])).toEqual([])

    const records = store.commitTransactionBatch(
      { ...base, sequence: 3, status: 'running' },
      [
        { type: 'heartbeat', sequence: 2, payload: { label: '调用 read' } },
        { type: 'tool_phase', sequence: 3, payload: { phase: 'prepared' } }
      ]
    )
    expect(records.map(event => event.sequence)).toEqual([2, 3])
    const { events } = store.loadEvents('run_batch1')
    expect(events.map(event => event.type)).toEqual(['run_started', 'heartbeat', 'tool_phase'])
    expect(JSON.parse(readFileSync(join(tmp, 'run_batch1', 'snapshot.json'), 'utf8')).sequence).toBe(3)

    expect(() =>
      store.commitTransactionBatch({ ...base, sequence: 6 }, [
        { type: 'heartbeat', sequence: 4 },
        { type: 'tool_phase', sequence: 6 }
      ])
    ).toThrow(/连续/)

    const replayed = store.loadSnapshotWithReplay('run_batch1')
    expect(replayed?.sequence).toBe(3)
    expect(replayed?.status).toBe('running')
  })
})

describe('terminal outbox 崩溃恢复', () => {
  let tmp: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nova-outbox-'))
  })

  afterEach(() => {
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })

  it('handler 抛错不会标 delivered；晚注册后 drain pending', async () => {
    const coord = createRunCoordinator(tmp)
    const snap = coord.startRun({
      kind: 'agent',
      workspaceId: 'ws',
      sessionId: 's1',
      runId: 'run_ob1'
    })
    coord.markRunning(snap.runId)

    let calls = 0
    const unsub = coord.onTerminalHook('onComplete', () => {
      calls += 1
      if (calls === 1) throw new Error('hook fail')
    })

    coord.commitTerminal({ runId: snap.runId, status: 'completed' })
    // 等异步 hook
    await new Promise(r => setTimeout(r, 50))
    const mid = coord.getSnapshot(snap.runId)!
    const entry = mid.terminalOutbox?.find(e => e.hookName === 'onComplete')
    expect(entry?.status).toBe('failed')
    expect(entry?.status).not.toBe('delivered')

    // 再次 drain：第二次成功
    await coord.drainPendingOutbox(snap.runId)
    const after = coord.getSnapshot(snap.runId)!
    expect(after.terminalOutbox?.find(e => e.hookName === 'onComplete')?.status).toBe('delivered')
    expect(calls).toBe(2)
    unsub()
  })

  it('无 handler 时保持 pending，不标 delivered', async () => {
    const coord = createRunCoordinator(tmp)
    const snap = coord.startRun({
      kind: 'agent',
      workspaceId: 'ws',
      sessionId: 's1',
      runId: 'run_ob2'
    })
    coord.markRunning(snap.runId)
    // 不注册任何 handler
    coord.commitTerminal({ runId: snap.runId, status: 'failed', reason: 'x' })
    await new Promise(r => setTimeout(r, 30))
    const after = coord.getSnapshot(snap.runId)!
    const entry = after.terminalOutbox?.find(e => e.hookName === 'onFail')
    expect(entry?.status).toBe('pending')
  })

  it('大量已结束任务时，扫描未结束任务只重放那一个', () => {
    const coord = createRunCoordinator(tmp)
    for (let i = 0; i < 40; i++) {
      const snap = coord.startRun({
        kind: 'agent',
        workspaceId: 'ws',
        sessionId: `s${i}`,
        runId: `run_done_${i}`
      })
      coord.markRunning(snap.runId)
      coord.commitTerminal({ runId: snap.runId, status: 'completed' })
    }
    const live = coord.startRun({
      kind: 'agent',
      workspaceId: 'ws',
      sessionId: 'live',
      runId: 'run_live'
    })
    coord.markRunning(live.runId)

    const store = new RunStore({ runsRoot: tmp })
    const loadEvents = vi.spyOn(store, 'loadEvents')
    const listed = store.listNonTerminalSnapshots()
    expect(listed.map(snap => snap.runId)).toEqual(['run_live'])
    expect(loadEvents.mock.calls.map(call => call[0])).toEqual(['run_live'])

    loadEvents.mockClear()
    const found = store.findSnapshotsBySessions(new Set(['live', 's0']))
    expect(found.map(snap => snap.runId).sort()).toEqual(['run_done_0', 'run_live'])
    expect(loadEvents.mock.calls.map(call => call[0])).toEqual(['run_live'])
  })

  it('snapshot.json 持续被 EPERM 占用时，读路径重放不抛错，终态立即广播且解锁后可刷盘一致', () => {
    const published: Array<{ status: string; sequence: number; messageId: string }> = []
    let locked = false
    const store = new RunStore({
      runsRoot: tmp,
      writeSnapshot: (filePath, content) => {
        if (locked) {
          throw Object.assign(new Error('EPERM: locked snapshot'), { code: 'EPERM' })
        }
        writeFileSync(filePath, content, 'utf8')
      }
    })
    const coord = new RunCoordinator({
      store,
      onSnapshot: snap => {
        published.push({ status: snap.status, sequence: snap.sequence, messageId: snap.messageId })
      }
    })
    const snap = coord.startRun({
      kind: 'agent',
      workspaceId: 'ws',
      sessionId: 'sess_lock',
      runId: 'run_locked'
    })
    coord.markRunning(snap.runId)

    locked = true
    // 非终态写入失败向上抛出，不静默吞错
    expect(() => coord.setMessageId(snap.runId, 'msg_bound_1')).toThrow(/EPERM/)

    // 读路径重放不因 snapshot.json 仍被占用而崩溃，且保留已追加的 message_bound
    const duringLock = store.loadSnapshot(snap.runId)
    expect(duringLock?.messageId).toBe('msg_bound_1')
    expect(store.listNonTerminalSnapshots().map(item => item.runId)).toContain(snap.runId)

    // 终态提交时 WAL 已落盘：即使 snapshot.json 仍被锁，仍立即向订阅者发布终态
    const terminal = coord.commitTerminal({
      runId: snap.runId,
      status: 'interrupted',
      reason: 'LocalPersistenceError: EPERM'
    })
    expect(terminal?.status).toBe('interrupted')
    expect(published.at(-1)?.status).toBe('interrupted')
    expect(published.at(-1)?.messageId).toBe('msg_bound_1')

    // 锁解除后补写快照，冷启动重启读盘状态一致
    locked = false
    expect(store.flushPendingSnapshot(snap.runId, coord.getSnapshot(snap.runId) ?? undefined)).toBe(true)
    const coldStore = new RunStore({ runsRoot: tmp })
    const cold = coldStore.loadSnapshot(snap.runId)
    expect(cold?.status).toBe('interrupted')
    expect(cold?.messageId).toBe('msg_bound_1')
  })

  it('工具结果落盘时 snapshot.json 遇 EPERM：解锁后保留 committed 与完整草稿，冷重放同步工具阶段且不重复同步等锁', () => {
    let locked = false
    const writeAttempts: Array<{ bestEffort: boolean }> = []
    const store = new RunStore({
      runsRoot: tmp,
      writeSnapshot: (filePath, content, options) => {
        writeAttempts.push({ bestEffort: Boolean(options?.bestEffort) })
        if (locked) {
          throw Object.assign(new Error('EPERM: locked snapshot'), { code: 'EPERM' })
        }
        writeFileSync(filePath, content, 'utf8')
      }
    })
    const coord = new RunCoordinator({ store })
    const snap = coord.startRun({
      kind: 'agent',
      workspaceId: 'ws',
      sessionId: 'sess_tool_lock',
      runId: 'run_tool_lock'
    })
    coord.markRunning(snap.runId, 'msg_1')
    coord.batch(snap.runId, () => {
      coord.recordToolPhase(snap.runId, 'call_w1', 'write', 'prepared', { idempotent: false })
      coord.recordToolPhase(snap.runId, 'call_w1', 'write', 'executing', { idempotent: false })
      coord.upsertTurnDraft(snap.runId, {
        messageId: 'msg_1',
        blocks: [
          {
            type: 'tool',
            toolCallId: 'call_w1',
            toolName: 'write',
            arguments: { path: 'a.txt' },
            status: 'running'
          }
        ]
      })
    })

    // 工具已执行完，工具结果批次写 WAL 成功但 snapshot.json 被锁
    locked = true
    writeAttempts.length = 0
    expect(() =>
      coord.batch(snap.runId, () => {
        coord.recordToolPhase(snap.runId, 'call_w1', 'write', 'committed', { idempotent: false })
        coord.upsertTurnDraft(snap.runId, {
          messageId: 'msg_1',
          blocks: [
            {
              type: 'tool',
              toolCallId: 'call_w1',
              toolName: 'write',
              arguments: { path: 'a.txt' },
              status: 'success',
              result: '已写入 a.txt'
            }
          ]
        })
      })
    ).toThrow(/EPERM/)
    // 首次锁盘走完整有界重试（bestEffort=false）
    expect(writeAttempts).toEqual([{ bestEffort: false }])

    // 紧接其后的终态提交不再重复同步等锁（bestEffort=true），且保留已提交工具状态与草稿
    writeAttempts.length = 0
    const terminal = coord.commitTerminal({
      runId: snap.runId,
      status: 'interrupted',
      reason: 'LocalPersistenceError: EPERM'
    })
    expect(terminal?.status).toBe('interrupted')
    expect(terminal?.toolCommits?.[0]?.phase).toBe('committed')
    expect(terminal?.turnDraft?.blocks[0]).toMatchObject({ type: 'tool', status: 'success', result: '已写入 a.txt' })
    // 读路径与终态提交均走非阻塞 bestEffort，不再重复触发 355ms 同步退避
    expect(writeAttempts.length).toBeGreaterThan(0)
    expect(writeAttempts.every(a => a.bestEffort)).toBe(true)

    // 模拟解锁前进程崩溃：冷启动新 RunStore 仅凭磁盘 snapshot + events.jsonl 重放仍能把工具阶段收敛为 committed
    const crashRecoveryStore = new RunStore({
      runsRoot: tmp,
      writeSnapshot: () => {
        throw Object.assign(new Error('EPERM: still locked'), { code: 'EPERM' })
      }
    })
    const coldReplayed = crashRecoveryStore.loadSnapshotWithReplay(snap.runId)
    expect(coldReplayed?.toolCommits?.[0]?.phase).toBe('committed')
    expect(coldReplayed?.status).toBe('interrupted')

    // 解锁后同进程补写落盘：磁盘快照保留 committed 与工具执行后的完整草稿
    locked = false
    expect(store.flushPendingSnapshot(snap.runId)).toBe(true)
    const persisted = new RunStore({ runsRoot: tmp }).loadSnapshot(snap.runId)
    expect(persisted?.status).toBe('interrupted')
    expect(persisted?.toolCommits?.[0]?.phase).toBe('committed')
    expect(persisted?.turnDraft?.blocks[0]).toMatchObject({ type: 'tool', status: 'success', result: '已写入 a.txt' })
  })

  it('events.jsonl 写入失败且终态已广播时，按 runId 与按 sessionId 查询均返回内存终态而非磁盘旧 running', () => {
    const published: string[] = []
    const store = new RunStore({ runsRoot: tmp })
    const coord = new RunCoordinator({
      store,
      onSnapshot: snap => {
        published.push(snap.status)
      }
    })
    const snap = coord.startRun({
      kind: 'agent',
      workspaceId: 'ws',
      sessionId: 'sess_wal_fail',
      runId: 'run_wal_fail'
    })
    coord.markRunning(snap.runId)

    // 将 events.jsonl 替换为同名目录，使后续 appendEventsFsynced 真实失败，磁盘 snapshot.json 保持 running
    const eventsPath = join(tmp, snap.runId, 'events.jsonl')
    rmSync(eventsPath, { force: true })
    mkdirSync(eventsPath)

    expect(() =>
      coord.commitTerminal({
        runId: snap.runId,
        status: 'interrupted',
        reason: 'LocalPersistenceError: WAL write failed'
      })
    ).toThrow()

    expect(published.at(-1)).toBe('interrupted')
    expect(coord.getSnapshot(snap.runId)?.status).toBe('interrupted')
    expect(coord.getSnapshotForSession('sess_wal_fail')?.status).toBe('interrupted')
    expect(coord.getSnapshotForSession('sess_wal_fail')?.runId).toBe(snap.runId)
  })
})
