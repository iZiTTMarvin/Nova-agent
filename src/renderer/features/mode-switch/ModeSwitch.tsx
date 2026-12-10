import React, { useCallback, useMemo, useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import { IconButton } from '@astryxdesign/core/IconButton'
import { Popover } from '@astryxdesign/core/Popover'
import type {
  ChatComposerTrigger,
  ChatComposerTriggerItem
} from '@astryxdesign/core/Chat'
import {
  HandIcon,
  PlanIcon,
  CheckSmallIcon,
  CloseIcon,
  FileIcon,
  ImageIcon,
  PlusIcon,
  SparklesIcon
} from '../../components/Icons'
import { useSettingsStore } from '../../stores/useSettingsStore'
import type { Mode } from '../../../shared/session/types'
import { ComposerTriggerPicker } from '../chat/ComposerTriggerPicker'
import './ModeSwitch.css'

interface ModeOption {
  id: Mode
  shortLabel: string
  name: string
  desc: string
  icon: React.ReactNode
}

interface ModeSwitchProps {
  supportsVision?: boolean
  fileTrigger?: ChatComposerTrigger
  skillTrigger?: ChatComposerTrigger
  onSelectImage?: () => void
  onSelectTriggerItem?: (trigger: ChatComposerTrigger, item: ChatComposerTriggerItem) => void
}

type AddItem = ChatComposerTriggerItem & {
  auxiliaryData: {
    group: '添加'
    description?: string
    icon: React.ReactNode
    activate: () => void
  }
}

type PickerView = 'root' | 'files' | 'skills'

const MODE_OPTIONS: ModeOption[] = [
  {
    id: 'default',
    shortLabel: '默认',
    name: '默认模式',
    desc: '按当前权限执行任务',
    icon: <HandIcon size={14} />
  },
  {
    id: 'plan',
    shortLabel: '计划',
    name: '计划模式',
    desc: '分析项目并拟定计划，确认后执行',
    icon: <PlanIcon size={14} />
  },
  {
    id: 'pilot',
    shortLabel: '领航',
    name: '领航模式',
    desc: '先拆解复杂任务，再分步推进',
    icon: <SparklesIcon size={14} />
  }
]

export const ModeSwitch: React.FC<ModeSwitchProps> = React.memo(({
  supportsVision = false,
  fileTrigger,
  skillTrigger,
  onSelectImage,
  onSelectTriggerItem
}) => {
  const currentMode = useSettingsStore(state => state.currentMode)
  const setMode = useSettingsStore(state => state.setMode)
  const dismissPilotEntryGuide = useSettingsStore(state => state.dismissPilotEntryGuide)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [modeMenuOpen, setModeMenuOpen] = useState(false)
  const [view, setView] = useState<PickerView>('root')
  const [switchError, setSwitchError] = useState<string | null>(null)

  const activeOption = MODE_OPTIONS.find(option => option.id === currentMode) ?? MODE_OPTIONS[0]
  const isNonDefaultMode = currentMode === 'plan' || currentMode === 'pilot'
  const chipClassName = currentMode === 'plan'
    ? 'mode-switch__chip--plan'
    : currentMode === 'pilot'
      ? 'mode-switch__chip--pilot'
      : 'mode-switch__chip--default'

  const changeMode = useCallback(async (mode: Mode): Promise<void> => {
    const leavingPilot = currentMode === 'pilot' && mode === 'default'
    await setMode(mode)
    if (leavingPilot) dismissPilotEntryGuide()
  }, [currentMode, dismissPilotEntryGuide, setMode])

  const handleModeSelect = useCallback(async (option: ModeOption): Promise<void> => {
    if (currentMode === option.id) {
      setModeMenuOpen(false)
      return
    }
    setSwitchError(null)
    try {
      await changeMode(option.id)
      setModeMenuOpen(false)
    } catch (error) {
      setSwitchError(error instanceof Error ? error.message : '切换模式失败')
      setModeMenuOpen(true)
    }
  }, [changeMode, currentMode])

  const handleExitMode = useCallback(async (): Promise<void> => {
    setSwitchError(null)
    try {
      await changeMode('default')
      setModeMenuOpen(false)
    } catch (error) {
      setSwitchError(error instanceof Error ? error.message : '退出模式失败')
      setModeMenuOpen(true)
    }
  }, [changeMode])

  const rootTrigger = useMemo<ChatComposerTrigger>(() => {
    const additions: AddItem[] = []
    if (fileTrigger) {
      additions.push({
        id: 'add:files',
        label: '引用文件',
        auxiliaryData: {
          group: '添加',
          description: '搜索并引用当前工作区文件',
          icon: <FileIcon size={14} />,
          activate: () => setView('files')
        }
      })
    }
    if (supportsVision && onSelectImage) {
      additions.push({
        id: 'add:image',
        label: '添加图片',
        auxiliaryData: {
          group: '添加',
          description: '将图片加入当前消息',
          icon: <ImageIcon size={14} />,
          activate: () => {
            setAddMenuOpen(false)
            onSelectImage()
          }
        }
      })
    }
    if (skillTrigger && onSelectTriggerItem) {
      additions.push({
        id: 'add:skills',
        label: '技能与命令',
        auxiliaryData: {
          group: '添加',
          description: '搜索技能与原生命令',
          icon: <SparklesIcon size={14} />,
          activate: () => setView('skills')
        }
      })
    }
    const search = (query: string): AddItem[] => {
      const normalized = query.trim().toLowerCase()
      if (!normalized) return additions
      return additions.filter(item => `${item.id} ${item.label} ${item.auxiliaryData.description ?? ''}`.toLowerCase().includes(normalized))
    }
    return {
      character: '+',
      searchSource: { bootstrap: () => search(''), search },
      menuLabel: '添加',
      emptySearchResultsText: '没有匹配的添加项',
      renderItem: item => {
        const data = (item as AddItem).auxiliaryData
        return (
          <span className="composer-add-item">
            <span className="composer-add-item__icon" aria-hidden="true">{data.icon}</span>
            <span className="composer-add-item__body">
              <span className="composer-add-item__label">{item.label}</span>
              {data.description && <span className="composer-add-item__desc">{data.description}</span>}
            </span>
          </span>
        )
      },
      onSelect: item => {
        const activate = (item as AddItem).auxiliaryData.activate
        activate()
        return ''
      }
    }
  }, [fileTrigger, onSelectImage, onSelectTriggerItem, skillTrigger, supportsVision])

  const activeTrigger = view === 'files' ? fileTrigger : view === 'skills' ? skillTrigger : rootTrigger

  const handlePickerSelect = (item: ChatComposerTriggerItem): void => {
    if (view === 'root') {
      rootTrigger.onSelect(item)
      return
    }
    const trigger = view === 'files' ? fileTrigger : skillTrigger
    if (!trigger || !onSelectTriggerItem) return
    onSelectTriggerItem(trigger, item)
    setAddMenuOpen(false)
    setView('root')
  }

  return (
    <div className="mode-switch">
      <div className="mode-switch__add">
        <Popover
          className="composer-action-popover"
          data-testid="composer-add-menu"
          label="添加"
          placement="above"
          alignment="start"
          isOpen={addMenuOpen}
          onOpenChange={open => {
            setAddMenuOpen(open)
            setView('root')
          }}
          hasCloseButton={false}
          content={addMenuOpen && activeTrigger ? (
            <div className="astryx-trigger-menu composer-add-menu">
              <ComposerTriggerPicker
                key={view}
                trigger={activeTrigger}
                onSelect={handlePickerSelect}
                onBack={view === 'root' ? undefined : () => setView('root')}
              />
            </div>
          ) : null}
        >
          <Button
            label="添加"
            variant="ghost"
            size="sm"
            isIconOnly
            icon={<PlusIcon size={16} />}
            tooltip="添加"
          />
        </Popover>
      </div>

      {/* 常驻工作模式入口：默认/计划/领航均可见，点击只展开 3 项工作模式 */}
      <div
        data-testid={isNonDefaultMode ? 'active-mode-chip' : undefined}
        className={`mode-switch__chip ${chipClassName}`}
      >
        <Popover
          className="composer-action-popover"
          data-testid="mode-switch-menu"
          label="工作模式"
          placement="above"
          alignment="start"
          isOpen={modeMenuOpen}
          onOpenChange={open => {
            setModeMenuOpen(open)
            if (open) setSwitchError(null)
          }}
          hasCloseButton={false}
          content={modeMenuOpen ? (
            <div className="mode-switch__menu" role="listbox" aria-label="工作模式">
              <div className="composer-picker__group">工作模式</div>
              {MODE_OPTIONS.map(option => {
                const selected = option.id === currentMode
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`composer-picker__option${selected ? ' composer-picker__option--active' : ''}`}
                    onMouseDown={event => {
                      event.preventDefault()
                    }}
                    onClick={() => void handleModeSelect(option)}
                  >
                    <span className="composer-add-item">
                      <span className="composer-add-item__icon" aria-hidden="true">{option.icon}</span>
                      <span className="composer-add-item__body">
                        <span className="composer-add-item__label">{option.name}</span>
                        <span className="composer-add-item__desc">{option.desc}</span>
                      </span>
                      {selected && <CheckSmallIcon size={16} aria-hidden="true" />}
                    </span>
                  </button>
                )
              })}
              {switchError && <div className="mode-switch__error" role="alert">{switchError}</div>}
            </div>
          ) : null}
        >
          <Button
            data-testid="mode-switch-trigger"
            label={`当前为${activeOption.name}，切换工作模式`}
            variant="ghost"
            size="sm"
            icon={activeOption.icon}
            tooltip={`${activeOption.name} · 切换工作模式`}
            className="mode-switch__chip-main"
          >
            <span className="mode-switch__chip-label">{activeOption.shortLabel}</span>
          </Button>
        </Popover>
        {isNonDefaultMode && (
          <IconButton
            label={`退出 ${activeOption.shortLabel}`}
            variant="ghost"
            size="sm"
            icon={<CloseIcon size={12} />}
            className="mode-switch__chip-close"
            tooltip={`退出 ${activeOption.shortLabel}`}
            onClick={() => void handleExitMode()}
          />
        )}
      </div>
    </div>
  )
})
