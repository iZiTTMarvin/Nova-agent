/**
 * 右侧 Inspector 面板，宽度可拖拽，开合带宽度过渡。顶栏是标签条：每个已打开的视图一个标签
 * （开发会话：审阅 / 文件 / 浏览；学习会话：大纲 / 文件 / 浏览），没有标签时显示启动器。
 * 浏览器标签承载内置浏览器（用户页与 AI 页）。
 */
import React, { lazy, Suspense, useEffect, useRef } from 'react'
import {
  useLayoutStore,
  INSPECTOR_WIDTH_MIN,
  BROWSER_PANE_WIDTH_MIN,
  type InspectorViewKey
} from '../../stores/useLayoutStore'
const ReviewTab = lazy(() => import('./ReviewTab').then(m => ({ default: m.ReviewTab })))
const FilesTab = lazy(() => import('./FilesTab').then(m => ({ default: m.FilesTab })))
import { PlanInspectorView } from './PlanInspectorView'
import { BrowserPanel } from '../browser/BrowserPanel'
import { InspectorLauncher, InspectorOpenMenu } from './InspectorLauncher'
import { InspectorResizeHandle } from './InspectorResizeHandle'
import { InspectorTabStrip, inspectorTabId, inspectorTabPanelId } from './InspectorTabStrip'
import { useInspectorResize } from './useInspectorResize'
import { useInspectorSlide } from './useInspectorSlide'
import { useInspectorTabs } from './useInspectorTabs'
import { usePanelPresence } from '../../hooks/usePanelPresence'
import { useWorkspaceStore } from '../../stores/useWorkspaceStore'
import './InspectorPanel.css'

// 大纲只属于学习会话：开发会话首屏不加载这一整套学习交互面。
const LearningOutlinePane = lazy(() =>
  import('../learning/outline/LearningOutlinePane').then(m => ({ default: m.LearningOutlinePane }))
)
const SubagentInspectorView = lazy(() =>
  import('./SubagentInspectorView').then(m => ({ default: m.SubagentInspectorView }))
)
const ProcessInspectorView = lazy(() =>
  import('../background-tasks/ProcessInspectorView').then(m => ({ default: m.ProcessInspectorView }))
)
const SessionStatusPanel = lazy(() =>
  import('../session-status/SessionStatusPanel').then(m => ({ default: m.SessionStatusPanel }))
)

/**
 * 开合用宽度过渡：内层固定宽度并靠右，外壳只做裁剪，所以动画期间面板内容不重排；
 * 相邻聊天区经过渡会话通知提前排到终态宽度。
 * 拖拽期间：宽度只写 DOM（ref），过渡关闭、不触发 store / localStorage，松手一次性提交。
 */
const INSPECTOR_FALLBACK = (
  <div className="inspector-pane-skeleton" aria-busy="true" aria-label="正在加载面板">
    <div className="inspector-pane-skeleton__bar inspector-pane-skeleton__bar--title" />
    <div className="inspector-pane-skeleton__bar" />
    <div className="inspector-pane-skeleton__bar inspector-pane-skeleton__bar--short" />
  </div>
)

const SLIDE_TRANSITION = 'width var(--transition-normal), opacity var(--transition-normal)'

export interface InspectorPanelProps {
  /** 拖拽会话开始/结束成对通知；连接方负责冻结/恢复相邻布局，Inspector 自身不持有外部状态 */
  onDragSessionChange?: (active: boolean) => void
  /** 宽度过渡开始（主区宽度变化量）/结束（null）成对通知，语义同上 */
  onSlideChange?: (mainWidthDelta: number | null) => void
}

