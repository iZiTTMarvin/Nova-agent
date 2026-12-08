/**
 * openui 内联块：解析 → 求值 → 渲染，并持有交互变量状态。
 *
 * 变量状态的唯一写入方是 inlineUiState 模块；interactive 为 false（活动尾部）时
 * 始终用初始值渲染、控件全部禁用，不涉及任何读写——流式期间的重渲染因此不碰用户状态。
 * 由流式切到可交互时原地换用已保存的变量，不重挂、不重播入场动画。
 */
import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ErrorBoundary } from '../../components/ErrorBoundary'
import { Button } from '@astryxdesign/core/Button'
import { Dialog } from '@astryxdesign/core/Dialog'
import { IconButton } from '@astryxdesign/core/IconButton'
import { CloseIcon, ExpandIcon } from '../../components/Icons'
import { useVisualizationMessageSubmitter } from '../visualization/VisualizationMessageContext'
import { formatVisualizationEventMessage, formatVisualizationRepairMessage } from '../visualization/visualizationMessages'
import {
  adoptInlineUiVars,
  initialInlineUiVars,
  parseInlineUiWithDiagnostics,
  renderInlineUi,
  runInlineUiActions,
  type InlineUiAsk,
  type InlineUiNode,
  type InlineUiParseError,
  type InlineUiPrimitive,
  type InlineUiVars
} from '../../../shared/inline-ui/inlineUiLanguage'
import {
  clearInlineUiState,
  clearInlineUiViewState,
  inlineUiStateKey,
  readInlineUiState,
  readInlineUiViewState,
  writeInlineUiState,
  writeInlineUiViewState
} from './inlineUiState'
import { recordInterfaceState } from '../../lib/interfaceStateOutbox'
import { summarizeInlineUiChanges } from './inlineUiChangeSummary'
import { InlineUiTree } from './InlineUiComponents'
import type { InlineUiHandlers } from './inlineUiViewState'
import { recordInlineUiFailure, recordInlineUiShown } from './inlineUiDiagnostics'
import { useInlineUiHost, type InlineUiScopeValue } from './InlineUiScope'
import { LEARNING_MAX_TEXT_LENGTH } from '../../../shared/learning/limits'
import type { PythonRunRequest, PythonRunResult } from '../../../shared/learning/pythonSandbox'
import './InlineUiBlock.css'

export interface InlineUiBlockProps {
  scope: InlineUiScopeValue
  code: string
  interactive: boolean
  fallback: ReactNode
}

const ASK_NOTICE_MS = 2400
const ASK_MIN_INTERVAL_MS = 1000
const EMPTY_VARS: InlineUiVars = Object.freeze({})
const EMPTY_VIEW_STATE: Readonly<Record<string, unknown>> = Object.freeze({})

/**
 * 入场动画只播一次：流式尾部出现过的文本块、已经完整挂载过的组件，
 * 之后的重挂（封口、回合结束、滚动回来）都直接显示终态。
 */
const streamedBlocks = new Set<string>()
const settledWidgets = new Set<string>()
const MAX_TRACKED = 500

