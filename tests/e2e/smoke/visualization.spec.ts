import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test, type NovaHarness } from '../fixtures/nova'
import { createLearnSession, learningFlow, sendLearningPrompt, waitLearnTurnSettled } from '../learning/learningFlow'

/** 可视化只在学习会话里提供：每个用例先建学习会话，回合收尾以运行快照终态为准 */
async function startLearnSession(nova: NovaHarness): Promise<{ send: (text: string) => Promise<void>; settle: () => Promise<void> }> {
  const sessionId = await createLearnSession(nova)
  return {
    send: text => sendLearningPrompt(nova, text),
    settle: () => waitLearnTurnSettled(nova, sessionId)
  }
}

test('openui 围栏在开发对话里只是代码块；学习会话里流式尾部禁用，封口后可交互，回合结束后值保持', async ({ nova }) => {
  const fence = [
    '```openui',
    'root = Col([Slider($v, "并发", 1, 16, 1), Stat("吞吐", @Round($v * 120) + " msg/s")])',
    '$v = 4',
    '```'
  ].join('\n')

  // 开发对话没有界面状态回传，同样的围栏按普通代码块显示
  nova.provider.enqueue({ kind: 'text', text: `开发对话里的估算：\n\n${fence}\n\nNOVA_E2E_OPENUI_DEV` })
  await nova.sendPrompt('开发对话里展示 openui 围栏')
  await expect(nova.page.getByText('NOVA_E2E_OPENUI_DEV', { exact: false })).toBeVisible()
  await nova.waitUntilIdle()
  await expect(nova.page.locator('.md-code-block__lang', { hasText: 'openui' })).toBeVisible()
  await expect(nova.page.locator('[role="slider"]')).toHaveCount(0)

  const learn = await startLearnSession(nova)
  const flow = learningFlow(nova)

  // 第一轮：围栏未闭合，块落在活动尾部，控件禁用
  nova.provider.enqueue({
    kind: 'hold',
    id: 'openui-unclosed',
    before: `先给一个估算：\n\n${fence.slice(0, -3)}`,
    text: '```\n\n第一轮收尾 NOVA_E2E_OPENUI_R1'
  })
  await learn.send('展示 openui 组件第一轮')
  const tailSlider = flow.locator('[role="slider"]')
  await expect(tailSlider).toBeVisible()
  await expect(tailSlider).toHaveAttribute('aria-disabled', 'true')
  nova.provider.release('openui-unclosed')
  await expect(nova.page.getByText('NOVA_E2E_OPENUI_R1', { exact: false })).toBeVisible()
  await learn.settle()
  expect(nova.pageErrors).toEqual([])

  // 第二轮：围栏已闭合并带空行，块落在封口区，可交互
  nova.provider.enqueue({
    kind: 'hold',
    id: 'openui-sealed',
    before: `再看这个估算：\n\n${fence}\n\n`,
    text: '第二轮收尾 NOVA_E2E_OPENUI_R2'
  })
  await learn.send('展示 openui 组件第二轮')
  // 第一轮的块也在会话里，定位限定在第二轮的文本块内；打字机放出期间块先处于活动尾部
  const round2 = flow.locator('.turn-process-text', { hasText: '再看这个估算' })
  const slider = round2.locator('[role="slider"]')
  const metric = round2.locator('.inline-ui__stat-value')
  await expect(slider).toBeVisible()
  await expect(slider).toBeEnabled()
  await expect(metric).toHaveText('480 msg/s')
  await slider.focus()
  await nova.page.keyboard.press('End')
  await expect(slider).toHaveAttribute('aria-valuenow', '16')
  await expect(metric).toHaveText('1,920 msg/s')
  nova.provider.release('openui-sealed')
  await expect(nova.page.getByText('NOVA_E2E_OPENUI_R2', { exact: false })).toBeVisible()
  await learn.settle()

  // 回合结束整块重挂后，滑块值与派生指标不变；值随下一条学习消息回传由学习表面用例保护
  await expect(metric).toHaveText('1,920 msg/s')
  await expect(slider).toHaveAttribute('aria-valuenow', '16')

  // 调完立刻刷新：落盘合并窗口还没到期，最后一次操作也要留住
  await slider.focus()
  await nova.page.keyboard.press('Home')
  await expect(slider).toHaveAttribute('aria-valuenow', '1')
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  const restored = learningFlow(nova).locator('.turn-process-text', { hasText: '再看这个估算' })
  await expect(restored.locator('[role="slider"]')).toHaveAttribute('aria-valuenow', '1')
  await expect(restored.locator('.inline-ui__stat-value')).toHaveText('120 msg/s')
  expect(nova.pageErrors).toEqual([])
})

