import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useChatStore } from '../stores/useChatStore'
import { useSettingsStore } from '../stores/useSettingsStore'
import { useWorkspaceStore } from '../stores/useWorkspaceStore'
import {
  useLayoutStore,
  orderPinnedItems,
  SIDEBAR_WIDTH_MIN,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_COLLAPSE_THRESHOLD_PX
} from '../stores/useLayoutStore'
import type { PrimarySession, Session } from '../../shared/session/types'
import {
  SESSION_PLACEHOLDER_TITLE,
  SESSION_TITLE_MAX_LENGTH,
  clampSessionTitle
} from '../../shared/session/title'
import {
  NovaLogo,
  FolderIcon,
  FolderOpenIcon,
  SettingsIcon,
  PlusIcon,
  PinIcon,
  PanelLeftIcon,
  SearchIcon,
  ChevronDownIcon,
  TerminalIcon,
  CodeIcon,
  BookIcon
} from './Icons'
import { Button } from '@astryxdesign/core/Button'
import { DropdownMenu, DropdownMenuItem } from '@astryxdesign/core/DropdownMenu'
import { IconButton } from '@astryxdesign/core/IconButton'
import { TextInput } from '@astryxdesign/core/TextInput'
import { SideNav, SideNavItem, SideNavSection } from '@astryxdesign/core/SideNav'
import {

  selectBackgroundRunningSessions,
  useRunStore
} from '../stores/useRunStore'
import { useAgentStore } from '../stores/useAgentStore'
import { selectCurrentCodeIndexStatus, useCodeIndexStore } from '../stores/useCodeIndexStore'
import {
  listSidebarRootSessions,
  listSidebarSessionsForSurface,
  resolveSidebarActiveSessionId
} from '../features/subagents/sidebarSessions'
import {
  switchToDevSurface,
  switchToLearningSurface
} from '../features/learning/learningSurfaceSwitch'
import { exportSession } from '../features/chat/exportSession'
import { deleteSessionWithConfirmation } from '../features/chat/deleteSessionWithConfirmation'
import { confirmDialog } from '../features/confirm/confirmDialog'
import type { AppUpdateSnapshot } from '../../shared/update'
import { SESSION_LOAD_ERROR_LABELS } from '../../shared/session/loadError'
import { UpdateIndicator } from '../features/update/UpdateIndicator'
import { useDraggableReorderList } from '../hooks/useDraggableReorderList'
import { useScrollFadeMask } from '../hooks/useScrollFadeMask'
import { useSplitPaneResize } from '../hooks/useSplitPaneResize'
import { formatCompactRelativeTime } from '../lib/time'
import './Sidebar.css'

/** 每个项目下默认展示的最新会话数 */
const SIDEBAR_SESSION_PREVIEW_COUNT = 5
const EXPANDED_PROJECTS_KEY = 'nova.sidebar.expandedProjects'
const PINNED_PROJECTS_KEY = 'nova.sidebar.pinnedProjects'
const ARCHIVED_PROJECTS_KEY = 'nova.sidebar.archivedProjects'

/** 项目行的折叠指示：收起为合上的文件夹，展开为打开的文件夹（尺寸决定会话行缩进，见 Sidebar.css） */
function ProjectFolderIcon({ expanded }: { expanded: boolean }) {
  const Icon = expanded ? FolderOpenIcon : FolderIcon
  return <Icon size={17} className="sidebar-project-folder-icon shrink-0" aria-hidden="true" />
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

function isComposerKeyboardTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement &&
    target.closest('.chat-composer__input') !== null &&
    target.closest('dialog[open]') === null
}

function newSessionShortcutLabel(): string {
  if (typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)) {
    return '⌘N'
  }
  return 'Ctrl+N'
}

function searchSessionShortcutLabel(): string {
  if (typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)) {
    return '⌘P'
  }
  return 'Ctrl+P'
}

function getStoredExpandedProjects(): Record<string, boolean> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(EXPANDED_PROJECTS_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

function setStoredExpandedProjects(val: Record<string, boolean>): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(val))
  } catch {
    // 忽略配额错误
  }
}

function getStoredPinnedProjects(): Record<string, boolean> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(PINNED_PROJECTS_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

function setStoredPinnedProjects(val: Record<string, boolean>): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(PINNED_PROJECTS_KEY, JSON.stringify(val))
  } catch {
    // 忽略配额错误
  }
}

function getStoredArchivedProjects(): Record<string, boolean> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(ARCHIVED_PROJECTS_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

function setStoredArchivedProjects(val: Record<string, boolean>): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(ARCHIVED_PROJECTS_KEY, JSON.stringify(val))
  } catch {
    // 忽略配额错误
  }
}

/** 侧栏状态色点：自绘制确保冷感呼吸律动，且避免拉裂预构建 React */
function SidebarStatusDot({
  tone,
  label,
  isPulsing = false,
  onActivate
}: {
  tone: 'warning' | 'accent'
  label: string
  isPulsing?: boolean
  onActivate?: () => void
}) {
  let color = 'var(--accent-primary, #3b82f6)'
  if (tone === 'warning') color = 'var(--accent-warning, #f59e0b)'

  const classes = [
    'sidebar-status-dot',
    isPulsing ? 'sidebar-status-dot--pulse' : '',
    onActivate ? 'sidebar-status-dot--interactive' : ''
  ].filter(Boolean).join(' ')

  return (
    <span
      role={onActivate ? 'button' : 'img'}
      aria-label={label}
      title={label}
      className={classes}
      style={{ backgroundColor: color }}
      tabIndex={onActivate ? 0 : undefined}
      onClick={onActivate
        ? (event) => {
            event.stopPropagation()
            onActivate()
          }
        : undefined}
      onKeyDown={onActivate
        ? (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            onActivate()
          }
        : undefined}
    />
  )
}

/** 会话运行中的 5×5 顺时针内旋方螺旋：每格按螺旋步序错开负延迟，零 JS 循环即可无缝起跑 */
const RUNNING_SPIRAL_SIZE = 5
const RUNNING_SPIRAL_STEP_MS = 70
const RUNNING_SPIRAL_CYCLE_MS = RUNNING_SPIRAL_SIZE * RUNNING_SPIRAL_SIZE * RUNNING_SPIRAL_STEP_MS

const RUNNING_GRID_DELAYS_MS: readonly number[] = (() => {
  const stepByCell = new Array<number>(RUNNING_SPIRAL_SIZE * RUNNING_SPIRAL_SIZE).fill(0)
  let top = 0
  let bottom = RUNNING_SPIRAL_SIZE - 1
  let left = 0
  let right = RUNNING_SPIRAL_SIZE - 1
  let step = 0

  while (top <= bottom && left <= right) {
    for (let x = left; x <= right; x += 1) stepByCell[top * RUNNING_SPIRAL_SIZE + x] = step++
    top += 1
    for (let y = top; y <= bottom; y += 1) stepByCell[y * RUNNING_SPIRAL_SIZE + right] = step++
    right -= 1
    if (top <= bottom) {
      for (let x = right; x >= left; x -= 1) stepByCell[bottom * RUNNING_SPIRAL_SIZE + x] = step++
      bottom -= 1
    }
    if (left <= right) {
      for (let y = bottom; y >= top; y -= 1) stepByCell[y * RUNNING_SPIRAL_SIZE + left] = step++
      left += 1
    }
  }

  return stepByCell.map((spiralStep) => -(RUNNING_SPIRAL_CYCLE_MS - spiralStep * RUNNING_SPIRAL_STEP_MS))
})()

