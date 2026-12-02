import { useCallback, useEffect, useMemo, useState } from 'react'
import type { LearningChangeSummary } from '../../../shared/learning/changes'
import { useLearningStore } from './useLearningStore'

interface RecentChangesProps {
  sessionId: string
  disabled: boolean
  compact?: boolean
  searchQuery?: string
  onSelect?: () => void
}

export function RecentChanges({
  sessionId,
  disabled,
  compact = false,
  searchQuery = '',
  onSelect
}: RecentChangesProps): React.ReactElement {
  const [changes, setChanges] = useState<LearningChangeSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sendCommand = useLearningStore(state => state.sendCommand)

  const load = useCallback(async (isActive: () => boolean) => {
    try {
      const next = await window.api.invoke('learning:list-changes', { sessionId })
      if (!isActive()) return
      setChanges(next)
      setError(null)
    } catch (cause) {
      if (!isActive()) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (isActive()) setLoaded(true)
    }
  }, [sessionId])

  useEffect(() => {
    let active = true
    const isActive = () => active
    setLoaded(false)
    void load(isActive)
    const unsubscribe = window.api.on('learning:surface-changed', data => {
      const current = useLearningStore.getState().projection
      if (
        data.sessionId === sessionId ||
        (data.sessionId === null && data.workspaceRoot === current?.workspaceRoot)
      ) {
        void load(isActive)
      }
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [sessionId, load])

  const filtered = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    if (!query) return changes
    return changes.filter(change => change.title.toLowerCase().includes(query))
  }, [changes, searchQuery])

  return (
    <section
      className={`learning-recent-changes${compact ? ' learning-recent-changes--compact' : ''}`}
      aria-label="最近的改动"
    >
      {!compact && (
        <div className="learning-recent-changes__heading">
          <h3>最近的改动</h3>
        </div>
      )}
      {error ? (
        <p className="learning-recent-changes__empty">暂时读不到改动记录：{error}</p>
      ) : !loaded ? (
        <p className="learning-recent-changes__empty">正在读取改动记录…</p>
      ) : changes.length === 0 ? (
        <p className="learning-recent-changes__empty">暂无可讲解的改动，在开发模式修改代码后显示</p>
      ) : filtered.length === 0 ? (
        <p className="learning-recent-changes__empty">没有匹配的改动</p>
      ) : (
        <div className="learning-recent-changes__list">
          {filtered.map(change => {
            const source = change.source
            const key = source.source === 'nova_turn'
              ? `${source.devSessionId}:${source.devMessageId}`
              : source.sha
            const timestamp = new Date(change.createdAt).toLocaleString('zh-CN', {
              month: 'numeric',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit'
            })
            return (
              <button
                key={key}
                type="button"
                className="learning-recent-changes__item"
                disabled={disabled}
                onClick={() => {
                  onSelect?.()
                  void sendCommand({ sessionId, action: { type: 'explain_change', ...source } })
                }}
              >
                <span className="learning-recent-changes__title">{change.title}</span>
                <span className="learning-recent-changes__meta">
                  <span className="learning-recent-changes__source">
                    {source.source === 'git_commit' ? 'Git 提交' : 'Nova 改动'}
                  </span>
                  {change.fileCount > 0 && (
                    <span className="learning-recent-changes__stat">{change.fileCount} 个文件</span>
                  )}
                  <span className="learning-recent-changes__stat">{timestamp}</span>
                  {!change.hasCompleteDiff && (
                    <span className="learning-recent-changes__warn">差异不完整</span>
                  )}
                </span>
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
}
