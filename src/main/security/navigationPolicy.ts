/**
 * 主窗口导航与 CSP 安全策略。
 *
 * - 开发态仅允许与 ELECTRON_RENDERER_URL 严格同源的 http(s) 导航。
 * - 生产态仅允许指向主窗口自身 renderer/index.html 的 file:// 导航。
 * - 外链仅允许 http(s) 交给系统浏览器；其他协议（file:// 外部文件、javascript:、data: 等）一律拒绝。
 */
import { fileURLToPath } from 'url'
import { canonicalWorkspaceKey } from '../../runtime/permissions/pathAccess'

export interface MainWindowNavigationContext {
  devRendererUrl?: string
  rendererHtmlPath: string
}

export function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function isAllowedMainWindowNavigation(
  rawUrl: string,
  context: MainWindowNavigationContext
): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }

  if (context.devRendererUrl) {
    let devUrl: URL
    try {
      devUrl = new URL(context.devRendererUrl)
    } catch {
      return false
    }
    if (devUrl.protocol !== 'http:' && devUrl.protocol !== 'https:') return false
    return parsed.protocol === devUrl.protocol && parsed.origin === devUrl.origin
  }

  if (parsed.protocol !== 'file:') return false
  try {
    const localPath = fileURLToPath(parsed)
    return canonicalWorkspaceKey(localPath) === canonicalWorkspaceKey(context.rendererHtmlPath)
  } catch {
    return false
  }
}

export function buildMainWindowCsp(options: {
  devRendererUrl?: string
  forMetaTag?: boolean
}): string {
  const frameAncestors = options.forMetaTag ? [] : ["frame-ancestors 'none'"]
  if (options.devRendererUrl) {
    const devOrigin = new URL(options.devRendererUrl).origin
    const wsOrigin = devOrigin.replace(/^http/i, 'ws')
    return [
      `default-src 'self' ${devOrigin}`,
      `script-src 'self' ${devOrigin} 'unsafe-inline' 'unsafe-eval'`,
      `style-src 'self' ${devOrigin} 'unsafe-inline'`,
      `img-src 'self' ${devOrigin} data: blob: nova-image: https: http:`,
      `font-src 'self' ${devOrigin} data: blob:`,
      `media-src 'self' ${devOrigin} data: blob:`,
      `connect-src 'self' ${devOrigin} ${wsOrigin} data: blob: nova-image:`,
      `worker-src 'self' ${devOrigin} blob:`,
      "object-src 'none'",
      "base-uri 'self'",
      ...frameAncestors,
      "form-action 'self'"
    ].join('; ')
  }

  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: nova-image: https: http:",
    "font-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "connect-src 'self' data: blob: nova-image:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    ...frameAncestors,
    "form-action 'self'"
  ].join('; ')
}
