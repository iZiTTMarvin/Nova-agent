import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChatPanel } from '../chat/ChatPanel'
import { InspectorPanel } from '../inspector/InspectorPanel'
import { InspectorToggleButton } from '../inspector/InspectorToggleButton'
import { GlassSessionHeader } from '../../components/ContentTopBar'
import { useWorkspaceStore } from '../../stores/useWorkspaceStore'
import { useChatStore } from '../../stores/useChatStore'
// 学习表面与会话状态浮层按需加载，不进首屏包。
const LearningSurface = lazy(() =>
  import('../learning/LearningSurface').then(m => ({ default: m.LearningSurface }))
)
const SessionStatusPanel = lazy(() =>
  import('../session-status/SessionStatusPanel').then(m => ({ default: m.SessionStatusPanel }))
)

const STATUS_EXPAND_SETTLE_MS = 320
const STATUS_COLLAPSE_SETTLE_MS = 260

interface StatusLayoutState {
  sessionId: string | null
  expanded: boolean
  motion: boolean
}

const IDLE_STATUS_LAYOUT: StatusLayoutState = { sessionId: null, expanded: false, motion: false }

function shouldAnimateWorkspaceMotion(): boolean {
  if (typeof window === 'undefined') return false
  if (document.documentElement.dataset.paneDragging === 'true') return false
  return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

/**
 * 主区表面切换器：决定显示聊天还是学习表面；右侧面板（审阅/文件/浏览器）常驻。
 * 浏览器作为右侧面板的页签之一，不再挤占主区。
 * 玻璃面内部横向：「会话头 + 主区」列 | inspector 列；inspector 通顶通底，
 * 分隔线因此贯穿整个玻璃面，会话头只覆盖主区。
 */
export function BrowserWorkspaceBody(): ReactNode {
  const currentSessionId = useWorkspaceStore((state) => state.currentSessionId)
  const currentMode = useWorkspaceStore((state) => state.currentMode)
  const isSessionLoading = useWorkspaceStore((state) => state.isSessionLoading)
  const sessionKind = useChatStore(
    (state) => state.sessions.find(session => session.id === currentSessionId)?.kind
  )

  // learn 会话走独立学习表面；会话焦点仍由主进程 Workspace Owner 决定
  const isLearnSurface = currentMode === 'learn' && currentSessionId !== null
  const showChatStatus = Boolean(!isLearnSurface && currentSessionId && sessionKind && !isSessionLoading)

  const [statusSlot, setStatusSlot] = useState<HTMLDivElement | null>(null)
  const [statusLayout, setStatusLayout] = useState<StatusLayoutState>(IDLE_STATUS_LAYOUT)
  const statusLayoutRef = useRef<StatusLayoutState>(IDLE_STATUS_LAYOUT)
  const motionTimerRef = useRef<number | null>(null)
  const mainRef = useRef<HTMLDivElement>(null)
  const sessionMotionRef = useRef<Animation | null>(null)
  const previousSessionIdRef = useRef<string | null | undefined>(undefined)

  const clearMotionTimer = useCallback(() => {
    if (motionTimerRef.current !== null) {
      window.clearTimeout(motionTimerRef.current)
      motionTimerRef.current = null
    }
  }, [])

  useEffect(() => () => {
    clearMotionTimer()
    sessionMotionRef.current?.cancel()
  }, [clearMotionTimer])

  // 会话主区只在真实切换时淡入；快速连切从当前帧接续，首屏与减少动态不播放。
  useLayoutEffect(() => {
    const previousSessionId = previousSessionIdRef.current
    previousSessionIdRef.current = currentSessionId
    if (previousSessionId === undefined || previousSessionId === null || previousSessionId === currentSessionId) return

    const main = mainRef.current
    if (!main) return
    const initialFrame: Keyframe = { opacity: 0, transform: 'translateY(4px)' }
    if (sessionMotionRef.current) {
      const currentStyle = window.getComputedStyle(main)
      initialFrame.opacity = Number(currentStyle.opacity)
      initialFrame.transform = currentStyle.transform
      sessionMotionRef.current.cancel()
      sessionMotionRef.current = null
    }
    if (!shouldAnimateWorkspaceMotion()) return

    const animation = main.animate(
      [initialFrame, { opacity: 1, transform: 'translateY(0)' }],
      { duration: 220, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' }
    )
    sessionMotionRef.current = animation
    animation.onfinish = () => {
      if (sessionMotionRef.current === animation) sessionMotionRef.current = null
    }
  }, [currentSessionId])

  useLayoutEffect(() => {
    if (!showChatStatus || !currentSessionId) {
      clearMotionTimer()
      statusLayoutRef.current = IDLE_STATUS_LAYOUT
      setStatusLayout(prev => (prev === IDLE_STATUS_LAYOUT ? prev : IDLE_STATUS_LAYOUT))
    }
  }, [showChatStatus, currentSessionId, clearMotionTimer])

  const handleStatusExpandedChange = useCallback((sessionId: string, expanded: boolean) => {
    const prev = statusLayoutRef.current
    if (prev.sessionId === sessionId && prev.expanded === expanded) return
    clearMotionTimer()
    // 仅同会话内切换开合才启动避让过渡；切会话或首帧落位直接到位不晃动。
    const animate = prev.sessionId === sessionId && shouldAnimateWorkspaceMotion()
    const next: StatusLayoutState = { sessionId, expanded, motion: animate }
    statusLayoutRef.current = next
    setStatusLayout(next)
    if (animate) {
      motionTimerRef.current = window.setTimeout(() => {
        motionTimerRef.current = null
        statusLayoutRef.current = { ...statusLayoutRef.current, motion: false }
        setStatusLayout(curr => (curr.motion ? { ...curr, motion: false } : curr))
      }, expanded ? STATUS_EXPAND_SETTLE_MS : STATUS_COLLAPSE_SETTLE_MS)
    }
  }, [clearMotionTimer])

  const activeExpanded = showChatStatus && statusLayout.sessionId === currentSessionId && statusLayout.expanded
  const activeMotion = showChatStatus && statusLayout.sessionId === currentSessionId && statusLayout.motion

  return (
    <div className="app-workspace__body">
      <div ref={mainRef} className="app-workspace__main">
        <GlassSessionHeader statusSlotRef={setStatusSlot} />
        <div className="app-workspace__stage">
          {isLearnSurface && currentSessionId ? (
            <Suspense fallback={null}>
              <LearningSurface sessionId={currentSessionId} />
            </Suspense>
          ) : (
            <div
              className="chat-workspace"
              data-status-expanded={activeExpanded}
              data-status-motion={activeMotion}
            >
              <ChatPanel />
              {showChatStatus && currentSessionId && (
                <Suspense fallback={null}>
                  <SessionStatusPanel
                    key={currentSessionId}
                    sessionId={currentSessionId}
                    headerSlot={statusSlot}
                    statusMotion={activeMotion}
                    onExpandedChange={handleStatusExpandedChange}
                  />
                </Suspense>
              )}
            </div>
          )}
        </div>
      </div>
      <InspectorPanel />
      {/* 开合按钮常驻右上角、盖在面板之上：面板从它下方滑出，开合两态同坐标 */}
      <InspectorToggleButton className="inspector-pinned-toggle" />
    </div>
  )
}
