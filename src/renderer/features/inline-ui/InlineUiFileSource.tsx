import React, { useEffect, useRef, useState } from 'react'
import type { LearningSourceResult } from '../../../shared/learning/surface'

export type InlineUiSourceState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly filePath: string; readonly startLine: number; readonly text: string }
  | { readonly status: 'error'; readonly message: string }

/** 按需拉取工作区源码片段；内置请求序号防竞态，切换节点或关闭面板不会写回过期结果。 */
export function useWorkspaceSourceSlice(
  fileRef: string | null | undefined,
  open: boolean,
  interactive: boolean,
  loader: ((fileRef: string) => Promise<LearningSourceResult>) | undefined
): InlineUiSourceState {
  const [state, setState] = useState<InlineUiSourceState>({ status: 'idle' })
  const cacheRef = useRef<Map<string, InlineUiSourceState>>(new Map())
  const seqRef = useRef(0)

  useEffect(() => {
    const trimmed = fileRef?.trim() ?? ''
    if (!open || !interactive || !trimmed || !loader) {
      seqRef.current += 1
      if (!trimmed) setState({ status: 'idle' })
      return () => {
        seqRef.current += 1
      }
    }
    const cached = cacheRef.current.get(trimmed)
    if (cached) {
      seqRef.current += 1
      setState(cached)
      return () => {
        seqRef.current += 1
      }
    }
    const seq = ++seqRef.current
    setState({ status: 'loading' })
    void loader(trimmed).then(
      result => {
        if (seqRef.current !== seq) return
        const next: InlineUiSourceState = result.ok
          ? { status: 'ready', filePath: result.filePath, startLine: result.startLine, text: result.text }
          : { status: 'error', message: result.message || '无法读取源码片段' }
        if (result.ok) cacheRef.current.set(trimmed, next)
        setState(next)
      },
      error => {
        if (seqRef.current !== seq) return
        setState({ status: 'error', message: error instanceof Error ? error.message : '读取源码失败' })
      }
    )
    return () => {
      seqRef.current += 1
    }
  }, [fileRef, open, interactive, loader])

  return state
}

function formatNumberedSource(text: string, startLine: number): string {
  const lines = text.split('\n')
  const width = String(startLine + Math.max(0, lines.length - 1)).length
  return lines
    .map((line, index) => `${String(startLine + index).padStart(width, ' ')} | ${line}`)
    .join('\n')
}

export const InlineUiSourcePreviewBody: React.FC<{
  id: string
  state: InlineUiSourceState
}> = ({ id, state }) => {
  if (state.status === 'loading') {
    return <div id={id} className="inline-ui__source-status" role="status">正在读取源码…</div>
  }
  if (state.status === 'error') {
    return <div id={id} className="inline-ui__source-status inline-ui__source-status--error" role="status">{state.message}</div>
  }
  if (state.status === 'ready') {
    return (
      <pre id={id}>
        <code>{formatNumberedSource(state.text, state.startLine)}</code>
      </pre>
    )
  }
  return null
}
