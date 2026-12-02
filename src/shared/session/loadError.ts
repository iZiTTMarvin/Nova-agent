/** 会话无法读取的原因类别；列表展示与打开会话共用这一份定义 */
export type SessionLoadErrorCategory =
  | 'corrupt-metadata'
  | 'corrupt-messages'
  | 'version-too-new'
  | 'io-error'

export interface SessionLoadError {
  category: SessionLoadErrorCategory
  /** 供日志与诊断的原始原因 */
  message: string
}

/** 面向用户的一句话原因 */
export const SESSION_LOAD_ERROR_LABELS: Record<SessionLoadErrorCategory, string> = {
  'corrupt-metadata': '会话记录的元数据已损坏',
  'corrupt-messages': '会话记录的消息文件已损坏',
  'version-too-new': '这段会话由更新版本的 Nova 创建，当前版本无法打开',
  'io-error': '会话记录读写失败，可稍后重试'
}

/** load-session 读不出会话时的结果形状；成功时仍是 SessionDetail */
export interface SessionLoadFailure {
  loadError: SessionLoadError
}

export function isSessionLoadFailure(value: unknown): value is SessionLoadFailure {
  if (typeof value !== 'object' || value === null || !('loadError' in value)) return false
  const error = value.loadError
  return typeof error === 'object' && error !== null &&
    'category' in error && typeof error.category === 'string' &&
    Object.hasOwn(SESSION_LOAD_ERROR_LABELS, error.category) &&
    'message' in error && typeof error.message === 'string'
}

/** 只关心成功结果的调用方使用：读不出会话即抛错，错误文案是用户可读的原因 */
export function assertSessionDetail(result: import('./types').SessionDetail | SessionLoadFailure): import('./types').SessionDetail {
  if (isSessionLoadFailure(result)) {
    throw new Error(SESSION_LOAD_ERROR_LABELS[result.loadError.category])
  }
  return result
}
