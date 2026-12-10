/**
 * L3 过程轨迹列表：map ProcessSegment → ThinkingBlock / ToolTraceRow / 活动组（ToolCallGroup）等。
 */
import { SubagentReportRow } from '../subagents/SubagentCommunicationRow'
import { SubagentRosterGroup } from '../subagents/SubagentRosterGroup'
import React, { useCallback, useState } from 'react'
import { ChatMessage, ChatMessageBubble } from '@astryxdesign/core/Chat'
import { Thumbnail } from '@astryxdesign/core/Thumbnail'
import { MarkdownRenderer } from './MarkdownRenderer'
import { CompactionDivider } from './CompactionDivider'
import { ThinkingBlock } from './ThinkingBlock'
import { StreamingTextBlock } from './StreamingTextBlock'
import { InlineUiScopeProvider, useInlineUiHost } from '../inline-ui/InlineUiScope'
import { ToolCallGroup } from './ToolCallGroup'
import { renderToolBlock } from './renderToolBlock'
import { isActiveThinkingBlock } from './renderingPolicy'
import { shouldEnableTextBlockTypewriter } from './textBlockTypewriterPolicy'
import { useSettingsStore } from '../../stores/useSettingsStore'
import type { PendingPlanReview } from '../../../shared/planReview'
import type { ActivityItem, ProcessSegment, TurnTimelineSegment } from './turnProcessModel'
import type { RendererMessageBlock } from '../../stores/types'

export interface ProcessTraceListProps {
  segments: TurnTimelineSegment[]
  messageId: string
  blocks: RendererMessageBlock[]
  isTurnActiveForThisMsg: boolean
  isPausedForInput: boolean
  isCurrentAssistantGenerating: boolean
  /** 末段活动组默认展开（回合进行中或被中断）；其后一旦出现说话即自动收起 */
  keepLastActivityOpen?: boolean
  sessionId?: string | null
  pendingPlanReview?: PendingPlanReview | null
  onRenderPoolTick?: () => void
}

function segmentKey(segment: ProcessSegment, idx: number): string {
  if (segment.kind === 'block') {
    return `block-${segment.index}-${segment.block.type}-${idx}`
  }
  if (segment.kind === 'activity') {
    // 以首项为组身份：新项加入时组不重挂载，已展开的详情不会收起
    return `group-${segment.id}`
  }
  if (segment.kind === 'subagents') {
    return `subagents-${segment.id}`
  }
  return `tool-${segment.block.toolCallId}`
}

