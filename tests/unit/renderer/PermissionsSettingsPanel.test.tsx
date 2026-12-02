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
})
