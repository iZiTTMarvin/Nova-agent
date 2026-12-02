import { expect, test } from '../fixtures/nova'

test('思考强度点击和拖动松手后不闪回旧档位', async ({ nova }) => {
  await nova.invoke('save-llm-registry', {
    version: 2,
    providers: [{
      id: 'effort-provider', name: 'Effort', baseUrl: nova.provider.baseUrl,
      apiKey: 'nova-e2e-key', enabled: true,
      models: [{ id: 'minimax', modelId: 'glm-5.2', displayName: 'GLM-5.2', reasoningEffort: 'high' }]
    }],
    activeModel: { providerId: 'effort-provider', modelEntryId: 'minimax' }
  })
  await nova.page.reload()
  const trigger = nova.page.getByRole('button', { name: '切换模型' })
  await expect(trigger).toContainText('· High')
  await trigger.click()
  const slider = nova.page.getByRole('slider', { name: '思考强度' })
  await slider.evaluate(element => {
    const label = element.parentElement?.querySelector('.effort-panel__value')
    if (!label) throw new Error('Missing effort label')
    new MutationObserver(() => {
      element.setAttribute('data-label-history', `${element.getAttribute('data-label-history') ?? ''}${label.textContent},`)
    }).observe(label, { subtree: true, childList: true, characterData: true })
  })
  const box = await slider.boundingBox()
  if (!box) throw new Error('Missing effort slider bounds')
  for (const gesture of ['click', 'drag']) {
    for (let index = 0; index < 6; index += 1) {
      const target = index % 2 === 0 ? 'Max' : 'High'
      const previousX = index % 2 === 0 ? box.x + box.width / 2 : box.x + box.width - 1
      const targetX = index % 2 === 0 ? box.x + box.width - 1 : box.x + box.width / 2
      await slider.evaluate(element => element.setAttribute('data-label-history', ''))
      await nova.page.mouse.move(gesture === 'drag' ? previousX : targetX, box.y + box.height / 2)
      await nova.page.mouse.down()
      if (gesture === 'drag') await nova.page.mouse.move(targetX, box.y + box.height / 2, { steps: 5 })
      await expect(slider).toHaveAttribute('aria-valuetext', target)
      await nova.page.mouse.up()
      await expect(slider).toHaveAttribute('aria-busy', 'false')
      expect(await slider.getAttribute('data-label-history')).toBe(`${target},`)
      expect((await nova.getWorkspace()).reasoningEffortOverride).toBe(target === 'Max' ? 'max' : null)
    }
  }
  expect(nova.pageErrors).toEqual([])
})

