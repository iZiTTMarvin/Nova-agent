import React, { type ReactNode } from 'react'

/** 总览分区框架：标题行（标题 + 弱色数量 + 右侧操作槽）与发丝线分隔，内容由各分区自定。 */
export function OverviewSection({ title, count, trailing, children, ariaLabel }: {
  title: string
  count?: string
  trailing?: ReactNode
  children: ReactNode
  ariaLabel?: string
}) {
  return (
    <section className="session-status__section" aria-label={ariaLabel ?? title}>
      <div className="session-status__section-title">
        <span className="overview-section__heading">
          {title}
          {count !== undefined && <span className="overview-section__count">{count}</span>}
        </span>
        {trailing}
      </div>
      {children}
    </section>
  )
}