/**
 * L3 原子行文案：等宽 [Icon] [Action] [Target]
 *
 * Action 用短英文动词（对齐 Cursor / Codex 轨迹观感），Target 为路径/命令/关键词等核心参数。
 */
import { countLines } from './toolDisplay'
import { isContentSummary } from '../../../shared/tool-input-sanitizer'

const TARGET_MAX = 72

function truncateTarget(text: string, maxLen = TARGET_MAX): string {
  if (text.length <= maxLen) return text
  return text.slice(0, maxLen - 3) + '...'
}

function basenameFromPath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const parts = normalized.split('/')
  return parts[parts.length - 1] || path
}

/**
 * L3 行目标紧凑化：工作区内的绝对路径显示为相对路径（正斜杠），
 * 避免 D:\visual_... 式全路径噪声；区外路径原样保留。
 */
export function compactPathForTrace(path: string, workspaceRoot?: string | null): string {
  if (!path || !workspaceRoot) return path
  const norm = path.replace(/\\/g, '/')
  const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!root) return path
  if (norm.toLowerCase().startsWith(root.toLowerCase() + '/')) {
    return norm.slice(root.length + 1)
  }
  return path
}

/** L3 行动作动词 */
export function getToolTraceAction(toolName: string): string {
  switch (toolName) {
    case 'read':
      return 'Read'
    case 'grep':
      return 'Grepped'
    case 'find':
      return 'Found'
    case 'ls':
      return 'Listed'
    case 'write':
      return 'Wrote'
    case 'edit':
      return 'Edited'
    case 'bash':
      return 'Ran'
    case 'web_search':
      return 'Searched'
    case 'web_fetch':
      return 'Fetched'
    case 'browser_open':
      return 'Opened page'
    case 'browser_observe':
      return 'Read page'
    case 'browser_act':
      return 'Acted on page'
    case 'browser_capture':
      return 'Captured page'
    case 'browser_close':
      return 'Closed page'
    case 'task':
      return 'Task'
    case 'task_followup':
      return 'Followup'
    case 'task_steer':
      return 'Steer'
    case 'task_wait':
      return 'Wait'
    case 'subagent_read':
      return 'Inspect'
    case 'batch_task':
      return 'Batch'
    case 'invoke_skill':
      return 'Skill'
    case 'todo_write':
      return 'Todos'
    case 'askQuestion':
      return 'Asked'
    case 'present_visualization':
      return 'Visualized'
    case 'save_plan':
      return 'Planned'
    case 'switch_mode':
      return 'Mode'
    case 'run_code':
      return 'Explored'
    case 'learning_context':
      return 'Context'
    case 'learning_checkpoint':
      return 'Checkpoint'
    case 'learning_assess':
      return 'Assessed'
    default:
      return toolName
  }
}

export type ToolGroupKind = 'explore' | 'write' | 'command' | 'web'

export function getToolGroupKind(toolName: string): ToolGroupKind | null {
  // 网页读取单独成组：混进“探索”会无法表达网页数量，也会打乱文件/目录/搜索的层级
  if (toolName === 'web_fetch') return 'web'
  if (
    toolName === 'read' ||
    toolName === 'grep' ||
    toolName === 'find' ||
    toolName === 'ls' ||
    toolName === 'web_search'
  ) {
    return 'explore'
  }
  if (toolName === 'write' || toolName === 'edit') {
    return 'write'
  }
  if (toolName === 'bash') {
    return 'command'
  }
  return null
}

/**
 * L3 行 Target：路径、命令前缀、搜索词等。
 * 工作区内路径紧凑为相对路径；过长截断；完整内容进 L4。
 */
