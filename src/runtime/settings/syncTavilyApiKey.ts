/**
 * Runtime Tavily API Key 内存端口。
 *
 * 桌面主进程经 safeStorage 解密后注入此处，绝不把 Tavily Key 写进 process.env，
 * 避免泄露给普通 Shell 子进程或外部诊断环境。
 * CLI/headless 未注册主进程托管态时，保持按显式环境变量 TAVILY_API_KEY 读取。
 */
import { loadNovaSettings } from './novaSettings'

let managedByMain = false
let runtimeTavilyApiKey: string | undefined

/** 主进程注入当前解密后的 Tavily Key（不写 process.env）。 */
export function setRuntimeTavilyApiKey(apiKey: string | undefined): void {
  managedByMain = true
  const trimmed = apiKey?.trim()
  runtimeTavilyApiKey = trimmed ? trimmed : undefined
}

/** 仅供单测重置模块内托管状态。 */
export function resetRuntimeTavilyApiKeyForTests(): void {
  managedByMain = false
  runtimeTavilyApiKey = undefined
}

/**
 * 解析当前生效的 Tavily API Key：
 * - 桌面托管态：只使用主进程内存注入值，不读也不写 process.env。
 * - 非托管态（CLI / headless）：沿用显式环境变量 TAVILY_API_KEY。
 */
export function resolveTavilyApiKey(): string | undefined {
  if (managedByMain) {
    return runtimeTavilyApiKey
  }
  const envKey = process.env.TAVILY_API_KEY?.trim()
  return envKey ? envKey : undefined
}

/**
 * 兼容入口：仅在未由主进程托管时把设置中的值同步至内存端口，不再写入 process.env。
 */
export function syncTavilyApiKeyFromSettings(): void {
  const key = loadNovaSettings().webSearchTavilyApiKey?.trim()
  setRuntimeTavilyApiKey(key || undefined)
}
