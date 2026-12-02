import React from 'react'
import { FolderIcon, GlobeIcon, UserCheckIcon } from '../../components/Icons'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { buildLauncherItems } from '../inspector/InspectorLauncher'
import type { SessionNetChangesView } from './useSessionNetChanges'

const NET_TITLE = '整个会话的净改动;审阅页按轮次查看'

/** 顶部入口行：变更审查 / 文件 / 浏览器，始终显示，点击一律在右栏打开详情。 */
export function OverviewEntries({ net }: { net: SessionNetChangesView }) {
  const openReview = useLayoutStore(state => state.openReview)
  const openFiles = useLayoutStore(state => state.openFiles)
  const openBrowserPane = useLayoutStore(state => state.openBrowserPane)

  const showNumbers = net.status === 'ready' && (net.fileCount > 0 || net.added > 0 || net.removed > 0)
  const reviewLabel = showNumbers
    ? `变更审查,${net.fileCount} 个文件,新增 ${net.added} 行,删除 ${net.removed} 行`
    : '变更审查'
  const reviewTitle = net.skippedCount > 0
    ? `${NET_TITLE};另有 ${net.skippedCount} 个文件因过大或被排除未生成快照`
    : NET_TITLE

  const openReviewEntry = () => {
    if (net.anchorMessageId) {
      openReview({ messageId: net.anchorMessageId })
      return
    }
    const item = buildLauncherItems(false).find(entry => entry.key === 'review')
    item?.open()
  }

  return (
    <div className="session-status__section session-status__entries" aria-label="总览入口">
      <button type="button" className="session-status__entry" aria-label={reviewLabel} title={reviewTitle} onClick={openReviewEntry}>
        <UserCheckIcon size={16} />
        <span>变更审查</span>
        {showNumbers && (
          <span className="session-status__stats">
            <span>+{net.added}</span>
            <span>−{net.removed}</span>
          </span>
        )}
      </button>
      <button type="button" className="session-status__entry" aria-label="文件" title="浏览当前工作区的全部文件" onClick={() => openFiles()}>
        <FolderIcon size={16} />
        <span>文件</span>
      </button>
      <button type="button" className="session-status__entry" aria-label="浏览器" title="在会话工作区打开网页" onClick={() => openBrowserPane(false)}>
        <GlobeIcon size={16} />
        <span>浏览器</span>
      </button>
    </div>
  )
}