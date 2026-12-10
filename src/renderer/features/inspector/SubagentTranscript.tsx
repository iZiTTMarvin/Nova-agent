import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ChatMessage, ChatMessageBubble } from '@astryxdesign/core/Chat'
import { Thumbnail } from '@astryxdesign/core/Thumbnail'
import type { ImageBlock } from '../../../shared/session/types'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import { ChevronIcon } from '../../components/Icons'
import type { ExtendedMessage, PendingPermissionRequest } from '../../stores/types'
import { useAgentStore } from '../../stores/useAgentStore'
import { MarkdownRenderer } from '../chat/MarkdownRenderer'
import { TurnProcessCollapsible } from '../chat/TurnProcessCollapsible'
import { TurnTranscriptMessage } from '../chat/TurnTranscriptMessage'
import { selectAnchoredRequest } from '../chat/ToolTraceRow'
import { isActivityToolBlock, shouldRenderToolBlock } from '../chat/renderingPolicy'
import { InlinePermissionBar } from '../permissions/InlinePermissionBar'
import { SubagentReportRow } from '../subagents/SubagentCommunicationRow'
import { SubagentDiffCard } from '../subagents/SubagentDiffCard'
import { useSubagentTranscript } from './useSubagentTranscript'

const LONG_INSTRUCTION_LINE_LIMIT = 6
const LONG_INSTRUCTION_CHAR_LIMIT = 400
const SUBAGENT_TURN_MODE = 'default' as const

export interface SubagentTranscriptProps {
  projection: SubagentActivityProjection
  runs: SubagentActivityProjection[]
  focusMessageId?: string
}

function escapeSelectorValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replace(/["\\]/g, '\\$&')
}

function extractFirstLinePreview(text: string): string {
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed) return trimmed
  }
  return ''
}

function isLongInstruction(text: string): boolean {
  if (!text) return false
  if (text.split(/\r?\n/).length > LONG_INSTRUCTION_LINE_LIMIT) return true
  return Array.from(text).length > LONG_INSTRUCTION_CHAR_LIMIT
}

function messageImageBlocks(message: ExtendedMessage): ImageBlock[] {
  return (message.blocks ?? []).filter((block): block is ImageBlock => block.type === 'image')
}

function hasFocusedSteeringBlock(message: ExtendedMessage, focusMessageId: string | undefined): boolean {
  if (!focusMessageId) return false
  return (message.blocks ?? []).some(
    block =>
      block.type === 'runtime_input' &&
      block.inputKind === 'user_steering' &&
      block.submissionId === focusMessageId
  )
}

/**
 * 判断待处理权限请求是否已锚定在当前可见的回合轨迹里，避免与底部兜底栏重复渲染。
 */
function isPermissionAnchoredInTranscript(
  permission: PendingPermissionRequest | null,
  messages: readonly ExtendedMessage[],
  liveMessageId: string | null
): boolean {
  if (!permission) return false
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    if (message.id !== liveMessageId && !message.interrupted) continue
    for (const block of message.blocks ?? []) {
      if (
        block.type === 'tool' &&
        shouldRenderToolBlock(SUBAGENT_TURN_MODE, block.toolName) &&
        isActivityToolBlock(block) &&
        selectAnchoredRequest(permission, block.toolCallId) !== null
      ) {
        return true
      }
    }
  }
  return false
}

function CollapsibleInstructionRow({
  id,
  label,
  text,
  images,
  sourceLabel,
  focused
}: {
  id: string
  label: string
  text: string
  images: readonly ImageBlock[]
  sourceLabel?: string
  focused: boolean
}): React.ReactElement {
  const [open, setOpen] = useState(false)
  const headerRef = useRef<HTMLButtonElement>(null)
  const preview = useMemo(() => extractFirstLinePreview(text), [text])

  return (
    <div
      className="subagent-brief"
      data-message-id={id}
      data-focused={focused}
    >
      {sourceLabel && <span className="subagent-inspector__source">{sourceLabel}</span>}
      <button
        ref={headerRef}
        type="button"
        className="subagent-brief__summary"
        aria-expanded={open}
        onClick={() => setOpen(previous => !previous)}
      >
        <ChevronIcon
          size={12}
          direction={open ? 'down' : 'right'}
          className="subagent-brief__chevron"
        />
        <span className="subagent-brief__title">{label}</span>
        {preview && <span className="subagent-brief__preview">{preview}</span>}
      </button>

      <TurnProcessCollapsible
        open={open}
        pinHeaderRef={headerRef}
        className="subagent-brief__collapsible-shell"
      >
        <div className="subagent-brief__content">
          {text && <MarkdownRenderer content={text} />}
          {images.length > 0 && (
            <div className="user-message-image-grid">
              {images.map((image, index) => (
                <Thumbnail
                  key={`${image.fileName}-${index}`}
                  className="user-message-image-grid__item"
                  src={image.dataUrl}
                  alt={image.fileName}
                  label={image.fileName}
                  style={{ width: '100%' }}
                />
              ))}
            </div>
          )}
        </div>
      </TurnProcessCollapsible>
    </div>
  )
}

