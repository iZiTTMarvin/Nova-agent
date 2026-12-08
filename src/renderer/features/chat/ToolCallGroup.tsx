/**
 * ToolCallGroup — 活动组：两段说话之间的思考与工具调用收成一行整句摘要
 *
 * 组头：各类动作的数量与真实存在的状态；展开后每项保留自己的状态与详情。
 * 文件与目录项保持“点击在右侧打开”的入口；其余项复用 ToolTraceRow 的参数/结果/错误详情。
 * 授权入口固定画在组头下方，组折叠时依然可见、只出现一次。
 */
import React, { useCallback, useRef, useState } from 'react'
import { ChevronIcon, FileIcon, FolderIcon } from '../../components/Icons'
import { FileTypeIcon } from './FileTypeIcon'
import { TurnProcessCollapsible } from './TurnProcessCollapsible'
import { ActivityScrollBox } from './ActivityScrollBox'
import { ToolTraceRow, selectAnchoredRequestFromList } from './ToolTraceRow'
import { InlinePermissionBar } from '../permissions/InlinePermissionBar'
import { useAgentStore } from '../../stores/useAgentStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { useFileTreeStore } from '../inspector/useFileTreeStore'
import {
  compactPathForTrace,
  getActivityHeadline,
  getRunningActivityHeadline,
  getReadPreviewLocation,
  getToolTraceActionChinese,
  resolveDirectoryTarget,
  splitFilePath
} from './toolTraceDisplay'
import {
  AWAITING_PERMISSION_LABEL,
  countToolOutcomes,
  formatToolOutcomeCounts,
  getToolOutcomeLabel,
  resolveToolOutcome
} from './toolOutcome'
import { useWorkspaceStore } from '../../stores/useWorkspaceStore'
import type { RendererToolBlock } from '../../stores/types'
import type { ActivityItem } from './turnProcessModel'
import './ToolCallGroup.css'

export interface ToolCallGroupProps {
  items: ActivityItem[]
  /** 稳定的组身份（首项身份），新项加入时不变 */
  groupId: string
  /** 用户未操作时的展开状态；回合进行中的末段活动组默认展开 */
  defaultOpen?: boolean
  /** 思考项由调用方渲染（需要回合级的活跃判定与计时上下文） */
  renderThinking?: (item: Extract<ActivityItem, { kind: 'block' }>) => React.ReactNode
  /** 当前助手消息正在生成：运行中的工具行显示流式态 */
  isGenerating?: boolean
  /** 展开状态按 key 保存在上层：组用 `group:${groupId}`，单项用 toolCallId；不传则组件自己保存 */
  traceOpen?: Readonly<Record<string, boolean>>
  onTraceOpenChange?: (key: string, open: boolean) => void
  sessionId?: string | null
}

export function groupOpenKey(groupId: string): string {
  return `group:${groupId}`
}

function FileBadgeOrIcon({ toolName, ext }: { toolName: string; ext: string }) {
  if (toolName === 'ls') {
    return <FolderIcon size={14} className="tool-call-group__item-icon tool-call-group__item-icon--folder" />
  }
  if (!ext) return <FileIcon size={14} className="tool-call-group__item-icon" />
  return <FileTypeIcon ext={ext} />
}

const FILE_TOOL_NAMES = new Set(['read', 'write', 'edit', 'save_plan'])

