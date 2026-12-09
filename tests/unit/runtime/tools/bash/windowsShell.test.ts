/**
 * Windows 真实 shell 边界：起本机真进程，断言退出码、方言与输出编码。
 * 不用 pwsh7 冒充 5.1，也不用 Buffer.from(utf8) 冒充控制台字节。
 */
import { describe, it, expect } from 'vitest'
import { existsSync } from 'fs'
import { join } from 'path'
import iconv from 'iconv-lite'
import { getShellConfig, spawnShell, waitForChildProcess } from '@runtime/tools/bash/shell'
import { resolveOutputEncoding } from '@runtime/tools/bash/consoleCodePage'
import { StreamOutputSanitizer } from '@runtime/tools/bash/outputSanitizer'
import type { ShellConfig } from '@runtime/tools/bash/types'

/** 英文 Windows 常见 437，写不出中文，源头会变成 '?'。样本必须能在当前码页无损往返。 */
const OUTPUT_SAMPLES = ['中文测试', 'café ñ'] as const

function sampleRepresentableIn(encoding: string): string | undefined {
  return OUTPUT_SAMPLES.find(sample => iconv.decode(iconv.encode(sample, encoding), encoding) === sample)
}

const systemRoot = process.env['SystemRoot'] ?? 'C:/Windows'
const powershell5 = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const cmdExe = join(systemRoot, 'System32', 'cmd.exe')
const pwsh7 = join(process.env['ProgramFiles'] ?? 'C:/Program Files', 'PowerShell', '7', 'pwsh.exe')
const gitBash = join(process.env['ProgramFiles'] ?? 'C:/Program Files', 'Git', 'bin', 'bash.exe')
const isWindows = process.platform === 'win32'

async function runShell(config: ShellConfig, command: string) {
  const encoding = await resolveOutputEncoding(config.name)
  const stdout = new StreamOutputSanitizer(encoding)
  const stderr = new StreamOutputSanitizer(encoding)
  const child = spawnShell(config, command, process.cwd(), process.env)
  let out = ''
  let err = ''
  child.stdout?.on('data', (chunk: Buffer) => { out += stdout.push(chunk) })
  child.stderr?.on('data', (chunk: Buffer) => { err += stderr.push(chunk) })
  const exitCode = await waitForChildProcess(child)
  return { exitCode, out: out + stdout.flush(), err: err + stderr.flush() }
}

for (const shell of [powershell5, pwsh7]) {
  describe.skipIf(!isWindows || !existsSync(shell))(shell, () => {
    const config = () => getShellConfig(shell)

    it.each([
      ["Write-Error 'cmdlet failed'", 1],
      [`& '${cmdExe}' /c exit 5; Write-Output 'recovered'`, 0],
      [`& '${cmdExe}' /c exit 5; Write-Error 'cmdlet failed'`, 1],
      [`& '${cmdExe}' /c exit 7`, 7]
    ])('保留 PowerShell 最终语句状态：%s', async (command, exitCode) => {
      expect((await runShell(config(), command)).exitCode).toBe(exitCode)
    }, 20_000)
  })
}

describe.skipIf(!isWindows || !existsSync(powershell5))('Windows PowerShell 5.1 真实进程', () => {
  const config = () => getShellConfig(powershell5)

  it('非 ASCII 输出按控制台活动代码页解码，不是乱码', async ({ skip }) => {
    const encoding = await resolveOutputEncoding(config().name)
    const sample = sampleRepresentableIn(encoding)
    if (!sample) {
      // 当前活动代码页表示不了任何候选非 ASCII 样本，源头会写成 '?'，断言没有意义
      skip()
      return
    }
    const result = await runShell(config(), `Write-Output '${sample}'`)
    expect(result.exitCode).toBe(0)
    expect(result.out).toContain(sample)
  }, 20_000)

  it('退出码包装不破坏纯 cmdlet、尾部注释与命令自带的 exit', async () => {
    const cmdlet = await runShell(config(), 'Write-Output hi # note')
    expect(cmdlet.exitCode).toBe(0)
    expect(cmdlet.out).toContain('hi')
    const inner = await runShell(config(), 'exit 3')
    expect(inner.exitCode).toBe(3)
  }, 30_000)
})

describe.skipIf(!isWindows || (!existsSync(pwsh7) && !existsSync(gitBash)))('Windows 默认 shell 方言', () => {
  it('装有 pwsh7 或 Git Bash 时不落到不支持 && 的 5.1', () => {
    expect(getShellConfig().name).not.toBe('powershell')
  })

  it('模型习惯的 && 串联在默认 shell 上真的能跑', async () => {
    const result = await runShell(getShellConfig(), 'echo line1 && echo line2')
    expect(result.exitCode).toBe(0)
    expect(result.out).toContain('line1')
    expect(result.out).toContain('line2')
  }, 20_000)
})