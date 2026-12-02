// @vitest-environment jsdom
import React from 'react'
import { describe, expect, it } from 'vitest'
import { act, renderDom } from '../../../unit/renderer/renderDom'
import { LearningProfilePanel } from '../../../../src/renderer/features/learning/outline/LearningProfilePanel'
import type { LearningSurfaceProjection } from '../../../../src/shared/learning/surface'

describe('学习档案草稿', () => {
  it('同值的学情刷新保留输入，档案实际变化时同步新值', () => {
    const projection: LearningSurfaceProjection = {
      sessionId: 'learn-profile', workspaceRoot: '/project', projectionRevision: 0,
      cursorVersion: 0, clearGeneration: 0, selectedNodeId: null, currentCheckpointId: null,
      questions: [], topicStarts: [], nodeProgress: [],
      project: { suggestedNodeId: null, missingPrerequisiteNodeIds: [], misconceptions: [] },
      profile: { background: '已保存背景', goal: null, depth: 'default', onboardingSeen: true },
      build: { status: 'idle' }, tree: { knowledgeRevision: null, nodes: [], edges: [] }
    }
    const view = renderDom(<LearningProfilePanel sessionId={projection.sessionId} projection={projection} onBack={() => {}} />)
    try {
      const input = view.container.querySelector('textarea')!
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '未保存的背景')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(input.value).toBe('未保存的背景')
      view.render(<LearningProfilePanel sessionId={projection.sessionId} projection={{ ...projection, profile: { ...projection.profile } }} onBack={() => {}} />)
      expect(input.value).toBe('未保存的背景')
      view.render(<LearningProfilePanel sessionId={projection.sessionId} projection={{ ...projection, profile: { ...projection.profile, background: '更新后的档案' } }} onBack={() => {}} />)
      expect(input.value).toBe('更新后的档案')
    } finally {
      view.unmount()
    }
  })
})
