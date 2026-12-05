/**
 * PermissionsSettingsPanel — 权限规则管理面板
 *
 * 列出当前项目的项目级规则 + 全局规则，支持：
 * - 查看规则详情（工具名、行为、匹配条件、范围）
 * - 删除单条规则
 * - 新增规则（简易表单）
 */
import React, { useCallback, useEffect, useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { TextInput } from '@astryxdesign/core/TextInput'
import { confirmDialog } from '../confirm/confirmDialog'
import {
  SettingsCard,
  SettingsCardRow,
  SettingsGlassPanel,
  SettingsPage,
  SettingsSelect
} from './settingsKit'
import type {
  LegacyPermissionInspectItem,
  LegacyPermissionInspectResult,
  PermissionBehavior,
  PermissionRuleDto,
  PermissionUpsertParams
} from '../../../shared/permissions/types'
import type { WorkspaceTrustStatus } from '../../../shared/workspace/types'

type BehaviorLabel = '允许' | '拒绝'
const BEHAVIOR_LABEL: Record<PermissionBehavior, BehaviorLabel> = {
  allow: '允许',
  deny: '拒绝'
}

interface PermissionRuleDraft {
  toolName: string
  behavior: PermissionBehavior
  scope: 'global' | 'project'
  commandPrefix: string
}

export function permissionRulePreview(draft: PermissionRuleDraft): string {
  const action = BEHAVIOR_LABEL[draft.behavior]
  const scope = draft.scope === 'project' ? '本项目' : '全局'
  const prefix = draft.commandPrefix.trim()
  if (draft.toolName === 'bash') {
    return prefix
      ? `${action}${scope}中前缀为“${prefix}”的 Bash 命令`
      : `${action}${scope}的所有 Bash 命令`
  }
  if (draft.toolName === '*') return `${action}${scope}的所有工具调用`
  return `${action}${scope}的所有 ${draft.toolName} 工具调用`
}

function needsBroadAllowConfirmation(draft: PermissionRuleDraft): boolean {
  return draft.behavior === 'allow' && (draft.toolName !== 'bash' || !draft.commandPrefix.trim())
}

function ruleConditions(rule: PermissionRuleDto): string[] {
  const parts: string[] = []
  if (rule.commandPrefix) parts.push(`前缀：${rule.commandPrefix}`)
  if (rule.commandRegex) parts.push(`正则：${rule.commandRegex}`)
  if (rule.filePath) parts.push(`路径：${rule.filePath}`)
  if (rule.description && !rule.description.includes(rule.toolName)) {
    parts.push(rule.description)
  }
  return parts
}

export const PermissionsSettingsPanel: React.FC = () => {
  const [rules, setRules] = useState<PermissionRuleDto[]>([])
  const [trustStatus, setTrustStatus] = useState<WorkspaceTrustStatus | null>(null)
  const [trustUpdating, setTrustUpdating] = useState(false)
  const [legacyInspect, setLegacyInspect] = useState<LegacyPermissionInspectResult | null>(null)
  const [selectedLegacyIds, setSelectedLegacyIds] = useState<string[]>([])
  const [importingLegacy, setImportingLegacy] = useState(false)
  const [legacyNotice, setLegacyNotice] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // 新增规则表单
  const [toolName, setToolName] = useState('bash')
  const [behavior, setBehavior] = useState<PermissionBehavior>('allow')
  const [scope, setScope] = useState<'global' | 'project'>('project')
  const [commandPrefix, setCommandPrefix] = useState('')
  const [adding, setAdding] = useState(false)

  const loadRules = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [list, trustRaw, legacyRaw] = await Promise.all([
        window.api.invoke('permission:list', {}),
        window.api.invoke('workspace:get-trust', {}).catch(() => null),
        window.api.invoke('permission:inspect-legacy', {}).catch(() => null)
      ])
      setRules(Array.isArray(list) ? list : [])
      if (trustRaw && typeof trustRaw === 'object' && 'trusted' in trustRaw) {
        setTrustStatus(trustRaw)
      } else {
        setTrustStatus(null)
      }
      if (legacyRaw && typeof legacyRaw === 'object' && 'exists' in legacyRaw) {
        setLegacyInspect(legacyRaw)
        setSelectedLegacyIds(prev => {
          const valid = new Set(
            (legacyRaw.items ?? []).filter(item => !item.alreadyExists).map(item => item.id)
          )
          return prev.filter(id => valid.has(id))
        })
      } else {
        setLegacyInspect(null)
        setSelectedLegacyIds([])
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载权限规则失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadRules()
  }, [loadRules])

  const handleToggleTrust = async () => {
    if (!trustStatus?.workspaceRoot) return
    const nextTrusted = !trustStatus.trusted
    setError(null)
    setTrustUpdating(true)
    try {
      const updated = await window.api.invoke('workspace:set-trust', {
        workspaceRoot: trustStatus.workspaceRoot,
        trusted: nextTrusted
      })
      setTrustStatus(updated)
      setLegacyNotice(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新工作区信任状态失败')
    } finally {
      setTrustUpdating(false)
    }
  }

  const handleApproveMcp = async () => {
    if (!trustStatus?.workspaceRoot || !trustStatus.pendingMcpConfigFingerprint) return
    const { workspaceRoot, pendingMcpConfigFingerprint } = trustStatus
    setTrustUpdating(true)
    setError(null)
    try {
      const choice = await confirmDialog({
        type: 'warning',
        title: '允许启动项目 MCP 服务？',
        message: 'Nova 会按照当前 .nova/mcp.json 启动本地进程。',
        detail: '请先核对配置里的程序和参数。配置有变化时，需要再次确认。',
        buttons: ['取消', '允许此配置'],
        defaultId: 0,
        cancelId: 0
      })
      if (choice !== 1) return
      setTrustStatus(await window.api.invoke('workspace:set-trust', {
        workspaceRoot, trusted: true, mcpConfigFingerprint: pendingMcpConfigFingerprint
      }))
    } catch (err) {
      const updated = await window.api.invoke('workspace:get-trust', { workspaceRoot }).catch(() => null)
      if (updated) setTrustStatus(updated)
      setError(err instanceof Error ? err.message : '确认 MCP 配置失败')
    } finally {
      setTrustUpdating(false)
    }
  }

  const toggleLegacySelection = (id: string) => {
    setSelectedLegacyIds(prev =>
      prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]
    )
  }

  const formatLegacyItemSummary = (item: LegacyPermissionInspectItem): string => {
    const parts: string[] = [`${BEHAVIOR_LABEL[item.behavior]} ${item.toolName}`]
    if (item.commandPrefix) parts.push(`前缀：${item.commandPrefix}`)
    if (item.commandRegex) parts.push(`正则：${item.commandRegex}`)
    if (item.filePath) parts.push(`路径：${item.filePath}`)
    return parts.join(' · ')
  }

  const handleImportLegacy = async () => {
    if (!trustStatus?.trusted || selectedLegacyIds.length === 0) return
    const choice = await confirmDialog({
      type: 'warning',
      title: '导入选中的旧项目权限？',
      message: `将把 ${selectedLegacyIds.length} 条旧项目规则导入当前项目的 Nova 用户配置目录（仅本项目生效）。`,
      detail: '仓库内的 .nova/permissions.json 不会自动生效，也不会被修改。',
      buttons: ['取消', '确认导入'],
      defaultId: 0,
      cancelId: 0
    })
    if (choice !== 1) return

    setError(null)
    setLegacyNotice(null)
    setImportingLegacy(true)
    try {
      const result = await window.api.invoke('permission:import-legacy', {
        projectPath: legacyInspect?.projectPath ?? trustStatus.workspaceRoot,
        selectedRuleIds: selectedLegacyIds
      })
      if (result.parseError) {
        setError(result.parseError)
      } else {
        const parts: string[] = [`已导入 ${result.imported.length} 条`]
        if (result.skippedDuplicateIds.length > 0) {
          parts.push(`跳过重复 ${result.skippedDuplicateIds.length} 条`)
        }
        if (result.rejectedIds.length > 0) {
          parts.push(`拒绝无效 ${result.rejectedIds.length} 条`)
        }
        setLegacyNotice(parts.join('，'))
        setSelectedLegacyIds([])
        await loadRules()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入旧项目权限失败')
    } finally {
      setImportingLegacy(false)
    }
  }

  const handleAdd = async () => {
    setError(null)
    setAdding(true)
    try {
      const draft = { toolName, behavior, scope, commandPrefix }
      if (needsBroadAllowConfirmation(draft)) {
        const choice = await confirmDialog({
          type: 'warning',
          title: '添加宽范围允许规则？',
          message: permissionRulePreview(draft),
          detail: '保存后，匹配的操作将自动允许。',
          buttons: ['取消', '添加规则'],
          defaultId: 0,
          cancelId: 0
        })
        if (choice !== 1) return
      }
      const params: PermissionUpsertParams = {
        toolName: toolName.trim() || '*',
        behavior,
        scope
      }
      if (toolName === 'bash' && commandPrefix.trim()) {
        params.commandPrefix = commandPrefix.trim()
      }
      params.description = permissionRulePreview(draft)
      await window.api.invoke('permission:upsert', params)
      setCommandPrefix('')
      await loadRules()
    } catch (err) {
      setError(err instanceof Error ? err.message : '新增规则失败')
    } finally {
      setAdding(false)
    }
  }

  const handleDelete = async (rule: PermissionRuleDto) => {
    const conditions = ruleConditions(rule)
    const choice = await confirmDialog({
      type: 'warning',
      title: '删除权限规则？',
      message: `将删除${rule.scope === 'project' ? '项目' : '全局'}规则：${BEHAVIOR_LABEL[rule.behavior]} ${rule.toolName}。`,
      detail: conditions.length > 0 ? `匹配条件：${conditions.join('；')}` : '该规则对此工具的所有调用生效。',
      buttons: ['取消', '删除'],
      defaultId: 0,
      cancelId: 0
    })
    if (choice !== 1) return
    try {
      await window.api.invoke('permission:delete', { ruleId: rule.id })
      await loadRules()
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除规则失败')
    }
  }

  return (
    <SettingsGlassPanel className="permissions-settings-panel">
      <div className="settings-panel__scroll">
        <SettingsPage>
          {trustStatus?.workspaceRoot && (
            <SettingsCard
              title="工作区信任"
              description="新工作区默认按受限态运行，关闭项目 Skill 覆写与项目级自动配置；信任本身不授予工具许可。"
              aside={
                <span className={`glass-chip ${trustStatus.trusted ? 'glass-chip--success' : ''}`}>
                  {trustStatus.trusted ? '已信任' : '受限'}
                </span>
              }
            >
              <SettingsCardRow
                label={<code>{trustStatus.workspaceRoot}</code>}
                description={
                  !trustStatus.trusted && trustStatus.detectedProjectConfigs.length > 0
                    ? `受限态已拦截项目配置：${trustStatus.detectedProjectConfigs.join('、')}`
                    : trustStatus.trusted
                      ? '已启用该项目的工作区 Skill 与项目规则配置，可随时撤销。'
                      : '当前工作区处于受限态，正常聊天与显式工具审批仍可使用。'
                }
                control={
                  <Button
                    label={trustStatus.trusted ? '撤销信任' : '信任此工作区'}
                    variant={trustStatus.trusted ? 'ghost' : 'primary'}
                    size="sm"
                    onClick={() => void handleToggleTrust()}
                    isDisabled={trustUpdating}
                  >
                    {trustUpdating ? '更新中…' : trustStatus.trusted ? '撤销信任' : '信任此工作区'}
                  </Button>
                }
              />
              {trustStatus.pendingMcpConfigFingerprint && (
                <SettingsCardRow
                  label={<code>.nova/mcp.json</code>}
                  description="确认当前配置后才能启动项目 MCP 服务。"
                  control={
                    <Button label="确认 MCP 配置" size="sm" onClick={() => void handleApproveMcp()} isDisabled={trustUpdating}>
                      确认 MCP 配置
                    </Button>
                  }
                />
              )}
            </SettingsCard>
          )}

          {legacyInspect?.exists && (
            <SettingsCard
              title="旧项目权限文件审阅"
              description="检测到仓库内的 .nova/permissions.json。该文件不再自动生效，可在信任工作区后按需挑选并导入为本项目规则。"
              aside={
                <Button
                  label="导入所选"
                  variant="primary"
                  size="sm"
                  onClick={() => void handleImportLegacy()}
                  isDisabled={
                    importingLegacy ||
                    !trustStatus?.trusted ||
                    selectedLegacyIds.length === 0 ||
                    Boolean(legacyInspect.parseError)
                  }
                >
                  {importingLegacy ? '导入中…' : `导入所选 (${selectedLegacyIds.length})`}
                </Button>
              }
            >
              {legacyInspect.parseError && (
                <div className="settings-status settings-status--error">{legacyInspect.parseError}</div>
              )}
              {!legacyInspect.parseError && !trustStatus?.trusted && (
                <span className="settings-help">需先信任当前工作区后才可导入旧项目权限条目。</span>
              )}
              {!legacyInspect.parseError && legacyInspect.rejectedCount > 0 && (
                <span className="settings-help">
                  已忽略 {legacyInspect.rejectedCount} 条损坏或作用域不符（如 global / 跨项目）的记录。
                </span>
              )}
              {!legacyInspect.parseError && legacyInspect.items.length === 0 && (
                <span className="settings-help">没有可导入的有效项目级权限规则。</span>
              )}
              {!legacyInspect.parseError &&
                legacyInspect.items.map(item => (
                  <SettingsCardRow
                    key={item.id}
                    label={
                      <label className="perm-rule__label">
                        <input
                          type="checkbox"
                          checked={selectedLegacyIds.includes(item.id)}
                          disabled={item.alreadyExists || !trustStatus?.trusted || importingLegacy}
                          onChange={() => toggleLegacySelection(item.id)}
                        />
                        <span>{formatLegacyItemSummary(item)}</span>
                        {item.alreadyExists && <span className="glass-chip">已存在</span>}
                      </label>
                    }
                    description={item.description}
                    control={null}
                  />
                ))}
              {legacyNotice && <div className="settings-status">{legacyNotice}</div>}
            </SettingsCard>
          )}

          <SettingsCard
            title="新增规则"
            description="项目级规则优先于全局规则"
          >
            <div className="perm-rule-form">
              <SettingsSelect
                label="工具"
                isLabelHidden
                options={[
                  { value: 'bash', label: 'bash' },
                  { value: 'write', label: 'write' },
                  { value: 'edit', label: 'edit' },
                  { value: '*', label: '所有工具 (*)' }
                ]}
                value={toolName}
                onChange={value => {
                  setToolName(value)
                  setCommandPrefix('')
                }}
                width={120}
                isDisabled={adding}
              />
              <SettingsSelect
                label="行为"
                isLabelHidden
                options={[
                  { value: 'allow', label: '允许' },
                  { value: 'deny', label: '拒绝' }
                ]}
                value={behavior}
                onChange={value => setBehavior(value as PermissionBehavior)}
                width={100}
                isDisabled={adding}
              />
              <SettingsSelect
                label="范围"
                isLabelHidden
                options={[
                  { value: 'project', label: '本项目' },
                  { value: 'global', label: '全局' }
                ]}
                value={scope}
                onChange={value => setScope(value as 'global' | 'project')}
                width={110}
                isDisabled={adding}
              />
              {toolName === 'bash' && (
                <TextInput
                  label="命令前缀"
                  isLabelHidden
                  value={commandPrefix}
                  onChange={value => setCommandPrefix(value)}
                  placeholder="命令前缀，如 npm install"
                  isDisabled={adding}
                />
              )}
              <Button
                label={adding ? '添加中…' : '添加'}
                variant="primary"
                size="sm"
                onClick={() => void handleAdd()}
                isDisabled={adding}
              >
                {adding ? '添加中…' : '添加'}
              </Button>
            </div>
            <p className="perm-rule-preview">将添加：{permissionRulePreview({ toolName, behavior, scope, commandPrefix })}</p>
          </SettingsCard>

          <SettingsCard
            title="生效规则"
            helpTip="在授权提示中选择永久允许时，规则也会自动保存在此处。"
            aside={
              <>
                <span className="glass-chip">{rules.length} 条</span>
                <Button
                  label={loading ? '刷新中…' : '刷新'}
                  variant="ghost"
                  size="sm"
                  onClick={() => void loadRules()}
                  isDisabled={loading}
                >
                  {loading ? '刷新中…' : '刷新'}
                </Button>
              </>
            }
          >
            {loading && (
              <span className="settings-help">加载中…</span>
            )}
            {!loading && rules.length === 0 && (
              <span className="settings-help">暂无持久化规则</span>
            )}
            {!loading &&
              rules.map(rule => {
                const conditions = ruleConditions(rule)
                return (
                  <SettingsCardRow
                    key={rule.id}
                    label={
                      <span className="perm-rule__label">
                        <span className={`glass-chip ${rule.behavior === 'allow' ? 'glass-chip--success' : 'glass-chip--danger'}`}>
                          {BEHAVIOR_LABEL[rule.behavior]}
                        </span>
                        <code className="perm-rule__tool">{rule.toolName}</code>
                        <span className="glass-chip">{rule.scope === 'project' ? '项目' : '全局'}</span>
                      </span>
                    }
                    description={
                      conditions.length > 0 ? (
                        <span className="perm-rule__conditions">
                          {conditions.map(part => <span key={part}>{part}</span>)}
                        </span>
                      ) : undefined
                    }
                    control={
                      <Button
                        label={`删除 ${rule.toolName} 规则`}
                        variant="ghost"
                        size="sm"
                        className="perm-rule__delete"
                        onClick={() => void handleDelete(rule)}
                      >
                        删除
                      </Button>
                    }
                  />
                )
              })}
          </SettingsCard>

          {error && (
            <div className="settings-status settings-status--gap settings-status--error">{error}</div>
          )}
        </SettingsPage>
      </div>
    </SettingsGlassPanel>
  )
}