test('主进程拒绝重画后按钮可以重试，每次点击只交付一条新消息', async ({ nova }) => {
  const sessionId = await createLearnSession(nova)
  const brokenFence = '组件如下\n\n```openui\nroot = Card([Text("未闭合")\n```\n'
  // 运行时对损坏的 openui 块会自动尝试补修 1 次；首稿与补修稿均损坏时才向用户暴露「让 Nova 重画」出口
  nova.provider.enqueue({ kind: 'text', text: brokenFence })
  nova.provider.enqueue({ kind: 'text', text: brokenFence })
  await sendLearningPrompt(nova, '生成一个学习组件')
  await waitLearnTurnSettled(nova, sessionId)
  const block = nova.page.locator('.inline-ui--failed')
  const repair = block.getByRole('button', { name: '让 Nova 重画' })
  await expect(repair).toBeEnabled()
  expect(nova.provider.requests).toHaveLength(2)

  // 模拟点击前磁盘会话身份发生变化，由真正的主进程入口拒绝学习命令。
  const metadataPath = path.join(nova.profileRoot, 'userData', 'sessions', sessionId, 'session.json')
  const stored = await readFile(metadataPath, 'utf8')
  const metadata: Record<string, unknown> = JSON.parse(stored)
  await writeFile(metadataPath, JSON.stringify({ ...metadata, mode: 'default' }))
  try {
    await repair.click({ trial: true })
    await repair.click()
    await expect(nova.page.getByText('目标会话不是学习会话', { exact: false }).first()).toBeVisible()
    await expect(repair).toBeEnabled()
    expect(nova.provider.requests).toHaveLength(2)
  } finally {
    await writeFile(metadataPath, stored)
  }

  nova.provider.enqueue({ kind: 'text', text: 'NOVA_WIDGET_REPAIR_ACCEPTED' })
  await repair.click()
  await expect(nova.page.getByText('NOVA_WIDGET_REPAIR_ACCEPTED', { exact: true })).toBeVisible()
  await waitLearnTurnSettled(nova, sessionId)
  expect(nova.provider.requests).toHaveLength(3)
  expect(nova.pageErrors).toEqual([])
})

