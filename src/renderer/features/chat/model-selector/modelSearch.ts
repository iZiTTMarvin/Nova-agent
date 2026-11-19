/** 模型搜索纯规则：跨服务商评分与高亮切分，不做编辑距离猜测。 */

export interface SearchableModel {
  displayName: string
  modelId: string
  providerName: string
}

export function matchScore(model: SearchableModel, query: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return 0
  const name = model.displayName.toLowerCase()
  const id = model.modelId.toLowerCase()
  if (name.startsWith(q) || id.startsWith(q)) return 4
  if (name.includes(q) || id.includes(q)) return 3
  if (model.providerName.toLowerCase().includes(q)) return 2
  return subsequence(name, q) || subsequence(id, q) ? 1 : 0
}

function subsequence(text: string, query: string): boolean {
  let i = 0
  for (const ch of text) if (ch === query[i]) i += 1
  return i === query.length
}

/** 首处子串命中切三段；子序列命中不高亮，返回 null。 */
export function highlightSplit(text: string, query: string): [string, string, string] | null {
  const q = query.trim().toLowerCase()
  if (!q) return null
  const index = text.toLowerCase().indexOf(q)
  if (index < 0) return null
  return [text.slice(0, index), text.slice(index, index + q.length), text.slice(index + q.length)]
}