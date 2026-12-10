/**
 * 应用级设置 IPC（~/.nova/settings.json）
 */
import type { BrowserWindow } from 'electron'
import { dialog } from 'electron'
import { handle } from './secureIpc'
import { SETTINGS_GET, SETTINGS_SET, SETTINGS_PICK_DIRECTORY } from '../../shared/ipc/channels'
import { loadNovaSettings, saveNovaSettings } from '../../runtime/settings/novaSettings'
import {
  refreshRuntimeTavilyApiKey,
  saveTavilyApiKeyToSecureStore
} from '../services/tavilyCredentialStore'
import { getWorkspaceService } from '../services/WorkspaceService'
import type { NovaSettingsDto } from '../../shared/settings/types'

export function registerSettingsHandler(getMainWindow: () => BrowserWindow | null): void {
  handle(SETTINGS_GET, async (): Promise<NovaSettingsDto> => {
    const settings = loadNovaSettings()
    const { apiKey } = refreshRuntimeTavilyApiKey()
    return {
      ...settings,
      webSearchTavilyApiKey: apiKey
    }
  })

  handle(SETTINGS_SET, async (_event, patch: Partial<NovaSettingsDto>): Promise<NovaSettingsDto> => {
    const hasTavilyPatch = Object.prototype.hasOwnProperty.call(patch, 'webSearchTavilyApiKey')
    let nextTavilyKey: string | undefined

    if (hasTavilyPatch) {
      if (patch.webSearchTavilyApiKey !== undefined && typeof patch.webSearchTavilyApiKey !== 'string') {
        throw new Error('webSearchTavilyApiKey 必须是字符串')
      }
      const savedCred = saveTavilyApiKeyToSecureStore(patch.webSearchTavilyApiKey)
      if (!savedCred.ok) {
        throw new Error(savedCred.error)
      }
      nextTavilyKey = savedCred.apiKey
    }

    const sanitizedPatch: Partial<NovaSettingsDto> = hasTavilyPatch
      ? { ...patch, webSearchTavilyApiKey: undefined }
      : patch

    const saved = saveNovaSettings(sanitizedPatch)
    const effectiveKey = hasTavilyPatch
      ? (refreshRuntimeTavilyApiKey().apiKey ?? nextTavilyKey)
      : refreshRuntimeTavilyApiKey().apiKey
    if ('defaultWorkspacePath' in patch) {
      // WorkspaceService 是当前工作区投影 Owner；设置只存偏好，由它重新发布解析后的绝对路径。
      getWorkspaceService().refreshProjection()
    }
    return {
      ...saved,
      webSearchTavilyApiKey: effectiveKey
    }
  })

  // 纯取路径：不建会话、不改当前工作区；用户取消返回 null
  handle(SETTINGS_PICK_DIRECTORY, async (): Promise<string | null> => {
    const window = getMainWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      title: '选择默认工作区目录',
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })
}
