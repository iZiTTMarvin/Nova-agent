/**
 * CodeTrace 逐行代码执行与变量解析组件：左侧语法高亮源码与行号指针，
 * 右侧联动展示当前步骤说明、同栈帧变量变更对比、调用栈与标准输出；
 * 学习会话下支持离线 CPython 编辑实跑、快捷键单步调试与实跑结果一键追问。
 */
import React, { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Button } from '@astryxdesign/core/Button'
import type {
  InlineUiCodeTraceStep,
  InlineUiCodeTraceVar,
  InlineUiNode
} from '../../../shared/inline-ui/inlineUiLanguage'
import { codeUsesStdin, isPythonLanguage, MAX_PYTHON_TRACE_STEPS } from '../../../shared/learning/pythonSandbox'
import { highlightLineCached } from '../../lib/highlightCache'
import { detectLanguage, highlightLine } from '../diff/syntaxHighlight'
import { renderRichText } from './inlineUiRichText'
import { useHandlers, useSharedViewState } from './inlineUiViewState'

export type CodeTraceNode = Extract<InlineUiNode, { type: 'codetrace' }>

export interface LiveTraceOverride {
  readonly code: string
  readonly stdin?: string
  readonly steps: readonly InlineUiCodeTraceStep[]
  readonly stdout: string
  readonly durationMs: number
  readonly truncated: boolean
  readonly error: string | null
  readonly errorLine: number | null
}

const SPEED_OPTIONS = [
  { label: '0.5×', ms: 1800 },
  { label: '1×', ms: 1050 },
  { label: '2×', ms: 520 }
] as const

const isStepIndex = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0

function isTraceVar(v: unknown): v is InlineUiCodeTraceVar {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const r = v as Record<string, unknown>
  return typeof r.name === 'string' && typeof r.value === 'string' && typeof r.changed === 'boolean'
}

function isTraceStep(v: unknown): v is InlineUiCodeTraceStep {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const r = v as Record<string, unknown>
  if (typeof r.line !== 'number' || !Number.isInteger(r.line) || r.line < 1) return false
  if (r.endLine !== null && (typeof r.endLine !== 'number' || !Number.isInteger(r.endLine))) return false
  if (r.note !== null && typeof r.note !== 'string') return false
  if (r.out !== null && typeof r.out !== 'string') return false
  if (!Array.isArray(r.vars) || !r.vars.every(isTraceVar)) return false
  if (!Array.isArray(r.stack) || !r.stack.every(item => typeof item === 'string')) return false
  return true
}

function isLiveTraceOverride(v: unknown): v is LiveTraceOverride | null {
  if (v === null) return true
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const r = v as Record<string, unknown>
  if (typeof r.code !== 'string' || typeof r.durationMs !== 'number' || typeof r.truncated !== 'boolean') return false
  if (typeof r.stdout !== 'string') return false
  if (r.error !== null && typeof r.error !== 'string') return false
  if (r.errorLine !== null && typeof r.errorLine !== 'number') return false
  if (!Array.isArray(r.steps) || !r.steps.every(isTraceStep)) return false
  return true
}

function extractFrameFn(frame: string | undefined): string {
  if (!frame) return '<module>'
  const paren = frame.indexOf('(')
  return paren > 0 ? frame.slice(0, paren).trim() : frame.trim()
}

function isSameStackScope(prevStack: readonly string[], curStack: readonly string[]): boolean {
  if (prevStack.length === 0 && curStack.length === 0) return true
  if (prevStack.length !== curStack.length) return false
  return extractFrameFn(prevStack[prevStack.length - 1]) === extractFrameFn(curStack[curStack.length - 1])
}

export function handleCodeEditorKeyDown(
  e: React.KeyboardEvent<HTMLTextAreaElement>,
  value: string,
  onChange: (next: string) => void,
  onRun: () => void
): void {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault()
    onRun()
    return
  }
  if (e.key === 'Tab' && !e.shiftKey && !e.altKey) {
    e.preventDefault()
    const el = e.currentTarget
    const start = el.selectionStart ?? value.length
    const end = el.selectionEnd ?? value.length
    const next = `${value.slice(0, start)}    ${value.slice(end)}`
    onChange(next)
    requestAnimationFrame(() => {
      el.selectionStart = start + 4
      el.selectionEnd = start + 4
    })
  }
}

