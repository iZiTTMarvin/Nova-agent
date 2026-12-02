import { describe, expect, it } from 'vitest'
import { deriveComposerPrimaryAction } from '../../../src/renderer/features/chat/deriveComposerPrimaryAction'

const idle = {
  hasContent: false, running: false, starting: false, stopping: false,
  stopGraceExceeded: false, resuming: false, canResume: false, learning: false,
  pendingInteraction: false, escArmed: false
}

describe('输入区主按钮', () => {
  it.each([
    [{}, { kind: 'send', disabled: true }],
    [{ hasContent: true }, { kind: 'send', disabled: false, submitMode: 'normal' }],
    [{ hasContent: true, running: true }, { kind: 'send', disabled: false, submitMode: 'steer' }],
    [{ hasContent: true, running: true, runningEnterAction: 'queue' as const }, { kind: 'send', disabled: false, submitMode: 'queue' }],
    [{ running: true, escArmed: true }, { kind: 'stop', disabled: false, showEscHint: true }],
    [{ starting: true }, { kind: 'stop', loading: true }],
    [{ stopping: true }, { kind: 'stop', disabled: true, loading: true }],
    [{ stopping: true, stopGraceExceeded: true }, { kind: 'stop', disabled: false }],
    [{ canResume: true }, { kind: 'resume', disabled: false }],
    [{ canResume: true, resuming: true }, { kind: 'resume', loading: true }],
    [{ canResume: true, learning: true }, { kind: 'send', disabled: true }],
    [{ canResume: true, pendingInteraction: true, running: true }, { kind: 'send', disabled: true }]
  ])('根据输入和轮次状态派生一颗按钮 %#', (state, action) => {
    expect(deriveComposerPrimaryAction({ ...idle, ...state })).toMatchObject(action)
  })
})
