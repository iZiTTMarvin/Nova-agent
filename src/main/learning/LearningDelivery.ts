/**
 * 学习投递文本：把一条 outbox 交付意图确定性地拆成「用户看到的一句话」和「发给模型的指令」。
 * displayText 落盘、显示并作为会话标题来源；modelInput 只进入本轮请求与投递事实。
 */
import { parseLearningAction, type LearningAction } from '../../shared/learning/command'
import { formatInterfaceStateNote, type InterfaceStateReport } from '../../shared/visualization/interfaceState'
import type { LearningSnapshotView } from '../../runtime/learning/progress/deriveLearningProgress'
import type { LearningChangeResult, LearningChangeSource } from '../../shared/learning/changes'
import type { RunSnapshot } from '../../shared/run/types'
import type { AgentTurnOutcome } from '../../runtime/agent/turn/turnOutcome'

export function resolveLearningDeliveryOutcome(
  status: AgentTurnOutcome['status'],
  run: Pick<RunSnapshot, 'status' | 'incompleteReason'> | null | undefined
): 'completed' | 'failed' | 'cancelled' | 'interrupted' {
  if (status === 'completed') return run?.status === 'completed' && !run.incompleteReason ? 'completed' : 'interrupted'
  return status === 'incomplete' ? 'interrupted' : status
}

export interface LearningDeliveryText {
  readonly displayText: string
  readonly modelInput: string
  readonly snapshotHash: string | null
}

/** 投递时需要查询的主进程上下文；由宿主注入，便于脱离 Electron 测试。 */
export interface LearningDeliveryPorts {
  /** 当前已发布大纲中主题的标题；取不到时返回 null。 */
  readonly loadTopicTitle: (nodeId: string) => Promise<string | null>
  /** 校验并读取一次持久化改动；来源不合法时返回失败原因。 */
  readonly loadChange: (source: LearningChangeSource) => Promise<LearningChangeResult>
  /** 读取当前应投递的学情；哈希不变时不附完整内容。 */
  readonly loadSnapshot: () => Promise<LearningSnapshotView | null>
  /** 首轮学习会话附带的轻量项目目录与已有大纲速览，减少盲搜；已有回复后返回 null。 */
  readonly loadInitialProjectMap?: () => Promise<string | null>
  /** 仅记录重复选择次数；诊断失败不影响学习投递。 */
  readonly recordTopicSelection?: (nodeId: string, commandId: string) => Promise<void>
}

const FALLBACK_TOPIC_DISPLAY = '开始学习新主题'

function withInterfaceNote(modelInput: string, report: InterfaceStateReport | undefined): string {
  return report ? `${modelInput}\n\n${formatInterfaceStateNote(report)}` : modelInput
}

type LearningDeliveryBase = Omit<LearningDeliveryText, 'snapshotHash'>

