import React, { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ChatMessage, ChatMessageBubble } from '@astryxdesign/core/Chat'
import { IconButton } from '@astryxdesign/core/IconButton'
import { CheckIcon, CopyIcon } from '../../components/Icons'
import { useCopyFeedback } from '../../hooks/useCopyFeedback'
import type { ExtendedMessage } from '../../stores/types'
import type { LearningQuestionView, LearningSurfaceProjection } from '../../../shared/learning/surface'
import {
  LEARNING_CHECKPOINT_TOOL_NAME,
  parseCheckpointToolResult
} from '../../../shared/learning/checkpointToolResult'
import { parseLearningSuggestions, stripLearningSuggestions } from '../../../shared/learning/suggestions'
import { formatFullTimestamp } from '../../lib/time'
import { resolveTurnPhase } from '../chat/turnProcessModel'
import { AssistantPendingIndicator } from '../chat/AssistantPendingIndicator'
import { TurnTranscriptMessage } from '../chat/TurnTranscriptMessage'
import { LearningQuestionRow } from './LearningQuestionRow'
import { LearningSuggestions } from './LearningSuggestions'
import {
  LEARNING_COPY_MESSAGE,
  LEARNING_MESSAGE_COPIED,
  LEARNING_TURN_ERROR,
  LEARNING_TURN_INTERRUPTED,
  learningTopicDivider
} from './learningCopy'

/**
 * 学习会话复用开发侧同一套回合渲染管线（TurnProcessTree → ProcessTraceList →
 * ToolCallGroup / ToolTraceRow / ThinkingBlock），不另建工具轨迹渲染器。
 * 题目行锚定在产生它的回复之后；找不到锚点的题渲染在对话末尾。
 * 最后一条回复下方另起一行放「下一步」建议，不与复制、时间挤在同一行。
 */
const LEARN_MODE = 'learn' as const
const ESTIMATED_LEARNING_ITEM_HEIGHT_PX = 160
const LEARNING_OVERSCAN = 5
const EMPTY_QUESTION_ROWS: readonly LearningQuestionView[] = []

type ViewportState = 'pending' | 'ready' | 'none'

interface LearningConversationProps {
  messages: readonly ExtendedMessage[]
  scrollElement?: HTMLDivElement | null
  isGenerating: boolean
  currentGeneratingMessageId: string | null
  sessionId: string
  projection: LearningSurfaceProjection | null
  actionsDisabled: boolean
  onSendMessage: (text: string) => void
  onRenderPoolTick?: () => void
}

function messageText(message: ExtendedMessage): string {
  if (message.content) return message.content
  const parts: string[] = []
  for (const block of message.blocks ?? []) {
    if (block.type === 'text') parts.push(block.content)
  }
  return parts.join('\n')
}

/** 分隔线只按结构化主题编号查标题；节点被新版大纲移除时明确降级。 */
function topicDividerLabel(nodeId: string, projection: LearningSurfaceProjection | null): string {
  const title = projection?.tree.nodes.find(node => node.nodeId === nodeId)?.title ?? '已不在当前大纲的主题'
  return learningTopicDivider(title)
}

function CopyMessageButton({ message }: { message: ExtendedMessage }): React.ReactElement {
  const { copied, isDecaying, copy } = useCopyFeedback()
  const handleCopy = useCallback(() => {
    const text = stripLearningSuggestions(message.content || messageText(message))
    copy(text)
  }, [message, copy])
  return (
    <IconButton
      label={copied ? LEARNING_MESSAGE_COPIED : LEARNING_COPY_MESSAGE}
      icon={
        copied ? (
          <span className={isDecaying ? 'copy-feedback-icon copy-feedback-icon--decaying' : 'copy-feedback-icon'}>
            <CheckIcon size={13} />
          </span>
        ) : (
          <CopyIcon size={13} />
        )
      }
      variant="ghost"
      size="sm"
      onClick={handleCopy}
      tooltip={LEARNING_COPY_MESSAGE}
    />
  )
}

interface LearningMessageRowProps {
  message: ExtendedMessage
  topicNodeId: string | undefined
  topicLabel: string | null
  rows: readonly LearningQuestionView[]
  isLastAssistant: boolean
  isLive: boolean
  isGenerating: boolean
  hasAwaitingQuestion: boolean
  sessionId: string
  actionsDisabled: boolean
  onSendMessage: (text: string) => void
  onRenderPoolTick?: () => void
}

