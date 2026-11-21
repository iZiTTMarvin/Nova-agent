/**
 * 学习空状态：标题 + 输入区 + 轻量起点建议。有大纲时第一条建议直接选主题，
 * 其余作为普通消息发送。输入区通过 children 插在标题与建议之间。
 */
import { Button } from '@astryxdesign/core/Button'
import type { LearningDepth, LearningProfile } from '../../../shared/learning/profile'
import {
  LEARNING_START_SUGGESTIONS,
  learningEmptyStateTitle,
  learningTopicSuggestion
} from './learningCopy'

interface LearningEmptyStateProps {
  workspaceRoot: string | null
  firstTopic: { readonly nodeId: string; readonly title: string } | null
  continueLearning: boolean
  profile: LearningProfile | null
  hasDraft: boolean
  disabled: boolean
  onSelectTopic: (nodeId: string) => void
  onSendMessage: (text: string) => void
  onSelectBackground: (background: string, depth: LearningDepth) => void
  children: React.ReactNode
}

export function LearningEmptyState({
  workspaceRoot,
  firstTopic,
  continueLearning,
  profile,
  hasDraft,
  disabled,
  onSelectTopic,
  onSendMessage,
  onSelectBackground,
  children
}: LearningEmptyStateProps): React.ReactElement {
  const messageSuggestions = firstTopic ? LEARNING_START_SUGGESTIONS.slice(1) : LEARNING_START_SUGGESTIONS
  return (
    <div className="learning-empty w-full flex flex-col items-center">
      <h2 className="learning-empty__title">{learningEmptyStateTitle(workspaceRoot)}</h2>
      {children}
      {profile && !profile.onboardingSeen && (
        <div className="learning-empty__profile" aria-label="可选的学习背景">
          <span>选择你的开发基础</span>
          <Button label="我是编程新手" variant="ghost" size="sm" onClick={() => onSelectBackground('编程新手', 'beginner')} />
          <Button label="我会一些编程" variant="ghost" size="sm" onClick={() => onSelectBackground('会一些编程', 'default')} />
          <Button label="我有项目开发基础" variant="ghost" size="sm" onClick={() => onSelectBackground('有项目开发基础', 'experienced')} />
        </div>
      )}
      <div
        className="learning-empty__suggestions"
        data-hidden={hasDraft ? 'true' : undefined}
        aria-hidden={hasDraft || undefined}
      >
        {firstTopic && (
          <Button
            className="learning-empty__suggestion"
            label={learningTopicSuggestion(firstTopic.title, continueLearning)}
            variant="ghost"
            size="sm"
            isDisabled={disabled || hasDraft}
            onClick={() => onSelectTopic(firstTopic.nodeId)}
          />
        )}
        {messageSuggestions.map(text => (
          <Button
            key={text}
            className="learning-empty__suggestion"
            label={text}
            variant="ghost"
            size="sm"
            isDisabled={disabled || hasDraft}
            onClick={() => onSendMessage(text)}
          />
        ))}
      </div>
    </div>
  )
}
