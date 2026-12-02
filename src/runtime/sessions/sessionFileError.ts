import type { SessionLoadErrorCategory } from '../../shared/session/loadError'

/** 会话文件无法读取；category 供列表与打开会话展示原因 */
export class SessionFileError extends Error {
  constructor(
    readonly category: SessionLoadErrorCategory,
    message: string
  ) {
    super(message)
    this.name = 'SessionFileError'
  }
}
