import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, writeFileSync, readFileSync, rmSync, statSync, utimesSync, readdirSync, constants, existsSync } from 'fs'
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile, stat as fsStat } from 'fs/promises'
import { join } from 'path'
import {
  editTool,
  createEditTool,
  createReadState,
  writeEditedFile,
  type EditOperations,
  type ReadForEditResult
} from '../../../../src/runtime/tools/editTool'
import { atomicWriteFile } from '../../../../src/runtime/storage/atomicFile'
import { CheckpointManager } from '../../../../src/runtime/checkpoints/CheckpointManager'
import { getFilesDir, readManifest } from '../../../../src/runtime/checkpoints/manifest'
import { WORKSPACE_CONFLICT_PREFIX } from '../../../../src/runtime/workspace'
import { readTool } from '../../../../src/runtime/tools/readTool'
import { writeTool } from '../../../../src/runtime/tools/writeTool'
import { encodeFile } from '../../../../src/runtime/tools/editDiff'
import type { ToolContext } from '../../../../src/runtime/tools/types'
import {
  clearSessionPathGrants,
  replaceSkillPathGrants
} from '../../../../src/runtime/permissions/pathAccess'

const TMP = join(process.cwd(), '.test-workspace-edit')

function readResult(original: string): ReadForEditResult {
  return {
    originalBuffer: Buffer.from(original),
    encoding: 'utf-8',
    bom: '',
    lineEnding: 'LF',
    normalized: original
  }
}

/**
 * 测试用 readState：单文件作用域，beforeEach 中重建。
 * 同一个 it 内多次 createContext 共享同一份 readState，使得
 * 「先 read 后 edit」的链路能在测试里跑通（与生产环境同一 AgentLoop 实例
 * 跨工具调用共享 readState 的行为对齐）。
 */
let testReadState = createReadState()

function createContext(overrides?: Partial<ToolContext>): ToolContext {
  return { workingDir: TMP, readState: testReadState, ...overrides }
}