export function getToolTraceTarget(
  toolName: string,
  args: Record<string, unknown>,
  workspaceRoot?: string | null
): string {
  const compact = (path: string): string => compactPathForTrace(path, workspaceRoot)
  switch (toolName) {
    case 'read': {
      const path = (args.path as string) || ''
      return path ? truncateTarget(compact(path)) : 'file'
    }
    case 'write': {
      const path = (args.path as string) || ''
      const lines = countLines(args.content)
      if (!path) return lines > 0 ? `file +${lines}` : 'file'
      return lines > 0
        ? truncateTarget(`${compact(path)} +${lines}`)
        : truncateTarget(compact(path))
    }
    case 'edit': {
      const path = (args.filePath as string) || (args.path as string) || ''
      const edits = args.edits
      let lines: number
      if (Array.isArray(edits)) {
        lines = edits.reduce((sum: number, e) => {
          const ot = e && typeof e === 'object' ? (e as Record<string, unknown>).oldText : ''
          return sum + countLines(ot)
        }, 0)
      } else {
        lines = Math.max(1, countLines(args.old))
      }
      if (!path) return `file ~${lines}`
      return truncateTarget(`${compact(path)} ~${lines}`)
    }
    case 'bash': {
      const command = (args.command as string) || ''
      return command ? truncateTarget(command) : 'command'
    }
    case 'grep': {
      const pattern = (args.pattern as string) || ''
      const path = (args.path as string) || ''
      if (!pattern) return 'pattern'
      return path
        ? truncateTarget(`${pattern} in ${compact(path)}`)
        : truncateTarget(pattern)
    }
    case 'find': {
      const pattern = (args.pattern as string) || ''
      return pattern ? truncateTarget(pattern) : 'files'
    }
    case 'ls': {
      const target = resolveDirectoryTarget((args.path as string) || '', workspaceRoot)
      return target.isRoot ? target.filename : truncateTarget(target.relPath)
    }
    case 'web_search': {
      const query = (args.query as string) || ''
      return query ? truncateTarget(query) : 'query'
    }
    case 'web_fetch':
      return truncateTarget(formatWebTarget(args.url))
    case 'browser_open': {
      const action = typeof args.action === 'string' ? args.action : ''
      const url = typeof args.url === 'string' ? args.url : ''
      const browserId = typeof args.browserId === 'string' ? args.browserId : ''
      if (action === 'open' && url) {
        try {
          return truncateTarget(new URL(url).hostname || url)
        } catch {
          return truncateTarget(url)
        }
      }
      const actionLabel: Record<string, string> = {
        back: '后退',
        forward: '前进',
        reload: '刷新',
        stop: '停止'
      }
      const target = actionLabel[action] || '页面'
      return browserId ? `${target} ${shortBrowserId(browserId)}` : target
    }
    case 'browser_observe': {
      const action = typeof args.action === 'string' ? args.action : 'snapshot'
      if (action === 'list') return '页面列表'
      const focus = args.focus
      if (focus && typeof focus === 'object') {
        const focusRecord = focus as Record<string, unknown>
        const role = typeof focusRecord.role === 'string' ? focusRecord.role : ''
        const name = typeof focusRecord.name === 'string' ? focusRecord.name : ''
        if (role && name) return truncateTarget(`${role}: ${name}`)
        if (name) return truncateTarget(name)
      }
      const browserId = typeof args.browserId === 'string' ? args.browserId : ''
      return browserId ? shortBrowserId(browserId) : ''
    }
    case 'browser_act': {
      const action = args.action
      if (!action || typeof action !== 'object') return ''
      const actionRecord = action as Record<string, unknown>
      const kind = typeof actionRecord.kind === 'string' ? actionRecord.kind : ''
      const ref = typeof actionRecord.ref === 'string' ? actionRecord.ref : ''
      const key = typeof actionRecord.key === 'string' ? actionRecord.key : ''
      const direction = actionRecord.direction === 'up' ? '向上' : '向下'
      const amount = actionRecord.amount === 'half-page' ? '半页' : '一页'
      const summary = kind === 'click'
        ? `点击 ${ref || '目标'}`
        : kind === 'fill'
          ? `填写 ${ref || '目标'}`
          : kind === 'select'
            ? `选择 ${ref || '目标'}`
            : kind === 'press'
              ? `按键 ${key || '目标'}`
              : kind === 'scroll'
                ? `${direction}滚动 ${amount}`
                : kind === 'viewport'
                  ? formatViewportTarget(actionRecord)
                  : '页面操作'
      return truncateTarget(summary)
    }
    case 'browser_capture': {
      const observation = args.observation
      const browserId = observation && typeof observation === 'object'
        ? (observation as Record<string, unknown>).browserId
        : undefined
      return typeof browserId === 'string' ? shortBrowserId(browserId) : ''
    }
    case 'browser_close': {
      const browserId = typeof args.browserId === 'string' ? args.browserId : ''
      return browserId ? shortBrowserId(browserId) : ''
    }
    case 'task': {
      const sub = (args.subagent_type as string) || ''
      const task = (args.task as string) || ''
      if (sub && task) return truncateTarget(`${sub}: ${task}`)
      if (sub) return truncateTarget(sub)
      return task ? truncateTarget(task) : 'subagent'
    }
    case 'task_followup': {
      const child = (args.child_session_id as string) || ''
      const task = (args.task as string) || ''
      const childDisplay = child.length > 8 ? `${child.slice(0, 8)}...` : child
      if (childDisplay && task) return truncateTarget(`${childDisplay}: ${task}`)
      if (childDisplay) return truncateTarget(childDisplay)
      return task ? truncateTarget(task) : 'subagent'
    }
    case 'task_wait': {
      const runIds = Array.isArray(args.run_ids)
        ? args.run_ids.filter((id): id is string => typeof id === 'string')
        : []
      if (args.all_unfinished === true) return '全部未完成子任务'
      return runIds.length > 0 ? `${runIds.length} 个子任务` : '子任务'
    }
    case 'subagent_read': {
      const child = (args.child_session_id as string) || ''
      const childDisplay = child.length > 12 ? `${child.slice(0, 12)}...` : child
      const operation = (args.operation as string) || 'inspect'
      return childDisplay ? `${childDisplay} (${operation})` : operation
    }
    case 'batch_task': {
      const items = Array.isArray(args.items) ? args.items : []
      const first =
        items[0] && typeof items[0] === 'object'
          ? (items[0] as Record<string, unknown>).task
          : ''
      const preview = typeof first === 'string' && first ? first : ''
      return items.length > 0
        ? truncateTarget(`${items.length} 项${preview ? `: ${preview}` : ''}`)
        : 'batch'
    }
    case 'invoke_skill': {
      const skill = (args.skill_name as string) || ''
      const task = (args.task as string) || ''
      if (skill && task) return truncateTarget(`${skill}: ${task}`)
      if (skill) return truncateTarget(skill)
      return task ? truncateTarget(task) : 'skill'
    }
    case 'save_plan': {
      const title = typeof args.title === 'string' ? args.title : ''
      const lines = countLines(args.content)
      return title
        ? truncateTarget(lines > 0 ? `${title} +${lines}` : title)
        : 'implementation plan'
    }
    case 'switch_mode': {
      const mode = typeof args.mode === 'string' ? args.mode : ''
      return mode ? truncateTarget(mode) : 'mode'
    }
    case 'present_visualization': {
      const title = typeof args.title === 'string' ? args.title.trim() : ''
      return title ? truncateTarget(title) : 'visual'
    }
    case 'run_code': {
      const description = typeof args.description === 'string' ? args.description : ''
      return description ? truncateTarget(description) : 'with code'
    }
    case 'learning_checkpoint': {
      const question = typeof args.question === 'string' ? args.question : ''
      return question ? truncateTarget(question) : 'checkpoint'
    }
    case 'learning_assess': {
      const summary = typeof args.summary === 'string' ? args.summary : ''
      return summary ? truncateTarget(summary) : 'assessment'
    }
    case 'learning_context':
      return '学习上下文'
    default: {
      // 兜底：尝试常见 path / command 字段
      const path = (args.path as string) || (args.filePath as string) || ''
      if (path) return truncateTarget(compact(path))
      const command = (args.command as string) || ''
      if (command) return truncateTarget(command)
      return ''
    }
  }
}

