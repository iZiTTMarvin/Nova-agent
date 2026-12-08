import { SubagentReportRow } from '../subagents/SubagentCommunicationRow'
import { useRunStore } from '../../stores/useRunStore'
/**
 * MessageItem — 单条消息渲染组件
 *
 * 从 ChatPanel.tsx 的 messages.map 内联中抽出，配合 _revision 实现精细 memo：
 * - 只有 _revision 变化的当前流式消息才真正重渲染
 * - 历史消息在 React.memo(areEqual) 中直接跳过 reconciliation
 */
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { ChatMessage, ChatMessageBubble } from '@astryxdesign/core/Chat'
import { IconButton } from '@astryxdesign/core/IconButton'
import { TextArea } from '@astryxdesign/core/TextArea'
import { Thumbnail } from '@astryxdesign/core/Thumbnail'
import { ThinkingBlock } from './ThinkingBlock'
import { CompactionDivider } from './CompactionDivider'
import { StreamingTextBlock } from './StreamingTextBlock'
import { isActiveThinkingBlock } from './renderingPolicy'
import { MarkdownRenderer } from './MarkdownRenderer'
import { ToolCallGroup } from './ToolCallGroup'
import { buildBlockRenderUnits, type RenderUnit } from './toolCallGrouping'
import { shouldEnableTextBlockTypewriter } from './textBlockTypewriterPolicy'
import { renderToolBlock } from './renderToolBlock'
import { useEffectiveMessage } from './useEffectiveMessage'
import { TerminalErrorNotice } from './TerminalErrorNotice'
import { useChatStore } from '../../stores/useChatStore'
import { useSettingsStore } from '../../stores/useSettingsStore'
import { useCopyFeedback } from '../../hooks/useCopyFeedback'
import { RegenerateIcon, EditIcon, CopyIcon, CheckIcon } from '../../components/Icons'
import {
  extractTerminalErrorNotice,
  isTerminalErrorNoticeText,
  resolveTerminalErrorActionsForNotice
} from '../../../shared/session/terminalErrorBlocks'
import { formatFullTimestamp } from '../../lib/time'
import { TurnProcessTree } from './TurnProcessTree'
import { buildTurnRenderModel, resolveTurnPhase, type TurnBuildCache } from './turnProcessModel'
import type { PendingPlanReview } from '../../../shared/planReview'
import type { Mode } from '../../../shared/session/types'
import type { ExtendedMessage, RendererMessageBlock } from '../../stores/types'
import type { MessageRenderMode } from './messageRenderTier'

export interface MessageItemProps {
  msg: ExtendedMessage
  /**
   * 列表尾部分层：static 消息关闭流式动画与工具卡入场，减轻长会话 DOM 压力。
   * 默认 live，由 ChatPanel 按行下标计算。
   */
  renderMode?: MessageRenderMode
  isGenerating: boolean
  /**
   * 是否因等待用户输入（askQuestion / bash 权限 / 验证权限）而暂停。
   *
   * 暂停期间 message_end 不会触发，isGenerating 仍为 true（轮次未结束、composer 仍显运行态、
   * 不显示回退按钮），但实际上没有任何内容在流式输出。此时必须停掉流式动画
   * （ThinkingBlock 100ms 计时器 + useStreamingRenderPool 的 rAF 循环），
   * 否则它们会在用户决策前持续空转重渲染，导致 UI 卡顿。
   */
  isPausedForInput?: boolean
  currentGeneratingMessageId: string | null
  currentMode: Mode
  currentSessionId: string | null
  onResume?: () => void
  onRegenerate: (messageId: string) => void
  /** 该消息操作失败时的错误提示；存在时操作按钮应置灰并展示 Tooltip */
  rollbackError?: string
  /** 含图等暂不支持 regenerate 时禁用重生成按钮 */
  regenerateBlocked?: boolean
  /** 切换到兄弟分支（翻页器） */
  onSwitchBranch?: (targetMessageId: string) => void
  /** 编辑用户消息并重发：分叉出新分支（保留旧分支），按需先安全撤销紧邻一轮改动 */
  onEditResend?: (messageId: string, newContent: string, options?: { undoTurnMessageId?: string }) => Promise<boolean>
  /** 紧邻在用户消息之后的助手消息 ID，用于判断是否可提供「撤销后重发」 */
  adjacentAssistantMessageId?: string
  onRenderPoolTick: () => void
  turnProcessOpen?: boolean
  onTurnProcessOpenChange?: (messageId: string, open: boolean) => void
  pendingPlanReview?: PendingPlanReview | null
}