function remember(set: Set<string>, key: string): void {
  set.add(key)
  if (set.size > MAX_TRACKED) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

function inlineUiFailure(code: string, errors?: readonly InlineUiParseError[]): { line: number; reason: string } {
  if (errors && errors.length > 0) {
    const rootError = errors.find(err => err.statementName === 'root') ?? errors[0]!
    return { line: rootError.line, reason: rootError.reason }
  }
  const lines = code.split('\n')
  const rootLine = lines.findIndex(line => /^\s*root\s*=/.test(line))
  const line = Math.max(0, rootLine) + 1
  if (code.length > 24_000) return { line, reason: '脚本超过长度上限' }
  return {
    line,
    reason: '组件语法或引用无效，无法生成可展示的内容'
  }
}

const InlineUiFailure: React.FC<{ code: string; errors?: readonly InlineUiParseError[] }> = ({ code, errors }) => {
  const [status, setStatus] = useState<'idle' | 'pending' | 'sent' | 'queued' | 'unknown'>('idle')
  const repairLocked = useRef(false)
  const [notice, setNotice] = useState<string | null>(null)
  const submitter = useVisualizationMessageSubmitter()
  const failure = inlineUiFailure(code, errors)
  const requestRepair = (): void => {
    if (repairLocked.current) return
    repairLocked.current = true
    setStatus('pending')
    setNotice(null)
    const prefix = `${formatVisualizationRepairMessage('学习小组件', [
      `第 ${failure.line} 行：${failure.reason}`
    ])}\n\n出错脚本：\n\`\`\`text\n`
    const suffix = '\n```'
    const available = LEARNING_MAX_TEXT_LENGTH - prefix.length - suffix.length
    const source = code.length > available ? `${code.slice(0, available - 2)}\n…` : code
    const message = `${prefix}${source}${suffix}`
    void submitter(message, 'repair').then(result => {
      if (result.status === 'blocked') {
        repairLocked.current = false
        setStatus('idle')
        setNotice(result.notice)
      } else {
        setStatus(result.status)
        if (result.status === 'unknown') setNotice(result.notice)
      }
    }, () => {
      setStatus('unknown')
      setNotice('结果未知，请查看对话')
    })
  }
  const label = {
    idle: '让 Nova 重画', pending: '正在请求重画', sent: '已请求重画',
    queued: '重画已排队', unknown: '重画结果未知'
  }[status]
  return (
    <div className="inline-ui inline-ui--failed" role="alert">
      <div className="inline-ui__failure-line">
        <span>这个交互组件没画出来（第 {failure.line} 行：{failure.reason}）</span>
        <Button
          label={label}
          variant="secondary"
          size="sm"
          isDisabled={status !== 'idle'}
          onClick={requestRepair}
        />
      </div>
      {notice && <p className="inline-ui__notice" role="status">{notice}</p>}
      <details className="inline-ui__failure-source">
        <summary>查看原始脚本</summary>
        <pre>{code}</pre>
      </details>
    </div>
  )
}

const EXPANDABLE_NODE_TYPES = new Set<string>([
  'diagram',
  'architecture',
  'walkthrough',
  'flow',
  'chart',
  'pie',
  'plot',
  'table',
  'compare',
  'compare-media',
  'tabs',
  'quiz',
  'svg',
  'codetrace'
])

function isExpandableTree(node: InlineUiNode): boolean {
  if (EXPANDABLE_NODE_TYPES.has(node.type)) return true
  if ('children' in node && Array.isArray(node.children)) {
    return node.children.some(isExpandableTree)
  }
  return false
}

/** 求值异常也进入同一个修复出口；流式中的半截脚本仍只显示占位。 */
export const InlineUiBlock: React.FC<InlineUiBlockProps> = props => (
  <ErrorBoundary
    fallback={props.interactive ? <InlineUiFailure code={props.code} /> : props.fallback}
    resetKey={props.code}
  >
    <InlineUiBlockInner {...props} />
  </ErrorBoundary>
)

const InlineUiBlockInner: React.FC<InlineUiBlockProps> = ({ scope, code, interactive }) => {
  const [expanded, setExpanded] = useState(false)
  const deferredCode = useDeferredValue(code)
  const effectiveCode = interactive ? code : deferredCode
  const parseResult = useMemo(() => parseInlineUiWithDiagnostics(effectiveCode), [effectiveCode])
  const program = parseResult.program
  const stateKey = inlineUiStateKey(scope.blockKey, code)
  const [local, setLocal] = useState<{ key: string; vars: InlineUiVars } | null>(null)
  const [localViewState, setLocalViewState] = useState<{
    key: string
    state: Readonly<Record<string, unknown>>
  } | null>(null)
  const viewState = useMemo<Readonly<Record<string, unknown>>>(() => {
    if (!interactive) return EMPTY_VIEW_STATE
    if (localViewState?.key === stateKey) return localViewState.state
    return readInlineUiViewState(stateKey) ?? EMPTY_VIEW_STATE
  }, [interactive, stateKey, localViewState])
  const viewStateRef = useRef(viewState)
  viewStateRef.current = viewState
  const [animate] = useState(() => {
    if (!interactive) return true
    return !streamedBlocks.has(scope.blockKey) && !settledWidgets.has(stateKey)
  })
  const [notice, setNotice] = useState<string | null>(null)
  const lastAskAtRef = useRef(0)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const submitter = useVisualizationMessageSubmitter()
  const isLearningHost = useInlineUiHost()
  const loadSourceSlice = useCallback(async (fileRef: string) => {
    if (typeof window === 'undefined' || !window.api?.invoke) {
      return { ok: false as const, reason: 'unavailable' as const, message: '当前环境不支持读取源码' }
    }
    return window.api.invoke('learning:get-workspace-slice', {
      sessionId: scope.sessionId,
      fileRef
    })
  }, [scope.sessionId])

  const runPython = useCallback(async (req: PythonRunRequest): Promise<PythonRunResult> => {
    if (typeof window === 'undefined' || !window.api?.invoke) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        error: '当前环境不支持运行离线 Python 沙箱',
        errorLine: null,
        steps: [],
        durationMs: 0
      }
    }
    return window.api.invoke('learning:run-python', {
      sessionId: scope.sessionId,
      code: req.code,
      trace: req.trace,
      maxSteps: req.maxSteps,
      ...(req.stdin !== undefined ? { stdin: req.stdin } : {})
    })
  }, [scope.sessionId])

  const vars = useMemo<InlineUiVars>(() => {
    if (!program) return EMPTY_VARS
    if (!interactive) return initialInlineUiVars(program)
    if (local?.key === stateKey) return local.vars
    return adoptInlineUiVars(program, readInlineUiState(stateKey))
  }, [program, interactive, stateKey, local])

  const tree = useMemo(() => (program ? renderInlineUi(program, vars) : null), [program, vars])

  useEffect(() => {
    if (!interactive) {
      remember(streamedBlocks, scope.blockKey)
    } else if (tree) {
      remember(settledWidgets, stateKey)
      recordInlineUiShown(scope.blockKey, tree)
    } else {
      recordInlineUiFailure(scope.blockKey, code)
    }
  }, [interactive, scope.blockKey, stateKey, tree, code])

  useEffect(() => () => {
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current)
  }, [])

  // 流式中 root 还没写出来时给占位；完成后仍无效则提供修复出口。
  if (!program || !tree) {
    return interactive ? <InlineUiFailure code={code} errors={parseResult.errors} /> : (
      <div className="inline-ui inline-ui--pending" role="status" aria-live="polite">
        <span className="inline-ui__pending-bar" aria-hidden="true" />
        <span className="inline-ui__pending-text">正在生成交互组件…</span>
      </div>
    )
  }

  const commit = (next: InlineUiVars): void => {
    setLocal({ key: stateKey, vars: next })
    const initial = initialInlineUiVars(program)
    const pristine = Object.keys(initial).every(name => initial[name] === next[name])
    if (pristine) clearInlineUiState(stateKey)
    else writeInlineUiState(stateKey, { ...next })
    recordInterfaceState(scope.sessionId, stateKey, summarizeInlineUiChanges(program, renderInlineUi(program, next), next))
  }

  const showNotice = (text: string): void => {
    setNotice(text)
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null
      setNotice(null)
    }, ASK_NOTICE_MS)
  }

  // 同一块两次追问至少间隔 1 秒；blocked 只显示提示，不碰草稿
  const ask = ({ label, prompt }: InlineUiAsk): void => {
    const now = Date.now()
    if (now - lastAskAtRef.current < ASK_MIN_INTERVAL_MS) return
    lastAskAtRef.current = now
    void submitter(formatVisualizationEventMessage(label, 'explore', { prompt }), 'event').then(result => {
      if (result.status === 'blocked' || result.status === 'unknown') showNotice(result.notice)
    })
  }

  const handlers: InlineUiHandlers = {
    interactive,
    onSetVar: (variable: string, value: InlineUiPrimitive) => {
      if (!interactive || vars[variable] === value) return
      commit({ ...vars, [variable]: value })
    },
    onButton: (button: Extract<InlineUiNode, { type: 'button' }>) => {
      if (!interactive || button.actions.length === 0) return
      const outcome = runInlineUiActions(button.actions, program, vars)
      if (!outcome) return
      if (outcome.vars !== vars) commit(outcome.vars)
      if (outcome.ask) ask(outcome.ask)
    },
    onAsk: (request: InlineUiAsk) => {
      if (interactive) ask(request)
    },
    ...(isLearningHost ? { onLoadSourceSlice: loadSourceSlice, onRunPython: runPython } : {}),
    onReportState: widget => {
      if (!interactive) return
      recordInterfaceState(scope.sessionId, `${stateKey}:view`, widget)
    },
    readViewState: key => (interactive ? viewStateRef.current[key] : undefined),
    writeViewState: (key, value) => {
      if (!interactive) return
      const current = viewStateRef.current
      if (Object.is(current[key], value)) return
      const next = { ...current }
      if (value === undefined) delete next[key]
      else next[key] = value
      viewStateRef.current = next
      setLocalViewState({ key: stateKey, state: next })
      if (Object.keys(next).length === 0) clearInlineUiViewState(stateKey)
      else writeInlineUiViewState(stateKey, next)
    }
  }

  const expandable = interactive && isExpandableTree(tree)

  return (
    <div className={`inline-ui${animate ? ' inline-ui--animate' : ''}`} data-interactive={interactive ? 'true' : 'false'}>
      {notice !== null && (
        <div className="inline-ui__notice" role="status">
          {notice}
        </div>
      )}
      {expandable && (
        <div className="inline-ui__toolbar">
          <IconButton
            label="放大查看"
            icon={<ExpandIcon size={14} />}
            variant="ghost"
            size="sm"
            className="inline-ui__expand-btn"
            onClick={() => setExpanded(true)}
          />
        </div>
      )}
      <InlineUiTree node={tree} handlers={handlers} />
      {expandable && expanded && (
        <Dialog
          isOpen
          onOpenChange={open => {
            if (!open) setExpanded(false)
          }}
          purpose="info"
          padding={0}
          width="min(960px, 92vw)"
          maxHeight="88vh"
          className="glass-dialog inline-ui__modal"
          aria-label="放大查看交互组件"
        >
          <header className="inline-ui__modal-header">
            <span className="inline-ui__modal-title">交互画布</span>
            <IconButton
              label="关闭"
              icon={<CloseIcon size={16} />}
              variant="ghost"
              size="sm"
              onClick={() => setExpanded(false)}
            />
          </header>
          <div className="inline-ui__modal-body">
            <div className="inline-ui inline-ui--modal-content" data-interactive={interactive ? 'true' : 'false'}>
              <InlineUiTree node={tree} handlers={handlers} />
            </div>
          </div>
        </Dialog>
      )}
    </div>
  )
}
