# 学习教学离线评测

固定样本位于 `teachingCases.ts`，检查器位于 `teachingEval.ts`。它重放的是仓库内固定回答，不调用模型、不访问网络，也不代表真实模型质量。

## 运行

```bash
npm run test -- tests/unit/runtime/learning/teachingEval.test.ts
```

设置 `NOVA_LEARNING_EVAL_REPORT` 后，测试会把场景、原始输入输出、逐项问题和 token 估算写成 JSON：

```powershell
$env:NOVA_LEARNING_EVAL_REPORT = "docs/Local_Docs/评估报告/学习教学评测/offline-results.json"
npm run test -- tests/unit/runtime/learning/teachingEval.test.ts
```

token 使用 `src/runtime/agent/tokenEstimator.ts` 的同一估算器，不是供应商返回的真实用量。真实模型录制、十轮 token 对比和模型评审可能产生费用，必须单独授权后运行。

## 确定性检查

- 开头三句不出现文件名或行号；
- 末尾有 2–3 条可点击推荐；
- 每轮最多两个 openui 小组件；
- 不出现已禁用套话或内部术语；
- 连续追问不重复读取 `learning_context`；
- 新课骨架只进入选主题和讲改动指令；
- 通用概念按样本要求落到项目，或不硬凑项目；
- 记录每轮动态投递指令的 token 估算（不含完整系统提示与历史消息），超过 6000 判为失败。

## 模型评审口径

真实输出准备完成后，由评审模型逐项按 1–5 分评分，并引用原文说明扣分原因。固定权重：

| 维度 | 权重 | 检查重点 |
| --- | --- | --- |
| 机制正确与源码一致 | 30% | 运行顺序、因果、边界没有编造 |
| 接旧知与档案深度 | 20% | 不重复基础，也不过早堆术语 |
| 项目与通用知识边界 | 20% | 项目事实有依据，无对应时不硬凑 |
| 表达密度与轮次差异 | 15% | 新课有骨架，追问直接回答 |
| 下一步能否直接接住 | 15% | 推荐是用户可原样发送的有效问法 |

任何确定性硬门槛失败都先标为未通过，不用总分掩盖。评审需保存模型名、评分表版本、原始回答、原始评分和提示词前后结果；没有真实运行时，不填模型分。