export interface CodeTraceViewProps {
  node: CodeTraceNode
  style?: CSSProperties
  initialLiveOverride?: LiveTraceOverride | null
  onCloseTrace?: () => void
}

export function CodeTraceView({
  node,
  style,
  initialLiveOverride = null,
  onCloseTrace
}: CodeTraceViewProps): React.ReactElement {
  const { interactive, onRunPython, onAsk, onReportState } = useHandlers()
  const [liveOverride, setLiveOverride] = useSharedViewState<LiveTraceOverride | null>(
    'trace-live',
    initialLiveOverride,
    isLiveTraceOverride
  )
  const [editing, setEditing] = useState(false)
  const [draftCode, setDraftCode] = useState(liveOverride?.code ?? node.code)
  const [draftStdin, setDraftStdin] = useState(liveOverride?.stdin ?? '')
  const [running, setRunning] = useState(false)
  const [speedIdx, setSpeedIdx] = useState(1)
  const codeContainerRef = useRef<HTMLDivElement | null>(null)
  const activeLineRef = useRef<HTMLDivElement | null>(null)

  const activeCode = liveOverride ? liveOverride.code : node.code
  const activeSteps = liveOverride && liveOverride.steps.length > 0 ? liveOverride.steps : node.steps
  const total = activeSteps.length
  const [rawStep, setRawStep] = useSharedViewState<number>('trace-step', 0, isStepIndex)
  const [playing, setPlaying] = useState(false)
  const stepIndex = Math.min(rawStep, Math.max(0, total - 1))
  const current = activeSteps[stepIndex]!
  const previous = stepIndex > 0 ? activeSteps[stepIndex - 1]! : null

  const lines = useMemo(() => activeCode.split('\n'), [activeCode])
  const normalizedLang = (node.language ?? 'python').trim().toLowerCase()
  const canHighlight = interactive && normalizedLang.length > 0 && detectLanguage(normalizedLang) !== 'plain'
  const canLivePython = interactive && Boolean(onRunPython) && isPythonLanguage(normalizedLang)
  const needsStdin = useMemo(() => codeUsesStdin(draftCode), [draftCode])
  const title = node.title ?? '代码执行解析'

  useEffect(() => {
    if (!editing) {
      setDraftCode(liveOverride?.code ?? node.code)
      setDraftStdin(liveOverride?.stdin ?? '')
    }
  }, [editing, liveOverride, node.code])

  // 步进时仅在内部源码容器内保持当前行可见，绝不触发外层会话滚动跳动
  useEffect(() => {
    const container = codeContainerRef.current
    const lineEl = activeLineRef.current
    if (!container || !lineEl) return
    const top = lineEl.offsetTop
    const bottom = top + lineEl.offsetHeight
    const viewTop = container.scrollTop
    const viewBottom = viewTop + container.clientHeight
    if (top < viewTop + 16) {
      container.scrollTop = Math.max(0, top - 24)
    } else if (bottom > viewBottom - 16) {
      container.scrollTop = Math.max(0, bottom - container.clientHeight + 24)
    }
  }, [stepIndex, editing])

  const visitedLines = useMemo(() => {
    const set = new Set<number>()
    for (let i = 0; i < stepIndex; i += 1) {
      const s = activeSteps[i]!
      const end = s.endLine ?? s.line
      for (let ln = s.line; ln <= end; ln += 1) set.add(ln)
    }
    return set
  }, [activeSteps, stepIndex])

  const lineToStepIndex = useMemo(() => {
    const map = new Map<number, number[]>()
    activeSteps.forEach((step, idx) => {
      const list = map.get(step.line)
      if (list) list.push(idx)
      else map.set(step.line, [idx])
    })
    return map
  }, [activeSteps])

  const canDiffWithPrevious = useMemo(
    () => previous !== null && isSameStackScope(previous.stack, current.stack),
    [previous, current.stack]
  )

  const prevVarMap = useMemo(() => {
    const map = new Map<string, string>()
    if (!previous || !canDiffWithPrevious) return map
    for (const v of previous.vars) map.set(v.name, v.value)
    return map
  }, [previous, canDiffWithPrevious])

  const stdoutSnapshot = useMemo(() => {
    const emitted: string[] = []
    for (let i = 0; i <= stepIndex; i += 1) {
      const out = activeSteps[i]!.out
      if (out !== null) emitted.push(out)
    }
    if (emitted.length === 0) return null
    const latest = emitted[emitted.length - 1]!
    if (emitted.length >= 2 && latest.startsWith(emitted[emitted.length - 2]!)) {
      return latest
    }
    return emitted.join('\n')
  }, [activeSteps, stepIndex])

  const handleRunLive = async (): Promise<void> => {
    if (!canLivePython || !onRunPython || running || !draftCode.trim()) return
    setPlaying(false)
    setRunning(true)
    try {
      const result = await onRunPython({
        code: draftCode,
        trace: true,
        maxSteps: MAX_PYTHON_TRACE_STEPS,
        ...(needsStdin && draftStdin ? { stdin: draftStdin } : {})
      })
      if (result.ok) {
        const steps = result.steps.length > 0
          ? result.steps
          : [{ line: 1, endLine: null, note: '代码执行完成（无逐行变量事件）', vars: [], stack: [], out: result.stdout || null }]
        const nextLive: LiveTraceOverride = {
          code: draftCode,
          ...(needsStdin && draftStdin ? { stdin: draftStdin } : {}),
          steps,
          stdout: result.stdout,
          durationMs: result.durationMs,
          truncated: result.truncatedSteps,
          error: null,
          errorLine: null
        }
        setLiveOverride(nextLive)
        setRawStep(0)
        setEditing(false)
        onReportState?.({
          title,
          values: [
            { label: '实跑状态', value: `成功（${steps.length} 步）` },
            ...(result.stdout.trim() ? [{ label: '标准输出', value: result.stdout.trim().slice(0, 80) }] : [])
          ]
        })
      } else {
        const nextLive: LiveTraceOverride = {
          code: draftCode,
          ...(needsStdin && draftStdin ? { stdin: draftStdin } : {}),
          steps: result.steps,
          stdout: result.stdout,
          durationMs: result.durationMs,
          truncated: false,
          error: result.error,
          errorLine: result.errorLine
        }
        setLiveOverride(nextLive)
        if (result.steps.length > 0) {
          setRawStep(result.steps.length - 1)
          setEditing(false)
        }
        onReportState?.({
          title,
          values: [
            {
              label: '实跑报错',
              value: `${result.errorLine !== null ? `第 ${result.errorLine} 行 ` : ''}${result.error}`.slice(0, 120)
            }
          ]
        })
      }
    } finally {
      setRunning(false)
    }
  }

  const handleRestoreOriginal = (): void => {
    setPlaying(false)
    setLiveOverride(null)
    setDraftCode(node.code)
    setDraftStdin('')
    setEditing(false)
    setRawStep(0)
    onReportState?.({ title, values: [] })
  }

  const handleAskLiveResult = (): void => {
    if (!interactive || !liveOverride) return
    const snippet = liveOverride.code.length > 260 ? `${liveOverride.code.slice(0, 257)}…` : liveOverride.code
    if (liveOverride.error) {
      const loc = liveOverride.errorLine !== null ? `第 ${liveOverride.errorLine} 行` : '运行时'
      onAsk({
        label: '帮看实跑报错',
        prompt: `我在「${title}」里把代码改成下面这样运行，${loc}报了 ${liveOverride.error}，为什么会这样？\n\`\`\`python\n${snippet}\n\`\`\``
      })
      return
    }
    const varsSummary = current.vars.slice(0, 5).map(v => `${v.name}=${v.value}`).join(', ')
    const outSummary = (liveOverride.stdout.trim() || stdoutSnapshot || '').slice(0, 80)
    onAsk({
      label: '追问实跑结果',
      prompt:
        `我在「${title}」里试跑了下面的代码，停在第 ${stepIndex + 1}/${total} 步（第 ${current.line} 行` +
        `${varsSummary ? `，${varsSummary}` : ''}${outSummary ? `，输出 ${outSummary}` : ''}），帮我结合这一步讲讲原因：\n\`\`\`python\n${snippet}\n\`\`\``
    })
  }

  const playIntervalMs = SPEED_OPTIONS[speedIdx]?.ms ?? 1050

  useEffect(() => {
    if (!playing || !interactive || total <= 1) return
    if (stepIndex >= total - 1) {
      setPlaying(false)
      return
    }
    const timer = setInterval(() => {
      setRawStep(prev => {
        const next = Math.min(total - 1, prev + 1)
        if (next >= total - 1) setPlaying(false)
        return next
      })
    }, playIntervalMs)
    return () => clearInterval(timer)
  }, [playing, interactive, stepIndex, total, playIntervalMs, setRawStep])

  const goTo = (next: number): void => {
    if (!interactive) return
    setPlaying(false)
    setRawStep(Math.min(total - 1, Math.max(0, next)))
  }

  const handleLineClick = (lineNo: number): void => {
    if (!interactive) return
    const candidates = lineToStepIndex.get(lineNo)
    if (!candidates || candidates.length === 0) return
    const afterCurrent = candidates.find(idx => idx > stepIndex)
    goTo(afterCurrent ?? candidates[0]!)
  }

  const togglePlay = (): void => {
    if (!interactive || total <= 1) return
    if (!playing && stepIndex >= total - 1) {
      setRawStep(0)
      setPlaying(true)
      return
    }
    setPlaying(p => !p)
  }

  const handleSectionKeyDown = (e: React.KeyboardEvent<HTMLElement>): void => {
    if (!interactive || editing || total <= 1) return
    const tag = (e.target as HTMLElement | null)?.tagName
    if (tag === 'TEXTAREA' || tag === 'INPUT') return
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      goTo(stepIndex - 1)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      goTo(stepIndex + 1)
    } else if (e.key === 'Home') {
      e.preventDefault()
      goTo(0)
    } else if (e.key === 'End') {
      e.preventDefault()
      goTo(total - 1)
    } else if (e.key === ' ' && tag !== 'BUTTON') {
      e.preventDefault()
      togglePlay()
    }
  }

  const activeEnd = current.endLine ?? current.line
  const hasStructuredLiveDiff = liveOverride !== null

  return (
    <section
      className="inline-ui__trace inline-ui__item"
      style={style}
      aria-label={title}
      onKeyDown={handleSectionKeyDown}
    >
      <header className="inline-ui__trace-head">
        <div className="inline-ui__trace-title-group">
          <h4 className="inline-ui__trace-title">{renderRichText(title)}</h4>
          {node.language !== null && <span className="inline-ui__trace-lang">{normalizedLang}</span>}
          {liveOverride && !liveOverride.error && (
            <span className="inline-ui__trace-live-badge">
              <span>CPython 实跑</span>
              <span className="inline-ui__trace-live-ms">{liveOverride.durationMs}ms</span>
              {liveOverride.truncated && <span>前 {activeSteps.length} 步</span>}
            </span>
          )}
        </div>
        <div className="inline-ui__trace-head-actions">
          <span className="inline-ui__trace-counter">
            第 {stepIndex + 1} / {total} 步
          </span>
          {canLivePython && (
            <button
              type="button"
              className="inline-ui__quiz-mode-btn"
              disabled={running}
              onClick={() => {
                setPlaying(false)
                setEditing(e => !e)
              }}
            >
              {editing ? '取消编辑' : '编辑并实跑'}
            </button>
          )}
          {total > 2 && !editing && (
            <button
              type="button"
              className="inline-ui__trace-speed-btn"
              disabled={!interactive}
              aria-label={`切换播放倍速，当前 ${SPEED_OPTIONS[speedIdx]!.label}`}
              onClick={() => setSpeedIdx(i => (i + 1) % SPEED_OPTIONS.length)}
            >
              {SPEED_OPTIONS[speedIdx]!.label}
            </button>
          )}
          {total > 1 && !editing && (
            <Button
              label={playing ? '暂停' : '自动播放'}
              variant="secondary"
              size="sm"
              isDisabled={!interactive}
              onClick={togglePlay}
            />
          )}
          {onCloseTrace && (
            <button
              type="button"
              className="inline-ui__quiz-mode-btn"
              disabled={!interactive}
              onClick={onCloseTrace}
            >
              收起追踪
            </button>
          )}
        </div>
      </header>

      {total > 1 && !editing && (
        <div className="inline-ui__trace-timeline" role="group" aria-label="执行步骤时间轴">
          {total <= 24 ? (
            <div className="inline-ui__trace-pills">
              {activeSteps.map((step, idx) => (
                <button
                  key={idx}
                  type="button"
                  disabled={!interactive}
                  title={`第 ${idx + 1} 步（第 ${step.line} 行）`}
                  className={`inline-ui__trace-pill${idx === stepIndex ? ' is-current' : idx < stepIndex ? ' is-done' : ''}`}
                  aria-current={idx === stepIndex ? 'step' : undefined}
                  aria-label={`第 ${idx + 1} 步（第 ${step.line} 行）`}
                  onClick={() => goTo(idx)}
                >
                  {idx + 1}
                </button>
              ))}
            </div>
          ) : (
            <input
              type="range"
              className="inline-ui__trace-scrubber"
              min={0}
              max={total - 1}
              step={1}
              value={stepIndex}
              disabled={!interactive}
              aria-label="拖动跳转到指定步骤"
              onChange={e => goTo(Number(e.target.value))}
            />
          )}
        </div>
      )}

      {liveOverride?.error && (
        <div className="inline-ui__trace-error" role="alert">
          <span>
            {liveOverride.errorLine !== null ? `第 ${liveOverride.errorLine} 行：` : ''}
            {liveOverride.error}
          </span>
        </div>
      )}

      <div className="inline-ui__trace-grid">
        {editing ? (
          <div className="inline-ui__trace-editor">
            <textarea
              className="inline-ui__trace-textarea"
              aria-label="编辑 Python 代码"
              value={draftCode}
              spellCheck={false}
              rows={Math.min(18, Math.max(6, draftCode.split('\n').length + 1))}
              onChange={e => setDraftCode(e.target.value)}
              onKeyDown={e => handleCodeEditorKeyDown(e, draftCode, setDraftCode, () => void handleRunLive())}
            />
            {needsStdin && (
              <label className="inline-ui__trace-stdin">
                <span className="inline-ui__trace-stdin-label">标准输入 (stdin，每行对应一次 input)</span>
                <textarea
                  className="inline-ui__trace-stdin-input"
                  rows={2}
                  spellCheck={false}
                  placeholder="按行填写传给 input() 的测试输入"
                  value={draftStdin}
                  onChange={e => setDraftStdin(e.target.value)}
                />
              </label>
            )}
            <div className="inline-ui__trace-editor-actions">
              <span className="inline-ui__trace-editor-shortcut">Tab 缩进，Ctrl+Enter 运行</span>
              {liveOverride && !onCloseTrace && (
                <Button
                  label="还原原代码"
                  variant="ghost"
                  size="sm"
                  isDisabled={running}
                  onClick={handleRestoreOriginal}
                />
              )}
              <Button
                label={running ? '沙箱运行中…' : '运行并更新追踪'}
                variant="primary"
                size="sm"
                isDisabled={running || !draftCode.trim()}
                onClick={() => void handleRunLive()}
              />
            </div>
          </div>
        ) : (
          <div
            ref={codeContainerRef}
            className="inline-ui__trace-code"
            role="region"
            aria-label="源码执行位置"
          >
            <div className="inline-ui__trace-lines">
              {lines.map((line, idx) => {
                const lineNo = idx + 1
                const isActive = lineNo >= current.line && lineNo <= activeEnd
                const isFirstActive = lineNo === current.line
                const isErrorLine = liveOverride?.errorLine === lineNo
                const isVisited = !isActive && visitedLines.has(lineNo)
                const hasStep = lineToStepIndex.has(lineNo)
                const jumpable = hasStep && interactive
                return (
                  <div
                    key={idx}
                    ref={isFirstActive ? activeLineRef : undefined}
                    role={jumpable ? 'button' : undefined}
                    tabIndex={jumpable ? 0 : undefined}
                    aria-label={jumpable ? `跳转到第 ${lineNo} 行的执行步` : undefined}
                    className={
                      `inline-ui__trace-line${isActive ? ' is-active' : ''}` +
                      `${isErrorLine ? ' is-error' : ''}` +
                      `${isVisited ? ' is-visited' : ''}` +
                      `${jumpable ? ' is-jumpable' : ''}`
                    }
                    onClick={jumpable ? () => handleLineClick(lineNo) : undefined}
                    onKeyDown={
                      jumpable
                        ? e => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              handleLineClick(lineNo)
                            }
                          }
                        : undefined
                    }
                  >
                    <span className="inline-ui__trace-gutter" aria-hidden="true">
                      <span className="inline-ui__trace-pointer">
                        {isActive ? '▶' : isVisited ? <span className="inline-ui__trace-visited-dot" /> : ''}
                      </span>
                      <span className="inline-ui__trace-lineno">{lineNo}</span>
                    </span>
                    <code className="inline-ui__trace-src">
                      {canHighlight
                        ? highlightLineCached(line, normalizedLang, highlightLine).map((token, tIdx) => (
                            <span key={tIdx} className={`diff-token diff-token--${token.type}`}>
                              {token.text}
                            </span>
                          ))
                        : (line || ' ')}
                    </code>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        <div className="inline-ui__trace-inspector">
          {current.note !== null && (
            <div className="inline-ui__trace-note" role="status">
              <div className="inline-ui__trace-section-label">
                第 {current.line}{activeEnd > current.line ? `–${activeEnd}` : ''} 行执行说明
              </div>
              <div className="inline-ui__trace-note-body">{renderRichText(current.note)}</div>
            </div>
          )}

          <div className="inline-ui__trace-panel">
            <div className="inline-ui__trace-section-label">变量状态</div>
            {current.vars.length === 0 ? (
              <div className="inline-ui__trace-empty">当前步骤无局部变量快照</div>
            ) : (
              <dl className="inline-ui__trace-vars">
                {current.vars.map((entry, idx) => {
                  const prevVal = hasStructuredLiveDiff
                    ? (entry.prevValue ?? undefined)
                    : prevVarMap.get(entry.name)
                  const isNew = hasStructuredLiveDiff
                    ? entry.isNew === true
                    : (canDiffWithPrevious && prevVal === undefined)
                  const isChanged = hasStructuredLiveDiff
                    ? (!isNew && entry.changed)
                    : (entry.changed || (canDiffWithPrevious && prevVal !== undefined && prevVal !== entry.value))
                  return (
                    <div
                      key={`${entry.name}-${idx}`}
                      className={`inline-ui__trace-var${isChanged ? ' is-changed' : isNew ? ' is-new' : ''}`}
                    >
                      <dt className="inline-ui__trace-var-name">
                        <span>{entry.name}</span>
                        {isNew && <span className="inline-ui__trace-var-tag">新增</span>}
                        {!isNew && isChanged && <span className="inline-ui__trace-var-tag">变更</span>}
                      </dt>
                      <dd className="inline-ui__trace-var-val">
                        {isChanged && prevVal !== undefined && (
                          <span className="inline-ui__trace-var-prev">{prevVal} → </span>
                        )}
                        <span>{entry.value}</span>
                      </dd>
                    </div>
                  )
                })}
              </dl>
            )}
          </div>

          {current.stack.length > 0 && (
            <div className="inline-ui__trace-panel">
              <div className="inline-ui__trace-section-label">调用栈</div>
              <ol className="inline-ui__trace-stack">
                {current.stack.map((frame, idx) => (
                  <li
                    key={idx}
                    className={`inline-ui__trace-frame${idx === current.stack.length - 1 ? ' is-top' : ''}`}
                  >
                    {frame}
                  </li>
                ))}
              </ol>
            </div>
          )}

          {stdoutSnapshot !== null && (
            <div className="inline-ui__trace-panel inline-ui__trace-out">
              <div className="inline-ui__trace-section-label">标准输出</div>
              <pre className="inline-ui__trace-out-pre">{stdoutSnapshot}</pre>
            </div>
          )}
        </div>
      </div>

      {(total > 1 || liveOverride !== null) && (
        <footer className="inline-ui__trace-foot">
          <div className="inline-ui__trace-nav">
            {total > 1 && (
              <>
                <Button
                  label="上一步"
                  variant="ghost"
                  size="sm"
                  isDisabled={!interactive || stepIndex <= 0}
                  onClick={() => goTo(stepIndex - 1)}
                />
                <Button
                  label="下一步"
                  variant="primary"
                  size="sm"
                  isDisabled={!interactive || stepIndex >= total - 1}
                  onClick={() => goTo(stepIndex + 1)}
                />
                {stepIndex > 0 && (
                  <Button
                    label="回到开头"
                    variant="ghost"
                    size="sm"
                    isDisabled={!interactive}
                    onClick={() => goTo(0)}
                  />
                )}
              </>
            )}
          </div>
          <div className="inline-ui__trace-actions">
            {liveOverride && !editing && !onCloseTrace && (
              <Button
                label="还原原代码"
                variant="ghost"
                size="sm"
                isDisabled={!interactive}
                onClick={handleRestoreOriginal}
              />
            )}
            {liveOverride && !editing && (
              <Button
                label={liveOverride.error ? '让 Nova 帮看报错' : '拿实跑结果问 Nova'}
                variant="secondary"
                size="sm"
                isDisabled={!interactive}
                onClick={handleAskLiveResult}
              />
            )}
          </div>
        </footer>
      )}
    </section>
  )
}
