/**
 * openui 内联代码块：复用 Diff/Markdown 同套语法高亮与复制反馈，
 * 供 Code 组件与 Quiz 题干代码段共用；学习模式下的 Python 代码块支持离线沙箱一键运行、
 * 在线改代码试跑与一键展开逐行变量追踪。
 */
import React, { useMemo, useState, type CSSProperties } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { IconButton } from '@astryxdesign/core/IconButton'
import { CheckIcon, CopyIcon } from '../../components/Icons'
import { useCopyFeedback } from '../../hooks/useCopyFeedback'
import { highlightLineCached } from '../../lib/highlightCache'
import { detectLanguage, highlightLine } from '../diff/syntaxHighlight'
import {
  codeUsesStdin,
  isPythonLanguage,
  MAX_PYTHON_TRACE_STEPS,
  type PythonRunResult
} from '../../../shared/learning/pythonSandbox'
import {
  CodeTraceView,
  handleCodeEditorKeyDown,
  type CodeTraceNode,
  type LiveTraceOverride
} from './inlineUiCodeTrace'
import { useHandlers, useSharedViewState } from './inlineUiViewState'

export interface InlineUiCodeBlockProps {
  code: string
  language: string | null
  compact?: boolean
  runnable?: boolean
  style?: CSSProperties
}

interface PersistedCodeRunState {
  readonly code: string
  readonly mode: 'code' | 'trace'
  readonly output: {
    readonly ok: boolean
    readonly stdout: string
    readonly stderr: string
    readonly error: string | null
    readonly errorLine: number | null
    readonly durationMs: number
  } | null
}

function isPersistedCodeRunState(v: unknown): v is PersistedCodeRunState | null {
  if (v === null) return true
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const r = v as Record<string, unknown>
  if (typeof r.code !== 'string') return false
  if (r.mode !== 'code' && r.mode !== 'trace') return false
  if (r.output !== null) {
    if (!r.output || typeof r.output !== 'object') return false
    const o = r.output as Record<string, unknown>
    if (typeof o.ok !== 'boolean' || typeof o.stdout !== 'string' || typeof o.stderr !== 'string') return false
    if (typeof o.durationMs !== 'number') return false
  }
  return true
}

