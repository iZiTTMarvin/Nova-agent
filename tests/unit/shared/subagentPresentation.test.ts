import { describe, expect, it } from 'vitest'
import {
  SUBAGENT_HUES,
  SUBAGENT_NICKNAME_LEXICON,
  SUBAGENT_NICKNAME_MAX_LENGTH,
  SubagentBatchDecodeError,
  batchItemToolCallIdPrefix,
  decodeBatchInput,
  describeLegacyNickname,
  normalizeSubagentTitle,
  pickSubagentNickname,
  resolveNicknameHue,
  type SubagentAssignedHue
} from '../../../src/shared/subagents'
import { SESSION_TITLE_MAX_LENGTH } from '../../../src/shared/session/title'
import { computeBatchItemDigest, deriveBatchItemToolCallId } from '../../../src/runtime/subagents/identity'
import { CURRENT_SESSION_SCHEMA_VERSION, migrateSessionData } from '../../../src/runtime/sessions/migrations'

const PINNED_LEXICON_HUES: ReadonlyArray<readonly [string, SubagentAssignedHue]> = [
  ['柠檬', 'blue'],
  ['草莓', 'sky'],
  ['橘子', 'teal'],
  ['葡萄', 'indigo'],
  ['西瓜', 'violet'],
  ['樱桃', 'fuchsia'],
  ['桃子', 'pink'],
  ['芒果', 'sand'],
  ['荔枝', 'slate'],
  ['梨子', 'blue'],
  ['蓝莓', 'sky'],
  ['柚子', 'teal'],
  ['杨梅', 'indigo'],
  ['石榴', 'violet'],
  ['枇杷', 'fuchsia'],
  ['香蕉', 'pink'],
  ['菠萝', 'sand'],
  ['椰子', 'slate'],
  ['水獭', 'blue'],
  ['河狸', 'sky'],
  ['松鼠', 'teal'],
  ['刺猬', 'indigo'],
  ['狐狸', 'violet'],
  ['企鹅', 'fuchsia'],
  ['海豹', 'pink'],
  ['考拉', 'sand'],
  ['羊驼', 'slate'],
  ['袋鼠', 'blue'],
  ['浣熊', 'sky'],
  ['海豚', 'teal'],
  ['兔子', 'indigo'],
  ['仓鼠', 'violet'],
  ['天鹅', 'fuchsia'],
  ['麋鹿', 'pink'],
  ['青蛙', 'sand'],
  ['燕子', 'slate']
]

function createValidSubagentSession(presentation?: unknown) {
  return {
    schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
    kind: 'subagent' as const,
    id: 'sess_child_pres',
    workspaceRoot: '/ws',
    mode: 'default' as const,
    permissionMode: 'request_approval' as const,
    codeIndexEnabled: false,
    messages: [],
    currentLeafId: null,
    createdAt: 1,
    updatedAt: 2,
    subagent: {
      lineage: {
        parentSessionId: 'sess_parent',
        parentRunId: 'run_parent',
        rootRunId: 'run_root',
        depth: 1,
        spawnKey: 'spawn_key',
        spawnRunId: 'run_child',
        origin: {
          kind: 'task_tool' as const,
          parentMessageId: 'msg_parent',
          parentToolCallId: 'tc_parent'
        }
      },
      profile: {
        profileId: 'explore',
        name: 'Explore',
        description: 'Read-only review',
        systemPrompt: 'Read only.',
        toolNames: ['read', 'grep'],
        permissionCeiling: 'read_only' as const,
        maxToolRounds: 20,
        configHash: 'cfg_hash'
      },
      ...(presentation !== undefined ? { presentation } : {})
    }
  }
}