type ThinkingParseSource = Pick<ExtendedMessage, 'id'> & {
  thinking?: string
  content: string
}

function parseThinking(msg: ThinkingParseSource, isGenerating: boolean, currentGeneratingMessageId: string | null) {
  let thinkingContent = msg.thinking || ''
  let textContent = msg.content || ''
  let isThinkingActive = false

  if (msg.thinking !== undefined && msg.thinking !== '') {
    isThinkingActive = isGenerating && msg.id === currentGeneratingMessageId && !msg.content
    return { thinkingContent, textContent, isThinkingActive }
  }

  if (msg.content && msg.content.includes('<think>')) {
    const thinkStartIndex = msg.content.indexOf('<think>')
    const thinkEndIndex = msg.content.indexOf('</think>')

    if (thinkEndIndex !== -1) {
      thinkingContent = msg.content.substring(thinkStartIndex + 7, thinkEndIndex)
      textContent = msg.content.substring(0, thinkStartIndex) + msg.content.substring(thinkEndIndex + 8)
      isThinkingActive = false
    } else {
      thinkingContent = msg.content.substring(thinkStartIndex + 7)
      textContent = msg.content.substring(0, thinkStartIndex)
      isThinkingActive = isGenerating && msg.id === currentGeneratingMessageId
    }
  }

  return { thinkingContent, textContent, isThinkingActive }
}

/** 渲染单个 RenderUnit（结论区） */
function renderMessageUnit(
  unit: RenderUnit,
  ctx: {
    msg: ExtendedMessage
    isTurnActiveForThisMsg: boolean
    isPausedForInput: boolean
    isCurrentAssistantGenerating: boolean
    streamingActive: boolean
    currentGeneratingMessageId: string | null
    handleRenderPoolTick?: () => void
    streamStyle: 'agile' | 'elegant'
  }
): React.ReactNode {
  const {
    msg,
    isTurnActiveForThisMsg,
    isPausedForInput,
    isCurrentAssistantGenerating,
    streamingActive,
    currentGeneratingMessageId,
    handleRenderPoolTick,
    streamStyle
  } = ctx

  if (unit.kind === 'block') {
    const { block, index } = unit
    switch (block.type) {
      case 'thinking':
        return (
          <ThinkingBlock
            key={`thinking-${index}`}
            thinking={block.content}
            messageId={msg.id}
            blockIndex={index >= 0 ? index : 0}
            durationMs={block.type === 'thinking' ? block.durationMs : undefined}
            active={isActiveThinkingBlock(
              msg.blocks ?? [],
              index >= 0 ? index : (msg.blocks?.length ?? 1) - 1,
              streamingActive,
              msg.id,
              currentGeneratingMessageId
            )}
          />
        )
      case 'text':
        return (
          <StreamingTextBlock
            key={`text-${index}-${msg.id}`}
            fullContent={block.content}
            isStreaming={isTurnActiveForThisMsg}
            style={streamStyle}
            enableTypewriter={shouldEnableTextBlockTypewriter({
              isTurnActive: isTurnActiveForThisMsg,
              blockIndex: index >= 0 ? index : -1,
              blocks: msg.blocks
            })}
            paused={isPausedForInput}
            onRenderPoolTick={handleRenderPoolTick}
          />
        )
      case 'compaction':
        return <CompactionDivider key={block.compactionId} block={block} />
      case 'image':
        return null
      default:
        return null
    }
  }

  if (unit.kind === 'toolGroup') {
    return (
      <ToolCallGroup
        key={`group-${unit.blocks[0].toolCallId}`}
        items={unit.blocks.map(block => ({ kind: 'tool' as const, block }))}
        groupId={unit.blocks[0].toolCallId}
      />
    )
  }

  if (unit.kind === 'tool') {
    return renderToolBlock(unit.block, isCurrentAssistantGenerating)
  }

  return null
}

