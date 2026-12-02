import type { ReactNode } from 'react'
import { Tooltip } from '@astryxdesign/core/Tooltip'
import { HelpCircleIcon } from '../../components/Icons'

/** 设置项补充说明的问号悬浮提示，独立文件避免 SettingsModal 静态拉入重型表单原语 */
export function SettingsHelpTip(props: { content: ReactNode; label?: string }) {
  return (
    <Tooltip content={props.content} placement="above" delay={120}>
      <button
        type="button"
        className="settings-help-tip"
        aria-label={props.label ?? '说明'}
      >
        <HelpCircleIcon size={13} aria-hidden="true" />
      </button>
    </Tooltip>
  )
}
