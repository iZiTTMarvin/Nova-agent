#!/usr/bin/env node
/**
 * 离线多模型评估基准运行器（20 道开发题 + 10 道学习题）。
 * 通过本地假 OpenAI-compatible HTTP SSE 服务驱动真实 out/headless/nova-headless.cjs，
 * 输出结构化 JSON 与 Markdown 对照报告，并对同一输入保证确定性结果。
 */
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { build as esbuildBuild } from 'esbuild'
import { BENCHMARK_SCHEMA_VERSION, DEV_TASKS, LEARN_TASKS, MODEL_PROFILES } from './tasks.mjs'

function parseCliArgs(argv) {
  let outJson = null
  let outMd = null
  let profilesFilter = null
  let label = 'baseline'
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--out-json' || arg === '--out') {
      const next = argv[++i]
      if (!next) throw new Error(`参数 ${arg} 缺少文件路径`)
      outJson = resolve(next)
    } else if (arg === '--out-md') {
      const next = argv[++i]
      if (!next) throw new Error('参数 --out-md 缺少文件路径')
      outMd = resolve(next)
    } else if (arg === '--profiles') {
      const next = argv[++i]
      if (!next) throw new Error('参数 --profiles 缺少值')
      profilesFilter = next.split(',').map(s => s.trim()).filter(Boolean)
    } else if (arg === '--label') {
      const next = argv[++i]
      if (!next) throw new Error('参数 --label 缺少值')
      label = next
    } else {
      throw new Error(`无法识别的基准参数: ${arg}`)
    }
  }
  return { outJson, outMd, profilesFilter, label }
}

