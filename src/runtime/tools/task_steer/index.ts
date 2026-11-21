import { createHash } from 'node:crypto'
import type { SpawnSubagentPort } from '../../subagents'
import type { ToolExecutor } from '../types'

export function createTaskSteerTool(getPort: () => SpawnSubagentPort | undefined): ToolExecutor {
  return {
    name: 'task_steer',
    description: 'Send an instruction to a running subagent for its next safe boundary. Use it to correct course or ask an obsolete task to wrap up. Returns immediately. Use task_followup if the child has finished.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        child_session_id: { type: 'string' },
        instruction: { type: 'string' },
        expected_run_id: { type: 'string' }
      },
      required: ['child_session_id', 'instruction']
    },
    executionMode: 'sequential',
    async execute(args, context) {
      const { child_session_id, instruction, expected_run_id, ...extra } = args
      if (Object.keys(extra).length || typeof child_session_id !== 'string' || !child_session_id.trim() ||
          typeof instruction !== 'string' || !instruction.trim() ||
          (expected_run_id !== undefined && (typeof expected_run_id !== 'string' || !expected_run_id.trim()))) {
        return { success: false, output: '', error: 'task_steer 参数不合法' }
      }
      const invocation = context.invocationRef
      const port = getPort()
      if (!invocation || !port?.steerActiveChild) {
        return { success: false, output: '', error: '子任务引导服务或工具调用身份不可用' }
      }
      const submissionId = createHash('sha256').update(JSON.stringify(invocation)).digest('hex')
      const outcome = port.steerActiveChild({
        parentSessionId: invocation.sessionId,
        childSessionId: child_session_id.trim(),
        content: instruction.trim(),
        expectedRunId: expected_run_id,
        actor: 'parent_agent',
        submissionId
      })
      return { success: outcome.status !== 'not_steerable', output: JSON.stringify(outcome) }
    }
  }
}
