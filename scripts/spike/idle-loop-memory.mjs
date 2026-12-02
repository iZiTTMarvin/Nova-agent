import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

const args = process.argv.slice(2)
const outputArg = args.find(arg => arg.startsWith('--output='))
const labelArg = args.find(arg => arg.startsWith('--label='))
if (!outputArg) {
  console.error('用法: node scripts/spike/idle-loop-memory.mjs --output=<报告.json> [--label=<名称>]')
  process.exit(2)
}

const output = resolve(outputArg.slice('--output='.length))
const label = labelArg?.slice('--label='.length) ?? 'unlabeled'
mkdirSync(dirname(output), { recursive: true })

const require = createRequire(import.meta.url)
const vitestBin = require.resolve('vitest/vitest.mjs')
const nodeOptions = new Set((process.env.NODE_OPTIONS ?? '').split(/\s+/).filter(Boolean))
nodeOptions.add('--expose-gc')
const result = spawnSync(process.execPath, [
  vitestBin,
  'run',
  'tests/unit/main/agentTurnIdleLoopRetire.test.ts',
  '--testNamePattern',
  '连续 10 个含图片长上下文会话'
], {
  cwd: process.cwd(),
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_OPTIONS: [...nodeOptions].join(' '),
    NOVA_IDLE_LOOP_MEMORY_REPORT: output,
    NOVA_IDLE_LOOP_MEMORY_LABEL: label
  }
})

if (result.error) throw result.error
process.exit(result.status ?? 1)
