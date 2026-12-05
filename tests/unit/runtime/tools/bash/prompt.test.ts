/**
 * prompt.ts 单元测试
 *
 * 覆盖：三种 shell 家族（bash / pwsh / cmd）渲染出不同描述
 */
import { describe, it, expect } from 'vitest'
import { renderBashDescription } from '@runtime/tools/bash/prompt'

describe('renderBashDescription', () => {
  it('bash/zsh/sh 渲染为 bash 家族描述', () => {
    const text = renderBashDescription('bash', 'linux')
    expect(text).toContain('POSIX shell')
    expect(text).toContain('Linux')
    expect(text).toContain('workdir')
  })

  it('pwsh 渲染为 PowerShell 家族描述', () => {
    const text = renderBashDescription('pwsh', 'win32')
    expect(text).toContain('PowerShell')
    expect(text).toContain('Windows')
    // 不应出现 POSIX 专属提示
    expect(text).not.toContain('POSIX shell')
  })

  it('powershell 渲染为 PowerShell 家族描述', () => {
    const text = renderBashDescription('powershell', 'win32')
    expect(text).toContain('PowerShell')
  })

  it('cmd 渲染为 cmd 家族描述', () => {
    const text = renderBashDescription('cmd', 'win32')
    expect(text).toContain('cmd.exe')
    expect(text).toContain('Windows')
  })

  it('macOS 描述包含 macOS', () => {
    const text = renderBashDescription('zsh', 'darwin')
    expect(text).toContain('macOS')
  })

  it('描述里包含截断阈值与文件路径提示', () => {
    const text = renderBashDescription('bash', 'linux')
    expect(text).toContain('nova-bash-')
    expect(text).toContain('2000')
    expect(text).toContain('50KB')
  })

  it('描述里包含工具偏好（find / Grep 替代 find / grep）', () => {
    const text = renderBashDescription('bash', 'linux')
    expect(text).toContain('`find` tool')
    expect(text).toContain('Grep')
  })

  it('三种 shell 生成的描述互不相同', () => {
    const bash = renderBashDescription('bash', 'linux')
    const pwsh = renderBashDescription('pwsh', 'win32')
    const cmd = renderBashDescription('cmd', 'win32')
    expect(bash).not.toBe(pwsh)
    expect(pwsh).not.toBe(cmd)
    expect(bash).not.toBe(cmd)
  })

  it('长任务指导不教 nohup、不提时限，说明 ref 机制', () => {
    const bash = renderBashDescription('bash', 'linux')
    expect(bash).not.toContain('nohup')
    expect(bash).not.toContain('timeout')
    expect(bash).not.toContain('time limit')
    expect(bash).not.toContain('force-kill')
    expect(bash).not.toContain('120')
    expect(bash).toContain('Long-running')
    expect(bash).toContain('shell_session')
    expect(bash).toContain('ref')
    expect(bash).toContain('trailing newline')
  })

  it('三个 shell family 的长任务指导齐全', () => {
    const bash = renderBashDescription('bash', 'linux')
    const pwsh = renderBashDescription('pwsh', 'win32')
    const cmd = renderBashDescription('cmd', 'win32')
    for (const text of [bash, pwsh, cmd]) {
      expect(text).toContain('Long-running')
      expect(text).toContain('shell_session')
      expect(text).toContain('stop')
    }
  })

  it('三个 shell family 都把临时文件引向各自的系统临时目录，并禁止写盘符根与工作区外', () => {
    const cases = [
      [renderBashDescription('bash', 'linux'), '${TMPDIR:-/tmp}'],
      [renderBashDescription('pwsh', 'win32'), '$env:TEMP'],
      [renderBashDescription('cmd', 'win32'), '%TEMP%']
    ] as const
    for (const [text, tempDir] of cases) {
      expect(text).toContain(tempDir)
      expect(text).toContain('drive roots')
      expect(text).toContain('cannot be undone')
      expect(text).toContain('checkpoint')
    }
  })
})