describe('subagent nickname lexicon & hue resolution', () => {
  it('pins all 36 unique names and their exact hue mapping in order', () => {
    expect(SUBAGENT_HUES).toEqual([
      'blue',
      'sky',
      'teal',
      'indigo',
      'violet',
      'fuchsia',
      'pink',
      'sand',
      'slate'
    ])
    expect(SUBAGENT_NICKNAME_LEXICON).toHaveLength(36)
    expect(new Set(SUBAGENT_NICKNAME_LEXICON).size).toBe(36)

    for (const name of SUBAGENT_NICKNAME_LEXICON) {
      expect(Array.from(name)).toHaveLength(2)
      expect(name).not.toContain('会话')
    }

    expect(SUBAGENT_NICKNAME_LEXICON).toEqual(PINNED_LEXICON_HUES.map(([name]) => name))
    for (const [name, expectedHue] of PINNED_LEXICON_HUES) {
      expect(resolveNicknameHue(name)).toBe(expectedHue)
    }
  })

  it('resolves positive-integer suffixed nicknames to their base hue and rejects invalid suffixes', () => {
    expect(resolveNicknameHue('柠檬1')).toBe('blue')
    expect(resolveNicknameHue('柠檬12')).toBe('blue')
    expect(resolveNicknameHue('燕子3')).toBe('slate')

    expect(resolveNicknameHue('柠檬0')).toBe('neutral')
    expect(resolveNicknameHue('柠檬01')).toBe('neutral')
    expect(resolveNicknameHue('柠檬-1')).toBe('neutral')
    expect(resolveNicknameHue('柠檬1a')).toBe('neutral')
    expect(resolveNicknameHue('柠檬 1')).toBe('neutral')
    expect(resolveNicknameHue('Explore 1')).toBe('neutral')
    expect(resolveNicknameHue('')).toBe('neutral')
    expect(resolveNicknameHue('未知')).toBe('neutral')
  })

  it('formats legacy fallback nicknames as profileName plus ordinal', () => {
    expect(describeLegacyNickname('Explore', 1)).toBe('Explore 1')
    expect(describeLegacyNickname('代码审查', 2)).toBe('代码审查 2')
  })
})

describe('pickSubagentNickname', () => {
  it('is deterministic with an injected random source and skips used names', () => {
    expect(pickSubagentNickname({ used: new Set(), random: () => 0 })).toBe('柠檬')
    expect(pickSubagentNickname({ used: new Set(['柠檬']), random: () => 0 })).toBe('草莓')
    expect(pickSubagentNickname({ used: ['柠檬', '草莓'], random: () => 0 })).toBe('橘子')
    expect(pickSubagentNickname({ used: new Set(), random: () => 0.999999 })).toBe('燕子')
  })

  it('avoids hues from up to the last 4 recent nicknames when alternatives exist', () => {
    // 最近 4 项覆盖 blue(柠檬)、sky(草莓)、teal(橘子)、indigo(葡萄)
    const picked = pickSubagentNickname({
      used: new Set(['柠檬', '草莓', '橘子', '葡萄']),
      recent: ['柠檬', '草莓', '橘子', '葡萄'],
      random: () => 0
    })
    // 西瓜是首个不在前 4 色相内的候选（violet）
    expect(picked).toBe('西瓜')
    expect(resolveNicknameHue(picked)).toBe('violet')

    // 超过 4 项时只看末尾 4 项：较早的 blue(柠檬) 已滑出窗口，梨子(blue) 恢复优先资格
    const afterWindow = pickSubagentNickname({
      used: new Set(['柠檬', '草莓', '橘子', '葡萄', '西瓜']),
      recent: ['柠檬', '草莓', '橘子', '葡萄', '西瓜'],
      random: () => 0
    })
    expect(afterWindow).toBe('樱桃')

    const blueAvailableAgain = pickSubagentNickname({
      used: new Set(SUBAGENT_NICKNAME_LEXICON.filter((n) => n !== '梨子' && n !== '草莓')),
      recent: ['柠檬', '橘子', '葡萄', '西瓜', '草莓'],
      random: () => 0
    })
    expect(blueAvailableAgain).toBe('梨子')
  })

  it('falls back to all unused candidates when every remaining candidate hue is in recent', () => {
    const remaining = new Set(['梨子', '蓝莓'])
    const used = new Set(SUBAGENT_NICKNAME_LEXICON.filter((n) => !remaining.has(n)))
    // 剩余候选仅 blue(梨子) 和 sky(蓝莓)，且都在 recent 色相中
    expect(
      pickSubagentNickname({
        used,
        recent: ['柠檬', '草莓'],
        random: () => 0
      })
    ).toBe('梨子')
    expect(
      pickSubagentNickname({
        used,
        recent: ['柠檬', '草莓'],
        random: () => 0.9
      })
    ).toBe('蓝莓')
  })

  it('picks the smallest unused positive integer suffix when the lexicon is exhausted', () => {
    const allBase = new Set<string>(SUBAGENT_NICKNAME_LEXICON)
    expect(pickSubagentNickname({ used: allBase, random: () => 0 })).toBe('柠檬1')

    const withOne = new Set<string>([...SUBAGENT_NICKNAME_LEXICON, '柠檬1'])
    expect(pickSubagentNickname({ used: withOne, random: () => 0 })).toBe('柠檬2')

    const withGap = new Set<string>([...SUBAGENT_NICKNAME_LEXICON, '柠檬1', '柠檬3'])
    expect(pickSubagentNickname({ used: withGap, random: () => 0 })).toBe('柠檬2')
    expect(resolveNicknameHue('柠檬2')).toBe(resolveNicknameHue('柠檬'))
  })

  it('clamps out-of-range random outputs safely', () => {
    expect(pickSubagentNickname({ used: new Set(), random: () => -1 })).toBe('柠檬')
    expect(pickSubagentNickname({ used: new Set(), random: () => Number.NaN })).toBe('柠檬')
    expect(pickSubagentNickname({ used: new Set(), random: () => 1 })).toBe('燕子')
  })
})

