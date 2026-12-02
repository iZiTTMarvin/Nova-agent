import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { extractReleaseNoteBody, extractReleaseNotes } from '../../../scripts/prepare-release.mjs'

describe('prepare-release 发布说明生成', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('从当前 CHANGELOG.md 提取与 package.json 一致的更新正文，且 --updater-output 不重复版本标题', () => {
    const root = resolve(__dirname, '../../..')
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }
    const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')

    const body = extractReleaseNoteBody(changelog, pkg.version)
    const releaseNotes = extractReleaseNotes(changelog, pkg.version)

    expect(body).not.toMatch(new RegExp(`^##\\s+v?${pkg.version.replace(/\./g, '\\.')}`, 'i'))
    expect(body).toContain('上下文')
    expect(releaseNotes.startsWith(`## v${pkg.version} 更新日志\n\n`)).toBe(true)

    const dir = mkdtempSync(join(tmpdir(), 'nova-release-notes-'))
    tempDirs.push(dir)
    const releaseOut = join(dir, 'release-notes.md')
    const updaterOut = join(dir, 'updater-release-notes.md')

    execFileSync(
      process.execPath,
      [
        join(root, 'scripts', 'prepare-release.mjs'),
        '--tag',
        `v${pkg.version}`,
        '--output',
        releaseOut,
        '--updater-output',
        updaterOut,
      ],
      { cwd: root, stdio: 'pipe' },
    )

    expect(readFileSync(releaseOut, 'utf8')).toBe(`${releaseNotes}\n`)
    expect(readFileSync(updaterOut, 'utf8')).toBe(`${body}\n`)
  })
})
