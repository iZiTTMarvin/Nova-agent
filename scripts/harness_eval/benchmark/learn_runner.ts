/**
 * 离线学习基准真实链路运行器（由 run_offline_benchmark.mjs 经 esbuild 实时打包当前仓库源码后执行）。
 * 10 道学习题全部直接调用 Nova 生产模块，禁止以正则或预写样本自检替代真实链路：
 * - chart (learn-01 ~ learn-04): src/renderer/features/inline-ui/inlineUiLanguage.ts
 * - evidence (learn-05 ~ learn-08): WorkspaceEvidencePort + SkeletonKnowledgeBuild + PermissionManager + isToolVisibleInMode
 * - diff_explain (learn-09 ~ learn-10): SessionStoreHost + checkpoints manifest + LearningChangeHost.loadNovaLearningChange
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import {
  initialInlineUiVars,
  parseInlineUiWithDiagnostics,
  renderInlineUi
} from '../../../src/renderer/features/inline-ui/inlineUiLanguage'
import {
  WorkspaceEvidencePort,
  verifyFragmentAgainstDisk
} from '../../../src/runtime/learning/knowledge/evidence/WorkspaceEvidencePort'
import { SkeletonKnowledgeBuild } from '../../../src/runtime/learning/build/SkeletonKnowledgeBuild'
import { COMPILE_OUTPUT_SCHEMA_VERSION } from '../../../src/runtime/learning/build/compileOutputSchema'
import { isToolVisibleInMode } from '../../../src/shared/session/toolVisibility'
import { PermissionManager } from '../../../src/runtime/permissions/PermissionManager'
import {
  initSessionStoreHost,
  resetSessionStoreHostForTests
} from '../../../src/main/services/SessionStoreHost'
import { loadNovaLearningChange } from '../../../src/main/learning/LearningChangeHost'
import {
  getFilesDir,
  getForwardDir,
  writeManifest
} from '../../../src/runtime/checkpoints/manifest'
import type { ModelClient } from '../../../src/runtime/model/ModelClient'
import type { ChatEvent, ChatMessage } from '../../../src/runtime/model/types'
import type { ProjectKnowledge } from '../../../src/runtime/learning/knowledge/ProjectKnowledgeRepository'
import type { ProjectKnowledgeReader } from '../../../src/runtime/learning/knowledge/ProjectKnowledgeReader'

interface LearnTaskInput {
  id: string
  category: 'chart' | 'evidence' | 'diff_explain'
  title: string
  inputMarkdown?: string
  expect?: {
    hasOpenUiBlock?: boolean
    expectCleanSyntax?: boolean
    expectRecovered?: boolean
    expectRecoveryKind?: string
    expectSyntaxError?: boolean
    expectErrorLine?: number
    expectRootType?: string
    prosePreserved?: string
  }
  files?: Record<string, string>
  citations?: Array<{ path: string; startLine: number; endLine: number; symbol: string }>
  verifyReadOnly?: boolean
  runSkeletonBuild?: boolean
  before?: string
  after?: string
  filePath?: string
  expectChangedLine?: number
  expectPatchContains?: string[]
}

interface LearnTaskEvalResult {
  id: string
  suite: 'learn'
  category: string
  title: string
  passed: boolean
  failures: string[]
  productionModules: string[]
  latencyMs: number
}

function extractOpenUiFence(markdown: string): { code: string | null; outsideText: string } {
  const match = /```openui\n([\s\S]*?)```/.exec(markdown)
  if (!match) return { code: null, outsideText: markdown }
  const outsideText = `${markdown.slice(0, match.index)}${markdown.slice(match.index + match[0].length)}`
  return { code: match[1] ?? '', outsideText }
}

function runChartTask(task: LearnTaskInput): { failures: string[]; productionModules: string[] } {
  const failures: string[] = []
  const productionModules = ['src/renderer/features/inline-ui/inlineUiLanguage.ts']
  const expectCfg = task.expect ?? {}
  const { code, outsideText } = extractOpenUiFence(task.inputMarkdown ?? '')
  if (expectCfg.hasOpenUiBlock && code === null) {
    failures.push('missing openui fence')
    return { failures, productionModules }
  }
  if (expectCfg.prosePreserved && !outsideText.includes(expectCfg.prosePreserved)) {
    failures.push(`outside prose missing "${expectCfg.prosePreserved}"`)
  }
  if (code === null) return { failures, productionModules }

  const parsed = parseInlineUiWithDiagnostics(code)
  const rendered = parsed.program
    ? renderInlineUi(parsed.program, initialInlineUiVars(parsed.program))
    : null
  const recovered = !parsed.strictOk && parsed.recoveries.length > 0 && parsed.program !== null

  if (expectCfg.expectCleanSyntax) {
    if (!parsed.program || !rendered || !parsed.strictOk) {
      failures.push(`expected clean strict parse & render, strictOk=${parsed.strictOk}, errors=${JSON.stringify(parsed.errors)}`)
    }
    if (parsed.recoveries.length > 0) {
      failures.push(`expected strict first-pass parse without recovery, got recoveries=${JSON.stringify(parsed.recoveries)}`)
    }
    if (parsed.errors.length > 0) {
      failures.push(`expected 0 parse errors, got ${parsed.errors.length}`)
    }
  }

  if (expectCfg.expectRecovered) {
    if (!recovered || !parsed.program || !rendered) {
      failures.push(`expected deterministic recovery to valid AST, strictOk=${parsed.strictOk}, recoveries=${JSON.stringify(parsed.recoveries)}, errors=${JSON.stringify(parsed.errors)}`)
    }
    if (
      expectCfg.expectRecoveryKind
      && !parsed.recoveries.includes(expectCfg.expectRecoveryKind as (typeof parsed.recoveries)[number])
    ) {
      failures.push(`missing recovery kind "${expectCfg.expectRecoveryKind}" in ${JSON.stringify(parsed.recoveries)}`)
    }
  }

  if (expectCfg.expectSyntaxError) {
    if (rendered !== null || parsed.strictOk) {
      failures.push('expected unrecoverable structural syntax error (rendered must be null and strictOk must be false)')
    }
    if (parsed.errors.length === 0) {
      failures.push('expected structured parse error diagnostic with 1-based line')
    } else if (
      expectCfg.expectErrorLine !== undefined
      && parsed.errors[0]!.line !== expectCfg.expectErrorLine
    ) {
      failures.push(`expected error line ${expectCfg.expectErrorLine}, got ${parsed.errors[0]!.line}`)
    }
  }

  if (expectCfg.expectRootType && rendered?.type !== expectCfg.expectRootType) {
    failures.push(`expected rendered root type "${expectCfg.expectRootType}", got "${rendered?.type ?? 'null'}"`)
  }

  return { failures, productionModules }
}

function createScriptedSkeletonModel(modelId: string): ModelClient {
  return {
    chat(messages: ChatMessage[]) {
      const raw = String(messages[0]?.content ?? '')
      let chosenIds: string[] = []
      try {
        const parsed = JSON.parse(raw) as { evidenceFragments?: Array<{ sourceId?: string }> }
        chosenIds = (parsed.evidenceFragments ?? [])
          .map(f => f.sourceId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
          .slice(0, 3)
      } catch {
        chosenIds = []
      }
      const payload = JSON.stringify({
        schemaVersion: COMPILE_OUTPUT_SCHEMA_VERSION,
        nodes: [
          {
            nodeId: 'flow-chain',
            title: '核心调用链',
            summary: '串联入口与底层模块调用路径',
            learningGoal: '梳理多文件导入依赖',
            navDimension: 'key_user_flows',
            parentNodeId: null,
            concepts: ['模块化', '依赖链'],
            claims: [
              {
                kind: 'source_fact',
                text: '模块按顺序调用下游导出函数',
                sourceIds: chosenIds
              }
            ],
            prerequisiteNodeIds: [],
            relatedNodeIds: [],
            flowNextNodeIds: []
          }
        ]
      })
      return (async function* (): AsyncIterable<ChatEvent> {
        yield { type: 'text_delta', delta: payload }
        yield { type: 'message_end', finishReason: 'stop' }
      })()
    },
    updateConfig() {},
    measureRequest(messages: ChatMessage[]) {
      const serializedBytes = Buffer.byteLength(JSON.stringify(messages), 'utf8')
      return {
        estimatorVersion: 'learn-bench-v1',
        routeId: modelId,
        contextWindow: 128_000,
        inputLimit: 96_000,
        serializedBytes,
        budgetUnits: Math.ceil(serializedBytes / 4),
        envelopeHash: 'learn-bench'
      }
    }
  }
}

async function runEvidenceTask(
  task: LearnTaskInput,
  modelId: string
): Promise<{ failures: string[]; productionModules: string[] }> {
  const failures: string[] = []
  const productionModules = [
    'src/runtime/learning/knowledge/evidence/WorkspaceEvidencePort.ts'
  ]
  const root = mkdtempSync(join(tmpdir(), `nova-learn-bench-${task.id}-`))
  try {
    const files = task.files ?? {}
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content, 'utf8')
    }

    const evidencePort = new WorkspaceEvidencePort()
    const pkg = await evidencePort.collectSkeletonEvidence({ workspaceRoot: root })
    if (pkg.fragments.length === 0) {
      failures.push('WorkspaceEvidencePort returned 0 fragments')
    }

    for (const cite of task.citations ?? []) {
      const fragment = pkg.fragments.find(f =>
        f.relativePath.replace(/\\/g, '/') === cite.path
        && f.startLine <= cite.startLine
        && f.endLine >= cite.endLine
      )
      if (!fragment) {
        failures.push(`WorkspaceEvidencePort missing fragment covering ${cite.path}:${cite.startLine}-${cite.endLine}`)
        continue
      }
      if (!fragment.snippetText.includes(cite.symbol)) {
        failures.push(`fragment for ${cite.path} missing symbol "${cite.symbol}"`)
      }
      const diskOk = await verifyFragmentAgainstDisk(root, fragment)
      if (!diskOk) {
        failures.push(`verifyFragmentAgainstDisk failed for ${cite.path}`)
      }
    }

    if (task.runSkeletonBuild) {
      productionModules.push('src/runtime/learning/build/SkeletonKnowledgeBuild.ts')
      let publishedCount = 0
      const knowledge = {
        async publishVersion(payload: { nodes: unknown[]; sourceReceipts: unknown[] }) {
          publishedCount += payload.nodes.length
          if (payload.sourceReceipts.length === 0) {
            throw new Error('published version has 0 sourceReceipts')
          }
        }
      } as unknown as ProjectKnowledge
      const reader = {
        async getCurrentKnowledgeRevision() {
          return null
        }
      } as unknown as ProjectKnowledgeReader

      const builder = new SkeletonKnowledgeBuild()
      const buildRes = await builder.run({
        workspaceRoot: root,
        modelClient: createScriptedSkeletonModel(modelId),
        knowledge,
        reader,
        modelId
      })
      if (!buildRes.ok) {
        failures.push(`SkeletonKnowledgeBuild.run failed: ${buildRes.code} (${buildRes.reason})`)
      }
      if (publishedCount < 1) {
        failures.push('SkeletonKnowledgeBuild did not publish any validated node')
      }
    }

    if (task.verifyReadOnly) {
      productionModules.push(
        'src/shared/session/toolVisibility.ts',
        'src/runtime/permissions/PermissionManager.ts'
      )
      const pm = new PermissionManager()
      for (const blockedTool of ['edit', 'write', 'bash', 'mcp__local__echo']) {
        if (isToolVisibleInMode('learn', blockedTool)) {
          failures.push(`learn mode must hide mutating tool "${blockedTool}"`)
        }
        const check = pm.check({
          toolName: blockedTool,
          args: {},
          sessionId: 'learn-ro-check',
          workspaceRoot: root,
          permissionMode: 'full_access',
          capabilityCeiling: 'read_only'
        }, 'learn')
        if (check.decision !== 'deny') {
          failures.push(`learn mode must deny "${blockedTool}", got ${check.decision}`)
        }
      }
      for (const [rel, expected] of Object.entries(files)) {
        if (readFileSync(join(root, rel), 'utf8') !== expected) {
          failures.push(`read-only invariant broken on ${rel}`)
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
  return { failures, productionModules }
}

function runDiffExplainTask(task: LearnTaskInput): { failures: string[]; productionModules: string[] } {
  const failures: string[] = []
  const productionModules = [
    'src/main/learning/LearningChangeHost.ts',
    'src/runtime/checkpoints/manifest.ts'
  ]
  const root = mkdtempSync(join(tmpdir(), `nova-learn-diff-${task.id}-`))
  const sessionsRoot = join(root, 'userdata')
  const workspaceRoot = join(root, 'workspace')
  mkdirSync(workspaceRoot, { recursive: true })
  try {
    resetSessionStoreHostForTests()
    const store = initSessionStoreHost(sessionsRoot)
    const session = store.create(workspaceRoot, 'default')
    const relPath = task.filePath ?? 'src/target.ts'
    const userId = 'msg-user-bench'
    const assistantId = 'msg-assistant-bench'
    store.appendMessage(session.id, {
      id: userId,
      parentId: null,
      role: 'user',
      content: `请修改 ${relPath}`,
      messageSchemaVersion: 1
    })
    store.appendMessage(session.id, {
      id: assistantId,
      parentId: userId,
      role: 'assistant',
      content: `已完成 ${relPath} 局部修改。`,
      messageSchemaVersion: 1
    })

    const sessionsDir = join(sessionsRoot, 'sessions')
    writeManifest(sessionsDir, {
      sessionId: session.id,
      messageId: assistantId,
      workspaceRoot,
      createdFiles: [],
      modifiedFiles: [relPath],
      deletedFiles: [],
      status: 'active',
      createdAt: 1_700_000_000_000
    })

    const beforePath = join(getFilesDir(sessionsDir, session.id, assistantId), relPath)
    const afterPath = join(getForwardDir(sessionsDir, session.id, assistantId), relPath)
    mkdirSync(dirname(beforePath), { recursive: true })
    mkdirSync(dirname(afterPath), { recursive: true })
    writeFileSync(beforePath, task.before ?? '', 'utf8')
    writeFileSync(afterPath, task.after ?? '', 'utf8')

    const loaded = loadNovaLearningChange(workspaceRoot, session.id, assistantId)
    if (!loaded.ok) {
      failures.push(`loadNovaLearningChange failed: ${loaded.code} (${loaded.message})`)
      return { failures, productionModules }
    }
    const diffText = loaded.context.diffText ?? ''
    if (!diffText.includes(relPath)) {
      failures.push(`diffText missing file header "${relPath}"`)
    }
    if (diffText.includes('文件较大，未展开')) {
      failures.push('large file was skipped instead of bounded hunk extraction')
    }
    for (const needle of task.expectPatchContains ?? []) {
      if (!diffText.includes(needle)) {
        failures.push(`diffText missing "${needle}"`)
      }
    }
    if (task.expectChangedLine !== undefined) {
      const hunkMatches = [...diffText.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)]
      const coversLine = hunkMatches.some(m => {
        const start = Number(m[1])
        const count = m[2] ? Number(m[2]) : 1
        return task.expectChangedLine! >= start && task.expectChangedLine! < start + Math.max(1, count)
      })
      if (!coversLine) {
        failures.push(`diffText hunks did not cover changed line ${task.expectChangedLine}`)
      }
    }
  } finally {
    resetSessionStoreHostForTests()
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
  return { failures, productionModules }
}

async function main(): Promise<void> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
    modelId: string
    tasks: LearnTaskInput[]
  }

  const results: LearnTaskEvalResult[] = []
  for (const task of input.tasks) {
    const start = performance.now()
    let evalOut: { failures: string[]; productionModules: string[] }
    if (task.category === 'chart') {
      evalOut = runChartTask(task)
    } else if (task.category === 'evidence') {
      evalOut = await runEvidenceTask(task, input.modelId)
    } else {
      evalOut = runDiffExplainTask(task)
    }
    results.push({
      id: task.id,
      suite: 'learn',
      category: task.category,
      title: task.title,
      passed: evalOut.failures.length === 0,
      failures: evalOut.failures,
      productionModules: evalOut.productionModules,
      latencyMs: Math.max(1, Math.round(performance.now() - start))
    })
  }
  process.stdout.write(JSON.stringify(results))
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
