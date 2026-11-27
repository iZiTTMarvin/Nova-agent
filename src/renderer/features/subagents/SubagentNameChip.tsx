import React from 'react'
import { resolveNicknameHue } from '../../../shared/subagents/presentation'
import './SubagentNameChip.css'

export interface SubagentNameChipProps {
  nickname: string
  /** 提供点击回调时渲染为按钮；缺省时渲染为 span，避免在列表行按钮内部嵌套按钮。 */
  onClick?: React.MouseEventHandler<HTMLButtonElement>
  active?: boolean
  ariaCurrent?: React.AriaAttributes['aria-current']
  title?: string
  ariaLabel?: string
  className?: string
}

/** 子代理名字的唯一展示胶囊；色相由共享词表规则决定，不可交互场景退化为 span。 */
export const SubagentNameChip: React.FC<SubagentNameChipProps> = ({
  nickname,
  onClick,
  active = false,
  ariaCurrent,
  title,
  ariaLabel,
  className
}) => {
  const hue = resolveNicknameHue(nickname)
  const interactive = onClick !== undefined
  const classes = [
    'subagent-name-chip',
    interactive ? 'subagent-name-chip--interactive' : '',
    active ? 'subagent-name-chip--active' : '',
    className ?? ''
  ]
    .filter(Boolean)
    .join(' ')

  if (interactive) {
    return (
      <button
        type="button"
        className={classes}
        data-hue={hue}
        onClick={onClick}
        aria-current={ariaCurrent ?? (active ? 'true' : undefined)}
        title={title}
        aria-label={ariaLabel}
      >
        {nickname}
      </button>
    )
  }

  return (
    <span
      className={classes}
      data-hue={hue}
      aria-current={ariaCurrent ?? (active ? 'true' : undefined)}
      title={title}
      aria-label={ariaLabel}
    >
      {nickname}
    </span>
  )
}