/**
 * 网页读取目标：只显示域名与路径。凭据、查询参数和片段不进入默认摘要；
 * 参数未到齐或不是可解析的 http(s) 网址时返回空串，由调用方显示中性文案。
 */
export function formatWebTarget(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return ''
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
  const path = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.host}${path}`
}

function shortBrowserId(browserId: string): string {
  return browserId.length > 14 ? `${browserId.slice(0, 14)}...` : browserId
}

function formatViewportTarget(action: Record<string, unknown>): string {
  const width = typeof action.width === 'number' ? action.width : null
  const height = typeof action.height === 'number' ? action.height : null
  const device = typeof action.device === 'string' ? action.device : ''
  if (width !== null && height !== null) {
    return `视口 ${width}×${height}${device ? `（${device}）` : ''}`
  }
  return '调整视口'
}

/** write/edit 预览文本（L4 按需挂载时用） */
export function getFileToolPreviewText(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'write' || toolName === 'save_plan') {
    return extractPreviewText(args.content)
  }
  if (toolName === 'edit') {
    const edits = args.edits
    if (Array.isArray(edits)) {
      return edits
        .map(e => {
          if (e && typeof e === 'object') {
            return extractPreviewText((e as Record<string, unknown>).newText)
          }
          return ''
        })
        .filter(Boolean)
        .join('\n\n')
    }
    return extractPreviewText(args.newText) || extractPreviewText(args.new) || ''
  }
  return ''
}

function extractPreviewText(value: unknown): string {
  if (typeof value === 'string') return value
  if (isContentSummary(value)) {
    return value.content_head + '\n\n... [摘要] ...\n\n' + value.content_tail
  }
  return ''
}

/**
 * L3 行中文动作：只说明“要做什么”，不暗示结果。
 * 运行中、等待授权、失败等真实结果统一由 toolOutcome 投影表达，避免动作与状态互相矛盾。
 */
export function getToolTraceActionChinese(toolName: string): string {
  switch (toolName) {
    case 'read':
      return '读取'
    case 'grep':
      return '搜索'
    case 'find':
      return '查找'
    case 'ls':
      return '列出'
    case 'write':
      return '写入'
    case 'edit':
      return '编辑'
    case 'bash':
      return '执行'
    case 'web_search':
      return '搜索'
    case 'web_fetch':
      return '读取网页'
    case 'browser_open':
      return '打开网页'
    case 'browser_observe':
      return '读取页面'
    case 'browser_act':
      return '操作页面'
    case 'browser_capture':
      return '截取页面'
    case 'browser_close':
      return '关闭页面'
    case 'task':
      return '委托'
    case 'task_followup':
      return '续跑'
    case 'task_wait':
      return '等待'
    case 'subagent_read':
      return '回读'
    case 'batch_task':
      return '批处理'
    case 'invoke_skill':
      return '调用技能'
    case 'todo_write':
      return '更新待办'
    case 'askQuestion':
      return '提问'
    case 'present_visualization':
      return '可视化'
    case 'save_plan':
      return '保存计划'
    case 'switch_mode':
      return '切换模式'
    case 'run_code':
      return '代码探索'
    case 'learning_context':
      return '读取学习上下文'
    case 'learning_checkpoint':
      return '保存核对点'
    case 'learning_assess':
      return '提交评估'
    default:
      return getToolTraceAction(toolName)
  }
}

export interface FilePathParts {
  filename: string
  dir: string
  ext: string
}

/** 拆解路径为文件名、目录前缀与扩展名 */
export function splitFilePath(path: string, workspaceRoot?: string | null): FilePathParts {
  if (!path) return { filename: '', dir: '', ext: '' }
  const relPath = compactPathForTrace(path, workspaceRoot)
  const norm = relPath.replace(/\\/g, '/')
  const lastSlash = norm.lastIndexOf('/')
  if (lastSlash === -1) {
    const ext = norm.includes('.') ? norm.split('.').pop()?.toLowerCase() || '' : ''
    return { filename: norm, dir: '', ext }
  }
  const dir = norm.slice(0, lastSlash + 1)
  const filename = norm.slice(lastSlash + 1)
  const ext = filename.includes('.') ? filename.split('.').pop()?.toLowerCase() || '' : ''
  return { filename, dir, ext }
}

/** 目录行里代替 "." 或工作区绝对路径的可读名称 */
export const WORKSPACE_ROOT_LABEL = '项目根目录'

export interface DirectoryTarget {
  /** 指向工作区根目录（"."、空路径或等于工作区路径） */
  isRoot: boolean
  /** 相对工作区的目录路径，根目录为空串 */
  relPath: string
  filename: string
  dir: string
}

/** 目录类工具（ls）的目标拆解：根目录统一显示为名称，其余沿用「目录名 + 上级路径」 */
export function resolveDirectoryTarget(path: string, workspaceRoot?: string | null): DirectoryTarget {
  const compacted = compactPathForTrace(path || '.', workspaceRoot).replace(/\\/g, '/')
  // 单独的 "/" 是文件系统根，不能被去尾斜杠后误判为工作区根
  const trimmed = compacted === '/' ? compacted : compacted.replace(/\/+$/, '')
  const root = workspaceRoot?.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const isRoot =
    trimmed === '' || trimmed === '.' || (root !== undefined && trimmed.toLowerCase() === root)
  if (isRoot) return { isRoot: true, relPath: '', filename: WORKSPACE_ROOT_LABEL, dir: '' }
  const { filename, dir } = splitFilePath(trimmed)
  return { isRoot: false, relPath: trimmed, filename, dir }
}

export function getReadPreviewLocation(
  toolName: string,
  args: Record<string, unknown>
): { startLine: number; endLine?: number } | null {
  if (toolName !== 'read') return null
  const hasOffset = typeof args.offset === 'number' && Number.isFinite(args.offset)
  const hasLimit = typeof args.limit === 'number' && Number.isFinite(args.limit)
  if (!hasOffset && !hasLimit) return null
  const startLine = Math.max(0, Math.floor(hasOffset ? args.offset as number : 0)) + 1
  if (!hasLimit) return { startLine }
  const lineCount = Math.max(1, Math.floor(args.limit as number))
  return { startLine, endLine: startLine + lineCount - 1 }
}

export interface EditDiffSummary {
  additions: number
  deletions: number
  firstChangedLine: number | null
}

export function getEditDiffSummary(toolName: string, result?: string): EditDiffSummary | null {
  if (toolName !== 'edit' || !result || result.includes('[...truncated,')) return null
  const patch = result.match(/(?:^|\n)--- patch ---\n([\s\S]*?)(?=\n--- snippet ---|$)/)?.[1]
  const diff = patch ?? result
  const firstHunk = diff.search(/^@@ /m)
  const lines = (firstHunk < 0 ? diff : diff.slice(firstHunk)).split('\n')
  let additions = 0
  let deletions = 0
  for (const line of lines) {
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  if (additions === 0 && deletions === 0) return null
  const firstChangedLineText = result.match(/首个变更行:\s*(\d+)/)?.[1]
  return {
    additions,
    deletions,
    firstChangedLine: firstChangedLineText ? Number(firstChangedLineText) : null
  }
}

export interface ToolGroupHeaderInfo {
  kind: ToolGroupKind
  title: string
  summaryText: string
  fullSummary: string
}

/** 结构化提取聚合组头部信息（标题、统计与分类） */
export function getToolGroupHeaderInfo(
  blocks: Array<{ toolName?: string }>,
  fallbackToolName?: string
): ToolGroupHeaderInfo | null {
  if (blocks.length === 0) return null
  const names = blocks.map(block => block.toolName ?? fallbackToolName ?? '')
  const groupKind = names.length > 0 ? getToolGroupKind(names[0]) : null
  if (!groupKind || !names.every(name => getToolGroupKind(name) === groupKind)) {
    return null
  }

  if (groupKind === 'web') {
    const summaryText = `${blocks.length} 次`
    return { kind: 'web', title: '读取网页', summaryText, fullSummary: `读取网页 ${summaryText}` }
  }

  // 纯网页搜索组直接按次数表达；混有文件、目录或本地搜索时仍分类计数
  if (groupKind === 'explore' && names.every(name => name === 'web_search')) {
    const summaryText = `${blocks.length} 次`
    return { kind: 'explore', title: '搜索', summaryText, fullSummary: `搜索 ${summaryText}` }
  }

  if (groupKind === 'explore') {
    const fileCount = names.filter(name => name === 'read').length
    const directoryCount = names.filter(name => name === 'ls').length
    const searchCount = names.filter(
      name => name === 'grep' || name === 'find' || name === 'web_search'
    ).length
    const parts: string[] = []
    if (searchCount > 0) parts.push(`${searchCount} 搜索`)
    if (fileCount > 0) parts.push(`${fileCount} 文件`)
    if (directoryCount > 0) parts.push(`${directoryCount} 目录`)
    const summaryText = parts.join(' ') || `${blocks.length} 项探索`
    const title = '探索'
    const fullSummary = `${title} ${summaryText}`
    return { kind: 'explore', title, summaryText, fullSummary }
  }

  if (groupKind === 'write') {
    const writeCount = names.filter(name => name === 'write').length
    const editCount = names.filter(name => name === 'edit').length
    const parts: string[] = []
    if (writeCount > 0) parts.push(`${writeCount} 写入`)
    if (editCount > 0) parts.push(`${editCount} 编辑`)
    const summaryText = parts.join(' ') || `${blocks.length} 文件`
    const title = '写入'
    const fullSummary = `${title} ${summaryText}`
    return { kind: 'write', title, summaryText, fullSummary }
  }

  const title = '运行'
  const summaryText = `${blocks.length} 条命令`
  const fullSummary = `${title} ${summaryText}`
  return { kind: 'command', title, summaryText, fullSummary }
}

/** 摘要组折叠头：整句中文，展开后仍用各行英文短动词。 */
export function getToolGroupHeadline(
  blocks: Array<{ toolName?: string }>,
  fallbackToolName?: string
): string | null {
  const info = getToolGroupHeaderInfo(blocks, fallbackToolName)
  return info ? info.fullSummary : null
}

/** 聚合行：整句中文摘要进 action；无摘要时回退到单工具 L3 文案。 */
export function getToolGroupTraceParts(
  toolName: string,
  blocks: Array<{ toolName?: string; arguments?: Record<string, unknown> }>
): { action: string; target: string; suffix: string } {
  const info = getToolGroupHeaderInfo(blocks, toolName)
  if (info) {
    return {
      action: info.title,
      target: info.summaryText,
      suffix: ''
    }
  }

  const count = blocks.length
  const firstArgs = blocks[0]?.arguments ?? {}
  const action = getToolTraceAction(toolName)

  switch (toolName) {
    case 'read': {
      const path = (firstArgs.path as string) || ''
      const name = path ? basenameFromPath(path) : 'file'
      return {
        action,
        target: name,
        suffix: count >= 2 ? `等 ${count} 个文件` : ''
      }
    }
    case 'grep': {
      const pattern = (firstArgs.pattern as string) || ''
      return {
        action,
        target: pattern ? truncateTarget(pattern, 40) : 'pattern',
        suffix: count >= 2 ? `等 ${count} 次` : ''
      }
    }
    case 'find': {
      const pattern = (firstArgs.pattern as string) || ''
      return {
        action,
        target: pattern ? truncateTarget(pattern, 40) : 'files',
        suffix: count >= 2 ? `等 ${count} 次` : ''
      }
    }
    case 'ls': {
      const path = (firstArgs.path as string) || ''
      const name = path ? basenameFromPath(path) : '.'
      return {
        action,
        target: name,
        suffix: count >= 2 ? `等 ${count} 个目录` : ''
      }
    }
    case 'web_search': {
      const query = (firstArgs.query as string) || ''
      return {
        action,
        target: query ? truncateTarget(query, 40) : 'query',
        suffix: count >= 2 ? `等 ${count} 次` : ''
      }
    }
    default:
      return {
        action,
        target: '',
        suffix: count >= 2 ? `等 ${count} 次` : ''
      }
  }
}

/** 活动组的一项；toolName 缺省表示一段思考 */
export interface ActivityHeadlineEntry {
  toolName?: string
  arguments?: Record<string, unknown>
  status?: 'running' | 'success' | 'error'
}

export interface RunningActivityHeadline {
  action: string
  target: string
}

export function getRunningActivityHeadline(
  entries: ReadonlyArray<ActivityHeadlineEntry>,
  workspaceRoot?: string | null
): RunningActivityHeadline | null {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]
    if (!entry.toolName || entry.status !== 'running') continue
    const args = entry.arguments ?? {}
    const isFileTool = entry.toolName === 'read' || entry.toolName === 'write' || entry.toolName === 'edit'
    const filePath = isFileTool ? (args.path as string) || (args.filePath as string) || '' : ''
    return {
      action: `正在${getToolTraceActionChinese(entry.toolName)}`,
      target: filePath
        ? compactPathForTrace(filePath, workspaceRoot)
        : getToolTraceTarget(entry.toolName, args, workspaceRoot)
    }
  }
  return null
}

interface ActivityCategory {
  key: string
  /** 按文件计数的类别用路径去重；同一文件反复读写只算一次 */
  countsFiles: boolean
  format: (count: number) => string
}

function getActivityCategory(toolName: string): ActivityCategory {
  switch (toolName) {
    case 'bash':
      return { key: 'bash', countsFiles: false, format: n => `执行了 ${n} 次工具调用` }
    case 'read':
      return { key: 'read', countsFiles: true, format: n => `读取了 ${n} 个文件` }
    case 'write':
      return { key: 'write', countsFiles: true, format: n => `写入了 ${n} 个文件` }
    case 'edit':
      return { key: 'edit', countsFiles: true, format: n => `编辑了 ${n} 个文件` }
    case 'ls':
      return { key: 'ls', countsFiles: false, format: n => `查看了 ${n} 个目录` }
    case 'grep':
    case 'find':
      return { key: 'search', countsFiles: false, format: n => `查找了 ${n} 次文件` }
    case 'web_search':
      return { key: 'web_search', countsFiles: false, format: n => `搜索了 ${n} 次网页` }
    case 'web_fetch':
      return { key: 'web_fetch', countsFiles: false, format: n => `读取了 ${n} 个网页` }
    default: {
      const action = getToolTraceActionChinese(toolName)
      return { key: toolName, countsFiles: false, format: n => `${action} ${n} 次` }
    }
  }
}

const ACTIVITY_HEADLINE_MAX_PARTS = 3

/**
 * 活动组折叠头整句：按首次出现顺序列出各类动作的数量，超出部分合并为「另有 N 项」。
 * 有工具时不提思考（思考是工具调用的前置，计入只会拉长标题）；只有思考时显示思考次数。
 */
export function getActivityHeadline(entries: ReadonlyArray<ActivityHeadlineEntry>): string {
  const categories = new Map<string, { category: ActivityCategory; calls: number; files: Set<string> }>()
  let thinkingCount = 0

  entries.forEach((entry, position) => {
    if (!entry.toolName) {
      thinkingCount++
      return
    }
    const category = getActivityCategory(entry.toolName)
    let bucket = categories.get(category.key)
    if (!bucket) {
      bucket = { category, calls: 0, files: new Set() }
      categories.set(category.key, bucket)
    }
    bucket.calls++
    if (category.countsFiles) {
      const args = entry.arguments ?? {}
      const path = (args.path as string) || (args.filePath as string) || ''
      bucket.files.add(path ? path.replace(/\\/g, '/') : `#${position}`)
    }
  })

  if (categories.size === 0) return `思考 ${thinkingCount} 次`

  const buckets = [...categories.values()]
  const parts = buckets
    .slice(0, ACTIVITY_HEADLINE_MAX_PARTS)
    .map(({ category, calls, files }) => category.format(category.countsFiles ? files.size : calls))
  const rest = buckets
    .slice(ACTIVITY_HEADLINE_MAX_PARTS)
    .reduce((sum, bucket) => sum + bucket.calls, 0)
  if (rest > 0) parts.push(`另有 ${rest} 项`)
  return parts.join('，')
}
