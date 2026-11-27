/**
 * 子进程输出该按哪种编码解码。
 *
 * PowerShell / cmd 把原生命令的输出按控制台活动代码页写进管道（中文 Windows 常见 936），
 * 一律按 UTF-8 解码就是乱码。POSIX shell（含 Git Bash）恒为 UTF-8，不必查询。
 * 码页整个进程生命周期内不变，只查一次。
 */
import { execFile } from 'child_process'
import { join } from 'path'
import iconv from 'iconv-lite'

let consoleCodePage: Promise<string> | undefined

export function resolveOutputEncoding(shellName: string): Promise<string> {
  const family = shellName.toLowerCase()
  if (process.platform !== 'win32' || (family !== 'pwsh' && family !== 'powershell' && family !== 'cmd')) {
    return Promise.resolve('utf-8')
  }
  if (!consoleCodePage) consoleCodePage = queryConsoleCodePage()
  return consoleCodePage
}

function queryConsoleCodePage(): Promise<string> {
  const chcp = join(process.env['SystemRoot'] ?? 'C:/Windows', 'System32', 'chcp.com')
  return new Promise(resolve => {
    execFile(chcp, [], { windowsHide: true, timeout: 3000 }, (error, stdout) => {
      // 提示文案随系统显示语言变化，只认末尾的代码页数字
      const codePage = /(\d+)\s*$/.exec(stdout ?? '')?.[1]
      const encoding = codePage ? `cp${codePage}` : ''
      resolve(!error && iconv.encodingExists(encoding) ? encoding : 'utf-8')
    })
  })
}