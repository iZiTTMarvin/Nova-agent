import { isSubagentWriteScope } from '../run/types'
import { isReasoningEffort, type ReasoningEffort } from '../config'
import type { SubagentExecutionFailure, SubagentExecutionResult, SubagentExecutionStatus } from './types'

export const BATCH_MAX_ITEMS = 4
export const BATCH_MIN_ITEMS = 2
export const BATCH_ITEM_ID_MAX_LENGTH = 64
export const BATCH_TASK_MAX_LENGTH = 8192

export const BATCH_ITEM_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/i

export interface BatchSubagentModelOverride {
  readonly providerId: string
  readonly modelEntryId: string
}

export interface BatchSubagentItem {
  readonly itemId: string
  readonly profileId: string
  readonly task: string
  readonly description?: string
  readonly writeScope?: readonly string[]
  readonly model?: BatchSubagentModelOverride
  readonly reasoningEffort?: ReasoningEffort
}

export interface BatchSubagentInput {
  readonly items: readonly BatchSubagentItem[]
}

export interface BatchSubagentItemResult {
  readonly itemId: string
  readonly childSessionId?: string
  readonly childRunId?: string
  readonly nickname?: string
  readonly title?: string
  readonly status: SubagentExecutionStatus | 'rejected' | 'unsettled'
  readonly summary?: string
  readonly failure?: SubagentExecutionFailure
  readonly incompleteReason?: SubagentExecutionResult['incompleteReason']
}

/** 批次子项派生 toolCallId 的共享前缀；运行时派生与渲染层归属共用此单一来源。 */
export function batchItemToolCallIdPrefix(parentToolCallId: string): string {
  return `${parentToolCallId}:batch:`
}

export interface BatchSubagentOutput {
  readonly results: readonly BatchSubagentItemResult[]
}

export interface BatchDecodeIssue {
  readonly field?: string
  readonly message: string
}

export class SubagentBatchDecodeError extends Error {
  readonly name = 'SubagentBatchDecodeError'
  constructor(readonly issues: BatchDecodeIssue[]) {
    super(issues.map((issue) => issue.message).join('；'))
  }
}

export interface BatchSubagentOutputResult {
  readonly output: string
  readonly hasFailure: boolean
  readonly error?: string
}

/**
 * Format batch results for tool output.
 * Matches the live path behavior in batch_task/index.ts (byte-for-byte on output JSON).
 */
export function formatBatchSubagentOutput(
  results: readonly BatchSubagentItemResult[]
): BatchSubagentOutputResult {
  const output = JSON.stringify({ results }, null, 2)
  const failures = results.filter(e => e.status !== 'completed' && e.status !== 'accepted')
  const hasFailure = failures.length > 0
  const error = hasFailure
    ? `批次部分失败：${failures.map(e => `${e.itemId}:${e.status}`).join(', ')}`
    : undefined
  return { output, hasFailure, error }
}


