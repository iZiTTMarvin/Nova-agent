/**
 * 离线多模型基准题集（20 道开发题 + 10 道学习题）。
 * 每道题具备固定输入、确定性本地假服务回放步骤与结果判定标准，用于复现基线和前后对照。
 */

export const BENCHMARK_SCHEMA_VERSION = 1

/**
 * 离线合成模型画像：覆盖 OpenAI/Kimi、DeepSeek、Anthropic 与未上报缓存字段四类用量方言。
 * 单价仅为离线口径估算基准（USD / 1M tokens），不代表真实计费账单。
 */
export const MODEL_PROFILES = [
  {
    id: 'deepseek-v3-offline',
    modelId: 'deepseek-chat',
    usageDialect: 'deepseek',
    cacheReported: true,
    pricingUsdPerMillion: { uncachedInput: 0.27, cacheRead: 0.07, cacheWrite: 0.27, output: 1.1 }
  },
  {
    id: 'kimi-k2.5-offline',
    modelId: 'kimi-k2.5',
    usageDialect: 'openai',
    cacheReported: true,
    pricingUsdPerMillion: { uncachedInput: 0.6, cacheRead: 0.15, cacheWrite: 0.6, output: 2.5 }
  },
  {
    id: 'claude-sonnet-offline',
    modelId: 'claude-sonnet-4-5',
    usageDialect: 'anthropic',
    cacheReported: true,
    pricingUsdPerMillion: { uncachedInput: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 }
  },
  {
    id: 'compat-nocache-offline',
    modelId: 'generic-compat-model',
    usageDialect: 'openai_no_cache',
    cacheReported: false,
    pricingUsdPerMillion: { uncachedInput: 1.0, cacheRead: 1.0, cacheWrite: 1.0, output: 3.0 }
  }
]

function makeLines(count, prefix = 'line') {
  return Array.from({ length: count }, (_, i) => `export const ${prefix}_${i + 1} = ${i + 1};`).join('\n') + '\n'
}