describe('editTool 集成测试', () => {
  beforeEach(() => {
    mkdirSync(TMP, { recursive: true })
    testReadState = createReadState()
  })

  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true })
  })

  it('预览后隐藏位置须先读取目标范围才能编辑', async () => {
    const lines = Array.from({ length: 170 }, (_, i) => `line ${i}: ${'x'.repeat(90)}`)
    lines[130] = 'line 130: hidden-target=before'
    const path = join(TMP, 'handbook.md')
    writeFileSync(path, lines.join('\n'))
    const preview = await readTool.execute({ path: 'handbook.md' }, createContext())
    expect(preview.output).toContain('[read mode: preview]')

    const edit = { filePath: 'handbook.md', edits: [{ oldText: 'hidden-target=before', newText: 'hidden-target=after' }] }
    const denied = await editTool.execute(edit, createContext())
    expect(denied.success).toBe(false)
    expect(denied.error).toContain('目标行')
    expect(readFileSync(path, 'utf8')).toContain('hidden-target=before')

    const range = await readTool.execute({ path: 'handbook.md', offset: 125, limit: 10 }, createContext())
    expect(range.success).toBe(true)
    expect(range.output).toContain('hidden-target=before')
    const applied = await editTool.execute(edit, createContext())
    expect(applied.success).toBe(true)
    expect(readFileSync(path, 'utf8')).toContain('hidden-target=after')
  })

  it('基本单点替换（新格式 edits[]）', async () => {
    writeFileSync(join(TMP, 'a.ts'), 'const x = 1\nconst y = 2\n')
    await readTool.execute({ path: 'a.ts' }, createContext())

    const result = await editTool.execute(
      { filePath: 'a.ts', edits: [{ oldText: 'const x = 1', newText: 'const x = 10' }] },
      createContext()
    )
    expect(result.success).toBe(true)
    expect(readFileSync(join(TMP, 'a.ts'), 'utf-8')).toContain('const x = 10')
  })

  it('多点替换同时生效', async () => {
    writeFileSync(join(TMP, 'b.ts'), 'aaa\nbbb\nccc\n')
    await readTool.execute({ path: 'b.ts' }, createContext())

    const result = await editTool.execute(
      {
        filePath: 'b.ts',
        edits: [
          { oldText: 'aaa', newText: 'AAA' },
          { oldText: 'ccc', newText: 'CCC' },
        ],
      },
      createContext()
    )
    expect(result.success).toBe(true)
    const content = readFileSync(join(TMP, 'b.ts'), 'utf-8')
    expect(content).toContain('AAA')
    expect(content).toContain('CCC')
    expect(content).toContain('bbb')
  })

  it('旧格式 { path, old, new } 向后兼容', async () => {
    writeFileSync(join(TMP, 'c.ts'), 'hello world\n')
    await readTool.execute({ path: 'c.ts' }, createContext())

    const result = await editTool.execute(
      { path: 'c.ts', old: 'hello', new: 'goodbye' },
      createContext()
    )
    expect(result.success).toBe(true)
    expect(readFileSync(join(TMP, 'c.ts'), 'utf-8')).toContain('goodbye world')
  })

  it('未读文件被拒绝', async () => {
    writeFileSync(join(TMP, 'd.ts'), 'content\n')

    const result = await editTool.execute(
      { filePath: 'd.ts', edits: [{ oldText: 'content', newText: 'new' }] },
      createContext()
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain('not been read')
  })

  it('oldText 未找到时返回错误', async () => {
    writeFileSync(join(TMP, 'e.ts'), 'real content\n')
    await readTool.execute({ path: 'e.ts' }, createContext())

    const result = await editTool.execute(
      { filePath: 'e.ts', edits: [{ oldText: 'not here', newText: 'x' }] },
      createContext()
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain('not found')
  })

  it('oldText 出现多次时返回错误', async () => {
    writeFileSync(join(TMP, 'f.ts'), 'dup\ndup\nother\n')
    await readTool.execute({ path: 'f.ts' }, createContext())

    const result = await editTool.execute(
      { filePath: 'f.ts', edits: [{ oldText: 'dup', newText: 'x' }] },
      createContext()
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain('appears 2 times')
  })

  it('路径越界被拒绝', async () => {
    const result = await editTool.execute(
      { filePath: '../../etc/passwd', edits: [{ oldText: 'a', newText: 'b' }] },
      createContext()
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain('越界')
  })

  it('CRLF 文件编辑后保持 CRLF', async () => {
    writeFileSync(join(TMP, 'crlf.ts'), 'line1\r\nline2\r\nline3\r\n')
    await readTool.execute({ path: 'crlf.ts' }, createContext())

    const result = await editTool.execute(
      { filePath: 'crlf.ts', edits: [{ oldText: 'line2', newText: 'LINE2' }] },
      createContext()
    )
    expect(result.success).toBe(true)
    const content = readFileSync(join(TMP, 'crlf.ts'))
    expect(content.toString()).toContain('\r\n')
    expect(content.toString()).toContain('LINE2')
  })

  it('AbortSignal 中断编辑', async () => {
    writeFileSync(join(TMP, 'abort.ts'), 'content\n')
    await readTool.execute({ path: 'abort.ts' }, createContext())

    const controller = new AbortController()
    controller.abort()

    const result = await editTool.execute(
      { filePath: 'abort.ts', edits: [{ oldText: 'content', newText: 'new' }] },
      createContext({ abortSignal: controller.signal })
    )
    expect(result.success).toBe(false)
    // 生产文案为中文「edit已取消」（assertSideEffectAllowed），不强制英文 aborted
    expect(result.error).toContain('取消')
  })

  it('edits 为 JSON 字符串时自动解析', async () => {
    writeFileSync(join(TMP, 'json.ts'), 'foo bar\n')
    await readTool.execute({ path: 'json.ts' }, createContext())

    const result = await editTool.execute(
      {
        filePath: 'json.ts',
        edits: JSON.stringify([{ oldText: 'foo', newText: 'baz' }]),
      },
      createContext()
    )
    expect(result.success).toBe(true)
    expect(readFileSync(join(TMP, 'json.ts'), 'utf-8')).toContain('baz bar')
  })

  it('弯引号容错只用于定位，newText 逐字写入', async () => {
    writeFileSync(join(TMP, 'quote.ts'), 'const s = \u201Chello\u201D\n')
    await readTool.execute({ path: 'quote.ts' }, createContext())

    const result = await editTool.execute(
      {
        filePath: 'quote.ts',
        edits: [{ oldText: 'const s = "hello"', newText: 'const s = "world"' }],
      },
      createContext()
    )
    expect(result.success).toBe(true)
    const content = readFileSync(join(TMP, 'quote.ts'), 'utf-8')
    expect(content).toBe('const s = "world"\n')
  })

  it('所有 oldText 匹配原始文件（非增量）', async () => {
    writeFileSync(join(TMP, 'noninc.ts'), 'aaa\nbbb\nccc\n')
    await readTool.execute({ path: 'noninc.ts' }, createContext())

    const result = await editTool.execute(
      {
        filePath: 'noninc.ts',
        edits: [
          { oldText: 'aaa', newText: 'AAA' },
          { oldText: 'bbb', newText: 'BBB' },
        ],
      },
      createContext()
    )
    expect(result.success).toBe(true)
    const content = readFileSync(join(TMP, 'noninc.ts'), 'utf-8')
    expect(content).toBe('AAA\nBBB\nccc\n')
  })

  it('UTF-16LE 文件编辑后保持 UTF-16LE 编码', async () => {
    const utf16Buf = encodeFile('hello world\n', 'utf-16le')
    writeFileSync(join(TMP, 'utf16.txt'), utf16Buf)
    await readTool.execute({ path: 'utf16.txt' }, createContext())

    const result = await editTool.execute(
      { filePath: 'utf16.txt', edits: [{ oldText: 'hello', newText: 'goodbye' }] },
      createContext()
    )
    expect(result.success).toBe(true)

    const afterBuf = readFileSync(join(TMP, 'utf16.txt'))
    expect(afterBuf[0]).toBe(0xFF)
    expect(afterBuf[1]).toBe(0xFE)
    const text = afterBuf.subarray(2).toString('utf16le')
    expect(text).toContain('goodbye world')
  })

  it('UTF-8 BOM 文件编辑后不产生双 BOM', async () => {
    const bomBuf = encodeFile('hello world\n', 'utf-8-bom')
    writeFileSync(join(TMP, 'bom.txt'), bomBuf)
    await readTool.execute({ path: 'bom.txt' }, createContext())

    const result = await editTool.execute(
      { filePath: 'bom.txt', edits: [{ oldText: 'hello', newText: 'goodbye' }] },
      createContext()
    )
    expect(result.success).toBe(true)

    const afterBuf = readFileSync(join(TMP, 'bom.txt'))
    expect(afterBuf[0]).toBe(0xEF)
    expect(afterBuf[1]).toBe(0xBB)
    expect(afterBuf[2]).toBe(0xBF)
    expect(afterBuf[3]).not.toBe(0xEF)
    const text = afterBuf.subarray(3).toString('utf-8')
    expect(text).toContain('goodbye world')
  })

  it('GBK 文件编辑后保持 GBK 编码', async () => {
    const iconv = require('iconv-lite')
    const gbkBuf = encodeFile('hello 世界\n', 'gbk')
    writeFileSync(join(TMP, 'gbk.txt'), gbkBuf)
    await readTool.execute({ path: 'gbk.txt' }, createContext())

    const result = await editTool.execute(
      { filePath: 'gbk.txt', edits: [{ oldText: 'hello', newText: '你好' }] },
      createContext()
    )
    expect(result.success).toBe(true)

    const afterBuf = readFileSync(join(TMP, 'gbk.txt'))
    const decoded = iconv.decode(afterBuf, 'gbk')
    expect(decoded).toContain('你好')
    expect(decoded).toContain('世界')
  })

  it('同文件并发编辑串行化（不丢失更新）', async () => {
    writeFileSync(join(TMP, 'concurrent.ts'), 'section_a\nsection_b\nsection_c\n')
    await readTool.execute({ path: 'concurrent.ts' }, createContext())
    const ctx = createContext()

    const p1 = editTool.execute(
      { filePath: 'concurrent.ts', edits: [{ oldText: 'section_a', newText: 'SECTION_A' }] },
      ctx
    )
    const p2 = editTool.execute(
      { filePath: 'concurrent.ts', edits: [{ oldText: 'section_b', newText: 'SECTION_B' }] },
      ctx
    )

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.success).toBe(true)
    expect(r2.success).toBe(true)

    const content = readFileSync(join(TMP, 'concurrent.ts'), 'utf-8')
    expect(content).toContain('SECTION_A')
    expect(content).toContain('SECTION_B')
    expect(content).toContain('section_c')
  })

  it('编辑后 ReadState 自动刷新，连续编辑无需重新读取', async () => {
    writeFileSync(join(TMP, 'refresh.ts'), 'aaa\nbbb\nccc\n')
    await readTool.execute({ path: 'refresh.ts' }, createContext())
    const ctx = createContext()

    const r1 = await editTool.execute(
      { filePath: 'refresh.ts', edits: [{ oldText: 'aaa', newText: 'AAA' }] },
      ctx
    )
    expect(r1.success).toBe(true)

    const r2 = await editTool.execute(
      { filePath: 'refresh.ts', edits: [{ oldText: 'bbb', newText: 'BBB' }] },
      ctx
    )
    expect(r2.success).toBe(true)

    const content = readFileSync(join(TMP, 'refresh.ts'), 'utf-8')
    expect(content).toBe('AAA\nBBB\nccc\n')
  })

  it('外部修改后编辑被拒绝（结构化 WORKSPACE_CONFLICT 结果）', async () => {
    writeFileSync(join(TMP, 'external.ts'), 'original\n')
    await readTool.execute({ path: 'external.ts' }, createContext())

    writeFileSync(join(TMP, 'external.ts'), 'modified externally\n')
    const future = new Date(Date.now() + 10000)
    utimesSync(join(TMP, 'external.ts'), future, future)

    const result = await editTool.execute(
      { filePath: 'external.ts', edits: [{ oldText: 'original', newText: 'new' }] },
      createContext()
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain('modified externally')
    // 外部修改升级为结构化冲突结果，output 带 WORKSPACE_CONFLICT 前缀供 agent 重规划
    expect(result.output.startsWith('WORKSPACE_CONFLICT')).toBe(true)
  })

  it('mtime 变化但内容未变时允许编辑（云同步假阳性）', async () => {
    writeFileSync(join(TMP, 'cloudsync.ts'), 'same content\n')
    await readTool.execute({ path: 'cloudsync.ts' }, createContext())

    const future = new Date(Date.now() + 10000)
    utimesSync(join(TMP, 'cloudsync.ts'), future, future)

    const result = await editTool.execute(
      { filePath: 'cloudsync.ts', edits: [{ oldText: 'same content', newText: 'new content' }] },
      createContext()
    )
    expect(result.success).toBe(true)
  })

  // ── 回归：readState 键规范化 + write 回种（Windows 路径大小写死循环根因） ──

  it.runIf(process.platform === 'win32')(
    'Windows: read 与 edit 路径大小写不一致时仍视为已读（readState 键大小写无关）',
    async () => {
      // 模拟 read 用一种大小写、edit 用另一种大小写的真实场景：
      // Windows 文件系统大小写不敏感，但若 readState 键大小写敏感，会误判"未读取"
      // 并触发模型 read→edit→失败→read 的死循环。
      writeFileSync(join(TMP, 'CaseTest.ts'), 'const a = 1\n')
      await readTool.execute({ path: 'CaseTest.ts' }, createContext())

      // 用全小写文件名再 edit（指向同一物理文件）
      const result = await editTool.execute(
        { filePath: 'casetest.ts', edits: [{ oldText: 'const a = 1', newText: 'const a = 2' }] },
        createContext()
      )
      expect(result.success).toBe(true)
      expect(readFileSync(join(TMP, 'CaseTest.ts'), 'utf-8')).toContain('const a = 2')
    }
  )

  // ── 回归：readState 实例隔离 ──────────────────────────────

  it('两个独立 readState 互不污染（A 读不影响 B 的 edit 校验）', async () => {
    writeFileSync(join(TMP, 'iso_a.txt'), 'content A\n')
    writeFileSync(join(TMP, 'iso_b.txt'), 'content B\n')

    // A readState：读 iso_a.txt
    const readStateA = createReadState()
    await readTool.execute(
      { path: 'iso_a.txt' },
      { workingDir: TMP, readState: readStateA }
    )
    // B readState：空，从未读
    const readStateB = createReadState()

    // 用 A 的 readState edit iso_a.txt → 应该成功
    const okResult = await editTool.execute(
      {
        filePath: 'iso_a.txt',
        edits: [{ oldText: 'content A', newText: 'A was edited' }]
      },
      { workingDir: TMP, readState: readStateA }
    )
    expect(okResult.success).toBe(true)

    // 用 B 的 readState edit iso_b.txt → 应该失败 "File has not been read"
    const failResult = await editTool.execute(
      {
        filePath: 'iso_b.txt',
        edits: [{ oldText: 'content B', newText: 'B was edited' }]
      },
      { workingDir: TMP, readState: readStateB }
    )
    expect(failResult.success).toBe(false)
    expect(failResult.error).toContain('not been read')
  })

  it('readState.clone() 产生独立副本（修改 clone 不影响原始）', async () => {
    writeFileSync(join(TMP, 'clone_test.txt'), 'hello\n')
    const parent = createReadState()
    await readTool.execute(
      { path: 'clone_test.txt' },
      { workingDir: TMP, readState: parent }
    )

    const child = parent.clone()
    // 子副本读到的文件应该与父副本一致（继承）
    const absPath = join(TMP, 'clone_test.txt')
    expect(child.get(absPath)).toBeDefined()
    expect(child.get(absPath)!.content).toBe('hello\n')

    // 修改子副本不影响父副本（隔离）
    child.set(absPath, { content: 'modified', timestamp: 999 })
    expect(parent.get(absPath)!.content).toBe('hello\n')
    expect(child.get(absPath)!.content).toBe('modified')
  })

  it('write 创建文件后可直接 edit，无需再次 read（write 回种 readState）', async () => {
    // write 工具写出文件后应回种 readState，避免模型陷入
    // write → edit("File has not been read yet") → read → edit 的多余往返/死循环。
    const writeResult = await writeTool.execute(
      { path: 'fresh.ts', content: 'line1\nline2\n' },
      createContext()
    )
    expect(writeResult.success).toBe(true)

    const editResult = await editTool.execute(
      { filePath: 'fresh.ts', edits: [{ oldText: 'line1', newText: 'LINE1' }] },
      createContext()
    )
    expect(editResult.success).toBe(true)
    expect(readFileSync(join(TMP, 'fresh.ts'), 'utf-8')).toBe('LINE1\nline2\n')
  })

  it('write 完整读取后覆写已有文件，随后可直接 edit（回种刷新为最新内容）', async () => {
    writeFileSync(join(TMP, 'over.ts'), 'old content\n')
    const ctx = createContext()
    await readTool.execute({ path: 'over.ts' }, ctx)
    const writeResult = await writeTool.execute(
      { path: 'over.ts', content: 'brand new\n' },
      ctx
    )
    expect(writeResult.success).toBe(true)

    const editResult = await editTool.execute(
      { filePath: 'over.ts', edits: [{ oldText: 'brand new', newText: 'edited' }] },
      ctx
    )
    expect(editResult.success).toBe(true)
    expect(readFileSync(join(TMP, 'over.ts'), 'utf-8')).toBe('edited\n')
  })

  it('分页读取后仅允许编辑已读区间，多次插入/删除后自动重算已读行号', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `export const v${i + 1} = ${i + 1};`)
    writeFileSync(join(TMP, 'paged.ts'), `${lines.join('\n')}\n`)
    const ctx = createContext()

    // 读取 1-15 行和 40-50 行
    await readTool.execute({ path: 'paged.ts', offset: 0, limit: 15 }, ctx)
    await readTool.execute({ path: 'paged.ts', offset: 39, limit: 11 }, ctx)

    // 未读区间（第 25 行）拒绝
    const unread = await editTool.execute(
      { filePath: 'paged.ts', edits: [{ oldText: 'export const v25 = 25;', newText: 'export const v25 = 250;' }] },
      ctx
    )
    expect(unread.success).toBe(false)
    expect(unread.error).toContain('不在已读范围内')

    // 编辑第 10 行并插入 3 行，随后继续编辑原第 45 行（重算后仍在已读区间内）
    const first = await editTool.execute(
      {
        filePath: 'paged.ts',
        edits: [{ oldText: 'export const v10 = 10;', newText: 'export const v10 = 100;\n// extra1\n// extra2\n// extra3' }]
      },
      ctx
    )
    expect(first.success).toBe(true)
    expect(first.output).toContain('--- patch ---')
    expect(first.output).not.toContain('--- snippet ---')

    const second = await editTool.execute(
      { filePath: 'paged.ts', edits: [{ oldText: 'export const v45 = 45;', newText: 'export const v45 = 450;' }] },
      ctx
    )
    expect(second.success).toBe(true)
    expect(readFileSync(join(TMP, 'paged.ts'), 'utf-8')).toContain('export const v45 = 450;')
  })

  it('单行超长被截断的行不标为已读，但同文件未截断行可正常编辑', async () => {
    const longLine = `const huge = "${'x'.repeat(1200)}";`
    writeFileSync(join(TMP, 'overlong.ts'), `const ok = 1;\n${longLine}\nconst tail = 2;\n`)
    const ctx = createContext()
    await readTool.execute({ path: 'overlong.ts' }, ctx)

    const blocked = await editTool.execute(
      { filePath: 'overlong.ts', edits: [{ oldText: longLine, newText: 'const huge = "";' }] },
      ctx
    )
    expect(blocked.success).toBe(false)
    expect(blocked.error).toContain('不在已读范围内')

    const allowed = await editTool.execute(
      { filePath: 'overlong.ts', edits: [{ oldText: 'const ok = 1;', newText: 'const ok = 2;' }] },
      ctx
    )
    expect(allowed.success).toBe(true)
  })

  it('not_found 误抄行号前缀给纠正提示且不改写磁盘，not_unique 列出全部匹配行号', async () => {
    writeFileSync(join(TMP, 'diag.ts'), 'const alpha = 1;\nconst beta = 2;\nconst alpha = 1;\n')
    const ctx = createContext()
    await readTool.execute({ path: 'diag.ts' }, ctx)

    const copiedPrefix = await editTool.execute(
      { filePath: 'diag.ts', edits: [{ oldText: '2| const beta = 2;', newText: '2| const beta = 3;' }] },
      ctx
    )
    expect(copiedPrefix.success).toBe(false)
    expect(copiedPrefix.error).toContain('行号前缀')
    expect(copiedPrefix.error).toContain('L2')
    expect(readFileSync(join(TMP, 'diag.ts'), 'utf-8')).toContain('const beta = 2;')

    const multi = await editTool.execute(
      { filePath: 'diag.ts', edits: [{ oldText: 'const alpha = 1;', newText: 'const alpha = 9;' }] },
      ctx
    )
    expect(multi.success).toBe(false)
    expect(multi.error).toContain('L1')
    expect(multi.error).toContain('L3')
  })

  it('replaceAll 支持全量原子替换，任意命中落在未读范围则整次拒绝；严格 .json 校验拦截非法 JSON', async () => {
    writeFileSync(join(TMP, 'batch.ts'), 'foo\nkeep\nfoo\nkeep\nfoo\n')
    const ctx = createContext()

    // 仅读前 3 行，第 5 行的 foo 未读 → 整次拒绝不改盘
    await readTool.execute({ path: 'batch.ts', offset: 0, limit: 3 }, ctx)
    const partialReject = await editTool.execute(
      { filePath: 'batch.ts', replace_all: true, edits: [{ oldText: 'foo', newText: 'bar' }] },
      ctx
    )
    expect(partialReject.success).toBe(false)
    expect(partialReject.error).toContain('L5-L5')
    expect(readFileSync(join(TMP, 'batch.ts'), 'utf-8')).toBe('foo\nkeep\nfoo\nkeep\nfoo\n')

    // 完整读取后全量替换成功
    await readTool.execute({ path: 'batch.ts' }, ctx)
    const ok = await editTool.execute(
      { filePath: 'batch.ts', replaceAll: true, edits: [{ oldText: 'foo', newText: 'bar' }] },
      ctx
    )
    expect(ok.success).toBe(true)
    expect(readFileSync(join(TMP, 'batch.ts'), 'utf-8')).toBe('bar\nkeep\nbar\nkeep\nbar\n')

    // 严格 .json 校验：非法 JSON 在写盘前拒绝，保留原文件
    writeFileSync(join(TMP, 'strict.json'), '{"a": 1}\n')
    await readTool.execute({ path: 'strict.json' }, ctx)
    const badJson = await editTool.execute(
      { filePath: 'strict.json', edits: [{ oldText: '{"a": 1}', newText: '{"a": }' }] },
      ctx
    )
    expect(badJson.success).toBe(false)
    expect(badJson.error).toContain('严格 JSON 校验失败')
    expect(readFileSync(join(TMP, 'strict.json'), 'utf-8')).toBe('{"a": 1}\n')
  })

  it('edit 对 skill 目录路径仍拒绝（只读 grant 不能写入）', async () => {
    const skillDir = join(process.cwd(), '.test-skill-root-edit')
    const sessionId = 'edit-skill-grant-session'
    mkdirSync(join(skillDir, 'references'), { recursive: true })
    writeFileSync(join(skillDir, 'references', 'rule.md'), 'do-not-edit\n')
    try {
      replaceSkillPathGrants(sessionId, [skillDir])
      const target = join(skillDir, 'references', 'rule.md')
      const result = await editTool.execute(
        { filePath: target, edits: [{ oldText: 'do-not-edit', newText: 'hacked' }] },
        createContext({ sessionId })
      )
      expect(result.success).toBe(false)
      expect(result.error).toContain('越界')
      expect(readFileSync(target, 'utf-8')).toBe('do-not-edit\n')
    } finally {
      clearSessionPathGrants(sessionId)
      rmSync(skillDir, { recursive: true, force: true })
    }
  })

  it('write 对 skill 目录路径仍拒绝（只读 grant 不能写入）', async () => {
    const skillDir = join(process.cwd(), '.test-skill-root-write')
    const sessionId = 'write-skill-grant-session'
    mkdirSync(join(skillDir, 'references'), { recursive: true })
    writeFileSync(join(skillDir, 'references', 'rule.md'), 'original\n')
    try {
      replaceSkillPathGrants(sessionId, [skillDir])
      const target = join(skillDir, 'references', 'rule.md')
      const result = await writeTool.execute(
        { path: target, content: 'hacked\n' },
        createContext({ sessionId })
      )
      expect(result.success).toBe(false)
      expect(result.error).toContain('越界')
      expect(readFileSync(target, 'utf-8')).toBe('original\n')
    } finally {
      clearSessionPathGrants(sessionId)
      rmSync(skillDir, { recursive: true, force: true })
    }
  })
})

