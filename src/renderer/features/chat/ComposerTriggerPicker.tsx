import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  ChatComposerTrigger,
  ChatComposerTriggerItem
} from '@astryxdesign/core/Chat'
import { IconButton } from '@astryxdesign/core/IconButton'
import { ArrowLeftIcon, SearchIcon } from '../../components/Icons'

interface ComposerTriggerPickerProps {
  trigger: ChatComposerTrigger
  onSelect: (item: ChatComposerTriggerItem) => void
  onBack?: () => void
}

function searchLabel(trigger: ChatComposerTrigger): string {
  if (trigger.character === '@') return '搜索文件'
  if (trigger.character === '/') return '搜索技能与命令'
  return '搜索可添加内容'
}

export function ComposerTriggerPicker({ trigger, onSelect, onBack }: ComposerTriggerPickerProps): React.ReactElement {
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<ChatComposerTriggerItem[]>([])
  const [highlightedIndex, setHighlightedIndex] = useState(-1)
  const [loading, setLoading] = useState(true)
  const requestVersion = useRef(0)
  const listboxId = useId()

  useEffect(() => {
    if (highlightedIndex < 0) return
    document.getElementById(`${listboxId}-${highlightedIndex}`)?.scrollIntoView({ block: 'nearest' })
  }, [highlightedIndex, listboxId])

  useEffect(() => {
    const version = ++requestVersion.current
    trigger.searchSource.cancel?.()
    setLoading(true)
    Promise.resolve(trigger.searchSource.search(query)).then(
      nextItems => {
        if (requestVersion.current !== version) return
        setItems(nextItems)
        setHighlightedIndex(nextItems.length > 0 ? 0 : -1)
        setLoading(false)
      },
      () => {
        if (requestVersion.current !== version) return
        setItems([])
        setHighlightedIndex(-1)
        setLoading(false)
      }
    )
    return () => {
      if (requestVersion.current === version) requestVersion.current += 1
      trigger.searchSource.cancel?.()
    }
  }, [query, trigger])

  const groups = useMemo(() => {
    const result: { label: string | null; items: { item: ChatComposerTriggerItem; index: number }[] }[] = []
    items.forEach((item, index) => {
      const data = item.auxiliaryData
      const label = data && typeof data === 'object' && 'group' in data && typeof data.group === 'string'
        ? data.group
        : null
      const previous = result[result.length - 1]
      if (previous && previous.label === label) previous.items.push({ item, index })
      else result.push({ label, items: [{ item, index }] })
    })
    return result
  }, [items])

  const select = (item: ChatComposerTriggerItem): void => {
    onSelect(item)
  }

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (items.length === 0) return
      setHighlightedIndex(current => event.key === 'ArrowDown'
        ? (current + 1 + items.length) % items.length
        : (current - 1 + items.length) % items.length)
      return
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && highlightedIndex >= 0) {
      const item = items[highlightedIndex]
      if (!item) return
      event.preventDefault()
      select(item)
    }
  }

  return (
    <div className="composer-picker">
      <div className="composer-picker__header">
        {onBack && (
          <IconButton
            label="返回添加"
            icon={<ArrowLeftIcon size={14} />}
            variant="ghost"
            size="sm"
            onClick={onBack}
          />
        )}
        <span className="composer-picker__title">{trigger.menuLabel ?? '添加'}</span>
      </div>
      <label className="composer-picker__search">
        <SearchIcon size={14} aria-hidden="true" />
        <input
          autoFocus
          type="search"
          value={query}
          placeholder={searchLabel(trigger)}
          aria-label={searchLabel(trigger)}
          role="combobox"
          aria-expanded="true"
          aria-controls={listboxId}
          aria-activedescendant={highlightedIndex >= 0 ? `${listboxId}-${highlightedIndex}` : undefined}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={onSearchKeyDown}
        />
      </label>
      <div className="composer-picker__list" id={listboxId} role="listbox" aria-label={trigger.menuLabel ?? '添加'}>
        {loading ? (
          <p className="composer-picker__empty" role="status">{trigger.loadingText ?? '搜索中…'}</p>
        ) : items.length === 0 ? (
          <p className="composer-picker__empty">{trigger.emptySearchResultsText ?? '没有匹配项'}</p>
        ) : groups.map(group => (
          <div key={group.label ?? 'ungrouped'} role={group.label ? 'group' : undefined} aria-label={group.label ?? undefined}>
            {group.label && <div className="composer-picker__group" aria-hidden="true">{group.label}</div>}
            {group.items.map(({ item, index }) => (
              <button
                key={item.id}
                id={`${listboxId}-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={index === highlightedIndex}
                className={`composer-picker__option${index === highlightedIndex ? ' composer-picker__option--active' : ''}`}
                onMouseDown={event => {
                  if (event.button !== 0) return
                  event.preventDefault()
                  select(item)
                }}
                onMouseEnter={() => setHighlightedIndex(index)}
              >
                {trigger.renderItem?.(item) ?? item.label}
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}