export const InspectorPanel: React.FC<InspectorPanelProps> = ({ onDragSessionChange, onSlideChange }) => {
  const learnSessionId = useWorkspaceStore(s => s.currentMode === 'learn' ? s.currentSessionId : null)
  const isLearn = learnSessionId !== null
  const devOpen = useLayoutStore(s => s.inspectorOpen)
  const learnOpen = useLayoutStore(s => s.learnInspectorOpen)
  const inspectorOpen = isLearn ? learnOpen : devOpen
  const closeLearnInspector = useLayoutStore(s => s.closeLearnInspector)
  const inspectorWidth = useLayoutStore(s => s.inspectorWidth)
  const inspectorSurface = useLayoutStore(s => s.inspectorSurface)
  const statusSessionId = useLayoutStore(s => s.statusSessionId)
  const processTarget = useLayoutStore(s => s.processTarget)
  const currentSessionId = useWorkspaceStore(s => s.currentSessionId)
  const closeDevInspector = useLayoutStore(s => s.closeInspector)
  const closeInspector = isLearn ? closeLearnInspector : closeDevInspector
  const { tabs, activeTab, activate, close } = useInspectorTabs(isLearn)

  /** 拖拽期间宽度直写面板 DOM，避免每次 mousemove 触发 store 重渲染 */
  const asideRef = useRef<HTMLElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)

  // 浏览器标签需要更宽的舞台；其余标签维持原有边界
  const widthMin = activeTab === 'browser' ? BROWSER_PANE_WIDTH_MIN : INSPECTOR_WIDTH_MIN
  const { dragging, onResizeMouseDown, onResizeDoubleClick, onResizeKeyDown, widthMax } = useInspectorResize({
    shellRef: asideRef,
    widthMin,
    open: inspectorOpen,
    onCollapse: closeInspector,
    onDragSessionChange,
    onLiveWidthChange: (nextWidth) => {
      if (innerRef.current) innerRef.current.style.width = `${nextWidth}px`
    }
  })
  const showContent = usePanelPresence({ open: inspectorOpen, shellRef: asideRef })

  useEffect(() => {
    if (inspectorSurface === 'status' && statusSessionId !== currentSessionId) closeDevInspector()
  }, [inspectorSurface, statusSessionId, currentSessionId, closeDevInspector])

  useEffect(() => {
    if (inspectorSurface === 'process' && processTarget?.sessionId !== currentSessionId) closeDevInspector()
  }, [inspectorSurface, processTarget, currentSessionId, closeDevInspector])

  useEffect(() => {
    if (!inspectorOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // 菜单/弹层先消费 Escape；捕获阶段会绕过它们的关闭与焦点恢复。
      if (e.defaultPrevented) return
      // 输入类控件内的 Esc 属于编辑取消（重命名、问答面板等），不抢占
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      e.preventDefault()
      closeInspector()

      // 面板内的按钮会随收起过渡卸载，焦点交给收起后仍可见的顶栏开关。
      requestAnimationFrame(() => {
        const label = isLearn ? '大纲、文件与浏览面板' : '审阅、文件与浏览面板'
        const toggle = Array.from(
          document.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`)
        ).find(button => !asideRef.current?.contains(button) && !button.closest('[aria-hidden="true"]'))
        toggle?.focus()
      })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [inspectorOpen, closeInspector, isLearn])

  // 浏览器标签激活时渲染宽度不低于舞台下限；不回写 store，切回其它标签恢复原宽
  const effectiveWidth = activeTab === 'browser'
    ? Math.max(inspectorWidth, BROWSER_PANE_WIDTH_MIN)
    : inspectorWidth
  const width = inspectorOpen ? effectiveWidth : 0
  useInspectorSlide({ shellRef: asideRef, width, dragging, onSlideChange })

  const renderPane = (key: InspectorViewKey): React.ReactNode => {
    switch (key) {
      case 'review':
        return <Suspense fallback={INSPECTOR_FALLBACK}><ReviewTab /></Suspense>
      case 'files':
        return <Suspense fallback={INSPECTOR_FALLBACK}><FilesTab /></Suspense>
      case 'browser':
        return <BrowserPanel />
      case 'outline':
        return learnSessionId ? (
          <Suspense fallback={INSPECTOR_FALLBACK}>
            <LearningOutlinePane sessionId={learnSessionId} />
          </Suspense>
        ) : null
    }
  }

  return (
    <aside
      ref={asideRef}
      className={`inspector-panel${inspectorOpen ? ' inspector-panel--open' : ''}${dragging ? ' inspector-panel--dragging' : ''}`}
      style={{
        width,
        transition: dragging ? 'none' : SLIDE_TRANSITION,
        opacity: inspectorOpen ? 1 : 0
      }}
      aria-hidden={!inspectorOpen}
    >
      {showContent && (
        <>
          <InspectorResizeHandle
            onMouseDown={onResizeMouseDown}
            onDoubleClick={onResizeDoubleClick}
            onKeyDown={onResizeKeyDown}
            valueNow={effectiveWidth}
            valueMin={widthMin}
            valueMax={widthMax}
            active={dragging}
          />
          <div
            ref={innerRef}
            className="inspector-panel__inner"
            style={{ width: effectiveWidth }}
          >
            {!isLearn && inspectorSurface === 'plan' ? (
              <PlanInspectorView />
            ) : !isLearn && inspectorSurface === 'subagent' ? (
              <Suspense fallback={INSPECTOR_FALLBACK}><SubagentInspectorView /></Suspense>
            ) : !isLearn && inspectorSurface === 'process' && processTarget?.sessionId === currentSessionId && currentSessionId ? (
              <Suspense fallback={INSPECTOR_FALLBACK}><ProcessInspectorView /></Suspense>
            ) : !isLearn && inspectorSurface === 'status' && statusSessionId === currentSessionId && currentSessionId ? (
              <Suspense fallback={INSPECTOR_FALLBACK}>
                <SessionStatusPanel key={currentSessionId} sessionId={currentSessionId} surface="inspector" />
              </Suspense>
            ) : (
              <>
                <header className="inspector-panel__header">
                  <InspectorTabStrip tabs={tabs} activeTab={activeTab} onActivate={activate} onClose={close} />
                  <div className="inspector-panel__actions">
                    <InspectorOpenMenu />
                  </div>
                </header>
                {tabs.length === 0 ? (
                  <div className="inspector-panel__home">
                    <InspectorLauncher />
                  </div>
                ) : (
                  <div className="inspector-panel__body">
                    {tabs.map(key => (
                      <div
                        key={key}
                        className={`inspector-panel__pane${key === 'browser' ? ' inspector-panel__pane--browser' : ''}`}
                        hidden={key !== activeTab}
                        role="tabpanel"
                        id={inspectorTabPanelId(key)}
                        aria-labelledby={inspectorTabId(key)}
                      >
                        {renderPane(key)}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}
    </aside>
  )
}
