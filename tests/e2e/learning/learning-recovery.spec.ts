import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '../fixtures/nova'
import {
  checkpointToolTurn, createLearnSession, fillLearningAnswer, installOutlineBuildSuccess,
  learningDock, learningFlow, openOutlinePane, outlineTopicRow, sendLearningPrompt,
  waitLearnTurnSettled, writeSampleCode
} from './learningFlow'

for (const outcome of ['failed', 'cancelled'] as const) {
  test(`评估${outcome === 'failed' ? '失败' : '停止'}后重试会实际重新评估，同一回答只保存一次`, async ({ nova }) => {
    const sessionId = await createLearnSession(nova)
    nova.provider.enqueue(checkpointToolTurn(`retry-${outcome}`))
    await sendLearningPrompt(nova, '考考我数据保存过程')
    await waitLearnTurnSettled(nova, sessionId)
    await fillLearningAnswer(nova, '从持久化记录恢复数据')
    nova.provider.enqueue(outcome === 'failed'
      ? { kind: 'error', status: 401 }
      : { kind: 'hold', id: 'assessment-hold', text: '未完成的评估' })
    await learningDock(nova).getByRole('button', { name: '提交', exact: true }).click()
    if (outcome === 'cancelled') {
      await nova.page.getByRole('button', { name: '中断生成' }).click()
      await nova.provider.waitForAbortCount(1)
    }
    await waitLearnTurnSettled(nova, sessionId)
    const previousRun = await nova.getRunSnapshot(sessionId)
    let stage = 0
    nova.provider.setTurnFactory(record => {
      if (stage++ === 0) return { kind: 'tool', name: 'learning_context', arguments: {} }
      if (stage === 2) {
        const messages = record.body.messages as Array<{ role: string; content: unknown }>
        const context = JSON.parse(String(messages.filter(message => message.role === 'tool').at(-1)?.content)) as {
          cursorVersion: number; attempt: { attemptId: string }; checkpoint: { checkpointId: string }
        }
        return { kind: 'tool', name: 'learning_assess', arguments: {
          cursorVersion: context.cursorVersion, attemptId: context.attempt.attemptId,
          checkpointId: context.checkpoint.checkpointId, verdict: 'understanding_observed',
          summary: '能独立说明数据来源', factReferences: []
        } }
      }
      return { kind: 'text', text: '重新评估完成' }
    })
    await learningFlow(nova).getByRole('button', { name: '重试', exact: true }).click()
    await expect.poll(async () => (await nova.invoke('learning:get-surface', { sessionId })).questions[0]?.assessment?.verdict).toBe('understanding_observed')
    await expect(nova.page.getByText('重新评估完成', { exact: false })).toBeVisible()
    await waitLearnTurnSettled(nova, sessionId)
    expect((await nova.getRunSnapshot(sessionId))?.runId).not.toBe(previousRun?.runId)
    await expect(learningFlow(nova).getByRole('article', { name: 'Message from user' }).filter({ hasText: '从持久化记录恢复数据' })).toHaveCount(1)
    expect(nova.pageErrors).toEqual([])
  })
}

test('主题讲解被截断不点亮进度，继续后正常完成才点亮', async ({ nova }) => {
  const sessionId = await createLearnSession(nova)
  await writeSampleCode(nova.workspacePath)
  installOutlineBuildSuccess(nova.provider, { sourceId: null, sourcePath: null })
  const pane = await openOutlinePane(nova)
  await pane.getByRole('button', { name: '生成大纲' }).click()
  await outlineTopicRow(pane, '应用如何启动').click()
  nova.provider.setTurnFactory(() => null)
  await nova.invoke('settings:set', { maxToolRounds: 1 })
  nova.provider.enqueue({ kind: 'tool', name: 'learning_context', arguments: {} })
  await pane.getByRole('button', { name: '从这里开始学' }).click()
  await expect.poll(async () => (await nova.getRunSnapshot(sessionId))?.incompleteReason).toBe('max_rounds')
  const surface = await nova.invoke('learning:get-surface', { sessionId })
  expect(surface.nodeProgress).toEqual([])
  await nova.invoke('settings:set', { maxToolRounds: null })
  nova.provider.enqueue({ kind: 'text', text: '完整讲解启动流程' })
  await nova.invoke('learning:command', { sessionId, command: {
    commandId: 'resume-truncated-lesson', sessionId, expectedClearGeneration: surface.clearGeneration,
    expectedCursorVersion: surface.cursorVersion, action: { type: 'resume' }
  } })
  await expect.poll(async () => (await nova.invoke('learning:get-surface', { sessionId })).nodeProgress).toEqual([{ nodeId: 'topic-startup', state: 'explained' }])
  expect(nova.pageErrors).toEqual([])
})

