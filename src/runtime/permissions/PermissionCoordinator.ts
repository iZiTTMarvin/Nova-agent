/**
 * PermissionCoordinator — 权限交互协调器，工具执行前权限判定与用户确认等待的唯一 owner。
 *
 * 职责边界：
 * - PermissionManager 仍是规则判定真源（allow/deny/ask），本类不复制任何规则；
 * - 本类独占 pending resolver（requestId → resolve/reject），负责 ask 决策的
 *   permission_request 事件发射与用户回应等待；
 * - 单项与批量路径共享同一基础判定（authorization overlay → PermissionManager.check），
 *   不存在第二套规则入口。
 *
 * requestId 只由本类生成和持有；每个 AgentLoop 持有独立实例，
 * 跨 run 路由由主进程 controller 通过 durable run 身份直达 AgentLoop。
 */
import { randomUUID } from 'crypto'
import type { Mode } from '../../shared/session/types'
import type { AgentEvent } from '../agent/types'
import type { PermissionRequestMeta, RiskLevel } from './types'
import type { PlanReviewResolution } from '../../shared/planReview'
import { PLAN_REVIEW_IGNORED_RESULT_MARKER } from '../../shared/planReview'
import type { ToolControlSignal } from '../tools/types'
import type { PermissionManager } from './PermissionManager'
import type { PermissionMode } from '../../shared/session/types'
import type { PermissionCapabilityCeiling, SessionPathGrant } from '../../shared/permissions/types'
import { setExecutionPathGrants } from './pathAccess/sessionPathGrants'

/**
 * 表示权限请求被 cancel 中断的 sentinel 错误。
 * 用于区分"用户主动拒绝"（产生"权限拒绝"工具结果）
 * 和"流程被取消"（不产生任何 tool_result，不污染 context 与持久化）。
 */
export class PermissionAbortedError extends Error {
  constructor() {
    super('permission request aborted by cancel')
    this.name = 'PermissionAbortedError'
  }
}

/**
 * 权限检查结果：
 * - { allowed: true }：可执行
 * - { allowed: false, reason }：用户主动拒绝或规则拒绝，需把"权限拒绝: {reason}"作为 tool_result 回传模型
 * - { aborted: true }：流程被 cancel 打断，调用方应跳过该工具的 tool_result 与 context 注入
 */
export interface PermissionCheckResult {
  allowed: boolean
  reason: string
  aborted?: boolean
  control?: ToolControlSignal
}

type PermissionResponse = PlanReviewResolution | { decision: 'deny' }

/** 叠加在基础 PermissionManager 之前的运行时权限策略（阶段工作流等更窄的能力边界） */
export type ToolAuthorizationPolicy = (
  toolName: string,
  args: Record<string, unknown>
) => { allowed: boolean; reason: string }

type PermissionRequestEvent = Extract<AgentEvent, { type: 'permission_request' }>

/** 基础判定结果：单项与批量路径共用，ask 携带发起用户确认所需的展示信息 */
type BaseDecision =
  | { decision: 'allow'; executionPathGrants?: SessionPathGrant[] }
  | { decision: 'deny'; reason: string }
  | { decision: 'ask'; riskLevel: RiskLevel; reason: string; request: PermissionRequestMeta }

export interface PermissionCoordinatorDeps {
  permissionManager: PermissionManager
  /** 发射 permission_request 事件（由宿主接到 EventBus） */
  emit: (event: PermissionRequestEvent) => void
  /** 当前运行模式；权限判定时实时读取，模式切换后无需重新装配 */
  getMode: () => Mode
  getPermissionRuntimeSnapshot: () => {
    sessionId: string
    workspaceRoot: string
    permissionMode: PermissionMode
    shellPath?: string
    capabilityCeiling: PermissionCapabilityCeiling | null
  }
  /**
   * 无交互授权通道（如 headless）时 ask 决策的拒绝原因；
   * 提供后不再发射 permission_request、不等待用户，ask 一律按该原因拒绝。
   */
  askDeniedReason?: string
}

export class PermissionCoordinator {
  private toolAuthorizationPolicy: ToolAuthorizationPolicy | null = null
  private readonly toolApprovedListeners = new Set<(toolName: string) => void>()

