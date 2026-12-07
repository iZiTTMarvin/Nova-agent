import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '../fixtures/nova'
import {
  SETTINGS_SET,
  SUBAGENTS_CREATE,
  SUBAGENT_LIST_PROJECTIONS
} from '../../../src/shared/ipc/channels'
import type { SubAgentSpec } from '../../../src/shared/settings/types'

const floatingCard = '.session-status-rail:not(.session-status-rail--inspector) .session-status'

test('会话状态浮层：右上角玻璃卡片、双主题、平滑避让释放合成层、审阅互斥与窄窗降级', async ({ nova }, info) => {
  await nova.page.setViewportSize({ width: 1600, height: 1000 })
  const session = await nova.createSession('default')
  const sessionId = session.currentSessionId!
  await expect(nova.page.locator(floatingCard)).toHaveCount(0)
  await nova.page.screenshot({ path: info.outputPath('status-empty.png') })
  expect(await nova.page.evaluate(() => {
    const chat = document.querySelector('.chat-workspace > .chat-panel')!.getBoundingClientRect()
    return document.querySelector('.chat-workspace')!.getBoundingClientRect().right - chat.right
  })).toBeLessThan(2)

  // 空会话点顶栏图标直接弹出浮层卡片，不挤出右侧边栏；入口字号受控、无改动点击变更审查可打开空审阅，Escape 收起后卸载
  await nova.page.getByRole('button', { name: '查看会话总览', exact: true }).click()
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'true')
  await expect(nova.page.locator('.inspector-panel')).toHaveAttribute('aria-hidden', 'true')
  await expect(nova.page.locator(`${floatingCard} .session-status__entry`).first()).toHaveCSS('font-size', '12.5px')
  await nova.page.locator(floatingCard).getByRole('button', { name: '变更审查', exact: true }).click()
  await expect(nova.page.locator('.inspector-panel')).toHaveAttribute('aria-hidden', 'false')
  await expect(nova.page.locator('.inspector-panel')).toContainText('当前会话暂无可审阅的文件改动')
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'false')
  await nova.page.getByRole('button', { name: '查看会话总览', exact: true }).click()
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'true')
  await nova.page.keyboard.press('Escape')
  await expect(nova.page.locator(floatingCard)).toHaveCount(0)

  nova.provider.enqueue(
    { kind: 'tool', name: 'todo_write', arguments: { todos: [
      { content: '整理显示入口', status: 'in_progress', priority: 'medium' },
      { content: '检查联动', status: 'pending', priority: 'medium' }
    ] } },
    { kind: 'tool', name: 'read', arguments: { path: 'e2e-marker.txt' } },
    { kind: 'tool', name: 'write', arguments: { path: 'e2e-marker.txt', content: 'Updated by status test\n' } },
    { kind: 'tool', name: 'todo_write', arguments: { todos: [
      { content: '整理显示入口', status: 'completed', priority: 'medium' },
      { content: '检查联动', status: 'completed', priority: 'medium' }
    ] } },
    { kind: 'text', text: 'STATUS_FIRST_ROUND_COMPLETE' }
  )
  await nova.sendPrompt('整理入口并检查联动')
  await nova.waitUntilIdle()

  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'true')
  await expect(nova.page.locator(floatingCard).getByLabel('任务清单')).toContainText('2/2')
  await expect(nova.page.locator(floatingCard).locator('[data-status="completed"]')).toHaveCount(2)
  const reviewEntry = nova.page.locator(floatingCard).getByRole('button', { name: /变更审查/ })
  await expect(reviewEntry).toContainText('+1')
  await expect(reviewEntry).toContainText('−1')

  // 净改动 IPC 在真实夹具里的一次往返耗时（大会话卡顿风险的基线记录）
  const sessionDiffMs = await nova.page.evaluate(async (sid) => {
    const api = (window as unknown as { api?: { invoke: (channel: string, ...args: unknown[]) => Promise<unknown> } }).api
    if (!api) throw new Error('window.api is not available')
    const start = performance.now()
    await api.invoke('get-session-diffs', { sessionId: sid })
    return performance.now() - start
  }, sessionId)
  console.log(`[session-status] get-session-diffs 往返耗时 ${sessionDiffMs.toFixed(1)}ms`)

  // 零文档流占位，且卡片与阅读列不相交
  const geometry = await nova.page.evaluate(() => {
    const workspace = document.querySelector('.chat-workspace')!.getBoundingClientRect()
    const chat = document.querySelector('.chat-workspace > .chat-panel')!.getBoundingClientRect()
    const panel = document.querySelector('.session-status')!.getBoundingClientRect()
    const composer = document.querySelector('.chat-panel__composer-inner')!.getBoundingClientRect()
    return { workspaceRight: workspace.right, chatRight: chat.right, panelLeft: panel.left, composerRight: composer.right }
  })
  expect(Math.abs(geometry.workspaceRight - geometry.chatRight)).toBeLessThan(2)
  expect(geometry.panelLeft).toBeGreaterThanOrEqual(geometry.composerRight + 8)

  for (const theme of ['dark', 'light'] as const) {
    await nova.invoke(SETTINGS_SET, { theme })
    await nova.page.reload()
    await expect(reviewEntry).toContainText('+1')
    await expect(nova.page.locator(floatingCard)).toHaveCSS('backdrop-filter', 'blur(16px) saturate(1.25)')
    await expect.poll(() => nova.page.locator(floatingCard).evaluate(panel => {
      const entries = panel.querySelectorAll('.session-status__entry')
      const last = entries[entries.length - 1]!
      const bounds = panel.getBoundingClientRect()
      return bounds.bottom - last.getBoundingClientRect().bottom
    })).toBeGreaterThanOrEqual(10)
    await nova.page.screenshot({ path: info.outputPath(`status-${theme}.png`) })
  }

  // 与右侧审阅面板互斥，撤销本轮改动，再点顶栏胶囊直接收起右栏并切回浮层
  await reviewEntry.click()
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-tiny', 'true')
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'false')
  await expect(nova.page.getByRole('button', { name: '撤销本轮待审改动' })).toBeVisible()
  await nova.page.screenshot({ path: info.outputPath('status-inspector.png') })

  nova.provider.enqueue(
    { kind: 'tool', name: 'write', arguments: { path: 'second.txt', content: 'second round\n' } },
    { kind: 'text', text: 'STATUS_SECOND_ROUND_COMPLETE' }
  )
  await nova.sendPrompt('再写一个文件')
  await nova.waitUntilIdle()
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'false')
  await expect(nova.page.getByLabel('审阅轮次').locator('option')).toHaveCount(2)
  await nova.page.getByRole('button', { name: '撤销本轮待审改动' }).click()
  await expect.poll(() => readFile(path.join(nova.workspacePath, 'e2e-marker.txt'), 'utf8')).toBe('Nova Electron E2E marker\n')
  expect(await readFile(path.join(nova.workspacePath, 'second.txt'), 'utf8')).toBe('second round\n')

  await nova.page.getByRole('button', { name: '查看会话总览', exact: true }).click()
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'true')
  await expect(nova.page.locator('.inspector-panel')).toHaveAttribute('aria-hidden', 'true')
  // 拒绝第一轮后净改动随之更新：只剩第二轮的 second.txt（+1 −0）
  await expect(reviewEntry).toContainText('+1')
  await expect(reviewEntry).toContainText('−0')

  // 历史消息操作在浮层展开时仍正常可用
  const user = nova.page.getByRole('article', { name: 'Message from user' }).first()
  await user.hover()
  await user.getByRole('button', { name: '复制此消息', exact: true }).click()
  await user.getByRole('button', { name: '编辑并重发', exact: true }).click()
  await expect(user.getByLabel('编辑消息', { exact: true })).toHaveValue('整理入口并检查联动')
  await user.getByRole('button', { name: '取消', exact: true }).click()

  // 中屏（1420×800，聊天区宽 > 1128px）：验证收起与展开全程存在平滑左/右移过渡、宽度不变，且收起落定后撤掉 transform 释放合成层
  await nova.page.setViewportSize({ width: 1420, height: 800 })
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'true')
  const shiftMotion = await nova.page.evaluate(async () => {
    const flow = document.querySelector<HTMLElement>('.chat-messages__flow-inner')!
    const composer = document.querySelector<HTMLElement>('.chat-panel__composer-inner')!
    const workspace = document.querySelector<HTMLElement>('.chat-workspace')!
    const collapseBtn = document.querySelector<HTMLButtonElement>('.session-status__collapse')!
    const topbarCapsule = document.querySelector<HTMLButtonElement>('.session-status__topbar-capsule')!

    const waitSettled = async () => {
      const start = performance.now()
      while (performance.now() - start < 900) {
        if (workspace.getAttribute('data-status-motion') === 'false' && flow.getAnimations().length === 0) break
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      }
    }
    await waitSettled()

    const wsBox = workspace.getBoundingClientRect()
    const expandedFlow = flow.getBoundingClientRect()
    const expandedComposer = composer.getBoundingClientRect()
    const centeredLeft = wsBox.left + (wsBox.width - expandedFlow.width) / 2
    const widths: number[] = [expandedFlow.width]
    const collapseLefts: number[] = [expandedFlow.left]

    collapseBtn.click()
    const collapseStart = performance.now()
    while (performance.now() - collapseStart < 900) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      const box = flow.getBoundingClientRect()
      widths.push(box.width)
      collapseLefts.push(box.left)
      if (workspace.getAttribute('data-status-motion') === 'false' && flow.getAnimations().length === 0 && Math.abs(box.left - centeredLeft) < 1) {
        break
      }
    }
    const settledCollapsedTransform = getComputedStyle(flow).transform
    const settledCollapsedBackdrop = getComputedStyle(document.querySelector('.session-status')!).backdropFilter

    const expandLefts: number[] = [flow.getBoundingClientRect().left]
    topbarCapsule.click()
    const expandStart = performance.now()
    while (performance.now() - expandStart < 900) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      const box = flow.getBoundingClientRect()
      widths.push(box.width)
      expandLefts.push(box.left)
      if (workspace.getAttribute('data-status-motion') === 'false' && flow.getAnimations().length === 0 && Math.abs(box.left - expandedFlow.left) < 1) {
        break
      }
    }

    const hasIntermediate = (samples: number[], a: number, b: number) => {
      const lo = Math.min(a, b) + 2
      const hi = Math.max(a, b) - 2
      return samples.some(x => x > lo && x < hi)
    }

    return {
      expandedWidth: expandedFlow.width,
      expandedLeft: expandedFlow.left,
      composerLeftDelta: Math.abs(expandedFlow.left - expandedComposer.left),
      centeredLeft,
      widthSpread: Math.max(...widths) - Math.min(...widths),
      collapseHadIntermediate: hasIntermediate(collapseLefts, expandedFlow.left, centeredLeft),
      expandHadIntermediate: hasIntermediate(expandLefts, centeredLeft, expandedFlow.left),
      settledCollapsedTransform,
      settledCollapsedBackdrop
    }
  })

  expect(shiftMotion.expandedWidth).toBeCloseTo(768, 0)
  expect(shiftMotion.expandedLeft).toBeLessThan(shiftMotion.centeredLeft - 10)
  expect(shiftMotion.composerLeftDelta).toBeLessThanOrEqual(1)
  expect(shiftMotion.widthSpread).toBeLessThanOrEqual(0.5)
  expect(shiftMotion.collapseHadIntermediate).toBe(true)
  expect(shiftMotion.expandHadIntermediate).toBe(true)
  expect(shiftMotion.settledCollapsedTransform).toBe('none')
  expect(shiftMotion.settledCollapsedBackdrop).toBe('none')

  // 极窄窗（900×700）：放不下浮层时自动降级进右侧 Inspector，工作区按钮仍可一键切回常规页签
  await nova.page.setViewportSize({ width: 900, height: 700 })
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-tiny', 'true')
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'false')
  await nova.page.getByRole('button', { name: '查看会话总览', exact: true }).click()
  const inspectorStatus = nova.page.locator('.inspector-panel').getByLabel('会话总览', { exact: true })
  await expect(inspectorStatus).toBeVisible()
  await expect(nova.page.locator('.inspector-panel')).toHaveCSS('opacity', '1')
  await nova.page.screenshot({ path: info.outputPath('status-compact.png') })

  const workspaceToggle = nova.page.getByRole('button', { name: '审阅、文件与浏览面板', exact: true })
  await workspaceToggle.click()
  await expect(inspectorStatus).toHaveCount(0)
  await expect(nova.page.getByRole('tab', { name: '审阅' })).toBeVisible()
  await workspaceToggle.click()
  await expect(nova.page.locator('.inspector-panel')).toHaveAttribute('aria-hidden', 'true')

  await nova.createSession('default')
  await expect(inspectorStatus).toHaveCount(0)
  await nova.selectSession(sessionId)
  expect(nova.pageErrors).toEqual([])
})

