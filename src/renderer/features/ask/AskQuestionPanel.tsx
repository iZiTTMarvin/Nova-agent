import React, { useEffect, useRef, useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput'
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList'
import { TextInput } from '@astryxdesign/core/TextInput'
import { useAgentStore } from '../../stores/useAgentStore'
import type { AskQuestionAnswer } from '../../../shared/askQuestion/types'
import './AskQuestionPanel.css'

/**
 * AskQuestionPanel —— 向用户提问面板（Dock 形态）
 *
 * 职责：
 * - 从 useAgentStore.pendingAskQuestion 读取请求；为 null 时不渲染任何东西
 * - 多问题向导：单步展示一题，逐题推进，最后一步提交全部答案
 * - 单选 / 多选切换：current.multiple 时 checkbox 多选；否则 radio 单选
 * - 推荐项渲染 "(Recommended)" 标记
 * - custom !== false 时显示自定义输入框；custom === false 时不显示
 * - "跳过全部" → dismissAskQuestion（IPC 传空数组，工具输出 dismissed）
 * - 单题单选须用户点击「提交答案」；不在选项点击时自动提交，避免闭包陈旧导致空答案被当成跳过
 *
 * 局部状态：currentStep / answers / customInputs。提交 / dismiss 后均重置，
 * 避免下一轮提问残留上一轮选择。
 */
export const AskQuestionPanel: React.FC = () => {
  const pending = useAgentStore(state => state.pendingAskQuestion)
  const isSubmitting = useAgentStore(state => state.isSubmittingAskQuestion)
  const askQuestionError = useAgentStore(state => state.askQuestionError)
  const respondAskQuestion = useAgentStore(state => state.respondAskQuestion)
  const dismissAskQuestion = useAgentStore(state => state.dismissAskQuestion)

  const [currentStep, setCurrentStep] = useState(0)
  const [answers, setAnswers] = useState<Map<number, AskQuestionAnswer>>(new Map())
  const [customInputs, setCustomInputs] = useState<Map<number, string>>(new Map())
  const [showCustom, setShowCustom] = useState(false)
  const dismissedMalformedRequestId = useRef<string | null>(null)

  const validQuestions =
    pending && Array.isArray(pending.questions)
      ? pending.questions.filter(
          q =>
            Boolean(q) &&
            typeof q.question === 'string' &&
            Array.isArray(q.options)
        )
      : []

  // pending 变化时（新一轮提问或刚提交清空），重置局部状态
  useEffect(() => {
    setCurrentStep(0)
    setAnswers(new Map())
    setCustomInputs(new Map())
    setShowCustom(false)
  }, [pending?.requestId])

  // 异常空提问防御：由交互 owner 清理等待态，绝不崩掉聊天界面
  useEffect(() => {
    if (!pending || validQuestions.length > 0) {
      dismissedMalformedRequestId.current = null
      return
    }
    if (dismissedMalformedRequestId.current === pending.requestId) return
    dismissedMalformedRequestId.current = pending.requestId
    void dismissAskQuestion()
  }, [pending, validQuestions.length, dismissAskQuestion])

  if (!pending || validQuestions.length === 0) return null

  const questions = validQuestions
  // 新请求题数骤减时，effect 重置前的一帧把越界步数安全钳回 0
  const safeStep = currentStep < questions.length ? currentStep : 0
  const current = questions[safeStep]

  /** 读取某题当前已记录的答案；未访问过的题默认 { selectedLabels: [] } */
  const getAnswer = (index: number): AskQuestionAnswer =>
    answers.get(index) ?? { selectedLabels: [] }

  /** 更新某题答案，复用 Map 并 set 新条目 */
  const updateAnswer = (index: number, answer: AskQuestionAnswer): void => {
    const next = new Map(answers)
    next.set(index, answer)
    setAnswers(next)
  }

  /** 选项点击：单选覆盖、多选切换包含/排除 */
  const toggleOption = (label: string): void => {
    const ans = getAnswer(safeStep)
    if (current.multiple) {
      const selected = ans.selectedLabels
      const nextSelected = selected.includes(label)
        ? selected.filter(l => l !== label)
        : [...selected, label]
      updateAnswer(safeStep, { ...ans, selectedLabels: nextSelected })
    } else {
      updateAnswer(safeStep, { ...ans, selectedLabels: [label] })
    }
  }

  /** 自定义输入：同步写入 customInputs 与 answers.customInput（空串时清 undefined） */
  const handleCustomInput = (value: string): void => {
    const nextCustom = new Map(customInputs)
    nextCustom.set(safeStep, value)
    setCustomInputs(nextCustom)
    const ans = getAnswer(safeStep)
    updateAnswer(safeStep, { ...ans, customInput: value || undefined })
  }

  const isOptionSelected = (label: string): boolean =>
    getAnswer(safeStep).selectedLabels.includes(label)

  /** 提交：未访问过的题默认 { selectedLabels: [] }，按顺序组装 answers 数组 */
  const handleSubmit = async (): Promise<void> => {
    const allAnswers: AskQuestionAnswer[] = questions.map((_, i) =>
      answers.get(i) ?? { selectedLabels: [] }
    )
    await respondAskQuestion(allAnswers)
  }

  const handleDismiss = async (): Promise<void> => {
    await dismissAskQuestion()
  }

  const goNext = (): void => {
    if (safeStep < questions.length - 1) setCurrentStep(safeStep + 1)
  }
  const goPrev = (): void => {
    if (safeStep > 0) setCurrentStep(safeStep - 1)
  }

  /** 当前题是否可提交：至少选了一个选项，或在 custom 模式下填了非空文本 */
  const canSubmit = (): boolean => {
    const ans = getAnswer(safeStep)
    if (ans.selectedLabels.length > 0) return true
    if (current.custom !== false && showCustom) {
      const trimmed = customInputs.get(safeStep)?.trim() ?? ''
      return trimmed.length > 0
    }
    return false
  }

  const isSingleQuestion = questions.length === 1
  const progressText = isSingleQuestion ? '' : `${safeStep + 1} / ${questions.length}`
  const headerText = current.header

  return (
    <div className="ask-question-panel">
      <div className="ask-question-header">
        {headerText ? (
          <span className="ask-question-title">{headerText}</span>
        ) : (
          <span className="ask-question-title">请回答以下问题</span>
        )}
        {progressText && <span className="ask-question-progress">{progressText}</span>}
      </div>

      <div className="ask-question-body">
        <p className="ask-question-text">{current.question}</p>

        <div className="ask-question-options">
          {current.multiple ? (
            current.options.map(option => (
              <div
                key={option.label}
                className={`ask-question-option ${isOptionSelected(option.label) ? 'selected' : ''}`}
              >
                <CheckboxInput
                  label={option.label}
                  description={option.description}
                  value={isOptionSelected(option.label)}
                  size="sm"
                  className="ask-question-control"
                  onChange={() => toggleOption(option.label)}
                />
                {option.recommended && <span className="ask-question-recommended-tag">推荐</span>}
              </div>
            ))
          ) : (
            <RadioList
              label="可选答案"
              isLabelHidden
              value={getAnswer(safeStep).selectedLabels[0] ?? ''}
              onChange={toggleOption}
              orientation="vertical"
              size="sm"
              className="ask-question-radio-list"
              htmlName={`ask-question-${safeStep}`}
            >
              {current.options.map(option => (
                <RadioListItem
                  key={option.label}
                  label={option.label}
                  value={option.label}
                  description={option.description}
                  endContent={option.recommended ? <span className="ask-question-recommended-tag">推荐</span> : undefined}
                />
              ))}
            </RadioList>
          )}

          {current.custom !== false && (
            <div className="ask-question-custom-row">
              {showCustom ? (
                <TextInput
                  label="自定义回答"
                  isLabelHidden
                  hasAutoFocus
                  placeholder="输入你的回答…"
                  value={customInputs.get(safeStep) ?? ''}
                  onChange={value => handleCustomInput(value)}
                  size="sm"
                  width="100%"
                  className="ask-question-custom-input"
                />
              ) : (
                <Button
                  label="输入你的回答…"
                  variant="ghost"
                  size="sm"
                  width="100%"
                  className="ask-question-custom-trigger"
                  onClick={() => setShowCustom(true)}
                >
                  输入你的回答…
                </Button>
              )}
            </div>
          )}
        </div>
      </div>

      {askQuestionError && (
        <div className="ask-question-error" role="alert">{askQuestionError}</div>
      )}

      <div className="ask-question-footer">
        <div className="ask-question-nav">
          {safeStep > 0 && (
            <Button
              label="上一题"
              variant="secondary"
              size="sm"
              onClick={goPrev}
              isDisabled={isSubmitting}
              className="ask-question-btn-secondary"
            >
              上一题
            </Button>
          )}
          {safeStep < questions.length - 1 ? (
            <Button
              label="下一题"
              variant="primary"
              size="sm"
              onClick={goNext}
              isDisabled={isSubmitting}
              className="ask-question-btn-primary"
            >
              下一题
            </Button>
          ) : (
            <Button
              label={isSubmitting ? '提交中…' : '提交答案'}
              variant="primary"
              size="sm"
              onClick={handleSubmit}
              isDisabled={!canSubmit() || isSubmitting}
              className="ask-question-btn-primary"
            >
              {isSubmitting ? '提交中…' : '提交答案'}
            </Button>
          )}
        </div>
        <Button
          label="跳过全部"
          variant="ghost"
          size="sm"
          onClick={handleDismiss}
          isDisabled={isSubmitting}
          className="ask-question-btn-dismiss"
        >
          跳过全部
        </Button>
      </div>
    </div>
  )
}