test('模型与思考强度按会话持久化，新会话继承当前显示值', async ({ nova }, testInfo) => {
  const providerId = 'provider-e2e-reasoning'
  const mirrorId = 'provider-e2e-mirror'
  const gptRef = { providerId, modelEntryId: 'gpt' }
  const minimaxRef = { providerId, modelEntryId: 'minimax' }
  const mirrorRef = { providerId: mirrorId, modelEntryId: 'minimax-mirror' }

  await nova.invoke('save-llm-registry', {
    version: 2,
    providers: [
      {
        id: providerId,
        name: 'E2E Models',
        baseUrl: nova.provider.baseUrl,
        apiKey: 'nova-e2e-key',
        enabled: true,
        models: [
          { id: 'gpt', modelId: 'gpt-5.4', displayName: 'GPT-5.4' },
          { id: 'minimax', modelId: 'MiniMax-M3', displayName: 'MiniMax-M3' }
        ]
      },
      {
        id: mirrorId,
        name: 'Mirror Models',
        baseUrl: nova.provider.baseUrl,
        apiKey: 'nova-e2e-key',
        enabled: true,
        models: [{ id: 'minimax-mirror', modelId: 'MiniMax-M3', displayName: 'MiniMax-M3' }]
      }
    ],
    activeModel: gptRef
  })
  await nova.page.reload()
  await expect(nova.page.getByLabel('消息输入')).toBeVisible()

  const trigger = nova.page.getByRole('button', { name: '切换模型' })
  await expect(trigger).toContainText('GPT-5.4')
  await expect(trigger).toContainText('· 关闭')

  await trigger.click()
  const slider = nova.page.getByRole('slider', { name: '思考强度' })
  await expect(slider).toHaveAttribute('aria-valuemax', '4')
  await expect(nova.page.locator('.effort-slider__stop')).toHaveCount(5)
  await expect(nova.page.locator('.effort-slider__stop--default')).toHaveCount(1)
  await slider.press('End')
  await expect(slider).toHaveClass(/effort-slider--stellar/)
  await expect(nova.page.locator('.effort-panel__value')).toHaveText('XHigh')
  await expect(trigger).toContainText('· XHigh')
  await slider.press('Escape')
  await expect(slider).toBeHidden()

  const original = await nova.getWorkspace()
  expect(original.currentSessionId).not.toBeNull()
  expect(original.activeModelRef).toEqual(gptRef)
  expect(original.reasoningEffortOverride).toBe('xhigh')

  const inherited = await nova.createFreshSession('default')
  expect(inherited.activeModelRef).toEqual(gptRef)
  expect(inherited.reasoningEffortOverride).toBe('xhigh')

  await trigger.click()
  await nova.page.getByRole('option', { name: 'MiniMax-M3' }).click()
  await expect(trigger).toContainText('MiniMax-M3')
  await expect(nova.page.locator('.effort-panel__value')).toHaveText('开启')
  expect((await nova.getWorkspace()).activeModelRef).toEqual(minimaxRef)

  const requestCountBeforeSwitchProbe = nova.provider.requests.length
  nova.provider.enqueue({ kind: 'text', text: 'MODEL_SWITCH_WIRE_OK' })
  await nova.sendPrompt('验证切换后的模型请求')
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(requestCountBeforeSwitchProbe + 1)
  expect(nova.provider.requests.at(-1)?.body.model).toBe('MiniMax-M3')

  await trigger.click()
  await nova.page.getByRole('option', { name: 'GPT-5.4' }).click()
  await expect(trigger).toContainText('GPT-5.4')
  expect((await nova.getWorkspace()).activeModelRef).toEqual(gptRef)

  const requestCountBeforeSwitchBackProbe = nova.provider.requests.length
  nova.provider.enqueue({ kind: 'text', text: 'MODEL_SWITCH_BACK_WIRE_OK' })
  await nova.sendPrompt('验证切回后的模型请求')
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(requestCountBeforeSwitchBackProbe + 1)
  expect(nova.provider.requests.at(-1)?.body.model).toBe('gpt-5.4')

  // 跨服务商搜索：同名模型靠行内服务商小标区分，选中同时切换服务商与模型
  await trigger.click()
  await nova.page.locator('.ms-search').click()
  await nova.page.getByLabel('搜索模型').fill('minimax')
  const mirrorRow = nova.page.locator('.ms-list .ms-row[role="option"]', { hasText: 'Mirror Models' })
  await expect(mirrorRow).toBeVisible()
  await expect(nova.page.locator('.ms-chip__name')).toHaveText('全部服务商')
  await mirrorRow.click()
  await expect(trigger).toContainText('MiniMax-M3')
  await expect(nova.page.locator('.ms-chip__name')).toHaveText('Mirror Models')
  await expect(nova.page.getByLabel('搜索模型')).toHaveValue('')
  expect((await nova.getWorkspace()).activeModelRef).toEqual(mirrorRef)

  const toggleSlider = nova.page.getByRole('slider', { name: '思考强度' })
  await expect(toggleSlider).toHaveAttribute('aria-valuemax', '1')
  await expect(nova.page.locator('.effort-slider__stop')).toHaveCount(2)
  await toggleSlider.press('Home')
  await expect(toggleSlider).toHaveAttribute('aria-valuetext', '关闭')
  expect((await nova.getWorkspace()).reasoningEffortOverride).toBe('none')
  await toggleSlider.press('ArrowRight')
  await expect(toggleSlider).toHaveAttribute('aria-valuetext', '开启')
  const toggleBox = await toggleSlider.boundingBox()
  if (!toggleBox) throw new Error('Missing toggle slider')
  await nova.page.mouse.move(toggleBox.x + toggleBox.width - 1, toggleBox.y + toggleBox.height / 2)
  await nova.page.mouse.down()
  await nova.page.mouse.move(toggleBox.x + 1, toggleBox.y + toggleBox.height / 2)
  await nova.page.mouse.up()
  await expect(toggleSlider).toHaveAttribute('aria-valuetext', '关闭')
  await toggleSlider.press('End')
  await expect(toggleSlider).toHaveAttribute('aria-valuetext', '开启')

  // 窄窗口：二级列表两侧都放不下时挂弹窗内，不得出屏不可达。
  // 保持弹窗开着直接 resize，避开 Popover hide 后 50ms 内禁止重开的库级守卫。
  await nova.page.setViewportSize({ width: 400, height: 800 })
  await nova.page.locator('.ms-chip').click()
  const flyBox = await nova.page.locator('.ms-fly').boundingBox()
  if (!flyBox) throw new Error('Missing provider flyout')
  expect(flyBox.x).toBeGreaterThanOrEqual(0)
  expect(flyBox.x + flyBox.width).toBeLessThanOrEqual(400)
  await nova.page.keyboard.press('Escape')
  await nova.page.keyboard.press('Escape')
  await nova.page.setViewportSize({ width: 1200, height: 800 })

  await nova.page.screenshot({ path: testInfo.outputPath('model-reasoning-controls.png') })

  await nova.page.reload()
  await expect(trigger).toContainText('MiniMax-M3')
  await expect(trigger).toContainText('· 开启')
  await trigger.click()
  await expect(nova.page.locator('.effort-panel__value')).toHaveText('开启')
  await nova.page.getByRole('slider', { name: '思考强度' }).press('Escape')

  await nova.selectSession(original.currentSessionId!)
  await expect(trigger).toContainText('GPT-5.4')
  await expect(trigger).toContainText('· XHigh')
  await trigger.click()
  await expect(nova.page.locator('.effort-panel__value')).toHaveText('XHigh')
  await nova.page.getByRole('slider', { name: '思考强度' }).press('Escape')

  const requestCountInOriginalSession = nova.provider.requests.length
  nova.provider.enqueue({ kind: 'text', text: 'MODEL_SESSION_ISOLATION_WIRE_OK' })
  await nova.sendPrompt('验证原会话仍使用原模型')
  await nova.waitUntilIdle()
  expect(nova.provider.requests).toHaveLength(requestCountInOriginalSession + 1)
  expect(nova.provider.requests.at(-1)?.body.model).toBe('gpt-5.4')

  expect(nova.pageErrors).toEqual([])
})