async function describeAction(
  action: LearningAction,
  ports: LearningDeliveryPorts,
  commandId: string
): Promise<LearningDeliveryBase> {
  switch (action.type) {
    case 'message':
      return { displayText: action.text, modelInput: withInterfaceNote(action.text, action.interfaceState) }
    case 'answer':
      return { displayText: action.text, modelInput: withInterfaceNote(`[学习回答]\n${action.text}`, action.interfaceState) }
    case 'select_node': {
      const title = (await ports.loadTopicTitle(action.nodeId).catch(() => null))?.trim()
      if (commandId) await ports.recordTopicSelection?.(action.nodeId, commandId).catch(() => undefined)
      return {
        displayText: title ? `开始学习「${title}」` : FALLBACK_TOPIC_DISPLAY,
        modelInput: [
          `[学习选点] 用户想学${title ? `「${title}」` : '一个新主题'}。`,
          '先读 learning_context 的主题内容和出处，先核对出处范围，确实不够再扩大搜索。',
          '【新课骨架】1. 定位：一句话说清这轮学什么、在整件事里的位置。2. 接旧知：从快照里已理解的一点接过去，没有就从用户原话接。3. 讲：按【讲解节奏】讲。4. 带走一句：结尾留一句最该记住、能原样讲给别人听的话。',
          '按快照里的档案深度控制密度；默认不展示代码位置，是否配图按【可视化讲解】判断。本轮不要主动出题。'
        ].join('\n')
      }
    }
    case 'hint':
      return {
        displayText: '给点提示',
        modelInput: '[学习提示] 用户想要提示。读 learning_context 里的当前问题，给一个能往前推一步的小提示；不说答案，不换题。'
      }
    case 'explain':
      return {
        displayText: '直接讲讲吧',
        modelInput: '[学习讲解] 用户想直接听讲解。读 learning_context 里的当前问题，把答案、运行过程和原因讲清楚；默认不展示代码位置，用户明确要求看实现时再展开；是否配图按【可视化讲解】判断；这次不算用户自己答出来的，讲完不要再出新题。'
      }
    case 'skip':
      return {
        displayText: '先跳过这题',
        modelInput: '[学习跳过] 用户跳过了当前问题。读 learning_context，用两三句收住这个机制，再建议下一步学什么。'
      }
    case 'resume':
      return {
        displayText: '再评估一次我的回答',
        modelInput: '[继续学习] 读 learning_context，完成还没提交的评估；没有待评估的回答就继续当前主题。'
      }
    case 'explain_change': {
      const source = action.source === 'nova_turn'
        ? { source: 'nova_turn' as const, devSessionId: action.devSessionId, devMessageId: action.devMessageId }
        : { source: 'git_commit' as const, sha: action.sha }
      const change = await ports.loadChange(source)
      if (!change.ok) throw new Error(change.message)
      const context = change.context
      const isOverview = context.summaryOnly === true
      const totalFiles = context.totalFileCount ?? context.files.length
      const runOutputsSection = context.runOutputs && context.runOutputs.length > 0
        ? [
            '开发阶段实测运行记录（只读历史结果；讲到实际数据流或运行效果时可结合关键片段说明，不要把测试清单当流水账复述）:',
            ...context.runOutputs.map(item =>
              `- 命令: ${item.command}${item.failed ? '（失败）' : ''}\n  输出摘录: ${item.output}`
            )
          ].join('\n')
        : ''
      return {
        displayText: `帮我搞懂「${context.title}」里的这次改动`,
        modelInput: isOverview
          ? [
              '[学习改动] 用户想搞懂一次较大规模的改动。',
              '【新课骨架】1. 定位：说清这次改动解决的核心问题与整体主线。2. 接旧知：从快照或用户原话接过去，说明原来哪里不够。3. 讲：先按模块分工讲清整体改动，再提示用户可以选择哪一块深入。4. 带走一句：留一句怎样确认它生效的话。',
              '下面提供的是按目录聚合的改动概览（未附完整原始 diff）。先理清整体结构，必要时只按需读取 1–3 个最核心的当前文件核对；按快照里的档案深度控制密度；不要把测试清单当流水账复述，讲运行效果时可引用已有运行输出的关键片段。默认不展示代码位置，用户追问实现或证据时再给最少必要的位置。',
              `改动原因（用户原始请求或提交说明）:\n${context.reason || '（无）'}`,
              `开发回复摘录（可能已过时）:\n${context.assistantExcerpt || '（无）'}`,
              `涉及文件总数: ${totalFiles} 个`,
              `改动目录概览:\n${context.diffText || '（无目录概览）'}`,
              runOutputsSection
            ].filter(Boolean).join('\n')
          : [
              '[学习改动] 用户想搞懂这次改动。',
              '【新课骨架】1. 定位：说清这次改动要弄懂什么，以及原来是什么行为。2. 接旧知：从快照或用户原话接过去，说清原来为什么不够。3. 讲：按【讲解节奏】讲改成了什么。4. 带走一句：留一句怎样确认它生效的话。',
              '先使用下面有界的请求与差异，再按需读当前代码核对；按快照里的档案深度控制密度；不要把测试清单当流水账复述，讲运行效果时可引用已有运行输出的关键片段。默认不展示代码位置，用户追问实现或证据时再给最少必要的位置。',
              `改动原因（用户原始请求或提交说明）:\n${context.reason || '（无）'}`,
              `开发回复摘录（可能已过时）:\n${context.assistantExcerpt || '（无）'}`,
              `改动文件:\n${context.files.length > 0 ? context.files.map(file => `- ${file}`).join('\n') : '（无）'}`,
              context.hasBeforeSnapshots
                ? '改动前后差异:'
                : '部分或全部改动前备份不可用。下面可能没有完整差异；可以读当前代码，但不要猜改动前的实现。',
              context.diffText || '（没有可展示的文本差异）',
              context.omittedFileCount > 0 || context.omittedLineCount > 0
                ? `差异已截断：还有 ${context.omittedFileCount} 个文件、${context.omittedLineCount} 行未展示。`
                : '',
              runOutputsSection
            ].filter(Boolean).join('\n')
      }
    }
    case 'dispute': {
      const reason = action.reason.trim()
      return {
        displayText: reason ? `我不同意这次判断：${reason}` : '我觉得我答对了，请再看看',
        modelInput: [
          `[学习复核] 用户不同意最新一次评估。理由：${reason || '未说明'}`,
          '读 learning_context 里的原回答、原评估和判据，先说明判断依据，再提交新的评估。'
        ].join('\n')
      }
    }
  }
}

async function withSnapshot(
  text: LearningDeliveryBase,
  ports: LearningDeliveryPorts
): Promise<LearningDeliveryText> {
  const [snapshot, projectMap] = await Promise.all([
    ports.loadSnapshot(),
    ports.loadInitialProjectMap ? ports.loadInitialProjectMap().catch(() => null) : Promise.resolve(null)
  ])
  const suffixParts: string[] = []
  if (projectMap?.trim()) suffixParts.push(projectMap.trim())
  if (snapshot?.shouldAttach) suffixParts.push(snapshot.text)
  if (suffixParts.length === 0) return { ...text, snapshotHash: null }
  return {
    ...text,
    modelInput: `${text.modelInput}\n\n${suffixParts.join('\n\n')}`,
    snapshotHash: snapshot?.shouldAttach ? snapshot.hash : null
  }
}

/** 解析 outbox payload；payload 由学习 worker 写入，格式不对时 fail closed。 */
export async function resolveLearningDelivery(
  payloadJson: string,
  ports: LearningDeliveryPorts,
  commandId = ''
): Promise<LearningDeliveryText> {
  let raw: unknown
  try {
    raw = JSON.parse(payloadJson)
  } catch {
    throw new Error('学习交付意图不是合法 JSON')
  }
  const payload = raw as { kind?: unknown; text?: unknown; action?: unknown }
  if (payload.kind === 'deliver_command') {
    return withSnapshot(await describeAction(parseLearningAction(payload.action), ports, commandId), ports)
  }
  if (payload.kind === 'deliver_answer' && typeof payload.text === 'string') {
    return withSnapshot({ displayText: payload.text, modelInput: `[学习回答]\n${payload.text}` }, ports)
  }
  throw new Error('学习交付意图无效')
}
