/**
 * DiagnosticsSettingsPanel — 诊断包导出面板
 *
 * 导出脱敏后的日志与系统信息 zip，供排查与反馈问题使用。
 */
import React, { useEffect, useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { readInlineUiUsage } from '../inline-ui/inlineUiDiagnostics'
import type { LearningUsageDiagnostics } from '../../../shared/learning/usage'
import {
  SettingsCard,
  SettingsCardRow,
  SettingsGlassPanel,
  SettingsPage
} from './settingsKit'

export const DiagnosticsSettingsPanel: React.FC = () => {
  const [exporting, setExporting] = useState(false)
  const [resultText, setResultText] = useState<string | null>(null)
  const [isError, setIsError] = useState(false)
  const [inlineUiUsage] = useState(() => readInlineUiUsage())
  const usageRows = Object.entries(inlineUiUsage)
    .filter(([, usage]) => usage.shown > 0 || usage.failed > 0)
    .sort(([a], [b]) => a.localeCompare(b))
  const [learningUsage, setLearningUsage] = useState<LearningUsageDiagnostics | null>(null)

  useEffect(() => {
    let active = true
    void window.api.invoke('learning:usage-diagnostics').then(result => {
      if (active) setLearningUsage(result)
    }).catch(() => undefined)
    return () => { active = false }
  }, [])

  const handleExport = async () => {
    setExporting(true)
    setResultText(null)
    setIsError(false)
    try {
      const result = await window.api.invoke('diagnostics:export')
      if (result.status === 'saved') {
        setResultText(`已成功导出至：${result.filePath}`)
        setIsError(false)
      } else if (result.status === 'cancelled') {
        setResultText(null)
      } else {
        setResultText(`导出失败：${result.error}`)
        setIsError(true)
      }
    } catch (err) {
      setResultText(`导出失败：${err instanceof Error ? err.message : String(err)}`)
      setIsError(true)
    } finally {
      setExporting(false)
    }
  }

  return (
    <SettingsGlassPanel className="diagnostics-settings-panel">
      <div className="settings-panel__scroll">
        <SettingsPage>
          <SettingsCard
            title="应用诊断"
            description="导出脱敏后的日志与环境信息"
          >
            <SettingsCardRow
              label="导出诊断日志包"
              helpTip="包含运行日志与系统信息，自动过滤敏感密钥与对话内容。"
              control={
                <Button
                  label={exporting ? '导出中…' : '导出诊断包'}
                  variant="secondary"
                  size="sm"
                  isDisabled={exporting}
                  onClick={() => void handleExport()}
                >
                  {exporting ? '导出中…' : '导出诊断包'}
                </Button>
              }
            />
            {resultText && (
              <div
                className={`settings-status ${isError ? 'settings-status--error' : 'settings-status--ok'}`}
                style={{ marginTop: '4px' }}
              >
                {resultText}
              </div>
            )}
          </SettingsCard>
          <SettingsCard
            title="学习小组件使用"
            description="本机统计，不上传"
            helpTip="仅记录组件类型与次数，不含脚本或对话内容。"
          >
            {learningUsage && (
              <>
                <SettingsCardRow
                  label="跨会话再次选择主题"
                  helpTip="统计跨会话重复选题次数，不记录主题内容。"
                  control={<span>{learningUsage.crossSessionRepeatSelections}</span>}
                />
                <SettingsCardRow
                  label="上下文压缩后再次选择主题"
                  helpTip="仅在同会话已完成该主题时计数。"
                  control={<span>{learningUsage.postCompactionRepeatSelections}</span>}
                />
              </>
            )}
            {usageRows.length === 0 ? (
              <p className="settings-status">还没有小组件使用记录。</p>
            ) : (
              <table aria-label="学习小组件本机使用记录">
                <thead><tr><th>组件类型</th><th>出现次数</th><th>解析失败</th></tr></thead>
                <tbody>
                  {usageRows.map(([type, usage]) => (
                    <tr key={type}><td>{type}</td><td>{usage.shown}</td><td>{usage.failed}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
          </SettingsCard>
        </SettingsPage>
      </div>
    </SettingsGlassPanel>
  )
}
