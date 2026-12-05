/**
 * todoWriteTool — 会话级任务列表写入工具
 *
 * 模型通过本工具把"当前计划"显式外化为会话级持久化状态。
 * 每次调用都是全量替换：模型在每一步里都拥有完整全图，避免"刚才是不是已经把这条加进去了"的歧义。
 *
 * 设计要点：
 * - executionMode: 'parallel'、isConcurrencySafe: true（纯内存写，无副作用）
 * - normalize 兜底：缺失字段补默认值、空 content 丢弃、非法 status 降级
 * - 写入只走 sessionStore.updateTodos；事件通过 eventBus.emit 一次性发出（含 view）
 * - 输出 JSON 与 kilocode 对齐，方便模型复用既有阅读习惯
 */
import type { ToolExecutor, ToolContext, ToolResult } from './types'
import type { TodoItem, TodoViewInfo } from '../../shared/todo/types'
import { normalizeTodos } from '../../shared/todo/normalize'
import { calculateTodoView } from './todoView'
import { TODO_WRITE_DESCRIPTION } from './todoWriteDescription'

export { normalizeTodos } from '../../shared/todo/normalize'

function formatTodosOutput(todos: TodoItem[]): string {
  if (todos.length === 0) {
    return 'Todo list updated (empty).'
  }
  return JSON.stringify(todos, null, 2)
}

/**
 * 构造 todo_write 工具的执行器
 *
 * 注意：executionMode/parameters 字段是常量，但 description 必须在文件加载时
 * 拿到 TODO_WRITE_DESCRIPTION 字符串（避免循环依赖）。
 */
export const todoWriteTool: ToolExecutor = {
  name: 'todo_write',
  description: TODO_WRITE_DESCRIPTION,
  executionMode: 'parallel',
  isConcurrencySafe: () => true,
  parameters: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        description: 'The complete updated todo list (full replacement every time)',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'Task description' },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed', 'cancelled'],
              description: 'Task status'
            },
            priority: {
              type: 'string',
              enum: ['high', 'medium', 'low'],
              description: 'Priority'
            }
          },
          required: ['content', 'status', 'priority']
        }
      }
    },
    required: ['todos']
  },

  async execute(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const sessionStore = context.sessionStore
    const sessionId = context.sessionId
    const eventBus = context.eventBus

    if (!sessionStore || !sessionId || !eventBus) {
      // 没有会话上下文（旧调用方漏传）→ 兜底为 no-op，避免主循环崩溃
      return {
        success: true,
        output: JSON.stringify({ ok: true, skipped: true, reason: 'no session context' }, null, 2)
      }
    }

    const todos = normalizeTodos(args.todos)
    const runId = context.runId ?? context.invocationRef?.runId ?? null
    const meta = runId ? { runId } : undefined
    // 一次 update 同时拿到写入前快照（previousTodos）与写入后持久化结果，
    // 避免之前 getTodos + updateTodos 造成的双次读盘。
    const result = meta
      ? sessionStore.updateTodos(sessionId, todos, meta)
      : sessionStore.updateTodos(sessionId, todos)
    if (!result) {
      return {
        success: true,
        output: JSON.stringify({ ok: true, skipped: true, reason: 'session not found' }, null, 2)
      }
    }
    const view: TodoViewInfo = calculateTodoView(result.previousTodos, todos)

    // 写一次 store、emit 一次事件；顺序固定：先写后广播，
    // 保证订阅方拿到 view 时 store 已落盘（renderer 读 view 不需要再回查）
    eventBus.emit({
      type: 'todos_updated',
      sessionId,
      todos,
      view,
      ...(meta ? { meta } : {})
    })

    return {
      success: true,
      output: formatTodosOutput(todos)
    }
  }
}