function MessageItemInner({
  msg: msgProp,
  renderMode = 'live',
  isGenerating,
  isPausedForInput = false,
  currentGeneratingMessageId,
  currentMode,
  currentSessionId,
  onRegenerate,
  onResume,
  regenerateBlocked = false,
  rollbackError,
  onSwitchBranch,
  onEditResend,
  adjacentAssistantMessageId,
  onRenderPoolTick,
  turnProcessOpen,
  onTurnProcessOpenChange,
  pendingPlanReview
}: MessageItemProps) {
  // 流式期间的活跃尾部文本/思考由 liveTurn 单独订阅并叠加为 effective 消息，
  // 使该行可独立重渲染而不牵动 ChatPanel 的 messages 订阅。
  const msg = useEffectiveMessage(msgProp)
  // 流式节奏（smooth=打字机平滑 / instant=即时显示）：设置直读，全消息生效
  const streamSmoothness = useSettingsStore(state => state.streamSmoothness)
  const streamStyle: 'agile' | 'elegant' = streamSmoothness === 'instant' ? 'agile' : 'elegant'
  const isInternalInput = msg.role === 'user' && msg.internalSource === 'runtime_input'
  const isAssistant = msg.role === 'assistant'
  const isUser = msg.role === 'user' && !isInternalInput
  const isStaticRow = renderMode === 'static'

  // 用户消息编辑态（编辑重发）：本地受控，确认后调用 onEditResend 走分叉重发
  const [isEditing, setIsEditing] = useState(false)
  const [editText, setEditText] = useState('')
  const adjacentDiffCache = useChatStore(state =>
    adjacentAssistantMessageId ? state.messageDiffs[adjacentAssistantMessageId] : undefined
  )
  const adjacentPendingUndoCount = useMemo(() => {
    if (!adjacentDiffCache) return 0
    let count = 0
    for (const diff of adjacentDiffCache.diffs) {
      if (adjacentDiffCache.reviews[diff.filePath] === undefined) count++
    }
    return count
  }, [adjacentDiffCache])
  const editBoxRef = useRef<HTMLDivElement>(null)

  // 按实际换行后的 scrollHeight 自动撑高，避免无换行中文长句被 rows=2 压成窄缝
  useLayoutEffect(() => {
    if (!isEditing) return
    const textarea = editBoxRef.current?.querySelector('textarea')
    if (!textarea) return
    textarea.style.height = 'auto'
    const nextHeight = Math.min(320, Math.max(72, textarea.scrollHeight))
    textarea.style.height = `${nextHeight}px`
  }, [isEditing, editText])

  useLayoutEffect(() => {
    if (!isEditing) return
    const textarea = editBoxRef.current?.querySelector('textarea')
    if (!textarea) return
    const end = textarea.value.length
    textarea.setSelectionRange(end, end)
  }, [isEditing])

  const branchForkInProgress = useChatStore(state => state.branchForkInProgress)

  // 流式动画的有效开关：轮次进行中且未因等待用户输入而暂停；static 行强制关闭。
  const streamingActive = isGenerating && !isPausedForInput && !isStaticRow

  // 落盘的终态提示从正文里拆出来：正文保持正常配色，提示单独成卡。
  // 未命中时 extractTerminalErrorNotice 返回 null，blocks 引用不变，流式增量缓存照旧生效。
  const terminalNotice = useMemo(
    () => (isAssistant ? extractTerminalErrorNotice(msg.blocks ?? []) : null),
    [isAssistant, msg.blocks]
  )
  const renderBlocks = terminalNotice ? terminalNotice.blocks : msg.blocks

  // blocks 渲染路径：按流式事件顺序展示 thinking → text → tool → text → ...
  const hasBlocks = isAssistant && !!renderBlocks && renderBlocks.length > 0

  // 旧路径兼容：无 blocks 时走 parseThinking 正则兜底
  const { thinkingContent, textContent, isThinkingActive } = isAssistant && !hasBlocks
    ? parseThinking(msg, streamingActive, currentGeneratingMessageId)
    : { thinkingContent: '', textContent: msg.content, isThinkingActive: false }
  // 整条正文就是提示（无 blocks 的终态错误）时不再当回答渲染，避免与提示卡重复
  const noticeFromContent =
    isAssistant && !terminalNotice && !hasBlocks && isTerminalErrorNoticeText(msg.content)
  const noticeText = terminalNotice?.notice ?? (noticeFromContent ? msg.content.trim() : null)
  // 提示卡承载了这段文案：没有剩余正文块时不再把同一段当回答渲染一遍
  const bodyText = noticeText && !hasBlocks ? '' : textContent
  // 动作从落盘文案取回：重载历史后按钮仍在，不依赖只存在于运行期的字段
  const noticeActions = noticeText ? resolveTerminalErrorActionsForNotice(noticeText) : undefined
  const isCurrentAssistantGenerating = isAssistant && streamingActive && msg.id === currentGeneratingMessageId
  // 「轮次是否进行中」：与 streamingActive 不同，它**不**受 isPausedForInput 影响。
  // 专门用于控制 StreamingTextBlock 的终态高亮时机——等待 bash 权限 / askQuestion
  // 期间轮次仍在进行，此时若把 isStreaming 打成 false，会触发整条消息代码块的逐行
  // 高亮（每行炸出大量 token span），在权限弹窗瞬间造成同步重排卡死。
  const isTurnActiveForThisMsg =
    isAssistant && isGenerating && msg.id === currentGeneratingMessageId && !isStaticRow
  const handleRenderPoolTick = isStaticRow ? undefined : onRenderPoolTick

  const turnPhase = resolveTurnPhase(msg.id, currentGeneratingMessageId, isGenerating)
  const handleTurnProcessOpenChangeForMessage = useCallback(
    (open: boolean) => {
      onTurnProcessOpenChange?.(msg.id, open)
    },
    [msg.id, onTurnProcessOpenChange]
  )
  // timeline 增量缓存：流式 tick 只浅拷贝尾部 blocks，前缀段（含工具组数组）
  // 引用稳定，下游 React.memo 不再级联失效。缓存随组件实例存活。
  const turnBuildCacheRef = useRef<TurnBuildCache | undefined>(undefined)
  turnBuildCacheRef.current ??= {
    blocks: [], mode: currentMode, answerIndex: -1, lastSavePlanIndex: -1,
    timeline: [], segmentEndBlockIndex: []
  }
  const turnModel = useMemo(
    () =>
      isAssistant
        ? buildTurnRenderModel({
            blocks: hasBlocks ? renderBlocks : undefined,
            toolCalls: msg.toolCalls,
            mode: currentMode,
            phase: turnPhase,
            turnStartedAt: msg.turnStartedAt,
            turnEndedAt: msg.turnEndedAt,
            thinking: thinkingContent || undefined,
            content: bodyText || undefined,
            cache: turnBuildCacheRef.current
          })
        : null,
    [
      isAssistant,
      hasBlocks,
      renderBlocks,
      msg.toolCalls,
      msg.turnStartedAt,
      msg.turnEndedAt,
      currentMode,
      turnPhase,
      thinkingContent,
      bodyText
    ]
  )

  const unitRenderCtx = {
    msg,
    isTurnActiveForThisMsg,
    isPausedForInput,
    isCurrentAssistantGenerating,
    streamingActive,
    currentGeneratingMessageId,
    handleRenderPoolTick,
    streamStyle
  }

  const interruption = useRunStore(state => {
    if (!msg.interrupted) return undefined
    const run = Object.values(state.snapshotsByRunId).find(snapshot =>
      snapshot.sessionId === currentSessionId && snapshot.messageId === msg.id)
    const stopped = run?.status === 'cancelled' ||
      run?.terminalReason?.startsWith('cancel_execution') ||
      run?.terminalReason?.startsWith('force_terminate')
    return stopped ? '你已停止本轮' : '上次运行已中断'
  })
  const turnTree = isAssistant && turnModel ? (
    <TurnProcessTree
      model={turnModel}
      messageId={msg.id}
      isLive={turnPhase === 'live'}
      interrupted={msg.interrupted}
      interruption={interruption}
      isCurrentAssistantGenerating={isCurrentAssistantGenerating}
      onRenderPoolTick={handleRenderPoolTick}
      isTurnActiveForThisMsg={isTurnActiveForThisMsg}
      isPausedForInput={isPausedForInput}
      blocks={renderBlocks ?? []}
      sessionId={currentSessionId}
      pendingPlanReview={pendingPlanReview ?? null}
      persistedUserOpen={turnProcessOpen}
      onUserOpenChange={handleTurnProcessOpenChangeForMessage}
    />
  ) : null

  // 用户消息图片提取（用于图片网格渲染）
  const userImageBlocks = isUser
    ? msg.blocks?.filter((b): b is { type: 'image'; fileName: string; dataUrl: string; mimeType: string } => b.type === 'image') ?? []
    : []

  const { copied, isDecaying, copy } = useCopyFeedback()
  const handleCopyMessage = useCallback(() => {
    const text = typeof textContent === 'string' ? textContent : msg.content || ''
    copy(text)
  }, [textContent, msg.content, copy])

  const copyButton = (
    <IconButton
      label={copied ? '已复制' : '复制此消息'}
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
      onClick={handleCopyMessage}
      tooltip="复制此消息"
    />
  )

  if (isInternalInput) {
    return (
      <ChatMessage sender="system">
        {(msg.blocks ?? []).map(block => block.type === 'runtime_input' && block.inputKind === 'subagent_notification'
          ? <SubagentReportRow key={block.notificationId} block={block} sessionId={msg.sessionId} />
          : null)}
      </ChatMessage>
    )
  }

  /*
   * 修改历史的操作（重新生成、编辑重发、切分支、学懂改动）在任务运行或分叉准备期间禁用，
   * 但 footer 本身保持挂载：卸载会让每条历史消息高度跳变，并让复制在 Agent 工作时不可用。
   */
  const historyLockReason = isGenerating
    ? '任务运行中，完成后可用'
    : branchForkInProgress
      ? '正在创建分支，完成后可用'
      : null
  const historyLocked = historyLockReason !== null

  // 发送接口要等整轮结束才返回：提交后立即收起编辑框，被拒或撤销失败时再展开并保留草稿以显示原因。
  const submitEdit = (undoAdjacent = false) => {
    const text = editText.trim()
    if (!text || historyLocked) return
    setIsEditing(false)
    const options =
      undoAdjacent && adjacentAssistantMessageId
        ? { undoTurnMessageId: adjacentAssistantMessageId }
        : undefined
    void onEditResend?.(msg.id, text, options).then(accepted => { if (!accepted) setIsEditing(true) })
  }

  /* 兄弟分支翻页器：‹ k/n ›，随操作按钮一起落在消息末尾的 footer 里 */
  const branchFlipper =
    msg.branch && msg.branch.total > 1 && onSwitchBranch ? (
      <div className="chat-msg__branch-flipper">
        <IconButton
          label="上一条分支"
          icon={<span aria-hidden="true">‹</span>}
          variant="ghost"
          size="sm"
          isDisabled={msg.branch.index <= 1 || historyLocked}
          onClick={() => onSwitchBranch(msg.branch!.siblingIds[msg.branch!.index - 2]!)}
          tooltip={historyLockReason ?? '上一条分支'}
        />
        <span className="chat-msg__branch-label">
          {msg.branch.index} / {msg.branch.total}
        </span>
        <IconButton
          label="下一条分支"
          icon={<span aria-hidden="true">›</span>}
          variant="ghost"
          size="sm"
          isDisabled={msg.branch.index >= msg.branch.total || historyLocked}
          onClick={() => onSwitchBranch(msg.branch!.siblingIds[msg.branch!.index]!)}
          tooltip={historyLockReason ?? '下一条分支'}
        />
      </div>
    ) : null

  /* 消息 footer：落在消息末尾的 metadata 槽（ChatMessage/ChatMessageBubble 的
     metadata prop），不再悬浮覆盖正文。assistant 常显操作按钮、hover 才浮出时间戳；
     user 整条 footer 默认隐藏，hover 消息行才浮现。
     按钮几何全部交给 Astryx（IconButton size/variant），无 .astryx-* 几何覆盖。 */
  const timestampEl = (
    <span className="chat-msg__timestamp">{formatFullTimestamp(msg.timestamp)}</span>
  )
  // 只有正在流式生成的那条回答不显示 footer，保持流尾布局；纯压缩分隔线消息也不显示操作栏
  const isGeneratingThisRow = isAssistant && isGenerating && msg.id === currentGeneratingMessageId
  const isPureCompactionRow =
    isAssistant &&
    (renderBlocks?.length ?? 0) > 0 &&
    renderBlocks!.every(block => block.type === 'compaction') &&
    !msg.content.trim() &&
    !msg.isError &&
    !noticeText
  const showMessageFooter = (isAssistant || isUser) && !isGeneratingThisRow && !isEditing && !isPureCompactionRow
  const messageFooter = showMessageFooter ? (
    <div className={`chat-msg__footer ${isUser ? 'chat-msg__footer--user' : 'chat-msg__footer--assistant'}`}>
      {isUser && timestampEl}
      {isAssistant && (
        <>
          <IconButton
            label="重新生成此回答"
            icon={<RegenerateIcon size={13} />}
            variant="ghost"
            size="sm"
            onClick={() => onRegenerate(msg.id)}
            isDisabled={regenerateBlocked || historyLocked}
            tooltip={
              rollbackError
                ? `无法重新生成：${rollbackError}`
                : historyLockReason
                  ? historyLockReason
                  : regenerateBlocked
                    ? '重新生成暂不支持含图片的消息'
                    : '重新生成'
            }
          />
          {copyButton}
        </>
      )}
      {isUser && onEditResend && userImageBlocks.length === 0 && (
        /* 用户消息编辑入口：仅纯文本消息可编辑重发（含图片的消息本期不支持，避免重发丢图） */
        <IconButton
          label="编辑并重发"
          icon={<EditIcon size={13} />}
          variant="ghost"
          size="sm"
          onClick={() => {
            setEditText(typeof textContent === 'string' ? textContent : '')
            setIsEditing(true)
            if (adjacentAssistantMessageId && currentSessionId) {
              void useChatStore.getState().loadMessageDiffs(currentSessionId, adjacentAssistantMessageId)
            }
          }}
          isDisabled={historyLocked}
          tooltip={
            rollbackError
              ? `无法编辑：${rollbackError}`
              : historyLockReason ?? '编辑并重发'
          }
        />
      )}
      {isUser && copyButton}
      {branchFlipper}
      {isAssistant && timestampEl}
    </div>
  ) : null

  const messageBody = (
    <>
        {hasBlocks && isAssistant && turnModel ? (
          turnTree
        ) : hasBlocks ? (
          /* 非 assistant 的 blocks 路径（用户消息等） */
          buildBlockRenderUnits(msg.blocks, currentMode).map((unit) =>
            renderMessageUnit(unit, unitRenderCtx)
          )
        ) : (
          /* 旧渲染路径：无 blocks */
          <>
            {isAssistant && turnModel ? (
              turnTree
            ) : (
              <>
                {thinkingContent && (
                  <ThinkingBlock
                    thinking={thinkingContent}
                    active={isThinkingActive}
                    messageId={msg.id}
                    blockIndex={0}
                  />
                )}
                {bodyText && !(isUser && isEditing) && (
                  <MarkdownRenderer content={bodyText} isStreaming={isTurnActiveForThisMsg} />
                )}
              </>
            )}
            {isUser && isEditing && (
              <div ref={editBoxRef} className="chat-msg__edit">
                <TextArea
                  label="编辑消息"
                  isLabelHidden
                  className="chat-msg__edit-input"
                  width="100%"
                  value={editText}
                  onChange={value => setEditText(value)}
                  hasAutoFocus
                  rows={3}
                  onKeyDown={e => {
                    // Esc 取消；Ctrl/⌘+Enter 确认重发
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      setIsEditing(false)
                    } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault()
                      submitEdit()
                    }
                  }}
                />
                {rollbackError && <p role="alert">{rollbackError}</p>}
                <div className="chat-msg__edit-actions">
                  <Button
                    label="取消"
                    variant="secondary"
                    size="sm"
                    onClick={() => setIsEditing(false)}
                  />
                  {adjacentPendingUndoCount > 0 && adjacentAssistantMessageId ? (
                    <>
                      <Button
                        label="仅重发"
                        variant="secondary"
                        size="sm"
                        isDisabled={!editText.trim() || historyLocked}
                        onClick={() => submitEdit(false)}
                      />
                      <Button
                        label="撤销后重发"
                        variant="primary"
                        size="sm"
                        isDisabled={!editText.trim() || historyLocked}
                        onClick={() => submitEdit(true)}
                      />
                    </>
                  ) : (
                    <Button
                      label="重发"
                      variant="primary"
                      size="sm"
                      isDisabled={!editText.trim() || historyLocked}
                      onClick={() => submitEdit(false)}
                    />
                  )}
                </div>
              </div>
            )}
          </>
        )}

        {/* 用户消息图片网格 */}
        {isUser && userImageBlocks.length > 0 && (
          <div className="user-message-image-grid">
            {userImageBlocks.map((img, idx) => (
              <Thumbnail
                key={`${img.fileName}-${idx}`}
                className="user-message-image-grid__item"
                src={img.dataUrl}
                alt={img.fileName}
                label={img.fileName}
                style={{ width: '100%' }}
              />
            ))}
          </div>
        )}
    </>
  )

  /* 消息结构交回 Astryx：ChatMessage 负责 sender 对齐/头像 slot，
     用户气泡几何（radius/padding/max-width/背景）交给 ChatMessageBubble + theme hook，
     assistant 平铺正文保留为 Nova 自有 body 区域（定位上下文 + 全宽）。
     消息级 chrome（操作按钮/时间戳/分支翻页）统一走 metadata 槽：
     user 挂在气泡的 metadata（落在气泡下方右侧），assistant 挂在消息的 metadata（平铺正文之后）。 */
  const messageContent = (
    <>
      <div className={isStaticRow ? 'chat-msg__static-body' : undefined}>{messageBody}</div>
      {noticeText ? (
        <TerminalErrorNotice
          notice={noticeText}
          actions={noticeActions}
          onResume={onResume}
          hasPartialOutput={renderBlocks?.some(block =>
            (block.type === 'text' && !!block.content.trim()) ||
            (block.type === 'tool' && block.status === 'success')
          )}
          messageId={msg.id}
          onRegenerate={onRegenerate}
        />
      ) : null}
    </>
  )

  return (
    /* 产品决策：assistant 不渲染头像（平铺正文即身份），仅保留 sender 对齐语义。
       chat-msg-row 是 footer hover 显隐的作用域钩子。 */
    <ChatMessage
      sender={isUser ? 'user' : 'assistant'}
      className="chat-msg-row"
      metadata={isAssistant ? messageFooter : undefined}
    >
      {isUser ? (
        <ChatMessageBubble
          variant="filled"
          className={isEditing ? 'chat-msg chat-msg--user chat-msg--editing' : 'chat-msg chat-msg--user'}
          style={isEditing ? { width: 'min(100%, 640px)', maxWidth: 'min(92%, 640px)' } : undefined}
          metadata={messageFooter}
        >
          {messageContent}
        </ChatMessageBubble>
      ) : (
        <div className="chat-msg chat-msg--assistant">
          {messageContent}
        </div>
      )}
    </ChatMessage>
  )
}

