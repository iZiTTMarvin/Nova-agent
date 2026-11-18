/**
 * L3 原子行 Action / Target 文案
 */
import { describe, expect, it } from 'vitest'
import {
  getActivityHeadline,
  getRunningActivityHeadline,
  getEditDiffSummary,
  getReadPreviewLocation,
  getToolTraceAction,
  getToolTraceActionChinese,
  getToolTraceTarget,
  getToolGroupTraceParts,
  resolveDirectoryTarget,
  splitFilePath
} from '../../../src/renderer/features/chat/toolTraceDisplay'

describe('getActivityHeadline', () => {
  it('按首次出现顺序列出各类动作，同一文件重复读写只计一次', () => {
    expect(getActivityHeadline([
      {},
      { toolName: 'bash', arguments: { command: 'npm test' } },
      { toolName: 'read', arguments: { path: 'src/a.ts' } },
      { toolName: 'read', arguments: { path: 'src\\a.ts' } },
      { toolName: 'read', arguments: { path: 'src/b.ts' } },
      { toolName: 'bash', arguments: { command: 'npm run lint' } }
    ])).toBe('执行了 2 次工具调用，读取了 2 个文件')
  })

  it('超过三类时其余合并为「另有 N 项」，按调用次数计', () => {
    expect(getActivityHeadline([
      { toolName: 'write', arguments: { path: 'a.ts' } },
      { toolName: 'bash' },
      { toolName: 'edit', arguments: { path: 'b.ts' } },
      { toolName: 'grep', arguments: { pattern: 'x' } },
      { toolName: 'invoke_skill' },
      { toolName: 'grep', arguments: { pattern: 'y' } }
    ])).toBe('写入了 1 个文件，执行了 1 次工具调用，编辑了 1 个文件，另有 3 项')
  })

  it('只有思考时显示思考次数；有工具时不提思考', () => {
    expect(getActivityHeadline([{}, {}])).toBe('思考 2 次')
    expect(getActivityHeadline([{}, { toolName: 'ls', arguments: { path: 'src' } }])).toBe('查看了 1 个目录')
  })
})

describe('getRunningActivityHeadline', () => {
  it('倒序选择最新运行工具，并保留动作与目标两段文案', () => {
    expect(getRunningActivityHeadline([
      { toolName: 'read', arguments: { path: 'src/a.ts' }, status: 'running' },
      { toolName: 'grep', arguments: { pattern: 'getLiveActivityHeadline', path: 'src/renderer' }, status: 'running' },
      { toolName: 'bash', arguments: { command: 'npm test' }, status: 'success' }
    ])).toEqual({ action: '正在搜索', target: 'getLiveActivityHeadline in src/renderer' })
  })

  it('文件工具的实时目标不附加估算行数', () => {
    expect(getRunningActivityHeadline([
      { toolName: 'edit', arguments: { filePath: 'src/a.ts', old: 'a', new: 'b' }, status: 'running' }
    ])).toEqual({ action: '正在编辑', target: 'src/a.ts' })
  })

  it('没有运行工具时不伪造实时活动', () => {
    expect(getRunningActivityHeadline([
      { toolName: 'read', arguments: { path: 'src/a.ts' }, status: 'success' },
      {}
    ])).toBeNull()
  })
})

describe('getEditDiffSummary', () => {
  const result = [
    '已修改 "src/a.ts"，替换了 1 处。首个变更行: 12',
    'matchedVia: #1:exact',
    '',
    ' const before = true',
    '-const oldValue = true',
    '+const newValue = true',
    '',
    '--- patch ---',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,3 +10,3 @@',
    ' const before = true',
    '-const oldValue = true',
    '+const newValue = true',
    '',
    '--- snippet ---',
    '  12 | const newValue = true'
  ].join('\n')

  it('使用真实 patch 计数，不重复计算前置 diff，并保留首个变更行', () => {
    expect(getEditDiffSummary('edit', result)).toEqual({
      additions: 1,
      deletions: 1,
      firstChangedLine: 12
    })
  })

  it('代码自身的双加号和双减号行仍计入增删统计', () => {
    const operators = [
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '--- value',
      '+++ value'
    ].join('\n')
    expect(getEditDiffSummary('edit', operators)).toEqual({
      additions: 1,
      deletions: 1,
      firstChangedLine: null
    })
  })

  it('结果截断或其他工具不显示可能不准确的统计', () => {
    expect(getEditDiffSummary('edit', `${result}\n[...truncated, 20 more chars]`)).toBeNull()
    expect(getEditDiffSummary('write', result)).toBeNull()
  })
})

