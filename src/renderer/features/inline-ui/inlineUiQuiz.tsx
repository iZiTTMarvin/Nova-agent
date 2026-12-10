/**
 * Quiz 复合教学组件：支持单选、多选（区分选对/漏选/误选）、代码看输出与沙箱验证、
 * 键盘快捷键刷题、错题单独重练、单题追问与全卷错题一键追问。
 * 状态通过 useSharedViewState 写入 inlineUiState 持久化，虚拟列表卸载或弹窗切换均不丢失。
 */
import React, { useMemo, type CSSProperties } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { CheckIcon, CloseIcon } from '../../components/Icons'
import type { InlineUiNode, InlineUiQuizQuestion } from '../../../shared/inline-ui/inlineUiLanguage'
import type { InterfaceStateWidget } from '../../../shared/visualization/interfaceState'
import { InlineUiCodeBlock } from './inlineUiCode'
import { renderRichText } from './inlineUiRichText'
import { useHandlers, useSharedViewState } from './inlineUiViewState'

type QuizNode = Extract<InlineUiNode, { type: 'quiz' }>

interface QuizPersistedState {
  readonly viewMode: 'paged' | 'list'
  readonly current: number
  readonly selected: Readonly<Record<string, readonly number[]>>
  readonly submitted: Readonly<Record<string, true>>
  readonly hints: Readonly<Record<string, true>>
}

const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const
const MAX_ASK_CHARS = 480

function optionLetter(index: number): string {
  return OPTION_LETTERS[index] ?? String(index + 1)
}

function isNumberArray(value: unknown): value is readonly number[] {
  return Array.isArray(value) && value.every(item => typeof item === 'number' && Number.isInteger(item) && item >= 0)
}

function isQuizState(value: unknown): value is QuizPersistedState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.viewMode !== 'paged' && record.viewMode !== 'list') return false
  if (typeof record.current !== 'number' || !Number.isInteger(record.current) || record.current < 0) return false
  if (!record.selected || typeof record.selected !== 'object' || Array.isArray(record.selected)) return false
  if (!record.submitted || typeof record.submitted !== 'object' || Array.isArray(record.submitted)) return false
  if (!record.hints || typeof record.hints !== 'object' || Array.isArray(record.hints)) return false
  for (const val of Object.values(record.selected as Record<string, unknown>)) {
    if (!isNumberArray(val)) return false
  }
  return true
}

function isQuestionCorrect(question: InlineUiQuizQuestion, chosen: readonly number[]): boolean {
  if (chosen.length !== question.answers.length) return false
  const sorted = [...chosen].sort((a, b) => a - b)
  return sorted.every((idx, pos) => idx === question.answers[pos])
}

function formatAnswerLetters(indices: readonly number[]): string {
  return indices.map(optionLetter).join('、')
}

function summarizeQuizProgress(
  title: string,
  items: readonly InlineUiQuizQuestion[],
  state: QuizPersistedState
): InterfaceStateWidget {
  let submittedCount = 0
  let correctCount = 0
  const wrongNums: number[] = []
  items.forEach((item, index) => {
    const key = String(index)
    if (!state.submitted[key]) return
    submittedCount += 1
    const chosen = state.selected[key] ?? []
    if (isQuestionCorrect(item, chosen)) correctCount += 1
    else wrongNums.push(index + 1)
  })
  if (submittedCount === 0) {
    return { title, values: [] }
  }
  const values = [
    { label: '作答进度', value: `${submittedCount}/${items.length}` },
    { label: '答对', value: `${correctCount}/${submittedCount}` }
  ]
  if (wrongNums.length > 0) {
    values.push({ label: '错题', value: `第 ${wrongNums.join('、')} 题` })
  }
  return { title, values }
}

function buildWrongQuestionsPrompt(
  title: string,
  items: readonly InlineUiQuizQuestion[],
  state: QuizPersistedState
): string {
  const lines: string[] = [`请帮我讲一下「${title}」里答错的题：`]
  items.forEach((item, index) => {
    const key = String(index)
    if (!state.submitted[key]) return
    const chosen = state.selected[key] ?? []
    if (isQuestionCorrect(item, chosen)) return
    const stem = item.question.length > 42 ? `${item.question.slice(0, 40)}…` : item.question
    const picked = chosen.length > 0 ? formatAnswerLetters(chosen) : '未选'
    const expected = formatAnswerLetters(item.answers)
    lines.push(`第 ${index + 1} 题（${stem}）：我选了 ${picked}，正确答案是 ${expected}`)
  })
  const full = lines.join('\n')
  return full.length > MAX_ASK_CHARS ? `${full.slice(0, MAX_ASK_CHARS - 1)}…` : full
}

