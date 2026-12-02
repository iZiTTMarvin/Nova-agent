import React from 'react'
import { shallow } from 'zustand/shallow'
import { isTerminalRunStatus, type RunStatus } from '../../../shared/run/types'
import { useChatStore } from '../../stores/useChatStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import {
  isSubagentActive,
  selectLatestSubagentByChildSessionId,
  selectLatestSubagentsForParent,
  useSubagentProjectionStore,
  type SubagentProjectionState
} from './projection'
import { SubagentNameChip } from './SubagentNameChip'
import './SubagentToolTarget.css'

export interface SubagentToolTargetProps {
  toolName: 'task_wait' | 'subagent_read'
  args: Record<string, unknown>
  status: 'running' | 'success' | 'error'
  result?: string
  sessionId?: string | null
}

interface ResolvedChip {
  readonly key: string
  readonly nickname: string
  readonly parentSessionId?: string
  readonly childSessionId?: string
}

interface ParsedTaskWaitTarget {
  readonly runId?: string
  readonly childSessionId?: string
  readonly nickname?: string
  readonly status?: RunStatus
}

const VALID_RUN_STATUSES = new Set<string>([
  'queued',
  'running',
  'waiting_user',
  'retrying',
  'resuming',
  'cancelling',
  'completed',
  'failed',
  'cancelled',
  'interrupted'
])

function parseTaskWaitResult(result: string | undefined): {
  targets: ParsedTaskWaitTarget[]
} | null {
  if (!result) return null
  try {
    const parsed: unknown = JSON.parse(result)
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { targets?: unknown }).targets)) {
      return null
    }
    const targets: ParsedTaskWaitTarget[] = []
    for (const item of (parsed as { targets: unknown[] }).targets) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const status =
        typeof record.status === 'string' && VALID_RUN_STATUSES.has(record.status)
          ? (record.status as RunStatus)
          : undefined
      targets.push({
        runId: typeof record.runId === 'string' ? record.runId : undefined,
        childSessionId: typeof record.childSessionId === 'string' ? record.childSessionId : undefined,
        nickname:
          typeof record.nickname === 'string' && record.nickname.trim()
            ? record.nickname.trim()
            : undefined,
        status
      })
    }
    return { targets }
  } catch {
    return null
  }
}

function parseReadResultFallback(result: string | undefined): {
  childSessionId?: string
  nickname?: string
} {
  if (!result) return {}
  try {
    const parsed: unknown = JSON.parse(result)
    if (!parsed || typeof parsed !== 'object') return {}
    const record = parsed as Record<string, unknown>
    return {
      childSessionId: typeof record.childSessionId === 'string' ? record.childSessionId : undefined,
      nickname:
        typeof record.nickname === 'string' && record.nickname.trim()
          ? record.nickname.trim()
          : undefined
    }
  } catch {
    return {}
  }
}

function formatTaskWaitFallback(args: Record<string, unknown>): string {
  if (args.all_unfinished === true) return '等待全部未完成子代理'
  const runIds = Array.isArray(args.run_ids)
    ? args.run_ids.filter((id): id is string => typeof id === 'string')
    : []
  return runIds.length > 0 ? `等待 ${runIds.length} 个子代理` : '等待子代理'
}

function resolveArgChips(
  args: Record<string, unknown>,
  projectionState: SubagentProjectionState,
  activeSessionId: string | null
): ResolvedChip[] {
  if (args.all_unfinished === true) {
    return selectLatestSubagentsForParent(projectionState, activeSessionId)
      .filter((projection) => isSubagentActive(projection.status))
      .map((projection) => ({
        key: projection.childRunId,
        nickname: projection.nickname,
        parentSessionId: projection.parentSessionId,
        childSessionId: projection.childSessionId
      }))
  }
  const runIds = Array.isArray(args.run_ids)
    ? args.run_ids.filter((id): id is string => typeof id === 'string')
    : []
  const seen = new Set<string>()
  const chips: ResolvedChip[] = []
  for (const runId of runIds) {
    const projection = projectionState.byChildRunId[runId]
    if (!projection || seen.has(projection.childRunId)) continue
    seen.add(projection.childRunId)
    chips.push({
      key: projection.childRunId,
      nickname: projection.nickname,
      parentSessionId: projection.parentSessionId,
      childSessionId: projection.childSessionId
    })
  }
  return chips
}

function renderChip(
  chip: ResolvedChip,
  openSubagent: (target: { parentSessionId: string; childSessionId: string }) => void
): React.ReactElement {
  const canOpen = Boolean(chip.parentSessionId && chip.childSessionId)
  return (
    <SubagentNameChip
      key={chip.key}
      nickname={chip.nickname}
      className="subagent-tool-target__chip"
      onClick={
        canOpen
          ? () =>
              openSubagent({
                parentSessionId: chip.parentSessionId!,
                childSessionId: chip.childSessionId!
              })
          : undefined
      }
    />
  )
}