test('回答完成保留档案草稿，过期主题可单独更新并刷新详情', async ({ nova }) => {
  const sessionId = await createLearnSession(nova)
  await writeSampleCode(nova.workspacePath)
  const info = { sourceId: null as string | null, sourcePath: null as string | null }
  installOutlineBuildSuccess(nova.provider, info)
  const pane = await openOutlinePane(nova)
  await pane.getByRole('button', { name: '生成大纲' }).click()
  await expect(outlineTopicRow(pane, '应用如何启动')).toBeVisible()
  const before = await nova.invoke('learning:get-surface', { sessionId })
  await pane.getByRole('button', { name: '大纲操作' }).click()
  await nova.page.getByRole('menuitem', { name: '我的学习档案' }).click()
  nova.provider.setTurnFactory(() => null)
  nova.provider.enqueue({ kind: 'hold', id: 'profile-hold', text: '回答已完成' })
  await sendLearningPrompt(nova, '讲讲启动顺序')
  await expect(nova.page.getByRole('button', { name: '中断生成' })).toBeVisible()
  await pane.getByRole('textbox', { name: '背景', exact: true }).fill('正在编辑的背景')
  nova.provider.release('profile-hold')
  await expect(nova.page.getByText('回答已完成', { exact: false })).toBeVisible()
  await waitLearnTurnSettled(nova, sessionId)
  await expect(pane.getByRole('textbox', { name: '背景', exact: true })).toHaveValue('正在编辑的背景')
  await pane.getByRole('button', { name: '返回大纲' }).click()
  if (!info.sourcePath) throw new Error('缺少主题出处')
  await writeFile(path.join(nova.workspacePath, info.sourcePath), 'export function changedEntry(): string { return "changed" }\n')
  await outlineTopicRow(pane, '应用如何启动').click()
  await expect(pane.getByRole('button', { name: '更新这个主题' })).toBeVisible()
  nova.provider.setTurnFactory(record => {
    const messages = record.body.messages as Array<{ content?: unknown }>
    const prompt = JSON.parse(String(messages.find(message => typeof message.content === 'string' && message.content.includes('skeleton_knowledge_compile'))?.content)) as {
      updateTopic: { nodeId: string }; evidenceFragments: Array<{ sourceId: string; path: string }>
    }
    expect(prompt.updateTopic.nodeId).toBe('topic-startup')
    expect(prompt.evidenceFragments.every(fragment => fragment.path === info.sourcePath)).toBe(true)
    return { kind: 'text', text: JSON.stringify({ schemaVersion: 2, nodes: [{
      nodeId: 'topic-startup', title: '应用如何启动', summary: '更新后的启动流程', learningGoal: '说清新启动流程',
      navDimension: 'startup_runtime', parentNodeId: null, concepts: [],
      claims: [{ kind: 'source_fact', text: '新入口返回启动结果', sourceIds: [prompt.evidenceFragments[0]!.sourceId] }],
      prerequisiteNodeIds: [], relatedNodeIds: [], flowNextNodeIds: []
    }] }) }
  })
  await pane.getByRole('button', { name: '更新这个主题' }).click()
  await expect(pane.getByText('说清新启动流程', { exact: true })).toBeVisible()
  await expect(pane.getByRole('button', { name: '更新这个主题' })).toHaveCount(0)
  const after = await nova.invoke('learning:get-surface', { sessionId })
  expect(after.tree.nodes.filter(node => node.nodeId !== 'topic-startup')).toEqual(before.tree.nodes.filter(node => node.nodeId !== 'topic-startup'))
  expect(after.tree.edges).toEqual(before.tree.edges)
  expect(nova.pageErrors).toEqual([])
})
