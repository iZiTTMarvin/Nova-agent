/**
 * 模型选择弹窗内容 — 搜索圆钮 + 服务商选择条 + 扁平模型列表 + 底部思考强度。
 *
 * 浏览/搜索/二级列表均为弹窗本地视图态，挂载即重置；模型与强度的写入仍归
 * 各自 store Owner。选中模型不关弹窗，便于顺势调整强度。
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSettingsStore } from '../../../stores/useSettingsStore'
import { useWorkspaceStore } from '../../../stores/useWorkspaceStore'
import {
  findModelEntry,
  findProvider,
  groupSelectableModels,
  listSelectableModels,
  type ActiveModelRef
} from '../../../../shared/config/llmRegistry'
import { resolveContextWindow, resolveSupportsVision } from '../../../../shared/config/types'
import { CheckSmallIcon, ChevronIcon, CloseIcon, SearchIcon, SettingsIcon } from '../../../components/Icons'
import { ReasoningEffortSection } from '../ReasoningEffortPanel'
import { highlightSplit, matchScore } from './modelSearch'

const FLYOUT_WIDTH = 208
const FLYOUT_GAP = 14

// 服务商圆点取 providerId 哈希色相，免维护品牌色表
const providerHue = (providerId: string): number => {
  let hash = 0
  for (let i = 0; i < providerId.length; i++) hash = (hash * 31 + providerId.charCodeAt(i)) % 360
  return hash
}

const formatContextWindow = (tokens: number): string => {
  if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`
  return `${Math.round(tokens / 1000)}K`
}

interface ModelPickerPanelProps {
  onClose: () => void
}

export const ModelPickerPanel: React.FC<ModelPickerPanelProps> = ({ onClose }) => {
  const llmRegistry = useSettingsStore(state => state.llmRegistry)
  const openLlmSettings = useSettingsStore(state => state.openLlmSettings)
  const setActiveModel = useSettingsStore(state => state.setActiveModel)
  const activeModelRef = useWorkspaceStore(state => state.activeModelRef)
  const currentSessionId = useWorkspaceStore(state => state.currentSessionId)
  const setSessionModel = useWorkspaceStore(state => state.setSessionModel)

  const currentRef: ActiveModelRef | null = activeModelRef ?? llmRegistry?.activeModel ?? null
  const groups = useMemo(() => (llmRegistry ? groupSelectableModels(llmRegistry) : []), [llmRegistry])
  const selectable = useMemo(() => (llmRegistry ? listSelectableModels(llmRegistry) : []), [llmRegistry])
  const metaByRef = useMemo(() => {
    const map = new Map<string, { vision: boolean; context: string }>()
    if (!llmRegistry) return map
    for (const item of selectable) {
      const provider = findProvider(llmRegistry, item.providerId)
      const entry = provider ? findModelEntry(provider, item.modelEntryId) : undefined
      map.set(`${item.providerId}:${item.modelEntryId}`, {
        vision: entry ? resolveSupportsVision(entry.modelId, entry.supportsVision) : false,
        context: entry ? formatContextWindow(resolveContextWindow(entry.modelId, entry.contextWindow)) : ''
      })
    }
    return map
  }, [llmRegistry, selectable])

  const [browse, setBrowse] = useState(() => {
    const active = currentRef?.providerId
    return active && groups.some(g => g.providerId === active) ? active : groups[0]?.providerId ?? ''
  })
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [flyOpen, setFlyOpen] = useState(false)
  const [flyPlacement, setFlyPlacement] = useState<'right' | 'left' | 'inside'>('right')
  const rootRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const blurTimer = useRef<number | null>(null)
  const scrollTimers = useRef(new Map<HTMLElement, number>())
  // dismiss  handler 只订阅一次，连按 Esc 时靠 ref 读最新层级，避免旧闭包吞掉第二次按键
  const flyOpenRef = useRef(flyOpen)
  const searchOpenRef = useRef(searchOpen)
  flyOpenRef.current = flyOpen
  searchOpenRef.current = searchOpen

  const searching = query.trim().length > 0
  const browseProvider = groups.find(g => g.providerId === browse)

  const rows = useMemo(() => {
    if (!searching) return selectable.filter(item => item.providerId === browse)
    return selectable
      .map(item => ({ item, score: matchScore(item, query) }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(entry => entry.item)
  }, [browse, query, searching, selectable])

  const collapseSearch = useCallback(() => {
    searchOpenRef.current = false
    setSearchOpen(false)
    if (document.activeElement === inputRef.current) inputRef.current?.blur()
  }, [])

  useEffect(() => () => {
    if (blurTimer.current !== null) window.clearTimeout(blurTimer.current)
    for (const timer of scrollTimers.current.values()) window.clearTimeout(timer)
  }, [])

  // 滚动条只在滚动时显形：滚动挂类、静止 700ms 后摘除
  const flashScrollbar = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget
    el.classList.add('ms-scroll--active')
    const prev = scrollTimers.current.get(el)
    if (prev !== undefined) window.clearTimeout(prev)
    scrollTimers.current.set(
      el,
      window.setTimeout(() => el.classList.remove('ms-scroll--active'), 700)
    )
  }, [])

  // 弹窗自管 dismiss：外部点击关闭；Esc 先收二级列表、再收搜索、最后关弹窗。
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-model-selector]')) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
      event.preventDefault()
      if (flyOpenRef.current) {
        flyOpenRef.current = false
        setFlyOpen(false)
      } else if (searchOpenRef.current) collapseSearch()
      else onClose()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [collapseSearch, onClose])

  // 二级列表优先右弹；右缘放不下翻左；两侧都放不下（窄窗口）挂弹窗内头部下方，保证可达。
  useLayoutEffect(() => {
    if (!flyOpen) return
    const measure = () => {
      const rect = rootRef.current?.getBoundingClientRect()
      if (!rect) return
      const viewport = window.innerWidth
      if (rect.right + FLYOUT_GAP + FLYOUT_WIDTH <= viewport - 8) setFlyPlacement('right')
      else if (rect.left - FLYOUT_GAP - FLYOUT_WIDTH >= 8) setFlyPlacement('left')
      else setFlyPlacement('inside')
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [flyOpen])

  const handleSelectModel = useCallback(async (ref: ActiveModelRef) => {
    try {
      if (currentSessionId) {
        await setSessionModel(ref)
      } else {
        // 无会话：写全局最近选择，供首个会话与后续新会话继承
        await setActiveModel(ref.providerId, ref.modelEntryId)
      }
    } catch (err) {
      console.error('[ModelSelector] 切换模型失败:', err)
    }
    setBrowse(ref.providerId)
    if (searching) {
      setQuery('')
      collapseSearch()
    }
  }, [collapseSearch, currentSessionId, searching, setActiveModel, setSessionModel])

  const handleListKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.ms-row')]
    const index = options.indexOf(document.activeElement as HTMLButtonElement)
    if (index < 0) return
    event.preventDefault()
    const next = (index + (event.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length
    options[next]?.focus()
  }, [])

  const renderName = (name: string) => {
    const parts = highlightSplit(name, query)
    if (!parts) return name
    return <>{parts[0]}<mark>{parts[1]}</mark>{parts[2]}</>
  }

  return (
    <div className="ms-panel" data-model-selector ref={rootRef}>
      <div className={`ms-header${searchOpen ? ' ms-header--searching' : ''}`}>
        <div
          className={`ms-search${searchOpen ? ' ms-search--open' : ''}`}
          title="搜索模型"
          onClick={() => {
            if (!searchOpen) {
              searchOpenRef.current = true
              setSearchOpen(true)
              inputRef.current?.focus()
            }
          }}
        >
          <SearchIcon size={13} aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            placeholder="搜索全部模型…"
            aria-label="搜索模型"
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Escape') return
              event.stopPropagation()
              if (query) setQuery('')
              else collapseSearch()
            }}
            onBlur={() => {
              if (query) return
              blurTimer.current = window.setTimeout(() => {
                if (!query && document.activeElement !== inputRef.current) collapseSearch()
              }, 120)
            }}
          />
          {searching && (
            <button
              type="button"
              className="ms-search__clear"
              aria-label="清空搜索"
              onClick={event => {
                event.stopPropagation()
                setQuery('')
                inputRef.current?.focus()
              }}
            >
              <CloseIcon size={11} aria-hidden="true" />
            </button>
          )}
        </div>
        <button
          type="button"
          className={`ms-chip${searching ? ' ms-chip--all' : ''}`}
          aria-expanded={flyOpen}
          aria-haspopup="listbox"
          title="切换服务商"
          onClick={() => {
            const next = !flyOpenRef.current
            flyOpenRef.current = next
            setFlyOpen(next)
          }}
        >
          <span
            className="ms-chip__dot"
            style={searching ? undefined : ({ '--pv-h': providerHue(browse) } as React.CSSProperties)}
          >
            {searching ? '全' : (browseProvider?.providerName[0] ?? '?').toUpperCase()}
          </span>
          <span className="ms-chip__name">{searching ? '全部服务商' : browseProvider?.providerName ?? ''}</span>
          <span className="ms-chip__chev">
            <ChevronIcon size={10} direction="right" aria-hidden="true" />
          </span>
        </button>
        {flyOpen && (
          <div
            className={`ms-fly${flyPlacement === 'left' ? ' ms-fly--flip' : ''}${flyPlacement === 'inside' ? ' ms-fly--inside' : ''}`}
            role="listbox"
            aria-label="服务商"
            onScroll={flashScrollbar}
          >
            <div className="ms-fly__title">服务商</div>
            {groups.map(group => (
              <button
                type="button"
                key={group.providerId}
                className="ms-row"
                role="option"
                aria-selected={!searching && browse === group.providerId}
                onClick={() => {
                  setBrowse(group.providerId)
                  setQuery('')
                  flyOpenRef.current = false
                  setFlyOpen(false)
                  collapseSearch()
                }}
              >
                <span className="ms-row__check"><CheckSmallIcon size={13} aria-hidden="true" /></span>
                <span
                  className="ms-fly__dot"
                  style={{ '--pv-h': providerHue(group.providerId) } as React.CSSProperties}
                >
                  {group.providerName[0]?.toUpperCase()}
                </span>
                <span className="ms-row__name">{group.providerName}</span>
                <span className="ms-row__meta">{group.models.length} 个模型</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="ms-list" role="listbox" aria-label="模型" onKeyDown={handleListKeyDown} onScroll={flashScrollbar}>
        {rows.map(item => {
          const isCurrent = currentRef?.providerId === item.providerId && currentRef?.modelEntryId === item.modelEntryId
          const meta = metaByRef.get(`${item.providerId}:${item.modelEntryId}`)
          return (
            <button
              type="button"
              key={`${item.providerId}:${item.modelEntryId}`}
              className="ms-row"
              role="option"
              aria-selected={isCurrent}
              onClick={() => void handleSelectModel({ providerId: item.providerId, modelEntryId: item.modelEntryId })}
            >
              <span className="ms-row__check"><CheckSmallIcon size={13} aria-hidden="true" /></span>
              <span className="ms-row__name">{renderName(item.displayName)}</span>
              <span className="ms-row__meta">{searching ? item.providerName : meta?.context ?? ''}</span>
              {meta?.vision && <span className="ms-badge">视觉</span>}
            </button>
          )
        })}
        {searching && rows.length === 0 && <div className="ms-empty">没有匹配的模型</div>}
        <button
          type="button"
          className="ms-row ms-row--manage"
          onClick={() => {
            onClose()
            openLlmSettings()
          }}
        >
          <SettingsIcon size={13} aria-hidden="true" />
          管理模型…
        </button>
      </div>
      <div className="ms-effort"><ReasoningEffortSection /></div>
    </div>
  )
}