/**
 * 浏览器页签内容：标签条、地址栏、导航与加载失败态；由右侧面板承载宽度与开合。
 * 接管按钮把控制交还用户并撤销当前世代。
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { IconButton } from '@astryxdesign/core/IconButton'
import {
  ArrowLeftIcon,
  CloseIcon,
  HandIcon,
  PlusIcon,
  RefreshIcon,
  StopIcon
} from '../../components/Icons'
import { useWorkspaceStore } from '../../stores/useWorkspaceStore'
import {
  BROWSER_ERR_CONNECTION_REFUSED,
  BROWSER_ERR_UNSAFE_PORT,
  BROWSER_MAX_USER_PAGES,
  BROWSER_USER_PAGE_CAP_MESSAGE
} from '../../../shared/browser'
import type { BrowserPageProjection } from '../../../shared/browser'
import { shouldCommitAddressKey } from './addressInput'
import { pagesForSession, pickFocusedPage } from './sessionFilter'
import { BrowserTabFavicon } from './BrowserTabFavicon'
import { useBrowserStore } from './useBrowserStore'
import './BrowserPanel.css'

export function BrowserPanel(): ReactNode {
  const sessionId = useWorkspaceStore((state) => state.currentSessionId)
  const snapshot = useBrowserStore((state) => state.snapshot)
  const focusedBrowserId = useBrowserStore((state) => state.focusedBrowserId)
  const lastError = useBrowserStore((state) => state.lastError)
  const composeNewPage = useBrowserStore((state) => state.composeNewPage)
  const pages = pagesForSession(snapshot, sessionId)
  const page = pickFocusedPage(pages, focusedBrowserId, snapshot?.activeBrowserId ?? null)

  const [draft, setDraft] = useState(page?.url ?? '')
  const focusedRef = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const composingRef = useRef(false)
  const addressRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!focusedRef.current && !composeNewPage) setDraft(page?.url ?? '')
  }, [page?.url, page?.browserId, composeNewPage])

  useEffect(() => {
    if (!composeNewPage) return
    setDraft('')
    addressRef.current?.focus()
  }, [composeNewPage])

  const commitAddress = useCallback(async () => {
    if (submittingRef.current || !draft.trim()) return
    submittingRef.current = true
    setSubmitting(true)
    addressRef.current?.blur()
    try {
      await useBrowserStore.getState().openUrl(draft)
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }, [draft])

  const failed = page?.lifecycle === 'failed' || page?.lifecycle === 'crashed'
  const loadError = page?.loadError ?? null
  const loading = Boolean(page?.loading && !failed && !loadError)
  const canNavigate = Boolean(page && !failed && page.lifecycle !== 'closing')

  // 新页签是用户页面，上限按用户作用域计
  const userPageCount = pages.filter((item) => item.sessionId === null).length
  const atPageCap = userPageCount >= BROWSER_MAX_USER_PAGES
  // 用户页生而为用户持有，不存在接管/交还
  const showControlButtons = page !== null && page.sessionId !== null

  const tabRefs = useRef(new Map<string, HTMLElement>())
  // 方向键 / Home / End 切换并聚焦标签；Delete 关闭当前标签，焦点先交给相邻标签
  const onTabNavigateKey = (event: KeyboardEvent<HTMLElement>, index: number) => {
    const last = pages.length - 1
    if (event.key === 'Delete') {
      event.preventDefault()
      const neighbor = pages[index + 1] ?? pages[index - 1]
      if (neighbor) tabRefs.current.get(neighbor.browserId)?.focus()
      void useBrowserStore.getState().closePage(pages[index].browserId)
      return
    }
    const nextIndex =
      event.key === 'ArrowRight' ? (index === last ? 0 : index + 1)
        : event.key === 'ArrowLeft' ? (index === 0 ? last : index - 1)
          : event.key === 'Home' ? 0
            : event.key === 'End' ? last
              : null
    if (nextIndex === null) return
    event.preventDefault()
    const next = pages[nextIndex]
    useBrowserStore.getState().focusPage(next.browserId)
    tabRefs.current.get(next.browserId)?.focus()
  }

  return (
    <div className="browser-panel" data-testid="browser-panel" aria-label="内置浏览器">
      <div className="browser-panel__tabs" role="tablist" aria-label="打开的页面">
        {pages.map((item, index) => (
          <BrowserPageTab
            key={item.browserId}
            page={item}
            selected={item.browserId === page?.browserId}
            focusable={item.browserId === (page?.browserId ?? pages[0]?.browserId)}
            tabRef={(el) => {
              if (el) tabRefs.current.set(item.browserId, el)
              else tabRefs.current.delete(item.browserId)
            }}
            onNavigateKey={(event) => onTabNavigateKey(event, index)}
          />
        ))}
        <span data-testid="browser-new-tab">
          <IconButton
            label={atPageCap ? BROWSER_USER_PAGE_CAP_MESSAGE : '新建页面'}
            icon={<PlusIcon size={14} />}
            variant="ghost"
            size="sm"
            onClick={() => {
              const started = useBrowserStore.getState().beginNewPage()
              if (started) {
                setDraft('')
                addressRef.current?.focus()
              }
            }}
          />
        </span>
      </div>
      <header className="browser-panel__chrome">
        <IconButton
          label="后退"
          icon={<ArrowLeftIcon size={14} />}
          variant="ghost"
          size="sm"
          isDisabled={!canNavigate}
          onClick={() => void useBrowserStore.getState().navigateFocused({ kind: 'back' })}
        />
        <IconButton
          label="前进"
          icon={<ArrowLeftIcon size={14} className="browser-panel__icon-flip" />}
          variant="ghost"
          size="sm"
          isDisabled={!canNavigate}
          onClick={() => void useBrowserStore.getState().navigateFocused({ kind: 'forward' })}
        />
        {loading ? (
          <IconButton
            label="停止加载"
            icon={<StopIcon size={14} />}
            variant="ghost"
            size="sm"
            isDisabled={!page}
            onClick={() => void useBrowserStore.getState().navigateFocused({ kind: 'stop' })}
          />
        ) : (
          <IconButton
            label="刷新"
            icon={<RefreshIcon size={14} />}
            variant="ghost"
            size="sm"
            isDisabled={!canNavigate}
            onClick={() => void useBrowserStore.getState().navigateFocused({ kind: 'reload' })}
          />
        )}
        <input
          ref={addressRef}
          className="browser-panel__address"
          data-testid="browser-address"
          value={draft}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          placeholder="输入网址，在 Nova 中打开"
          aria-label="地址栏"
          onFocus={() => {
            focusedRef.current = true
          }}
          onBlur={() => { focusedRef.current = false }}
          onChange={(event) => setDraft(event.target.value)}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
          onKeyDown={(event) => {
            if (!shouldCommitAddressKey(event)) return
            if (composingRef.current) return
            event.preventDefault()
            void commitAddress()
          }}
        />
        <button
          type="button"
          className="browser-panel__go"
          aria-label="访问网址"
          disabled={submitting || !draft.trim()}
          onClick={() => void commitAddress()}
        >
          {submitting ? '打开中' : '访问'}
        </button>
        {showControlButtons && (
          <span data-testid="browser-takeover">
            {page?.control.holder === 'user' ? (
              <IconButton
                label="交还 AI 控制"
                icon={<HandIcon size={14} />}
                variant="ghost"
                size="sm"
                isDisabled={!page || page.lifecycle === 'closing'}
                tooltip="交还后 AI 需重新观察页面才能继续操作"
                onClick={() => void useBrowserStore.getState().releaseFocused()}
              />
            ) : (
              <IconButton
                label="接管页面"
                icon={<HandIcon size={14} />}
                variant="ghost"
                size="sm"
                isDisabled={!page || page.lifecycle === 'closing'}
                tooltip={
                  page?.control.holder === 'agent'
                    ? '停止 AI 操作并接管页面'
                    : '接管页面'
                }
                onClick={() => void useBrowserStore.getState().claimFocused()}
              />
            )}
          </span>
        )}
      </header>
      {loading && <div className="browser-panel__loading" aria-hidden />}
      {lastError && <div className="browser-panel__error" data-testid="browser-surface-error" role="status">{lastError}</div>}
      {page?.notice && (
        <div className="browser-panel__notice" data-testid="browser-guest-notice" role="status">
          <p>{page.notice.message}</p>
          <div className="browser-panel__notice-actions">
            {page.notice.kind === 'popup' && page.notice.targetUrl && (
              <button
                type="button"
                data-testid="browser-popup-open"
                onClick={() => void useBrowserStore.getState().navigateFocused({ kind: 'accept-popup' })}
              >
                在当前页面打开
              </button>
            )}
            <button
              type="button"
              data-testid="browser-notice-dismiss"
              onClick={() => void useBrowserStore.getState().navigateFocused({ kind: 'dismiss-notice' })}
            >
              知道了
            </button>
          </div>
        </div>
      )}
      <div className="browser-panel__stage" data-browser-guest-slot data-testid="browser-guest-slot">
        {!page && !lastError && (
          <div className="browser-panel__empty" data-testid="browser-empty" role="status">
            <p>输入网址并点击访问</p>
          </div>
        )}
        {loadError && page && !failed && (
          <BrowserLoadError
            page={page}
            onRetry={() => void useBrowserStore.getState().retryFocused()}
            onEdit={() => {
              addressRef.current?.focus()
              addressRef.current?.select()
            }}
          />
        )}
        {failed && page && (
          <BrowserProcessError
            page={page}
            onRetry={() => void useBrowserStore.getState().retryFocused()}
            onClose={() => void useBrowserStore.getState().closePage(page.browserId)}
          />
        )}
      </div>
    </div>
  )
}

function BrowserPageTab(props: {
  page: BrowserPageProjection
  selected: boolean
  /** roving tabindex：只有当前可聚焦的标签进入 Tab 序列 */
  focusable: boolean
  tabRef: (el: HTMLElement | null) => void
  onNavigateKey: (event: KeyboardEvent<HTMLElement>) => void
}): ReactNode {
  const { page, selected, focusable, tabRef, onNavigateKey } = props
  const label = page.title.trim() || hostnameOf(page.url) || '未命名页面'
  const close = () => void useBrowserStore.getState().closePage(page.browserId)
  // tab 与关闭按钮是同级元素：tab 内不能嵌套可交互控件；外层只承担视觉与鼠标操作
  return (
    <div
      role="presentation"
      data-testid="browser-tab"
      data-browser-id={page.browserId}
      className={`browser-panel__tab${selected ? ' is-active' : ''}`}
      onClick={() => useBrowserStore.getState().focusPage(page.browserId)}
      onAuxClick={(event) => {
        if (event.button !== 1) return
        event.preventDefault()
        event.stopPropagation()
        close()
      }}
    >
      <div
        ref={tabRef}
        role="tab"
        tabIndex={focusable ? 0 : -1}
        aria-selected={selected}
        className="browser-panel__tab-main"
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            useBrowserStore.getState().focusPage(page.browserId)
            return
          }
          onNavigateKey(event)
        }}
      >
        <BrowserTabFavicon faviconUrl={page.faviconUrl} />
        <span className="browser-panel__tab-title">{label}</span>
      </div>
      <button
        type="button"
        className="browser-panel__tab-close"
        data-testid="browser-tab-close"
        aria-label={`关闭 ${label}`}
        tabIndex={-1}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          close()
        }}
      >
        <CloseIcon size={12} />
      </button>
    </div>
  )
}