describe('getToolTraceAction', () => {
  it('映射常见工具为短英文动词', () => {
    expect(getToolTraceAction('read')).toBe('Read')
    expect(getToolTraceAction('bash')).toBe('Ran')
    expect(getToolTraceAction('edit')).toBe('Edited')
    expect(getToolTraceAction('write')).toBe('Wrote')
    expect(getToolTraceAction('grep')).toBe('Grepped')
    expect(getToolTraceAction('task_wait')).toBe('Wait')
    expect(getToolTraceAction('batch_task')).toBe('Batch')
    expect(getToolTraceAction('subagent_read')).toBe('Inspect')
    expect(getToolTraceAction('task_followup')).toBe('Followup')
    expect(getToolTraceAction('browser_open')).toBe('Opened page')
    expect(getToolTraceAction('browser_capture')).toBe('Captured page')
  })
})

describe('getToolTraceTarget', () => {
  it('read / bash 截断过长 target', () => {
    expect(getToolTraceTarget('read', { path: 'src/a.ts' })).toBe('src/a.ts')
    expect(getToolTraceTarget('bash', { command: 'npm test' })).toBe('npm test')

    const longCmd = 'x'.repeat(100)
    const target = getToolTraceTarget('bash', { command: longCmd })
    expect(target.length).toBeLessThanOrEqual(72)
    expect(target.endsWith('...')).toBe(true)
  })

  it('write 附带行数', () => {
    expect(getToolTraceTarget('write', { path: 'a.ts', content: 'a\nb\nc' })).toBe('a.ts +3')
  })

  it('子代理编排工具正确提取目标摘要', () => {
    expect(getToolTraceTarget('task_wait', { run_ids: ['run-1', 'run-2'] })).toBe('2 个子任务')
    expect(getToolTraceTarget('task_wait', { all_unfinished: true })).toBe('全部未完成子任务')
    expect(getToolTraceTarget('subagent_read', { child_session_id: 'sess_sub_1234567890', operation: 'search' })).toBe('sess_sub_123... (search)')
    expect(getToolTraceTarget('batch_task', { items: [{ task: '检查第一项' }, { task: '检查第二项' }] })).toBe('2 项: 检查第一项')
    expect(getToolTraceTarget('task_followup', { child_session_id: 'sess_sub_abc123', task: '继续深入分析' })).toBe('sess_sub...: 继续深入分析')
  })

  it('web_fetch 只显示域名与路径，不铺开凭据、查询参数和片段', () => {
    expect(getToolTraceTarget('web_fetch', { url: 'https://openai.com/news/gpt-5/' })).toBe('openai.com/news/gpt-5')
    expect(getToolTraceTarget('web_fetch', {
      url: 'https://user:secret@example.com:8443/report?token=abc#part'
    })).toBe('example.com:8443/report')
    expect(getToolTraceTarget('web_fetch', { url: 'https://example.com' })).toBe('example.com')
  })

  it('web_fetch 参数未到齐或网址不可解析时用空目标，不编造内容', () => {
    expect(getToolTraceTarget('web_fetch', {})).toBe('')
    expect(getToolTraceTarget('web_fetch', { url: 'not a url' })).toBe('')
    expect(getToolTraceTarget('web_fetch', { url: 'file:///etc/passwd' })).toBe('')
    expect(getToolTraceActionChinese('web_fetch')).toBe('读取网页')
  })

  it('浏览器工具直接给出目标，不以中点拼接', () => {
    expect(getToolTraceTarget('browser_open', {
      action: 'open',
      url: 'https://example.com/docs'
    })).toBe('example.com')
    expect(getToolTraceTarget('browser_observe', {
      action: 'snapshot',
      browserId: 'brw_123456789012345'
    })).toBe('brw_1234567890...')
    expect(getToolTraceTarget('browser_act', {
      action: { kind: 'click', ref: 'e3' }
    })).toBe('点击 e3')
    expect(getToolTraceTarget('browser_capture', {
      observation: { browserId: 'brw_1' }
    })).toBe('brw_1')
    expect(getToolTraceTarget('browser_close', { browserId: 'brw_1' })).toBe('brw_1')
    expect(getToolTraceTarget('custom_tool', {})).toBe('')
  })
})

