import { expect, test } from '../fixtures/nova'
import type { Locator } from '@playwright/test'

const MIN_WIDTH = 900
const MIN_HEIGHT = 650

test.use({ skipViewportResize: true })

/** 控件必须完整落在视口内：只断言 visible 会放过被裁到窗口外的按钮 */
async function expectInsideViewport(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible()
  const box = await locator.boundingBox()
  expect(box).not.toBeNull()
  const viewport = await locator.page().evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight
  }))
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.y).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 1)
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height + 1)
}

test('最小窗口 900×650：输入、发送、侧栏切换与队列条都留在视口内，并能完成一轮对话 @gate', async ({ nova }) => {
  const nativeWindow = await nova.app.browserWindow(nova.page)
  const minimum = await nativeWindow.evaluate(win => win.getMinimumSize())
  expect(minimum).toEqual([MIN_WIDTH, MIN_HEIGHT])
  await nativeWindow.evaluate((win, [width, height]) => win.setSize(width, height), [MIN_WIDTH, MIN_HEIGHT] as const)
  await expect.poll(() => nativeWindow.evaluate(win => win.getSize())).toEqual(minimum)
  const contentSize = await nativeWindow.evaluate(win => win.getContentSize())
  await expect.poll(() => nova.page.evaluate(() => [innerWidth, innerHeight])).toEqual(contentSize)

  const overflow = await nova.page.evaluate(() => ({
    doc: document.documentElement.scrollWidth - window.innerWidth,
    body: document.body.scrollWidth - window.innerWidth
  }))
  expect(overflow.doc).toBeLessThanOrEqual(0)
  expect(overflow.body).toBeLessThanOrEqual(0)

  const input = nova.page.getByLabel('消息输入')
  const send = nova.page.getByRole('button', { name: '发送', exact: true })
  await expectInsideViewport(input)
  await expectInsideViewport(send)

  // 侧栏表面切换：两个方向的按钮都要可点且不被裁出窗口
  const surfaceSwitch = nova.page.getByRole('group', { name: '开发或学习表面' })
  await expectInsideViewport(surfaceSwitch)
  await surfaceSwitch.getByRole('button', { name: '学习' }).click()
  await expect(surfaceSwitch).toHaveAttribute('data-surface', 'learn')
  await expectInsideViewport(surfaceSwitch)
  await surfaceSwitch.getByRole('button', { name: '开发' }).click()
  await expect(surfaceSwitch).toHaveAttribute('data-surface', 'dev')
  await expect(input).toBeEditable()
  await expectInsideViewport(send)

  // 侧栏面板开合与视图切换：窄窗下面板挤占主区，输入区仍不得被裁出窗口
  const inspectorToggle = nova.page.getByRole('button', { name: '审阅、文件与浏览面板' })
  await inspectorToggle.click()
  await nova.page.waitForFunction(() => {
    const panel = document.querySelector('.inspector-panel')
    return panel !== null && panel.getBoundingClientRect().width > 0 && panel.getAnimations().length === 0
  })
  await nova.page.getByRole('button', { name: '打开工作区文件' }).click()
  const filesTab = nova.page.getByTestId('inspector-tab-files')
  await expect(filesTab).toHaveAttribute('aria-selected', 'true')
  await nova.page.getByRole('button', { name: '打开视图' }).click()
  await nova.page.getByRole('menuitem', { name: '打开审阅' }).click()
  await expect(nova.page.getByTestId('inspector-tab-review')).toHaveAttribute('aria-selected', 'true')
  await expectInsideViewport(nova.page.getByRole('tablist', { name: '面板视图' }))
  await filesTab.click()
  await expect(filesTab).toHaveAttribute('aria-selected', 'true')
  await expectInsideViewport(input)
  await expectInsideViewport(send)
  await inspectorToggle.click()
  await expectInsideViewport(send)

  // 右侧总览在最小窗口下同样不得溢出（窄窗会换成 inspector 形态，两种都要覆盖）
  await nova.page.getByRole('button', { name: '查看会话总览', exact: true }).click()
  const statusCard = nova.page.locator('.session-status-rail .session-status').first()
  await expectInsideViewport(statusCard)
  await nova.page.getByRole('button', { name: '收起会话总览', exact: true }).click()
  await expectInsideViewport(send)

  // 运行中再发一条 → 队列条出现，输入区与发送按钮仍留在视口内
  nova.provider.enqueue(
    {
      kind: 'raw',
      events: [
        { payload: { choices: [{ delta: { content: 'NOVA_MIN_WINDOW_FIRST' }, finish_reason: null }] }, delayMs: 2_000 },
        { payload: { choices: [{ delta: {}, finish_reason: 'stop' }] } }
      ]
    },
    { kind: 'text', text: 'NOVA_MIN_WINDOW_SECOND' }
  )
  await nova.sendPrompt('最小窗口第一条')
  await expect.poll(async () => (await nova.getRunSnapshot())?.status, { timeout: 15_000 }).toBe('running')
  await nova.sendPrompt('最小窗口第二条')

  const queued = nova.page.locator('.input-queue__entry').first()
  await expectInsideViewport(queued)
  await expectInsideViewport(input)
  await expectInsideViewport(send)

  await nova.waitUntilIdle()
  await expect(nova.page.getByText('NOVA_MIN_WINDOW_SECOND', { exact: false }).first()).toBeVisible()
  await expect(input).toBeEditable()

  const finalOverflow = await nova.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(finalOverflow).toBeLessThanOrEqual(0)
})