import { useEffect, useState } from 'react'
import { Popover } from '@astryxdesign/core/Popover'
import { ChevronDownIcon, ClockIcon, SearchIcon } from '../../components/Icons'
import { RecentChanges } from './RecentChanges'

interface RecentChangesChipProps {
  sessionId: string
  disabled: boolean
}

/** 学习输入区底部延伸条上的按需入口；未展开时不挂载列表也不触发查询。 */
export function RecentChangesChip({ sessionId, disabled }: RecentChangesChipProps): React.ReactElement {
  const [open, setOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')

  useEffect(() => {
    if (!open) return
    setSearchQuery('')
  }, [open])

  return (
    <Popover
      label="最近的改动"
      placement="above"
      width={360}
      isOpen={open}
      onOpenChange={setOpen}
      content={
        <div className="composer-context-menu" data-testid="learning-recent-changes-menu">
          <div className="composer-context-menu__search">
            <SearchIcon size={14} />
            <input
              value={searchQuery}
              onChange={event => setSearchQuery(event.target.value)}
              placeholder="筛选改动"
              aria-label="筛选改动"
            />
          </div>
          {open ? (
            <RecentChanges
              sessionId={sessionId}
              disabled={disabled}
              compact
              searchQuery={searchQuery}
              onSelect={() => setOpen(false)}
            />
          ) : null}
        </div>
      }
    >
      <button
        type="button"
        className="composer-context-chip"
        data-testid="learning-recent-changes-trigger"
        aria-label="最近的改动"
        title="查看最近改动并讲解"
        disabled={disabled}
      >
        <ClockIcon size={13} className="composer-context-chip__icon" aria-hidden="true" />
        <span className="composer-context-chip__label">最近改动</span>
        <ChevronDownIcon size={11} className="composer-context-chip__chevron" aria-hidden="true" />
      </button>
    </Popover>
  )
}
