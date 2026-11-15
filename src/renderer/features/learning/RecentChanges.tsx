import { useCallback, useEffect, useState } from 'react'
import type { LearningChangeSummary } from '../../../shared/learning/changes'
import { useLearningStore } from './useLearningStore'

export function RecentChanges({ sessionId, disabled }: { sessionId: string; disabled: boolean }): React.ReactElement {
  const [changes, setChanges] = useState<LearningChangeSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sendCommand = useLearningStore(state => state.sendCommand)

  const load = useCallback(async () => {
    try {
      const next = await window.api.invoke('learning:list-changes', { sessionId })
      setChanges(next)
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoaded(true)
    }
  }, [sessionId])

  useEffect(() => {
    setLoaded(false)
    void load()
    return window.api.on('learning:surface-changed', data => {
      const current = useLearningStore.getState().projection
      if (
        data.sessionId === sessionId ||
        (data.sessionId === null && data.workspaceRoot === current?.workspaceRoot)
      ) void load()
    })
  }, [sessionId, load])

  return (
    <section className="learning-recent-changes" aria-label="最近的改动">
      <div className="learning-recent-changes__heading">
        <h3>最近的改动</h3>
        <span>选一条，讲清它为什么这样改</span>
      </div>
      {error ? (
        <p className="learning-recent-changes__empty">暂时读不到改动记录：{error}</p>
      ) : !loaded ? (
        <p className="learning-recent-changes__empty">正在读取改动记录…</p>
      ) : changes.length === 0 ? (
        <p className="learning-recent-changes__empty">还没有可讲解的改动。先在开发模式改一点代码，再来这里看。</p>
      ) : (
        <div className="learning-recent-changes__list">
          {changes.map(change => {
            const source = change.source
            const key = source.source === 'nova_turn'
              ? `${source.devSessionId}:${source.devMessageId}`
              : source.sha
            return (
              <button
                key={key}
                type="button"
                className="learning-recent-changes__item"
                disabled={disabled}
                onClick={() => { void sendCommand({ sessionId, action: { type: 'explain_change', ...source } }) }}
              >
                <span className="learning-recent-changes__title">{change.title}</span>
                <span className="learning-recent-changes__meta">
                  {source.source === 'git_commit' ? 'Git 提交' : 'Nova 改动'} · {change.fileCount} 个文件 · {new Date(change.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  {!change.hasCompleteDiff ? ' · 差异可能不完整' : ''}
                </span>
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
}