describe('getToolTraceActionChinese', () => {
  it('动作只表达意图，不预告完成；结果由 toolOutcome 负责', () => {
    expect(getToolTraceActionChinese('read')).toBe('读取')
    expect(getToolTraceActionChinese('bash')).toBe('执行')
    expect(getToolTraceActionChinese('edit')).toBe('编辑')
    expect(getToolTraceActionChinese('write')).toBe('写入')
    expect(getToolTraceActionChinese('grep')).toBe('搜索')
    expect(getToolTraceActionChinese('find')).toBe('查找')
    expect(getToolTraceActionChinese('ls')).toBe('列出')
    expect(getToolTraceActionChinese('task_wait')).toBe('等待')
    expect(getToolTraceActionChinese('batch_task')).toBe('批处理')
    expect(getToolTraceActionChinese('subagent_read')).toBe('回读')
    expect(getToolTraceActionChinese('task_followup')).toBe('续跑')
    expect(getToolTraceActionChinese('browser_open')).toBe('打开网页')
    expect(getToolTraceActionChinese('browser_observe')).toBe('读取页面')
    expect(getToolTraceActionChinese('browser_act')).toBe('操作页面')
    expect(getToolTraceActionChinese('browser_capture')).toBe('截取页面')
    expect(getToolTraceActionChinese('browser_close')).toBe('关闭页面')
  })
})

describe('splitFilePath', () => {
  it('正确拆解路径中的目录、文件名和后缀', () => {
    expect(splitFilePath('src/renderer/features/chat/ToolCallGroup.tsx')).toEqual({
      filename: 'ToolCallGroup.tsx',
      dir: 'src/renderer/features/chat/',
      ext: 'tsx'
    })
    expect(splitFilePath('README.md')).toEqual({
      filename: 'README.md',
      dir: '',
      ext: 'md'
    })
  })
})

describe('resolveDirectoryTarget', () => {
  it('"."、空路径和等于工作区的绝对路径都显示为项目根目录', () => {
    const root = 'D:\\work\\nova_web'
    for (const path of ['.', './', '', 'D:\\work\\nova_web', 'd:/work/nova_web/']) {
      expect(resolveDirectoryTarget(path, root)).toEqual({
        isRoot: true,
        relPath: '',
        filename: '项目根目录',
        dir: ''
      })
    }
  })

  it('子目录按目录名加上级路径拆开，去掉尾部斜杠；文件系统根不算项目根', () => {
    expect(resolveDirectoryTarget('D:\\work\\nova_web\\src\\renderer\\', 'D:\\work\\nova_web')).toEqual({
      isRoot: false,
      relPath: 'src/renderer',
      filename: 'renderer',
      dir: 'src/'
    })
    expect(resolveDirectoryTarget('/', 'D:\\work\\nova_web').isRoot).toBe(false)
  })
})

describe('getToolGroupTraceParts', () => {
  it('探索摘要显示文件数量', () => {
    const parts = getToolGroupTraceParts('read', [
      { arguments: { path: 'src/foo.ts' } },
      { arguments: { path: 'b.ts' } }
    ])
    expect(parts).toEqual({
      action: '探索',
      target: '2 文件',
      suffix: ''
    })
  })
})

describe('getReadPreviewLocation', () => {
  it('把分页读取参数转换为一基行号，非分页读取和其他工具不带定位', () => {
    expect(getReadPreviewLocation('read', { path: 'a.ts', offset: 79, limit: 5 })).toEqual({
      startLine: 80,
      endLine: 84
    })
    expect(getReadPreviewLocation('read', { path: 'a.ts', offset: 119 })).toEqual({ startLine: 120 })
    expect(getReadPreviewLocation('read', { path: 'a.ts' })).toBeNull()
    expect(getReadPreviewLocation('write', { path: 'a.ts', offset: 79, limit: 5 })).toBeNull()
  })
})
