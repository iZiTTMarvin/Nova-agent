import React, { useMemo, useRef } from 'react'
import type { Mode } from '../../../shared/session/types'
import type { ExtendedMessage } from '../../stores/types'
import { TurnProcessTree } from './TurnProcessTree'
import { buildTurnRenderModel, type TurnBuildCache, type TurnPhase } from './turnProcessModel'
import { useEffectiveMessage } from './useEffectiveMessage'

export interface TurnTranscriptMessageProps {
  message: ExtendedMessage
  sessionId: string
  mode: Mode
  isLive: boolean
  isPausedForInput?: boolean
  onRenderPoolTick?: () => void
}

/**
 * 只读助手回合渲染组件：叠加 liveTurn 尾部块、维护每条消息的增量构建缓存并委托
 * TurnProcessTree 渲染；供学习会话与子代理详情共用，不包含编辑或重生成等交互。
 */
export const TurnTranscriptMessage: React.FC<TurnTranscriptMessageProps> = React.memo(
  function TurnTranscriptMessage({
    message: messageProp,
    sessionId,
    mode,
    isLive,
    isPausedForInput = false,
    onRenderPoolTick
  }) {
    const message = useEffectiveMessage(messageProp)
    const hasBlocks = Boolean(message.blocks && message.blocks.length > 0)
    const turnPhase: TurnPhase = isLive ? 'live' : 'completed'
    const isCurrentAssistantGenerating = isLive && !isPausedForInput

    // timeline 增量缓存：流式 tick 只浅拷贝尾部 blocks，前缀段引用稳定
    const turnBuildCacheRef = useRef<TurnBuildCache | undefined>(undefined)
    turnBuildCacheRef.current ??= {
      blocks: [],
      mode,
      answerIndex: -1,
      lastSavePlanIndex: -1,
      timeline: [],
      segmentEndBlockIndex: []
    }

    const model = useMemo(
      () =>
        buildTurnRenderModel({
          blocks: hasBlocks ? message.blocks : undefined,
          toolCalls: message.toolCalls,
          mode,
          phase: turnPhase,
          turnStartedAt: message.turnStartedAt,
          turnEndedAt: message.turnEndedAt,
          thinking: hasBlocks ? undefined : message.thinking || undefined,
          content: message.content || undefined,
          cache: turnBuildCacheRef.current
        }),
      [
        hasBlocks,
        message.blocks,
        message.toolCalls,
        message.turnStartedAt,
        message.turnEndedAt,
        message.thinking,
        message.content,
        mode,
        turnPhase
      ]
    )

    return (
      <TurnProcessTree
        model={model}
        messageId={message.id}
        isLive={isLive}
        interrupted={message.interrupted}
        isCurrentAssistantGenerating={isCurrentAssistantGenerating}
        isTurnActiveForThisMsg={isLive}
        isPausedForInput={isPausedForInput}
        blocks={message.blocks ?? []}
        sessionId={sessionId}
        onRenderPoolTick={onRenderPoolTick}
      />
    )
  }
)
