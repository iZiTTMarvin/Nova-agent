import type {
  PermissionCapabilityCeiling,
  ToolEffect,
  ToolPermissionDescriptor
} from './types'

const FILESYSTEM_READ: ToolPermissionDescriptor = {
  effects: ['filesystem.read'],
  pathScope: 'dynamic'
}

const DESCRIPTORS: Record<string, ToolPermissionDescriptor> = {
  ls: FILESYSTEM_READ,
  read: FILESYSTEM_READ,
  grep: FILESYSTEM_READ,
  find: FILESYSTEM_READ,
  archive_read: { effects: ['filesystem.read'], pathScope: 'none' },
  history_read: { effects: ['filesystem.read'], pathScope: 'none' },
  subagent_read: { effects: ['filesystem.read'], pathScope: 'none' },
  memory_search: { effects: ['filesystem.read'], pathScope: 'none' },
  memory_read: { effects: ['filesystem.read'], pathScope: 'none' },
  memory_manage: { effects: ['session.write'], pathScope: 'none' },
  code_context: { effects: ['filesystem.read'], pathScope: 'none' },
  write: { effects: ['filesystem.write'], pathScope: 'dynamic' },
  edit: {
    effects: ['filesystem.read', 'filesystem.write'],
    pathScope: 'dynamic'
  },
  bash: { effects: ['shell.execute'], pathScope: 'none', risk: 'dynamic' },
  shell_session: {
    effects: ['shell.execute', 'process.control'],
    pathScope: 'none',
    risk: 'dynamic'
  },
  web_search: { effects: ['network.read'], pathScope: 'none' },
  web_fetch: { effects: ['network.read'], pathScope: 'none' },
  browser_observe: { effects: ['network.read'], pathScope: 'none' },
  browser_capture: { effects: ['network.read'], pathScope: 'none' },
  browser_open: { effects: ['network.write'], pathScope: 'none' },
  browser_act: { effects: ['network.write'], pathScope: 'none' },
  browser_close: { effects: ['network.write'], pathScope: 'none' },
  run_code: { effects: [], pathScope: 'none' },
  todo_write: { effects: ['session.write'], pathScope: 'none' },
  askQuestion: { effects: ['session.write'], pathScope: 'none' },
  present_evidence: { effects: ['session.write'], pathScope: 'none' },
  load_tools: { effects: ['session.write'], pathScope: 'none' },
  save_plan: {
    effects: ['filesystem.write'],
    pathScope: 'workspace',
    planArtifact: true
  },
  switch_mode: { effects: ['mode.transition'], pathScope: 'none' },
  task: { effects: ['orchestration'], pathScope: 'none' },
  task_followup: { effects: ['orchestration'], pathScope: 'none' },
  task_steer: { effects: ['orchestration'], pathScope: 'none' },
  task_wait: { effects: ['orchestration'], pathScope: 'none' },
  batch_task: { effects: ['orchestration'], pathScope: 'none' },
  invoke_skill: { effects: ['orchestration'], pathScope: 'none' },
  agent_list: { effects: [], pathScope: 'none' },
  model_list: { effects: [], pathScope: 'none' },
  learning_context: { effects: ['filesystem.read'], pathScope: 'none' },
  learning_checkpoint: { effects: ['session.write'], pathScope: 'none' },
  learning_assess: { effects: ['session.write'], pathScope: 'none' }
}

export const MCP_TOOL_PREFIX = 'mcp__'

const MCP_QUALIFIED_TOOL_PATTERN = /^mcp__([a-z0-9][a-z0-9_-]{0,48})__([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})$/

const MCP_EXTERNAL_TOOL_DESCRIPTOR: ToolPermissionDescriptor = {
  effects: ['network.write'],
  pathScope: 'none'
}

export function isMcpToolName(toolName: string): boolean {
  return MCP_QUALIFIED_TOOL_PATTERN.test(toolName)
}

export function parseMcpToolName(toolName: string): { serverId: string; remoteName: string } | null {
  const match = MCP_QUALIFIED_TOOL_PATTERN.exec(toolName)
  if (!match) return null
  return { serverId: match[1]!, remoteName: match[2]! }
}

export function getToolPermissionDescriptor(
  toolName: string
): ToolPermissionDescriptor | undefined {
  if (isMcpToolName(toolName)) {
    return MCP_EXTERNAL_TOOL_DESCRIPTOR
  }
  return DESCRIPTORS[toolName]
}

/** 含文件写入、Shell 执行或网络写入即视为写能力，供子代理 profile 收窄。 */
export function toolHasWriteCapability(toolName: string): boolean {
  const descriptor = getToolPermissionDescriptor(toolName)
  if (!descriptor) return false
  return (
    descriptor.effects.includes('filesystem.write') ||
    descriptor.effects.includes('shell.execute') ||
    descriptor.effects.includes('network.write')
  )
}

const READ_ONLY_FORBIDDEN_EFFECTS = new Set<ToolEffect>([
  'filesystem.write',
  'shell.execute',
  'process.control',
  'orchestration',
  'network.write'
])

export function effectsExceedCapabilityCeiling(
  effects: readonly ToolEffect[],
  ceiling: PermissionCapabilityCeiling | null | undefined
): boolean {
  return ceiling === 'read_only' && effects.some(effect => READ_ONLY_FORBIDDEN_EFFECTS.has(effect))
}

export function isToolAvailableWithinCapabilityCeiling(
  toolName: string,
  ceiling: PermissionCapabilityCeiling | null | undefined
): boolean {
  if (ceiling !== 'read_only') return true
  const descriptor = getToolPermissionDescriptor(toolName)
  if (!descriptor) return false
  // shell_session 仍需暴露 read；write / interrupt / stop 会按动态 effects 被硬边界拒绝。
  if (toolName === 'shell_session') return true
  return !effectsExceedCapabilityCeiling(descriptor.effects, ceiling)
}
