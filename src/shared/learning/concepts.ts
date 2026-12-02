const CONCEPT_ALIASES = {
  '进程间通信': ['ipc', 'inter process communication', 'interprocesscommunication'],
  'SQLite 事务': ['sqlite事务', 'sqlite transaction', 'sqlitetransaction', '事务', 'transaction'],
  '数据持久化': ['持久化', 'data persistence', 'persistence'],
  '状态管理': ['state management', 'statemanagement'],
  '缓存': ['cache', 'caching'],
  '上下文压缩': ['context compression', 'compaction'],
  '权限控制': ['permission', 'authorization', 'access control'],
  '并发控制': ['concurrency', 'concurrency control'],
  '错误恢复': ['error recovery', 'recovery'],
  '生命周期': ['lifecycle'],
  '事件驱动': ['event driven', 'eventdriven'],
  '数据流': ['data flow', 'dataflow'],
  '依赖注入': ['dependency injection', 'di'],
  '网络请求': ['network request', 'http'],
  '身份验证': ['authentication', 'auth'],
  '文件系统': ['file system', 'filesystem', 'fs'],
  '流式处理': ['streaming', 'stream processing'],
  '消息队列': ['message queue', 'mq'],
  '测试策略': ['test strategy', 'testing'],
  '响应式渲染': ['reactive rendering', 'reactivity']
} as const

export const LEARNING_CONCEPT_VOCABULARY: readonly string[] = Object.keys(CONCEPT_ALIASES)

function conceptKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_\-—–·/\\]+/g, '')
}

const CANONICAL_BY_ALIAS = new Map<string, string>()
for (const [canonical, aliases] of Object.entries(CONCEPT_ALIASES)) {
  CANONICAL_BY_ALIAS.set(conceptKey(canonical), canonical)
  for (const alias of aliases) CANONICAL_BY_ALIAS.set(conceptKey(alias), canonical)
}

/** 只接受受控概念；未知短语丢弃，避免跨项目被近义词无限分裂。 */
export function normalizeLearningConcept(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null
  return CANONICAL_BY_ALIAS.get(conceptKey(value)) ?? null
}

export function normalizeLearningConcepts(values: readonly unknown[], limit = 3): string[] {
  const concepts: string[] = []
  for (const value of values) {
    const canonical = normalizeLearningConcept(value)
    if (canonical && !concepts.includes(canonical)) concepts.push(canonical)
    if (concepts.length >= limit) break
  }
  return concepts
}
