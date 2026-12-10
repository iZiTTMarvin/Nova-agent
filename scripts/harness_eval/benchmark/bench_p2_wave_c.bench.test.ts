import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { describe, it } from 'vitest'
import { WorkspaceEvidencePort } from '../../../src/runtime/learning/knowledge/evidence/WorkspaceEvidencePort'
import { SessionStore, __takeJsonlFullReads, __takeMetadataDiskReads } from '../../../src/runtime/sessions/SessionStore'
import { resetSessionIndexHostForTests } from '../../../src/runtime/sessions/SessionIndexHost'

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx]!.toFixed(2))
}

function createRepoFixture(root: string, dirCount: number, filesPerDir: number): void {
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'bench-repo', main: './src/mod0/index.ts' }, null, 2)
  )
  writeFileSync(join(root, 'README.md'), '# Bench Repo\n\nArchitecture overview.\n')
  for (let d = 0; d < dirCount; d++) {
    const dir = join(root, 'src', `mod${d}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'index.ts'),
      `export { fn0 } from './file0'\nexport const modId = ${d}\n`
    )
    for (let f = 0; f < filesPerDir; f++) {
      const targetMod = (d + 1) % dirCount
      const lines = [
        `import { modId } from '../mod${targetMod}/index'`,
        f > 0 ? `import { fn${f - 1} } from './file${f - 1}'` : '',
        `export function fn${f}(x: number): number {`,
        `  return x + modId + ${f}`,
        `}`,
        ...Array.from({ length: 24 }, (_, k) => `// line ${k} documentation detail for module ${d} file ${f}`)
      ].filter(Boolean)
      writeFileSync(join(dir, `file${f}.ts`), lines.join('\n') + '\n')
    }
  }
}

describe('P2 Wave C Benchmark', () => {
  it('measures P2-9 evidence scan & P2-11 SessionStore 100-session latency', async () => {
    const label = process.env['BENCH_LABEL'] ?? 'run'
    const base = mkdtempSync(join(tmpdir(), 'nova-p2-bench-'))
    try {
      // 1. P2-9 Small (30 files) & Large (1500 files)
      const smallRoot = join(base, 'small-repo')
      const largeRoot = join(base, 'large-repo')
      mkdirSync(smallRoot, { recursive: true })
      mkdirSync(largeRoot, { recursive: true })
      createRepoFixture(smallRoot, 3, 9) // 3*(9+1)+2 = 32 files
      createRepoFixture(largeRoot, 15, 99) // 15*(99+1)+2 = 1502 files

      const port = new WorkspaceEvidencePort()
      const smallSamples: number[] = []
      let smallFragments = 0
      let smallFingerprint = ''
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now()
        const pkg = await port.collectSkeletonEvidence({ workspaceRoot: smallRoot })
        smallSamples.push(performance.now() - t0)
        smallFragments = pkg.fragments.length
        smallFingerprint = pkg.fingerprint
      }

      const largeSamples: number[] = []
      let largeFragments = 0
      let largeFingerprint = ''
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now()
        const pkg = await port.collectSkeletonEvidence({ workspaceRoot: largeRoot })
        largeSamples.push(performance.now() - t0)
        largeFragments = pkg.fragments.length
        largeFingerprint = pkg.fingerprint
      }

      // 2. P2-11 SessionStore 100 sessions
      const appData = join(base, 'appdata')
      mkdirSync(appData, { recursive: true })
      const seedStore = new SessionStore(appData)
      const sessionIds: string[] = []
      for (let i = 0; i < 100; i++) {
        const s = seedStore.create(smallRoot, 'default')
        seedStore.appendMessage(s.id, {
          id: `u_${i}`,
          parentId: null,
          role: 'user',
          content: `任务 ${i}：实现与验证模块 ${i}`,
          messageSchemaVersion: 1
        })
        seedStore.appendMessage(s.id, {
          id: `a_${i}`,
          parentId: `u_${i}`,
          role: 'assistant',
          content: `已完成任务 ${i}`,
          blocks: [{ type: 'text', content: `已完成任务 ${i}` }],
          messageSchemaVersion: 1
        })
        sessionIds.push(s.id)
      }

      // Cold store instance
      const coldStore = new SessionStore(appData)
      const tCold0 = performance.now()
      const coldList = coldStore.list()
      const coldListMs = Number((performance.now() - tCold0).toFixed(2))

      // Hot list() 50 iterations
      const hotListSamples: number[] = []
      for (let i = 0; i < 50; i++) {
        const t0 = performance.now()
        coldStore.list()
        hotListSamples.push(performance.now() - t0)
      }

      // Hot loadMetadata() 100 iterations across 100 sessions
      const hotMetaSamples: number[] = []
      for (let i = 0; i < 100; i++) {
        const id = sessionIds[i % sessionIds.length]!
        const t0 = performance.now()
        coldStore.loadMetadata(id)
        hotMetaSamples.push(performance.now() - t0)
      }

      // Count sync metadata/jsonl disk reads on hot path
      __takeMetadataDiskReads()
      __takeJsonlFullReads()
      coldStore.list()
      const hotListSyncReads = __takeMetadataDiskReads() + __takeJsonlFullReads()
      coldStore.loadMetadata(sessionIds[0]!)
      const hotMetaSyncReads = __takeMetadataDiskReads() + __takeJsonlFullReads()

      const report = {
        label,
        p2_9: {
          small: {
            files: 32,
            fragments: smallFragments,
            fingerprint: smallFingerprint.slice(0, 12),
            medianMs: percentile(smallSamples, 50),
            p95Ms: percentile(smallSamples, 95),
            samples: smallSamples.map(v => Number(v.toFixed(2)))
          },
          large: {
            files: 1502,
            fragments: largeFragments,
            fingerprint: largeFingerprint.slice(0, 12),
            medianMs: percentile(largeSamples, 50),
            p95Ms: percentile(largeSamples, 95),
            samples: largeSamples.map(v => Number(v.toFixed(2)))
          }
        },
        p2_11: {
          sessionCount: coldList.length,
          coldListMs,
          hotListMedianMs: percentile(hotListSamples, 50),
          hotListP95Ms: percentile(hotListSamples, 95),
          hotMetaMedianMs: percentile(hotMetaSamples, 50),
          hotMetaP95Ms: percentile(hotMetaSamples, 95),
          hotListSyncReads,
          hotMetaSyncReads
        }
      }
      console.log('BENCH_JSON:' + JSON.stringify(report))
    } finally {
      resetSessionIndexHostForTests()
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 })
    }
  }, 60_000)
})
