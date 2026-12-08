import React, { useEffect, useState } from 'react'
import { isTerminalRunStatus, type RunSnapshot } from '../../../shared/run/types'
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion'
import { NovaWorkingOrb } from './NovaWorkingOrb'
import { formatDurationMs } from './turnSummaryDisplay'
import './AssistantPendingIndicator.css'

export const NOVA_WORKING_MESSAGES = [
  'Nova正在捣鼓中...',
  '老板来了，Nova敲代码的速度更快了...',
  '正在加班中...',
  'Nova正在翻代码，马上回来...',
  '正在和Bug讲道理...',
  'Nova正在把思路焊起来...',
  '正在摸清这个仓库的脾气...',
  '代码在路上，Nova正在收尾...',
  '认真干活中，一步一步来...',
  'Nova正在让这段代码听话一点...'
] as const

export const NOVA_LEARNING_WORKING_MESSAGES = [
  '正在梳理这部分的核心脉络...',
  '正在对照源码组织讲解...',
  '正在拆解关键路径与数据流...',
  '正在准备清晰示例，马上就好...',
  '正在查证相关实现细节...',
  '正在把难点讲得更直白一点...'
] as const

export type NovaWorkingMessage =
  | (typeof NOVA_WORKING_MESSAGES)[number]
  | (typeof NOVA_LEARNING_WORKING_MESSAGES)[number]

const MESSAGE_INTERVAL_MS = 4600

export function pickNonRepeatingWorkingMessage(
  previous: NovaWorkingMessage | null,
  random: () => number = Math.random,
  surface: 'dev' | 'learn' = 'dev'
): NovaWorkingMessage {
  const pool: readonly NovaWorkingMessage[] = surface === 'learn'
    ? NOVA_LEARNING_WORKING_MESSAGES
    : NOVA_WORKING_MESSAGES
  const previousIndex = previous === null ? -1 : pool.indexOf(previous)
  const candidateCount = previousIndex >= 0 ? pool.length - 1 : pool.length
  const normalizedRandom = Math.min(0.999999, Math.max(0, random()))
  let candidateIndex = Math.floor(normalizedRandom * candidateCount)

  if (previousIndex >= 0 && candidateIndex >= previousIndex) {
    candidateIndex += 1
  }

  return pool[candidateIndex]!
}

/**
 * 由权威运行快照推出读屏用的阶段文案；视觉层展示轮播工作文案。
 * 等待授权、提问与停止由各自的卡片表达，流尾不在这些阶段出现。
 */
export function describeRunPhase(snapshot: RunSnapshot | null | undefined): string {
  // 新一轮尚未建立运行（只有上一轮的终态快照）时，界面处于发送阶段
  if (!snapshot || isTerminalRunStatus(snapshot.status)) return '正在发送'
  switch (snapshot.status) {
    case 'queued':
      return '排队中'
    case 'retrying':
      return '正在重试'
    case 'resuming':
      return '正在恢复'
    default:
      break
  }
  const executing = snapshot.toolCommits?.filter(record => record.phase === 'executing') ?? []
  if (executing.length > 1) return `正在执行 ${executing.length} 个工具`
  if (executing.length === 1) return `正在执行 ${executing[0]!.toolName}`
  return '正在思考'
}

export interface AssistantPendingIndicatorProps {
  /** 轮次起始时间戳（毫秒）；用于平滑展示运行时钟 */
  turnStartedAt?: number
  /** 读屏播报的阶段文案，缺省为「正在思考」 */
  label?: string
  /** 工作面语义：学习面使用讲解语境等待文案，不出现修 Bug / 敲代码等开发话术 */
  surface?: 'dev' | 'learn'
}

/** 流尾状态指示器：在 Agent 运行时稳稳挂在整个消息流最下方。 */
export const AssistantPendingIndicator: React.FC<AssistantPendingIndicatorProps> = React.memo(({
  turnStartedAt,
  label = '正在思考',
  surface = 'dev'
}) => {
  const [mountedAt] = useState(() => Date.now())
  const anchor = turnStartedAt ?? mountedAt
  const [elapsedMs, setElapsedMs] = useState(() => Math.max(0, Date.now() - anchor))
  const [workingMessage, setWorkingMessage] = useState<NovaWorkingMessage>(() =>
    pickNonRepeatingWorkingMessage(null, Math.random, surface)
  )
  const reducedMotion = usePrefersReducedMotion()

  useEffect(() => {
    setWorkingMessage(pickNonRepeatingWorkingMessage(null, Math.random, surface))
  }, [surface])

  useEffect(() => {
    const tick = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      setElapsedMs(Math.max(0, Date.now() - anchor))
    }
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [anchor])

  useEffect(() => {
    if (reducedMotion) return undefined
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      setWorkingMessage(previous => pickNonRepeatingWorkingMessage(previous, Math.random, surface))
    }, MESSAGE_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [reducedMotion, surface])

  const showClock = elapsedMs >= 15_000

  return (
    <div className="assistant-pending nova-working-indicator">
      <NovaWorkingOrb size={26} />
      {/* 读屏只播报真实阶段；轮播文案与每秒走动的时钟不进 live region，避免反复打断 */}
      <span className="assistant-pending__label" role="status" aria-live="polite">
        {label}
      </span>
      <span
        key={workingMessage}
        className="nova-working-indicator__copy"
        aria-hidden="true"
      >
        {workingMessage}
        <span
          className="nova-working-indicator__sheen"
          data-text={workingMessage}
          aria-hidden="true"
        />
      </span>
      {showClock && (
        <span className="nova-working-indicator__clock" aria-hidden="true">
          {formatDurationMs(elapsedMs)}
        </span>
      )}
    </div>
  )
})
