// @vitest-environment jsdom

import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  PermissionsSettingsPanel,
  permissionRulePreview
} from '../../../src/renderer/features/settings/PermissionsSettingsPanel'
import { act, renderDom, waitFor } from './renderDom'

const { mockConfirm, mockInvoke } = vi.hoisted(() => ({
  mockConfirm: vi.fn(),
  mockInvoke: vi.fn()
}))

vi.mock('../../../src/renderer/features/confirm/confirmDialog', () => ({
  confirmDialog: mockConfirm
}))

describe('权限规则新增', () => {
  it('空前缀、明确前缀和全局范围生成各自准确的预览', () => {
    expect(permissionRulePreview({ toolName: 'bash', behavior: 'allow', scope: 'project', commandPrefix: '' }))
      .toBe('允许本项目的所有 Bash 命令')
    expect(permissionRulePreview({ toolName: 'bash', behavior: 'deny', scope: 'project', commandPrefix: 'npm install' }))
      .toBe('拒绝本项目中前缀为“npm install”的 Bash 命令')
    expect(permissionRulePreview({ toolName: '*', behavior: 'allow', scope: 'global', commandPrefix: '' }))
      .toBe('允许全局的所有工具调用')
  })

  beforeEach(() => {
    mockConfirm.mockReset().mockResolvedValue(0)
    mockInvoke.mockReset().mockImplementation((channel: string) => {
      if (channel === 'permission:list') return Promise.resolve([])
      if (channel === 'workspace:get-trust') {
        return Promise.resolve({
          workspaceRoot: '/repo',
          trusted: false,
          trustedAt: null,
          detectedProjectConfigs: []
        })
      }
      if (channel === 'permission:inspect-legacy') {
        return Promise.resolve({
          exists: false,
          projectPath: '/repo',
          items: [],
          rejectedCount: 0,
          parseError: null
        })
      }
      return Promise.resolve({})
    })
    Object.assign(window, { api: { invoke: mockInvoke } })
  })

  it('默认宽范围允许规则显示真实预览，取消确认不会持久化', async () => {
    const renderer = renderDom(<PermissionsSettingsPanel />)
    try {
      await waitFor(() => !renderer.container.textContent?.includes('加载中…'))
      expect(renderer.container.textContent).toContain('允许本项目的所有 Bash 命令')
      const add = Array.from(renderer.container.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent === '添加')
      expect(add).toBeDefined()
      await act(async () => {
        add!.click()
        await Promise.resolve()
      })
      await waitFor(() => mockConfirm.mock.calls.length > 0)
      await waitFor(() => !add!.disabled)

      expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning',
        defaultId: 0,
        cancelId: 0
      }))
      expect(mockInvoke.mock.calls.some(([channel]) => channel === 'permission:upsert')).toBe(false)
    } finally {
      renderer.unmount()
    }
  })

  it('检测到旧项目权限文件时可切换信任并审阅导入，取消时不触发写入', async () => {
    let trusted = false
    mockInvoke.mockImplementation((channel: string, params?: unknown) => {
      if (channel === 'permission:list') return Promise.resolve([])
      if (channel === 'workspace:get-trust') {
        return Promise.resolve({
          workspaceRoot: '/repo',
          trusted,
          trustedAt: trusted ? 100 : null,
          detectedProjectConfigs: ['.nova/permissions.json']
        })
      }
      if (channel === 'workspace:set-trust') {
        trusted = Boolean((params as { trusted?: boolean })?.trusted)
        return Promise.resolve({
          workspaceRoot: '/repo',
          trusted,
          trustedAt: trusted ? 200 : null,
          detectedProjectConfigs: ['.nova/permissions.json']
        })
      }
      if (channel === 'permission:inspect-legacy') {
        return Promise.resolve({
          exists: true,
          projectPath: '/repo',
          items: [
            {
              id: 'legacy-1',
              toolName: 'bash',
              behavior: 'allow',
              commandPrefix: 'npm test',
              alreadyExists: false
            }
          ],
          rejectedCount: 1,
          parseError: null
        })
      }
      if (channel === 'permission:import-legacy') {
        return Promise.resolve({
          imported: [
            {
              id: 'legacy-1',
              toolName: 'bash',
              behavior: 'allow',
              scope: 'project',
              projectPath: '/repo',
              commandPrefix: 'npm test',
              createdAt: 1
            }
          ],
          skippedDuplicateIds: [],
          rejectedIds: [],
          parseError: null
        })
      }
      return Promise.resolve({})
    })

    const renderer = renderDom(<PermissionsSettingsPanel />)
    try {
      await waitFor(() => renderer.container.textContent?.includes('旧项目权限文件审阅') ?? false)
      expect(renderer.container.textContent).toContain('需先信任当前工作区')

      // 切换信任
      const trustBtn = Array.from(renderer.container.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent === '信任此工作区')
      expect(trustBtn).toBeDefined()
      await act(async () => {
        trustBtn!.click()
        await Promise.resolve()
      })
      await waitFor(() => renderer.container.textContent?.includes('撤销信任') ?? false)

      // 勾选旧规则
      const checkbox = renderer.container.querySelector<HTMLInputElement>('input[type="checkbox"]')
      expect(checkbox).not.toBeNull()
      expect(checkbox!.disabled).toBe(false)
      await act(async () => {
        checkbox!.click()
        await Promise.resolve()
      })

      // 首次点击导入并取消（confirmDialog 默认返回 0）
      const importBtn = Array.from(renderer.container.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent?.startsWith('导入所选'))
      expect(importBtn).toBeDefined()
      await act(async () => {
        importBtn!.click()
        await Promise.resolve()
      })
      await waitFor(() => mockConfirm.mock.calls.length === 1)
      expect(mockInvoke.mock.calls.some(([channel]) => channel === 'permission:import-legacy')).toBe(false)

      // 确认导入（返回 1）
      mockConfirm.mockResolvedValueOnce(1)
      await act(async () => {
        importBtn!.click()
        await Promise.resolve()
      })
      await waitFor(() =>
        mockInvoke.mock.calls.some(([channel]) => channel === 'permission:import-legacy')
      )
    } finally {
      renderer.unmount()
    }
  })
})
