/**
 * 后台任务状态变更通知：按 sessionId 做 100ms 尾沿合并（每次变更重置计时），
 * 只发"集合已变化"信号，列表由 renderer 重拉 process:list 获取。
 */
export class ProcessChangeNotifier {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly send: (sessionId: string) => void,
    private readonly coalesceMs: number = 100
  ) {}

  notify(sessionId: string): void {
    const existing = this.timers.get(sessionId)
    if (existing !== undefined) clearTimeout(existing)
    this.timers.set(sessionId, setTimeout(() => {
      this.timers.delete(sessionId)
      this.send(sessionId)
    }, this.coalesceMs))
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }
}