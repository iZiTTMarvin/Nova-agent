/**
 * 大纲骨架构建：取证 → 按 token 预算装箱 → 模型编译（至多一次 schema 修复）→ 校验出处 → 发布。
 * 预算先定、内容后装，首次请求在构造上就不会超预算；失败一律返回结构化 code，由调度方映射成人话。
 */
import { createHash, randomUUID } from 'node:crypto'
import type { ModelClient } from '../../model/ModelClient'
import type { ChatMessage } from '../../model/types'
import { resolveLowestReasoningEffort, type ReasoningEffort } from '../../../shared/config'
import {
  LEARNING_COMPILE_OUTPUT_RESERVE_TOKENS,
  LEARNING_MAX_COMPILE_OUTPUT_BYTES,
  LEARNING_SCHEMA_REPAIR_MAX_EXTRA_CALLS,
  LEARNING_SKELETON_INPUT_TOKEN_CAP,
  LEARNING_SKELETON_MIN_INPUT_TOKENS
} from '../../../shared/learning/buildLimits'
import type { LearningBuildStage } from '../../../shared/learning/surface'
import { estimateTextTokens } from '../../../shared/model/tokenEstimate'
import { takeEvidencePrefix, WorkspaceEvidencePort } from '../knowledge/evidence/WorkspaceEvidencePort'
import type { EvidenceFragment, EvidencePackage, ProjectLayoutEntry } from '../knowledge/evidence/evidenceTypes'
import {
  buildCompileRepairUserMessage,
  COMPILE_OUTPUT_SCHEMA_VERSION,
  parseCompileOutputText,
  type CompileOutput
} from './compileOutputSchema'
import { validateCompileCandidate } from '../knowledge/validation/validateCompileCandidate'
import type { CompileValidationResult } from '../knowledge/validation/validateCompileCandidate'
import { serializeNodeBody, type PublishedNodeBody } from '../knowledge/nodeBody'
import type { ProjectKnowledge } from '../knowledge/ProjectKnowledgeRepository'
import type { ProjectKnowledgeReader } from '../knowledge/ProjectKnowledgeReader'
import { LEARNING_CONCEPT_VOCABULARY } from '../../../shared/learning/concepts'
import type { KnowledgeNodeSummaryView } from '../../../shared/learning/knowledgeProjection'

export type SkeletonBuildFailureCode =
  | 'no_model'
  | 'context_too_small'
  | 'invalid_output'
  | 'source_changed'
  | 'provider_error'
  | 'storage_unavailable'

export type SkeletonBuildResult =
  | { ok: true; knowledgeRevision: string; modelCallCount: number }
  | { ok: false; code: SkeletonBuildFailureCode; reason: string; modelCallCount: number }

/** 预算不变量被打破（估算误差等）；按「上下文太小」处理，不带着超长请求硬发。 */
class BudgetExceededError extends Error {}

/** 模型端失败（HTTP 5xx、鉴权、限流）；与「输出不合规」是两类失败，必须分开上报。 */
class ProviderRequestError extends Error {}

type TopicIdentity = Pick<KnowledgeNodeSummaryView, 'nodeId' | 'title' | 'summary'>

function evidencePrompt(fragments: readonly EvidenceFragment[], layout: readonly ProjectLayoutEntry[], topic?: TopicIdentity): string {
  return JSON.stringify({
    schemaVersion: 1,
    task: 'skeleton_knowledge_compile',
    ...(topic ? { updateTopic: topic } : {}),
    evidenceFragments: fragments.map(f => ({
      sourceId: f.sourceId,
      path: f.relativePath,
      startLine: f.startLine,
      endLine: f.endLine,
      ...(f.symbolLabel ? { symbol: f.symbolLabel } : {}),
      snippet: f.snippetText
    })),
    projectLayout: layout,
    outputContract: {
      schemaVersion: COMPILE_OUTPUT_SCHEMA_VERSION,
      conceptVocabulary: LEARNING_CONCEPT_VOCABULARY,
      nodes: [
        {
          nodeId: 'string',
          title: 'string',
          summary: 'string',
          learningGoal: 'string',
          navDimension: 'project_purpose | startup_runtime | module_roles | key_user_flows | data_and_state | design_tradeoffs',
          parentNodeId: 'string | null',
          concepts: ['从 conceptVocabulary 最多选 3 个；没有适用概念则为空数组'],
          claims: [
            { kind: 'source_fact', text: 'string', sourceIds: ['sourceId'] },
            { kind: 'inference', text: 'string', sourceIds: ['sourceId'], uncertainty: 'string' },
            { kind: 'general_explanation', text: 'string' },
            { kind: 'unverified', question: 'string', missingEvidence: 'string' }
          ],
          prerequisiteNodeIds: [],
          relatedNodeIds: [],
          flowNextNodeIds: []
        }
      ]
    },
    rules: [
      ...(topic ? [`只更新 updateTopic，nodes 必须只有一个节点且 nodeId 为 ${topic.nodeId}；保留主题范围，不生成其他主题或节点关系`] : []),
      '只有 evidenceFragments 可以作为 source_fact 的出处；projectLayout 只说明项目规模，不能当作事实出处',
      'concepts 只能使用 conceptVocabulary 中的通用概念，每个主题最多 3 个，不要把项目专名或函数名当概念',
      'source_fact 只能引用 evidenceFragments 中的 sourceId',
      '设计原因无文档时用 inference',
      'inference 必须包含非空的 sourceIds 与 uncertainty（说明推断的不确定性）',
      'unverified 使用 question 与 missingEvidence 字段，不使用 text 或 sourceIds',
      '请直接输出合法 JSON 对象，不要包含额外解释文本'
    ]
  })
}

