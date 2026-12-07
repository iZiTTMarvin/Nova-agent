import { describe, expect, it, vi } from 'vitest'
import {
  createAcceptanceClosurePolicy,
  createInlineUiRepairPolicy,
  createPostWriteVerificationTracker,
  inspectInlineUiFences
} from '../../../../src/runtime/agent/assistantCompletionPolicy'
import { resolveEdits } from '../../../../src/runtime/tools/editTool'
import { assessCommandRisk } from '../../../../src/runtime/permissions/risk/bashRisk'
import { PermissionManager } from '../../../../src/runtime/permissions/PermissionManager'
import type { TodoItem } from '../../../../src/shared/todo/types'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

describe('领航收口策略、批量编辑容错与凭据探测确认', () => {
  it('领航模式仅消费当前轮待办：旧轮待办与默认模式不触发，关闭弹窗不终止，选先交付兜底走正常完成态', async () => {
    const tracker = createPostWriteVerificationTracker()
    let mode: 'pilot' | 'default' = 'pilot'
    let currentRunId = 'run-2'
    let todoState: {
      todos: TodoItem[]
      runId?: string
      archivedReason?: 'interrupted' | 'cancelled' | 'failed'
    } = {
      todos: [{ content: '上一轮旧任务', status: 'completed', priority: 'high' }],
      runId: 'run-1'
    }
    const adjudicate = vi.fn<() => Promise<'deliver' | 'silence' | 'dismissed'>>(async () => 'dismissed')
    const policy = createAcceptanceClosurePolicy({
      tracker,
      getMode: () => mode,
      getCurrentRunId: () => currentRunId,
      getTodoState: () => todoState,
      adjudicateClosure: adjudicate,
      adjudicateAfterRounds: 2
    })

    tracker.recordEvent({ type: 'message_start', messageId: 'm1' })
    tracker.recordEvent({ type: 'tool_call', messageId: 'm1', toolCallId: 't1', toolName: 'edit', args: { path: 'src/a.ts' } })
    tracker.recordEvent({ type: 'tool_result', messageId: 'm1', toolCallId: 't1', toolName: 'edit', result: 'ok' })
    tracker.recordEvent({ type: 'tool_call', messageId: 'm1', toolCallId: 't2', toolName: 'bash', args: { command: 'npm test' } })
    tracker.recordEvent({ type: 'tool_result', messageId: 'm1', toolCallId: 't2', toolName: 'bash', result: 'PASS' })

    const baseArgs = { messageId: 'm1', toolRound: 1, maxToolRounds: null, outcomes: [] }
    // 上一轮 run-1 的待办绝不误触发当前 run-2 的收口提醒
    expect(await policy(baseArgs)).toBeNull()

    // 切换到当前轮 run-2 的待办，但 default 模式不触发领航收口提醒
    todoState = {
      todos: [
        { content: '实现核心逻辑', status: 'completed', priority: 'high' },
        { content: '可选润色', status: 'in_progress', priority: 'low' }
      ],
      runId: 'run-2'
    }
    mode = 'default'
    expect(await policy(baseArgs)).toBeNull()

    // 回到领航模式：第一次触发收口提醒
    mode = 'pilot'
    const first = await policy(baseArgs)
    expect(first?.stop).toBe(false)
    expect(first?.instruction).toContain('核心验收待办已全部完成')

    // 之后第 1 轮未超阈值
    expect(await policy({ ...baseArgs, toolRound: 2 })).toBeNull()
    // 之后第 2 轮触发裁决，用户直接关闭弹窗（dismissed）：不结束任务、重置计数
    expect(await policy({ ...baseArgs, toolRound: 3 })).toBeNull()
    expect(adjudicate).toHaveBeenCalledTimes(1)

    // 再次累计达到阈值，用户明确选「先交付结果」
    adjudicate.mockResolvedValueOnce('deliver')
    expect(await policy({ ...baseArgs, toolRound: 4 })).toBeNull()
    const adjudicated = await policy({ ...baseArgs, toolRound: 5 })
    expect(adjudicate).toHaveBeenCalledTimes(2)
    expect(adjudicated?.stop).toBe(false)
    expect(adjudicated?.instruction).toContain('先交付当前成果')

    // 若模型仍无视用户交付要求继续调工具，以正常完成态收尾（不伪造 no_progress）
    const hardStop = await policy({ ...baseArgs, toolRound: 6 })
    expect(hardStop?.stop).toBe(true)
    if (hardStop?.stop) {
      expect(hardStop.reason).toBeUndefined()
    }

    // 新增未完成高优待办时重新武装
    currentRunId = 'run-3'
    todoState = { todos: [{ content: '新需求', status: 'in_progress', priority: 'high' }], runId: 'run-3' }
    expect(await policy({ ...baseArgs, messageId: 'm2', toolRound: 1 })).toBeNull()
  })

  it('批量编辑中单条 no-op 跳过并记录序号，全部 no-op 才报错', () => {
    const skipped: number[] = []
    const resolved = resolveEdits(
      'const a = 1\nconst b = 2\n',
      [
        { oldText: 'const a = 1', newText: 'const a = 1' },
        { oldText: 'const b = 2', newText: 'const b = 3' }
      ],
      'demo.ts',
      { skippedNoOpIndices: skipped }
    )
    expect(resolved).toHaveLength(1)
    expect(resolved[0]!.actualNewText).toBe('const b = 3')
    expect(skipped).toEqual([1])

    expect(() =>
      resolveEdits(
        'const a = 1\n',
        [
          { oldText: 'const a = 1', newText: 'const a = 1' },
          { oldText: 'const a = 1', newText: 'const a = 1' }
        ],
        'demo.ts'
      )
    ).toThrow(/all 2 edits/)
  })

  it('即使在 full_access 模式下，列举密钥环境变量与读取 .env 均触发确认，但豁免 .env.example', () => {
    const envRisk = assessCommandRisk('Get-ChildItem Env: | Select-String API_KEY', 'pwsh')
    expect(envRisk.credentialProbe).toBe(true)
    expect(envRisk.riskLevel).toBe('high')

    const envDumpRisk = assessCommandRisk('env | grep -i token', 'bash')
    expect(envDumpRisk.credentialProbe).toBe(true)

    const printenvSecretRisk = assessCommandRisk('printenv OPENAI_API_KEY', 'bash')
    expect(printenvSecretRisk.credentialProbe).toBe(true)

    // 带变量赋值的子命令执行与普通工作区源码路径不应误报为凭据探测
    const normalRisk = assessCommandRisk('env NODE_ENV=test npm test', 'bash')
    expect(normalRisk.credentialProbe).toBeUndefined()

    const pytestPasswordRisk = assessCommandRisk('env PYTHONPATH=src pytest -k test_password', 'bash')
    expect(pytestPasswordRisk.credentialProbe).toBeUndefined()

    const printenvPathRisk = assessCommandRisk('printenv PATH', 'bash')
    expect(printenvPathRisk.credentialProbe).toBeUndefined()

    const printenvPwdRisk = assessCommandRisk('printenv PWD', 'bash')
    expect(printenvPwdRisk.credentialProbe).toBeUndefined()

    const rgProcessEnvRisk = assessCommandRisk('rg "process.env.API_KEY" src/', 'bash')
    expect(rgProcessEnvRisk.credentialProbe).toBeUndefined()

    const nodeProcessEnvRisk = assessCommandRisk('node -e "console.log(process.env.OPENAI_API_KEY)"', 'bash')
    expect(nodeProcessEnvRisk.credentialProbe).toBe(true)

    const workspaceOpenAiCodeRisk = assessCommandRisk('cat src/providers/openai/client.ts', 'bash')
    expect(workspaceOpenAiCodeRisk.credentialProbe).toBeUndefined()

    const ws = mkdtempSync(join(tmpdir(), 'nova-cred-'))
    try {
      writeFileSync(join(ws, '.env'), 'OPENAI_API_KEY=secret\n')
      writeFileSync(join(ws, '.env.example'), 'OPENAI_API_KEY=\n')
      const pm = new PermissionManager()

      const envDecision = pm.check(
        {
          toolName: 'read',
          args: { path: '.env' },
          workspaceRoot: ws,
          sessionId: 's-cred',
          permissionMode: 'full_access'
        },
        'pilot'
      )
      expect(envDecision.decision).toBe('ask')

      const exampleDecision = pm.check(
        {
          toolName: 'read',
          args: { path: '.env.example' },
          workspaceRoot: ws,
          sessionId: 's-cred',
          permissionMode: 'full_access'
        },
        'pilot'
      )
      expect(exampleDecision.decision).toBe('allow')

      const bashEnvDecision = pm.check(
        {
          toolName: 'bash',
          args: { command: 'printenv | grep API_KEY' },
          workspaceRoot: ws,
          sessionId: 's-cred',
          permissionMode: 'full_access'
        },
        'pilot'
      )
      expect(bashEnvDecision.decision).toBe('ask')

      const pwshEnvDecision = pm.check(
        {
          toolName: 'bash',
          args: { command: 'Get-ChildItem Env: | Select-String API_KEY' },
          workspaceRoot: ws,
          sessionId: 's-cred',
          permissionMode: 'full_access'
        },
        'pilot'
      )
      expect(pwshEnvDecision.decision).toBe('ask')
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('openui 围栏编译检查能拦截语法错与求值空结果，且单条回复最多触发一次自修', async () => {
    const validReply = '先看结构：\n```openui\nroot = Stat("吞吐", "1200/s", "info")\n```'
    expect(inspectInlineUiFences(validReply)).toEqual([])

    const brokenReply = '先看图：\n```openui\nroot = UnknownWidget("broken")\n```'
    const issues = inspectInlineUiFences(brokenReply)
    expect(issues.length).toBe(1)

    let repairMode: 'learn' | 'default' = 'default'
    const policy = createInlineUiRepairPolicy({ getMode: () => repairMode })
    // 非学习模式（如开发对话引用 openui 示例代码）绝不误触发补修
    expect(await policy({
      messageId: 'dev-m1',
      finishReason: 'stop',
      assistantContent: brokenReply
    })).toBeUndefined()

    repairMode = 'learn'
    const first = await policy({
      messageId: 'learn-m1',
      finishReason: 'stop',
      assistantContent: brokenReply
    })
    expect(first).toBeDefined()
    expect(first?.suppressThresholdCompaction).toBe(true)
    expect(first?.instruction).toContain('openui')

    const second = await policy({
      messageId: 'learn-m1',
      finishReason: 'stop',
      assistantContent: brokenReply
    })
    expect(second).toBeUndefined()

    // 非正常结束（例如 length 截断）不触发编译自修
    expect(await policy({
      messageId: 'learn-m2',
      finishReason: 'length',
      assistantContent: brokenReply
    })).toBeUndefined()

    // 围栏提前闭合导致 q3..q5 未定义时必须拦截，不再放行残缺的 2 题 Quiz
    const truncatedQuiz = [
      '```openui',
      'root = Quiz([q1, q2, q3], "测验")',
      'q1 = {q: "1+1=?", options: ["1", "2"], answer: 1}',
      'q2 = {q: "2+2=?", options: ["3", "4"], answer: 1}',
      '```'
    ].join('\n')
    const unresolvedIssues = inspectInlineUiFences(truncatedQuiz)
    expect(unresolvedIssues).toHaveLength(1)
    expect(unresolvedIssues[0]!.reasons[0]).toContain('q3')

    // 重复贴出多个 Quiz（含嵌套在容器内）或超过 2 个 openui 块时必须拦截
    const duplicatedQuiz = [
      '```openui',
      'root = Card([Quiz([{q: "1+1=?", options: ["1", "2"], answer: 1}], "测验")])',
      '```',
      '```openui',
      'root = Col([Quiz([{q: "2+2=?", options: ["3", "4"], answer: 1}], "测验")])',
      '```'
    ].join('\n')
    const dupIssues = inspectInlineUiFences(duplicatedQuiz)
    expect(dupIssues.length).toBeGreaterThanOrEqual(1)
    expect(dupIssues[0]!.reasons[0]).toContain('重复')

    // @Each 内部的局部变量 item / index 不误报未定义引用
    const validEach = [
      '```openui',
      'nums = [1, 2, 3]',
      'root = Bars(@Each(nums, {label: "第" + index, value: item * 2}))',
      '```'
    ].join('\n')
    expect(inspectInlineUiFences(validEach)).toEqual([])
  })
})
