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
  PermissionBehavior,
  PermissionRuleDto,
  PermissionUpsertParams
} from '../../../shared/permissions/types'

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
      const list = await window.api.invoke('permission:list', {})
      setRules(list)
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载权限规则失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadRules()
  }, [loadRules])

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
