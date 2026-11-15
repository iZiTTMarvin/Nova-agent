import { useEffect, useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { IconButton } from '@astryxdesign/core/IconButton'
import { ArrowLeftIcon } from '../../../components/Icons'
import type { LearningDepth } from '../../../../shared/learning/profile'
import type { LearningSurfaceProjection } from '../../../../shared/learning/surface'
import { useLearningStore } from '../useLearningStore'

export function LearningProfilePanel({
  sessionId,
  projection,
  onBack
}: {
  sessionId: string
  projection: LearningSurfaceProjection
  onBack: () => void
}): React.ReactElement {
  const [background, setBackground] = useState(projection.profile.background ?? '')
  const [goal, setGoal] = useState(projection.profile.goal ?? '')
  const [depth, setDepth] = useState<LearningDepth>(projection.profile.depth)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState<'profile' | 'project' | null>(null)
  const titles = new Map(projection.tree.nodes.map(node => [node.nodeId, node.title]))

  useEffect(() => {
    setBackground(projection.profile.background ?? '')
    setGoal(projection.profile.goal ?? '')
    setDepth(projection.profile.depth)
  }, [sessionId, projection.profile.background, projection.profile.goal, projection.profile.depth])

  const run = async (action: () => Promise<unknown>) => {
    if (pending) return
    setPending(true)
    setError(null)
    try {
      await action()
      await useLearningStore.getState().refresh(sessionId)
      setConfirmClear(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setPending(false)
    }
  }

  const save = () => run(() => window.api.invoke('learning:update-profile', {
    sessionId,
    update: { background: background || null, goal: goal || null, depth }
  }))

  return (
    <div className="learning-profile">
      <div className="learning-profile__header">
        <IconButton label="返回大纲" icon={<ArrowLeftIcon size={14} />} variant="ghost" size="sm" onClick={onBack} />
        <h3>我的学习档案</h3>
      </div>
      <p className="learning-profile__hint">这里的内容由你填写，所有项目共用。模型不会根据聊天内容改写。</p>
      <label className="learning-profile__field">
        <span>背景</span>
        <textarea value={background} maxLength={300} rows={3} placeholder="例如：大三，会 Java，没写过前端" onChange={event => setBackground(event.target.value)} />
      </label>
      <label className="learning-profile__field">
        <span>学习目标</span>
        <input value={goal} maxLength={120} placeholder="例如：答辩、接手维护、面试或兴趣" onChange={event => setGoal(event.target.value)} />
      </label>
      <label className="learning-profile__field">
        <span>讲解深度</span>
        <select value={depth} onChange={event => setDepth(event.target.value as LearningDepth)}>
          <option value="beginner">从零讲</option>
          <option value="default">默认</option>
          <option value="experienced">我有基础</option>
        </select>
      </label>
      <Button label="保存档案" variant="primary" size="sm" isDisabled={pending} onClick={() => void save()} />

      <section className="learning-profile__project">
        <h4>本项目学情</h4>
        {projection.nodeProgress.length === 0 ? <p>还没有学习记录。</p> : (
          <ul>
            {projection.nodeProgress.map(item => (
              <li key={item.nodeId}>{titles.get(item.nodeId) ?? item.nodeId}：{item.state === 'explained' ? '讲过' : item.state === 'understanding_observed' ? '理解到位' : item.state === 'needs_clarification' ? '还差一点' : '等待复核'}</li>
            ))}
          </ul>
        )}
        {projection.project.misconceptions.map(item => (
          <p key={item.nodeId} className="learning-profile__misconception">{titles.get(item.nodeId) ?? item.nodeId}：{item.summary}</p>
        ))}
      </section>
      {error && <p className="learning-profile__error" role="alert">{error}</p>}
      <div className="learning-profile__clear">
        {confirmClear === 'profile' ? (
          <Button label="确认清除全局档案" variant="ghost" size="sm" isDisabled={pending} onClick={() => void run(() => window.api.invoke('learning:clear-profile', { sessionId }))} />
        ) : (
          <Button label="清除全局档案" variant="ghost" size="sm" isDisabled={pending} onClick={() => setConfirmClear('profile')} />
        )}
        {confirmClear === 'project' ? (
          <Button label="确认清除本项目学情" variant="ghost" size="sm" isDisabled={pending} onClick={() => void run(() => window.api.invoke('learning:clear-project-progress', { sessionId }))} />
        ) : (
          <Button label="清除本项目学情" variant="ghost" size="sm" isDisabled={pending} onClick={() => setConfirmClear('project')} />
        )}
      </div>
    </div>
  )
}
