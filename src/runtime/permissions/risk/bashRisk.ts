import type { RiskLevel } from '../types'

/**
 * 静态命令分类器无法证明任意 shell 命令是安全的。
 * 未命中危险模式只代表「没命中已知高风险模式」，不代表已证明安全。
 */
const DANGEROUS_PATTERNS: Array<{ pattern: RegExp; reason: string; posixOnly?: boolean }> = [
  { pattern: /\bsudo\b/, reason: '需要超级用户权限' },
  { pattern: /\brm\s+(-[a-zA-Z]*f[a-zA-Z]*\s+|.*--no-preserve-root)/, reason: '强制递归删除' },
  { pattern: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*\s+|--recursive\b)/, reason: '递归删除目录' },
  { pattern: /(^|[\s;&|`(])eval\s/, reason: '在当前 shell 中执行任意字符串' },
  { pattern: /(^|[\s;&|`(])source\s+\S/, reason: '在当前 shell 中执行脚本（source）' },
  // 点号只有位于命令入口时才是脚本执行；路径参数中的 . 表示当前目录。
  {
    pattern: /(^|[;&|`()\r\n{!]|\b(?:then|do|else|if|elif|while|until|time|command|builtin|exec))\s*(?:[A-Za-z_]\w*=\S+\s+)*\.\s+\S/,
    reason: '在当前 shell 中执行脚本（source）'
  },
  { pattern: /`[^`]+`/, reason: '通过反引号执行任意命令，可能隐藏危险关键字', posixOnly: true },
  { pattern: /\bcurl\b.*\|\s*(sh|bash|zsh)/, reason: '从网络下载并直接执行脚本' },
  { pattern: /\bwget\b.*\|\s*(sh|bash|zsh)/, reason: '从网络下载并直接执行脚本' },
  { pattern: /\bchmod\s+([0-7]{3,4}|[+-][rwx])/, reason: '修改文件权限' },
  { pattern: /\bchown\b/, reason: '修改文件所有者' },
  { pattern: /\bmkfs\b/, reason: '格式化文件系统' },
  { pattern: /\bdd\s+.*of=\/dev\//, reason: '直接写入块设备' },
  { pattern: />\s*\/dev\//, reason: '直接写入设备文件' },
  { pattern: /\bservice\s+\w+\s+start/, reason: '启动系统服务' },
  { pattern: /\bsystemctl\s+(start|enable)/, reason: '启动或启用系统服务' },
  { pattern: /\b(rmdir|rd)\s+\/[sSqQ]\s+\/[qQ]/i, reason: 'Windows 静默递归删除目录' },
  {
    pattern: /\bdel\b(?=[^\r\n]*\/[fFsS])(?=[^\r\n]*\/[sS])(?=[^\r\n]*\/[qQ])/i,
    reason: 'Windows 静默强制递归删除文件'
  },
  { pattern: /\bformat\s+[a-zA-Z]:/, reason: '格式化磁盘驱动器' },
  {
    pattern: /Remove-Item\b[^\r\n]*-(?:Recurse|Force)/i,
    reason: 'PowerShell 强制递归删除'
  },
  { pattern: /\b(Invoke-Expression|iex)\b/i, reason: 'PowerShell 动态执行' },
  {
    pattern: /\b(Invoke-WebRequest|iwr|Invoke-RestMethod)\b[^\r\n]*\|\s*(iex|Invoke-Expression)\b/i,
    reason: '从网络下载并执行脚本'
  },
  { pattern: /\b(Format-Volume|Clear-Disk|Initialize-Disk)\b/i, reason: 'PowerShell 磁盘破坏性操作' },
  { pattern: /\bSet-ExecutionPolicy\b/i, reason: '修改 PowerShell 执行策略' },
  { pattern: /\b(Stop-Computer|Restart-Computer)\b/i, reason: '关闭或重启计算机' },
  { pattern: /\bStart-Process\b[^\r\n]*-Verb\s+RunAs/i, reason: '提权启动进程' },
  {
    pattern: /\b(Set-ItemProperty|Remove-ItemProperty)\b[^\r\n]*(HKLM:|HKCU:)/i,
    reason: '修改注册表'
  },
  { pattern: /\bnet\s+(user|localgroup)\s+/i, reason: '修改系统用户或用户组' },
  { pattern: /\breg\s+(add|delete)\s+/i, reason: '修改或删除系统注册表' },
  { pattern: /\bschtasks\s+\/(create|delete)\s+/i, reason: '创建或删除计划任务' },
]

const PROTECTED_CONFIG_TARGET_PATTERN =
  /(?:^|[\s"'=<>`({;])(?:\.[\\/]|[A-Za-z]:[\\/][^"'`\s;]*[\\/]|~[\\/]|\/[^"'`\s;]*\/)?(?:\.nova[\\/](?:(?:permissions|hooks|mcp|worktree|subagents|settings|trusted-workspaces)\.json|(?:skills|rules|subagents|project-permissions)(?:[\\/]|$))|\.git[\\/](?:config(?:\b|$)|hooks(?:[\\/]|$)))/i

const SHELL_WRITE_ACTION_PATTERN =
  /(?:>>?|\b(?:tee|cp|mv|rm|del|erase|chmod|chown|touch|install|ln|mkdir|rmdir|truncate|dd|patch|sed\s+-i|perl\s+-i|Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|Remove-Item|New-Item|Clear-Content|sc|ac|ni|ri|cpi|mi)\b|\b(?:node|python|python3|pwsh|powershell)\b[^\r\n]*(?:writeFile|open\(|Set-Content|Out-File|unlink|rename))/i

const GIT_CONFIG_READ_ONLY_PATTERN =
  /\bgit(?:\.exe)?\b[^\r\n]*\bconfig\b[^\r\n]*(?:--get(?:-[a-z-]+)?|--list\b|-l\b|--show-origin\b|--show-scope\b|--help\b|-h\b)/i

const GIT_CONFIG_WRITE_PATTERN =
  /\bgit(?:\.exe)?\b(?:\s+-[cC]\s+\S+)*\s+config\b/i

function assessProtectedConfigMutation(command: string): string | null {
  if (
    PROTECTED_CONFIG_TARGET_PATTERN.test(command) &&
    SHELL_WRITE_ACTION_PATTERN.test(command)
  ) {
    return '命令尝试修改受保护的本地策略或 Git 执行配置'
  }
  if (GIT_CONFIG_WRITE_PATTERN.test(command) && !GIT_CONFIG_READ_ONLY_PATTERN.test(command)) {
    return '命令尝试修改 Git 配置文件'
  }
  return null
}

const ENV_CREDENTIAL_PROBE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(?:Get-ChildItem|gci|dir|ls)\s+(?:-[A-Za-z]+\s+)*env:/i,
    reason: '命令尝试列举本机环境变量，可能暴露 API Key 或凭据'
  },
  {
    // 仅拦截真正导出全量环境的 `env`（不含 `env VAR=val command` 形式的子命令执行）
    pattern: /(?:^|[;&|(\r\n])\s*env(?:\s+(?:-0|--null|-u\s+\S+))*(?:\s*$|\s*[|;&>\r\n])/i,
    reason: '命令尝试导出本机全部环境变量，可能暴露 API Key 或凭据'
  },
  {
    // `printenv` 无参导出全量环境，或按变量名查询常见密钥变量（避免误伤 printenv PWD）
    pattern: /(?:^|[;&|(\r\n])\s*printenv\b(?:\s+(?:-0|--null))?(?:\s*$|\s*[|;&>\r\n]|\s+[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWD|PASSWORD|PASS_|_PASS|CRED|AUTH|API|OPENAI|ANTHROPIC|GEMINI|DEEPSEEK)[A-Za-z0-9_]*(?:\s|$|[|;&>\r\n]))/i,
    reason: '命令尝试列举或读取密钥类环境变量'
  },
  {
    pattern: /\$env:[A-Za-z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|OPENAI|ANTHROPIC|GEMINI|DEEPSEEK)[A-Za-z0-9_]*/i,
    reason: '命令尝试读取密钥类环境变量'
  },
  {
    // 仅拦截脚本执行器内枚举或读取环境变量，避免误伤 rg / grep 搜索代码中的字面量
    pattern: /\b(?:node|python|python3|pwsh|powershell|bun|deno|tsx)\b[^\r\n]*\b(?:process\.env|os\.environ)\b[^\r\n]*(?:KEY|TOKEN|SECRET|CRED|OPENAI|ANTHROPIC|keys\(|items\()/i,
    reason: '命令尝试枚举或读取密钥类环境变量'
  }
]

const CREDENTIAL_FILE_READ_PATTERN =
  /(?:^|[\s"'=<>`({;])(?:~[\\/]|%USERPROFILE%[\\/]|%APPDATA%[\\/]|\/[^"'`\s;]*\/|[A-Za-z]:[\\/][^"'`\s;]*[\\/]|\.[\\/])?(?:\.ssh[\\/]|\.aws[\\/](?:credentials|config)\b|\.kube[\\/]config\b|\.docker[\\/]config\.json\b|\.openai[\\/]|\.anthropic[\\/]|\.npmrc\b|\.netrc\b|\.git-credentials\b|\.nova[\\/](?:config|settings|api-keys)\.json\b|(?:openai|opencode|codex|anthropic)[\\/]auth\.json\b|appdata[\\/]roaming[\\/]openai[\\/]|(?:\.env(?:\.(?!example\b|sample\b|template\b|dist\b|defaults\b|schema\b)[A-Za-z0-9_.-]+)?)(?:$|[\s"'`;&|)]))/i

const SHELL_READ_ACTION_PATTERN =
  /\b(?:cat|head|tail|less|more|type|Get-Content|gc|grep|rg|Select-String|sed|awk|findstr|Test-Path|Get-Item|ls|dir|stat|python|python3|node)\b/i

function assessCredentialProbe(command: string): string | null {
  for (const { pattern, reason } of ENV_CREDENTIAL_PROBE_PATTERNS) {
    if (pattern.test(command)) return reason
  }
  if (CREDENTIAL_FILE_READ_PATTERN.test(command) && SHELL_READ_ACTION_PATTERN.test(command)) {
    return '命令尝试探测或读取本机凭据/密钥文件'
  }
  return null
}

export function assessCommandRisk(command: string, shellName = 'unknown'): {
  riskLevel: RiskLevel
  isDangerous: boolean
  credentialProbe?: boolean
  reason: string
} {
  const isPowerShell = shellName === 'pwsh' || shellName === 'powershell'
  // PowerShell 反引号用于转义；同时检查去转义形式，避免隐藏危险命令名。
  const unescaped = isPowerShell ? command.replace(/`/g, '') : command
  const invokesPosixShell = /\b(?:bash|zsh|sh|wsl)(?:\.exe)?\b/i.test(unescaped)
  for (const { pattern, reason, posixOnly } of DANGEROUS_PATTERNS) {
    if (posixOnly && isPowerShell && !invokesPosixShell) continue
    if (pattern.test(command) || pattern.test(unescaped)) {
      return { riskLevel: 'high', isDangerous: true, reason }
    }
  }
  const protectedReason =
    assessProtectedConfigMutation(command) ?? assessProtectedConfigMutation(unescaped)
  if (protectedReason) {
    return { riskLevel: 'high', isDangerous: true, reason: protectedReason }
  }
  const credentialReason =
    assessCredentialProbe(command) ?? assessCredentialProbe(unescaped)
  if (credentialReason) {
    return { riskLevel: 'high', isDangerous: true, credentialProbe: true, reason: credentialReason }
  }
  return { riskLevel: 'low', isDangerous: false, reason: '' }
}