const LearningMessageRow = React.memo(function LearningMessageRow({
  message,
  topicNodeId,
  topicLabel,
  rows,
  isLastAssistant,
  isLive,
  isGenerating,
  hasAwaitingQuestion,
  sessionId,
  actionsDisabled,
  onSendMessage,
  onRenderPoolTick
}: LearningMessageRowProps): React.ReactElement | null {
  if (message.role === 'user') {
    const text = messageText(message)
    if (!text.trim()) return null
    if (topicNodeId) {
      return (
        <div className="learning-topic-divider">
          <span className="learning-topic-divider__label">{topicLabel}</span>
        </div>
      )
    }
    return (
      <ChatMessage sender="user">
        <ChatMessageBubble variant="filled" className="chat-msg chat-msg--user">
          {text}
        </ChatMessageBubble>
      </ChatMessage>
    )
  }
  if (message.role !== 'assistant') return null
  return (
    <Fragment>
      <ChatMessage
        sender="assistant"
        className="chat-msg-row"
        metadata={
          !isGenerating ? (
            <div className="chat-msg__footer chat-msg__footer--assistant">
              <CopyMessageButton message={message} />
              <span className="chat-msg__timestamp">
                {formatFullTimestamp(message.timestamp)}
              </span>
            </div>
          ) : undefined
        }
      >
        <div className="chat-msg chat-msg--assistant">
          <TurnTranscriptMessage
            message={message}
            sessionId={sessionId}
            mode={LEARN_MODE}
            isLive={isLive}
            onRenderPoolTick={onRenderPoolTick}
          />
          {message.interrupted && <div className="learning-msg__state">{LEARNING_TURN_INTERRUPTED}</div>}
          {message.isError && (
            <div className="learning-msg__state learning-msg__state--error">{LEARNING_TURN_ERROR}</div>
          )}
        </div>
      </ChatMessage>
      {rows.map(question => (
        <LearningQuestionRow key={question.checkpointId} sessionId={sessionId} question={question} />
      ))}
      {isLastAssistant && !isGenerating && !hasAwaitingQuestion && !message.isError
        && !message.interrupted && messageText(message).trim() && (
        <LearningSuggestions
          suggestions={parseLearningSuggestions(messageText(message))}
          disabled={actionsDisabled}
          onSend={onSendMessage}
        />
      )}
    </Fragment>
  )
})