function BrowserLoadError(props: {
  page: BrowserPageProjection
  onRetry: () => void
  onEdit: () => void
}): ReactNode {
  const { page, onRetry, onEdit } = props
  const error = page.loadError
  if (!error) return null
  const cert = error.isCertificateError
  const unsafePort = error.errorCode === BROWSER_ERR_UNSAFE_PORT
  const connectionRefused = error.errorCode === BROWSER_ERR_CONNECTION_REFUSED
  const openUrl = error.url || page.url
  const title = cert
    ? '该站点的 HTTPS 证书不受信任'
    : unsafePort
      ? '此端口不能在内置浏览器中打开'
      : connectionRefused
        ? '服务器未响应'
        : '无法打开该页面'
  const hint = cert
    ? '可在系统浏览器中打开此地址继续访问。'
    : unsafePort
      ? '修改地址中的端口后再打开。'
      : connectionRefused
        ? '检查服务是否已启动，以及地址和端口是否正确。'
        : null
  return (
    <div className="browser-panel__failed" data-testid="browser-load-error" role="alert">
      <LoadErrorIcon />
      <h3 className="browser-panel__failed-title">{title}</h3>
      {openUrl && <p className="browser-panel__failed-url">{openUrl}</p>}
      {hint && (
        <p className="browser-panel__failed-hint" data-testid={cert ? 'browser-load-error-cert-hint' : undefined}>
          {hint}
        </p>
      )}
      {cert && openUrl && (
        <a
          className="browser-panel__failed-external"
          href={openUrl}
          target="_blank"
          rel="noreferrer"
        >
          在系统浏览器打开
        </a>
      )}
      <button
        type="button"
        className="browser-panel__failed-close"
        data-testid={unsafePort ? 'browser-load-error-edit' : 'browser-load-error-retry'}
        onClick={unsafePort ? onEdit : onRetry}
      >
        {unsafePort ? '编辑网址' : '重新加载'}
      </button>
      <details className="browser-panel__failed-details">
        <summary>错误详情</summary>
        <p>{error.message}（{error.errorCode}）</p>
      </details>
    </div>
  )
}

function BrowserProcessError(props: {
  page: BrowserPageProjection
  onRetry: () => void
  onClose: () => void
}): ReactNode {
  const { page, onRetry, onClose } = props
  const crashed = page.lifecycle === 'crashed'
  return (
    <div className="browser-panel__failed" data-testid="browser-page-error" role="alert">
      <LoadErrorIcon />
      <h3 className="browser-panel__failed-title">
        {crashed ? '页面进程已停止' : '这个页面没能打开'}
      </h3>
      <p className="browser-panel__failed-url">{page.url}</p>
      <button
        type="button"
        className="browser-panel__failed-close"
        onClick={onRetry}
      >
        重新打开
      </button>
      <button
        type="button"
        className="browser-panel__failed-close"
        onClick={onClose}
      >
        关闭页面
      </button>
    </div>
  )
}

function LoadErrorIcon(): ReactNode {
  return (
    <svg
      className="browser-panel__failed-icon"
      width="40"
      height="40"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  )
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}