describe('editTool 写入校验', () => {
  beforeEach(() => {
    mkdirSync(TMP, { recursive: true })
  })

  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true })
  })

  it('落盘字节与目标内容一致才返回成功', async () => {
    let persisted = Buffer.from('before')
    let reads = 0
    const operations: EditOperations = {
      access: async () => undefined,
      stat: async () => ({ mtimeMs: 0, size: persisted.length }),
      writeFile: async (_path, content) => {
        persisted = Buffer.from(content)
      },
      readFile: async () => {
        reads += 1
        return Buffer.from(persisted)
      }
    }

    await expect(
      writeEditedFile(operations, join(TMP, 'verified.ts'), 'after', readResult('before'))
    ).resolves.toBeUndefined()
    expect(persisted.toString()).toBe('after')
    expect(reads).toBe(1)
  })

  it('落盘字节不一致时恢复原始字节并返回可诊断失败', async () => {
    let persisted = Buffer.from('before')
    let reads = 0
    const operations: EditOperations = {
      access: async () => undefined,
      stat: async () => ({ mtimeMs: 0, size: persisted.length }),
      writeFile: async (_path, content) => {
        persisted = Buffer.from(content)
      },
      readFile: async () => {
        reads += 1
        return reads === 1 ? Buffer.from('corrupted') : Buffer.from(persisted)
      }
    }

    await expect(
      writeEditedFile(operations, join(TMP, 'mismatch.ts'), 'after', readResult('before'))
    ).rejects.toThrow('Write failed, file restored to original')
    expect(persisted.toString()).toBe('before')
    expect(reads).toBe(2)
  })

  it('通过哈希校验后、原子替换前外部保存新内容时拒绝覆盖并保留用户改动', async () => {
    const filePath = join(TMP, 'concurrent-save.ts')
    writeFileSync(filePath, 'const value = 1\n', 'utf-8')
    const rs = createReadState()
    const backedUpPaths: string[] = []
    const ctx: ToolContext = {
      workingDir: TMP,
      workspaceRoot: TMP,
      readState: rs,
      checkpointManager: {
        backupBeforeWrite: (target: string) => {
          backedUpPaths.push(target)
        }
      } as unknown as ToolContext['checkpointManager']
    }
    await readTool.execute({ path: 'concurrent-save.ts' }, ctx)

    const tool = createEditTool({
      readFile: (p) => fsReadFile(p),
      writeFile: (p, content) => fsWriteFile(p, content),
      access: (p) => fsAccess(p, constants.R_OK | constants.W_OK),
      stat: async (p) => {
        const s = await fsStat(p)
        return { mtimeMs: s.mtimeMs, size: s.size, mode: s.mode }
      },
      atomicWrite: (p, content, options) => atomicWriteFile(p, content, 'utf8', {
        ...options,
        beforeRename: async () => {
          // 模拟安全门禁通过且临时文件已落盘后、原子 rename 前用户编辑器保存了文件
          writeFileSync(filePath, 'const value = 1 // user saved right before rename\n', 'utf-8')
          await options?.beforeRename?.()
        }
      })
    })

    const res = await tool.execute(
      { filePath: 'concurrent-save.ts', edits: [{ oldText: 'const value = 1', newText: 'const value = 2' }] },
      ctx
    )

    expect(res.success).toBe(false)
    expect(res.error).toContain(WORKSPACE_CONFLICT_PREFIX)
    expect(res.output).toContain(WORKSPACE_CONFLICT_PREFIX)
    expect(readFileSync(filePath, 'utf-8')).toBe('const value = 1 // user saved right before rename\n')
    expect(backedUpPaths).toEqual([])
    expect(readdirSync(TMP).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('原子替换遇短暂占用重试期间外部保存新内容时同样拦截且不遗留脏 checkpoint 备份', async () => {
    const filePath = join(TMP, 'retry-race.ts')
    const cpDir = join(TMP, '.cp-retry-race')
    writeFileSync(filePath, 'export const n = 10\n', 'utf-8')
    const rs = createReadState()
    const cpManager = new CheckpointManager({
      checkpointDir: cpDir,
      sessionId: 'sess-retry-race',
      workspaceRoot: TMP
    })
    cpManager.beginMessage('msg-retry-race')
    const ctx: ToolContext = {
      workingDir: TMP,
      workspaceRoot: TMP,
      readState: rs,
      checkpointManager: cpManager
    }
    await readTool.execute({ path: 'retry-race.ts' }, ctx)

    let renameAttempt = 0
    const tool = createEditTool({
      readFile: (p) => fsReadFile(p),
      writeFile: (p, content) => fsWriteFile(p, content),
      access: (p) => fsAccess(p, constants.R_OK | constants.W_OK),
      stat: async (p) => {
        const s = await fsStat(p)
        return { mtimeMs: s.mtimeMs, size: s.size, mode: s.mode }
      },
      atomicWrite: (p, content, options) => atomicWriteFile(p, content, 'utf8', {
        ...options,
        retryDelaysMs: [1],
        wait: async () => {
          writeFileSync(filePath, 'export const n = 99 // user edit during EBUSY retry\n', 'utf-8')
        },
        rename: async () => {
          renameAttempt += 1
          const err = Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
          throw err
        }
      })
    })

    const res = await tool.execute(
      { filePath: 'retry-race.ts', edits: [{ oldText: 'export const n = 10', newText: 'export const n = 20' }] },
      ctx
    )

    expect(renameAttempt).toBe(1)
    expect(res.success).toBe(false)
    expect(res.error).toContain(WORKSPACE_CONFLICT_PREFIX)
    expect(readFileSync(filePath, 'utf-8')).toBe('export const n = 99 // user edit during EBUSY retry\n')
    // 核心不变量：第 0 次尝试遇 EBUSY 后第 1 次拦截冲突，绝不遗留脏 checkpoint manifest 或旧备份
    expect(readManifest(cpDir, 'sess-retry-race', 'msg-retry-race')).toBeNull()
    expect(existsSync(join(getFilesDir(cpDir, 'sess-retry-race', 'msg-retry-race'), 'retry-race.ts'))).toBe(false)
  })

  it('checkpoint 存储失败时 edit 和 write 保留原文件，也不会发布新文件', async () => {
    const source = join(TMP, 'source.ts')
    const newFile = join(TMP, 'new.ts')
    const cpDir = join(TMP, '.checkpoint-unavailable')
    writeFileSync(source, 'const a = 1\n', 'utf8')
    const checkpointManager = new CheckpointManager({
      checkpointDir: cpDir, sessionId: 'sess-unavailable', workspaceRoot: TMP
    })
    checkpointManager.beginMessage('msg-unavailable')
    writeFileSync(cpDir, 'unavailable', 'utf8')
    const ctx = { ...createContext(), checkpointManager }
    await readTool.execute({ path: 'source.ts' }, ctx)
    expect((await editTool.execute({ path: 'source.ts', old: 'a = 1', new: 'a = 2' }, ctx)).success).toBe(false)
    expect((await writeTool.execute({ path: 'source.ts', content: 'const a = 3\n' }, ctx)).success).toBe(false)
    expect((await writeTool.execute({ path: 'new.ts', content: 'const a = 4\n' }, ctx)).success).toBe(false)
    expect(readFileSync(source, 'utf8')).toBe('const a = 1\n')
    expect(existsSync(newFile)).toBe(false)

    rmSync(cpDir)
    expect((await editTool.execute({ path: 'source.ts', old: 'a = 1', new: 'a = 2' }, ctx)).success).toBe(true)
    expect(checkpointManager.readBackup('source.ts')).toBe('const a = 1\n')
  })

  it('正常 edit 原子提交后以提交前核验原字节准确写入 checkpoint 备份', async () => {
    const filePath = join(TMP, 'cp-ok.ts')
    const cpDir = join(TMP, '.cp-ok')
    writeFileSync(filePath, 'export const ok = 1\n', 'utf-8')
    const rs = createReadState()
    const cpManager = new CheckpointManager({
      checkpointDir: cpDir,
      sessionId: 'sess-cp-ok',
      workspaceRoot: TMP
    })
    cpManager.beginMessage('msg-cp-ok')
    const ctx: ToolContext = {
      workingDir: TMP,
      workspaceRoot: TMP,
      readState: rs,
      checkpointManager: cpManager
    }
    await readTool.execute({ path: 'cp-ok.ts' }, ctx)
    const res = await editTool.execute(
      { filePath: 'cp-ok.ts', edits: [{ oldText: 'export const ok = 1', newText: 'export const ok = 2' }] },
      ctx
    )
    expect(res.success).toBe(true)
    expect(readFileSync(filePath, 'utf-8')).toBe('export const ok = 2\n')
    const manifest = readManifest(cpDir, 'sess-cp-ok', 'msg-cp-ok')
    expect(manifest?.modifiedFiles).toContain('cp-ok.ts')
    // 备份目录中必须精准保存改前原字节 'export const ok = 1\n'
    cpManager.endMessage()
    const backupFile = join(getFilesDir(cpDir, 'sess-cp-ok', 'msg-cp-ok'), 'cp-ok.ts')
    expect(readFileSync(backupFile, 'utf-8')).toBe('export const ok = 1\n')
  })
})