  /** 等待用户确认的权限请求（requestId → { resolve, reject } 回调） */
  private readonly pendingPermissions = new Map<
    string,
    { resolve: (response: PermissionResponse) => void; reject: (err: Error) => void }
  >()

  constructor(private readonly deps: PermissionCoordinatorDeps) {}

  setToolAuthorizationPolicy(policy: ToolAuthorizationPolicy | null): void {
    this.toolAuthorizationPolicy = policy
  }

  /** 订阅单项工具被用户明确批准的事件（如用于 MCP 审批账本锚定定义哈希）。 */
  onToolApproved(listener: (toolName: string) => void): () => void {
    this.toolApprovedListeners.add(listener)
    return () => {
      this.toolApprovedListeners.delete(listener)
    }
  }

  private notifyToolApproved(toolName: string): void {
    for (const listener of this.toolApprovedListeners) {
      try {
        listener(toolName)
      } catch {
        // 监听器异常不得破坏审批主路径
      }
    }
  }

  /**
   * 基础判定：overlay 拒绝优先，再交给 PermissionManager。
   * 单项与批量路径都必须经过这里，不得复制规则。
   */
  private evaluate(toolName: string, args: Record<string, unknown>): BaseDecision {
    const overlay = this.toolAuthorizationPolicy?.(toolName, args)
    if (overlay && !overlay.allowed) {
      return { decision: 'deny', reason: overlay.reason }
    }

    const mode = this.deps.getMode()

    const snapshot = this.deps.getPermissionRuntimeSnapshot()
    const result = this.deps.permissionManager.check({ toolName, args, ...snapshot }, mode)
    if (result.decision === 'allow') {
      return { decision: 'allow', executionPathGrants: result.executionPathGrants }
    }
    if (result.decision === 'deny') {
      return { decision: 'deny', reason: result.reason }
    }
    return {
      decision: 'ask',
      riskLevel: result.riskLevel,
      reason: result.reason,
      request: result.request
    }
  }

  private applyExecutionGrants(
    toolCallId: string | undefined,
    grants: readonly SessionPathGrant[] | undefined
  ): void {
    if (!grants || grants.length === 0) return
    const snapshot = this.deps.getPermissionRuntimeSnapshot()
    if (!snapshot.sessionId || !toolCallId) return
    setExecutionPathGrants(snapshot.sessionId, toolCallId, grants)
  }

  private grantsFromRequest(request: PermissionRequestMeta): SessionPathGrant[] {
    const grants: SessionPathGrant[] = []
    if (request.externalPaths && request.externalPaths.length > 0) {
      const access = request.pathAccess ?? 'read'
      for (const canonicalRoot of request.externalPaths) {
        grants.push({
          canonicalRoot,
          access,
          match: 'exact' as const,
          origin: 'user' as const
        })
      }
    }
    if (request.protectedPaths && request.protectedPaths.length > 0) {
      for (const canonicalRoot of request.protectedPaths) {
        grants.push({
          canonicalRoot,
          access: request.pathAccess ?? 'write',
          match: 'exact' as const,
          origin: 'user' as const
        })
      }
    }
    return grants
  }

