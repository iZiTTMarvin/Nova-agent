import React, { useCallback, useEffect, useState } from 'react'
import { Banner } from '@astryxdesign/core/Banner'
import { Button } from '@astryxdesign/core/Button'
import { Switch } from '@astryxdesign/core/Switch'
import type { CodeIndexFailureCode, CodeIndexStatusDto } from '../../../shared/code-index'
import type { NovaSettingsDto } from '../../../shared/settings/types'
import {
  selectCurrentCodeIndexError,
  selectCurrentCodeIndexStatus,
  useCodeIndexStore
} from '../../stores/useCodeIndexStore'
import { useSettingsStore } from '../../stores/useSettingsStore'
import { formatSettingsRelativeTime } from './formatDateTime'
import { SettingsCard, SettingsCardRow, SettingsGlassPanel, SettingsPage } from './settingsKit'

export const CodeIndexSettingsPanel: React.FC = () => {
  const currentProject = useSettingsStore(state => state.currentProject)
  const snapshot = useCodeIndexStore(selectCurrentCodeIndexStatus)
  const statusError = useCodeIndexStore(selectCurrentCodeIndexError)
  const refreshStatus = useCodeIndexStore(state => state.refreshStatus)
  const [settings, setSettings] = useState<NovaSettingsDto | null>(null)
  const [saving, setSaving] = useState(false)
  const [commandPending, setCommandPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  const loadSettings = useCallback(async () => {
    try {
      setSettings(await window.api.invoke('settings:get'))
      setError(null)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '加载设置失败')
    }
  }, [])

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  useEffect(() => {
    // 面板按工作区主动拉快照，不能依赖此前是否收过状态事件。
    void refreshStatus()
  }, [currentProject, refreshStatus])

  const updateEnabled = async (enabled: boolean): Promise<void> => {
    if (!settings) return
    setSaving(true)
    setError(null)
    setSaved(false)
    try {
      const next = await window.api.invoke('settings:set', { codeIndexEnabled: enabled })
      setSettings(next)
      setSaved(true)
      window.setTimeout(() => setSaved(false), 1500)
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : '保存设置失败')
    } finally {
      setSaving(false)
    }
  }

  const runCommand = async (command: 'rebuild' | 'open-dir'): Promise<void> => {
    setCommandPending(true)
    setError(null)
    try {
      if (command === 'rebuild') {
        await window.api.invoke('codeindex:rebuild')
        await refreshStatus()
      } else {
        await window.api.invoke('codeindex:open-dir')
      }
    } catch (commandError) {
      setError(commandError instanceof Error ? commandError.message : '操作失败')
    } finally {
      setCommandPending(false)
    }
  }

  const enabledForSession = snapshot?.enabled === true

  return (
    <SettingsGlassPanel className="code-index-settings-panel">
      <div className="settings-panel__scroll">
        <SettingsPage>
          <SettingsCard
            title="代码索引状态"
            description={currentProject ? `工作区：${currentProject}` : "请先打开工作区项目以查看索引"}
            aside={
              currentProject ? (
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <Button
                    label="重建索引"
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => void runCommand("rebuild")}
                    isDisabled={!enabledForSession || commandPending}
                  >
                    重建索引
                  </Button>
                  <Button
                    label="打开索引目录"
                    variant="primary"
                    size="sm"
                    type="button"
                    onClick={() => void runCommand("open-dir")}
                    isDisabled={commandPending}
                  >
                    打开索引目录
                  </Button>
                </div>
              ) : undefined
            }
          >
            {currentProject ? (
              <div style={{ display: "grid", gap: "10px" }} aria-live="polite">
                <SettingsCardRow
                  label="状态"
                  control={<span className="glass-chip">{formatStatus(snapshot)}</span>}
                />
                <SettingsCardRow
                  label="最后更新"
                  control={<span className="subagent-value">{formatRelativeTime(snapshot?.lastCompletedAt ?? null)}</span>}
                />
                <SettingsCardRow
                  label="数据库"
                  control={<span className="subagent-value">{formatBytes(snapshot?.databaseBytes ?? 0)}</span>}
                />
              </div>
            ) : (
              <p className="settings-panel__muted code-index-settings-panel__empty">
                请先打开工作区项目以查看代码索引。
              </p>
            )}
          </SettingsCard>

          {settings && (
            <SettingsCard title="代码索引">
              <SettingsCardRow
                label="启用代码索引"
                description="为当前工作区建立本地索引，对新建会话生效"
                helpTip="索引只保存结构信息，不复制源码。对新建会话生效，不影响正在进行的会话。"
                control={
                  <Switch
                    label="启用代码索引"
                    isLabelHidden
                    value={settings.codeIndexEnabled}
                    onChange={checked => void updateEnabled(checked)}
                    isDisabled={saving}
                  />
                }
              />
            </SettingsCard>
          )}

          {currentProject && snapshot?.enabled && (
            <SettingsCard title="覆盖率统计">
              <CoverageDetails snapshot={snapshot} />
            </SettingsCard>
          )}

          {snapshot?.failure && (
            <div className="settings-status settings-status--warning settings-status--gap" role="status">
              {formatFailureCategory(snapshot.failure.code)}
            </div>
          )}

          {saved && !error && !statusError && (
            <div className="settings-status settings-status--ok" role="status">
              已保存
            </div>
          )}

          {(error || statusError) && (
            <div className="settings-status settings-status--error" role="alert">
              {error ?? statusError}
            </div>
          )}
        </SettingsPage>
      </div>
    </SettingsGlassPanel>
  )
}

function StatusRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="code-index-settings-panel__status-row">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

function CoverageDetails({ snapshot }: { snapshot: CodeIndexStatusDto }) {
  const skipped = snapshot.coverage.unsupportedFiles + snapshot.coverage.oversizedFiles
  return (
    <details className="code-index-settings-panel__coverage">
      <summary title="含不支持的语言或过大文件">
        已跳过 {skipped} 个文件，{snapshot.coverage.parseFailures} 个解析失败
      </summary>
      <dl>
        <div><dt>符合索引条件</dt><dd>{snapshot.coverage.eligibleFiles}</dd></div>
        <div><dt>已索引</dt><dd>{snapshot.coverage.indexedFiles}</dd></div>
        <div><dt>未解析关系</dt><dd>{snapshot.coverage.unresolvedRelations}</dd></div>
      </dl>
    </details>
  )
}

function formatStatus(snapshot: CodeIndexStatusDto | null): string {
  if (!snapshot) return '读取中…'
  if (!snapshot.enabled) return '当前会话未启用'
  const progress = snapshot.progress
  switch (snapshot.status) {
    case 'building':
      return progress && progress.total > 0
        ? `索引中 ${progress.completed} / ${progress.total} 个文件`
        : '正在建立索引'
    case 'ready':
      return '可用'
    case 'updating':
      return '正在更新'
    case 'degraded':
      return '部分可用，需要检查'
    case 'unavailable':
      return '暂时不可用'
    case 'idle':
      return snapshot.activeGeneration === null ? '等待建立索引' : '可用'
  }
}

function formatRelativeTime(timestamp: number | null): string {
  if (timestamp === null) return '尚未完成'
  return formatSettingsRelativeTime(timestamp)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatFailureCategory(code: CodeIndexFailureCode): string {
  switch (code) {
    case 'worker_missing':
    case 'worker_crash':
      return '索引进程异常'
    case 'grammar_missing':
      return '语法资源缺失'
    case 'db_corrupt':
      return '索引数据库损坏'
    case 'parser_failure':
      return '解析器执行失败'
    case 'resolver_timeout':
      return '关系解析超时'
    case 'build_cancelled':
      return '索引构建被取消'
    case 'stale_result_rejected':
      return '旧结果已被丢弃'
    case 'bulk_change_rebuild':
      return '批量变更需要重建'
    case 'watcher_failed':
      return '文件监听异常'
    case 'storage_open_failed':
      return '索引数据库打开失败'
    case 'storage_commit_failed':
      return '索引数据库写入失败'
    case 'storage_read_failed':
      return '索引数据库读取失败'
    case 'fence_release_failed':
      return '索引锁释放失败'
  }
}