/** 轻量文件项用于直接打开；编辑与失败项保留可展开行，展示 diff 或原因。 */
const FileOrDirItem = React.memo(function FileOrDirItem({
  block,
  workspaceRoot
}: {
  block: RendererToolBlock
  workspaceRoot: string | null
}) {
  const args = block.arguments ?? {}
  const actionText = getToolTraceActionChinese(block.toolName)
  const outcome = resolveToolOutcome(block)
  const statusLabel = getToolOutcomeLabel(block.toolName, outcome)
  const status = statusLabel ? (
    <span className={`tool-call-group__item-status tool-call-group__item-status--${outcome}`}>
      {statusLabel}
    </span>
  ) : null

  if (block.toolName === 'ls') {
    const { filename, dir, relPath } = resolveDirectoryTarget((args.path as string) || '', workspaceRoot)
    const displayTarget = filename
    const openDir = (): void => {
      useLayoutStore.getState().openFiles()
      useFileTreeStore.getState().selectFile(null)
      if (relPath) {
        useFileTreeStore.getState().setExpanded(relPath, true)
      }
    }
    return (
      <div
        className="tool-call-group__item tool-call-group__item--clickable"
        onClick={openDir}
        role="button"
        tabIndex={0}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            openDir()
          }
        }}
        title={`在侧边栏查看目录 ${displayTarget}`}
      >
        <span className="tool-call-group__item-icon-slot" aria-hidden="true">
          <FileBadgeOrIcon toolName="ls" ext="" />
        </span>
        <span className="tool-call-group__item-action">{actionText}</span>
        <span className="tool-call-group__item-filename">{displayTarget}</span>
        {dir && filename ? <span className="tool-call-group__item-dirname">{dir}</span> : null}
        {status}
        <ChevronIcon size={12} direction="right" className="tool-call-group__item-chevron" />
      </div>
    )
  }

  const rawPath = (args.path as string) || (args.filePath as string) || ''
  const { filename, dir, ext } = splitFilePath(rawPath, workspaceRoot)
  const relPath = rawPath ? compactPathForTrace(rawPath, workspaceRoot) : ''
  const openFile = (): void => {
    if (!relPath) return
    useLayoutStore.getState().openFiles()
    useFileTreeStore.getState().selectFile(relPath, getReadPreviewLocation(block.toolName, args))
  }
  return (
    <div
      className="tool-call-group__item tool-call-group__item--clickable"
      onClick={openFile}
      role="button"
      tabIndex={0}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openFile()
        }
      }}
      title={`在侧边栏查看 ${filename || relPath}`}
    >
      <span className="tool-call-group__item-icon-slot" aria-hidden="true">
        <FileBadgeOrIcon toolName={block.toolName} ext={ext} />
      </span>
      <span className="tool-call-group__item-action">{actionText}</span>
      <span className="tool-call-group__item-filename">{filename || 'file'}</span>
      {dir ? <span className="tool-call-group__item-dirname">{dir}</span> : null}
      {status}
      <ChevronIcon size={12} direction="right" className="tool-call-group__item-chevron" />
    </div>
  )
})

