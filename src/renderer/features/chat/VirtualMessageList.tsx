/**
 * VirtualMessageList — 消息流虚拟列表
 *
 * 职责：
 * - 动态高度测量（measureElement）+ 稳定 messageId key
 * - 只挂载视口附近 DOM，保证 500–2000 条时节点有界
 * - 配合外层 scroll 容器的 prepend 锚点修正（由 ChatPanel 负责 scrollTop 补偿）
 * - 分页仍由 useChatStore.loadOlderMessages 负责；本组件只管 DOM 上限
 *
 * 测试环境（无真实 layout / clientHeight=0）退化为尾部窗口渲染，保证接线单测可用。
 */
import React, { useEffect, useLayoutEffect, useState, useCallback } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { ExtendedMessage } from '../../stores/types'
import type { Mode } from '../../../shared/session/types'
import type { PendingPlanReview } from '../../../shared/planReview'
import { MessageItem } from './MessageItem'
import { resolveMessageRenderMode } from './messageRenderTier'

/** 单条消息预估高度（含间距）；真实高度由 measureElement 校正 */
const ESTIMATED_MESSAGE_HEIGHT_PX = 120
/** 消息间距（替代 flex gap，绝对定位下需手动留白） */
const MESSAGE_GAP_PX = 14
/** 视口外额外挂载条数 */
const OVERSCAN = 3

export interface VirtualMessageListProps {
  messages: ExtendedMessage[]
  scrollElement: HTMLDivElement | null
  isGenerating: boolean
  currentGeneratingMessageId: string | null
  currentMode: Mode
  currentSessionId: string | null
  resumableErrorMessageId?: string
  onResume?: () => void
  onRegenerate: (messageId: string) => void | Promise<void>
  onSwitchBranch: (targetMessageId: string) => void | Promise<void>
  onEditResend: (messageId: string, newContent: string, options?: { undoTurnMessageId?: string }) => Promise<boolean>
  rollbackErrors: Record<string, string | undefined>
  onRenderPoolTick: () => void
  /** 该行刚被用户点开/收起：它的高度变化不应反向推动 scrollTop */
  shouldHoldScrollAnchor?: (rowIndex: number) => boolean
  isPausedForUserInput: boolean
  pausedMessageId: string | null
  pendingPlanReview: PendingPlanReview | null
}

function renderMessageRow(
  msg: ExtendedMessage,
  rowIndex: number,
  total: number,
  props: VirtualMessageListProps,
  turnProcessOpen: boolean | undefined,
  onTurnProcessOpenChange: (messageId: string, open: boolean) => void
): React.ReactNode {
  const {
    isGenerating,
    currentGeneratingMessageId,
    currentMode,
    currentSessionId,
    onRegenerate,
    onSwitchBranch,
    onEditResend,
    rollbackErrors,
    onRenderPoolTick,
    isPausedForUserInput,
    pausedMessageId,
    messages
  } = props

  const renderMode = resolveMessageRenderMode(rowIndex, total, isGenerating)
  const prevMsg = rowIndex > 0 ? messages[rowIndex - 1] : undefined
  const nextMsg = rowIndex + 1 < messages.length ? messages[rowIndex + 1] : undefined
  const adjacentAssistantMessageId =
    msg.role === 'user' && nextMsg?.role === 'assistant' ? nextMsg.id : undefined
  const regenerateBlocked =
    msg.role === 'assistant'
    && prevMsg?.role === 'user'
    && !!prevMsg.blocks?.some(b => b.type === 'image')
  const pendingPlanReviewForRow =
    props.pendingPlanReview
    && props.pendingPlanReview.sessionId === currentSessionId
    && props.pendingPlanReview.messageId === msg.id
      ? props.pendingPlanReview
      : null

  return (
    <MessageItem
      key={msg.id}
      msg={msg}
      renderMode={renderMode}
      isGenerating={isGenerating}
      currentGeneratingMessageId={currentGeneratingMessageId}
      currentMode={currentMode}
      currentSessionId={currentSessionId}
      onRegenerate={onRegenerate}
      onResume={props.resumableErrorMessageId === msg.id && !isGenerating ? props.onResume : undefined}
      regenerateBlocked={regenerateBlocked}
      onSwitchBranch={onSwitchBranch}
      onEditResend={onEditResend}
      adjacentAssistantMessageId={adjacentAssistantMessageId}
      rollbackError={rollbackErrors[msg.id]}
      onRenderPoolTick={onRenderPoolTick}
      turnProcessOpen={turnProcessOpen}
      onTurnProcessOpenChange={onTurnProcessOpenChange}
      isPausedForInput={isPausedForUserInput && msg.id === pausedMessageId}
      pendingPlanReview={pendingPlanReviewForRow}
    />
  )
}

/** 滚动容器是否有真实布局：pending = 尚未测量（挂载首个提交内），none = 无布局环境 */
type ViewportState = 'pending' | 'ready' | 'none'