test('openui 支持 Diagram 架构图、可排序数值表与水平柱状图，放大弹窗同步状态且深浅主题下无横向溢出', async ({ nova }) => {
  const learn = await startLearnSession(nova)
  const flow = learningFlow(nova)

  const script = [
    'root = Col([diagram, table, hbar])',
    '$node = 0',
    'ui = {id: "ui", tag: "UI", label: "界面组件", sub: "发起请求", tier: "primary", detail: "收集用户操作并发送 `invoke` 命令"}',
    'bridge = {id: "bridge", label: "类型化桥接", detail: "校验参数并转发至主进程"}',
    'store = {id: "store", label: "会话存储", sub: "单一写入源", detail: "序列化落盘并广播状态变更"}',
    'e1 = {from: "ui", to: "bridge", label: "invoke"}',
    'e2 = {from: "bridge", to: "store", label: "persist"}',
    'diagram = Diagram({nodes: [ui, bridge, store], edges: [e1, e2], zones: [{label: "渲染层", nodeIds: ["ui"]}]}, $node)',
    'rows = [["直读数据库", "38 ms", {text: "偏慢", badge: "基线", tone: "warning"}], ["内存缓存", "4 ms", {text: "-89%", delta: "-89%", spark: [38, 18, 8, 4]}]]',
    'table = Table(["模块", "平均延迟", "趋势"], rows)',
    'hbar = Chart("hbar", [{label: "直读数据库", value: 38}, {label: "内存缓存", value: 4}], "ms")'
  ].join('\n')

  nova.provider.enqueue({
    kind: 'text',
    text: `结构与性能拆解如下：\n\n\`\`\`openui\n${script}\n\`\`\`\n\nNOVA_E2E_UPGRADED_OPENUI`
  })
  await learn.send('展示架构图、延迟对比表和水平柱状图')
  await expect(nova.page.getByText('NOVA_E2E_UPGRADED_OPENUI', { exact: false })).toBeVisible()
  await learn.settle()

  const widget = flow.locator('.inline-ui').first()
  await expect(widget.locator('.inline-ui__diagram svg')).toBeVisible()
  const inspector = widget.locator('.inline-ui__diagram-inspector')
  await expect(inspector).toContainText('界面组件')
  await expect(inspector.locator('code.inline-ui__inline-code')).toHaveText('invoke')
  await expect(widget.locator('.inline-ui__cell--num').first()).toBeVisible()
  await expect(widget.locator('.inline-ui__cell-spark svg')).toHaveCount(1)
  await expect(widget.locator('.inline-ui__chart-svg')).toBeVisible()

  // 三态列排序：升序 -> 降序
  const latencySortBtn = widget.locator('.inline-ui__th-btn', { hasText: '平均延迟' })
  await latencySortBtn.click()
  await expect(widget.locator('.inline-ui__table tbody tr').first()).toContainText('内存缓存')
  await latencySortBtn.click()
  await expect(widget.locator('.inline-ui__table tbody tr').first()).toContainText('直读数据库')

  // 无横向溢出
  const overflow = await widget.evaluate(el => el.scrollWidth - el.clientWidth)
  expect(overflow).toBeLessThanOrEqual(1)

  // 放大弹窗与内联状态同步
  await widget.getByRole('button', { name: '放大查看' }).click()
  const dialog = nova.page.getByRole('dialog', { name: '放大查看交互组件' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '会话存储' }).click()
  await expect(dialog.locator('.inline-ui__diagram-inspector')).toContainText('会话存储')
  await dialog.getByRole('button', { name: '关闭' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(inspector).toContainText('会话存储')

  // 深浅主题切换不产生脚本或渲染报错
  await nova.page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  await expect(nova.page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(widget.locator('.inline-ui__diagram svg')).toBeVisible()
  await nova.page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
  await expect(nova.page.locator('html')).toHaveAttribute('data-theme', 'light')

  // 验证 8 步长链路蛇形折行与 1:1 比例封顶（不被窄 viewBox 拉伸成大字报）
  await nova.page.setViewportSize({ width: 1280, height: 860 })
  const snakeScript = [
    'nodes = [{id: "n0", tag: "入口", label: "用户输入", sub: "CLI 读一行"}, {id: "n1", tag: "装配", label: "系统提示词"}, {id: "n2", label: "历史裁剪"}, {id: "n3", label: "请求模型"}, {id: "n4", label: "解析返回"}, {id: "n5", label: "执行工具"}, {id: "n6", label: "写回结果"}, {id: "n7", tag: "终态", label: "最终输出"}]',
    'edges = [{from: "n0", to: "n1", label: "装配"}, {from: "n1", to: "n2"}, {from: "n2", to: "n3"}, {from: "n3", to: "n4"}, {from: "n4", to: "n5"}, {from: "n5", to: "n6"}, {from: "n6", to: "n7"}, {from: "n6", to: "n3", label: "循环"}]',
    'root = Diagram({nodes: nodes, edges: edges})'
  ].join('\n')
  nova.provider.enqueue({ kind: 'text', text: `执行循环：\n\n\`\`\`openui\n${snakeScript}\n\`\`\`\n\nNOVA_E2E_SNAKE_DIAGRAM` })
  await learn.send('画出 8 步调用循环')
  await expect(nova.page.getByText('NOVA_E2E_SNAKE_DIAGRAM', { exact: false })).toBeVisible()
  await learn.settle()

  const snakeCanvas = flow.locator('.inline-ui__diagram-canvas').nth(1)
  const snakeMetrics = await snakeCanvas.evaluate(canvas => {
    const svg = canvas.querySelector('svg.inline-ui__diagram-svg') as SVGSVGElement
    const vbWidth = Number(svg.getAttribute('viewBox')?.split(/\s+/)[2] ?? '0')
    const svgRect = svg.getBoundingClientRect()
    const boxRects = Array.from(svg.querySelectorAll('rect.inline-ui__diagram-box')).map(el => el.getBoundingClientRect())
    const rowBuckets = new Set(boxRects.map(r => Math.round((r.top + r.bottom) / 2)))
    return {
      canvasHeight: canvas.getBoundingClientRect().height,
      scale: vbWidth > 0 ? svgRect.width / vbWidth : 0,
      maxBoxW: Math.max(...boxRects.map(r => r.width)),
      maxBoxH: Math.max(...boxRects.map(r => r.height)),
      boxCount: boxRects.length,
      rowCount: rowBuckets.size
    }
  })
  expect(snakeMetrics.boxCount).toBe(8)
  expect(snakeMetrics.rowCount).toBe(2)
  expect(snakeMetrics.canvasHeight).toBeLessThanOrEqual(380)
  expect(snakeMetrics.scale).toBeGreaterThan(0.75)
  expect(snakeMetrics.scale).toBeLessThanOrEqual(1.02)
  expect(snakeMetrics.maxBoxW).toBeLessThanOrEqual(185)
  expect(snakeMetrics.maxBoxH).toBeLessThanOrEqual(70)

  expect(nova.pageErrors).toEqual([])
})

test('流式尾部禁点 Compare 与 Table 排序，封口后纯数 Stat、单位去重、Plot 断奇点、堆叠面积图及未绑定 Tabs 弹窗同步均正常', async ({ nova }) => {
  const learn = await startLearnSession(nova)
  const flow = learningFlow(nova)

  const script = [
    'cmp = Compare({src: "nova-image://sess-e2e/0123456789abcdef.png", label: "优化前"}, {src: "nova-image://sess-e2e/fedcba9876543210.png", label: "优化后"})',
    'stats = Row([Stat("纯数", "123"), Stat("小数", "0.5"), Bars([{label: "平均耗时", value: 38}], "ms")])',
    'plot = Plot("1/(x-0.01)", [-1, 1])',
    'stackedArea = Chart("area", {labels: ["T1", "T2", "T3"], series: [{name: "读", values: [20, 25, 30]}, {name: "写", values: [15, 20, 25]}]}, "ms", {stacked: true})',
    'tbl = Table(["模块", "耗时"], [["慢查询", "90 ms"], ["快缓存", "10 ms"]])',
    'tabs = Tabs([{label: "首页", content: Text("概览")}, {label: "次页", content: Text("细节")}])',
    'root = Col([cmp, stats, plot, stackedArea, tbl, tabs])'
  ].join('\n')

  nova.provider.enqueue({
    kind: 'hold',
    id: 'openui-fixes-tail',
    before: `分析视图：\n\n\`\`\`openui\n${script}\n`,
    text: '```\n\nNOVA_E2E_FIXES_DONE'
  })
  await learn.send('验证交互禁用与 7 项修复')

  const widget = flow.locator('.inline-ui').first()
  await expect(widget.locator('input[type="range"][aria-label="前后对比滑块"]')).toBeDisabled()
  await expect(widget.locator('.inline-ui__compare-toggle')).toBeDisabled()
  await expect(widget.locator('.inline-ui__th-btn').first()).toBeDisabled()
  await expect(widget.getByRole('tab', { name: '次页' })).toBeDisabled()

  nova.provider.release('openui-fixes-tail')
  await expect(nova.page.getByText('NOVA_E2E_FIXES_DONE', { exact: false })).toBeVisible()
  await learn.settle()

  // 纯数字/小数 Stat 不拆分假单位
  const statEls = widget.locator('.inline-ui__stat')
  await expect(statEls.nth(0).locator('.inline-ui__stat-num')).toHaveText('123')
  await expect(statEls.nth(0).locator('.inline-ui__stat-unit')).toHaveCount(0)
  await expect(statEls.nth(1).locator('.inline-ui__stat-num')).toHaveText('0.5')
  await expect(statEls.nth(1).locator('.inline-ui__stat-unit')).toHaveCount(0)

  // Bars 单位不重复
  await expect(widget.locator('.inline-ui__bars-value')).toHaveText('38ms')

  // Plot 在 1/(x-0.01) 奇点两侧断开
  const strokeCount = await widget.locator('.inline-ui__plot svg path[fill="none"]').count()
  expect(strokeCount).toBeGreaterThanOrEqual(2)

  // Compare、Table 排序与未绑定 Tabs 在放大弹窗中操作，关闭后与内联视图同步
  await widget.getByRole('button', { name: '放大查看' }).click()
  const dialog = nova.page.getByRole('dialog', { name: '放大查看交互组件' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '并排对比' }).click()
  await dialog.locator('.inline-ui__th-btn', { hasText: '耗时' }).click()
  await dialog.getByRole('tab', { name: '次页' }).click()
  await dialog.getByRole('button', { name: '关闭' }).click()
  await expect(dialog).toHaveCount(0)

  await expect(widget.locator('.inline-ui__compare-sidegrid')).toBeVisible()
  await expect(widget.locator('.inline-ui__table tbody tr').first()).toContainText('快缓存')
  await expect(widget.getByRole('tab', { name: '次页' })).toHaveAttribute('aria-selected', 'true')
  expect(nova.pageErrors).toEqual([])
})

test('含历史 present_visualization 工具记录的旧会话在重载后可正常加载并继续对话', async ({ nova }) => {
  const sessionId = await createLearnSession(nova)
  nova.provider.enqueue({ kind: 'text', text: 'SEED_DONE' })
  await sendLearningPrompt(nova, '初始化会话磁盘记录')
  await expect(nova.page.getByText('SEED_DONE', { exact: false })).toBeVisible()
  await waitLearnTurnSettled(nova, sessionId)

  const sessionDir = path.join(nova.profileRoot, 'userData', 'sessions', sessionId)
  const timestamp = Date.now()
  const legacyMessages = [
    { id: 'legacy-user', parentId: null, role: 'user', content: '查看历史架构图', timestamp },
    {
      id: 'legacy-assistant',
      parentId: 'legacy-user',
      role: 'assistant',
      content: '已为你保存历史架构说明。',
      messageSchemaVersion: 2,
      blocks: [
        {
          type: 'tool',
          toolCallId: 'legacy-viz-call',
          toolName: 'present_visualization',
          arguments: { title: '旧版结构图', draft: '## 旧版草稿\n\n```flow\nUI -> Main: 调用\n```' },
          status: 'success',
          result: '已展示可视化：旧版结构图'
        },
        { type: 'text', content: '已为你保存历史架构说明。' }
      ],
      timestamp: timestamp + 1
    }
  ]
  await writeFile(
    path.join(sessionDir, 'messages.jsonl'),
    `${legacyMessages.map(m => JSON.stringify(m)).join('\n')}\n`,
    'utf8'
  )
  const meta = JSON.parse(await readFile(path.join(sessionDir, 'session.json'), 'utf8')) as Record<string, unknown>
  await writeFile(
    path.join(sessionDir, 'session.json'),
    JSON.stringify({ ...meta, currentLeafId: 'legacy-assistant', messageCount: 2, updatedAt: timestamp + 1 }, null, 2),
    'utf8'
  )

  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))

  const flow = learningFlow(nova)
  await expect(flow.getByText('查看历史架构图')).toBeVisible()
  await expect(flow.getByText('已为你保存历史架构说明。')).toBeVisible()
  await expect(nova.page.locator('iframe')).toHaveCount(0)

  const reqOffset = nova.provider.requests.length
  nova.provider.enqueue({ kind: 'text', text: 'LEGACY_CONTINUE_OK' })
  await sendLearningPrompt(nova, '接着讲讲旧版结构里的 Main')
  await expect(nova.page.getByText('LEGACY_CONTINUE_OK', { exact: false })).toBeVisible()
  await waitLearnTurnSettled(nova, sessionId)

  const reqBody = JSON.stringify(nova.provider.requests[reqOffset]?.body ?? {})
  expect(reqBody).toContain('查看历史架构图')
  expect(reqBody).toContain('接着讲讲旧版结构里的 Main')
  expect(nova.pageErrors).toEqual([])
})

test('学习会话支持 Quiz 多选漏选与重练错题、Svg 热点联动，以及真实离线 CPython WASM 沙箱执行与逐行追踪恢复', async ({ nova }) => {
  test.setTimeout(90_000)
  const learn = await startLearnSession(nova)
  const flow = learningFlow(nova)

  const quizAndSvgScript = [
    '$idx = 0',
    'q1 = {q: "切片输出是什么？", code: "nums = [10, 20, 30]\\nprint(nums[1:])", lang: "python", options: ["[10, 20]", "[20, 30]"], answer: 1, explain: "从下标 1 切到末尾"}',
    'q2 = {q: "哪些类型不可变？", options: ["list", "tuple", "str"], answer: "BC", explain: "tuple 与 str 不可变"}',
    'quiz = Quiz([q1, q2], "Python 核心自测")',
    'c0 = {type: "rect", id: "n0", x: 20, y: 20, w: 80, h: 40, rx: 8, fill: "accent", label: "头节点", tip: "首元素 10"}',
    'c1 = {type: "rect", id: "n1", x: 140, y: 20, w: 80, h: 40, rx: 8, fill: "surface", stroke: "info", label: "尾节点", tip: "末元素 30"}',
    'edge = {type: "line", x1: 100, y1: 40, x2: 140, y2: 40, arrow: true, label: "next"}',
    'svg = Svg([c0, c1, edge], "0 0 250 84", "节点指针图")',
    'trace = CodeTrace("acc = 1\\nacc += 2\\nprint(acc)", [{line: 1, note: "初始化", vars: {acc: 1}}, {line: 3, note: "输出", vars: {acc: 3}, out: "3"}], "累加追踪", "python")',
    'root = Col([quiz, svg, trace])'
  ].join('\n')

  nova.provider.enqueue({
    kind: 'text',
    text: `互动练习如下：\n\n\`\`\`openui\n${quizAndSvgScript}\n\`\`\`\n\nNOVA_E2E_LEARN_LAB`
  })
  await learn.send('来一套 Python 互动练习')
  await expect(nova.page.getByText('NOVA_E2E_LEARN_LAB', { exact: false })).toBeVisible()
  await learn.settle()

  const widget = flow.locator('.inline-ui').first()

  // 1) Quiz：第 1 题选对后解锁内嵌 Python 代码块离线运行（真实唤醒 Pyodide CPython WASM）
  await widget.getByRole('radio', { name: /\[20, 30\]/ }).click()
  await expect(widget.getByText('从下标 1 切到末尾')).toBeVisible()
  await widget.locator('.inline-ui__quiz-question').first().getByRole('button', { name: '运行' }).click()
  await expect(widget.locator('.inline-ui__code-output-pre')).toContainText('[20, 30]', { timeout: 35_000 })

  // 第 2 题多选故意漏选 str：显示「漏选」，点「重练错题」只重置第 2 题
  await widget.getByRole('checkbox', { name: /tuple/ }).click()
  await widget.getByRole('button', { name: '提交本题' }).click()
  await expect(widget.locator('.inline-ui__quiz-option.is-missed')).toContainText('漏选')
  await widget.getByRole('button', { name: '重练错题（1 题）' }).click()
  await expect(widget.getByText('正确 1 / 1')).toBeVisible()

  // 2) Svg：热点胶囊与图形点击切换说明，深色主题下 accent 标签有翻转对比色
  await widget.locator('.inline-ui__svg-chip', { hasText: '尾节点' }).click()
  await expect(widget.locator('.inline-ui__svg-detail')).toContainText('末元素 30')

  // 3) CodeTrace 真实 CPython 沙箱双坏周期 + 递归/原地变更正常周期验证
  const trace = widget.locator('.inline-ui__trace')
  await trace.getByRole('button', { name: '编辑并实跑' }).click()
  const editor = trace.getByRole('textbox', { name: '编辑 Python 代码' })

  // 坏周期 1：语法错误定位行号，控件保持在视口内可继续操作
  await editor.fill('x = 1\nif x == 1\n    print(x)')
  await trace.getByRole('button', { name: '运行并更新追踪' }).click()
  const errAlert = trace.locator('.inline-ui__trace-error')
  await expect(errAlert).toContainText('SyntaxError')
  await expect(errAlert).toContainText('第 2 行')
  await expect(trace.getByRole('button', { name: '运行并更新追踪' })).toBeInViewport()

  // 坏周期 2：运行时异常定位行号并保留异常前已执行的步骤
  await editor.fill('items = [1]\nitems.append(2)\nz = 1 / 0')
  await trace.getByRole('button', { name: '运行并更新追踪' }).click()
  await expect(errAlert).toContainText('ZeroDivisionError')
  await expect(errAlert).toContainText('第 3 行')

  // 正常恢复周期：递归与列表原地修改实跑成功，放大弹窗同步保留 CPython 实跑状态
  await trace.getByRole('button', { name: '编辑并实跑' }).click()
  await trace.getByRole('textbox', { name: '编辑 Python 代码' }).fill(
    'def fact(n):\n    if n <= 1:\n        return 1\n    return n * fact(n - 1)\n\nans = fact(3)\nprint(ans)'
  )
  await trace.getByRole('button', { name: '运行并更新追踪' }).click()
  await expect(trace.locator('.inline-ui__trace-live-badge')).toContainText('CPython 实跑')
  await expect(errAlert).toHaveCount(0)

  // 打开放大弹窗，验证实跑追踪跨弹窗同步，且无横向溢出
  await widget.getByRole('button', { name: '放大查看' }).click()
  const dialog = nova.page.getByRole('dialog', { name: '放大查看交互组件' })
  await expect(dialog.locator('.inline-ui__trace-live-badge')).toContainText('CPython 实跑')
  await dialog.getByRole('button', { name: '关闭' }).click()

  // Svg 窄 viewBox 比例封顶，不被拉伸成巨型大字报
  const svgScale = await widget.locator('svg.inline-ui__svg-canvas').evaluate(el => {
    const vbWidth = Number(el.getAttribute('viewBox')?.split(/\s+/)[2] ?? '0')
    return vbWidth > 0 ? el.getBoundingClientRect().width / vbWidth : 0
  })
  expect(svgScale).toBeGreaterThan(0.75)
  expect(svgScale).toBeLessThanOrEqual(1.2)

  // 推进到递归深层步，验证调用栈与变量面板展示
  await trace.locator('.inline-ui__trace-pill', { hasText: '6' }).click()
  await expect(trace.locator('.inline-ui__trace-stack')).toContainText('fact(')

  const overflow = await widget.evaluate(el => el.scrollWidth - el.clientWidth)
  expect(overflow).toBeLessThanOrEqual(1)

  // 切换真实深色主题并完整重载页面：验证 Quiz 进度、Svg 选中热点与 CodeTrace 实跑状态全部持久化恢复
  await nova.invoke('settings:set', { theme: 'dark' })
  await nova.page.reload()
  await nova.page.waitForFunction(() => Boolean((window as typeof window & { api?: unknown }).api))
  await expect(nova.page.locator('html')).toHaveAttribute('data-theme', 'dark')

  const restoredWidget = learningFlow(nova).locator('.inline-ui').first()
  await expect(restoredWidget.getByText('正确 1 / 1')).toBeVisible()
  await expect(restoredWidget.locator('.inline-ui__svg-detail')).toContainText('末元素 30')
  await expect(restoredWidget.locator('.inline-ui__trace-live-badge')).toContainText('CPython 实跑')
  await expect(restoredWidget.locator('.inline-ui__trace-counter')).toContainText('第 6 / 11 步')
  await expect(restoredWidget.locator('.inline-ui__trace-stack')).toContainText('fact(n=2)')

  expect(nova.pageErrors).toEqual([])
})