/** ToolTraceRow 中 task_wait 与 subagent_read 的名字胶囊目标位。 */
export const SubagentToolTarget: React.FC<SubagentToolTargetProps> = ({
  toolName,
  args,
  status,
  result,
  sessionId
}) => {
  const openSubagent = useLayoutStore((state) => state.openSubagent)
  const fallbackSessionId = useChatStore((state) => state.currentSessionId)
  const activeSessionId = sessionId ?? fallbackSessionId
  const projectionState = useSubagentProjectionStore(
    (state) => ({
      byChildRunId: state.byChildRunId,
      childRunIdsByParentSessionId: state.childRunIdsByParentSessionId,
      childRunIdByParentToolCallId: state.childRunIdByParentToolCallId
    }),
    shallow
  )

  if (toolName === 'subagent_read') {
    const operation = typeof args.operation === 'string' ? args.operation : 'inspect'
    if (operation === 'list') {
      return (
        <span className="tool-trace-row__target subagent-tool-target">
          {status === 'running' ? '正在列出当前会话子代理' : '已列出当前会话子代理'}
        </span>
      )
    }
    const isReadOp = operation === 'read' || operation === 'artifact_read'
    const verb =
      status === 'running'
        ? isReadOp
          ? '正在读取'
          : '正在查看'
        : isReadOp
          ? '已读取'
          : '已查看'
    const noun = isReadOp ? '的结果' : '的进展'

    const argChildId = typeof args.child_session_id === 'string' ? args.child_session_id : undefined
    const resultInfo = parseReadResultFallback(result)
    const childSessionId = argChildId ?? resultInfo.childSessionId
    const projection = childSessionId
      ? selectLatestSubagentByChildSessionId(projectionState, childSessionId)
      : undefined
    const nickname = projection?.nickname ?? resultInfo.nickname

    if (!nickname) {
      return (
        <span className="tool-trace-row__target subagent-tool-target">
          {`${verb}子代理${isReadOp ? '结果' : '进展'}`}
        </span>
      )
    }

    const chip: ResolvedChip = {
      key: projection?.childSessionId ?? childSessionId ?? nickname,
      nickname,
      parentSessionId: projection?.parentSessionId ?? activeSessionId ?? undefined,
      childSessionId: projection?.childSessionId ?? childSessionId
    }
    return (
      <span className="tool-trace-row__target subagent-tool-target">
        <span>{verb}</span>
        {renderChip(chip, openSubagent)}
        <span>{noun}</span>
      </span>
    )
  }

  // task_wait：结束后按结果 JSON 区分已完成与仍在运行；解析失败或进行中按参数呈现
  if (status !== 'running') {
    const parsed = parseTaskWaitResult(result)
    if (parsed) {
      const doneChips: ResolvedChip[] = []
      const runningChips: ResolvedChip[] = []
      const seen = new Set<string>()
      for (const target of parsed.targets) {
        const projection =
          (target.runId ? projectionState.byChildRunId[target.runId] : undefined) ??
          (target.childSessionId
            ? selectLatestSubagentByChildSessionId(projectionState, target.childSessionId)
            : undefined)
        const nickname = projection?.nickname ?? target.nickname
        if (!nickname) continue
        const key = projection?.childRunId ?? target.runId ?? target.childSessionId ?? nickname
        if (seen.has(key)) continue
        seen.add(key)

        const chip: ResolvedChip = {
          key,
          nickname,
          parentSessionId: projection?.parentSessionId ?? activeSessionId ?? undefined,
          childSessionId: projection?.childSessionId ?? target.childSessionId
        }
        if (target.status && isTerminalRunStatus(target.status)) {
          doneChips.push(chip)
        } else {
          runningChips.push(chip)
        }
      }

      if (doneChips.length > 0 && runningChips.length > 0) {
        return (
          <span className="tool-trace-row__target subagent-tool-target">
            {doneChips.map((chip) => renderChip(chip, openSubagent))}
            <span>已完成</span>
            <span className="subagent-tool-target__sep" aria-hidden="true">
              ·
            </span>
            {runningChips.map((chip) => renderChip(chip, openSubagent))}
            <span>仍在运行</span>
          </span>
        )
      }
      if (doneChips.length > 0) {
        return (
          <span className="tool-trace-row__target subagent-tool-target">
            {doneChips.map((chip) => renderChip(chip, openSubagent))}
            <span>已完成</span>
          </span>
        )
      }
      if (runningChips.length > 0) {
        return (
          <span className="tool-trace-row__target subagent-tool-target">
            {runningChips.map((chip) => renderChip(chip, openSubagent))}
            <span>仍在运行</span>
          </span>
        )
      }
      return (
        <span className="tool-trace-row__target subagent-tool-target">
          {formatTaskWaitFallback(args)}
        </span>
      )
    }
  }

  const argChips = resolveArgChips(args, projectionState, activeSessionId)
  if (argChips.length === 0) {
    return (
      <span className="tool-trace-row__target subagent-tool-target">
        {formatTaskWaitFallback(args)}
      </span>
    )
  }

  return (
    <span className="tool-trace-row__target subagent-tool-target">
      <span>等待</span>
      {argChips.map((chip) => renderChip(chip, openSubagent))}
    </span>
  )
}
