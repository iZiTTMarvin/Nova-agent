import { describe, expect, it } from 'vitest'
import { normalizeLearningConcept, normalizeLearningConcepts } from '../../../../src/shared/learning/concepts'
import { parseCompileOutputText } from '../../../../src/runtime/learning/build/compileOutputSchema'

describe('学习概念受控归一', () => {
  it('别名归一到同一概念，未知概念和重复项不会制造新档案', () => {
    expect(normalizeLearningConcept(' IPC ')).toBe('进程间通信')
    expect(normalizeLearningConcept('inter process communication')).toBe('进程间通信')
    expect(normalizeLearningConcept('sqlite transaction')).toBe('SQLite 事务')
    expect(normalizeLearningConcept('我的项目专有保存函数')).toBeNull()
    expect(normalizeLearningConcepts(['IPC', '进程间通信', '未知', '事务', '缓存', '权限控制'], 3))
      .toEqual(['进程间通信', 'SQLite 事务', '缓存'])
  })

  it('编译输出接受缺失概念并归一已有标签', () => {
    const output = parseCompileOutputText(JSON.stringify({
      schemaVersion: 2,
      nodes: [{
        nodeId: 'node-a', title: '主题', summary: '', learningGoal: '', navDimension: null,
        parentNodeId: null, concepts: ['IPC'], claims: [],
        prerequisiteNodeIds: [], relatedNodeIds: [], flowNextNodeIds: []
      }]
    }))
    expect(output.nodes[0]?.concepts).toEqual(['进程间通信'])
  })
})