function SidebarRunningGrid() {
  return (
    <span className="sidebar-running-grid" role="img" aria-label="运行中" title="运行中">
      {RUNNING_GRID_DELAYS_MS.map((delay, index) => (
        <span
          key={index}
          className="sidebar-running-grid__cell"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  )
}

/** 会话导航主体内容 */
const SidebarSessions = React.memo(function SidebarSessions() {
  const sessions = useChatStore(state => state.sessions)
  const currentSessionId = useChatStore(state => state.currentSessionId)
  const currentMode = useWorkspaceStore(state => state.currentMode)
  const createNewSession = useChatStore(state => state.createNewSession)
  const selectSession = useChatStore(state => state.selectSession)
  const deleteSession = useChatStore(state => state.deleteSession)
  const renameSession = useChatStore(state => state.renameSession)
  const setSessionPinned = useChatStore(state => state.setSessionPinned)
  const selectProject = useSettingsStore(state => state.selectProject)
  const currentProject = useSettingsStore(state => state.currentProject)
  const setConfigModalOpen = useSettingsStore(state => state.setConfigModalOpen)
  const openCodeIndexSettings = useSettingsStore(state => state.openCodeIndexSettings)

  const codeIndexSnapshot = useCodeIndexStore(selectCurrentCodeIndexStatus)
  const waitingSessions = useRunStore(state => state.waitingSessions)
  const cancelExecution = useAgentStore(state => state.cancelExecution)

  // 搜索与过滤局部状态
  const [filterText, setFilterText] = useState('')
  const [isFilterOpen, setIsFilterOpen] = useState(false)
  const filterInputRef = useRef<HTMLInputElement>(null)

  const openSearch = () => {
    setIsFilterOpen(true)
    setTimeout(() => {
      filterInputRef.current?.focus()
      filterInputRef.current?.select()
    }, 20)
  }

  const closeSearch = () => {
    setFilterText('')
    setIsFilterOpen(false)
  }

  /** 后台运行中会话：非焦点、非终态 run，按 sessionId 去重；仅活跃集合变化时重渲染 */
  const runningSessions = useRunStore(
    state => selectBackgroundRunningSessions(state, currentSessionId)

  )

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editValue, setEditValue] = useState('')
  const [openMenuSessionId, setOpenMenuSessionId] = useState<string | null>(null)
  const editInputRef = useRef<HTMLInputElement>(null)
  const editCancelledRef = useRef(false)

  const containerRef = useRef<HTMLDivElement>(null)

  const getSidebarRightEdge = (): number => {
    const shell = containerRef.current?.closest('.sidebar-shell')
    if (shell) {
      return shell.getBoundingClientRect().right
    }
    return 260
  }

  const [pinnedProjects, setPinnedProjects] = useState<Record<string, boolean>>(getStoredPinnedProjects)
  const [archivedProjects, setArchivedProjects] = useState<Record<string, boolean>>(getStoredArchivedProjects)
  const [openMenuProjectPath, setOpenMenuProjectPath] = useState<string | null>(null)
  const [isArchivedSectionExpanded, setIsArchivedSectionExpanded] = useState(false)
  const pinnedSessionOrder = useLayoutStore(state => state.pinnedSessionOrder)
  const setPinnedSessionOrder = useLayoutStore(state => state.setPinnedSessionOrder)
  const pinnedProjectOrder = useLayoutStore(state => state.pinnedProjectOrder)
  const setPinnedProjectOrder = useLayoutStore(state => state.setPinnedProjectOrder)

  const togglePinProject = (path: string) => {
    setPinnedProjects(prev => {
      const next = { ...prev, [path]: !prev[path] }
      setStoredPinnedProjects(next)
      return next
    })
  }

  const toggleArchiveProject = (path: string) => {
    setArchivedProjects(prev => {
      const next = { ...prev, [path]: !prev[path] }
      setStoredArchivedProjects(next)
      return next
    })
  }

  const handleDeleteProject = async (projectPath: string, projectSessions: PrimarySession[]) => {
    const response = await confirmDialog({
      type: 'warning',
      title: '删除项目',
      message: `确定要删除项目“${getProjectName(projectPath)}”吗？`,
      detail: `这将删除该项目下的所有会话（共 ${projectSessions.length} 个任务），删除后无法恢复。`,
      buttons: ['取消', '删除'],
      defaultId: 0
    })
    if (response !== 1) return
    try {
      const drafts = sessions.filter(session => session.kind === 'primary' && session.isDraft &&
        session.workspaceRoot === projectPath && (session.mode === 'learn') === (surface === 'learn'))
      for (const session of [...projectSessions, ...drafts]) {
        await deleteSession(session.id)
      }
    } catch (err) {
      await confirmDialog({
        type: 'error',
        title: '无法删除项目',
        message: err instanceof Error ? err.message : '删除项目会话失败',
        detail: '请先停止运行中的任务，再重试删除。',
        buttons: ['确定']
      })
    }
  }

  const handleOpenProjectDirectory = async (path: string) => {
    try {
      await window.api.invoke('workspace:open-directory', { path })
    } catch (err) {
      console.error('打开项目目录失败:', err)
    }
  }

  // 项目树悬停卡片（hover 超过 1s 后弹出）
  const [hoveredProject, setHoveredProject] = useState<{
    path: string
    rect: DOMRect
    sessions: PrimarySession[]
    indexStatus: string | null
  } | null>(null)
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const sidebarCollapsed = useLayoutStore(state => state.sidebarCollapsed)

  // 当项目菜单打开或侧栏收起时立即关闭 hover 浮窗
  useEffect(() => {
    if (openMenuProjectPath || sidebarCollapsed) {
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = null
      }
      setHoveredProject(null)
    }
  }, [openMenuProjectPath, sidebarCollapsed])

  const handleProjectMouseEnter = (
    e: React.MouseEvent<HTMLDivElement>,
    path: string,
    projectSessions: PrimarySession[],
    indexStatus: string | null
  ) => {
    if (openMenuProjectPath || sidebarCollapsed) return
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    const target = e.currentTarget
    hoverTimerRef.current = setTimeout(() => {
      if (openMenuProjectPath || sidebarCollapsed || !target.isConnected) return
      setHoveredProject({
        path,
        rect: target.getBoundingClientRect(),
        sessions: projectSessions,
        indexStatus
      })
    }, 1000) // 超过 1 秒钟才出现信息悬浮窗
  }

  const handleProjectMouseLeave = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
    closeTimerRef.current = setTimeout(() => {
      setHoveredProject(null)
    }, 200)
  }

  const handlePopoverMouseEnter = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  const handlePopoverMouseLeave = () => {
    setHoveredProject(null)
  }

  // 仅在项目悬浮窗打开期间监听滚动关闭，避免全局捕获期监听影响消息流滚动；卸载时清理定时器。
  useEffect(() => {
    if (!hoveredProject) return
    const handleScroll = () => {
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = null
      }
      setHoveredProject(null)
    }
    window.addEventListener('scroll', handleScroll, { capture: true, passive: true })
    return () => {
      window.removeEventListener('scroll', handleScroll, true)
    }
  }, [hoveredProject])

  useEffect(() => () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
  }, [])

  useEffect(() => {
    if (editingId && editInputRef.current) {
      editInputRef.current.focus()
      editInputRef.current.select()
    }
  }, [editingId])

  // Ctrl+N 快捷键监听
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.isComposing) return
      if (event.key.toLowerCase() !== 'n') return
      if (isEditableKeyboardTarget(event.target) && !isComposerKeyboardTarget(event.target)) return
      event.preventDefault()
      void createNewSession(currentProject || undefined)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [createNewSession, currentProject])

  // Ctrl+P 快捷键监听会话检索（若已在搜索框内再次按下且内容为空，支持直接收起）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 'p') return
      if (event.target === filterInputRef.current) {
        event.preventDefault()
        if (!filterText.trim()) {
          closeSearch()
        } else {
          filterInputRef.current?.select()
        }
        return
      }
      if (isEditableKeyboardTarget(event.target)) return
      event.preventDefault()
      if (useLayoutStore.getState().sidebarCollapsed) {
        useLayoutStore.getState().toggleSidebar()
      }
      openSearch()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [filterText])

  const sidebarActiveSessionId = resolveSidebarActiveSessionId(sessions, currentSessionId)
  const surface: 'dev' | 'learn' = currentMode === 'learn' ? 'learn' : 'dev'

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 'l' || !currentProject) return
      event.preventDefault()
      void (currentMode === 'learn' ? switchToDevSurface() : switchToLearningSurface())
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [currentMode, currentProject])

  // 项目分组派生：会话抽屉按面过滤（§20.2）；同时记录各工作区最新活动时间（含新建草稿），避免新工作区沉底。
  const rootSessions = useMemo(() => listSidebarSessionsForSurface(sessions, surface), [sessions, surface])
  const { projectGroups, projectLatestActivity } = useMemo(() => {
    const groups: Record<string, ReturnType<typeof listSidebarRootSessions>> = {}
    const latestActivity: Record<string, number> = {}
    const bumpActivity = (workspaceRoot: string, ts: number) => {
      if (!workspaceRoot) return
      if ((latestActivity[workspaceRoot] ?? 0) < ts) {
        latestActivity[workspaceRoot] = ts
      }
    }
    for (const session of rootSessions) {
      const p = session.workspaceRoot
      if (!p) continue
      if (!groups[p]) groups[p] = []
      groups[p].push(session)
      bumpActivity(p, session.updatedAt || session.createdAt || 0)
    }
    for (const session of sessions) {
      if (session.kind === 'primary' && session.isDraft && (session.mode === 'learn') === (surface === 'learn')) {
        groups[session.workspaceRoot] ??= []
        bumpActivity(session.workspaceRoot, session.updatedAt || session.createdAt || 0)
      }
    }
    return { projectGroups: groups, projectLatestActivity: latestActivity }
  }, [rootSessions, sessions, surface])

  // 项目分组与排序（分离归档与置顶排序，置顶项目遵循 pinnedProjectOrder 顺序；未置顶按最新活动降序）
  const { activeProjectEntries, archivedProjectEntries, pinnedProjectPaths } = useMemo(() => {
    const entries = Object.entries(projectGroups)
    const pinnedEntries: [string, PrimarySession[]][] = []
    const unpinnedEntries: [string, PrimarySession[]][] = []
    const archived: [string, PrimarySession[]][] = []

    for (const entry of entries) {
      if (archivedProjects[entry[0]]) {
        archived.push(entry)
      } else if (pinnedProjects[entry[0]]) {
        pinnedEntries.push(entry)
      } else {
        unpinnedEntries.push(entry)
      }
    }

    unpinnedEntries.sort(
      ([pathA], [pathB]) => (projectLatestActivity[pathB] ?? 0) - (projectLatestActivity[pathA] ?? 0)
    )

    const orderedPinned = orderPinnedItems(
      pinnedEntries,
      pinnedProjectOrder,
      ([projectPath]) => projectPath
    )

    return {
      activeProjectEntries: [...orderedPinned, ...unpinnedEntries],
      archivedProjectEntries: archived,
      pinnedProjectPaths: orderedPinned.map(([projectPath]) => projectPath)
    }
  }, [projectGroups, projectLatestActivity, pinnedProjects, archivedProjects, pinnedProjectOrder])

  // 项目展开持久化状态：渲染对缺省键视为展开，故初始化只需还原持久化记录，
  // 不必等会话加载完补齐键（会话异步到达前项目表为空，补键会丢持久化值）
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>(() => getStoredExpandedProjects())

  // 同步新项目并写入缓存
  const toggleProjectExpand = (projectPath: string) => {
    setExpandedProjects(prev => {
      // 与渲染口径一致：缺省视为展开，取反即「当前是否折叠」
      const next = { ...prev, [projectPath]: prev[projectPath] === false }
      setStoredExpandedProjects(next)
      return next
    })
  }

  /** 每个项目会话列表是否已点「显示更多」 */
  const [expandedSessionLists, setExpandedSessionLists] = useState<Record<string, boolean>>({})

  const getProjectName = (pathStr: string) => {
    const parts = pathStr.split(/[\\/]/)
    return parts[parts.length - 1] || pathStr
  }

  const getDisplayTitle = (session: Session) => {
    return session.title || SESSION_PLACEHOLDER_TITLE
  }

  const formatDetailTitleTime = (ts: number) => {
    const d = new Date(ts)
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }

  const handleDelete = async (sessionId: string) => {
    const session = sessions.find((candidate): candidate is PrimarySession => candidate.id === sessionId && candidate.kind === 'primary')
    if (!session) return
    await deleteSessionWithConfirmation({ session, sessions, deleteSession })
  }

  const startEditing = (session: Session) => {
    editCancelledRef.current = false
    setEditingId(session.id)
    setEditValue(getDisplayTitle(session))
  }

  const cancelEditing = () => {
    setEditingId(null)
    setEditValue('')
  }

  const submitRename = async (sessionId: string) => {
    if (editCancelledRef.current) {
      editCancelledRef.current = false
      return
    }
    const session = sessions.find(s => s.id === sessionId)
    const trimmed = editValue.trim()
    if (!session || !trimmed) {
      cancelEditing()
      return
    }
    const finalTitle = clampSessionTitle(trimmed)
    if (finalTitle !== getDisplayTitle(session)) {
      await renameSession(sessionId, finalTitle)
    }
    cancelEditing()
  }

  const handleEditKeyDown = (e: React.KeyboardEvent, sessionId: string) => {
    e.stopPropagation()
    if (e.key === 'Enter') {
      e.preventDefault()
      void submitRename(sessionId)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      editCancelledRef.current = true
      cancelEditing()
    }
  }

  const pinnedSessions = useMemo(() => {
    const raw = listSidebarSessionsForSurface(sessions, surface).filter(
      session => session.pinned === true
    )
    return orderPinnedItems(raw, pinnedSessionOrder, session => session.id)
  }, [sessions, surface, pinnedSessionOrder])

  const togglePin = (session: PrimarySession) => {
    setOpenMenuSessionId(null)
    void setSessionPinned(session.id, !session.pinned)
  }

  // 过滤处理逻辑：支持按会话标题或所属项目名检索
  const normalizedFilter = filterText.trim().toLowerCase()
  const filterSessionMatch = (session: PrimarySession) => {
    if (!normalizedFilter) return true
    return (
      getDisplayTitle(session).toLowerCase().includes(normalizedFilter) ||
      getProjectName(session.workspaceRoot).toLowerCase().includes(normalizedFilter)
    )
  }
  const matchedRootSessions = rootSessions.filter(filterSessionMatch)
  const filteredSessionCount = matchedRootSessions.length
  const firstMatchedSession = matchedRootSessions.find(session => !session.loadError) ?? null

  /** 单条高密度会话行（ThreadItem） */
  const renderSessionRow = (
    session: PrimarySession,
    leadingIcon?: React.ReactNode,
    dragOptions?: {
      dragProps: ReturnType<ReturnType<typeof useDraggableReorderList<PrimarySession>>['getItemDragProps']>
      dragState: ReturnType<ReturnType<typeof useDraggableReorderList<PrimarySession>>['getItemDragState']>
    }
  ) => {
    const isActive = session.id === sidebarActiveSessionId
    const isEditing = editingId === session.id
    const displayTitle = getDisplayTitle(session)
    const waitingBadge = waitingSessions.find(w => w.sessionId === session.id)
    const showWaiting = !!waitingBadge && !isActive
    const runningBadge = runningSessions.find(r => r.sessionId === session.id)
    const showRunning = !!runningBadge && !isActive
    const detailTitle = `${displayTitle}\n${formatDetailTitleTime(session.updatedAt)}${session.messageCount > 0 ? `，${session.messageCount} 条对话` : ''}`
    const compactTime = formatCompactRelativeTime(session.updatedAt)
    const runningGrid = showRunning && !showWaiting ? <SidebarRunningGrid /> : null
    const dragState = dragOptions?.dragState
    const dragProps = !isEditing ? dragOptions?.dragProps : undefined
    // 读不出来的会话只展示原因，不能打开；菜单里的删除、重命名仍可用
    const unreadableReason = session.loadError ? SESSION_LOAD_ERROR_LABELS[session.loadError] : null

    return (
      <div
        key={session.id}
        className={[
          'sidebar-session-row',
          isActive ? 'sidebar-session-row--active' : '',
          openMenuSessionId === session.id ? 'sidebar-session-row--menu-open' : '',
          unreadableReason ? 'sidebar-session-row--unreadable' : '',
          dragState?.isDragging ? 'sidebar-row--dragging' : ''
        ].filter(Boolean).join(' ')}
        title={unreadableReason ? `无法打开：${unreadableReason}` : showWaiting ? '等待你处理' : detailTitle}
        {...dragProps}
      >
        {dragState?.dropPosition === 'before' && (
          <div className="sidebar-drop-indicator--before" aria-hidden="true" />
        )}
        {dragState?.dropPosition === 'after' && (
          <div className="sidebar-drop-indicator--after" aria-hidden="true" />
        )}
        {isEditing ? (
          <TextInput
            ref={editInputRef}
            label="重命名会话"
            isLabelHidden
            size="sm"
            width="100%"
            className="flex-1 min-w-0 text-sm px-1 py-0.5 rounded border border-border-subtle text-text-primary bg-surface-canvas outline-none focus:border-accent-primary"
            value={editValue}
            onChange={(value) => setEditValue(value.slice(0, SESSION_TITLE_MAX_LENGTH))}
            onKeyDown={(e) => handleEditKeyDown(e, session.id)}
            onBlur={() => void submitRename(session.id)}
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <SideNavItem
            label={displayTitle}
            icon={runningGrid && leadingIcon ? runningGrid : leadingIcon}
            size="sm"
            isSelected={isActive}
            isDisabled={Boolean(unreadableReason)}
            onClick={() => {
              if (unreadableReason) return
              void selectSession(session.id)
            }}
            endContent={(
              <div className="sidebar-session-row__end-cluster flex items-center shrink-0">
                {showWaiting ? (
                  <SidebarStatusDot tone="warning" label="等待你处理" isPulsing />
                ) : (
                  <span className="sidebar-session-row__meta text-xs text-text-muted tabular-nums shrink-0">
                    {compactTime}
                  </span>
                )}
              </div>
            )}
          />
        )}
        {!isEditing && runningGrid && !leadingIcon && (
          <span className="sidebar-session-row__running-gutter">{runningGrid}</span>
        )}
        {!isEditing && (
          <div className="sidebar-session-row__actions">
            <DropdownMenu
              isMenuOpen={openMenuSessionId === session.id}
              onOpenChange={(open) => setOpenMenuSessionId(open ? session.id : null)}
              button={{
                label: '会话操作',
                icon: <span className="sidebar-session-menu__ellipsis" aria-hidden>⋯</span>,
                variant: 'ghost',
                size: 'sm',
                isIconOnly: true,
                tooltip: '会话操作'
              }}
            >
              {session.mode !== 'learn' && <DropdownMenuItem
                label={session.memoryOptOut ? '允许本会话记忆' : '本会话不记忆'}
                onClick={() => {
                  setOpenMenuSessionId(null)
                  void window.api.invoke('session:set-memory-opt-out', { sessionId: session.id, optOut: !session.memoryOptOut }).catch(err => {
                    void confirmDialog({ type: 'error', title: '无法更新记忆设置', message: err instanceof Error ? err.message : '更新失败', buttons: ['确定'], defaultId: 0, cancelId: 0 })
                  })
                }}
              />}
              {showWaiting || showRunning ? (
                <DropdownMenuItem
                  label="停止运行"
                  onClick={() => {
                    setOpenMenuSessionId(null)
                    void cancelExecution(
                      showWaiting ? waitingBadge?.runId : runningBadge?.runId
                    )
                  }}
                />
              ) : (
                <>
                  <DropdownMenuItem
                    label={session.pinned ? '取消置顶' : '置顶'}
                    onClick={() => togglePin(session)}
                  />
                  <DropdownMenuItem
                    label="重命名"
                    onClick={() => {
                      setOpenMenuSessionId(null)
                      startEditing(session)
                    }}
                  />
                  <DropdownMenuItem
                    label="复制全部对话"
                    onClick={() => {
                      setOpenMenuSessionId(null)
                      void exportSession(session.id, 'clipboard')
                    }}
                  />
                  <DropdownMenuItem
                    label="导出为 .md 文件"
                    onClick={() => {
                      setOpenMenuSessionId(null)
                      void exportSession(session.id, 'file')
                    }}
                  />
                  <DropdownMenuItem
                    label="删除"
                    style={{ color: 'var(--color-error)' }}
                    onClick={() => {
                      setOpenMenuSessionId(null)
                      void handleDelete(session.id)
                    }}
                  />
                </>
              )}
            </DropdownMenu>
          </div>
        )}
      </div>
    )
  }

  const visiblePinnedSessions = pinnedSessions.filter(filterSessionMatch)
  const pinnedSessionsReorder = useDraggableReorderList({
    items: visiblePinnedSessions,
    getId: session => session.id,
    onReorder: setPinnedSessionOrder
  })
  const pinnedProjectsReorder = useDraggableReorderList({
    items: pinnedProjectPaths,
    getId: path => path,
    onReorder: setPinnedProjectOrder
  })
  useScrollFadeMask(containerRef, {
    selector: '.sidebar-astryx-nav > div:nth-of-type(2)',
    fadeSize: 20
  })

  return (
    <div ref={containerRef} className="relative w-full h-full flex flex-col">
      <SideNav
        className="bg-[var(--surface-sidebar)] select-none sidebar-astryx-nav"
        style={{ width: '100%' }}
        topContent={(
          <div className="sidebar-top-actions flex flex-col gap-0.5 w-full px-2 pt-2">
            {/* 项目级表面切换：开发 | 学习（§12.1）。学习有独立会话，不原地改变开发会话 */}
            <div
              className={`sidebar-surface-switch${!currentProject ? ' sidebar-surface-switch--disabled' : ''}`}
              role="group"
              aria-label="开发或学习表面"
              data-surface={surface}
            >
              <span className="sidebar-surface-switch__thumb" aria-hidden="true" />
              <button
                type="button"
                className={`sidebar-surface-switch__btn${surface === 'dev' ? ' sidebar-surface-switch__btn--active' : ''}`}
                aria-pressed={surface === 'dev'}
                disabled={!currentProject || surface === 'dev'}
                title="开发  Ctrl+Alt+L"
                onClick={() => void switchToDevSurface()}
              >
                <CodeIcon size={14} />
                <span className="sidebar-surface-switch__label">开发</span>
              </button>
              <button
                type="button"
                className={`sidebar-surface-switch__btn${surface === 'learn' ? ' sidebar-surface-switch__btn--active' : ''}`}
                aria-pressed={surface === 'learn'}
                disabled={!currentProject || surface === 'learn'}
                title="学习  Ctrl+Alt+L"
                onClick={() => void switchToLearningSurface()}
              >
                <BookIcon size={14} />
                <span className="sidebar-surface-switch__label">学习</span>
              </button>
            </div>

            {/* 1. 主动作按钮：新会话（默认透明无边框，hover 才有轻微背景） */}
            <button
              type="button"
              className="sidebar-action-btn w-full h-[34px] flex items-center justify-between px-3 rounded text-[13px] font-medium text-text-secondary hover:text-text-primary transition-colors"
              onClick={() => createNewSession(currentProject || undefined)}
            >
              <div className="flex items-center gap-2">
                <PlusIcon size={15} />
                <span>新会话</span>
              </div>
              <span className="text-xs font-normal text-text-muted tabular-nums">
                {newSessionShortcutLabel()}
              </span>
            </button>

            {/* 2. 添加工作区（默认透明无边框，hover 才有轻微背景） */}
            <button
              type="button"
              className="sidebar-action-btn w-full h-[34px] flex items-center gap-2 px-3 rounded text-[13px] font-medium text-text-secondary hover:text-text-primary transition-colors"
              onClick={selectProject}
            >
              <FolderIcon size={15} />
              <span>添加工作区</span>
            </button>

            {/* 3. 搜索会话：平时为与上方对齐的动作行，点击或按 Ctrl+P 后原地切换为可随时清空/关闭的搜索栏 */}
            {!isFilterOpen ? (
              <button
                type="button"
                className="sidebar-action-btn w-full h-[34px] flex items-center justify-between px-3 rounded text-[13px] font-medium text-text-secondary hover:text-text-primary transition-colors"
                onClick={openSearch}
              >
                <div className="flex items-center gap-2">
                  <SearchIcon size={15} />
                  <span>搜索会话</span>
                </div>
                <span className="text-xs font-normal text-text-muted tabular-nums">
                  {searchSessionShortcutLabel()}
                </span>
              </button>
            ) : (
              <div className="sidebar-search-bar" role="search" aria-label="搜索会话">
                <SearchIcon size={14} className="sidebar-search-bar__icon" />
                <input
                  ref={filterInputRef}
                  type="text"
                  className="sidebar-search-bar__input"
                  aria-label="搜索会话"
                  placeholder="搜索会话标题或项目…"
                  spellCheck={false}
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  onBlur={(e) => {
                    const nextTarget = e.relatedTarget as Node | null
                    if (nextTarget && e.currentTarget.parentElement?.contains(nextTarget)) {
                      return
                    }
                    if (!filterText.trim()) {
                      setIsFilterOpen(false)
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      closeSearch()
                    } else if (e.key === 'Enter' && firstMatchedSession) {
                      e.preventDefault()
                      void selectSession(firstMatchedSession.id)
                    }
                  }}
                />
                {normalizedFilter && (
                  <span className="sidebar-search-bar__count" aria-live="polite">
                    {filteredSessionCount}
                  </span>
                )}
                <button
                  type="button"
                  className="sidebar-search-bar__close"
                  aria-label="关闭搜索"
                  title="关闭搜索 (Esc)"
                  onClick={closeSearch}
                >
                  <span aria-hidden="true">×</span>
                </button>
              </div>
            )}
          </div>
        )}
        footer={(
          <div className="sidebar-footer-actions flex items-center justify-between w-full px-2 py-1">
            <IconButton
              label="设置"
              icon={<SettingsIcon size={16} />}
              variant="ghost"
              size="sm"
              tooltip="设置"
              onClick={() => setConfigModalOpen(true)}
            />
          </div>
        )}
      >
        {/* 置顶分区 */}
        {visiblePinnedSessions.length > 0 && (
          <SideNavSection title="置顶">
            {visiblePinnedSessions.map((session) =>
              renderSessionRow(session, <PinIcon size={14} />, {
                dragProps: pinnedSessionsReorder.getItemDragProps(session),
                dragState: pinnedSessionsReorder.getItemDragState(session)
              })
            )}
          </SideNavSection>
        )}

        {/* 项目树分区 */}
        <SideNavSection title="项目">
          {activeProjectEntries.map(([projectPath, projectSessions]) => {
            const filteredProjectSessions = projectSessions.filter(filterSessionMatch)
            if (filteredProjectSessions.length === 0 && normalizedFilter) return null

            const isExpanded = Boolean(normalizedFilter) || expandedProjects[projectPath] !== false
            const selectedIndex = filteredProjectSessions.findIndex(session => session.id === sidebarActiveSessionId)
            const selectedBeyondPreview = selectedIndex >= SIDEBAR_SESSION_PREVIEW_COUNT
            const userExpandedSessions = expandedSessionLists[projectPath] === true
            const isSessionListExpanded = Boolean(normalizedFilter) || userExpandedSessions || selectedBeyondPreview
            const visibleSessions =
              isSessionListExpanded || filteredProjectSessions.length <= SIDEBAR_SESSION_PREVIEW_COUNT
                ? filteredProjectSessions
                : filteredProjectSessions.slice(0, SIDEBAR_SESSION_PREVIEW_COUNT)
            const showMoreToggle = !normalizedFilter && filteredProjectSessions.length > SIDEBAR_SESSION_PREVIEW_COUNT
            const isPinned = pinnedProjects[projectPath] === true
            const projectDragState = isPinned
              ? pinnedProjectsReorder.getItemDragState(projectPath)
              : null
            const projectDragProps = isPinned
              ? pinnedProjectsReorder.getItemDragProps(projectPath)
              : undefined
            const isMenuOpen = openMenuProjectPath === projectPath
            const projectIndexStatus = codeIndexSnapshot?.enabled === true &&
              codeIndexSnapshot.workspaceRoot === projectPath &&
              (codeIndexSnapshot.status === 'building' ||
                codeIndexSnapshot.status === 'degraded' ||
                codeIndexSnapshot.status === 'unavailable')
                ? codeIndexSnapshot.status
                : null

            return (
              <div key={projectPath} className="sidebar-project-group mb-0.5">
                {/* 项目标题行：加粗字体，hover 显示操作（三个点与新建会话按钮） */}
                {/* 折叠由标题按钮承担键盘焦点；Alt+方向键重排从按钮冒泡到行上的拖拽处理 */}
                <div
                  className={`sidebar-project-header flex items-center justify-between px-2 py-1 rounded cursor-pointer group transition-colors select-none ${
                    isMenuOpen ? 'sidebar-project-header--menu-open' : ''
                  } ${projectDragState?.isDragging ? 'sidebar-row--dragging' : ''}`}
                  onClick={() => toggleProjectExpand(projectPath)}
                  onMouseEnter={(e) =>
                    handleProjectMouseEnter(
                      e,
                      projectPath,
                      filteredProjectSessions,
                      projectIndexStatus
                    )
                  }
                  onMouseLeave={handleProjectMouseLeave}
                  {...projectDragProps}
                >
                  {projectDragState?.dropPosition === 'before' && (
                    <div className="sidebar-drop-indicator--before" aria-hidden="true" />
                  )}
                  {projectDragState?.dropPosition === 'after' && (
                    <div className="sidebar-drop-indicator--after" aria-hidden="true" />
                  )}
                  <button
                    type="button"
                    className="sidebar-project-header__toggle flex items-center gap-1.5 min-w-0 flex-1"
                    aria-expanded={isExpanded}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleProjectExpand(projectPath)
                    }}
                  >
                    <ProjectFolderIcon expanded={isExpanded} />
                    <span className="text-[14px] font-semibold text-text-primary truncate">
                      {getProjectName(projectPath)}
                    </span>
                    {isPinned && (
                      <span title="已置顶" className="shrink-0 text-text-muted inline-flex">
                        <PinIcon size={11} className="rotate-45" />
                      </span>
                    )}
                  </button>

                  {/* 悬停/菜单打开时展示操作按钮；默认展示代码索引状态（若有） */}
                  <div className="flex items-center gap-1 shrink-0">
                    {projectIndexStatus !== null && (
                      <div className="sidebar-project-header__status">
                        <SidebarStatusDot
                          tone={projectIndexStatus === 'building' ? 'accent' : 'warning'}
                          label={projectIndexStatus === 'building' ? '正在建立代码索引' : '代码索引不可用'}
                          isPulsing={projectIndexStatus === 'building'}
                          onActivate={openCodeIndexSettings}
                        />
                      </div>
                    )}

                    <div
                      className="sidebar-project-header__actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <DropdownMenu
                        isMenuOpen={isMenuOpen}
                        onOpenChange={(open) => {
                          setOpenMenuProjectPath(open ? projectPath : null)
                          if (open) {
                            if (hoverTimerRef.current) {
                              clearTimeout(hoverTimerRef.current)
                              hoverTimerRef.current = null
                            }
                            setHoveredProject(null)
                          }
                        }}
                        button={{
                          label: '项目操作',
                          icon: <span className="sidebar-session-menu__ellipsis" aria-hidden>⋯</span>,
                          variant: 'ghost',
                          size: 'sm',
                          isIconOnly: true,
                          tooltip: '项目操作'
                        }}
                      >
                        <DropdownMenuItem
                          label={isPinned ? '取消置顶' : '置顶'}
                          onClick={() => {
                            setOpenMenuProjectPath(null)
                            togglePinProject(projectPath)
                          }}
                        />
                        <DropdownMenuItem
                          label="复制项目路径"
                          onClick={() => {
                            setOpenMenuProjectPath(null)
                            void navigator.clipboard.writeText(projectPath)
                          }}
                        />
                        <DropdownMenuItem
                          label="归档"
                          onClick={() => {
                            setOpenMenuProjectPath(null)
                            toggleArchiveProject(projectPath)
                          }}
                        />
                        <DropdownMenuItem
                          label="删除"
                          style={{ color: 'var(--color-error)' }}
                          onClick={() => {
                            setOpenMenuProjectPath(null)
                            void handleDeleteProject(projectPath, projectSessions)
                          }}
                        />
                      </DropdownMenu>

                      <button
                        type="button"
                        className="sidebar-project-add-btn w-6 h-6 flex items-center justify-center rounded text-text-muted hover:text-text-primary hover:bg-surface-hover transition-colors"
                        title="在此项目下新建会话"
                        aria-label="在此项目下新建会话"
                        onClick={(e) => {
                          e.stopPropagation()
                          if (hoverTimerRef.current) {
                            clearTimeout(hoverTimerRef.current)
                            hoverTimerRef.current = null
                          }
                          setHoveredProject(null)
                          void createNewSession(projectPath)
                        }}
                      >
                        <PlusIcon size={14} />
                      </button>
                    </div>
                  </div>
                </div>

                {/* 项目内会话列表 */}
                {isExpanded && (
                  <div className="sidebar-project-children">
                    {visibleSessions.map((session) => renderSessionRow(session))}
                    {showMoreToggle && (
                      <Button
                        label={isSessionListExpanded ? '收起' : '显示更多'}
                        variant="ghost"
                        size="sm"
                        width="100%"
                        type="button"
                        className="w-full text-left pl-[31px] pr-2 py-1 text-xs text-text-muted hover:text-text-secondary transition-colors"
                        onClick={(e) => {
                          e.stopPropagation()
                          setExpandedSessionLists(prev => ({
                            ...prev,
                            [projectPath]: !isSessionListExpanded
                          }))
                        }}
                      />
                    )}
                  </div>
                )}
              </div>
            )
          })}

          {/* 已归档项目折叠分区 */}
          {archivedProjectEntries.length > 0 &&
            (!normalizedFilter ||
              archivedProjectEntries.some(([, projectSessions]) =>
                projectSessions.some(filterSessionMatch)
              )) && (
            <div className="sidebar-archived-projects-section mt-2 pt-2 border-t border-border-subtle">
              <button
                type="button"
                className="sidebar-archived-projects-toggle flex items-center justify-between w-full px-2 py-1 text-xs font-medium text-text-muted cursor-pointer hover:text-text-secondary select-none"
                aria-expanded={Boolean(normalizedFilter) || isArchivedSectionExpanded}
                onClick={() => setIsArchivedSectionExpanded(prev => !prev)}
              >
                <div className="flex items-center gap-1.5">
                  <span
                    className={`transition-transform duration-150 inline-block shrink-0 ${
                      Boolean(normalizedFilter) || isArchivedSectionExpanded ? 'rotate-0' : '-rotate-90'
                    }`}
                  >
                    <ChevronDownIcon size={12} />
                  </span>
                  <span>已归档项目 ({archivedProjectEntries.length})</span>
                </div>
              </button>
              {(Boolean(normalizedFilter) || isArchivedSectionExpanded) && (
                <div className="mt-1">
                  {archivedProjectEntries.map(([projectPath, projectSessions]) => {
                    const filteredProjectSessions = projectSessions.filter(filterSessionMatch)
                    if (filteredProjectSessions.length === 0 && normalizedFilter) return null
                    const isExpanded = Boolean(normalizedFilter) || expandedProjects[projectPath] !== false
                    const isMenuOpen = openMenuProjectPath === projectPath

                    return (
                      <div key={projectPath} className="sidebar-project-group mb-0.5 opacity-80 hover:opacity-100 transition-opacity">
                        <div
                          className={`sidebar-project-header flex items-center justify-between px-2 py-1 rounded cursor-pointer group transition-colors select-none ${
                            isMenuOpen ? 'sidebar-project-header--menu-open' : ''
                          }`}
                          onClick={() => toggleProjectExpand(projectPath)}
                        >
                          <button
                            type="button"
                            className="sidebar-project-header__toggle flex items-center gap-1.5 min-w-0 flex-1"
                            aria-expanded={isExpanded}
                            onClick={(e) => {
                              e.stopPropagation()
                              toggleProjectExpand(projectPath)
                            }}
                          >
                            <ProjectFolderIcon expanded={isExpanded} />
                            <span className="text-[14px] font-semibold text-text-muted truncate">
                              {getProjectName(projectPath)}
                            </span>
                          </button>

                          <div
                            className="sidebar-project-header__actions"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <DropdownMenu
                              isMenuOpen={isMenuOpen}
                              onOpenChange={(open) => setOpenMenuProjectPath(open ? projectPath : null)}
                              button={{
                                label: '项目操作',
                                icon: <span className="sidebar-session-menu__ellipsis" aria-hidden>⋯</span>,
                                variant: 'ghost',
                                size: 'sm',
                                isIconOnly: true,
                                tooltip: '项目操作'
                              }}
                            >
                              <DropdownMenuItem
                                label="取消归档"
                                onClick={() => {
                                  setOpenMenuProjectPath(null)
                                  toggleArchiveProject(projectPath)
                                }}
                              />
                              <DropdownMenuItem
                                label="复制项目路径"
                                onClick={() => {
                                  setOpenMenuProjectPath(null)
                                  void navigator.clipboard.writeText(projectPath)
                                }}
                              />
                              <DropdownMenuItem
                                label="删除"
                                style={{ color: 'var(--color-error)' }}
                                onClick={() => {
                                  setOpenMenuProjectPath(null)
                                  void handleDeleteProject(projectPath, projectSessions)
                                }}
                              />
                            </DropdownMenu>
                          </div>
                        </div>

                        {isExpanded && (
                          <div className="sidebar-project-children">
                            {filteredProjectSessions.map((session) => renderSessionRow(session))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}
          {matchedRootSessions.filter(session => !session.workspaceRoot).map(session => renderSessionRow(session))}
          {rootSessions.length === 0 ? (
            <div className="sidebar-filter-empty" role="status" aria-live="polite">
              暂无会话
            </div>
          ) : normalizedFilter && filteredSessionCount === 0 ? (
            <div className="sidebar-filter-empty" role="status" aria-live="polite">
              <span>未找到包含“{filterText.trim()}”的会话</span>
              <button
                type="button"
                className="sidebar-filter-empty__clear"
                onClick={() => {
                  setFilterText('')
                  filterInputRef.current?.focus()
                }}
              >
                清除
              </button>
            </div>
          ) : null}
        </SideNavSection>
      </SideNav>

      {/* 鼠标在项目节点停留超过 1s 弹出的项目详情小窗口，使用 Portal 挂载到 body 防止被侧栏 overflow 裁剪 */}
      {typeof document !== 'undefined' && hoveredProject && createPortal(
        <div
          className="sidebar-project-popover fixed z-[9999] p-3 rounded-lg flex flex-col gap-2 min-w-[220px] max-w-[320px]"
          style={{
            left: Math.min(window.innerWidth - 320, getSidebarRightEdge() + 8),
            top: Math.max(8, Math.min(window.innerHeight - 130, hoveredProject.rect.top - 2))
          }}
          onMouseEnter={handlePopoverMouseEnter}
          onMouseLeave={handlePopoverMouseLeave}
        >
          {/* 1. 项目名字 */}
          <div className="flex items-center gap-2 min-w-0">
            <FolderIcon size={15} className="text-text-secondary shrink-0" />
            <span className="text-sm font-semibold text-text-primary truncate">
              {getProjectName(hoveredProject.path)}
            </span>
          </div>

          {/* 2. 几个任务 */}
          <div className="flex items-center gap-2 text-xs text-text-secondary">
            <TerminalIcon size={14} className="text-text-muted shrink-0" />
            <span className="tabular-nums">
              {hoveredProject.sessions.length} 个任务
            </span>
          </div>

          {/* 3. 最下面的路径：可点击，hover效果，点击直接打开当前项目根目录 */}
          <div
            role="button"
            tabIndex={0}
            title={hoveredProject.path}
            className="sidebar-project-popover__path flex items-center gap-1.5 px-2 py-1 -mx-1 rounded text-xs text-text-muted hover:text-text-primary hover:bg-surface-hover cursor-pointer transition-colors group/path min-w-0"
            onClick={(e) => {
              e.stopPropagation()
              void handleOpenProjectDirectory(hoveredProject.path)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                e.stopPropagation()
                void handleOpenProjectDirectory(hoveredProject.path)
              }
            }}
          >
            <FolderIcon size={13} className="shrink-0 text-text-muted group-hover/path:text-text-primary transition-colors" />
            <span className="truncate group-hover/path:underline decoration-border-subtle underline-offset-2">
              {hoveredProject.path}
            </span>
          </div>
        </div>,
        document.body
      )}
    </div>
  )
})

export const Sidebar: React.FC = () => {
  const sidebarCollapsed = useLayoutStore(state => state.sidebarCollapsed)
  const sidebarWidth = useLayoutStore(state => state.sidebarWidth)
  const shellRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)

  const {
    dragging: isResizing,
    onResizeMouseDown,
    onResizeDoubleClick
  } = useSplitPaneResize({
    shellRef,
    direction: 'left',
    widthMin: SIDEBAR_WIDTH_MIN,
    widthMax: SIDEBAR_WIDTH_MAX,
    defaultWidth: SIDEBAR_WIDTH_DEFAULT,
    collapseThresholdPx: SIDEBAR_COLLAPSE_THRESHOLD_PX,
    getCurrentWidth: () => useLayoutStore.getState().sidebarWidth,
    onCommitWidth: (width) => useLayoutStore.getState().setSidebarWidth(width),
    onLiveWidthChange: (width) => {
      if (innerRef.current) innerRef.current.style.width = `${width}px`
    },
    onCollapse: () => {
      if (!useLayoutStore.getState().sidebarCollapsed) {
        useLayoutStore.getState().toggleSidebar()
      }
    }
  })

  const shellClass = [
    'sidebar-shell',
    sidebarCollapsed ? 'sidebar-shell--collapsed' : '',
    isResizing ? 'sidebar-shell--resizing' : ''
  ].filter(Boolean).join(' ')

  /*
   * 分栏光缝的状态只写 documentElement 一个属性：CSS 负责 120ms 的生长动画，
   * React 不参与逐帧。折叠态下不保留 hover，避免手柄卸载后光缝仍亮着。
   */
  const seamHoverRef = useRef(false)
  const syncSeam = useCallback(() => {
    const root = document.documentElement
    if (!sidebarCollapsed && isResizing) {
      root.dataset.sidebarSeam = 'drag'
    } else if (!sidebarCollapsed && seamHoverRef.current) {
      root.dataset.sidebarSeam = 'hover'
    } else {
      delete root.dataset.sidebarSeam
    }
  }, [isResizing, sidebarCollapsed])

  useEffect(() => {
    syncSeam()
  }, [syncSeam])

  useEffect(() => () => {
    delete document.documentElement.dataset.sidebarSeam
  }, [])

  return (
    <div
      ref={shellRef}
      className={shellClass}
      style={{ width: sidebarCollapsed ? 0 : sidebarWidth }}
      aria-hidden={sidebarCollapsed}
    >
      <div
        ref={innerRef}
        className="sidebar-shell__inner"
        style={{
          width: sidebarWidth,
          transform: sidebarCollapsed ? 'translateX(-100%)' : 'none'
        }}
      >
        {/* 顶行占位：给常驻 chrome 让位并承担侧栏范围内的窗口拖拽 */}
        <div className="sidebar-topbar" />

        {/* 导航区域 */}
        <div className="sidebar-shell__nav">
          <SidebarSessions />
        </div>
      </div>
      {!sidebarCollapsed && (
        <div
          className="sidebar-shell__resize-handle"
          onMouseDown={onResizeMouseDown}
          onDoubleClick={onResizeDoubleClick}
          onMouseEnter={() => {
            seamHoverRef.current = true
            syncSeam()
          }}
          onMouseLeave={() => {
            seamHoverRef.current = false
            syncSeam()
          }}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整会话导航宽度（双击恢复默认宽度，拖拽中按 Escape 还原）"
        />
      )}
    </div>
  )
}

/**
 * 常驻窗口 chrome：品牌、侧栏开合与更新入口钉在窗口顶部，不被栏位插槽裁切。
 * 由 App 挂在 AppShell 之外（#root 直属）：DOM 上不被任何栏位插槽裁切——
 * Electron 的 app-region 命中按 DOM 祖先计算，留在侧栏插槽内时折叠后
 * no-drag 豁免区随 0 宽裁切成空，按钮看得见却点不到。
 */
export interface SidebarChromeProps {
  updateSnapshot?: AppUpdateSnapshot | null
}

export const SidebarChrome: React.FC<SidebarChromeProps> = ({
  updateSnapshot = null
}) => {
  const sidebarCollapsed = useLayoutStore(state => state.sidebarCollapsed)
  const sidebarWidth = useLayoutStore(state => state.sidebarWidth)
  const chromeRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const chrome = chromeRef.current
    const shell = document.querySelector<HTMLElement>('.sidebar-shell')
    if (!chrome || !shell || typeof ResizeObserver === 'undefined') return

    const syncWidth = () => {
      const width = shell.getBoundingClientRect().width
      // 折叠时保留最近非零宽度，供展开首帧使用
      if (width > 0) chrome.style.setProperty('--sidebar-current-width', `${width}px`)
    }
    syncWidth()
    const observer = new ResizeObserver(syncWidth)
    observer.observe(shell)
    return () => observer.disconnect()
  }, [])

  const chromeStyle = {
    '--sidebar-current-width': `${sidebarWidth}px`,
    width: sidebarCollapsed ? 'auto' : 'var(--sidebar-current-width)',
  } as React.CSSProperties

  return (
    <div
      ref={chromeRef}
      className={`sidebar-chrome${sidebarCollapsed ? ' sidebar-chrome--collapsed' : ''}`}
      style={chromeStyle}
    >
      <div className="sidebar-topbar__brand">
        <NovaLogo size={24} />
      </div>
      <div className="sidebar-topbar__actions">
        <IconButton
          label={sidebarCollapsed ? '展开会话导航' : '折叠会话导航'}
          icon={<PanelLeftIcon size={16} />}
          variant="ghost"
          size="sm"
          className="sidebar-topbar__toggle"
          tooltip={sidebarCollapsed ? '展开会话导航' : '折叠会话导航'}
          onClick={() => useLayoutStore.getState().toggleSidebar()}
        />
      </div>
      <div className="sidebar-topbar__update">
        <UpdateIndicator snapshot={updateSnapshot} />
      </div>
    </div>
  )
}