test('会话总览子代理分区复用列表行且不含提及入口与旧状态点', async ({ nova }) => {
  await nova.page.setViewportSize({ width: 1600, height: 1000 })
  const session = await nova.createSession('default')
  const sessionId = session.currentSessionId!
  const preset: SubAgentSpec = {
    id: 'e2e-status-subagent',
    name: 'E2E 总览探针',
    description: '总览子代理分区验证探针',
    enabled: true,
    allowedTools: ['ls'],
    prompt: 'NOVA_E2E_STATUS_SUBAGENT_LANE 检查目录结构。',
    maxToolRounds: 2
  }
  await nova.invoke(SUBAGENTS_CREATE, {
    preset,
    location: 'project',
    workspaceRoot: nova.workspacePath
  })

  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'task',
      arguments: {
        subagent_type: preset.id,
        description: '核对工作区清单',
        task: '检查工作区内的核心文件'
      },
      callId: 'call_status_subagent'
    },
    { kind: 'text', text: 'STATUS_SUBAGENT_DISPATCHED' }
  )
  nova.provider.enqueueLane('NOVA_E2E_STATUS_SUBAGENT_LANE', {
    kind: 'hold',
    id: 'status-subagent-hold',
    text: 'STATUS_SUBAGENT_DONE'
  })

  await nova.sendPrompt('派发一个后台子代理检查工作区')
  await nova.waitUntilIdle()

  const projections = await nova.invoke(SUBAGENT_LIST_PROJECTIONS, { parentSessionId: sessionId })
  const child = projections.find(item => item.profile.profileId === preset.id)
  if (!child) throw new Error('后台派发后未生成子代理投影')

  const topbarBtn = nova.page.locator('.session-status__topbar-capsule')
  await expect(topbarBtn).toBeVisible()
  if ((await topbarBtn.getAttribute('aria-expanded')) !== 'true') {
    await topbarBtn.click()
  }
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'true')

  const subagentSection = nova.page.locator(`${floatingCard} .session-status__section[aria-label="子代理"]`)
  await expect(subagentSection).toBeVisible()
  await expect(subagentSection).not.toContainText('@提及')
  await expect(subagentSection.locator('.agent-dot')).toHaveCount(0)

  const row = subagentSection.locator('.subagent-roster-row').first()
  await expect(row).toBeVisible()
  await expect(row.locator('.subagent-status-glyph')).toBeVisible()
  await expect(row.locator('.subagent-name-chip')).toHaveText(child.nickname)
  await expect(row.locator('.subagent-roster-row__title')).toHaveText('核对工作区清单')
  await expect(row.locator('button')).toHaveCount(0)
  await expect(row.locator('.subagent-communication-row__chevron')).toHaveCount(0)

  // 点击列表行打开右栏详情，同时收起悬浮总览卡片
  await row.click()
  await expect(nova.page.getByRole('region', { name: '子代理详情' })).toBeVisible()
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'false')

  nova.provider.enqueue({ kind: 'text', text: 'STATUS_SUBAGENT_RELAY' })
  nova.provider.release('status-subagent-hold')
  await nova.waitUntilIdle()
  expect(nova.pageErrors).toEqual([])
})

