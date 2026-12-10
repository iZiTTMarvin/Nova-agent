/**
 * shell.ts 单元测试
 *
 * 覆盖：Shell 发现 / 环境注入 / 自定义 shell 路径 / killProcessTree（Unix only）
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawn, ChildProcess } from 'child_process'
import {
  getShellConfig,
  getShellEnv,
  killProcessTree,
  spawnShell,
  waitForChildProcess
} from '@runtime/tools/bash/shell'

describe('shell', () => {
  describe('getShellConfig', () => {
    it('在当前平台返回一个有效 ShellConfig', () => {
      const config = getShellConfig()
      expect(config.shell).toBeTruthy()
      expect(Array.isArray(config.args)).toBe(true)
      expect(config.name).toBeTruthy()
      // shell 路径应存在（除自定义场景外）
      if (!config.shell.includes('not-exists')) {
        expect(existsSync(config.shell) || config.shell === '/bin/zsh' || config.shell === '/bin/bash' || config.shell === '/bin/sh').toBeTruthy()
      }
    })

    it('指定 customShellPath 覆盖默认发现', () => {
      if (process.platform === 'win32') {
        const customPath = process.env['SystemRoot'] + '/System32/cmd.exe'
        if (existsSync(customPath)) {
          const config = getShellConfig(customPath)
          expect(config.shell).toBe(customPath)
          expect(config.name).toBe('cmd')
        }
      } else {
        const config = getShellConfig('/bin/sh')
        expect(config.shell).toBe('/bin/sh')
        expect(config.name).toBe('bash')
      }
    })

    it('不存在的 customShellPath 抛错', () => {
      expect(() => getShellConfig('/path/does/not/exist')).toThrow(/不存在/)
    })
  })

  describe('getShellEnv', () => {
    it('空 binDirs 时返回 process.env 的副本', () => {
      const env = getShellEnv()
      expect(env.PATH ?? env.Path).toBeTruthy()
    })

    it('把绝对路径 binDir 加到 PATH 前面', () => {
      const dir = mkdtempSync(join(tmpdir(), 'bash-test-bin-'))
      try {
        const env = getShellEnv([dir])
        const pathKey = process.platform === 'win32' ? 'Path' : 'PATH'
        const firstSeg = (env[pathKey] ?? '').split(process.platform === 'win32' ? ';' : ':')[0]
        // 第一个 PATH 段应该包含我们注入的目录（大小写不敏感）
        expect(firstSeg.toLowerCase()).toBe(dir.toLowerCase())
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('相对路径的 binDir 被忽略', () => {
      const env = getShellEnv(['relative/path'])
      // 相对路径不会出现在 PATH 最前面
      const pathKey = process.platform === 'win32' ? 'Path' : 'PATH'
      const firstSeg = (env[pathKey] ?? '').split(process.platform === 'win32' ? ';' : ':')[0]
      expect(firstSeg.toLowerCase()).not.toBe('relative/path')
    })

    it('受限工作区保留 PowerShell 模块分析缓存路径，仍剥离凭据', () => {
      const env = getShellEnv([], {
        workspaceTrusted: false,
        baseEnv: {
          PATH: '/usr/bin',
          PSModuleAnalysisCachePath: 'C:\\PSModuleAnalysisCachePath\\ModuleAnalysisCache',
          GH_TOKEN: 'ghp_fake_token',
          TAVILY_API_KEY: 'tvly-fake'
        }
      })
      expect(env.PSModuleAnalysisCachePath).toBe('C:\\PSModuleAnalysisCachePath\\ModuleAnalysisCache')
      expect(env.GH_TOKEN).toBeUndefined()
      expect(env.TAVILY_API_KEY).toBeUndefined()
    })
  })

  // 进程终止测试在 Windows 上跑 taskkill，需要 child 进程存在
  describe('spawnShell', () => {
    it('spawn 后 stdin 保持打开（供持久会话写入）', async () => {
      const config = getShellConfig()
      const child = spawnShell(config, 'echo ok', process.cwd(), process.env)
      try {
        expect(child.stdin?.writable).toBe(true)
      } finally {
        child.kill()
        await waitForChildProcess(child)
      }
    })
  })

  describe('waitForChildProcess', () => {
    it('运行超过兜底时长的进程不被提前判定为已退出', async () => {
      vi.useFakeTimers()
      try {
        const child = new ChildProcess()
        let settled: number | null | undefined
        void waitForChildProcess(child).then(code => { settled = code })
        await vi.advanceTimersByTimeAsync(120_000)
        expect(settled).toBeUndefined()
        child.emit('exit', 0)
        child.emit('close', 0)
        await vi.advanceTimersByTimeAsync(0)
        expect(settled).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    })

    it('exit 后管道迟迟不 close 时按 exit code 兜底收尾', async () => {
      vi.useFakeTimers()
      try {
        const child = new ChildProcess()
        let settled: number | null | undefined
        void waitForChildProcess(child).then(code => { settled = code })
        child.emit('exit', 3)
        await vi.advanceTimersByTimeAsync(29_000)
        expect(settled).toBeUndefined()
        await vi.advanceTimersByTimeAsync(1_000)
        expect(settled).toBe(3)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('killProcessTree', () => {
    if (process.platform === 'win32') {
      it('Windows：调用 taskkill 不抛错', async () => {
        // 起一个 ping 子进程，然后 kill
        const child = spawn('ping', ['-n', '30', '127.0.0.1'], { windowsHide: true, stdio: 'ignore' })
        const pid = child.pid
        expect(pid).toBeTruthy()
        await killProcessTree(pid)
        // 杀完不要求做额外断言——只要不抛异常即可
      })

      it('Windows：根进程已自然退出后终止视为已确认，不误报失败', async () => {
        const child = spawn('cmd', ['/d', '/s', '/c', 'exit 0'], { windowsHide: true, stdio: 'ignore' })
        await waitForChildProcess(child)
        await expect(killProcessTree(child)).resolves.toBeUndefined()
      })
    } else {
      it('Unix：权限拒绝不能伪装成进程已退出', async () => {
        const child = spawn('sleep', ['30'], { stdio: 'ignore' })
        const denied = Object.assign(new Error('kill permission denied'), { code: 'EPERM' })
        const originalKill = process.kill.bind(process)
        const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
          if (pid === child.pid) throw denied
          return originalKill(pid, signal)
        })
        try {
          await expect(killProcessTree(child)).rejects.toMatchObject({ errors: [denied, denied] })
        } finally {
          kill.mockRestore()
          child.kill('SIGKILL')
        }
      }, 10_000)

      it('Unix：失败后根已退出，重试仍终止首次捕获并重新托管的后代', async () => {
        const child = spawn('sh', ['-c', 'sleep 30 >/dev/null 2>&1 & printf "%s\\n" "$!"; wait'], {
          stdio: ['ignore', 'pipe', 'ignore']
        })
        const descendant = await new Promise<number>(resolve => {
          child.stdout!.once('data', chunk => resolve(Number(String(chunk).trim())))
        })
        const rootClosed = new Promise<void>(resolve => { child.once('close', () => resolve()) })
        const originalKill = process.kill.bind(process)
        let deny = true
        const signals: Array<[number, NodeJS.Signals | number | undefined]> = []
        const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
          signals.push([pid, signal])
          if (pid === descendant && deny) throw Object.assign(new Error('descendant denied'), { code: 'EPERM' })
          return originalKill(pid, signal)
        })
        try {
          await expect(killProcessTree(child)).rejects.toThrow('进程树退出未确认')
          await rootClosed
          originalKill(descendant, 0)
          signals.length = 0
          deny = false
          await killProcessTree(child)
          expect(signals.some(([pid]) => pid === child.pid)).toBe(false)
          expect(signals).toContainEqual([descendant, 'SIGTERM'])
        } finally {
          kill.mockRestore()
          child.kill('SIGKILL')
          try { originalKill(descendant, 'SIGKILL') } catch {}
        }
      }, 15_000)

      it('Unix：SIGTERM→SIGKILL 渐进式终止', async () => {
        // 起一个 sleep 子进程
        const child = spawn('sleep', ['30'], { stdio: 'ignore' })
        const pid = child.pid
        expect(pid).toBeTruthy()
        const t0 = Date.now()
        await killProcessTree(pid)
        const dt = Date.now() - t0
        // 渐进式：3 秒等待 + 一点点执行时间
        expect(dt).toBeGreaterThanOrEqual(2900)
        // 确保进程真的死了
        try {
          process.kill(pid, 0)
          throw new Error('进程应该已经退出')
        } catch (err) {
          // ESRCH = 进程不存在，预期结果
          expect((err as NodeJS.ErrnoException).code).toBe('ESRCH')
        }
      })
    }
  })
})