export const VirtualMessageList: React.FC<VirtualMessageListProps> = React.memo((props) => {
  const { messages, scrollElement, isGenerating } = props
  const [viewport, setViewport] = useState<ViewportState>('pending')
  const viewportReady = viewport === 'ready'
  const [turnProcessOpenByMessageId, setTurnProcessOpenByMessageId] = useState<Record<string, boolean>>({})

  const messagesRef = React.useRef(messages)
  messagesRef.current = messages
  const scrollElementRef = React.useRef(scrollElement)
  scrollElementRef.current = scrollElement
  const isGeneratingRef = React.useRef(isGenerating)
  isGeneratingRef.current = isGenerating

  useEffect(() => {
    setTurnProcessOpenByMessageId({})
  }, [props.currentSessionId])

  const handleTurnProcessOpenChange = useCallback((messageId: string, open: boolean) => {
    setTurnProcessOpenByMessageId(previous => (
      previous[messageId] === open
        ? previous
        : { ...previous, [messageId]: open }
    ))
  }, [])

  // 检测滚动容器是否有真实布局尺寸（jsdom / TestRenderer 通常为 0）。
  // 在布局阶段、消息行挂载前测量：此时只需排版空容器，测得结果后同一提交内直接进入
  // 虚拟或回退模式，消息行只渲染、排版一次。滚动容器是父级节点，挂载首个提交内
  // 尚未经 ref 回传，保持 pending 等它到达。
  useLayoutEffect(() => {
    if (!scrollElement) return
    const check = (): void => {
      setViewport(scrollElement.clientHeight > 0 ? 'ready' : 'none')
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(check)
    ro.observe(scrollElement)
    return () => ro.disconnect()
  }, [scrollElement])

  const getScrollElement = useCallback(() => scrollElementRef.current, [])
  // 仅当消息 ID 序列实际变化（分支切换、重生成、编辑重发或等长会话切换）时更新 getItemKey 引用，
  // 既避免流式 delta 期间重建测量表，又确保 @tanstack/virtual-core 在等长替换时失效旧 key/高度缓存。
  const prevMessageIdsRef = React.useRef<string[]>([])
  const idVersionRef = React.useRef(0)
  const prevIds = prevMessageIdsRef.current
  let idsChanged = prevIds.length !== messages.length
  if (!idsChanged) {
    for (let i = 0; i < messages.length; i++) {
      if (prevIds[i] !== messages[i]?.id) {
        idsChanged = true
        break
      }
    }
  }
  if (idsChanged) {
    prevMessageIdsRef.current = messages.map(m => m.id)
    idVersionRef.current += 1
  }
  const idSequenceVersion = idVersionRef.current
  const getItemKey = useCallback(
    (index: number) => (idSequenceVersion >= 0 ? (messagesRef.current[index]?.id ?? index) : index),
    [idSequenceVersion]
  )

  const estimateMessageSize = useCallback((index: number): number => {
    const list = messagesRef.current
    const msg = list[index]
    if (!msg) return 40 + MESSAGE_GAP_PX
    if (msg.role === 'user') return 38 + MESSAGE_GAP_PX
    // 正在生成中的尾部消息或简短单行步骤：初始精准预估 32px，杜绝 140px 导致的剧烈高度抖动
    if (index === list.length - 1 && isGeneratingRef.current) {
      return 32 + MESSAGE_GAP_PX
    }
    if (msg.blocks && msg.blocks.length <= 2 && (!msg.content || msg.content.length < 60)) {
      return 36 + MESSAGE_GAP_PX
    }
    return ESTIMATED_MESSAGE_HEIGHT_PX + MESSAGE_GAP_PX
  }, [])

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement,
    estimateSize: estimateMessageSize,
    overscan: OVERSCAN,
    getItemKey,
    enabled: viewportReady && messages.length > 0
  })

  const holdAnchorRef = React.useRef(props.shouldHoldScrollAnchor)
  holdAnchorRef.current = props.shouldHoldScrollAnchor

  // 默认策略会在“起点在视口上方的行变高/变矮”时补偿 scrollTop。展开的行是一整条很高的助手消息时，
  // 用户点的标题在视口内、增长发生在标题下方，补偿反而把标题推走；点击窗口内改为不补偿。
  useEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
      if (holdAnchorRef.current?.(item.index) && instance.itemSizeCache.has(item.key)) return false
      return (
        item.start < (instance.scrollOffset ?? 0) &&
        (!instance.itemSizeCache.has(item.key) || instance.scrollDirection !== 'backward')
      )
    }
    return () => {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined
    }
  }, [virtualizer])

  if (viewport === 'pending') {
    return (
      <div
        className="chat-messages__virtual"
        data-virtual="pending"
        data-mounted-count={0}
        data-total-count={messages.length}
      />
    )
  }

  // 无真实视口：只挂载尾部窗口，禁止全量 messages.map（2000 条时首帧必须常数级）
  if (!viewportReady) {
    const tailWindow = Math.max(OVERSCAN * 2, 12)
    const start = Math.max(0, messages.length - tailWindow)
    const slice = messages.slice(start)
    return (
      <div
        className="chat-messages__virtual-fallback"
        data-virtual="fallback"
        data-mounted-count={slice.length}
        data-total-count={messages.length}
      >
        {slice.map((msg, i) => {
          const rowIndex = start + i
          return (
            <div key={msg.id} className="chat-messages__virtual-row" data-index={rowIndex}>
              {renderMessageRow(
                msg,
                rowIndex,
                messages.length,
                props,
                turnProcessOpenByMessageId[msg.id],
                handleTurnProcessOpenChange
              )}
            </div>
          )
        })}
      </div>
    )
  }

  const virtualItems = virtualizer.getVirtualItems()

  return (
    <div
      className="chat-messages__virtual"
      data-virtual="active"
      data-mounted-count={virtualItems.length}
      data-total-count={messages.length}
      style={{
        height: `${virtualizer.getTotalSize()}px`,
        width: '100%',
        position: 'relative'
      }}
    >
      {virtualItems.map((item) => (
        <div
          key={item.key}
          data-index={item.index}
          ref={virtualizer.measureElement}
          className="chat-messages__virtual-row"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            transform: `translateY(${Math.round(item.start)}px)`,
            paddingBottom: MESSAGE_GAP_PX
          }}
        >
          {renderMessageRow(
            messages[item.index],
            item.index,
            messages.length,
            props,
            turnProcessOpenByMessageId[messages[item.index].id],
            handleTurnProcessOpenChange
          )}
        </div>
      ))}
    </div>
  )
})