function FollowupBubble({
  id,
  text,
  images,
  sourceLabel,
  focused
}: {
  id: string
  text: string
  images: readonly ImageBlock[]
  sourceLabel: string
  focused: boolean
}): React.ReactElement {
  return (
    <div
      className="subagent-inspector__followup"
      data-message-id={id}
      data-focused={focused}
    >
      <span className="subagent-inspector__source">{sourceLabel}</span>
      <ChatMessage sender="user" className="subagent-inspector__user-row">
        <ChatMessageBubble variant="filled" className="chat-msg chat-msg--user">
          {text && <MarkdownRenderer content={text} />}
          {images.length > 0 && (
            <div className="user-message-image-grid">
              {images.map((image, index) => (
                <Thumbnail
                  key={`${image.fileName}-${index}`}
                  className="user-message-image-grid__item"
                  src={image.dataUrl}
                  alt={image.fileName}
                  label={image.fileName}
                  style={{ width: '100%' }}
                />
              ))}
            </div>
          )}
        </ChatMessageBubble>
      </ChatMessage>
    </div>
  )
}

export function SubagentTranscript({
  projection,
  runs,
  focusMessageId
}: SubagentTranscriptProps): React.ReactElement {
  const { childSessionId } = projection
  const { messages, liveMessageId, loadState } = useSubagentTranscript(projection)
  const permission = useAgentStore(state => {
    const pool = state.pendingPermissionRequests.length > 0
      ? state.pendingPermissionRequests
      : state.pendingPermissionRequest ? [state.pendingPermissionRequest] : []
    return pool.find(item => item.sessionId === childSessionId) ?? null
  })
  const scrollerRef = useRef<HTMLDivElement>(null)
  const lastLocatedRef = useRef<HTMLElement | null>(null)

  const firstUserMessageId = useMemo(
    () => messages.find(message => message.role === 'user' && !message.internalSource)?.id,
    [messages]
  )

  const showFallbackPermission = useMemo(
    () => Boolean(permission) && !isPermissionAnchoredInTranscript(permission, messages, liveMessageId),
    [permission, messages, liveMessageId]
  )

  useEffect(() => {
    lastLocatedRef.current = null
  }, [focusMessageId])

  useEffect(() => {
    if (!focusMessageId || !scrollerRef.current) return
    const target =
      scrollerRef.current.querySelector<HTMLElement>(
        `[data-message-id="${escapeSelectorValue(focusMessageId)}"]`
      ) ?? scrollerRef.current.querySelector<HTMLElement>('[data-focused="true"]')
    if (target && target !== lastLocatedRef.current) {
      lastLocatedRef.current = target
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest' })
      }
    }
  }, [focusMessageId, messages])

  return (
    <div className="subagent-inspector__timeline" ref={scrollerRef}>
      {loadState === 'error' ? (
        <p className="subagent-inspector__status" role="alert">无法读取子代理历史，请重新打开。</p>
      ) : loadState === 'loading' ? (
        <p className="subagent-inspector__status" role="status">正在读取历史…</p>
      ) : null}

      {messages.map(message => {
        if (message.role === 'user' && !message.internalSource) {
          const images = messageImageBlocks(message)
          const focused = message.id === focusMessageId
          if (message.id === firstUserMessageId) {
            return (
              <CollapsibleInstructionRow
                key={message.id}
                id={message.id}
                label="任务书"
                text={message.content}
                images={images}
                focused={focused}
              />
            )
          }
          const actor =
            runs.find(run => run.instructionMessageId === message.id)?.instructionActor ??
            'parent_agent'
          const sourceLabel = actor === 'user' ? '你' : '主代理'
          if (isLongInstruction(message.content)) {
            return (
              <CollapsibleInstructionRow
                key={message.id}
                id={message.id}
                label="追加指令"
                text={message.content}
                images={images}
                sourceLabel={sourceLabel}
                focused={focused}
              />
            )
          }
          return (
            <FollowupBubble
              key={message.id}
              id={message.id}
              text={message.content}
              images={images}
              sourceLabel={sourceLabel}
              focused={focused}
            />
          )
        }

        if (message.role === 'user' && message.internalSource === 'runtime_input') {
          const reports = (message.blocks ?? []).filter(
            block => block.type === 'runtime_input' && block.inputKind === 'subagent_notification'
          )
          if (reports.length === 0) return null
          return (
            <div
              key={message.id}
              className="subagent-inspector__message"
              data-message-id={message.id}
              data-focused={message.id === focusMessageId}
            >
              {reports.map(block => (
                <SubagentReportRow
                  key={block.notificationId}
                  block={block}
                  sessionId={childSessionId}
                />
              ))}
            </div>
          )
        }

        if (message.role !== 'assistant') return null

        const focused =
          message.id === focusMessageId || hasFocusedSteeringBlock(message, focusMessageId)
        return (
          <div
            key={message.id}
            className="subagent-inspector__message"
            data-message-id={message.id}
            data-focused={focused}
          >
            <TurnTranscriptMessage
              message={message}
              sessionId={childSessionId}
              mode={SUBAGENT_TURN_MODE}
              isLive={message.id === liveMessageId}
              isPausedForInput={false}
            />
          </div>
        )
      })}

      {showFallbackPermission && permission && (
        <div className="subagent-inspector__permission">
          <InlinePermissionBar request={permission} />
        </div>
      )}

      <SubagentDiffCard projection={projection} />
    </div>
  )
}
