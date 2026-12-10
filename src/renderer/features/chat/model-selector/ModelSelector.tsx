/**
 * Composer 模型选择器 — 扁平模型列表 + 搜索/服务商组件，思考强度合并于弹窗底部。
 *
 * 模型是会话级覆盖（无会话时写全局最近选择）；触发器后缀展示当前生效档位，
 * 与弹窗内滑条共用 useReasoningEffortState 同一解析源。
 */
import React, { useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { Popover } from '@astryxdesign/core/Popover'
import { useSettingsStore } from '../../../stores/useSettingsStore'
import { useWorkspaceStore } from '../../../stores/useWorkspaceStore'
import { getModelDisplayName, listSelectableModels } from '../../../../shared/config/llmRegistry'
import { REASONING_LABELS } from '../../../../shared/config/reasoning'
import { ChevronIcon } from '../../../components/Icons'
import { useReasoningEffortState } from '../ReasoningEffortPanel'
import { ModelPickerPanel } from './ModelPickerPanel'
import './ModelSelector.css'

export const ModelSelector: React.FC = React.memo(() => {
  const llmRegistry = useSettingsStore(state => state.llmRegistry)
  const openLlmSettings = useSettingsStore(state => state.openLlmSettings)
  const activeModelRef = useWorkspaceStore(state => state.activeModelRef)
  const [isOpen, setIsOpen] = useState(false)
  const effort = useReasoningEffortState()

  const hasModels = llmRegistry ? listSelectableModels(llmRegistry).length > 0 : false
  const displayName = llmRegistry ? getModelDisplayName(llmRegistry, activeModelRef ?? undefined) : null
  const effortLabel = effort.currentSessionId && effort.effectiveTier ? REASONING_LABELS[effort.effectiveTier] : null

  if (!hasModels) {
    return (
      <Button
        label="未配置"
        variant="ghost"
        size="sm"
        tooltip="配置模型"
        onClick={openLlmSettings}
        className="model-selector__trigger"
      />
    )
  }

  return (
    <Popover
      isOpen={isOpen}
      onOpenChange={setIsOpen}
      label="选择模型与思考强度"
      placement="above"
      alignment="end"
      width="min(300px, calc(100vw - 40px))"
      hasAutoFocus={false}
      hasLightDismiss={false}
      hasEscapeDismiss={false}
      hasCloseButton={false}
      data-testid="model-picker"
      className="model-selector"
      content={isOpen ? <ModelPickerPanel onClose={() => setIsOpen(false)} /> : null}
    >
      <span className="model-selector__anchor" data-model-selector>
        <Button
          label="切换模型"
          variant="ghost"
          size="sm"
          tooltip="切换模型"
          className="model-selector__trigger"
        >
          <span className="model-selector__content">
            <span className="model-selector__label">{displayName ?? '选择模型'}</span>
            {effortLabel && <span className="model-selector__effort">· {effortLabel}</span>}
            <ChevronIcon size={11} direction={isOpen ? 'up' : 'down'} aria-hidden="true" />
          </span>
        </Button>
      </span>
    </Popover>
  )
})