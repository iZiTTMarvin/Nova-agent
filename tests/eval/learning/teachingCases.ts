import type { LearningAction } from '../../../src/shared/learning/command'
import type { LearningDepth } from '../../../src/shared/learning/profile'

export interface TeachingEvalTurn {
  readonly action: LearningAction
  readonly output: string
  readonly learningContextReads: number
}

export interface TeachingEvalCase {
  readonly id: string
  readonly depth: LearningDepth
  readonly grounding?: 'project' | 'general_only'
  readonly turns: readonly TeachingEvalTurn[]
}

function answer(body: string, first: string, second: string): string {
  return `${body}\n\n\`\`\`suggestions\n- ${first}\n- ${second}\n\`\`\``
}

const selectSave: LearningAction = { type: 'select_node', nodeId: 'node-save' }
const change: LearningAction = {
  type: 'explain_change', source: 'nova_turn', devSessionId: 'dev-session', devMessageId: 'dev-message'
}

export const TEACHING_EVAL_CASES: readonly TeachingEvalCase[] = [
  {
    id: 'beginner-project-intro', depth: 'beginner',
    turns: [{ action: { type: 'message', text: '这个项目是干嘛的' }, learningContextReads: 1, output: answer(
      '这个项目把一句话变成可以运行的页面，也把生成过程留下来供你回看。你可以先把它理解成一条流水线：你提出需求，系统组织代码，再把结果交给你确认。先看需求怎样变成文件，后面再看它怎样记住上下文。',
      '需求怎样变成文件？', '画一下这条流水线'
    ) }]
  },
  {
    id: 'select-topic', depth: 'default',
    turns: [{ action: selectSave, learningContextReads: 1, output: answer(
      '这一轮看保存发生在整条请求的哪一步。界面先收下你的输入，保存模块把这次输入追加到会话记录，后续读取再从同一份记录恢复。它解决的是刷新或重开后对话仍然连续的问题。记住一句：先保存，下一轮才能接着读到。',
      '保存失败会怎样？', '读取时怎么找到它？'
    ) }]
  },
  {
    id: 'plain-language-retry', depth: 'beginner',
    turns: [{ action: { type: 'message', text: '没看懂，说人话' }, learningContextReads: 0, output: answer(
      '换个说法：你写字时，系统同时在旁边记账。下次打开页面，它先看这本账，而不是凭空猜上次写了什么。刚才那段保存流程，就是在讲这本账什么时候写、什么时候读。',
      '什么时候写这本账？', '考考我刚才这一步'
    ) }]
  },
  {
    id: 'partially-wrong-answer', depth: 'default',
    turns: [{ action: { type: 'answer', checkpointId: 'checkpoint-1', text: '先返回再保存', optionIds: [] }, learningContextReads: 1, output: answer(
      '你说对了一半：保存和返回确实都属于这次请求。错在顺序，系统先确认记录写好，再把成功结果交回界面；如果倒过来，界面已经说成功，记录却可能还没有。先把这一步顺序纠正，后面的恢复就好理解了。',
      '写失败时界面看到什么？', '考考我这个顺序'
    ) }]
  },
  {
    id: 'code-location', depth: 'default',
    turns: [{ action: { type: 'message', text: '对应哪段代码' }, learningContextReads: 1, output: answer(
      '机制上只需抓住先写记录、再返回结果这一步。真正落代码时，写入调用负责把内容交给持久化层，返回值只负责报告结果。下面这段用来核对顺序：\n\n```ts\nawait sessionStore.save(record)\nreturn { ok: true }\n```\n\n第一行等待写入完成，第二行才向调用方报告成功。',
      '写入失败会走到哪里？', '这段有几处调用？'
    ) }]
  },
  {
    id: 'visual-explanation', depth: 'default',
    turns: [{ action: { type: 'message', text: '画一下保存流程' }, learningContextReads: 0, output: answer(
      '图里只看输入、写入和读取三个环节，箭头表示数据去向。\n\n```openui\nroot = Flow([{title: "输入", detail: "收下问题"}, {title: "写入", detail: "追加记录"}, {title: "读取", detail: "恢复上下文"}], $step)\n$step = 0\n```',
      '为什么先写再返回？', '读取失败怎么办？'
    ) }]
  },
  {
    id: 'experienced-tradeoff', depth: 'experienced',
    turns: [{ action: selectSave, learningContextReads: 1, output: answer(
      '保存链路可以一次走完，关键取舍是写入确认与响应延迟之间的关系。等待持久化完成会多占一次 I/O，但消除了“界面已成功、存储尚未成功”的窗口；并发时仍需由存储层保证追加顺序。记住一句：这里用可预期的延迟换恢复语义的一致性。',
      '并发追加怎么排序？', '失败重试会不会重复？'
    ) }]
  },
  {
    id: 'recent-change', depth: 'default',
    turns: [{ action: change, learningContextReads: 0, output: answer(
      '这次改动处理的是保存结果的可信顺序。原来界面先收到成功，存储可能随后才完成，所以刷新会暴露中间状态。现在先等待写入，再返回结果；确认时可以看写入失败是否还会被误报成成功。记住一句：先确认记录落盘，成功返回才有意义。',
      '这次改了哪些边界？', '失败路径怎么讲？'
    ) }]
  },
  {
    id: 'followup-sequence', depth: 'default',
    turns: [
      { action: { type: 'message', text: '为什么要保存？' }, learningContextReads: 1, output: answer('保存让下一轮还能读到这一轮的事实。没有它，每次请求都只能从零开始。', '保存什么内容？', '什么时候读取？') },
      { action: { type: 'message', text: '什么时候读取？' }, learningContextReads: 0, output: answer('下一次组织请求时读取，把仍然相关的事实放回上下文。', '内容太多怎么办？', '失败时会怎样？') },
      { action: { type: 'message', text: '内容太多怎么办？' }, learningContextReads: 0, output: answer('只保留当前问题需要的内容，较早记录按需再取，不把整段历史重复塞进去。', '按需读取怎么触发？', '考考我这个边界') }
    ]
  },
  {
    id: 'general-concept-in-project', depth: 'default', grounding: 'project',
    turns: [{ action: { type: 'message', text: '什么是事务？' }, learningContextReads: 1, output: answer(
      '事务把一组读写当成一个整体：要么全部生效，要么全部不生效，用来避免只完成一半的状态。这个项目保存会话时会用它保护相邻记录，因此中途失败不会留下半条结果。',
      '回滚时会发生什么？', '这个项目哪里用了事务？'
    ) }]
  },
  {
    id: 'general-concept-outside-project', depth: 'default', grounding: 'general_only',
    turns: [{ action: { type: 'message', text: '什么是进程调度？' }, learningContextReads: 0, output: answer(
      '进程调度是操作系统决定下一段 CPU 时间交给谁的机制。它要在公平、响应速度和切换成本之间取舍；时间片太短会频繁切换，太长则交互响应变慢。理解时抓住“选择谁、运行多久、何时换下一个”就够了。',
      '时间片怎么影响响应？', '调度和进程有什么区别？'
    ) }]
  }
]