function buildSingleQuestionPrompt(
  title: string,
  qIdx: number,
  item: InlineUiQuizQuestion,
  chosen: readonly number[]
): string {
  const picked = chosen.length > 0 ? formatAnswerLetters(chosen) : '未选'
  const expected = formatAnswerLetters(item.answers)
  const correct = isQuestionCorrect(item, chosen)
  const opts = item.options.map((opt, idx) => `${optionLetter(idx)}. ${opt}`).join(' / ')
  const status = correct
    ? `我选了 ${picked}（答对了，但想把其余干扰项也彻底弄懂）`
    : `我选了 ${picked}，正确答案是 ${expected}`
  const raw = `请结合「${title}」第 ${qIdx + 1} 题帮我深入讲讲：${item.question}（选项：${opts}；${status}）`
  return raw.length > MAX_ASK_CHARS ? `${raw.slice(0, MAX_ASK_CHARS - 1)}…` : raw
}

export function QuizView({ node, style }: { node: QuizNode; style?: CSSProperties }): React.ReactElement {
  const { interactive, onAsk, onReportState } = useHandlers()
  const initial = useMemo<QuizPersistedState>(
    () => ({
      viewMode: node.mode,
      current: 0,
      selected: {},
      submitted: {},
      hints: {}
    }),
    [node.mode]
  )
  const [state, setState] = useSharedViewState<QuizPersistedState>('quiz', initial, isQuizState)
  const total = node.items.length
  const title = node.title ?? '互动自测'
  const currentIndex = Math.min(state.current, Math.max(0, total - 1))

  const stats = useMemo(() => {
    let submittedCount = 0
    let correctCount = 0
    const wrongIndices: number[] = []
    node.items.forEach((item, idx) => {
      const key = String(idx)
      if (!state.submitted[key]) return
      submittedCount += 1
      const chosen = state.selected[key] ?? []
      if (isQuestionCorrect(item, chosen)) correctCount += 1
      else wrongIndices.push(idx)
    })
    return { submittedCount, correctCount, wrongIndices }
  }, [node.items, state.selected, state.submitted])

  const commitState = (next: QuizPersistedState, reportProgress = false): void => {
    setState(next)
    if (reportProgress) {
      onReportState?.(summarizeQuizProgress(title, node.items, next))
    }
  }

  const handleOptionClick = (qIdx: number, optIdx: number): void => {
    if (!interactive) return
    const item = node.items[qIdx]
    const key = String(qIdx)
    if (!item || optIdx < 0 || optIdx >= item.options.length || state.submitted[key]) return

    if (!item.multi) {
      const next: QuizPersistedState = {
        ...state,
        selected: { ...state.selected, [key]: [optIdx] },
        submitted: { ...state.submitted, [key]: true }
      }
      commitState(next, true)
      return
    }

    const prev = state.selected[key] ?? []
    const exists = prev.includes(optIdx)
    const updated = exists ? prev.filter(i => i !== optIdx) : [...prev, optIdx].sort((a, b) => a - b)
    commitState({
      ...state,
      selected: { ...state.selected, [key]: updated }
    })
  }

  const handleSubmitMulti = (qIdx: number): void => {
    if (!interactive) return
    const key = String(qIdx)
    const chosen = state.selected[key] ?? []
    if (state.submitted[key] || chosen.length === 0) return
    const next: QuizPersistedState = {
      ...state,
      submitted: { ...state.submitted, [key]: true }
    }
    commitState(next, true)
  }

  const handleToggleHint = (qIdx: number): void => {
    if (!interactive) return
    const key = String(qIdx)
    const nextHints = { ...state.hints }
    if (nextHints[key]) delete nextHints[key]
    else nextHints[key] = true
    commitState({ ...state, hints: nextHints })
  }

  const handleReset = (): void => {
    if (!interactive) return
    const next: QuizPersistedState = {
      viewMode: state.viewMode,
      current: 0,
      selected: {},
      submitted: {},
      hints: {}
    }
    commitState(next, true)
  }

  const handleRetryWrong = (): void => {
    if (!interactive || stats.wrongIndices.length === 0) return
    const nextSelected: Record<string, readonly number[]> = { ...state.selected }
    const nextSubmitted: Record<string, true> = { ...state.submitted }
    const nextHints: Record<string, true> = { ...state.hints }
    for (const idx of stats.wrongIndices) {
      const key = String(idx)
      delete nextSelected[key]
      delete nextSubmitted[key]
      delete nextHints[key]
    }
    const next: QuizPersistedState = {
      viewMode: state.viewMode,
      current: stats.wrongIndices[0]!,
      selected: nextSelected,
      submitted: nextSubmitted,
      hints: nextHints
    }
    commitState(next, true)
  }

  const handleAskWrong = (): void => {
    if (!interactive || stats.wrongIndices.length === 0) return
    onAsk({
      label: `讲错题（${stats.wrongIndices.length}题）`,
      prompt: buildWrongQuestionsPrompt(title, node.items, state)
    })
  }

  const handleAskSingle = (qIdx: number): void => {
    if (!interactive) return
    const item = node.items[qIdx]
    if (!item) return
    const chosen = state.selected[String(qIdx)] ?? []
    onAsk({
      label: `讲第 ${qIdx + 1} 题`,
      prompt: buildSingleQuestionPrompt(title, qIdx, item, chosen)
    })
  }

  const handleSectionKeyDown = (e: React.KeyboardEvent<HTMLElement>): void => {
    if (!interactive || e.ctrlKey || e.metaKey || e.altKey) return
    const tag = (e.target as HTMLElement | null)?.tagName
    if (tag === 'TEXTAREA' || tag === 'INPUT') return

    const canTargetSingleQuestion = state.viewMode === 'paged' || total === 1
    if (canTargetSingleQuestion) {
      const activeIdx = state.viewMode === 'paged' ? currentIndex : 0
      const item = node.items[activeIdx]
      if (item) {
        if (/^[1-8]$/.test(e.key)) {
          const optIdx = Number(e.key) - 1
          if (optIdx < item.options.length && !state.submitted[String(activeIdx)]) {
            e.preventDefault()
            handleOptionClick(activeIdx, optIdx)
            return
          }
        }
        if (/^[a-hA-H]$/.test(e.key)) {
          const optIdx = e.key.toUpperCase().charCodeAt(0) - 65
          if (optIdx < item.options.length && !state.submitted[String(activeIdx)]) {
            e.preventDefault()
            handleOptionClick(activeIdx, optIdx)
            return
          }
        }
      }
    }

    if (state.viewMode === 'paged' && total > 1) {
      if (e.key === 'ArrowLeft' && currentIndex > 0) {
        e.preventDefault()
        commitState({ ...state, current: currentIndex - 1 })
      } else if (e.key === 'ArrowRight' && currentIndex < total - 1) {
        e.preventDefault()
        commitState({ ...state, current: currentIndex + 1 })
      }
    }
  }

  const visibleIndices = state.viewMode === 'list'
    ? node.items.map((_, idx) => idx)
    : [currentIndex]
  const progressPct = total > 0 ? Math.round((stats.submittedCount / total) * 100) : 0
  const allDone = stats.submittedCount === total && total > 0
  const scoreTone = stats.submittedCount === 0
    ? 'neutral'
    : stats.correctCount === stats.submittedCount
      ? 'success'
      : stats.correctCount * 2 >= stats.submittedCount
        ? 'info'
        : 'warning'

  return (
    <section
      className="inline-ui__quiz inline-ui__item"
      style={style}
      aria-label={title}
      onKeyDown={handleSectionKeyDown}
    >
      <header className="inline-ui__quiz-head">
        <div className="inline-ui__quiz-title-group">
          <h4 className="inline-ui__quiz-title">{renderRichText(title)}</h4>
          <span className="inline-ui__quiz-count">{total} 题</span>
        </div>
        <div className="inline-ui__quiz-head-actions">
          {stats.submittedCount > 0 && (
            <span className={`inline-ui__badge inline-ui__quiz-score inline-ui__tone--${scoreTone}`}>
              正确 {stats.correctCount} / {stats.submittedCount}
            </span>
          )}
          {total > 1 && (
            <button
              type="button"
              className="inline-ui__quiz-mode-btn"
              disabled={!interactive}
              onClick={() =>
                commitState({
                  ...state,
                  viewMode: state.viewMode === 'paged' ? 'list' : 'paged'
                })
              }
            >
              {state.viewMode === 'paged' ? '全部展开' : '逐题模式'}
            </button>
          )}
        </div>
      </header>

      {total > 1 && (
        <div className="inline-ui__quiz-progress" aria-hidden="true">
          <span className="inline-ui__quiz-progress-fill" style={{ width: `${progressPct}%` }} />
        </div>
      )}

      {state.viewMode === 'paged' && total > 1 && (
        <nav className="inline-ui__quiz-pills" aria-label="题目跳转">
          {node.items.map((item, idx) => {
            const key = String(idx)
            const done = Boolean(state.submitted[key])
            const correct = done && isQuestionCorrect(item, state.selected[key] ?? [])
            const status = !done ? 'idle' : correct ? 'correct' : 'wrong'
            return (
              <button
                key={idx}
                type="button"
                className={`inline-ui__quiz-pill inline-ui__quiz-pill--${status}${idx === currentIndex ? ' is-current' : ''}`}
                aria-current={idx === currentIndex ? 'step' : undefined}
                aria-label={`第 ${idx + 1} 题`}
                disabled={!interactive}
                onClick={() => commitState({ ...state, current: idx })}
              >
                {idx + 1}
              </button>
            )
          })}
        </nav>
      )}

      <div className="inline-ui__quiz-body">
        {visibleIndices.map(qIdx => {
          const item = node.items[qIdx]!
          const key = String(qIdx)
          const chosen = state.selected[key] ?? []
          const isSubmitted = Boolean(state.submitted[key])
          const isCorrect = isSubmitted && isQuestionCorrect(item, chosen)
          const hintOpen = Boolean(state.hints[key])

          return (
            <article key={qIdx} className="inline-ui__quiz-question">
              <div className="inline-ui__quiz-q-meta">
                <span className="inline-ui__quiz-q-num">
                  第 {qIdx + 1} {total > 1 ? `/ ${total}` : ''} 题
                </span>
                {item.multi && <span className="inline-ui__quiz-q-tag">多选</span>}
                {isSubmitted && (
                  <span
                    className={`inline-ui__quiz-q-result inline-ui__quiz-q-result--${isCorrect ? 'correct' : 'wrong'}`}
                  >
                    {isCorrect ? '回答正确' : '答案有误'}
                  </span>
                )}
              </div>

              <div className="inline-ui__quiz-stem">{renderRichText(item.question)}</div>

              {item.code !== null && (
                <InlineUiCodeBlock code={item.code} language={item.language} compact runnable={isSubmitted} />
              )}

              {item.hint !== null && (
                <div className="inline-ui__quiz-hint-wrap">
                  <button
                    type="button"
                    className="inline-ui__quiz-hint-toggle"
                    disabled={!interactive}
                    aria-expanded={hintOpen}
                    onClick={() => handleToggleHint(qIdx)}
                  >
                    {hintOpen ? '收起提示' : '查看提示'}
                  </button>
                  {hintOpen && (
                    <div className="inline-ui__quiz-hint-body">{renderRichText(item.hint)}</div>
                  )}
                </div>
              )}

              <div
                className="inline-ui__quiz-options"
                role={item.multi ? 'group' : 'radiogroup'}
                aria-label={`第 ${qIdx + 1} 题选项`}
              >
                {item.options.map((opt, optIdx) => {
                  const isPicked = chosen.includes(optIdx)
                  const isRightOpt = item.answers.includes(optIdx)
                  const isMissedOpt = isSubmitted && isRightOpt && !isPicked
                  let stateClass = ''
                  if (isSubmitted) {
                    if (isRightOpt && isPicked) stateClass = ' is-correct'
                    else if (isMissedOpt) stateClass = ' is-missed'
                    else if (isPicked) stateClass = ' is-wrong'
                    else stateClass = ' is-dim'
                  } else if (isPicked) {
                    stateClass = ' is-selected'
                  }

                  return (
                    <button
                      key={optIdx}
                      type="button"
                      role={item.multi ? 'checkbox' : 'radio'}
                      aria-checked={isPicked}
                      disabled={!interactive || isSubmitted}
                      className={`inline-ui__quiz-option${item.multi ? ' inline-ui__quiz-option--multi' : ''}${stateClass}`}
                      onClick={() => handleOptionClick(qIdx, optIdx)}
                    >
                      <span className="inline-ui__quiz-opt-key" aria-hidden="true">
                        {optionLetter(optIdx)}
                      </span>
                      <span className="inline-ui__quiz-opt-text">{renderRichText(opt)}</span>
                      {isSubmitted && isRightOpt && isPicked && (
                        <span className="inline-ui__quiz-opt-mark inline-ui__quiz-opt-mark--correct" aria-hidden="true">
                          <CheckIcon size={13} />
                        </span>
                      )}
                      {isMissedOpt && (
                        <span className="inline-ui__quiz-opt-missed">
                          {item.multi ? '漏选' : '正解'}
                        </span>
                      )}
                      {isSubmitted && !isRightOpt && isPicked && (
                        <span className="inline-ui__quiz-opt-mark inline-ui__quiz-opt-mark--wrong" aria-hidden="true">
                          <CloseIcon size={13} />
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>

              {item.multi && !isSubmitted && (
                <div className="inline-ui__quiz-multi-submit">
                  <Button
                    label="提交本题"
                    variant="primary"
                    size="sm"
                    isDisabled={!interactive || chosen.length === 0}
                    onClick={() => handleSubmitMulti(qIdx)}
                  />
                </div>
              )}

              {isSubmitted && (
                <div
                  className={`inline-ui__quiz-explain inline-ui__quiz-explain--${isCorrect ? 'correct' : 'wrong'}`}
                  role="status"
                >
                  <div className="inline-ui__quiz-explain-top">
                    <div className="inline-ui__quiz-explain-head">
                      {isCorrect
                        ? '回答正确'
                        : `正确答案：${formatAnswerLetters(item.answers)}`}
                    </div>
                    <button
                      type="button"
                      className="inline-ui__quiz-ask-one"
                      disabled={!interactive}
                      onClick={() => handleAskSingle(qIdx)}
                    >
                      追问这题
                    </button>
                  </div>
                  {item.explain !== null && (
                    <div className="inline-ui__quiz-explain-body">{renderRichText(item.explain)}</div>
                  )}
                </div>
              )}
            </article>
          )
        })}
      </div>

      {allDone && total > 1 && (
        <div className="inline-ui__quiz-summary">
          <span>
            全部完成：答对 <strong>{stats.correctCount}</strong> / {total} 题（
            {Math.round((stats.correctCount / total) * 100)}%）
          </span>
        </div>
      )}

      {(state.viewMode === 'paged' && total > 1) || stats.submittedCount > 0 ? (
        <footer className="inline-ui__quiz-foot">
          <div className="inline-ui__quiz-nav">
            {state.viewMode === 'paged' && total > 1 && (
              <>
                <Button
                  label="上一题"
                  variant="ghost"
                  size="sm"
                  isDisabled={!interactive || currentIndex <= 0}
                  onClick={() => commitState({ ...state, current: Math.max(0, currentIndex - 1) })}
                />
                <Button
                  label="下一题"
                  variant="secondary"
                  size="sm"
                  isDisabled={!interactive || currentIndex >= total - 1}
                  onClick={() => commitState({ ...state, current: Math.min(total - 1, currentIndex + 1) })}
                />
              </>
            )}
          </div>
          <div className="inline-ui__quiz-actions">
            {stats.submittedCount > 0 && (
              <Button
                label="重新作答"
                variant="ghost"
                size="sm"
                isDisabled={!interactive}
                onClick={handleReset}
              />
            )}
            {stats.wrongIndices.length > 0 && stats.correctCount > 0 && (
              <Button
                label={`重练错题（${stats.wrongIndices.length} 题）`}
                variant="secondary"
                size="sm"
                isDisabled={!interactive}
                onClick={handleRetryWrong}
              />
            )}
            {stats.wrongIndices.length > 0 && (
              <Button
                label={`让 Nova 讲错题（${stats.wrongIndices.length} 题）`}
                variant="primary"
                size="sm"
                isDisabled={!interactive}
                onClick={handleAskWrong}
              />
            )}
          </div>
        </footer>
      ) : null}
    </section>
  )
}
