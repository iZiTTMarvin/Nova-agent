/**
 * 子代理展示身份（名字、色相、短标题）的纯规则。
 * 词表顺序即色相契约：第 i 项对应 SUBAGENT_HUES[i % 9]，增删或重排须同步更新色相契约测试。
 */
import { SESSION_TITLE_MAX_LENGTH, clampSessionTitle } from '../session/title'

/** 持久化子代理名字允许的最大 Unicode 码点数。 */
export const SUBAGENT_NICKNAME_MAX_LENGTH = 8

/** 分配名字时避开近期色相的窗口大小。 */
export const SUBAGENT_RECENT_HUE_WINDOW = 4

const SUBAGENT_UNTITLED_FALLBACK = '未命名子任务'

/** 名字胶囊固定色相表，顺序与词表索引取模绑定。 */
export const SUBAGENT_HUES = [
  'blue',
  'sky',
  'teal',
  'indigo',
  'violet',
  'fuchsia',
  'pink',
  'sand',
  'slate'
] as const

export type SubagentAssignedHue = (typeof SUBAGENT_HUES)[number]
export type SubagentNicknameHue = SubagentAssignedHue | 'neutral'

/** 固定 36 词子代理名字池（18 水果 + 18 动物），顺序即色相契约。 */
export const SUBAGENT_NICKNAME_LEXICON = [
  '柠檬',
  '草莓',
  '橘子',
  '葡萄',
  '西瓜',
  '樱桃',
  '桃子',
  '芒果',
  '荔枝',
  '梨子',
  '蓝莓',
  '柚子',
  '杨梅',
  '石榴',
  '枇杷',
  '香蕉',
  '菠萝',
  '椰子',
  '水獭',
  '河狸',
  '松鼠',
  '刺猬',
  '狐狸',
  '企鹅',
  '海豹',
  '考拉',
  '羊驼',
  '袋鼠',
  '浣熊',
  '海豚',
  '兔子',
  '仓鼠',
  '天鹅',
  '麋鹿',
  '青蛙',
  '燕子'
] as const

export type SubagentLexiconNickname = (typeof SUBAGENT_NICKNAME_LEXICON)[number]

const LEXICON_HUE_BY_NAME: ReadonlyMap<string, SubagentAssignedHue> = new Map(
  SUBAGENT_NICKNAME_LEXICON.map((name, index) => [
    name,
    SUBAGENT_HUES[index % SUBAGENT_HUES.length]
  ])
)

/** 仅匹配正整数后缀（排除 0 或前导零，如「柠檬0」「柠檬01」）。 */
const SUFFIXED_NICKNAME_PATTERN = /^([^\d]+)([1-9]\d*)$/

export interface PickSubagentNicknameOptions {
  /** 同根会话树内已占用的名字集合。 */
  readonly used: ReadonlySet<string> | Iterable<string>
  /** 按分配顺序排列的近期名字（末尾最新）；最多取末尾 4 项的色相做避重。 */
  readonly recent?: readonly string[]
  /** 返回 [0, 1) 的随机源，默认 Math.random。 */
  readonly random?: () => number
}

/** 按词表顺序解析名字对应的色相；带正整数后缀时沿用原名色相，未知或兜底名返回 neutral。 */
export function resolveNicknameHue(nickname: string): SubagentNicknameHue {
  const direct = LEXICON_HUE_BY_NAME.get(nickname)
  if (direct !== undefined) return direct
  const match = SUFFIXED_NICKNAME_PATTERN.exec(nickname)
  if (!match) return 'neutral'
  return LEXICON_HUE_BY_NAME.get(match[1]) ?? 'neutral'
}

/**
 * 从词表挑选一个未占用的名字：
 * 词表未用尽时优先避开最近至多 4 个名字的色相；用尽后从词表随机取基底并附加最小未用正整数后缀。
 */
export function pickSubagentNickname(options: PickSubagentNicknameOptions): string {
  const usedSet: ReadonlySet<string> =
    options.used instanceof Set ? options.used : new Set(options.used)
  const random = options.random ?? Math.random

  const candidates = SUBAGENT_NICKNAME_LEXICON.filter((name) => !usedSet.has(name))
  if (candidates.length > 0) {
    const recentHues = collectRecentHues(options.recent)
    const preferred =
      recentHues.size > 0
        ? candidates.filter((name) => {
            const hue = LEXICON_HUE_BY_NAME.get(name)
            return hue === undefined || !recentHues.has(hue)
          })
        : candidates
    const pool = preferred.length > 0 ? preferred : candidates
    return pool[pickRandomIndex(pool.length, random)]
  }

  const base = SUBAGENT_NICKNAME_LEXICON[pickRandomIndex(SUBAGENT_NICKNAME_LEXICON.length, random)]
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `${base}${suffix}`
    if (!usedSet.has(candidate)) return candidate
  }
}

/**
 * 归一化子代理短标题：折叠连续空白与换行为单空格，并按 Unicode 码点截断到会话标题上限。
 * raw 缺省或为空白时回退到 task 的首个非空行，始终返回非空字符串。
 */
export function normalizeSubagentTitle(raw: unknown, task: string): string {
  if (typeof raw === 'string') {
    const normalized = foldAndClampTitle(raw)
    if (normalized.length > 0) return normalized
  }
  const firstNonEmptyLine = task
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (firstNonEmptyLine !== undefined) {
    const normalized = foldAndClampTitle(firstNonEmptyLine)
    if (normalized.length > 0) return normalized
  }
  return SUBAGENT_UNTITLED_FALLBACK
}

/** 历史子会话缺少冻结展示身份时的兜底称呼。 */
export function describeLegacyNickname(profileName: string, ordinal: number): string {
  return `${profileName} ${ordinal}`
}

function collectRecentHues(recent: readonly string[] | undefined): Set<SubagentAssignedHue> {
  const hues = new Set<SubagentAssignedHue>()
  if (!recent || recent.length === 0) return hues
  const window = recent.slice(-SUBAGENT_RECENT_HUE_WINDOW)
  for (const name of window) {
    const hue = resolveNicknameHue(name)
    if (hue !== 'neutral') {
      hues.add(hue)
    }
  }
  return hues
}

function pickRandomIndex(length: number, random: () => number): number {
  const raw = random()
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return Math.min(length - 1, Math.floor(raw * length))
}

function foldAndClampTitle(text: string): string {
  const collapsed = text.trim().replace(/\s+/g, ' ')
  if (!collapsed) return ''
  return clampSessionTitle(collapsed, SESSION_TITLE_MAX_LENGTH).trimEnd()
}