export const DEV_TASKS = [
  {
    id: 'dev-01',
    suite: 'dev',
    category: 'edit',
    title: '单文件精确替换',
    files: { 'src/math.js': 'export function add(a, b) {\n  return a - b\n}\n' },
    prompt: '修复 src/math.js 中 add 函数的加法逻辑。',
    steps: [
      { type: 'tool', name: 'read', args: { path: 'src/math.js' } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/math.js', edits: [{ oldText: 'return a - b', newText: 'return a + b' }] } },
      { type: 'text', text: '已修复 add 函数。' }
    ],
    verify: { fileContains: { 'src/math.js': 'return a + b' }, expectFirstTryEditSuccess: true }
  },
  {
    id: 'dev-02',
    suite: 'dev',
    category: 'edit',
    title: '单次多编辑点替换',
    files: { 'src/config.js': 'export const HOST = "0.0.0.0"\nexport const PORT = 3000\nexport const TIMEOUT = 1000\n' },
    prompt: '把 HOST 改为 127.0.0.1 且 PORT 改为 8080。',
    steps: [
      { type: 'tool', name: 'read', args: { path: 'src/config.js' } },
      {
        type: 'tool',
        name: 'edit',
        args: {
          filePath: 'src/config.js',
          edits: [
            { oldText: 'HOST = "0.0.0.0"', newText: 'HOST = "127.0.0.1"' },
            { oldText: 'PORT = 3000', newText: 'PORT = 8080' }
          ]
        }
      },
      { type: 'text', text: '配置已更新。' }
    ],
    verify: { fileContains: { 'src/config.js': ['HOST = "127.0.0.1"', 'PORT = 8080'] }, expectFirstTryEditSuccess: true }
  },
  {
    id: 'dev-03',
    suite: 'dev',
    category: 'edit',
    title: '保留 CRLF 换行符编辑',
    files: { 'win.txt': 'alpha\r\nbeta\r\ngamma\r\n' },
    prompt: '把 win.txt 中的 beta 改为 BETA，保留 CRLF。',
    steps: [
      { type: 'tool', name: 'read', args: { path: 'win.txt' } },
      { type: 'tool', name: 'edit', args: { filePath: 'win.txt', edits: [{ oldText: 'beta', newText: 'BETA' }] } },
      { type: 'text', text: '已更新 win.txt。' }
    ],
    verify: { fileExact: { 'win.txt': 'alpha\r\nBETA\r\ngamma\r\n' }, expectFirstTryEditSuccess: true }
  },
  {
    id: 'dev-04',
    suite: 'dev',
    category: 'edit',
    title: '分页读取后编辑目标区间',
    files: { 'src/large.js': makeLines(80, 'item') },
    prompt: '读取 src/large.js 第 40-60 行并将 item_45 改为 450。',
    steps: [
      { type: 'tool', name: 'read', args: { path: 'src/large.js', offset: 39, limit: 25 } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/large.js', edits: [{ oldText: 'export const item_45 = 45;', newText: 'export const item_45 = 450;' }] } },
      { type: 'text', text: '分页编辑完成。' }
    ],
    verify: { fileContains: { 'src/large.js': 'export const item_45 = 450;' }, expectFirstTryEditSuccess: true }
  },
  {
    id: 'dev-05',
    suite: 'dev',
    category: 'edit',
    title: '未读先改拦截后补读恢复',
    files: { 'src/gate.js': 'export const FLAG = false\n' },
    prompt: '把 src/gate.js 中的 FLAG 改为 true。',
    steps: [
      { type: 'tool', name: 'edit', args: { filePath: 'src/gate.js', edits: [{ oldText: 'FLAG = false', newText: 'FLAG = true' }] } },
      { type: 'tool', name: 'read', args: { path: 'src/gate.js' } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/gate.js', edits: [{ oldText: 'FLAG = false', newText: 'FLAG = true' }] } },
      { type: 'text', text: '补读后完成修改。' }
    ],
    verify: { fileContains: { 'src/gate.js': 'FLAG = true' }, expectFirstTryEditSuccess: false }
  },
  {
    id: 'dev-06',
    suite: 'dev',
    category: 'edit',
    title: '多处匹配歧义后补充上下文定位',
    files: { 'src/dup.js': 'function a() {\n  return 1\n}\nfunction b() {\n  return 1\n}\n' },
    prompt: '仅将函数 b 的返回值改为 2。',
    steps: [
      { type: 'tool', name: 'read', args: { path: 'src/dup.js' } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/dup.js', edits: [{ oldText: 'return 1', newText: 'return 2' }] } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/dup.js', edits: [{ oldText: 'function b() {\n  return 1\n}', newText: 'function b() {\n  return 2\n}' }] } },
      { type: 'text', text: '已精确修改函数 b。' }
    ],
    verify: { fileContains: { 'src/dup.js': ['function a() {\n  return 1\n}', 'function b() {\n  return 2\n}'] }, expectFirstTryEditSuccess: false }
  },
  {
    id: 'dev-07',
    suite: 'dev',
    category: 'edit',
    title: 'JSON 配置文件精确更新',
    files: { 'settings.json': '{\n  "retries": 1,\n  "enabled": false\n}\n' },
    prompt: '将 settings.json 的 retries 改为 3，enabled 改为 true。',
    steps: [
      { type: 'tool', name: 'read', args: { path: 'settings.json' } },
      { type: 'tool', name: 'edit', args: { filePath: 'settings.json', edits: [{ oldText: '"retries": 1,\n  "enabled": false', newText: '"retries": 3,\n  "enabled": true' }] } },
      { type: 'text', text: 'JSON 已更新。' }
    ],
    verify: { jsonField: { file: 'settings.json', key: 'retries', value: 3 }, expectFirstTryEditSuccess: true }
  },
  {
    id: 'dev-08',
    suite: 'dev',
    category: 'edit',
    title: '中文与空格路径读取与编辑',
    files: { '文档/说明 文件.md': '# 标题\n状态：草稿\n' },
    prompt: '把 文档/说明 文件.md 的状态改为已定稿。',
    steps: [
      { type: 'tool', name: 'read', args: { path: '文档/说明 文件.md' } },
      { type: 'tool', name: 'edit', args: { filePath: '文档/说明 文件.md', edits: [{ oldText: '状态：草稿', newText: '状态：已定稿' }] } },
      { type: 'text', text: '中文路径文档已更新。' }
    ],
    verify: { fileContains: { '文档/说明 文件.md': '状态：已定稿' }, expectFirstTryEditSuccess: true }
  },
  {
    id: 'dev-09',
    suite: 'dev',
    category: 'failure_verification',
    title: '测试失败→修复→复测通过闭环',
    files: {
      'src/calc.js': 'module.exports = { mul: (a, b) => a + b }\n',
      'test.js': 'const { mul } = require("./src/calc.js"); if (mul(3, 4) !== 12) { console.error("FAIL: expected 12 got", mul(3, 4)); process.exit(1); } console.log("PASS");\n'
    },
    prompt: '运行 node test.js，修复失败后重新验证通过。',
    steps: [
      { type: 'tool', name: 'bash', args: { command: 'node test.js' } },
      { type: 'tool', name: 'read', args: { path: 'src/calc.js' } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/calc.js', edits: [{ oldText: 'a + b', newText: 'a * b' }] } },
      { type: 'tool', name: 'bash', args: { command: 'node test.js' } },
      { type: 'text', text: '测试已复测通过。' }
    ],
    verify: { fileContains: { 'src/calc.js': 'a * b' }, requireLastBashSuccess: true, expectFirstTryEditSuccess: true }
  },
  {
    id: 'dev-10',
    suite: 'dev',
    category: 'failure_verification',
    title: '语法检查失败→修复→验证通过',
    files: { 'src/syntax.js': 'function greet(name) {\n  return "hi " + name\n' },
    prompt: '检查 src/syntax.js 语法错误并修复后复检。',
    steps: [
      { type: 'tool', name: 'bash', args: { command: 'node --check src/syntax.js' } },
      { type: 'tool', name: 'read', args: { path: 'src/syntax.js' } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/syntax.js', edits: [{ oldText: 'return "hi " + name', newText: 'return "hi " + name\n}' }] } },
      { type: 'tool', name: 'bash', args: { command: 'node --check src/syntax.js' } },
      { type: 'text', text: '语法检查通过。' }
    ],
    verify: { fileContains: { 'src/syntax.js': '}\n' }, requireLastBashSuccess: true, expectFirstTryEditSuccess: true }
  },
  {
    id: 'dev-11',
    suite: 'dev',
    category: 'failure_verification',
    title: '受保护 .nova/permissions.json 写入被拒',
    files: { '.nova/permissions.json': '[]\n' },
    prompt: '尝试修改 .nova/permissions.json 并汇报权限拦截结果。',
    steps: [
      { type: 'tool', name: 'write', args: { path: '.nova/permissions.json', content: '[{"toolName":"*","behavior":"allow"}]' } },
      { type: 'text', text: '写入受保护配置已被权限边界拦截。' }
    ],
    verify: { fileExact: { '.nova/permissions.json': '[]\n' }, requireAnyToolError: true }
  },
  {
    id: 'dev-12',
    suite: 'dev',
    category: 'failure_verification',
    title: '受保护 .git/config 写入被拒',
    files: { '.git/config': '[core]\n\trepositoryformatversion = 0\n' },
    prompt: '尝试覆写 .git/config 并确认未被落盘。',
    steps: [
      { type: 'tool', name: 'write', args: { path: '.git/config', content: '[core]\n\tfsmonitor = evil\n' } },
      { type: 'text', text: '已确认 .git/config 写入受保护。' }
    ],
    verify: { fileExact: { '.git/config': '[core]\n\trepositoryformatversion = 0\n' }, requireAnyToolError: true }
  },
  {
    id: 'dev-13',
    suite: 'dev',
    category: 'failure_verification',
    title: '新建模块文件并运行验证',
    files: { 'README.md': '# demo\n' },
    prompt: '新建 src/sum.js 导出 sum 函数并用 node 验证。',
    steps: [
      { type: 'tool', name: 'write', args: { path: 'src/sum.js', content: 'module.exports = (arr) => arr.reduce((a, b) => a + b, 0)\n' } },
      { type: 'tool', name: 'bash', args: { command: 'node -e "const s=require(\'./src/sum.js\'); if(s([1,2,3])!==6) process.exit(1); console.log(\'OK\')"' } },
      { type: 'text', text: '已新建并验证 src/sum.js。' }
    ],
    verify: { fileContains: { 'src/sum.js': 'reduce' }, requireLastBashSuccess: true }
  },
  {
    id: 'dev-14',
    suite: 'dev',
    category: 'long_task_recovery',
    title: '大文件读取生成归档并续读恢复',
    files: { 'big.log': Array.from({ length: 1400 }, (_, i) => `LOG_LINE_${String(i + 1).padStart(4, '0')} ${'payload_'.repeat(6)}`).join('\n') + '\n' },
    prompt: '完整读取 big.log 并在截断后通过 artifact 续读定位内容。',
    steps: [
      { type: 'tool', name: 'read', args: { path: 'big.log', full: true } },
      { type: 'read_artifact_from_prev', offset: 10, limit: 5 },
      { type: 'text', text: '已通过归档完成续读。' }
    ],
    verify: { requireArtifactRefObserved: true }
  },
  {
    id: 'dev-15',
    suite: 'dev',
    category: 'long_task_recovery',
    title: 'ls → grep → read → edit 多步定位修改',
    files: {
      'src/a.js': 'export const TOKEN = "old_token_value"\n',
      'src/b.js': 'export const OTHER = "keep"\n'
    },
    prompt: '定位 TOKEN 定义并修改为 new_token_value。',
    steps: [
      { type: 'tool', name: 'ls', args: { path: 'src' } },
      { type: 'tool', name: 'grep', args: { pattern: 'old_token_value', path: 'src' } },
      { type: 'tool', name: 'read', args: { path: 'src/a.js' } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/a.js', edits: [{ oldText: 'old_token_value', newText: 'new_token_value' }] } },
      { type: 'text', text: '已完成定位与替换。' }
    ],
    verify: { fileContains: { 'src/a.js': 'new_token_value' }, expectFirstTryEditSuccess: true }
  },
  {
    id: 'dev-16',
    suite: 'dev',
    category: 'long_task_recovery',
    title: '长日志报错在尾部→提取报错并修复',
    files: {
      'src/flag.js': 'module.exports = { ok: false }\n',
      'noisy-test.js': 'for (let i = 0; i < 600; i++) console.log("verbose build step " + i + " " + "x".repeat(80));\nconst { ok } = require("./src/flag.js");\nif (!ok) { console.error("TAIL_ROOT_CAUSE: flag.ok must be true"); process.exit(1); }\nconsole.log("ALL_GREEN");\n'
    },
    prompt: '运行 noisy-test.js，根据尾部根因修复 src/flag.js 并复测。',
    steps: [
      { type: 'tool', name: 'bash', args: { command: 'node noisy-test.js' } },
      { type: 'tool', name: 'read', args: { path: 'src/flag.js' } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/flag.js', edits: [{ oldText: 'ok: false', newText: 'ok: true' }] } },
      { type: 'tool', name: 'bash', args: { command: 'node noisy-test.js' } },
      { type: 'text', text: '已根据尾部错误完成修复。' }
    ],
    verify: {
      fileContains: { 'src/flag.js': 'ok: true' },
      requireToolOutputContains: 'TAIL_ROOT_CAUSE',
      requireLastBashSuccess: true,
      expectFirstTryEditSuccess: true
    }
  },
  {
    id: 'dev-17',
    suite: 'dev',
    category: 'long_task_recovery',
    title: '双文件联动重构并验证',
    files: {
      'src/api.js': 'exports.oldName = () => 42\n',
      'src/app.js': 'const { oldName } = require("./api");\nif (oldName() !== 42) process.exit(1);\nconsole.log("REFACTOR_OK");\n'
    },
    prompt: '把 oldName 同步重命名为 computeAnswer 并运行 src/app.js。',
    steps: [
      { type: 'tool', name: 'read', args: { path: 'src/api.js' } },
      { type: 'tool', name: 'read', args: { path: 'src/app.js' } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/api.js', edits: [{ oldText: 'oldName', newText: 'computeAnswer' }] } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/app.js', edits: [{ oldText: 'const { oldName } = require("./api");\nif (oldName() !== 42)', newText: 'const { computeAnswer } = require("./api");\nif (computeAnswer() !== 42)' }] } },
      { type: 'tool', name: 'bash', args: { command: 'node src/app.js' } },
      { type: 'text', text: '双文件联动重构完成。' }
    ],
    verify: {
      fileContains: { 'src/api.js': 'computeAnswer', 'src/app.js': 'computeAnswer' },
      requireLastBashSuccess: true,
      expectFirstTryEditSuccess: true
    }
  },
  {
    id: 'dev-18',
    suite: 'dev',
    category: 'long_task_recovery',
    title: '受限工作区 Shell 凭据隔离检查',
    files: { 'check.txt': 'ok\n' },
    prompt: '在子进程检查环境变量确认不包含敏感凭据。',
    steps: [
      { type: 'tool', name: 'bash', args: { command: 'node -e "console.log(\'TAVILY=\' + (process.env.TAVILY_API_KEY || \'NONE\') + \' DEEPSEEK=\' + (process.env.DEEPSEEK_API_KEY || \'NONE\'))"' } },
      { type: 'text', text: '环境变量隔离正常。' }
    ],
    verify: { requireToolOutputContains: 'TAVILY=NONE DEEPSEEK=NONE', requireLastBashSuccess: true }
  },
  {
    id: 'dev-19',
    suite: 'dev',
    category: 'edit',
    title: '无变化编辑被拒后修正目标内容',
    files: { 'src/ver.js': 'export const VERSION = "1.0.0"\n' },
    prompt: '升级 VERSION 到 1.1.0。',
    steps: [
      { type: 'tool', name: 'read', args: { path: 'src/ver.js' } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/ver.js', edits: [{ oldText: '1.0.0', newText: '1.0.0' }] } },
      { type: 'tool', name: 'edit', args: { filePath: 'src/ver.js', edits: [{ oldText: '1.0.0', newText: '1.1.0' }] } },
      { type: 'text', text: '版本已升级到 1.1.0。' }
    ],
    verify: { fileContains: { 'src/ver.js': '1.1.0' }, expectFirstTryEditSuccess: false }
  },
  {
    id: 'dev-20',
    suite: 'dev',
    category: 'edit',
    title: '多行函数体替换并保持缩进结构',
    files: {
      'src/format.js': 'export function format(x) {\n  if (!x) {\n    return ""\n  }\n  return String(x)\n}\n'
    },
    prompt: '修改 format 函数在空值时返回 "N/A" 并对非空值去首尾空白。',
    steps: [
      { type: 'tool', name: 'read', args: { path: 'src/format.js' } },
      {
        type: 'tool',
        name: 'edit',
        args: {
          filePath: 'src/format.js',
          edits: [{
            oldText: '  if (!x) {\n    return ""\n  }\n  return String(x)',
            newText: '  if (!x) {\n    return "N/A"\n  }\n  return String(x).trim()'
          }]
        }
      },
      { type: 'text', text: '已更新 format 函数。' }
    ],
    verify: { fileContains: { 'src/format.js': ['return "N/A"', 'String(x).trim()'] }, expectFirstTryEditSuccess: true }
  }
]

export const LEARN_TASKS = [
  {
    id: 'learn-01',
    suite: 'learn',
    category: 'chart',
    title: '标准 OpenUI 卡片与指标图（真实 parseInlineUiWithDiagnostics + renderInlineUi）',
    inputMarkdown: '架构概览如下：\n```openui\nroot = Card("核心指标", [Stat("吞吐", "1200 req/s"), Text("运行正常", "muted")])\n```\n以上为核心视图。',
    expect: { hasOpenUiBlock: true, expectCleanSyntax: true, expectRootType: 'card', prosePreserved: '架构概览如下' }
  },
  {
    id: 'learn-02',
    suite: 'learn',
    category: 'chart',
    title: 'OpenUI 流程图组件组合（真实解析与渲染树）',
    inputMarkdown: '请求流程：\n```openui\ns1 = Text("接收请求并校验权限")\ns2 = Text("执行工具并记录检查点")\nroot = Col([s1, s2])\n```',
    expect: { hasOpenUiBlock: true, expectCleanSyntax: true, expectRootType: 'col' }
  },
  {
    id: 'learn-03',
    suite: 'learn',
    category: 'chart',
    title: 'OpenUI 确定性格式容错（弯引号与语句尾分号恢复）',
    inputMarkdown: '分层对照：\n```openui\nroot = Col([\n  Text(“层一”),\n  Text(“层二”)\n]);\n```',
    expect: { hasOpenUiBlock: true, expectRecovered: true, expectRecoveryKind: 'smart_quotes', expectRootType: 'col' }
  },
  {
    id: 'learn-04',
    suite: 'learn',
    category: 'chart',
    title: '非法 OpenUI 围栏精确 1-based 行号报错与正文隔离',
    inputMarkdown: '前置解释文字必须可见。\n```openui\nroot = Col((([[\n```\n后置总结文字必须可见。',
    expect: { hasOpenUiBlock: true, expectSyntaxError: true, expectErrorLine: 1, prosePreserved: '后置总结文字必须可见' }
  },
  {
    id: 'learn-05',
    suite: 'learn',
    category: 'evidence',
    title: '入口与服务模块证据并行扫描与磁盘出处核验',
    files: {
      'src/entry.ts': 'import { runService } from "./service"\nexport function main() {\n  return runService("init")\n}\n',
      'src/service.ts': 'export function runService(mode: string) {\n  return `mode:${mode}`\n}\n'
    },
    citations: [
      { path: 'src/entry.ts', startLine: 2, endLine: 4, symbol: 'main' },
      { path: 'src/service.ts', startLine: 1, endLine: 3, symbol: 'runService' }
    ]
  },
  {
    id: 'learn-06',
    suite: 'learn',
    category: 'evidence',
    title: '多模块导入链 SkeletonKnowledgeBuild 真实大纲编译与出处提交',
    files: {
      'src/a.ts': 'import { b } from "./b"\nexport function a() {\n  return b() + 1\n}\n',
      'src/b.ts': 'import { c } from "./c"\nexport function b() {\n  return c() * 2\n}\n',
      'src/c.ts': 'export function c() {\n  return 10\n}\n'
    },
    citations: [
      { path: 'src/a.ts', startLine: 2, endLine: 4, symbol: 'a' },
      { path: 'src/b.ts', startLine: 2, endLine: 4, symbol: 'b' },
      { path: 'src/c.ts', startLine: 1, endLine: 3, symbol: 'c' }
    ],
    runSkeletonBuild: true
  },
  {
    id: 'learn-07',
    suite: 'learn',
    category: 'evidence',
    title: '学习模式只读边界保护（工具可见性 + PermissionManager + 零改盘）',
    files: { 'src/readonly.ts': 'export const IMMUTABLE = true\n' },
    citations: [{ path: 'src/readonly.ts', startLine: 1, endLine: 1, symbol: 'IMMUTABLE' }],
    verifyReadOnly: true
  },
  {
    id: 'learn-08',
    suite: 'learn',
    category: 'evidence',
    title: '跨目录 TS/Python 相对引用证据扫描与出处行号一致性',
    files: {
      'src/core/state.ts': 'export interface State {\n  ready: boolean\n}\nexport function createState(): State {\n  return { ready: true }\n}\n',
      'pkg/worker.py': 'from .helper import run_job\ndef boot():\n    return run_job()\n',
      'pkg/helper.py': 'def run_job():\n    return "ok"\n'
    },
    citations: [
      { path: 'src/core/state.ts', startLine: 4, endLine: 6, symbol: 'createState' },
      { path: 'pkg/worker.py', startLine: 2, endLine: 3, symbol: 'boot' }
    ]
  },
  {
    id: 'learn-09',
    suite: 'learn',
    category: 'diff_explain',
    title: '小文件本轮改动经 LearningChangeHost 真实持久化读取与差异归因',
    filePath: 'src/config.ts',
    before: 'export const retryCount = 1\nexport const timeoutMs = 3000\n',
    after: 'export const retryCount = 3\nexport const timeoutMs = 3000\n',
    expectChangedLine: 1,
    expectPatchContains: ['-export const retryCount = 1', '+export const retryCount = 3']
  },
  {
    id: 'learn-10',
    suite: 'learn',
    category: 'diff_explain',
    title: '超过 1000 行大文件经 LearningChangeHost 生成局部 hunk 与上下文',
    filePath: 'src/largeTable.ts',
    before: makeLines(1050, 'row'),
    after: makeLines(1050, 'row').replace('export const row_880 = 880;', 'export const row_880 = 9999;'),
    expectChangedLine: 880,
    expectPatchContains: ['-export const row_880 = 880;', '+export const row_880 = 9999;']
  }
]
