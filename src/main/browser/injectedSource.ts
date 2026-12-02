/** 读取构建期提取的 Playwright 注入脚本；开发与单测回退到随包源文件。 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'

const runtimeRequire = createRequire(__filename)
const GENERATED_SOURCE_ASSIGNMENT = /const source\s*=\s*/
export const PLAYWRIGHT_INJECTED_SOURCE_FILENAME = 'playwrightInjectedSource.txt'

let cachedSource: string | undefined

function readStringLiteralEnd(source: string, start: number): number {
  const quote = source[start]
  if (quote !== '"' && quote !== "'") {
    throw new Error('Playwright 注入脚本不是字符串字面量')
  }
  let escaped = false
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (character === '\\') {
      escaped = true
      continue
    }
    if (character === quote) return index + 1
  }
  throw new Error('Playwright 注入脚本字符串没有结束')
}

function assertCompleteSource(source: string): void {
  if (
    !source.includes('module.exports = __toCommonJS(injectedScript_exports)')
    || !source.includes('incrementalAriaSnapshot')
  ) {
    throw new Error('Playwright 注入脚本未通过完整性检查')
  }
}

export function parsePlaywrightInjectedScriptSource(generatedModule: string): string {
  const assignment = GENERATED_SOURCE_ASSIGNMENT.exec(generatedModule)
  if (!assignment) {
    throw new Error('找不到 Playwright 注入脚本赋值')
  }
  const literalStart = assignment.index + assignment[0].length
  const literalEnd = readStringLiteralEnd(generatedModule, literalStart)
  const decoded: unknown = runInNewContext(generatedModule.slice(literalStart, literalEnd), Object.create(null), {
    timeout: 1_000
  })
  if (typeof decoded !== 'string') {
    throw new Error('Playwright 注入脚本未通过完整性检查')
  }
  assertCompleteSource(decoded)
  return decoded
}

export function readPlaywrightInjectedScriptSourceFromPackage(): string {
  const packageJsonPath = runtimeRequire.resolve('playwright-core/package.json')
  const generatedSourcePath = join(dirname(packageJsonPath), 'lib', 'generated', 'injectedScriptSource.js')
  return parsePlaywrightInjectedScriptSource(readFileSync(generatedSourcePath, 'utf8'))
}

export function getPlaywrightInjectedScriptSource(): string {
  if (cachedSource) return cachedSource
  const builtSourcePath = join(__dirname, 'browser', PLAYWRIGHT_INJECTED_SOURCE_FILENAME)
  const source = existsSync(builtSourcePath)
    ? readFileSync(builtSourcePath, 'utf8')
    : readPlaywrightInjectedScriptSourceFromPackage()
  assertCompleteSource(source)
  cachedSource = source
  return source
}