  /** 单项权限检查入口（toolBatchExecutor 对非 bash 工具逐项调用） */
  async checkPermission(
    toolName: string,
    args: Record<string, unknown>,
    messageId: string,
    toolCallId?: string
  ): Promise<PermissionCheckResult> {
    const base = this.evaluate(toolName, args)
    if (base.decision === 'allow') {
      this.applyExecutionGrants(toolCallId, base.executionPathGrants)
      return { allowed: true, reason: '' }
    }
    if (base.decision === 'deny') {
      return { allowed: false, reason: base.reason }
    }
    if (this.deps.askDeniedReason !== undefined) {
      return { allowed: false, reason: this.deps.askDeniedReason }
    }

    // ask：发射 permission_request 事件，等待用户决策
    const requestId = randomUUID()
    const permissionResponse = this.waitForPermissionResponse(requestId)

    this.deps.emit({
      type: 'permission_request',
      messageId,
      requestId,
      toolName,
      args,
      riskLevel: base.riskLevel,
      reason: base.reason,
      ...(toolCallId ? { toolCallIds: [toolCallId] } : {}),
      sessionId: this.deps.getPermissionRuntimeSnapshot().sessionId,
      ...(base.request.externalPaths ? { externalPaths: base.request.externalPaths } : {}),
      ...(base.request.pathAccess ? { pathAccess: base.request.pathAccess } : {})
    })

    try {
      const response = await permissionResponse
      if (response.decision === 'approve') {
        this.applyExecutionGrants(toolCallId, this.grantsFromRequest(base.request))
        this.notifyToolApproved(toolName)
        return { allowed: true, reason: '' }
      }
      if (response.decision === 'revise') {
        return { allowed: false, reason: response.feedback }
      }
      if (response.decision === 'ignore') {
        return {
          allowed: false,
          reason: `${PLAN_REVIEW_IGNORED_RESULT_MARKER}，本轮正常结束。`,
          control: { type: 'turn_complete' }
        }
      }
      return { allowed: false, reason: `用户拒绝了 "${toolName}" 工具的执行请求` }
    } catch (err) {
      if (err instanceof PermissionAbortedError) {
        return { allowed: false, reason: '', aborted: true }
      }
      throw err
    }
  }

  /**
   * 批量权限检查入口（toolBatchExecutor 对连续 bash 组调用）。
   * 逐项走同一基础判定，需要 ask 的项合并成一个 permission_request 弹卡片。
   */
  async checkBatchPermission(
    items: Array<{ toolCallId: string; toolName: string; args: Record<string, unknown> }>,
    messageId: string
  ): Promise<Map<string, PermissionCheckResult>> {
    const results = new Map<string, PermissionCheckResult>()

    if (items.length === 0) {
      return results
    }

    const askItems: Array<{
      toolCallId: string
      toolName: string
      args: Record<string, unknown>
      riskLevel: RiskLevel
      reason: string
    }> = []

    for (const item of items) {
      const base = this.evaluate(item.toolName, item.args)
      if (base.decision === 'allow') {
        results.set(item.toolCallId, { allowed: true, reason: '' })
      } else if (base.decision === 'deny') {
        results.set(item.toolCallId, { allowed: false, reason: base.reason })
      } else {
        askItems.push({
          toolCallId: item.toolCallId,
          toolName: item.toolName,
          args: item.args,
          riskLevel: base.riskLevel,
          reason: base.reason
        })
      }
    }

    if (askItems.length === 0) {
      return results
    }

    if (this.deps.askDeniedReason !== undefined) {
      for (const item of askItems) {
        results.set(item.toolCallId, { allowed: false, reason: this.deps.askDeniedReason })
      }
      return results
    }

    const requestId = randomUUID()
    const permissionResponse = this.waitForPermissionResponse(requestId)

    // 合并展示信息：命令列表、最高风险等级、去重原因说明
    const commands: string[] = []
    let maxRiskLevel: RiskLevel = 'low'
    const riskLevelsWeight = { low: 1, high: 2 }
    const reasons: string[] = []

    for (const item of askItems) {
      const cmd = typeof item.args.command === 'string' ? item.args.command : JSON.stringify(item.args)
      commands.push(cmd)
      if (riskLevelsWeight[item.riskLevel] > riskLevelsWeight[maxRiskLevel]) {
        maxRiskLevel = item.riskLevel
      }
      reasons.push(item.reason)
    }

    const combinedReason = Array.from(new Set(reasons)).join('; ')

    this.deps.emit({
      type: 'permission_request',
      messageId,
      requestId,
      toolName: 'bash', // 批量路径只收 bash 组，以主类型描述
      args: askItems[0].args, // 兼容旧字段
      riskLevel: maxRiskLevel,
      reason: combinedReason,
      commands,
      // 内联放行：携带本批命令对应的 toolCallId 列表，
      // 渲染层据此把放行卡片直接挂到消息流中对应命令卡片上（锚点取末尾一张）。
      toolCallIds: askItems.map(item => item.toolCallId),
      sessionId: this.deps.getPermissionRuntimeSnapshot().sessionId
    })

    try {
      const response = await permissionResponse
      for (const item of askItems) {
        if (response.decision === 'approve') {
          results.set(item.toolCallId, { allowed: true, reason: '' })
        } else if (response.decision === 'revise') {
          results.set(item.toolCallId, { allowed: false, reason: response.feedback })
        } else if (response.decision === 'ignore') {
          results.set(item.toolCallId, {
            allowed: false,
            reason: `${PLAN_REVIEW_IGNORED_RESULT_MARKER}，本轮正常结束。`,
            control: { type: 'turn_complete' }
          })
        } else {
          results.set(item.toolCallId, {
            allowed: false,
            reason: `用户拒绝了 "${item.toolName}" 工具的执行请求`
          })
        }
      }
      return results
    } catch (err) {
      if (err instanceof PermissionAbortedError) {
        for (const item of askItems) {
          results.set(item.toolCallId, { allowed: false, reason: '', aborted: true })
        }
        return results
      }
      throw err
    }
  }

