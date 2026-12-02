/**
 * 后台任务展示与日志的共享契约。主进程组装、渲染层消费；
 * 不含 PID、owner、source、checkpoint 等内部字段。
 */

export type ProcessSessionState = 'running' | 'exited'

export interface ProcessSummary {
  ref: string
  /** 命令原文，超过 2000 字符截断 */
  command: string
  state: ProcessSessionState
  exitCode: number | null
  /** 经界面/用户请求终止；Windows 强杀仍会报非零退出码，展示按“已停止”而非失败 */
  stoppedByUser: boolean
  destructive: boolean
  startedAt: number
  endedAt: number | null
}

export interface ProcessLogView {
  state: ProcessSessionState
  exitCode: number | null
  stoppedByUser: boolean
  /** 滚动尾窗（最多 2000 行 / 50 KiB）的内容；不推进任何读取游标 */
  text: string
  /** 窗口末尾对应的累计字符偏移 */
  endOffset: number
  /** 更早的输出已被窗口滚动丢弃 */
  droppedEarly: boolean
  /** 记录已退出且输出被完整读取过，内存副本已释放 */
  released: boolean
}