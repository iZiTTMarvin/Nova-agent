import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  noteLearningCompaction,
  readLearningUsageDiagnostics,
  recordLearningTopicSelection
} from '../../../../src/main/learning/LearningUsageDiagnostics'

vi.mock('electron', () => ({
  app: { getPath: () => process.env.NOVA_TEST_USAGE_ROOT }
}))

describe('学习本机使用诊断', () => {
  let root = ''

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nova-learning-usage-'))
    process.env.NOVA_TEST_USAGE_ROOT = root
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    delete process.env.NOVA_TEST_USAGE_ROOT
  })

  it('只保存聚合计数，并发更新不丢失，压缩后重选只记一次', async () => {
    await Promise.all(Array.from({ length: 10 }, (_, index) => recordLearningTopicSelection({
      sessionId: `session-${index}`,
      commandId: `select-${index}`,
      completedInCurrentSession: false,
      completedInOtherSession: true,
      hasTerminalSelectionResult: false
    })))
    noteLearningCompaction('session-compacted')
    await recordLearningTopicSelection({
      sessionId: 'session-compacted', commandId: 'select-compacted',
      completedInCurrentSession: true, completedInOtherSession: false, hasTerminalSelectionResult: false
    })
    await recordLearningTopicSelection({
      sessionId: 'session-compacted', commandId: 'select-compacted-again',
      completedInCurrentSession: true, completedInOtherSession: false, hasTerminalSelectionResult: false
    })
    await recordLearningTopicSelection({
      sessionId: 'session-0', commandId: 'select-0',
      completedInCurrentSession: false, completedInOtherSession: true, hasTerminalSelectionResult: false
    })
    await recordLearningTopicSelection({
      sessionId: 'session-resumed', commandId: 'select-resumed',
      completedInCurrentSession: false, completedInOtherSession: true, hasTerminalSelectionResult: true
    })
    expect(readLearningUsageDiagnostics()).toEqual({
      crossSessionRepeatSelections: 10,
      postCompactionRepeatSelections: 1
    })
    const persisted = readFileSync(join(root, 'learning', 'usage-diagnostics.json'), 'utf8')
    expect(persisted).not.toContain('session-')
    expect(persisted).not.toContain('node-')
  })
})