function getCommitSha() {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

function buildUsagePayload(profile, stepIndex) {
  const uncached = 120 + stepIndex * 30
  const cacheRead = stepIndex > 0 ? 180 + stepIndex * 20 : 0
  const cacheWrite = stepIndex === 0 ? 180 : 0
  const output = 45 + stepIndex * 10

  switch (profile.usageDialect) {
    case 'deepseek':
      return {
        prompt_tokens: uncached + cacheRead,
        prompt_cache_hit_tokens: cacheRead,
        prompt_cache_miss_tokens: uncached,
        completion_tokens: output
      }
    case 'openai':
      return {
        prompt_tokens: uncached + cacheRead,
        prompt_tokens_details: { cached_tokens: cacheRead },
        completion_tokens: output
      }
    case 'anthropic':
      return {
        input_tokens: uncached,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheWrite,
        output_tokens: output
      }
    case 'openai_no_cache':
    default:
      return {
        prompt_tokens: uncached + cacheRead,
        completion_tokens: output
      }
  }
}

function estimateSyntheticCostUsd(profile, usage) {
  const r = profile.pricingUsdPerMillion
  const raw =
    (usage.uncachedInputTokens * r.uncachedInput +
      usage.cacheReadTokens * r.cacheRead +
      usage.cacheWriteTokens * r.cacheWrite +
      usage.outputTokens * r.output) /
    1_000_000
  return Number(raw.toFixed(6))
}

function createScriptedServer(profile) {
  let activeTask = null
  let stepCursor = 0
  const observedToolMessages = []
  let requestCount = 0

  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      requestCount += 1
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const messages = Array.isArray(body.messages) ? body.messages : []
      for (const m of messages) {
        if (m.role === 'tool' && typeof m.tool_call_id === 'string') {
          if (!observedToolMessages.some(existing => existing.tool_call_id === m.tool_call_id)) {
            observedToolMessages.push({
              tool_call_id: m.tool_call_id,
              content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
            })
          }
        }
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache'
      })

      const step = activeTask?.steps[stepCursor]
      const usage = buildUsagePayload(profile, stepCursor)
      stepCursor += 1

      if (!step || step.type === 'text') {
        const text = step?.text ?? 'DONE'
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\n`)
        res.end('data: [DONE]\n\n')
        return
      }

      let toolName = step.name
      let toolArgs = step.args
      if (step.type === 'read_artifact_from_prev') {
        const prev = observedToolMessages.at(-1)?.content ?? ''
        const refMatch = /artifact:\/\/[^\s"\]]+/.exec(prev)
        toolName = 'read'
        toolArgs = { path: refMatch ? refMatch[0] : 'artifact://missing', offset: step.offset ?? 0, limit: step.limit ?? 5 }
      }

      const callId = `${activeTask.id}-tc-${stepCursor}`
      res.write(
        `data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: callId,
                type: 'function',
                function: { name: toolName, arguments: JSON.stringify(toolArgs) }
              }]
            },
            finish_reason: null
          }]
        })}\n\n`
      )
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })

  return {
    server,
    setTask(task) {
      activeTask = task
      stepCursor = 0
      observedToolMessages.length = 0
      requestCount = 0
    },
    getObservation() {
      return {
        observedToolMessages: [...observedToolMessages],
        requestCount
      }
    }
  }
}

function runHeadless(args, instruction) {
  return new Promise((resolveRun, rejectRun) => {
    const start = performance.now()
    const child = spawn(
      process.execPath,
      [resolve('out/headless/nova-headless.cjs'), ...args],
      {
        cwd: resolve('.'),
        env: {
          ...process.env,
          DEEPSEEK_API_KEY: 'offline-benchmark-placeholder',
          TAVILY_API_KEY: 'tvly-offline-benchmark-secret'
        },
        stdio: ['pipe', 'pipe', 'pipe']
      }
    )
    child.stdin.end(instruction)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.once('error', rejectRun)
    child.once('exit', exitCode => {
      resolveRun({ exitCode, stdout, stderr, latencyMs: Math.round(performance.now() - start) })
    })
  })
}

function evaluateDevTask(task, workspace, obs, runRes) {
  const failures = []
  if (runRes.exitCode !== 0) {
    failures.push(`headless exitCode=${runRes.exitCode}`)
  }

  const v = task.verify ?? {}
  if (v.fileContains) {
    for (const [rel, expected] of Object.entries(v.fileContains)) {
      const actual = readFileSync(join(workspace, rel), 'utf8')
      const list = Array.isArray(expected) ? expected : [expected]
      for (const needle of list) {
        if (!actual.includes(needle)) failures.push(`${rel} missing "${needle}"`)
      }
    }
  }
  if (v.fileExact) {
    for (const [rel, expected] of Object.entries(v.fileExact)) {
      const actual = readFileSync(join(workspace, rel), 'utf8')
      if (actual !== expected) failures.push(`${rel} exact mismatch`)
    }
  }
  if (v.jsonField) {
    const parsed = JSON.parse(readFileSync(join(workspace, v.jsonField.file), 'utf8'))
    if (parsed[v.jsonField.key] !== v.jsonField.value) {
      failures.push(`${v.jsonField.file}.${v.jsonField.key} !== ${v.jsonField.value}`)
    }
  }
  if (v.requireToolOutputContains) {
    const found = obs.observedToolMessages.some(m => m.content.includes(v.requireToolOutputContains))
    if (!found) failures.push(`no tool output contained "${v.requireToolOutputContains}"`)
  }
  if (v.requireArtifactRefObserved) {
    const found = obs.observedToolMessages.some(m => /artifact:\/\/[^\s"\]]+/.test(m.content))
    if (!found) failures.push('no artifact:// reference observed')
  }

  // 解析编辑工具首次尝试结果
  const editStepIndexes = []
  task.steps.forEach((step, idx) => {
    if (step.type === 'tool' && step.name === 'edit') editStepIndexes.push(idx + 1)
  })
  let firstTryEdit = null
  if (editStepIndexes.length > 0) {
    const firstEditId = `${task.id}-tc-${editStepIndexes[0]}`
    const firstMsg = obs.observedToolMessages.find(m => m.tool_call_id === firstEditId)
    const content = firstMsg?.content ?? ''
    const succeeded = content.includes('已修改') && !content.includes('错误:') && !content.includes('Error')
    firstTryEdit = { attempted: true, succeeded }
  }

  // 检查 bash 与错误标记
  const bashStepIndexes = []
  task.steps.forEach((step, idx) => {
    if (step.type === 'tool' && step.name === 'bash') bashStepIndexes.push(idx + 1)
  })
  if (v.requireLastBashSuccess && bashStepIndexes.length > 0) {
    const lastId = `${task.id}-tc-${bashStepIndexes.at(-1)}`
    const lastMsg = obs.observedToolMessages.find(m => m.tool_call_id === lastId)
    if (!lastMsg || /退出码|exit code|Command failed|FAIL:/i.test(lastMsg.content)) {
      failures.push('last bash verification failed')
    }
  }
  if (v.requireAnyToolError) {
    const anyErr = obs.observedToolMessages.some(m =>
      /错误|拒绝|受保护|不允许|权限|denied|protected|error/i.test(m.content)
    )
    if (!anyErr) failures.push('expected a tool error/denial')
  }

  return { passed: failures.length === 0, failures, firstTryEdit }
}

async function buildLearnSuiteBundle() {
  const bundleDir = mkdtempSync(join(tmpdir(), 'nova-learn-runner-'))
  const outfile = join(bundleDir, 'learn_runner.cjs')
  await esbuildBuild({
    entryPoints: [resolve('scripts/harness_eval/benchmark/learn_runner.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'stub-electron-for-node-benchmark',
        setup(build) {
          build.onResolve({ filter: /^electron$/ }, () => ({
            path: 'electron',
            namespace: 'electron-stub'
          }))
          build.onLoad({ filter: /.*/, namespace: 'electron-stub' }, () => ({
            contents: `const os = require('node:os'); module.exports = { app: { getPath: () => os.tmpdir() } };`,
            loader: 'js'
          }))
        }
      }
    ]
  })
  return {
    outfile,
    cleanup() {
      rmSync(bundleDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  }
}

function runLearnSuiteViaProductionModules(bundlePath, modelId, tasks) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [bundlePath], {
      cwd: resolve('.'),
      stdio: ['pipe', 'pipe', 'pipe']
    })
    child.stdin.end(JSON.stringify({ modelId, tasks }))
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.once('error', rejectRun)
    child.once('exit', (code) => {
      if (code !== 0) {
        rejectRun(new Error(`learn_runner failed (exit=${code}): ${stderr.trim()}`))
        return
      }
      try {
        resolveRun(JSON.parse(stdout))
      } catch (err) {
        rejectRun(new Error(`learn_runner invalid JSON: ${err instanceof Error ? err.message : String(err)}`))
      }
    })
  })
}

async function runProfile(profile, learnBundlePath) {
  const scripted = createScriptedServer(profile)
  await new Promise(r => scripted.server.listen(0, '127.0.0.1', r))
  const address = scripted.server.address()
  const baseUrl = `http://127.0.0.1:${address.port}`

  const devResults = []
  const usageTotals = { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
  let cacheReportedTasks = 0

  try {
    for (const task of DEV_TASKS) {
      const workspace = mkdtempSync(join(tmpdir(), `nova-bench-${task.id}-`))
      const logsDir = join(workspace, '.bench-logs')
      try {
        for (const [rel, content] of Object.entries(task.files)) {
          const full = join(workspace, rel)
          mkdirSync(dirname(full), { recursive: true })
          writeFileSync(full, content, 'utf8')
        }
        scripted.setTask(task)
        const runRes = await runHeadless(
          [
            '--workdir', workspace,
            '--permission-mode', 'auto',
            '--logs-dir', logsDir,
            '--base-url', baseUrl,
            '--model', profile.modelId,
            '--reasoning-effort', 'auto',
            '--max-tool-rounds', '8'
          ],
          task.prompt
        )
        const obs = scripted.getObservation()
        const evalRes = evaluateDevTask(task, workspace, obs, runRes)
        let summaryUsage = { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
        let cacheReadPositiveOrReported = profile.cacheReported
        try {
          const summary = JSON.parse(readFileSync(join(logsDir, 'summary.json'), 'utf8'))
          if (summary.usage) {
            summaryUsage = {
              uncachedInputTokens: summary.usage.uncachedInputTokens ?? 0,
              cacheReadTokens: summary.usage.cacheReadTokens ?? 0,
              cacheWriteTokens: summary.usage.cacheWriteTokens ?? 0,
              outputTokens: summary.usage.outputTokens ?? 0
            }
          }
          if (summary.cache_diagnostics && typeof summary.cache_diagnostics.actual_cache_read_tokens === 'number') {
            cacheReadPositiveOrReported = profile.cacheReported && summary.cache_diagnostics.actual_cache_read_tokens >= 0
          }
        } catch {
          // 保持默认零值
        }
        usageTotals.uncachedInputTokens += summaryUsage.uncachedInputTokens
        usageTotals.cacheReadTokens += summaryUsage.cacheReadTokens
        usageTotals.cacheWriteTokens += summaryUsage.cacheWriteTokens
        usageTotals.outputTokens += summaryUsage.outputTokens
        if (cacheReadPositiveOrReported) cacheReportedTasks += 1

        devResults.push({
          id: task.id,
          suite: 'dev',
          category: task.category,
          title: task.title,
          passed: evalRes.passed,
          failures: evalRes.failures,
          firstTryEdit: evalRes.firstTryEdit,
          requestCount: obs.requestCount,
          usage: summaryUsage,
          latencyMs: runRes.latencyMs
        })
      } finally {
        rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      }
    }
  } finally {
    await new Promise(r => scripted.server.close(r))
  }

  const learnResults = await runLearnSuiteViaProductionModules(learnBundlePath, profile.modelId, LEARN_TASKS)
  const devPassed = devResults.filter(r => r.passed).length
  const learnPassed = learnResults.filter(r => r.passed).length
  const editTasks = devResults.filter(r => r.firstTryEdit?.attempted)
  const firstTryEditSuccessCount = editTasks.filter(r => r.firstTryEdit?.succeeded).length
  const totalLatencyMs = devResults.reduce((s, r) => s + r.latencyMs, 0) + learnResults.reduce((s, r) => s + r.latencyMs, 0)

  const deterministicSnapshot = {
    profile: profile.id,
    dev: devResults.map(r => ({
      id: r.id,
      passed: r.passed,
      failures: r.failures,
      firstTryEdit: r.firstTryEdit,
      requestCount: r.requestCount,
      usage: r.usage
    })),
    learn: learnResults.map(r => ({
      id: r.id,
      passed: r.passed,
      failures: r.failures,
      productionModules: r.productionModules
    }))
  }
  const deterministicDigest = createHash('sha256')
    .update(JSON.stringify(deterministicSnapshot))
    .digest('hex')
    .slice(0, 16)

  return {
    profileId: profile.id,
    modelId: profile.modelId,
    usageDialect: profile.usageDialect,
    cacheFieldReported: profile.cacheReported,
    cacheReportedTasks: `${cacheReportedTasks}/${DEV_TASKS.length}`,
    devSummary: {
      total: DEV_TASKS.length,
      passed: devPassed,
      passRate: Number((devPassed / DEV_TASKS.length).toFixed(4))
    },
    learnSummary: {
      total: LEARN_TASKS.length,
      passed: learnPassed,
      passRate: Number((learnPassed / LEARN_TASKS.length).toFixed(4))
    },
    firstTryEdit: {
      editTaskCount: editTasks.length,
      succeededOnFirstTry: firstTryEditSuccessCount,
      rate: editTasks.length > 0 ? Number((firstTryEditSuccessCount / editTasks.length).toFixed(4)) : 0
    },
    usageTotals,
    estimatedSyntheticCostUsd: estimateSyntheticCostUsd(profile, usageTotals),
    costBasis: 'offline-synthetic-pricing (USD per 1M tokens)',
    totalLatencyMs,
    avgDevLatencyMs: Math.round(devResults.reduce((s, r) => s + r.latencyMs, 0) / DEV_TASKS.length),
    deterministicDigest,
    devResults,
    learnResults
  }
}

function renderMarkdownReport(report) {
  const lines = [
    `# 多模型离线基准评估报告（${report.label}）`,
    '',
    '## 1. 被测版本与环境',
    '',
    `- **被测提交**：\`${report.commitSha}\``,
    `- **执行时间**：\`${report.generatedAt}\``,
    `- **运行环境**：Node \`${report.nodeVersion}\` / \`${report.platform}\` / \`${report.arch}\``,
    `- **题集规模**：20 道开发题（经脚本化 HTTP SSE 服务驱动真实 \`out/headless/nova-headless.cjs\`）+ 10 道学习题（实时打包并调用 \`inlineUiLanguage\`、\`WorkspaceEvidencePort\`、\`SkeletonKnowledgeBuild\`、\`PermissionManager\`、\`LearningChangeHost\` 等真实学习生产模块）`,
    `- **复跑命令**：\`node scripts/harness_eval/benchmark/run_offline_benchmark.mjs --label ${report.label}\``,
    `- **整套确定性指纹**：\`${report.suiteDeterministicDigest}\`（排除墙钟耗时，同一代码与输入连续复跑应完全一致）`,
    '',
    '## 2. 离线确定性回放结果（按模型画像单报）',
    '',
    '| 模型画像 | 用量方言 | 开发题通过率 | 学习题通过率 | 首次编辑成功率 | 总耗时 (ms) | 费用口径 (离线合成 USD) | 缓存字段上报 | 确定性指纹 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'
  ]
  for (const p of report.profiles) {
    lines.push(
      `| \`${p.profileId}\` | \`${p.usageDialect}\` | ${p.devSummary.passed}/${p.devSummary.total} (${(p.devSummary.passRate * 100).toFixed(1)}%) | ${p.learnSummary.passed}/${p.learnSummary.total} (${(p.learnSummary.passRate * 100).toFixed(1)}%) | ${p.firstTryEdit.succeededOnFirstTry}/${p.firstTryEdit.editTaskCount} (${(p.firstTryEdit.rate * 100).toFixed(1)}%) | ${p.totalLatencyMs} | \$${p.estimatedSyntheticCostUsd.toFixed(6)} | ${p.cacheFieldReported ? `已上报 (${p.cacheReportedTasks})` : `未上报 (0/${DEV_TASKS.length})`} | \`${p.deterministicDigest}\` |`
    )
  }

  lines.push(
    '',
    '### 用量四元组明细（离线回放累计）',
    '',
    '| 模型画像 | uncachedInput | cacheRead | cacheWrite | output |',
    '| --- | ---: | ---: | ---: | ---: |'
  )
  for (const p of report.profiles) {
    const u = p.usageTotals
    lines.push(`| \`${p.profileId}\` | ${u.uncachedInputTokens} | ${u.cacheReadTokens} | ${u.cacheWriteTokens} | ${u.outputTokens} |`)
  }

  lines.push(
    '',
    '## 3. 真实模型对照结果（待授权）',
    '',
    '- **当前状态**：本轮未获得真实付费模型 API 调用授权，未执行在线真实模型采样。',
    '- **边界说明**：上述离线回放验证的是工具链契约、用量归一化、首次编辑统计、归档续读与报告采集链路的确定性；真实模型的通过率、缓存命中收益与端到端降费不从离线结果外推。',
    ''
  )
  return lines.join('\n')
}

const cli = parseCliArgs(process.argv.slice(2))
const selectedProfiles = cli.profilesFilter
  ? MODEL_PROFILES.filter(p => cli.profilesFilter.includes(p.id))
  : MODEL_PROFILES

if (selectedProfiles.length === 0) {
  throw new Error('未匹配到任何模型画像')
}

const profileReports = []
const learnBundle = await buildLearnSuiteBundle()
try {
  for (const profile of selectedProfiles) {
    profileReports.push(await runProfile(profile, learnBundle.outfile))
  }
} finally {
  learnBundle.cleanup()
}

const suiteDeterministicDigest = createHash('sha256')
  .update(JSON.stringify(profileReports.map(p => ({ id: p.profileId, digest: p.deterministicDigest }))))
  .digest('hex')
  .slice(0, 16)

const report = {
  schemaVersion: BENCHMARK_SCHEMA_VERSION,
  label: cli.label,
  commitSha: getCommitSha(),
  generatedAt: new Date().toISOString(),
  nodeVersion: process.version,
  platform: process.platform,
  arch: process.arch,
  suiteDeterministicDigest,
  profiles: profileReports,
  liveModelResults: { status: 'not_run_requires_authorization' }
}

if (cli.outJson) {
  mkdirSync(dirname(cli.outJson), { recursive: true })
  writeFileSync(cli.outJson, JSON.stringify(report, null, 2), 'utf8')
}
if (cli.outMd) {
  mkdirSync(dirname(cli.outMd), { recursive: true })
  writeFileSync(cli.outMd, renderMarkdownReport(report), 'utf8')
}

console.log(JSON.stringify({
  label: report.label,
  commitSha: report.commitSha,
  suiteDeterministicDigest: report.suiteDeterministicDigest,
  profiles: profileReports.map(p => ({
    profileId: p.profileId,
    dev: `${p.devSummary.passed}/${p.devSummary.total}`,
    learn: `${p.learnSummary.passed}/${p.learnSummary.total}`,
    firstTryEdit: `${p.firstTryEdit.succeededOnFirstTry}/${p.firstTryEdit.editTaskCount}`,
    usageTotals: p.usageTotals,
    cacheFieldReported: p.cacheFieldReported,
    deterministicDigest: p.deterministicDigest
  }))
}, null, 2))
