import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { Plugin } from 'vite'
import {
  PLAYWRIGHT_INJECTED_SOURCE_FILENAME,
  readPlaywrightInjectedScriptSourceFromPackage
} from '../../src/main/browser/injectedSource'

/** 将经过完整性校验的注入脚本固化为运行资产，生产包无需携带 Playwright 驱动。 */
export function copyPlaywrightInjectedSource(outputRoot: string): Plugin {
  return {
    name: `copy-playwright-injected-source-${outputRoot.replace(/[^a-z0-9]+/gi, '-')}`,
    closeBundle() {
      const source = readPlaywrightInjectedScriptSourceFromPackage()
      const destination = resolve(outputRoot, 'browser', PLAYWRIGHT_INJECTED_SOURCE_FILENAME)
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, source, 'utf8')
    }
  }
}