export const ProcessTraceList: React.FC<ProcessTraceListProps> = React.memo(function ProcessTraceList({
  segments,
  messageId,
  blocks,
  isTurnActiveForThisMsg,
  isPausedForInput,
  isCurrentAssistantGenerating,
  keepLastActivityOpen = false,
  sessionId,
  pendingPlanReview,
  onRenderPoolTick
}) {
  // 流式节奏（smooth=打字机平滑 / instant=即时显示）：设置直读，学习模式等轨迹路径共用
  const streamSmoothness = useSettingsStore(state => state.streamSmoothness)
  const streamStyle: 'agile' | 'elegant' = streamSmoothness === 'instant' ? 'agile' : 'elegant'
  const inlineUiHost = useInlineUiHost()
  // 单条调用变成分组时组件类型会变、行会重挂载；展开状态放在这里（可丢弃的界面状态），阅读现场不丢
  const [traceOpen, setTraceOpen] = useState<Readonly<Record<string, boolean>>>({})
  const handleTraceOpenChange = useCallback((key: string, open: boolean) => {
    setTraceOpen(previous => (previous[key] === open ? previous : { ...previous, [key]: open }))
  }, [])

  const activeThinkingIndex =
    isTurnActiveForThisMsg &&
    !isPausedForInput &&
    blocks.length > 0 &&
    isActiveThinkingBlock(
      blocks,
      blocks.length - 1,
      true,
      messageId,
      messageId
    )
      ? blocks.length - 1
      : -1

  const renderThinking = useCallback((item: Extract<ActivityItem, { kind: 'block' }>, key?: string) => {
    const { block, index } = item
    return (
      <ThinkingBlock
        key={key}
        thinking={block.content}
        messageId={messageId}
        blockIndex={index >= 0 ? index : 0}
        durationMs={block.durationMs}
        active={activeThinkingIndex >= 0 && index === activeThinkingIndex}
      />
    )
  }, [activeThinkingIndex, messageId])

  return (
    <div className="turn-process-trace-list">
      {segments.map((segment, idx) => {
        if (segment.kind === 'block') {
          const { block, index } = segment
          if (block.type === 'compaction') {
            return <CompactionDivider key={block.compactionId} block={block} />
          }
          if (block.type === 'runtime_input' && block.inputKind === 'subagent_notification' && sessionId) {
            return <SubagentReportRow key={block.notificationId} block={block} sessionId={sessionId} />
          }
          if (block.type === 'runtime_input' && block.inputKind === 'user_steering') {
            return (
              <ChatMessage sender="user" key={block.submissionId} className="turn-steering-message">
                <ChatMessageBubble variant="filled" className="chat-msg chat-msg--user">
                  <div data-testid="user-steering-message">
                    {block.content && <MarkdownRenderer content={block.content} />}
                    {!!block.imageRefs?.length && (
                      <div className="user-message-image-grid">
                        {block.imageRefs.map(image => (
                          <Thumbnail key={image.dataUrl} className="user-message-image-grid__item"
                            src={image.dataUrl} alt={image.fileName} label={image.fileName} style={{ width: '100%' }} />
                        ))}
                      </div>
                    )}
                  </div>
                </ChatMessageBubble>
              </ChatMessage>
            )
          }
          if (block.type === 'thinking') {
            return renderThinking({ kind: 'block', block, index }, segmentKey(segment, idx))
          }
          if (block.type === 'text') {
            const enableTypewriter =
              index >= 0 &&
              shouldEnableTextBlockTypewriter({
                isTurnActive: isTurnActiveForThisMsg,
                blockIndex: index,
                blocks
              })
            const textBlock = (
              <StreamingTextBlock
                fullContent={block.content}
                isStreaming={isTurnActiveForThisMsg}
                style={streamStyle}
                enableTypewriter={enableTypewriter}
                paused={isPausedForInput}
                onRenderPoolTick={onRenderPoolTick}
              />
            )
            return (
              <div key={segmentKey(segment, idx)} className="turn-process-text">
                {/* 仅外露的最终助手正文块挂 openui 作用域；已退入过程区的旧草稿（如补修前失败块）按代码块展示 */}
                {inlineUiHost && segment.display === 'persistent' && sessionId && index >= 0 ? (
                  <InlineUiScopeProvider sessionId={sessionId} messageId={messageId} blockIndex={index}>
                    {textBlock}
                  </InlineUiScopeProvider>
                ) : (
                  textBlock
                )}
              </div>
            )
          }
          return null
        }

        if (segment.kind === 'activity') {
          return (
            <ToolCallGroup
              key={segmentKey(segment, idx)}
              items={segment.items}
              groupId={segment.id}
              defaultOpen={segment.isLast && keepLastActivityOpen}
              renderThinking={renderThinking}
              isGenerating={isCurrentAssistantGenerating}
              traceOpen={traceOpen}
              onTraceOpenChange={handleTraceOpenChange}
              sessionId={sessionId}
            />
          )
        }

        if (segment.kind === 'subagents') {
          return (
            <SubagentRosterGroup
              key={segmentKey(segment, idx)}
              groupId={segment.id}
              blocks={segment.blocks}
              isGenerating={isCurrentAssistantGenerating}
              traceOpen={traceOpen}
              onTraceOpenChange={handleTraceOpenChange}
            />
          )
        }

        if (segment.kind === 'tool') {
          return renderToolBlock(segment.block, isCurrentAssistantGenerating, {
            messageId,
            sessionId,
            pendingPlanReview,
            traceOpen,
            onTraceOpenChange: handleTraceOpenChange
          })
        }

        return null
      })}
    </div>
  )
})