/** 预算 = min(上限, 模型窗口 − 输出预留)；模型不报告窗口时按上限。 */
export function resolveSkeletonInputBudget(model: ModelClient): number {
  const contextWindow = model.measureRequest?.([{ role: 'user', content: '' }], [])?.contextWindow
  const available = typeof contextWindow === 'number' && contextWindow > 0
    ? contextWindow - LEARNING_COMPILE_OUTPUT_RESERVE_TOKENS
    : Number.POSITIVE_INFINITY
  return Math.min(LEARNING_SKELETON_INPUT_TOKEN_CAP, available)
}

export function measureSkeletonRequest(model: ModelClient, messages: ChatMessage[]): number {
  return model.measureRequest?.(messages, [])?.budgetUnits ?? estimateTextTokens(JSON.stringify(messages))
}

/**
 * 按优先级逐个装入片段，放不下就停；最后对完整请求复测，仍超出则从末尾丢弃。
 * 返回装入的片段数与对应 prompt。
 */
export function packEvidence(
  model: ModelClient,
  evidence: EvidencePackage,
  budget: number,
  topic?: TopicIdentity
): { package: EvidencePackage; prompt: string; estimatedTokens: number } {
  const measure = (count: number) => {
    const prompt = evidencePrompt(evidence.fragments.slice(0, count), evidence.projectLayout, topic)
    return { prompt, tokens: measureSkeletonRequest(model, [{ role: 'user', content: prompt }]) }
  }
  let count = 0
  let current = measure(0)
  while (count < evidence.fragments.length) {
    const next = measure(count + 1)
    if (next.tokens > budget) break
    count++
    current = next
  }
  while (count > 0 && current.tokens > budget) {
    count--
    current = measure(count)
  }
  return { package: takeEvidencePrefix(evidence, count), prompt: current.prompt, estimatedTokens: current.tokens }
}

/**
 * 解析大纲骨架编译使用的推理档位：有可用 modelId 且模型支持低档时选择 low，
 * 固定/开关/未知能力模型一律回落 auto（不传覆写），不猜测也不影响 UI 配置。
 */
function hasActiveProvider(
  model: ModelClient
): model is ModelClient & { getActiveProvider: () => { modelId?: string } } {
  return typeof (model as Partial<{ getActiveProvider: unknown }>).getActiveProvider === 'function'
}

export function resolveSkeletonBuildReasoningEffort(
  model: ModelClient,
  explicitModelId?: string
): ReasoningEffort {
  const activeModelId =
    explicitModelId ?? (hasActiveProvider(model) ? model.getActiveProvider()?.modelId : undefined)
  if (!activeModelId) return 'auto'
  return resolveLowestReasoningEffort(activeModelId, { allowDisable: false })
}

async function collectModelText(
  model: ModelClient,
  messages: ChatMessage[],
  budget: number,
  signal?: AbortSignal,
  reasoningEffort?: ReasoningEffort
): Promise<string> {
  signal?.throwIfAborted()
  if (measureSkeletonRequest(model, messages) > budget) throw new BudgetExceededError('请求超出输入预算')
  let text = ''
  let failure: string | null = null
  const chatOptions = {
    abortSignal: signal,
    ...(reasoningEffort && reasoningEffort !== 'auto' ? { reasoningEffort } : {})
  }
  for await (const event of model.chat(messages, [], chatOptions)) {
    signal?.throwIfAborted()
    if (event.type === 'text_delta') text += event.delta
    // 客户端把传输失败作为事件下发而不抛异常；不接住就会退化成空输出被当成 schema 无效
    if (event.type === 'error') failure = event.error || '模型请求失败'
    if (Buffer.byteLength(text, 'utf8') > LEARNING_MAX_COMPILE_OUTPUT_BYTES) throw new Error('大纲输出超出上限')
  }
  if (failure !== null) throw new ProviderRequestError(failure)
  return text
}