describe('normalizeSubagentTitle', () => {
  it('folds consecutive whitespace and newlines and clamps to 30 Unicode code points', () => {
    expect(normalizeSubagentTitle('  梳理\n\t 后端  基础设施  ', 'ignored task')).toBe(
      '梳理 后端 基础设施'
    )

    const longEmoji = '😀'.repeat(35)
    const clampedEmoji = normalizeSubagentTitle(longEmoji, 'ignored task')
    expect(Array.from(clampedEmoji)).toHaveLength(SESSION_TITLE_MAX_LENGTH)
    expect(clampedEmoji).toBe('😀'.repeat(30))
    expect(clampedEmoji.length).toBe(60)

    // 29 个 ASCII + 代理对字符，确保第 30 个码点完整保留而非被按 UTF-16 切半
    const mixedBoundary = `${'a'.repeat(29)}😀😀`
    const clampedMixed = normalizeSubagentTitle(mixedBoundary, 'ignored task')
    expect(Array.from(clampedMixed)).toHaveLength(SESSION_TITLE_MAX_LENGTH)
    expect(clampedMixed).toBe(`${'a'.repeat(29)}😀`)
    expect(clampedMixed.length).toBe(31)

    // 截断恰好落在空白位置时去掉末尾残留空格
    const boundaryWithSpace = `${'a'.repeat(29)} bbb`
    expect(normalizeSubagentTitle(boundaryWithSpace, 'ignored')).toBe('a'.repeat(29))
  })

  it('falls back to the first non-empty line of task when raw is missing or blank', () => {
    const task = '\n   \r\n   排查   超时\t重试逻辑  \n第二行不应出现'
    expect(normalizeSubagentTitle(undefined, task)).toBe('排查 超时 重试逻辑')
    expect(normalizeSubagentTitle('   \n\t ', task)).toBe('排查 超时 重试逻辑')
    expect(normalizeSubagentTitle(42, task)).toBe('排查 超时 重试逻辑')

    const longTask = `${'🚀'.repeat(32)}\nsecond line`
    const fallback = normalizeSubagentTitle('', longTask)
    expect(Array.from(fallback)).toHaveLength(SESSION_TITLE_MAX_LENGTH)
    expect(fallback).toBe('🚀'.repeat(30))

    // 极端兜底仍保证非空
    const blankFallback = normalizeSubagentTitle(undefined, '   \n\t  ')
    expect(blankFallback.trim().length).toBeGreaterThan(0)
  })
})

