import React from 'react'
import type { CompactionBlock, CompactionDividerTrigger } from '../../../shared/session/types'
import './CompactionDivider.css'

const TRIGGER_LABELS: Record<CompactionDividerTrigger, string> = {
  manual: '手动压缩',
  threshold: '自动压缩',
  overflow: '溢出恢复压缩'
}

function formatTokens(tokens?: number): string | null {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens < 0) return null
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(tokens >= 100_000 ? 0 : 1)}k`
  return String(Math.round(tokens))
}

function buildTooltip(block: CompactionBlock): string {
  const triggerLabel = TRIGGER_LABELS[block.trigger]
  const before = formatTokens(block.beforeTokens)
  const after = formatTokens(block.afterTokens)
  const windowTokens = formatTokens(block.contextWindow)
  if (block.status === 'running') {
    if (before && windowTokens) return `${triggerLabel} · 当前约 ${before} / ${windowTokens} tokens`
    return `${triggerLabel}中`
  }
  if (before && after && windowTokens) {
    return `${triggerLabel} · ${before} → ${after} / ${windowTokens} tokens`
  }
  if (before && after) return `${triggerLabel} · ${before} → ${after} tokens`
  return triggerLabel
}

export interface CompactionDividerProps {
  block: CompactionBlock
}

export const CompactionDivider: React.FC<CompactionDividerProps> = React.memo(function CompactionDivider({
  block
}) {
  const isRunning = block.status === 'running'
  const percentText =
    !isRunning && block.beforePercent !== undefined && block.afterPercent !== undefined
      ? `${block.beforePercent}% → ${block.afterPercent}%`
      : null

  return (
    <div
      className={`compaction-divider compaction-divider--${isRunning ? 'running' : 'completed'}`}
      role="status"
      aria-live={isRunning ? 'polite' : 'off'}
      data-testid="compaction-divider"
      data-status={block.status}
      data-trigger={block.trigger}
      title={buildTooltip(block)}
    >
      <span className="compaction-divider__rule compaction-divider__rule--start" aria-hidden="true" />
      <span className="compaction-divider__label">
        {isRunning && (
          <span className="compaction-divider__breath" aria-hidden="true">
            <span className="compaction-divider__breath-ring" />
            <span className="compaction-divider__breath-core" />
          </span>
        )}
        <span className="compaction-divider__text">
          {isRunning ? '正在压缩上下文' : '上下文已压缩'}
        </span>
        {percentText && (
          <>
            <span className="compaction-divider__sep" aria-hidden="true">·</span>
            <span className="compaction-divider__metrics">{percentText}</span>
          </>
        )}
      </span>
      <span className="compaction-divider__rule compaction-divider__rule--end" aria-hidden="true" />
    </div>
  )
})
