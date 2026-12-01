import React from 'react'
import { Button } from '@astryxdesign/core/Button'
import { useWorkspaceStore } from '../stores/useWorkspaceStore'

/** 首次工作区拉取失败时的可重试提示；重试成功后由 init 清掉 */
export function WorkspaceInitError(): React.ReactNode {
  const initError = useWorkspaceStore(state => state.initError)
  const init = useWorkspaceStore(state => state.init)
  if (!initError) return null
  return (
    <div className="app-init-error" role="alert">
      <span>工作区加载失败：{initError}</span>
      <Button label="重试" variant="secondary" size="sm" onClick={() => void init()} />
    </div>
  )
}