export const ToolCallGroup: React.FC<ToolCallGroupProps> = React.memo(function ToolCallGroup({
  items,
  groupId,
  defaultOpen = false,
  renderThinking,
  isGenerating = false,
  traceOpen: controlledTraceOpen,
  onTraceOpenChange: controlledOnTraceOpenChange,
  sessionId
}) {
  const headerRef = useRef<HTMLButtonElement>(null)
  const [localTraceOpen, setLocalTraceOpen] = useState<Readonly<Record<string, boolean>>>({})
  const traceOpen = controlledTraceOpen ?? localTraceOpen
  const onTraceOpenChange = useCallback(
    (key: string, open: boolean) => {
      if (controlledOnTraceOpenChange) controlledOnTraceOpenChange(key, open)
      else setLocalTraceOpen(previous => ({ ...previous, [key]: open }))
    },
    [controlledOnTraceOpenChange]
  )
  const workspaceRoot = useWorkspaceStore(state => state.currentProjectPath)
  // 步骤框高度只是阅读偏好，随组件存活即可，不进持久化
  const [boxHeight, setBoxHeight] = useState<number | undefined>(undefined)
  const toolBlocks = items.flatMap(item => (item.kind === 'tool' ? [item.block] : []))
  const headlineEntries = items.map(item =>
    item.kind === 'tool'
      ? { toolName: item.block.toolName, arguments: item.block.arguments, status: item.block.status }
      : {}
  )
  const runningHeadline = isGenerating
    ? getRunningActivityHeadline(headlineEntries, workspaceRoot)
    : null
  const headline = runningHeadline
    ? `${runningHeadline.action} ${runningHeadline.target}`.trim()
    : getActivityHeadline(headlineEntries)
  const counts = countToolOutcomes(toolBlocks)

  // 授权请求只锚定到 toolCallIds 的最后一项；组负责渲染它，行内不再重复
  const anchoredRequest = useAgentStore(state => {
    for (const block of toolBlocks) {
      const matched = selectAnchoredRequestFromList(
        state.pendingPermissionRequests,
        state.pendingPermissionRequest,
        block.toolCallId
      )
      if (matched) return matched
    }
    return null
  })

  const openKey = groupOpenKey(groupId)
  // 用户操作优先；否则末段默认展开，单条变成分组时已展开的那一项也让组保持展开
  const isOpen =
    traceOpen[openKey] ??
    (defaultOpen || toolBlocks.some(block => traceOpen[block.toolCallId] === true))

  const statusParts = formatToolOutcomeCounts(counts)
  if (anchoredRequest) statusParts.push(AWAITING_PERMISSION_LABEL)
  const hasProblem = counts.failed > 0 || counts.incomplete > 0

  const renderItem = (item: ActivityItem): React.ReactNode => {
    if (item.kind === 'block') {
      return (
        <li key={`thinking-${item.index}`} className="tool-call-group__item-wrap">
          {renderThinking?.(item)}
        </li>
      )
    }
    const block = item.block
    const outcome = resolveToolOutcome(block)
    const isFileOrDir = FILE_TOOL_NAMES.has(block.toolName) || block.toolName === 'ls'
    // 流式 write/edit 的参数尚未成形，交给 ToolTraceRow 按原始 JSON 预览
    const isStreamingArgs = block.argumentsRaw !== undefined
    const showLightItem =
      isFileOrDir && block.toolName !== 'edit' && !isStreamingArgs && (outcome === 'running' || outcome === 'success')
    return (
      <li key={block.toolCallId} className="tool-call-group__item-wrap">
        {showLightItem ? (
          <FileOrDirItem block={block} workspaceRoot={workspaceRoot} />
        ) : (
          <ToolTraceRow
            toolCallId={block.toolCallId}
            name={block.toolName}
            {...(isStreamingArgs ? { argumentsRaw: block.argumentsRaw } : { args: block.arguments })}
            status={block.status}
            result={block.result}
            isLiveStreaming={isGenerating && block.status === 'running'}
            nestedActivities={block.nestedActivities}
            open={traceOpen[block.toolCallId] ?? false}
            onOpenChange={onTraceOpenChange}
            sessionId={sessionId}
            embedded
            permissionHandledByGroup
          />
        )}
      </li>
    )
  }

  return (
    <div className="tool-call-group" data-group-id={groupId}>
      <button
        ref={headerRef}
        type="button"
        className="tool-call-group__header"
        onClick={() => onTraceOpenChange(openKey, !isOpen)}
        aria-expanded={isOpen}
        title={headline}
      >
        <span className="tool-call-group__headline">
          {runningHeadline ? (
            <>
              <span className="tool-call-group__headline-action">{runningHeadline.action}</span>
              <span className="tool-call-group__headline-target">{runningHeadline.target}</span>
            </>
          ) : headline}
        </span>
        {statusParts.length > 0 && (
          <span
            className={`tool-call-group__outcome${hasProblem ? ' tool-call-group__outcome--problem' : ''}`}
          >
            {statusParts.join(' ')}
          </span>
        )}
        <ChevronIcon
          size={12}
          direction={isOpen ? 'down' : 'right'}
          className="tool-call-group__chevron"
        />
      </button>

      {anchoredRequest && (
        <div className="tool-call-group__permission">
          <InlinePermissionBar request={anchoredRequest} />
        </div>
      )}

      <TurnProcessCollapsible
        open={isOpen}
        className="tool-call-group__expandable"
        pinHeaderRef={headerRef}
      >
        <ActivityScrollBox
          total={items.length}
          follow={defaultOpen}
          height={boxHeight}
          onHeightChange={setBoxHeight}
        >
          {(start, end) => (
            <ul className="tool-call-group__list">{items.slice(start, end).map(renderItem)}</ul>
          )}
        </ActivityScrollBox>
      </TurnProcessCollapsible>
    </div>
  )
})
