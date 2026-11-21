/**
 * MemorySettingsPanel — 跨会话记忆可观测/可编辑
 *
 * 提供：记忆总开关、已学习记忆查看与忘记、记忆文件列表编辑、目录与索引维护。
 */
import React, { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { ClickableCard } from '@astryxdesign/core/ClickableCard'
import { Dialog } from '@astryxdesign/core/Dialog'
import { IconButton } from '@astryxdesign/core/IconButton'
import { Switch } from '@astryxdesign/core/Switch'
import { TextArea } from '@astryxdesign/core/TextArea'
import { CloseIcon, EditIcon, FolderIcon, GlobeIcon } from '../../components/Icons'
import { useSettingsStore } from '../../stores/useSettingsStore'
import { confirmDialog } from '../confirm/confirmDialog'
import { formatSettingsDateTime } from './formatDateTime'
import { SettingsCard, SettingsCardRow, SettingsGlassPanel, SettingsHelpTip, SettingsPage } from './settingsKit'
import { useSettingsUnsavedGuard } from './settingsUnsavedGuard'
import { containsSensitiveMemoryText } from '../../../shared/memory/sensitiveText'
import { getModelDisplayName, resolveBackgroundModelRef } from '../../../shared/config/llmRegistry'
import type { NovaSettingsDto } from '../../../shared/settings/types'
import type {
  MemoryFileDto,
  MemoryScopeStats,
  MemoryEntryDto,
  MemorySnapshotPreview,
  MemoryLegacyDto,
  MemoryScopeKindDto,
  MemoryKindDto,
  MemoryExplicitnessDto
} from '../../../shared/memory/types'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 已学习记忆的类型标签（产品语言） */
const RECORD_KIND_LABELS: Record<MemoryKindDto, string> = {
  preference: '偏好',
  convention: '约定',
  project_fact: '项目事实',
  decision: '决策',
  workflow: '流程',
  gotcha: '踩坑'
}

/** 记忆来源可信度标识 */
const RECORD_EXPLICITNESS_LABELS: Record<MemoryExplicitnessDto, string> = {
  user_explicit: '你告诉我的',
  workspace_verified: '已由工作区确认',
  observed: '根据操作记录学习',
  inferred: '由模型推断'
}

export const MemorySettingsPanel: React.FC = () => {
  const currentProject = useSettingsStore(state => state.currentProject)
  const llmRegistry = useSettingsStore(state => state.llmRegistry)
  const backgroundModelName = llmRegistry
    ? getModelDisplayName(llmRegistry, resolveBackgroundModelRef(llmRegistry))
    : null
  const [settings, setSettings] = useState<NovaSettingsDto | null>(null)
  const [files, setFiles] = useState<MemoryFileDto[]>([])
  /** 两个记忆范围的摘要统计：卡片概览用，活动范围的技术信息也取自这里 */
  const [scopeStats, setScopeStats] = useState<Partial<Record<MemoryScopeKindDto, MemoryScopeStats | null>>>({})
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [content, setContent] = useState('')
  /** 最近一次从磁盘加载或保存成功时的正文，用于 dirty 判定 */
  const [baselineContent, setBaselineContent] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [settingSaving, setSettingSaving] = useState(false)
  const [fileEditorOpen, setFileEditorOpen] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // ── 已学习记忆查看器 ──
  const [recordScope, setRecordScope] = useState<MemoryScopeKindDto>('project')
  const [records, setRecords] = useState<MemoryEntryDto[]>([])
  const [preview, setPreview] = useState<MemorySnapshotPreview | null>(null)
  const [legacy, setLegacy] = useState<MemoryLegacyDto[]>([])
  const [recordsLoading, setRecordsLoading] = useState(false)
  const [recordsError, setRecordsError] = useState<string | null>(null)
  /** 正在执行「忘记」的记录 id（防重复提交与禁用态） */
  const [forgettingId, setForgettingId] = useState<string | null>(null)
  const context = `${currentProject ?? ''}/${recordScope}`
  const requestContext = useRef({ key: context, epoch: 0 })
  if (requestContext.current.key !== context) requestContext.current = { key: context, epoch: requestContext.current.epoch + 1 }

  const isDirty = selectedPath !== null && content !== baselineContent
  useSettingsUnsavedGuard('memory', isDirty)
  const selectedFile = selectedPath
    ? files.find(file => file.relPath === selectedPath) ?? null
    : null
  const stats = scopeStats[recordScope] ?? null

  const refreshPreview = useCallback(async () => {
    setPreview(await window.api.invoke('memory:snapshot-preview'))
  }, [])

  useEffect(() => {
    let cancelled = false
    void Promise.all([window.api.invoke('memory:snapshot-preview'), window.api.invoke('memory:list-legacy')]).then(([snapshot, dirs]) => {
      if (!cancelled) { setPreview(snapshot); setLegacy(dirs) }
    }).catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : '加载记忆预览失败') })
    return () => { cancelled = true }
  }, [currentProject])

  const updateEntry = async (entry: MemoryEntryDto, action: 'pin' | 'approve' | 'reject') => {
    if (forgettingId) return
    const epoch = requestContext.current.epoch
    setForgettingId(entry.id)
    try {
      if (action === 'pin') await window.api.invoke('memory:set-entry-pinned', { scopeKind: recordScope, id: entry.id, pinned: !entry.pinned })
      else await window.api.invoke('memory:decide-inbox', { scopeKind: recordScope, id: entry.id, decision: action })
      if (epoch !== requestContext.current.epoch) return
      await loadRecords(recordScope); await loadMemoryData(); await refreshPreview()
    } catch (err) { setRecordsError(err instanceof Error ? err.message : '更新记忆失败') }
    finally { setForgettingId(null) }
  }

  const organizeFile = async (relPath: string) => {
    const response = await confirmDialog({ type: 'question', title: '整理记忆', message: '将调用模型合并相似条目，可能产生 API 费用。', buttons: ['取消', '立即整理'], defaultId: 0, cancelId: 0 })
    if (response !== 1) return
    try {
      const result = await window.api.invoke('memory:consolidate', { scopeKind: recordScope, relPath })
      setStatus(`整理完成：合并 ${result.merged} 组，归档 ${result.retired} 条`)
      await loadRecords(recordScope); await loadMemoryData(); await refreshPreview()
    } catch (err) { setError(err instanceof Error ? err.message : '整理失败') }
  }

  const loadSettings = useCallback(async () => {
    try {
      const s = await window.api.invoke('settings:get')
      setSettings(s)
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载设置失败')
    }
  }, [])

  /** 拉当前范围的文件列表；两个范围的统计一起取，供概览卡片与高级信息展示 */
  const loadMemoryData = useCallback(async () => {
    const epoch = requestContext.current.epoch
    const scopes: MemoryScopeKindDto[] = currentProject ? ['project', 'global'] : ['global']
    const statsPromises = scopes.map(async kind => {
      const st = await window.api.invoke('memory:stats', { scopeKind: kind }).catch(() => null as MemoryScopeStats | null)
      return [kind, st] as [MemoryScopeKindDto, MemoryScopeStats | null]
    })
    const needFiles = !!currentProject || recordScope === 'global'
    if (!needFiles) {
      setFiles([])
      setSelectedPath(null)
    } else {
      setLoading(true)
    }
    setError(null)
    try {
      const [list, ...resolved] = await Promise.all([
        needFiles
          ? window.api.invoke('memory:list-files', { scopeKind: recordScope })
          : Promise.resolve([]),
        ...statsPromises
      ])
      if (epoch !== requestContext.current.epoch) return
      if (needFiles) setFiles(list)
      setScopeStats(Object.fromEntries(resolved))
    } catch (err) {
      if (epoch !== requestContext.current.epoch) return
      setError(err instanceof Error ? err.message : '加载记忆失败')
      setFiles([])
    } finally {
      if (epoch === requestContext.current.epoch) setLoading(false)
    }
  }, [currentProject, recordScope])

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  useEffect(() => {
    void loadMemoryData()
  }, [loadMemoryData])

  useEffect(() => {
    if (!currentProject) {
      setFileEditorOpen(false)
    }
  }, [currentProject])

  /** 拉取当前 scope 的有效（active）结构化记忆；project 视图需先打开工作区 */
  const loadRecords = useCallback(async (scopeKind: MemoryScopeKindDto) => {
    const epoch = requestContext.current.epoch
    if (scopeKind === 'project' && !currentProject) {
      setRecords([])
      return
    }
    setRecordsLoading(true)
    setRecordsError(null)
    try {
      const list = await window.api.invoke('memory:list-entries', { scopeKind })
      if (epoch !== requestContext.current.epoch) return
      setRecords(list)
    } catch (err) {
      if (epoch !== requestContext.current.epoch) return
      setRecordsError(err instanceof Error ? err.message : '加载已学习记忆失败')
      setRecords([])
    } finally {
      if (epoch === requestContext.current.epoch) setRecordsLoading(false)
    }
  }, [currentProject])

  useEffect(() => {
    void loadRecords(recordScope)
  }, [loadRecords, recordScope])

  const handleSwitchRecordScope = async (scopeKind: MemoryScopeKindDto): Promise<boolean> => {
    if (scopeKind === recordScope) return true
    if (isDirty) {
      const response = await confirmDialog({ type: 'warning', title: '未保存的更改', message: '切换范围会放弃当前文件的修改，是否继续？', buttons: ['继续编辑', '放弃改动'], defaultId: 0, cancelId: 0 })
      if (response !== 1) return false
    }
    setSelectedPath(null); setContent(''); setBaselineContent(''); setFileEditorOpen(false); setFiles([]); setRecords([])
    setRecordScope(scopeKind)
    return true
  }

  const handleForgetRecord = async (record: MemoryEntryDto) => {
    if (forgettingId !== null) return
    const epoch = requestContext.current.epoch
    const response = await confirmDialog({ type: 'warning', title: '彻底遗忘记忆', message: '将清除这条记忆及其证据、索引和派生视图。', detail: '会话快照与备份将一并清除，不影响历史对话。', buttons: ['取消', '遗忘'], defaultId: 0, cancelId: 0 })
    if (response !== 1) return
    if (epoch !== requestContext.current.epoch) return
    setForgettingId(record.id)
    setRecordsError(null)
    try {
      await window.api.invoke('memory:forget-entry', {
        id: record.id,
        scopeKind: record.scopeKind
      })
      if (epoch !== requestContext.current.epoch) return
      // 撤回成功后默认列表不会再返回该记录，直接从视图移除
      setRecords(prev => prev.filter(r => r.id !== record.id))
      await refreshPreview()
    } catch (err) {
      setRecordsError(err instanceof Error ? err.message : '忘记失败')
    } finally {
      setForgettingId(null)
    }
  }

  /** files 变化时：当前选中仍合法则保持，否则自动选中首个 */
  useEffect(() => {
    if (files.length === 0) {
      if (selectedPath !== null) {
        setSelectedPath(null)
      }
      return
    }
    if (selectedPath && files.some(f => f.relPath === selectedPath)) {
      return
    }
    setSelectedPath(files[0].relPath)
  }, [files, selectedPath])

  useEffect(() => {
    if (!selectedPath || !currentProject && recordScope === 'project') {
      setContent('')
      setBaselineContent('')
      return
    }
    let cancelled = false
    void window.api
      .invoke('memory:read-file', { scopeKind: recordScope, relPath: selectedPath })
      .then(text => {
        if (!cancelled) {
          setContent(text)
          setBaselineContent(text)
        }
      })
      .catch(err => {
        if (!cancelled) {
          setContent('')
          setBaselineContent('')
          setError(err instanceof Error ? err.message : '读取失败')
        }
      })
    return () => {
      cancelled = true
    }
  }, [selectedPath, currentProject, recordScope])

  const handleSelectFile = async (relPath: string): Promise<boolean> => {
    if (relPath === selectedPath) {
      return true
    }
    if (isDirty) {
      const response = await confirmDialog({
        type: 'warning',
        title: '未保存的更改',
        message: '当前文件有未保存的修改，确定要放弃吗？',
        detail: selectedPath ?? undefined,
        buttons: ['继续编辑', '放弃改动'],
        defaultId: 0,
        cancelId: 0
      })
      if (response !== 1) {
        return false
      }
      // 放弃脏改动后先清空正文，避免切到 B 时短暂误报「未保存」
      setContent('')
      setBaselineContent('')
    }
    setSelectedPath(relPath)
    return true
  }

  const handleOpenFileEditor = async (relPath?: string): Promise<void> => {
    if (!currentProject && recordScope === 'project' || loading || files.length === 0) {
      return
    }
    if (relPath) {
      const selected = await handleSelectFile(relPath)
      if (!selected) return
    } else if (!selectedPath) {
      setSelectedPath(files[0].relPath)
    }
    setFileEditorOpen(true)
  }

  const handleCloseFileEditor = async (): Promise<void> => {
    if (isDirty) {
      const response = await confirmDialog({
        type: 'warning',
        title: '未保存的更改',
        message: '当前记忆文件有未保存的修改，确定要关闭编辑器吗？',
        detail: selectedPath ?? undefined,
        buttons: ['继续编辑', '关闭并放弃'],
        defaultId: 0,
        cancelId: 0
      })
      if (response !== 1) {
        return
      }
      setContent(baselineContent)
    }
    setFileEditorOpen(false)
  }

  const updateSetting = async <K extends keyof NovaSettingsDto>(
    key: K,
    value: NovaSettingsDto[K]
  ): Promise<void> => {
    if (!settings) return
    setSettingSaving(true)
    setError(null)
    try {
      const next = await window.api.invoke('settings:set', { [key]: value } as Partial<NovaSettingsDto>)
      setSettings(next)
      setStatus('已保存')
      window.setTimeout(() => setStatus(null), 1500)
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存设置失败')
    } finally {
      setSettingSaving(false)
    }
  }

  const handleOpenDir = async (scopeKind: MemoryScopeKindDto) => {
    setError(null)
    try {
      await window.api.invoke('memory:open-dir', { scopeKind })
    } catch (err) {
      setError(err instanceof Error ? err.message : '打开目录失败')
    }
  }

  /** 卡片上的编辑按钮：先切到对应范围，再开编辑浮窗；首个文件由 files 自动选中 */
  const handleOpenScopeEditor = async (scopeKind: MemoryScopeKindDto) => {
    if (scopeKind === 'project' && !currentProject) return
    if (!(await handleSwitchRecordScope(scopeKind))) return
    setFileEditorOpen(true)
  }

  const handleReconcile = async () => {
    if (!currentProject && recordScope === 'project') return
    setError(null)
    try {
      const result = await window.api.invoke('memory:reconcile', { scopeKind: recordScope })
      setStatus(`索引已重建：新增 ${result.added}，更新 ${result.updated}，删除 ${result.removed}`)
      await loadMemoryData()
      window.setTimeout(() => setStatus(null), 3000)
    } catch (err) {
      setError(err instanceof Error ? err.message : '重建索引失败')
    }
  }

  const handleSave = async () => {
    if (!selectedPath) return
    const epoch = requestContext.current.epoch
    setSaving(true)
    setError(null)
    try {
      if (containsSensitiveMemoryText(content)) {
        const response = await confirmDialog({ type: 'warning', title: '记忆中可能含有密钥',
          message: '内容可能包含密钥或私密数据，后续对话可能发送给模型。',
          detail: '建议先移除敏感内容后再保存。', buttons: ['取消', '仍然保存'], defaultId: 0, cancelId: 0 })
        if (response !== 1 || epoch !== requestContext.current.epoch) return
      }
      const result = await window.api.invoke('memory:write-file', { scopeKind: recordScope, relPath: selectedPath, content })
      if (epoch !== requestContext.current.epoch) return
      setBaselineContent(content)
      setStatus(result.parseIssues ? `已保存，存在 ${result.parseIssues} 个解析问题，请检查条目格式。` : '已保存')
      const savedContent = await window.api.invoke('memory:read-file', { scopeKind: recordScope, relPath: selectedPath })
      if (epoch !== requestContext.current.epoch) return
      setContent(savedContent); setBaselineContent(savedContent)
      await loadMemoryData()
      await loadRecords(recordScope)
      await refreshPreview()
      window.setTimeout(() => setStatus(null), 2000)
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const handleCopyScopePath = () => {
    if (!stats?.scopeDir) return
    void navigator.clipboard.writeText(stats.scopeDir).then(() => {
      setStatus('路径已复制')
      window.setTimeout(() => setStatus(null), 2000)
    })
  }

  return (
    <SettingsGlassPanel className="memory-settings-panel">
      <div className="settings-panel__scroll memory-settings-panel__scroll">
        <SettingsPage>
          {error && (
            <div className="settings-status settings-status--error">{error}</div>
          )}
          {status && !fileEditorOpen && (
            <div className="settings-status settings-status--ok" role="status">
              {status}
            </div>
          )}

          {settings && (
            <SettingsCard title="记忆行为">
              <SettingsCardRow
                label="启用跨会话记忆"
                description="新会话载入核心记忆，按需检索约定与偏好"
                helpTip="关闭后停止记忆采集、学习与检索。"
                control={
                  <Switch
                    label="启用跨会话记忆"
                    isLabelHidden
                    value={settings.memoryEnabled}
                    onChange={checked => void updateSetting('memoryEnabled', checked)}
                    isDisabled={settingSaving}
                  />
                }
              />
              <SettingsCardRow
                label="自动从对话中学习"
                description={
                  backgroundModelName
                    ? `后台提炼与整理将调用模型（${backgroundModelName}），可能产生 API 费用`
                    : '后台提炼与整理将调用模型，可能产生 API 费用'
                }
                control={
                  <Switch
                    label="自动从对话中学习"
                    isLabelHidden
                    value={settings.memoryAutoExtractEnabled}
                    onChange={checked => void updateSetting('memoryAutoExtractEnabled', checked)}
                    isDisabled={settingSaving || !settings.memoryEnabled}
                  />
                }
              />
            </SettingsCard>
          )}

          <section aria-label="记忆范围">
            <h4 className="memory-settings-panel__section-title">记忆</h4>
            <div className="memory-settings-panel__scope-list">
              {([
                { scopeKind: 'global', title: '全局记忆', icon: <GlobeIcon size={16} />, unavailable: false },
                { scopeKind: 'project', title: '项目记忆', icon: <FolderIcon size={16} />, unavailable: !currentProject }
              ] as { scopeKind: MemoryScopeKindDto; title: string; icon: ReactNode; unavailable: boolean }[]).map(scope => {
                const s = scopeStats[scope.scopeKind]
                const active = recordScope === scope.scopeKind
                return (
                  <div key={scope.scopeKind} className={`memory-settings-panel__scope-card glass-card${active ? ' memory-settings-panel__scope-card--active' : ''}`}>
                    <button
                      type="button"
                      className="memory-settings-panel__scope-main"
                      disabled={scope.unavailable}
                      onClick={() => void handleSwitchRecordScope(scope.scopeKind)}
                    >
                      <span className="settings-row-icon" aria-hidden>{scope.icon}</span>
                      <span className="memory-settings-panel__scope-copy">
                        <span className="memory-settings-panel__scope-title">{scope.title}</span>
                        <span className="memory-settings-panel__scope-meta">
                          {scope.unavailable
                            ? '需打开工作区'
                            : s
                              ? `${s.fileCount} 个文件，${s.entries.topics} 条生效`
                              : '加载中…'}
                        </span>
                      </span>
                    </button>
                    <IconButton
                      label={`打开${scope.title}目录`}
                      icon={<FolderIcon size={15} />}
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => void handleOpenDir(scope.scopeKind)}
                    />
                    <IconButton
                      label={`编辑${scope.title}`}
                      icon={<EditIcon size={15} />}
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => void handleOpenScopeEditor(scope.scopeKind)}
                      isDisabled={scope.unavailable}
                    />
                  </div>
                )
              })}
            </div>
          </section>

          <section className="memory-settings-panel__files-section" aria-label="记忆文件">
            <div className="memory-settings-panel__files-heading">
              <div className="memory-settings-panel__heading-row">
                <h4 className="memory-settings-panel__section-title">记忆文件</h4>
                <SettingsHelpTip content="手写记录请写入 notes.md；MEMORY.md 为系统生成的只读视图，修改记忆请编辑主题文件。" />
              </div>
              {currentProject && (
                <span className="memory-settings-panel__file-count">
                  {loading ? '同步中…' : `${files.length} 文件`}
                </span>
              )}
            </div>

            <div className="memory-settings-panel__file-dock glass-card">
              <div className="memory-settings-panel__file-dock-main">
                {!currentProject && recordScope === 'project' && (
                  <p className="settings-panel__muted">打开项目后可查看和编辑记忆文件。</p>
                )}
                {loading && <p className="settings-panel__muted">正在同步记忆文件…</p>}
                {!loading && (currentProject || recordScope === 'global') && files.length === 0 && (
                  <p className="settings-panel__muted">
                    暂无记忆文件，可打开目录创建 notes.md
                  </p>
                )}
                {!loading && files.length > 0 && (
                  <div className="memory-settings-panel__file-chip-list">
                    {files.slice(0, 3).map(file => (
                      <button
                        key={file.relPath}
                        type="button"
                        className="memory-settings-panel__file-chip"
                        onClick={() => void handleOpenFileEditor(file.relPath)}
                      >
                        <span className="memory-settings-panel__file-chip-head">
                          <span className="memory-settings-panel__file-chip-name">{file.relPath}</span>
                          {file.readOnly && <span className="memory-settings-panel__readonly-tag">只读</span>}
                        </span>
                        <span className="memory-settings-panel__file-chip-meta">
                          {formatBytes(file.size)}，{formatSettingsDateTime(file.mtimeMs)}
                        </span>
                      </button>
                    ))}
                    {files.length > 3 && (
                      <span className="memory-settings-panel__file-chip-more">
                        +{files.length - 3}
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>
          </section>

          <section aria-label="已学习的记忆">
            <div className="memory-settings-panel__heading-row">
              <h4 className="memory-settings-panel__section-title">已学习的记忆</h4>
              <span className="glass-chip">{recordScope === 'project' ? '项目' : '全局'}</span>
              <SettingsHelpTip content="主题条目可置顶或遗忘；待批准条目暂不进入检索与开局快照。" />
            </div>

            {recordsError && (
              <div className="settings-status settings-status--error">
                {recordsError}
              </div>
            )}

            {recordsLoading && <p className="settings-panel__muted">加载中…</p>}

            {!recordsLoading && recordScope === 'project' && !currentProject && (
              <p className="settings-panel__muted">请先打开工作区项目以查看项目记忆。</p>
            )}

            {!recordsLoading && records.length === 0 && (recordScope === 'global' || currentProject) && (
              <p className="settings-panel__muted">
                {recordScope === 'project' ? '当前项目还没有已学习的记忆。' : '还没有已学习的全局记忆。'}
              </p>
            )}

            <ul className="memory-settings-panel__record-list glass-card">
              {records.map((record, index) => (
                <li key={record.id} className="memory-settings-panel__record-item">
                  <div className="memory-settings-panel__record-main">
                    {(index === 0 || records[index - 1].relPath !== record.relPath) && <h5>{record.relPath}{record.location === 'inbox' ? '（待批准）' : record.location === 'archive' ? '（历史归档）' : ''}</h5>}
                    <p className="memory-settings-panel__record-content">{record.text}</p>
                    <div className="memory-settings-panel__record-meta">
                      <span className="memory-settings-panel__record-kind">
                        {RECORD_KIND_LABELS[record.kind]}
                      </span>
                      <span>{RECORD_EXPLICITNESS_LABELS[record.explicitness]}</span>
                      <span>证据 {record.evidenceCount} 条</span>
                      <span>最近观察：{formatSettingsDateTime(record.lastSeenAt)}</span>
                      {record.needsVerification && <span>需要核对</span>}
                      {record.pinned && <span>已置顶</span>}
                    </div>
                    {record.key && (
                      <details className="memory-settings-panel__record-details">
                        <summary>技术信息</summary>
                        <div className="memory-settings-panel__record-detail-row">
                          <span>标识</span>
                          <code className="memory-settings-panel__meta-code">{record.key}</code>
                        </div>
                      </details>
                    )}
                  </div>
                  <div className="memory-settings-panel__record-actions">
                    <Button label={record.pinned ? '取消置顶' : '置顶'} variant="secondary" size="sm" onClick={() => void updateEntry(record, 'pin')} isDisabled={forgettingId !== null}>{record.pinned ? '取消置顶' : '置顶'}</Button>
                    {record.location === 'inbox' && (
                      <>
                        <Button label="批准" variant="secondary" size="sm" onClick={() => void updateEntry(record, 'approve')} isDisabled={forgettingId !== null}>批准</Button>
                        <Button label="拒绝" variant="secondary" size="sm" onClick={() => void updateEntry(record, 'reject')} isDisabled={forgettingId !== null}>拒绝</Button>
                      </>
                    )}
                    <Button
                      label={forgettingId === record.id ? '忘记中…' : '忘记'}
                      variant="ghost"
                      size="sm"
                      type="button"
                      className="memory-settings-panel__forget-btn"
                      onClick={() => void handleForgetRecord(record)}
                      isDisabled={forgettingId !== null}
                    >
                      {forgettingId === record.id ? '忘记中…' : '忘记'}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </section>

          <details className="memory-settings-panel__advanced glass-card">
            <summary>高级：预览、索引与技术信息</summary>
            <div className="memory-settings-panel__advanced-body">
              {stats?.diagnostic && <p role="alert">{stats.diagnostic}</p>}
              {stats && stats.indexStatus !== 'ok' && <p role="alert">{stats.indexStatus === 'dirty' ? '索引待重建' : '索引不可用，使用文件检索'}</p>}
              {!!stats?.ledgerBadLines && <p role="alert">账本存在 {stats.ledgerBadLines} 个坏行，请检查原文件；坏行已保留。</p>}

              <h5 className="memory-settings-panel__advanced-title">开局记忆预览</h5>
              <p className="settings-panel__muted">全局 {preview?.globalCoreCount ?? 0} 条，项目 {preview?.projectCoreCount ?? 0} 条，预算外 {preview?.omittedCoreCount ?? 0} 条</p>
              <pre className="memory-settings-panel__preview">{preview?.text ?? '暂无开局记忆'}</pre>

              <h5 className="memory-settings-panel__advanced-title">维护</h5>
              <div className="memory-settings-panel__advanced-actions">
                <Button
                  label="重建索引"
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => void handleReconcile()}
                  isDisabled={(!currentProject && recordScope === 'project') || loading}
                >
                  重建索引
                </Button>
                <Button
                  label="清除操作摘要"
                  variant="secondary"
                  size="sm"
                  type="button"
                  isDisabled={!currentProject || stats?.readOnly}
                  onClick={() => void (async () => {
                    const response = await confirmDialog({ type: 'warning', title: '清除操作摘要', message: '永久清除当前项目的操作摘要？', detail: '不影响已保存的主题记忆。', buttons: ['取消', '清除'], defaultId: 0, cancelId: 0 })
                    if (response !== 1) return
                    try { await window.api.invoke('memory:clear-episodic'); await loadMemoryData(); await refreshPreview() }
                    catch (err) { setError(err instanceof Error ? err.message : '清除摘要失败') }
                  })()}
                >
                  清除操作摘要
                </Button>
              </div>
              {files.filter(file => file.needsOrganization).map(file => (
                <div key={file.relPath} className="memory-settings-panel__advanced-row">
                  <span className="settings-panel__muted">{file.relPath} 条目较多，建议整理。</span>
                  <Button label={`立即整理 ${file.relPath}`} variant="secondary" size="sm" onClick={() => void organizeFile(file.relPath)} isDisabled={file.readOnly}>立即整理</Button>
                </div>
              ))}
              {legacy.map(dir => (
                <div key={dir.oldHash} className="memory-settings-panel__advanced-row">
                  <span className="settings-panel__muted">未关联的旧记忆：<code className="memory-settings-panel__meta-code">{dir.oldHash}</code>，{dir.fileCount} 个文件</span>
                  <Button label={`删除旧记忆 ${dir.oldHash}`} variant="secondary" size="sm" onClick={() => void (async () => {
                    const response = await confirmDialog({ type: 'warning', title: '删除旧记忆', message: `永久删除未关联目录 ${dir.oldHash}？`, buttons: ['取消', '删除'], defaultId: 0, cancelId: 0 })
                    if (response !== 1) return
                    try { await window.api.invoke('memory:delete-legacy', { oldHash: dir.oldHash }); setLegacy(await window.api.invoke('memory:list-legacy')) }
                    catch (err) { setError(err instanceof Error ? err.message : '删除失败') }
                  })()}>删除</Button>
                </div>
              ))}

              <h5 className="memory-settings-panel__advanced-title">技术信息</h5>
              {currentProject && (
                <div className="memory-settings-panel__meta-item">
                  <span className="memory-settings-panel__meta-label">工作区</span>
                  <span className="memory-settings-panel__meta-workspace" title={currentProject}>
                    {currentProject}
                  </span>
                </div>
              )}
              {stats && (
                <>
                  <div className="memory-settings-panel__meta-item">
                    <span className="memory-settings-panel__meta-label">scopeId</span>
                    <code className="memory-settings-panel__meta-code">{stats.scopeId}</code>
                  </div>
                  <div className="memory-settings-panel__meta-item memory-settings-panel__meta-item--path">
                    <span className="memory-settings-panel__meta-label">目录</span>
                    <code className="memory-settings-panel__meta-path" title={stats.scopeDir}>
                      {stats.scopeDir}
                    </code>
                    <Button
                      label="复制完整路径"
                      variant="ghost"
                      size="sm"
                      type="button"
                      className="memory-settings-panel__copy-btn"
                      onClick={handleCopyScopePath}
                    >
                      复制
                    </Button>
                  </div>
                </>
              )}
            </div>
          </details>
        </SettingsPage>
      </div>

      {fileEditorOpen && (
        <Dialog
          className="glass-dialog memory-file-dialog"
          isOpen={fileEditorOpen}
          onOpenChange={nextOpen => {
            if (!nextOpen) void handleCloseFileEditor()
          }}
          purpose="form"
          padding={0}
          width="min(1080px, calc(100vw - 48px))"
          maxHeight="min(86vh, 760px)"
          aria-labelledby="memory-file-dialog-title"
        >
          <header className="memory-file-dialog__header">
            <div className="memory-file-dialog__title-group">
              <h3 id="memory-file-dialog-title" className="memory-file-dialog__title">
                编辑记忆文件
              </h3>
              <p className="settings-panel__muted memory-file-dialog__subtitle">
                手写记录写入 notes.md；只读视图不可编辑
              </p>
            </div>
            <div className="memory-file-dialog__actions">
              <Button
                label="打开记忆目录"
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => void handleOpenDir(recordScope)}
                isDisabled={!currentProject && recordScope === 'project'}
              >
                打开目录
              </Button>
              <IconButton
                label="关闭编辑器"
                icon={<CloseIcon size={16} />}
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => void handleCloseFileEditor()}
              />
            </div>
          </header>

          {error && (
            <div className="settings-status settings-status--error memory-file-dialog__error">
              {error}
            </div>
          )}

          <div className="memory-file-dialog__body">
            <div className="memory-settings-panel__workspace">
              <aside className="memory-settings-panel__file-list" aria-label="记忆文件列表">
                {loading && <p className="settings-panel__muted">加载中…</p>}
                {!loading && currentProject && files.length === 0 && (
                  <p className="settings-panel__muted memory-settings-panel__file-empty">
                    暂无记忆文件，可打开目录创建 notes.md
                  </p>
                )}
                {files.map(file => (
                  <ClickableCard
                    key={file.relPath}
                    label={file.relPath}
                    variant="transparent"
                    padding={0}
                    width="100%"
                    className={`memory-settings-panel__file-item${
                      selectedPath === file.relPath ? ' memory-settings-panel__file-item--active' : ''
                    }`}
                    onClick={() => void handleSelectFile(file.relPath)}
                  >
                    <span className="memory-settings-panel__file-title-row">
                      <span className="memory-settings-panel__file-title">{file.relPath}</span>
                      {file.readOnly && <span className="memory-settings-panel__readonly-tag">只读</span>}
                      {selectedPath === file.relPath && isDirty && (
                        <span className="settings-panel__status settings-panel__status--error">
                          未保存
                        </span>
                      )}
                    </span>
                    <span className="memory-settings-panel__file-meta">
                      {formatBytes(file.size)}，{formatSettingsDateTime(file.mtimeMs)}
                    </span>
                  </ClickableCard>
                ))}
              </aside>

              <div className="memory-settings-panel__editor">
                {selectedPath ? (
                  <>
                    <div className="memory-settings-panel__editor-toolbar">
                      <div className="memory-settings-panel__editor-title-group">
                        <span className="memory-settings-panel__editor-path" title={selectedPath}>
                          {selectedPath}
                        </span>
                        {selectedFile?.readOnly && (
                          <span className="glass-chip">只读</span>
                        )}
                        {selectedFile && (
                          <span className="memory-settings-panel__editor-meta">
                            {formatBytes(selectedFile.size)}，{formatSettingsDateTime(selectedFile.mtimeMs)}
                          </span>
                        )}
                      </div>
                      {isDirty && (
                        <span className="settings-panel__status settings-panel__status--error">
                          未保存
                        </span>
                      )}
                      <Button
                        label={saving ? '保存中…' : '保存'}
                        variant="primary"
                        size="sm"
                        type="button"
                        className="memory-settings-panel__editor-save"
                        onClick={() => void handleSave()}
                        isDisabled={saving || !isDirty || selectedFile?.readOnly}
                      >
                        {saving ? '保存中…' : '保存'}
                      </Button>
                    </div>
                    <div className="memory-settings-panel__textarea-shell">
                      <TextArea
                        label="记忆文件内容"
                        isLabelHidden
                        className="memory-settings-panel__textarea"
                        value={content}
                        isDisabled={selectedFile?.readOnly}
                        onChange={value => setContent(value)}
                        hasSpellCheck={false}
                        width="100%"
                      />
                    </div>
                    <div className="memory-settings-panel__editor-footer" aria-live="polite">
                      {status && <span className="settings-panel__status">{status}</span>}
                      {!status && isDirty && (
                        <span className="settings-panel__status settings-panel__status--error">
                          有未保存的更改
                        </span>
                      )}
                      {!status && !isDirty && (
                        <span className="settings-panel__muted">已同步</span>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="memory-settings-panel__editor-empty">
                    <p className="settings-panel__muted settings-panel__muted--center">
                      {currentProject ? '选择文件查看或编辑' : '打开项目后可编辑记忆'}
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
        </Dialog>
      )}
    </SettingsGlassPanel>
  )
}
