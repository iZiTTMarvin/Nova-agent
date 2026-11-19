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
    group: '添加' | '工作模式'
    description?: string
    icon: React.ReactNode
    active?: boolean
    activate: () => void
  }
}

type PickerView = 'root' | 'files' | 'skills'

const MODE_OPTIONS: ModeOption[] = [
  {
    id: 'default',
    name: '默认模式',
    desc: '按当前权限执行任务',
    icon: <HandIcon size={14} />
  },
  {
    id: 'plan',
    name: '计划模式',
    desc: '分析项目并拟定计划，确认后执行',
    icon: <PlanIcon size={14} />
  },
  {
    id: 'pilot',
    name: '领航模式',
    desc: '先拆解复杂任务，再分步推进',
    icon: <SparklesIcon size={14} />
  }
]

export const ModeSwitch: React.FC<ModeSwitchProps> = ({
  supportsVision = false,
  fileTrigger,
  skillTrigger,
  onSelectImage,
  onSelectTriggerItem
}) => {
  const currentMode = useSettingsStore(state => state.currentMode)
  const setMode = useSettingsStore(state => state.setMode)
  const dismissPilotEntryGuide = useSettingsStore(state => state.dismissPilotEntryGuide)
  const [isOpen, setIsOpen] = useState(false)
  const [view, setView] = useState<PickerView>('root')
  const [switchError, setSwitchError] = useState<string | null>(null)

  const activeOption = MODE_OPTIONS.find(option => option.id === currentMode) ?? MODE_OPTIONS[0]
  const activeChip = currentMode === 'plan'
    ? { label: '计划', className: 'mode-switch__chip--plan' }
    : currentMode === 'pilot'
      ? { label: '领航', className: 'mode-switch__chip--pilot' }
      : null

  const changeMode = useCallback(async (mode: Mode): Promise<void> => {
    const leavingPilot = currentMode === 'pilot' && mode === 'default'
    await setMode(mode)
    if (leavingPilot) dismissPilotEntryGuide()
  }, [currentMode, dismissPilotEntryGuide, setMode])

  const handleModeSelect = useCallback(async (option: ModeOption): Promise<void> => {
    if (currentMode === option.id) {
      setIsOpen(false)
      return
    }
    setSwitchError(null)
    try {
      await changeMode(option.id)
      setIsOpen(false)
    } catch (error) {
      setSwitchError(error instanceof Error ? error.message : '切换模式失败')
      setIsOpen(true)
    }
  }, [changeMode, currentMode])

  const openMenu = useCallback(() => {
    setSwitchError(null)
    setView('root')
    setIsOpen(true)
  }, [])

  const handleExitMode = useCallback(async (): Promise<void> => {
    setSwitchError(null)
    try {
      await changeMode('default')
      setIsOpen(false)
    } catch (error) {
      setSwitchError(error instanceof Error ? error.message : '退出模式失败')
      setIsOpen(true)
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
            setIsOpen(false)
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
    const items: AddItem[] = [
      ...additions,
      ...MODE_OPTIONS.map(option => ({
        id: `mode:${option.id}`,
        label: option.name,
        auxiliaryData: {
          group: '工作模式' as const,
          description: option.desc,
          icon: option.icon,
          active: option.id === currentMode,
          activate: () => { void handleModeSelect(option) }
        }
      }))
    ]
    const search = (query: string): AddItem[] => {
      const normalized = query.trim().toLowerCase()
      if (!normalized) return items
      return items.filter(item => `${item.id} ${item.label} ${item.auxiliaryData.description ?? ''}`.toLowerCase().includes(normalized))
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
            {data.active && <CheckSmallIcon size={16} aria-hidden="true" />}
          </span>
        )
      },
      onSelect: item => {
        const activate = (item as AddItem).auxiliaryData.activate
        activate()
        return ''
      }
    }
  }, [currentMode, fileTrigger, handleModeSelect, onSelectImage, onSelectTriggerItem, skillTrigger, supportsVision])

  const activeTrigger = view === 'files' ? fileTrigger : view === 'skills' ? skillTrigger : rootTrigger

  const handlePickerSelect = (item: ChatComposerTriggerItem): void => {
    if (view === 'root') {
      rootTrigger.onSelect(item)
      return
    }
    const trigger = view === 'files' ? fileTrigger : skillTrigger
    if (!trigger || !onSelectTriggerItem) return
    onSelectTriggerItem(trigger, item)
    setIsOpen(false)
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
          isOpen={isOpen}
          onOpenChange={open => {
            setIsOpen(open)
            setView('root')
            if (open) setSwitchError(null)
          }}
          hasCloseButton={false}
          content={isOpen && activeTrigger ? (
            <div className="astryx-trigger-menu composer-add-menu">
              <ComposerTriggerPicker
                key={view}
                trigger={activeTrigger}
                onSelect={handlePickerSelect}
                onBack={view === 'root' ? undefined : () => setView('root')}
              />
              {switchError && <div className="mode-switch__error" role="alert">{switchError}</div>}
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

      {activeChip && (
        <div data-testid="active-mode-chip" className={`mode-switch__chip ${activeChip.className}`}>
          <Button
            label={`当前为${activeChip.label}，切换工作模式`}
            variant="ghost"
            size="sm"
            icon={activeOption.icon}
            tooltip="切换工作模式"
            className="mode-switch__chip-main"
            onClick={openMenu}
          >
            <span className="mode-switch__chip-label">{activeChip.label}</span>
          </Button>
          <IconButton
            label={`退出 ${activeChip.label}`}
            variant="ghost"
            size="sm"
            icon={<CloseIcon size={12} />}
            className="mode-switch__chip-close"
            tooltip={`退出 ${activeChip.label}`}
            onClick={() => void handleExitMode()}
          />
        </div>
      )}
    </div>
  )
}