// ── 自定义比较：只比 primitive / reference ──────────────────

export function areEqual(prev: MessageItemProps, next: MessageItemProps): boolean {
  return (
    prev.msg.id === next.msg.id &&
    prev.msg._revision === next.msg._revision &&
    prev.renderMode === next.renderMode &&
    prev.isGenerating === next.isGenerating &&
    prev.isPausedForInput === next.isPausedForInput &&
    prev.currentGeneratingMessageId === next.currentGeneratingMessageId &&
    prev.currentMode === next.currentMode &&
    prev.currentSessionId === next.currentSessionId &&
    prev.onRegenerate === next.onRegenerate &&
    prev.onResume === next.onResume &&
    prev.regenerateBlocked === next.regenerateBlocked &&
    prev.rollbackError === next.rollbackError &&
    prev.onSwitchBranch === next.onSwitchBranch &&
    prev.msg.branch?.index === next.msg.branch?.index &&
    prev.msg.branch?.total === next.msg.branch?.total &&
    prev.onEditResend === next.onEditResend &&
    prev.adjacentAssistantMessageId === next.adjacentAssistantMessageId &&
    prev.onRenderPoolTick === next.onRenderPoolTick &&
    prev.turnProcessOpen === next.turnProcessOpen &&
    prev.onTurnProcessOpenChange === next.onTurnProcessOpenChange &&
    prev.pendingPlanReview === next.pendingPlanReview
  )
}

export const MessageItem = React.memo(MessageItemInner, areEqual)
