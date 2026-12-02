import { REASONING_EFFORT_VALUES, isReasoningEffort, type ReasoningEffort } from '../../../shared/config'
import { isSubagentWriteScope } from '../../../shared/run/types'
import { WORKSPACE_CONFLICT_PREFIX } from '../../workspace'
import { BUILTIN_SUBAGENT_IDS } from '../../../shared/subagents/presetIdentity'
import { normalizeSubagentTitle } from '../../../shared/subagents'
import { SUBAGENT_WALL_CLOCK_TIMEOUT_MS, type SpawnSubagentPort } from '../../subagents'
import { buildSubagentToolResult, formatSubagentResultHeader } from '../../subagents/resultText'
import type { ToolContext, ToolExecutor, ToolResult } from '../types'

function failure(error: string): ToolResult {
  return { success: false, output: '', error }
}


function parseModelOverride(raw: unknown): { providerId: string; modelEntryId: string } | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('model 必须是 { providerId, modelEntryId } 对象')
  }
  const obj = raw as Record<string, unknown>
  const providerId = typeof obj.providerId === 'string' ? obj.providerId.trim() : ''
  const modelEntryId = typeof obj.modelEntryId === 'string' ? obj.modelEntryId.trim() : ''
  if (!providerId || !modelEntryId) {
    throw new Error('model 必须是包含非空 providerId 与 modelEntryId 的对象')
  }
  return { providerId, modelEntryId }
}

export interface TaskToolDeps {
  /** Tool registration precedes per-turn service assembly, so resolution is lazy. */
  readonly getSpawnSubagentPort: () => SpawnSubagentPort | undefined
}

export function createTaskTool(deps: TaskToolDeps): ToolExecutor {
  return {
    name: 'task',
    description: 'Launch a subagent asynchronously by default. Continue unrelated work immediately. Use task_wait only if the next step truly depends on the result. Assign non-overlapping write_scope paths and ask each writer to list changed files. Review its changes and diff before integrating and verifying. Prefer explore/code/review for specialized tasks; general-purpose is only for mixed tasks that do not fit pure exploration/coding/review. Use critic to challenge a proposed plan and inspector for independent verification. Always pass description: a 3-8 character label of what this subagent does, in the user\'s language (e.g. 梳理后端基础设施). The user sees each subagent as an assigned nickname plus your label. When speaking to the user, refer to subagents by their nickname (e.g. 柠檬已完成梳理); keep using session IDs and run IDs in tool calls.',
    parameters: {
      type: 'object',
      properties: {
        subagent_type: { type: 'string', description: 'The subagent type, e.g. explore / code / review / general-purpose / critic / inspector' },
        task: { type: 'string', description: 'The subtask description' },
        description: {
          type: 'string',
          description: 'A short 3-8 character label of what this subagent does, in the user\'s language (e.g. 梳理后端基础设施)'
        },
        background: {
          type: 'boolean',
          default: true,
          description: 'Return an acceptance handle immediately. Set false only for a short task that blocks the next step.'
        },
        write_scope: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Required for an asynchronous writer. Workspace-relative paths to files or directories.' },
        model: {
          type: 'object',
          description: 'Optional canonical model override; changes only model routing, not the profile prompt/tools/permissions/isolation',
          properties: {
            providerId: { type: 'string', description: 'The target providerId' },
            modelEntryId: { type: 'string', description: 'The target modelEntryId' }
          },
          required: ['providerId', 'modelEntryId'],
          additionalProperties: false
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional reasoning control; use model_list to check supported choices',
          enum: [...REASONING_EFFORT_VALUES]
        }
      },
      required: ['subagent_type', 'task'],
      additionalProperties: false
    },
    executionMode: 'sequential',
    async execute(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
      const extraKeys = Object.keys(args).filter(
        key => !['subagent_type', 'task', 'description', 'background', 'write_scope', 'model', 'reasoningEffort'].includes(key)
      )
      if (extraKeys.length > 0) {
        return failure(`未知字段：${extraKeys.join(', ')}`)
      }
      if (args.description !== undefined && typeof args.description !== 'string') {
        return failure('description 必须是字符串')
      }
      if (args.background !== undefined && typeof args.background !== 'boolean') {
        return failure('background 必须是布尔值')
      }
      const background = args.background !== false
      const writeScope = args.write_scope
      if (writeScope !== undefined && !isSubagentWriteScope(writeScope)) return failure('write_scope 必须是非空路径数组')
      const profileId = String(args.subagent_type ?? '').trim()
      const task = String(args.task ?? '').trim()
      if (!profileId) return failure('子代理类型不能为空')
      if (!task) return failure('子任务描述不能为空')
      const title =
        typeof args.description === 'string' && args.description.trim().length > 0
          ? normalizeSubagentTitle(args.description, task)
          : undefined
      let modelOverride: { providerId: string; modelEntryId: string } | undefined
      try {
        modelOverride = parseModelOverride(args.model)
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error))
      }
      let reasoningEffort: ReasoningEffort | undefined
      if (args.reasoningEffort !== undefined) {
        if (!isReasoningEffort(args.reasoningEffort)) {
          return failure('reasoningEffort 不是有效的思考控制选项')
        }
        reasoningEffort = args.reasoningEffort
      }

      const invocationRef = context.invocationRef
      if (!invocationRef) {
        return failure('task 工具缺少完整 durable 调用身份')
      }
      const port = deps.getSpawnSubagentPort()
      if (!port) return failure('子代理执行服务尚未装配')

      try {
        const spawnResult = await port.spawn(
          {
            parentSessionId: invocationRef.sessionId,
            parentRunId: invocationRef.runId,
            invocation: {
              kind: 'task_tool',
              parentMessageId: invocationRef.messageId,
              parentToolCallId: invocationRef.toolCallId
            },
            profileId,
            task,
            ...(title !== undefined ? { title } : {}),
            workingDirectory: context.workingDir,
            isolation:
              profileId === BUILTIN_SUBAGENT_IDS.explore ||
              profileId === BUILTIN_SUBAGENT_IDS.critic
                ? 'readonly'
                : 'shared',
            background,
            ...(isSubagentWriteScope(writeScope) ? { writeScope } : {}),
            timeoutMs: SUBAGENT_WALL_CLOCK_TIMEOUT_MS,
            ...(modelOverride ? { modelOverride } : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {})
          },
          {
            invocationRef,
            ...(context.abortSignal ? { abortSignal: context.abortSignal } : {})
          }
        )
        // 表头暴露 childSessionId：父模型凭它对同一子代理发起 task_followup 续跑
        return buildSubagentToolResult(
          formatSubagentResultHeader({
            kind: 'task',
            profileId,
            nickname: spawnResult.nickname,
            childSessionId: spawnResult.childSessionId,
            childRunId: spawnResult.childRunId
          }),
          spawnResult
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return message.startsWith(WORKSPACE_CONFLICT_PREFIX) ? { success: false, output: message, error: message } : failure(message)
      }
    }
  }
}