export function InlineUiCodeBlock({
  code,
  language,
  compact = false,
  runnable,
  style
}: InlineUiCodeBlockProps): React.ReactElement {
  const { interactive, onRunPython } = useHandlers()
  const { copied, isDecaying, copy } = useCopyFeedback()
  const [persisted, setPersisted] = useSharedViewState<PersistedCodeRunState | null>(
    'code-run',
    null,
    isPersistedCodeRunState
  )
  const [editing, setEditing] = useState(false)
  const [draftCode, setDraftCode] = useState(persisted?.code ?? code)
  const [draftStdin, setDraftStdin] = useState('')
  const [running, setRunning] = useState(false)
  const [traceOverride, setTraceOverride] = useState<LiveTraceOverride | null>(null)

  const activeCode = persisted?.code ?? code
  const isModified = activeCode !== code
  const normalizedLang = language ? language.trim().toLowerCase() : ''
  const canHighlight = interactive && normalizedLang.length > 0 && detectLanguage(normalizedLang) !== 'plain'
  const allowRun = runnable ?? !compact
  const canRunPython = allowRun && interactive && Boolean(onRunPython) && isPythonLanguage(normalizedLang)
  const lines = useMemo(() => activeCode.split('\n'), [activeCode])
  const needsStdin = useMemo(() => codeUsesStdin(editing ? draftCode : activeCode), [editing, draftCode, activeCode])

  const executePython = async (targetCode: string, wantTrace: boolean): Promise<void> => {
    if (!canRunPython || !onRunPython || running || !targetCode.trim()) return
    setRunning(true)
    try {
      const req = {
        code: targetCode,
        trace: wantTrace,
        maxSteps: wantTrace ? MAX_PYTHON_TRACE_STEPS : undefined,
        ...(codeUsesStdin(targetCode) && draftStdin ? { stdin: draftStdin } : {})
      }
      const result: PythonRunResult = await onRunPython(req)
      if (wantTrace) {
        const steps = result.steps.length > 0
          ? result.steps
          : [{ line: 1, endLine: null, note: result.ok ? '执行完成' : result.error, vars: [], stack: [], out: result.stdout || null }]
        setTraceOverride({
          code: targetCode,
          ...(req.stdin ? { stdin: req.stdin } : {}),
          steps,
          stdout: result.stdout,
          durationMs: result.durationMs,
          truncated: result.ok ? result.truncatedSteps : false,
          error: result.ok ? null : result.error,
          errorLine: result.ok ? null : result.errorLine
        })
        setPersisted({
          code: targetCode,
          mode: 'trace',
          output: null
        })
        setEditing(false)
        return
      }

      setPersisted({
        code: targetCode,
        mode: 'code',
        output: result.ok
          ? {
              ok: true,
              stdout: result.stdout,
              stderr: result.stderr,
              error: null,
              errorLine: null,
              durationMs: result.durationMs
            }
          : {
              ok: false,
              stdout: result.stdout,
              stderr: result.stderr,
              error: result.error,
              errorLine: result.errorLine,
              durationMs: result.durationMs
            }
      })
      setEditing(false)
    } catch {
      setPersisted({
        code: targetCode,
        mode: 'code',
        output: {
          ok: false,
          stdout: '',
          stderr: '',
          error: 'Python 沙箱调用失败',
          errorLine: null,
          durationMs: 0
        }
      })
    } finally {
      setRunning(false)
    }
  }

  if (canRunPython && persisted?.mode === 'trace') {
    const fallbackSteps = traceOverride?.steps ?? [
      { line: 1, endLine: null, note: '点击编辑并实跑可重新追踪', vars: [], stack: [], out: null }
    ]
    const syntheticNode: CodeTraceNode = {
      type: 'codetrace',
      title: 'Python 逐行追踪',
      code: activeCode,
      language: normalizedLang || 'python',
      steps: [...fallbackSteps]
    }
    return (
      <CodeTraceView
        node={syntheticNode}
        style={style}
        initialLiveOverride={traceOverride}
        onCloseTrace={() => setPersisted({ code: activeCode, mode: 'code', output: persisted.output })}
      />
    )
  }

  const copyButton = (
    <IconButton
      label={copied ? '已复制' : '复制代码'}
      icon={
        copied ? (
          <span className={isDecaying ? 'copy-feedback-icon copy-feedback-icon--decaying' : 'copy-feedback-icon'}>
            <CheckIcon size={12} />
          </span>
        ) : (
          <CopyIcon size={12} />
        )
      }
      variant="ghost"
      size="sm"
      isDisabled={!interactive}
      className={normalizedLang ? 'inline-ui__code-copy' : 'inline-ui__code-copy inline-ui__code-copy--floating'}
      onClick={() => copy(editing ? draftCode : activeCode)}
      tooltip="复制代码"
    />
  )

  const runOutput = persisted?.output ?? null

  return (
    <div
      className={`inline-ui__code${compact ? ' inline-ui__code--compact' : ''} inline-ui__item`}
      style={style}
    >
      {normalizedLang ? (
        <div className="inline-ui__code-header">
          <div className="inline-ui__code-title-wrap">
            <span className="inline-ui__code-lang">{normalizedLang}</span>
            {isModified && <span className="inline-ui__code-modified">已修改</span>}
          </div>
          <div className="inline-ui__code-actions">
            {canRunPython && !compact && (
              <button
                type="button"
                className="inline-ui__code-run-btn inline-ui__code-run-btn--ghost"
                disabled={running}
                onClick={() => {
                  if (!editing) setDraftCode(activeCode)
                  setEditing(v => !v)
                }}
              >
                {editing ? '取消' : '改代码'}
              </button>
            )}
            {canRunPython && isModified && !editing && (
              <button
                type="button"
                className="inline-ui__code-run-btn inline-ui__code-run-btn--ghost"
                disabled={running}
                onClick={() => {
                  setDraftCode(code)
                  setPersisted(null)
                }}
              >
                还原
              </button>
            )}
            {canRunPython && !compact && (
              <button
                type="button"
                className="inline-ui__code-run-btn inline-ui__code-run-btn--ghost"
                disabled={running}
                onClick={() => void executePython(editing ? draftCode : activeCode, true)}
              >
                逐行追踪
              </button>
            )}
            {canRunPython && (
              <button
                type="button"
                className="inline-ui__code-run-btn"
                disabled={running}
                onClick={() => void executePython(editing ? draftCode : activeCode, false)}
              >
                {running ? '运行中…' : '运行'}
              </button>
            )}
            {copyButton}
          </div>
        </div>
      ) : (
        copyButton
      )}

      {editing ? (
        <div className="inline-ui__code-editor-wrap">
          <textarea
            className="inline-ui__trace-textarea"
            aria-label="编辑 Python 代码试跑"
            value={draftCode}
            spellCheck={false}
            rows={Math.min(16, Math.max(4, draftCode.split('\n').length + 1))}
            onChange={e => setDraftCode(e.target.value)}
            onKeyDown={e => handleCodeEditorKeyDown(e, draftCode, setDraftCode, () => void executePython(draftCode, false))}
          />
          {needsStdin && (
            <label className="inline-ui__trace-stdin">
              <span className="inline-ui__trace-stdin-label">标准输入 (stdin)</span>
              <textarea
                className="inline-ui__trace-stdin-input"
                rows={2}
                spellCheck={false}
                placeholder="每行对应一次 input()"
                value={draftStdin}
                onChange={e => setDraftStdin(e.target.value)}
              />
            </label>
          )}
          <div className="inline-ui__trace-editor-actions">
            <span className="inline-ui__trace-editor-shortcut">Tab 缩进，Ctrl+Enter 运行</span>
            <Button
              label={running ? '运行中…' : '运行代码'}
              variant="primary"
              size="sm"
              isDisabled={running || !draftCode.trim()}
              onClick={() => void executePython(draftCode, false)}
            />
          </div>
        </div>
      ) : (
        <pre>
          <code>
            {lines.map((line, idx) => (
              <React.Fragment key={idx}>
                {idx > 0 && '\n'}
                {canHighlight
                  ? highlightLineCached(line, normalizedLang, highlightLine).map((token, tIdx) => (
                      <span key={tIdx} className={`diff-token diff-token--${token.type}`}>
                        {token.text}
                      </span>
                    ))
                  : line}
              </React.Fragment>
            ))}
          </code>
        </pre>
      )}

      {runOutput !== null && (
        <div
          className={`inline-ui__code-output${runOutput.ok ? '' : ' inline-ui__code-output--error'}`}
          role="status"
        >
          <div className="inline-ui__code-output-head">
            <div className="inline-ui__code-output-status">
              <span>{runOutput.ok ? '离线 Python 输出' : '执行出错'}</span>
              {runOutput.ok && <span className="inline-ui__code-output-ms">{runOutput.durationMs}ms</span>}
            </div>
            <button
              type="button"
              className="inline-ui__code-output-clear"
              onClick={() => setPersisted(isModified ? { code: activeCode, mode: 'code', output: null } : null)}
            >
              收起
            </button>
          </div>
          {runOutput.stdout && <pre className="inline-ui__code-output-pre">{runOutput.stdout}</pre>}
          {runOutput.stderr && (
            <pre className="inline-ui__code-output-pre inline-ui__code-output-pre--err">{runOutput.stderr}</pre>
          )}
          {!runOutput.ok && runOutput.error && (
            <div className="inline-ui__code-output-err">
              {runOutput.errorLine !== null ? `第 ${runOutput.errorLine} 行：` : ''}
              {runOutput.error}
            </div>
          )}
          {runOutput.ok && !runOutput.stdout && !runOutput.stderr && (
            <div className="inline-ui__code-output-empty">（无标准输出）</div>
          )}
        </div>
      )}
    </div>
  )
}