export function decodeBatchInput(input: unknown): BatchSubagentInput {
  if (!isObject(input)) {
    throw new SubagentBatchDecodeError([{ message: '批次输入必须是 object' }])
  }
  const rawItems = input.items
  if (!Array.isArray(rawItems)) {
    throw new SubagentBatchDecodeError([{ field: 'items', message: '批次 items 必须是数组' }])
  }
  if (rawItems.length < BATCH_MIN_ITEMS || rawItems.length > BATCH_MAX_ITEMS) {
    throw new SubagentBatchDecodeError([
      {
        field: 'items',
        message: `批次项数必须在 ${BATCH_MIN_ITEMS}..${BATCH_MAX_ITEMS} 之间，当前 ${rawItems.length}`
      }
    ])
  }

  const issues: BatchDecodeIssue[] = []
  const seen = new Set<string>()
  const items: BatchSubagentItem[] = []
  for (let index = 0; index < rawItems.length; index += 1) {
    const raw = rawItems[index]
    const prefix = `items[${index}]`
    if (!isObject(raw)) {
      issues.push({ field: prefix, message: `${prefix} 必须是 object` })
      continue
    }
    const issueCount = issues.length
    const itemId = typeof raw.itemId === 'string' ? raw.itemId.trim() : ''
    if (!itemId) {
      issues.push({ field: `${prefix}.itemId`, message: `${prefix}.itemId 不能为空` })
    } else if (itemId.length > BATCH_ITEM_ID_MAX_LENGTH) {
      issues.push({ field: `${prefix}.itemId`, message: `${prefix}.itemId 长度不能超过 ${BATCH_ITEM_ID_MAX_LENGTH}` })
    } else if (!BATCH_ITEM_ID_PATTERN.test(itemId)) {
      issues.push({ field: `${prefix}.itemId`, message: `${prefix}.itemId 格式非法，仅允许字母、数字、"."、"_"、"-" 且首尾为字母或数字` })
    } else if (seen.has(itemId)) {
      issues.push({ field: `${prefix}.itemId`, message: `${prefix}.itemId 重复：${itemId}` })
    } else {
      seen.add(itemId)
    }

    const profileId = typeof raw.profileId === 'string' ? raw.profileId.trim() : ''
    if (!profileId) {
      issues.push({ field: `${prefix}.profileId`, message: `${prefix}.profileId 不能为空` })
    }

    const task = typeof raw.task === 'string' ? raw.task.trim() : ''
    if (!task) {
      issues.push({ field: `${prefix}.task`, message: `${prefix}.task 不能为空` })
    } else if (task.length > BATCH_TASK_MAX_LENGTH) {
      issues.push({ field: `${prefix}.task`, message: `${prefix}.task 长度不能超过 ${BATCH_TASK_MAX_LENGTH}` })
    }

    let description: string | undefined
    if (raw.description !== undefined) {
      if (typeof raw.description !== 'string') {
        issues.push({ field: `${prefix}.description`, message: `${prefix}.description 必须是字符串` })
      } else {
        const trimmed = raw.description.trim()
        if (trimmed.length > 0) {
          description = trimmed
        }
      }
    }

    const writeScope = raw.write_scope
    if (writeScope !== undefined && !isSubagentWriteScope(writeScope)) {
      issues.push({ field: `${prefix}.write_scope`, message: `${prefix}.write_scope 必须是非空路径数组` })
    }

    let model: BatchSubagentModelOverride | undefined
    if (raw.model !== undefined) {
      if (!isObject(raw.model)) {
        issues.push({ field: `${prefix}.model`, message: `${prefix}.model 必须是 { providerId, modelEntryId }` })
      } else {
        const providerId = typeof raw.model.providerId === 'string' ? raw.model.providerId.trim() : ''
        const modelEntryId = typeof raw.model.modelEntryId === 'string' ? raw.model.modelEntryId.trim() : ''
        if (!providerId || !modelEntryId) {
          issues.push({ field: `${prefix}.model`, message: `${prefix}.model 必须是包含非空 providerId 与 modelEntryId 的对象` })
        } else {
          model = { providerId, modelEntryId }
        }
      }
    }

    let reasoningEffort: ReasoningEffort | undefined
    if (raw.reasoningEffort !== undefined) {
      if (!isReasoningEffort(raw.reasoningEffort)) {
        issues.push({ field: `${prefix}.reasoningEffort`, message: `${prefix}.reasoningEffort 不是有效的思考控制选项` })
      } else {
        reasoningEffort = raw.reasoningEffort
      }
    }

    if (issues.length === issueCount) {
      items.push({
        itemId,
        profileId,
        task,
        ...(description !== undefined ? { description } : {}),
        ...(isSubagentWriteScope(writeScope) ? { writeScope } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {})
      })
    }
  }

  if (issues.length > 0) {
    throw new SubagentBatchDecodeError(issues)
  }
  return { items: Object.freeze(items) }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
