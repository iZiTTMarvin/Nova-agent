import React from 'react'
import type { ProcessSessionState } from '../../../shared/process'
import { CheckIcon, CloseIcon, SpinnerIcon } from '../../components/Icons'

/** 后台任务状态符号：品牌色运行 / 绿成功 / 红失败 / 灰已停止（用户终止或退出码为空）。 */
export function ProcessStatusSymbol({ state, exitCode, stoppedByUser = false }: {
  state: ProcessSessionState
  exitCode: number | null
  stoppedByUser?: boolean
}) {
  if (state === 'running') {
    return <SpinnerIcon size={16} className="process-symbol process-symbol--running" />
  }
  if (stoppedByUser || exitCode === null) {
    return <span className="process-symbol process-symbol--stopped" aria-hidden="true">−</span>
  }
  if (exitCode === 0) {
    return <CheckIcon size={16} className="process-symbol process-symbol--success" />
  }
  return <CloseIcon size={16} className="process-symbol process-symbol--error" />
}