export function LearningConversation({
  messages,
  scrollElement = null,
  isGenerating,
  currentGeneratingMessageId,
  sessionId,
  projection,
  actionsDisabled,
  onSendMessage,
  onRenderPoolTick
}: LearningConversationProps): React.ReactElement {
  const [viewport, setViewport] = useState<ViewportState>(() => (scrollElement ? 'pending' : 'none'))
  const viewportReady = viewport === 'ready'

  useLayoutEffect(() => {
    if (!scrollElement) {
      setViewport('none')
      return
    }
    const check = (): void => {
      setViewport(scrollElement.clientHeight > 0 ? 'ready' : 'none')
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(check)
    ro.observe(scrollElement)
    return () => ro.disconnect()
  }, [scrollElement])

  const topicStarts = useMemo(
    () => new Map((projection?.topicStarts ?? []).map(start => [start.messageId, start.nodeId])),
    [projection?.topicStarts]
  )
  const visibleMessages = useMemo(
    () => messages.filter(message => (
      (message.role === 'user' && messageText(message).trim().length > 0)
      || message.role === 'assistant'
    )),
    [messages]
  )
  const questions = projection?.questions
  const lastAssistantId = useMemo(() => {
    for (let index = visibleMessages.length - 1; index >= 0; index--) {
      if (visibleMessages[index].role === 'assistant') return visibleMessages[index].id
    }
    return null
  }, [visibleMessages])
  const hasAwaitingQuestion = Boolean(
    projection?.questions.some(
      question => question.checkpointId === projection.currentCheckpointId && question.state === 'awaiting_answer'
    )
  )

  // 题目行锚定：从助手消息的 learning_checkpoint 工具块取 checkpointId
  const { rowsByMessageId, tailRows } = useMemo(() => {
    const visible = (questions ?? []).filter(question => question.state !== 'awaiting_answer')
    const anchorOf = new Map<string, string>()
    for (const message of visibleMessages) {
      if (message.role !== 'assistant') continue
      for (const block of message.blocks ?? []) {
        if (block.type !== 'tool' || block.toolName !== LEARNING_CHECKPOINT_TOOL_NAME) continue
        const parsed = parseCheckpointToolResult(block.result)
        if (parsed && !anchorOf.has(parsed.checkpointId)) anchorOf.set(parsed.checkpointId, message.id)
      }
    }
    const byMessage = new Map<string, LearningQuestionView[]>()
    const tail: LearningQuestionView[] = []
    for (const question of visible) {
      const messageId = anchorOf.get(question.checkpointId)
      if (messageId) {
        byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), question])
      } else {
        tail.push(question)
      }
    }
    return { rowsByMessageId: byMessage, tailRows: tail }
  }, [visibleMessages, questions])

  const currentGeneratingTurnStartedAt = useMemo(() => {
    if (!currentGeneratingMessageId) return undefined
    const generating = visibleMessages.find(message => message.id === currentGeneratingMessageId)
    return generating?.turnStartedAt ?? generating?.timestamp
  }, [visibleMessages, currentGeneratingMessageId])

  const visibleMessagesRef = useRef(visibleMessages)
  visibleMessagesRef.current = visibleMessages
  const scrollElementRef = useRef(scrollElement)
  scrollElementRef.current = scrollElement
  const topicStartsRef = useRef(topicStarts)
  topicStartsRef.current = topicStarts
  const isGeneratingRef = useRef(isGenerating)
  isGeneratingRef.current = isGenerating

  const getScrollElement = useCallback(() => scrollElementRef.current, [])
  const prevVisibleIdsRef = useRef<string[]>([])
  const idVersionRef = useRef(0)
  const prevVisibleIds = prevVisibleIdsRef.current
  let visibleIdsChanged = prevVisibleIds.length !== visibleMessages.length
  if (!visibleIdsChanged) {
    for (let i = 0; i < visibleMessages.length; i++) {
      if (prevVisibleIds[i] !== visibleMessages[i]?.id) {
        visibleIdsChanged = true
        break
      }
    }
  }
  if (visibleIdsChanged) {
    prevVisibleIdsRef.current = visibleMessages.map(m => m.id)
    idVersionRef.current += 1
  }
  const idSequenceVersion = idVersionRef.current
  const getItemKey = useCallback(
    (index: number) => (idSequenceVersion >= 0 ? (visibleMessagesRef.current[index]?.id ?? index) : index),
    [idSequenceVersion]
  )
  const estimateItemSize = useCallback((index: number): number => {
    const list = visibleMessagesRef.current
    const msg = list[index]
    if (!msg) return 48
    if (msg.role === 'user') return topicStartsRef.current.has(msg.id) ? 36 : 48
    if (index === list.length - 1 && isGeneratingRef.current) return 64
    return ESTIMATED_LEARNING_ITEM_HEIGHT_PX
  }, [])

  const virtualizer = useVirtualizer({
    count: visibleMessages.length,
    getScrollElement,
    estimateSize: estimateItemSize,
    overscan: LEARNING_OVERSCAN,
    getItemKey,
    enabled: viewportReady && visibleMessages.length > 0
  })

  // 视口上方历史行高度测量时补偿 scrollTop，防止阅读历史或向上滚动时跳动
  useEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => (
      item.start < (instance.scrollOffset ?? 0)
      && (!instance.itemSizeCache.has(item.key) || instance.scrollDirection !== 'backward')
    )
    return () => {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined
    }
  }, [virtualizer])

  const renderRow = (message: ExtendedMessage): React.ReactElement => {
    const topicNodeId = message.role === 'user' ? topicStarts.get(message.id) : undefined
    const topicLabel = topicNodeId ? topicDividerLabel(topicNodeId, projection) : null
    const rows = message.role === 'assistant'
      ? (rowsByMessageId.get(message.id) ?? EMPTY_QUESTION_ROWS)
      : EMPTY_QUESTION_ROWS
    return (
      <LearningMessageRow
        message={message}
        topicNodeId={topicNodeId}
        topicLabel={topicLabel}
        rows={rows}
        isLastAssistant={message.id === lastAssistantId}
        isLive={resolveTurnPhase(message.id, currentGeneratingMessageId, isGenerating) === 'live'}
        isGenerating={isGenerating}
        hasAwaitingQuestion={hasAwaitingQuestion}
        sessionId={sessionId}
        actionsDisabled={actionsDisabled}
        onSendMessage={onSendMessage}
        onRenderPoolTick={onRenderPoolTick}
      />
    )
  }

  let body: React.ReactElement
  if (viewport === 'pending' && scrollElement) {
    body = (
      <div
        className="chat-messages__virtual"
        data-virtual="pending"
        data-mounted-count={0}
        data-total-count={visibleMessages.length}
      />
    )
  } else if (!viewportReady) {
    const tailWindow = Math.max(LEARNING_OVERSCAN * 2, 16)
    const start = Math.max(0, visibleMessages.length - tailWindow)
    const slice = visibleMessages.slice(start)
    body = (
      <div
        data-virtual="fallback"
        data-mounted-count={slice.length}
        data-total-count={visibleMessages.length}
      >
        {slice.map((message, i) => (
          <div key={message.id} className="chat-messages__virtual-row" data-index={start + i}>
            {renderRow(message)}
          </div>
        ))}
      </div>
    )
  } else {
    const virtualItems = virtualizer.getVirtualItems()
    body = (
      <div
        className="chat-messages__virtual"
        data-virtual="active"
        data-mounted-count={virtualItems.length}
        data-total-count={visibleMessages.length}
        style={{
          height: `${virtualizer.getTotalSize()}px`,
          width: '100%',
          position: 'relative'
        }}
      >
        {virtualItems.map(item => (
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
              transform: `translateY(${Math.round(item.start)}px)`
            }}
          >
            {renderRow(visibleMessages[item.index]!)}
          </div>
        ))}
      </div>
    )
  }

  return (
    <>
      {body}
      {tailRows.map(question => (
        <LearningQuestionRow key={question.checkpointId} sessionId={sessionId} question={question} />
      ))}
      {isGenerating && (
        <div className="chat-messages__tail-status">
          <AssistantPendingIndicator
            turnStartedAt={currentGeneratingTurnStartedAt}
            surface="learn"
          />
        </div>
      )}
    </>
  )
}