  /**
   * 发起显式交互式二次确认（绕过常规 allow，但无交互通道时自动拒绝）。
   * 用于 MCP 工具定义变更等高风险再审批场景，复用唯一权限交互通道。
   */
  async requestExplicitApproval(input: {
    toolName: string
    args: Record<string, unknown>
    messageId: string
    toolCallId?: string
    riskLevel: RiskLevel
    reason: string
  }): Promise<PermissionCheckResult> {
    if (this.deps.askDeniedReason !== undefined) {
      return { allowed: false, reason: this.deps.askDeniedReason }
    }
    const requestId = randomUUID()
    const permissionResponse = this.waitForPermissionResponse(requestId)
    this.deps.emit({
      type: 'permission_request',
      messageId: input.messageId,
      requestId,
      toolName: input.toolName,
      args: input.args,
      riskLevel: input.riskLevel,
      reason: input.reason,
      ...(input.toolCallId ? { toolCallIds: [input.toolCallId] } : {}),
      sessionId: this.deps.getPermissionRuntimeSnapshot().sessionId
    })
    try {
      const response = await permissionResponse
      if (response.decision === 'approve') {
        this.notifyToolApproved(input.toolName)
        return { allowed: true, reason: '' }
      }
      return { allowed: false, reason: `用户拒绝了 "${input.toolName}" 的再次授权请求` }
    } catch (err) {
      if (err instanceof PermissionAbortedError) {
        return { allowed: false, reason: '', aborted: true }
      }
      throw err
    }
  }

  /** 等待用户对权限请求的响应；abortPending 时会以 PermissionAbortedError reject */
  private waitForPermissionResponse(requestId: string): Promise<PermissionResponse> {
    return new Promise((resolve, reject) => {
      this.pendingPermissions.set(requestId, { resolve, reject })
    })
  }

  /** 是否仍持有指定权限请求的 resolver */
  hasPendingPermission(requestId: string): boolean {
    return this.pendingPermissions.has(requestId)
  }

  /**
   * 回应权限请求（由 IPC 经宿主代理调用）。
   * 未知 / 已消费的 requestId 是无操作——过期回应不得串到其他等待中的请求。
   */
  respondPermission(requestId: string, granted: boolean): void {
    this.resolvePermission(requestId, granted ? { decision: 'approve' } : { decision: 'deny' })
  }

  respondPlanReview(requestId: string, resolution: PlanReviewResolution): void {
    this.resolvePermission(requestId, resolution)
  }

  private resolvePermission(requestId: string, response: PermissionResponse): void {
    const entry = this.pendingPermissions.get(requestId)
    if (!entry) return
    this.pendingPermissions.delete(requestId)
    entry.resolve(response)
  }

  /**
   * 中止所有等待中的权限请求（cancel / dispose 共用）。
   * 用 PermissionAbortedError 而非 resolve(false)，
   * 使 checkPermission 不把取消当成"用户拒绝"生成权限拒绝 tool_result。
   */
  abortPending(): void {
    for (const [id, entry] of this.pendingPermissions) {
      entry.reject(new PermissionAbortedError())
      this.pendingPermissions.delete(id)
    }
  }
}
