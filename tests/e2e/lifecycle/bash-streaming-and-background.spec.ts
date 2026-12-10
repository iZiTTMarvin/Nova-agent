import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '../fixtures/nova'
import { SETTINGS_SET } from '../../../src/shared/ipc/channels'
import type { RecordedRequest } from '../fixtures/fake-runtime'

const TICK_COMMAND = 'node -e "setInterval(()=>console.log(\'tick\'),300)"'

function findSessionRef(requests: RecordedRequest[]): string | null {
  for (const request of requests) {
    const messages = request.body['messages']
    if (!Array.isArray(messages)) continue
    for (const message of messages) {
      const content = (message as { content?: unknown }).content
      if (typeof content !== 'string') continue
      const match = /psn_[A-Za-z0-9_-]{12}/.exec(content)
      if (match) return match[0]
    }
  }
  return null
}

test('运行中终端输出流式可见、封顶 64 KiB 且零落盘，显式后台启动可 list 与双 stop', async ({ nova }, testInfo) => {
  test.setTimeout(120_000)
  await nova.invoke(SETTINGS_SET, { defaultPermissionMode: 'auto' })
  const sessionId = (await nova.createSession('default')).currentSessionId!

  // 文件闸门在测试输出目录（不污染工作区）：命令先吐出 >75 KiB 数据并等待闸门文件再退出
  await mkdir(testInfo.outputDir, { recursive: true })
  const gatePath = testInfo.outputPath('stream-release.gate').replace(/\\/g, '/')
  const streamCmd =
    `node -e "const fs=require('fs');process.stdout.write('X'.repeat(72*1024)+'\\nLIVE_STREAM_TAIL_OK\\n');const t=setInterval(()=>{if(fs.existsSync('${gatePath}')){clearInterval(t);console.log('LIVE_STREAM_FINAL')}},60)"`

  nova.provider.enqueue(
    { kind: 'tool', name: 'bash', arguments: { command: streamCmd, description: '流式终端输出测试' }, callId: 'tc_stream_live' },
    { kind: 'text', text: 'STREAM_DONE_MARKER' }
  )
  await nova.sendPrompt('运行一段持续输出的前台命令')

  // 展开正在运行的 bash 工具行，验证实时输出区域出现并封顶 64 KiB
  const traceHeader = nova.page.locator('.tool-trace-row__header').first()
  await expect(traceHeader).toBeVisible({ timeout: 10_000 })
  await traceHeader.click()
  const liveBox = nova.page.locator('[data-live-tool-output="true"]')
  await expect(liveBox).toBeVisible({ timeout: 15_000 })
  await expect(liveBox).toContainText('LIVE_STREAM_TAIL_OK')
  const liveText = (await liveBox.locator('pre').textContent()) ?? ''
  expect(Buffer.byteLength(liveText, 'utf8')).toBeLessThanOrEqual(64 * 1024)

  // 释放闸门，等命令正常完成：终态结果保留，瞬态 live 区域消失，且会话盘 messages.jsonl 无 tool_output_delta
  await writeFile(gatePath, 'go', 'utf8')
  await expect(nova.page.getByText('STREAM_DONE_MARKER')).toBeVisible({ timeout: 15_000 })
  await nova.waitUntilIdle()
  await expect(liveBox).toHaveCount(0)
  const messagesRaw = await readFile(
    path.join(nova.profileRoot, 'userData', 'sessions', sessionId, 'messages.jsonl'),
    'utf8'
  )
  expect(messagesRaw).not.toContain('tool_output_delta')
  expect(messagesRaw).toContain('LIVE_STREAM_FINAL')

  // 显式 background=true 启动即得 ref，可 list，且连续两次 stop 幂等成功
  nova.provider.enqueue(
    { kind: 'tool', name: 'bash', arguments: { command: TICK_COMMAND, background: true, description: '显式后台命令' }, callId: 'tc_bg_explicit' },
    { kind: 'tool', name: 'shell_session', arguments: { action: 'list' }, callId: 'tc_bg_list' },
    { kind: 'text', text: 'BG_EXPLICIT_STARTED' }
  )
  await nova.sendPrompt('以后台方式启动长命令并列出进程')
  await expect(nova.page.getByText('BG_EXPLICIT_STARTED')).toBeVisible({ timeout: 15_000 })
  await nova.waitUntilIdle()

  const ref = findSessionRef(nova.provider.requests)
  expect(ref).not.toBeNull()
  const listReqBody = JSON.stringify(nova.provider.requests.at(-1)!.body.messages)
  expect(listReqBody).toContain(ref!)
  expect(listReqBody).toContain('不会自动归入本轮可撤销清单')

  nova.provider.enqueue(
    { kind: 'tool', name: 'shell_session', arguments: { ref: ref!, action: 'stop' }, callId: 'tc_bg_stop1' },
    { kind: 'tool', name: 'shell_session', arguments: { ref: ref!, action: 'stop' }, callId: 'tc_bg_stop2' },
    { kind: 'text', text: 'BG_DOUBLE_STOPPED' }
  )
  await nova.sendPrompt('停止该后台进程两次验证幂等')
  await expect(nova.page.getByText('BG_DOUBLE_STOPPED')).toBeVisible({ timeout: 15_000 })
  await nova.waitUntilIdle()
  const stopReqBody = JSON.stringify(nova.provider.requests.at(-1)!.body.messages)
  expect(stopReqBody).toContain('此前已结束')
  expect(nova.pageErrors).toEqual([])
})
