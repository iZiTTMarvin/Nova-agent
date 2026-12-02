import React from 'react'
import type { SubagentActivityProjection } from '../../../shared/subagents'
import { CheckIcon, CloseIcon, SpinnerIcon, UndoIcon } from '../../components/Icons'
import './SubagentStatusGlyph.css'

export type SubagentGlyphStatus = SubagentActivityProjection['status'] | 'placeholder'

export interface SubagentStatusGlyphProps {
  status: SubagentGlyphStatus
  size?: number
  className?: string
  title?: string
}

type GlyphTone = 'brand' | 'success' | 'warning' | 'error' | 'muted'

function resolveGlyphTone(status: SubagentGlyphStatus): GlyphTone {
  switch (status) {
    case 'running':
    case 'resuming':
    case 'retrying':
      return 'brand'
    case 'completed':
      return 'success'
    case 'waiting_user':
    case 'interrupted':
      return 'warning'
    case 'failed':
      return 'error'
    case 'queued':
    case 'placeholder':
    case 'cancelling':
    case 'cancelled':
    case 'record_missing':
      return 'muted'
  }
}

function renderGlyphSvg(status: SubagentGlyphStatus, size: number): React.ReactElement {
  switch (status) {
    case 'running':
    case 'resuming':
    case 'retrying':
    case 'cancelling':
      return <SpinnerIcon size={size} className="subagent-status-glyph__spinner" aria-hidden="true" />
    case 'queued':
    case 'placeholder':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="7.5" />
        </svg>
      )
    case 'waiting_user':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <line x1="12" y1="5.5" x2="12" y2="13.5" />
          <circle cx="12" cy="18" r="1.25" fill="currentColor" stroke="none" />
        </svg>
      )
    case 'completed':
      return <CheckIcon size={size} aria-hidden="true" />
    case 'failed':
      return <CloseIcon size={size} aria-hidden="true" />
    case 'interrupted':
      return <UndoIcon size={size} aria-hidden="true" />
    case 'cancelled':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <line x1="6" y1="12" x2="18" y2="12" />
        </svg>
      )
    case 'record_missing':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M9.2 9.2a3 3 0 0 1 5.6 1.3c0 1.8-2.8 2.1-2.8 3.7" />
          <circle cx="12" cy="18" r="1.2" fill="currentColor" stroke="none" />
        </svg>
      )
  }
}

/** 14px 子代理状态符号：按形状与语义 token 区分运行、完成、等待授权、失败、中断、停止与无记录。 */
export const SubagentStatusGlyph: React.FC<SubagentStatusGlyphProps> = ({
  status,
  size = 14,
  className,
  title
}) => {
  const tone = resolveGlyphTone(status)
  const classes = ['subagent-status-glyph', `subagent-status-glyph--${tone}`, className ?? '']
    .filter(Boolean)
    .join(' ')

  return (
    <span className={classes} data-status={status} aria-hidden="true" title={title}>
      {renderGlyphSvg(status, size)}
    </span>
  )
}