export class SkeletonKnowledgeBuild {
  private readonly evidencePort = new WorkspaceEvidencePort()

  async run(params: {
    workspaceRoot: string
    modelClient: ModelClient | null
    knowledge: ProjectKnowledge
    reader: ProjectKnowledgeReader
    focusRelativePaths?: readonly string[]
    nodeId?: string
    expectedCurrentRevision?: string | null
    modelId?: string
    signal?: AbortSignal
    onProgress?: (stage: LearningBuildStage) => void
  }): Promise<SkeletonBuildResult> {
    const model = params.modelClient
    if (!model) {
      return { ok: false, code: 'no_model', reason: '无可用模型', modelCallCount: 0 }
    }
    const budget = resolveSkeletonInputBudget(model)
    if (budget < LEARNING_SKELETON_MIN_INPUT_TOKENS) {
      return { ok: false, code: 'context_too_small', reason: `输入预算 ${budget} 低于下限`, modelCallCount: 0 }
    }

    const tree = params.nodeId ? await params.reader.getTreeProjection(params.workspaceRoot) : null
    const topic = tree?.nodes.find(node => node.nodeId === params.nodeId)
    if (params.nodeId && !topic) {
      return { ok: false, code: 'invalid_output', reason: '找不到要更新的主题', modelCallCount: 0 }
    }
    const material = topic ? await params.reader.getNodeMaterial(params.workspaceRoot, topic.nodeId) : null
    if (topic && !material?.sources.length) {
      return { ok: false, code: 'invalid_output', reason: '这个主题没有可更新的源码出处', modelCallCount: 0 }
    }
    params.onProgress?.('collecting')
    const candidates = await this.evidencePort.collectSkeletonEvidence({
      workspaceRoot: params.workspaceRoot,
      focusRelativePaths: material ? material.sources.map(source => source.filePath) : params.focusRelativePaths,
      restrictToFocus: Boolean(topic),
      signal: params.signal
    })
    const packed = packEvidence(model, candidates, budget, topic)
    if (packed.estimatedTokens > budget) {
      return { ok: false, code: 'context_too_small', reason: '固定部分已超出输入预算', modelCallCount: 0 }
    }
    const evidence = packed.package

    const current =
      params.expectedCurrentRevision !== undefined
        ? params.expectedCurrentRevision
        : tree?.knowledgeRevision ?? await params.reader.getCurrentKnowledgeRevision(params.workspaceRoot)

    const buildReasoningEffort = resolveSkeletonBuildReasoningEffort(model, params.modelId)
    params.onProgress?.('analyzing')
    let modelCallCount = 0
    const messages: ChatMessage[] = [{ role: 'user', content: packed.prompt }]
    let output: CompileOutput | null = null
    let validation: CompileValidationResult | null = null
    let lastError = 'schema 无效'

    for (let attempt = 0; attempt <= LEARNING_SCHEMA_REPAIR_MAX_EXTRA_CALLS; attempt++) {
      let text: string
      try {
        modelCallCount++
        text = await collectModelText(model, messages, budget, params.signal, buildReasoningEffort)
      } catch (error) {
        if (params.signal?.aborted) throw error
        if (error instanceof BudgetExceededError) {
          return { ok: false, code: 'context_too_small', reason: error.message, modelCallCount: modelCallCount - 1 }
        }
        if (error instanceof ProviderRequestError) {
          return { ok: false, code: 'provider_error', reason: error.message, modelCallCount }
        }
        const reason = error instanceof Error ? error.message : String(error)
        return { ok: false, code: reason === '大纲输出超出上限' ? 'invalid_output' : 'provider_error', reason, modelCallCount }
      }
      try {
        let candidate = parseCompileOutputText(text)
        if (topic) {
          if (candidate.nodes.length !== 1 || candidate.nodes[0]?.nodeId !== topic.nodeId) {
            throw new Error('单主题更新必须只返回指定主题')
          }
          // 局部更新只替换材料；层级和节点关系继续使用当前大纲。
          candidate = { ...candidate, nodes: candidate.nodes.map(node => ({
            ...node, parentNodeId: null, prerequisiteNodeIds: [], relatedNodeIds: [], flowNextNodeIds: []
          })) }
        }
        params.onProgress?.('validating')
        validation = await validateCompileCandidate({ workspaceRoot: params.workspaceRoot, evidence, output: candidate })
        params.signal?.throwIfAborted()
        if (!validation.ok) {
          if (validation.failure.code === 'stale_source') {
            return { ok: false, code: 'source_changed', reason: validation.message, modelCallCount }
          }
          throw new Error(validation.message)
        }
        output = candidate
        break
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
        if (attempt >= LEARNING_SCHEMA_REPAIR_MAX_EXTRA_CALLS) break
        const repair: ChatMessage[] = [
          ...messages,
          { role: 'assistant', content: text },
          { role: 'user', content: buildCompileRepairUserMessage(lastError) }
        ]
        // 修复请求带着上次输出，超预算就放弃修复，不硬发
        if (measureSkeletonRequest(model, repair) > budget) break
        messages.splice(0, messages.length, ...repair)
        params.onProgress?.('analyzing')
      }
    }

    if (!output || !validation?.ok) {
      return { ok: false, code: 'invalid_output', reason: lastError, modelCallCount }
    }


    const knowledgeRevision = randomUUID()
    const nodePayloads = output.nodes.map(node => {
      const materialStatus: PublishedNodeBody['materialStatus'] =
        node.claims.some(c => c.kind === 'source_fact') ? 'verified' : 'partial'
      const body: PublishedNodeBody = {
        summary: node.summary,
        learningGoal: node.learningGoal,
        claims: node.claims,
        materialStatus,
        navDimension: topic ? topic.navDimension : node.navDimension,
        parentNodeId: topic ? topic.parentNodeId : node.parentNodeId,
        concepts: node.concepts
      }
      const nodeRevision = createHash('sha256')
        .update(JSON.stringify(body))
        .digest('hex')
        .slice(0, 32)
      return {
        nodeId: node.nodeId,
        nodeRevision,
        title: topic?.title ?? node.title,
        bodyJson: serializeNodeBody(body),
        sourceReceiptIds: validation.nodeSources.get(node.nodeId) ?? []
      }
    })

    const sourceReceipts = evidence.fragments
      .filter(f => nodePayloads.some(n => n.sourceReceiptIds.includes(f.sourceId)))
      .map(f => ({
        receiptId: f.sourceId,
        filePath: f.relativePath,
        startLine: f.startLine,
        endLine: f.endLine,
        contentHash: f.contentHash,
        snippetHash: f.snippetHash,
        symbolLabel: f.symbolLabel,
        strategyVersion: evidence.strategyVersion,
        collectedAt: f.collectedAt
      }))

    params.signal?.throwIfAborted()
    try {
      await params.knowledge.publishVersion({
        workspaceRoot: params.workspaceRoot,
        knowledgeRevision,
        parentRevision: current,
        inputFingerprint: evidence.fingerprint,
        expectedCurrentRevision: current,
        nodes: nodePayloads.map(n => ({
          nodeId: n.nodeId,
          nodeRevision: n.nodeRevision,
          title: n.title,
          bodyJson: n.bodyJson
        })),
        members: tree ? tree.nodes.map(node => ({
          nodeId: node.nodeId,
          nodeRevision: nodePayloads.find(updated => updated.nodeId === node.nodeId)?.nodeRevision ?? node.nodeRevision
        })) : nodePayloads.map(n => ({ nodeId: n.nodeId, nodeRevision: n.nodeRevision })),
        edges: tree ? tree.edges : validation.edges,
        sourceReceipts,
        nodeSources: nodePayloads.flatMap(n =>
          n.sourceReceiptIds.map(receiptId => ({
            nodeId: n.nodeId,
            nodeRevision: n.nodeRevision,
            receiptId
          }))
        )
      })
    } catch (e) {
      // 约束冲突是这一版大纲自身的问题，与真正的存储故障分开上报
      const isConstraint = (e as { code?: unknown } | null)?.code === 'constraint'
      return {
        ok: false,
        code: isConstraint ? 'invalid_output' : 'storage_unavailable',
        reason: e instanceof Error ? e.message : String(e),
        modelCallCount
      }
    }

    return { ok: true, knowledgeRevision, modelCallCount }
  }

  /** 只取证不装箱，供测试与离线测量使用。 */
  collectEvidenceOnly(params: {
    workspaceRoot: string
    focusRelativePaths?: readonly string[]
  }): Promise<EvidencePackage> {
    return this.evidencePort.collectSkeletonEvidence(params)
  }
}
