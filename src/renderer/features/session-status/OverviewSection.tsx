import React, { useState, type ReactNode } from 'react'
import { ChevronIcon } from '../../components/Icons'

/** 总览分区框架：可折叠标题行（标题 + 弱色数量 + 箭头）与发丝线分隔，内容由各分区自定。 */
export function OverviewSection({ title, count, trailing, children, ariaLabel }: {
  title: string
  count?: ReactNode
  /** 右侧操作槽，仅在分区展开时显示 */
  trailing?: ReactNode
  children: ReactNode
  ariaLabel?: string
}) {
  const [open, setOpen] = useState(true)
  return (
    <section className="session-status__section" aria-label={ariaLabel ?? title}>
      <div className="session-status__section-title">
        <button
          type="button"
          className="overview-section__toggle"
          aria-expanded={open}
          onClick={() => setOpen(value => !value)}
        >
          <span className="overview-section__heading">
            {title}
            {count !== undefined && <span className="overview-section__count">{count}</span>}
          </span>
          <ChevronIcon size={12} direction={open ? 'down' : 'right'} className="overview-section__chevron" />
        </button>
        {open && trailing}
      </div>
      {open && children}
    </section>
  )
}