test('默认 1200×800 窗口下浮窗不压字、工具栏单行且无 Skip 误显', async ({ nova }) => {
  await nova.page.setViewportSize({ width: 1200, height: 800 })

  // 1. 无 Skip to content 白框误显
  const skipBox = await nova.page.locator('a[data-testid="skip-to-content"]').boundingBox()
  if (skipBox) {
    expect(skipBox.width).toBeLessThanOrEqual(2)
  }

  // 2. 展开总览浮窗（有 todo）后，正文/输入框右缘与浮窗左缘不重叠
  nova.provider.enqueue(
    {
      kind: 'tool',
      name: 'todo_write',
      arguments: {
        todos: [{ content: '默认窗口几何核对', status: 'in_progress', priority: 'high' }]
      },
      callId: 'call_todo_1200'
    },
    { kind: 'text', text: 'DEFAULT_1200_GEOMETRY_OK' }
  )
  await nova.sendPrompt('检查 1200x800 默认窗口布局')
  await expect(nova.page.getByText('DEFAULT_1200_GEOMETRY_OK', { exact: true })).toBeVisible()
  await nova.waitUntilIdle()

  const floatingCard = '.session-status-rail:not(.session-status-rail--inspector) .session-status'
  await expect(nova.page.locator(floatingCard)).toHaveAttribute('data-expanded', 'true')
  const cardBox = await nova.page.locator(floatingCard).boundingBox()
  const composerBox = await nova.page.locator('.chat-panel__composer-inner').boundingBox()
  expect(cardBox).not.toBeNull()
  expect(composerBox).not.toBeNull()
  expect(cardBox!.x).toBeGreaterThanOrEqual(composerBox!.x + composerBox!.width + 4)

  // 3. 输入框工具栏严格单行且不横向溢出（审阅关闭与打开两种状态），hover 上下文圆环浮层实际可命中不被裁切
  const assertSingleRowFooter = async () => {
    const metrics = await nova.page.locator('.chat-composer__footer').evaluate(el => {
      const footer = el.getBoundingClientRect()
      const start = el.querySelector('.chat-composer__footer-start')?.getBoundingClientRect()
      const end = el.querySelector('.chat-composer__footer-end')?.getBoundingClientRect()
      return {
        footerHeight: footer.height,
        footerLeft: footer.left,
        footerRight: footer.right,
        startTop: start?.top ?? 0,
        startLeft: start?.left ?? 0,
        endTop: end?.top ?? 0,
        endRight: end?.right ?? 0
      }
    })
    expect(Math.abs(metrics.startTop - metrics.endTop)).toBeLessThanOrEqual(8)
    expect(metrics.footerHeight).toBeLessThanOrEqual(48)
    expect(metrics.startLeft).toBeGreaterThanOrEqual(metrics.footerLeft - 1)
    expect(metrics.endRight).toBeLessThanOrEqual(metrics.footerRight + 1)
  }
  await assertSingleRowFooter()

  await nova.page.locator('.context-indicator').hover()
  const contextPopover = nova.page.locator('.context-popover')
  await expect(contextPopover).toBeVisible()
  const popoverHit = await contextPopover.evaluate(el => {
    const rect = el.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const topEl = document.elementFromPoint(cx, cy)
    return {
      width: rect.width,
      height: rect.height,
      inViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
      hitInsidePopover: Boolean(topEl && el.contains(topEl))
    }
  })
  expect(popoverHit.width).toBeGreaterThan(100)
  expect(popoverHit.height).toBeGreaterThan(40)
  expect(popoverHit.inViewport).toBe(true)
  expect(popoverHit.hitInsidePopover).toBe(true)
  await nova.page.getByLabel('消息输入').hover()
  await expect(contextPopover).toBeHidden()

  // 打开审阅面板（420px），验证窄态下工具栏仍保持单行
  await nova.page.getByRole('button', { name: /打开.*检查|审阅|文件/ }).first().click().catch(async () => {
    await nova.page.keyboard.press('Control+Shift+E')
  })
  await assertSingleRowFooter()
  expect(nova.pageErrors).toEqual([])
})