describe('batch subagent description decoding, digest invariance, and prefix helper', () => {
  it('decodes optional description, trims valid text, preserves overlong strings, and rejects non-strings', () => {
    const decoded = decodeBatchInput({
      items: [
        { itemId: 'a', profileId: 'explore', task: 'check a', description: '  梳理后端  ' },
        { itemId: 'b', profileId: 'review', task: 'check b' },
        { itemId: 'c', profileId: 'explore', task: 'check c', description: '   ' },
        { itemId: 'd', profileId: 'review', task: 'check d', description: '超长标题'.repeat(20) }
      ]
    })

    expect(decoded.items[0].description).toBe('梳理后端')
    expect(decoded.items[1]).not.toHaveProperty('description')
    expect(decoded.items[2]).not.toHaveProperty('description')
    expect(decoded.items[3].description).toBe('超长标题'.repeat(20))

    for (const invalidDescription of [123, null, {}, ['bad'], true]) {
      expect(() =>
        decodeBatchInput({
          items: [
            { itemId: 'a', profileId: 'explore', task: 'check a', description: invalidDescription },
            { itemId: 'b', profileId: 'review', task: 'check b' }
          ]
        })
      ).toThrow(SubagentBatchDecodeError)
    }
  })

  it('keeps computeBatchItemDigest invariant when description is added or changed', () => {
    const withoutDesc = decodeBatchInput({
      items: [
        { itemId: 'a', profileId: 'explore', task: 'inspect backend' },
        { itemId: 'b', profileId: 'review', task: 'inspect frontend' }
      ]
    })
    const withDesc = decodeBatchInput({
      items: [
        { itemId: 'a', profileId: 'explore', task: 'inspect backend', description: '看后端' },
        { itemId: 'b', profileId: 'review', task: 'inspect frontend', description: '看前端' }
      ]
    })
    const withDifferentDesc = decodeBatchInput({
      items: [
        { itemId: 'a', profileId: 'explore', task: 'inspect backend', description: '换个标题' },
        { itemId: 'b', profileId: 'review', task: 'inspect frontend', description: '另一个标题' }
      ]
    })

    const baseline = computeBatchItemDigest(withoutDesc.items)
    expect(computeBatchItemDigest(withDesc.items)).toBe(baseline)
    expect(computeBatchItemDigest(withDifferentDesc.items)).toBe(baseline)
  })

  it('exports the shared batch item toolCallId prefix matching runtime derivation', () => {
    const prefix = batchItemToolCallIdPrefix('tc_batch_1')
    expect(prefix).toBe('tc_batch_1:batch:')
    const derived = deriveBatchItemToolCallId('tc_batch_1', 'deadbeef', 'item-1')
    expect(derived.startsWith(prefix)).toBe(true)
  })
})

describe('session migration validation for subagent presentation', () => {
  it('accepts legacy subagent metadata without presentation and valid presentation up to code-point limits', () => {
    const legacy = createValidSubagentSession()
    expect(migrateSessionData(legacy)).toEqual(legacy)

    const standard = createValidSubagentSession({ nickname: '柠檬', title: '梳理后端基础设施' })
    expect(migrateSessionData(standard)).toEqual(standard)

    const atLimit = createValidSubagentSession({
      nickname: '🍋'.repeat(SUBAGENT_NICKNAME_MAX_LENGTH),
      title: '🚀'.repeat(SESSION_TITLE_MAX_LENGTH)
    })
    expect(migrateSessionData(atLimit)).toEqual(atLimit)
  })

  it('rejects malformed or out-of-range presentation values', () => {
    const invalidCases: unknown[] = [
      null,
      '柠檬',
      [],
      {},
      { nickname: '', title: '有效标题' },
      { nickname: '   ', title: '有效标题' },
      { nickname: '柠檬', title: '' },
      { nickname: '柠檬', title: '   ' },
      { nickname: 123, title: '有效标题' },
      { nickname: '柠檬', title: 456 },
      { nickname: 'a'.repeat(SUBAGENT_NICKNAME_MAX_LENGTH + 1), title: '有效标题' },
      { nickname: '🍋'.repeat(SUBAGENT_NICKNAME_MAX_LENGTH + 1), title: '有效标题' },
      { nickname: '柠檬', title: '字'.repeat(SESSION_TITLE_MAX_LENGTH + 1) },
      { nickname: '柠檬', title: '🚀'.repeat(SESSION_TITLE_MAX_LENGTH + 1) }
    ]

    for (const invalid of invalidCases) {
      expect(() => migrateSessionData(createValidSubagentSession(invalid))).toThrow(
        /合法的 subagent metadata/
      )
    }
  })
})
