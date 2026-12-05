import React, { useEffect, useId, useMemo, useState } from 'react'
import { Button } from '@astryxdesign/core/Button'
import {
  type InlineUiDiagramEdge,
  type InlineUiDiagramNode,
  type InlineUiNode
} from '../../../shared/inline-ui/inlineUiLanguage'
import { useSharedViewState, type InlineUiHandlers } from './inlineUiViewState'
import { renderRichText } from './inlineUiRichText'
import { InlineUiSourcePreviewBody, useWorkspaceSourceSlice } from './InlineUiFileSource'

interface PlacedNode {
  node: InlineUiDiagramNode
  index: number
  rank: number
  order: number
  x: number
  y: number
  w: number
  h: number
  lines: string[]
  snakeRow?: number
  snakeCol?: number
}

interface RoutedEdge {
  edge: InlineUiDiagramEdge
  index: number
  d: string
  labelPos: [number, number] | null
  backEdge: boolean
}

function estimateTextWidth(text: string, pxPerAscii = 6.8, pxPerWide = 12.2): number {
  let w = 0
  for (let i = 0; i < text.length; i += 1) {
    w += text.charCodeAt(i) > 127 ? pxPerWide : pxPerAscii
  }
  return w
}

function wrapLine(text: string, maxUnits: number): string[] {
  const lines: string[] = []
  let cur = ''
  let units = 0
  for (const ch of text) {
    const u = ch.charCodeAt(0) > 127 ? 1.8 : 1
    if (units + u > maxUnits && cur) {
      lines.push(cur)
      cur = ch
      units = u
      if (lines.length >= 2) break
    } else {
      cur += ch
      units += u
    }
  }
  if (cur && lines.length < 2) lines.push(cur)
  if (lines.length === 2 && lines.join('').length < text.length) {
    lines[1] = `${lines[1].slice(0, -1)}…`
  }
  return lines
}

function roundedOrthogonalPath(pts: readonly [number, number][], radius = 8): string {
  if (pts.length < 2) return ''
  if (pts.length === 2) {
    return `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)} L${pts[1][0].toFixed(1)},${pts[1][1].toFixed(1)}`
  }
  const cmds: string[] = [`M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`]
  for (let i = 1; i < pts.length - 1; i += 1) {
    const [px, py] = pts[i - 1]
    const [cx, cy] = pts[i]
    const [nx, ny] = pts[i + 1]
    const d1x = cx - px
    const d1y = cy - py
    const d2x = nx - cx
    const d2y = ny - cy
    const len1 = Math.hypot(d1x, d1y)
    const len2 = Math.hypot(d2x, d2y)
    if (len1 < 1e-3 || len2 < 1e-3) {
      cmds.push(`L${cx.toFixed(1)},${cy.toFixed(1)}`)
      continue
    }
    const r = Math.min(radius, len1 / 2, len2 / 2)
    const sx = cx - (d1x / len1) * r
    const sy = cy - (d1y / len1) * r
    const ex = cx + (d2x / len2) * r
    const ey = cy + (d2y / len2) * r
    cmds.push(`L${sx.toFixed(1)},${sy.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}`)
  }
  const last = pts[pts.length - 1]
  cmds.push(`L${last[0].toFixed(1)},${last[1].toFixed(1)}`)
  return cmds.join(' ')
}

function pointOnPolylineMid(pts: readonly [number, number][]): [number, number] | null {
  if (pts.length < 2) return null
  let total = 0
  for (let i = 1; i < pts.length; i += 1) {
    total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
  }
  let target = total / 2
  for (let i = 1; i < pts.length; i += 1) {
    const [x1, y1] = pts[i - 1]
    const [x2, y2] = pts[i]
    const seg = Math.hypot(x2 - x1, y2 - y1)
    if (seg >= target && seg > 1e-3) {
      const t = target / seg
      return [x1 + (x2 - x1) * t, y1 + (y2 - y1) * t]
    }
    target -= seg
  }
  return pts[Math.floor(pts.length / 2)]
}

function computeDiagramLayout(
  rawNodes: readonly InlineUiDiagramNode[],
  rawEdges: readonly InlineUiDiagramEdge[],
  hasZones: boolean
): {
  width: number
  height: number
  orientation: 'row' | 'snake' | 'col'
  placed: PlacedNode[]
  nodeById: Map<string, PlacedNode>
  routedEdges: RoutedEdge[]
} {
  const indexById = new Map<string, number>()
  rawNodes.forEach((n, idx) => indexById.set(n.id, idx))

  const validEdges = rawEdges.filter(e => indexById.has(e.from) && indexById.has(e.to))
  const outAdj = new Map<string, string[]>()
  const inAdj = new Map<string, string[]>()
  for (const n of rawNodes) {
    outAdj.set(n.id, [])
    inAdj.set(n.id, [])
  }

  // DFS 断环：将指向当前访问祖先的边记为回边，确保分层布局始终无环收敛
  const state = new Map<string, 0 | 1 | 2>()
  const backEdgeSet = new Set<number>()
  const forwardOut = new Map<string, string[]>()
  const forwardIn = new Map<string, string[]>()
  for (const n of rawNodes) {
    forwardOut.set(n.id, [])
    forwardIn.set(n.id, [])
  }

  const edgeByPair = validEdges.map((edge, idx) => ({ edge, idx }))
  const edgesFrom = new Map<string, { to: string; edgeIdx: number }[]>()
  for (const n of rawNodes) edgesFrom.set(n.id, [])
  for (const { edge, idx } of edgeByPair) {
    edgesFrom.get(edge.from)!.push({ to: edge.to, edgeIdx: idx })
  }

  const dfs = (id: string): void => {
    state.set(id, 1)
    for (const { to, edgeIdx } of edgesFrom.get(id) ?? []) {
      if (id === to) {
        backEdgeSet.add(edgeIdx)
        continue
      }
      const st = state.get(to) ?? 0
      if (st === 1) {
        backEdgeSet.add(edgeIdx)
      } else {
        forwardOut.get(id)!.push(to)
        forwardIn.get(to)!.push(id)
        outAdj.get(id)!.push(to)
        inAdj.get(to)!.push(id)
        if (st === 0) dfs(to)
      }
    }
    state.set(id, 2)
  }
  for (const n of rawNodes) {
    if ((state.get(n.id) ?? 0) === 0) dfs(n.id)
  }

  // Kahn 拓扑排序 + 最长路径定层
  const inDeg = new Map<string, number>()
  for (const n of rawNodes) inDeg.set(n.id, (forwardIn.get(n.id) ?? []).length)
  const queue: string[] = rawNodes.filter(n => (inDeg.get(n.id) ?? 0) === 0).map(n => n.id)
  const rankMap = new Map<string, number>()
  for (const n of rawNodes) rankMap.set(n.id, 0)

  let head = 0
  while (head < queue.length) {
    const u = queue[head++]
    const ru = rankMap.get(u) ?? 0
    for (const v of forwardOut.get(u) ?? []) {
      rankMap.set(v, Math.max(rankMap.get(v) ?? 0, ru + 1))
      const nextDeg = (inDeg.get(v) ?? 1) - 1
      inDeg.set(v, nextDeg)
      if (nextDeg === 0) queue.push(v)
    }
  }

  const maxRank = Math.max(0, ...rankMap.values())
  const buckets: number[][] = Array.from({ length: maxRank + 1 }, () => [])
  rawNodes.forEach((n, idx) => {
    buckets[rankMap.get(n.id) ?? 0].push(idx)
  })

  // 两轮重心启发式重排，减少跨层连线交叉
  for (let pass = 0; pass < 2; pass += 1) {
    for (let r = 1; r <= maxRank; r += 1) {
      const prevOrder = new Map<string, number>()
      buckets[r - 1].forEach((idx, pos) => prevOrder.set(rawNodes[idx].id, pos))
      buckets[r].sort((aIdx, bIdx) => {
        const score = (idx: number): number => {
          const parents = (forwardIn.get(rawNodes[idx].id) ?? []).filter(p => prevOrder.has(p))
          if (parents.length === 0) return idx
          return parents.reduce((s, p) => s + prevOrder.get(p)!, 0) / parents.length
        }
        return score(aIdx) - score(bIdx) || aIdx - bIdx
      })
    }
    for (let r = maxRank - 1; r >= 0; r -= 1) {
      const nextOrder = new Map<string, number>()
      buckets[r + 1].forEach((idx, pos) => nextOrder.set(rawNodes[idx].id, pos))
      buckets[r].sort((aIdx, bIdx) => {
        const score = (idx: number): number => {
          const children = (forwardOut.get(rawNodes[idx].id) ?? []).filter(c => nextOrder.has(c))
          if (children.length === 0) return idx
          return children.reduce((s, c) => s + nextOrder.get(c)!, 0) / children.length
        }
        return score(aIdx) - score(bIdx) || aIdx - bIdx
      })
    }
  }

  const flatRanks = buckets.filter(b => b.length > 0)
  const maxPerRank = flatRanks.reduce((m, b) => Math.max(m, b.length), 1)
  const orientation: 'row' | 'snake' | 'col' =
    maxPerRank === 1 && flatRanks.length >= 5
      ? 'snake'
      : flatRanks.length <= 4 && rawNodes.length <= 10
        ? 'row'
        : 'col'

  // 按桌面 1:1 像素计算紧凑节点盒尺寸
  const maxBoxW = orientation === 'snake' ? 156 : 176
  const boxes = rawNodes.map(node => {
    const labelW = estimateTextWidth(node.label, 6.8, 12.6)
    const tagW = node.tag ? estimateTextWidth(node.tag, 5.8, 10.2) + 10 : 0
    const subLines = node.sub ? wrapLine(node.sub, orientation === 'snake' ? 18 : 20) : []
    const subW = subLines.reduce((m, line) => Math.max(m, estimateTextWidth(line, 5.8, 10.6)), 0)
    const w = Math.max(108, Math.min(maxBoxW, Math.ceil(Math.max(labelW, tagW, subW) + 20)))
    const contentH = (node.tag ? 13 : 0) + 16 + subLines.length * 13
    const h = Math.max(34, contentH + 12)
    return { w, h, lines: subLines }
  })

  const hasEdgeLabels = validEdges.some(e => Boolean(e.label))
  const hasBackOrSkipInSnake = orientation === 'snake' && (backEdgeSet.size > 0 || validEdges.length >= flatRanks.length)
  const padX = hasZones ? 22 : 16
  const padY = hasZones ? 26 : hasBackOrSkipInSnake ? 24 : 16
  const rankGap = orientation === 'row' ? (hasEdgeLabels ? 56 : 38) : (hasEdgeLabels ? 44 : 30)
  const itemGap = orientation === 'row' ? 16 : 18

  const placed: PlacedNode[] = []
  const nodeById = new Map<string, PlacedNode>()
  let snakeNumRows = 0
  let snakeMaxCol = 0

  if (orientation === 'snake') {
    const colsPerRow = flatRanks.length <= 6 ? 3 : 4
    snakeNumRows = Math.ceil(flatRanks.length / colsPerRow)
    snakeMaxCol = Math.min(colsPerRow - 1, flatRanks.length - 1)
    const colGap = hasEdgeLabels ? 48 : 32
    const rowGap = hasEdgeLabels ? 42 : 34
    const colWidths = Array.from({ length: colsPerRow }, () => 108)
    const rowHeights = Array.from({ length: snakeNumRows }, () => 34)

    flatRanks.forEach((bucket, r) => {
      const idx = bucket[0]
      const sr = Math.floor(r / colsPerRow)
      const pos = r % colsPerRow
      const sc = sr % 2 === 0 ? pos : colsPerRow - 1 - pos
      colWidths[sc] = Math.max(colWidths[sc], boxes[idx].w)
      rowHeights[sr] = Math.max(rowHeights[sr], boxes[idx].h)
    })

    const colX: number[] = []
    let cx = padX
    for (let c = 0; c < colsPerRow; c += 1) {
      colX.push(cx)
      cx += colWidths[c] + colGap
    }
    const rowY: number[] = []
    let ry = padY
    for (let r = 0; r < snakeNumRows; r += 1) {
      rowY.push(ry)
      ry += rowHeights[r] + rowGap
    }

    flatRanks.forEach((bucket, r) => {
      const idx = bucket[0]
      const box = boxes[idx]
      const sr = Math.floor(r / colsPerRow)
      const pos = r % colsPerRow
      const sc = sr % 2 === 0 ? pos : colsPerRow - 1 - pos
      const pn: PlacedNode = {
        node: rawNodes[idx],
        index: idx,
        rank: r,
        order: 0,
        x: colX[sc] + (colWidths[sc] - box.w) / 2,
        y: rowY[sr] + (rowHeights[sr] - box.h) / 2,
        w: box.w,
        h: box.h,
        lines: box.lines,
        snakeRow: sr,
        snakeCol: sc
      }
      placed.push(pn)
      nodeById.set(pn.node.id, pn)
    })
  } else if (orientation === 'row') {
    const rankWidths = flatRanks.map(b => b.reduce((m, idx) => Math.max(m, boxes[idx].w), 108))
    const rankHeights = flatRanks.map(b =>
      b.reduce((sum, idx) => sum + boxes[idx].h, 0) + Math.max(0, b.length - 1) * itemGap
    )
    const maxSpanY = Math.max(...rankHeights, 34)
    let cursorX = padX
    flatRanks.forEach((bucket, r) => {
      const colW = rankWidths[r]
      const colH = rankHeights[r]
      let cursorY = padY + Math.max(0, (maxSpanY - colH) / 2)
      bucket.forEach((idx, order) => {
        const box = boxes[idx]
        const pn: PlacedNode = {
          node: rawNodes[idx],
          index: idx,
          rank: r,
          order,
          x: cursorX + (colW - box.w) / 2,
          y: cursorY,
          w: box.w,
          h: box.h,
          lines: box.lines
        }
        placed.push(pn)
        nodeById.set(pn.node.id, pn)
        cursorY += box.h + itemGap
      })
      cursorX += colW + rankGap
    })
  } else {
    const rankHeights = flatRanks.map(b => b.reduce((m, idx) => Math.max(m, boxes[idx].h), 34))
    const rankWidths = flatRanks.map(b =>
      b.reduce((sum, idx) => sum + boxes[idx].w, 0) + Math.max(0, b.length - 1) * itemGap
    )
    const maxSpanX = Math.max(...rankWidths, 108)
    let cursorY = padY
    flatRanks.forEach((bucket, r) => {
      const rowH = rankHeights[r]
      const rowW = rankWidths[r]
      let cursorX = padX + Math.max(0, (maxSpanX - rowW) / 2)
      bucket.forEach((idx, order) => {
        const box = boxes[idx]
        const pn: PlacedNode = {
          node: rawNodes[idx],
          index: idx,
          rank: r,
          order,
          x: cursorX,
          y: cursorY + (rowH - box.h) / 2,
          w: box.w,
          h: box.h,
          lines: box.lines
        }
        placed.push(pn)
        nodeById.set(pn.node.id, pn)
        cursorX += box.w + itemGap
      })
      cursorY += rowH + rankGap
    })
  }

  // 计算每条边在起点/终点侧面的分散端口位置，避免同一端点多条边重叠
  const outPortGroups = new Map<string, number[]>()
  const inPortGroups = new Map<string, number[]>()
  validEdges.forEach((edge, idx) => {
    const oList = outPortGroups.get(edge.from) ?? []
    oList.push(idx)
    outPortGroups.set(edge.from, oList)
    const iList = inPortGroups.get(edge.to) ?? []
    iList.push(idx)
    inPortGroups.set(edge.to, iList)
  })

  const portRatio = (group: readonly number[], edgeIdx: number): number => {
    if (group.length <= 1) return 0.5
    const pos = group.indexOf(edgeIdx)
    return 0.28 + (pos / (group.length - 1)) * 0.44
  }

  let backBottomCount = 0
  let backRightCount = 0
  const maxContentRight = placed.reduce((m, p) => Math.max(m, p.x + p.w), 0)
  const minContentTop = placed.reduce((m, p) => Math.min(m, p.y), padY)
  const maxContentBottom = placed.reduce((m, p) => Math.max(m, p.y + p.h), 0)

  const routedEdges: RoutedEdge[] = validEdges.map((edge, idx) => {
    const src = nodeById.get(edge.from)!
    const dst = nodeById.get(edge.to)!
    const isBack = backEdgeSet.has(idx)
    const outRatio = portRatio(outPortGroups.get(edge.from) ?? [idx], idx)
    const inRatio = portRatio(inPortGroups.get(edge.to) ?? [idx], idx)

    let pts: [number, number][]
    if (orientation === 'snake') {
      const sr0 = src.snakeRow ?? 0
      const sc0 = src.snakeCol ?? 0
      const sr1 = dst.snakeRow ?? 0
      const sc1 = dst.snakeCol ?? 0

      if (!isBack && sr0 === sr1 && Math.abs(sc1 - sc0) === 1) {
        const ltr = sc1 > sc0
        const sx = ltr ? src.x + src.w : src.x
        const dx = ltr ? dst.x : dst.x + dst.w
        const sy = src.y + src.h * outRatio
        const dy = dst.y + dst.h * inRatio
        const mx = (sx + dx) * 0.5
        pts = Math.abs(sy - dy) < 2 ? [[sx, sy], [dx, dy]] : [[sx, sy], [mx, sy], [mx, dy], [dx, dy]]
      } else if (!isBack && sr1 === sr0 + 1 && sc0 === sc1) {
        const sx = src.x + src.w * outRatio
        const sy = src.y + src.h
        const dx = dst.x + dst.w * inRatio
        const dy = dst.y
        const my = (sy + dy) * 0.5
        pts = Math.abs(sx - dx) < 2 ? [[sx, sy], [dx, dy]] : [[sx, sy], [sx, my], [dx, my], [dx, dy]]
      } else if (sr0 === sr1) {
        if (sr0 === 0) {
          const topY = Math.max(8, minContentTop - 12)
          const sx = src.x + src.w * outRatio
          const dx = dst.x + dst.w * inRatio
          pts = [[sx, src.y], [sx, topY], [dx, topY], [dx, dst.y]]
        } else {
          const routeY = maxContentBottom + 14 + backBottomCount * 14
          backBottomCount += 1
          const sx = src.x + src.w * outRatio
          const dx = dst.x + dst.w * inRatio
          pts = [[sx, src.y + src.h], [sx, routeY], [dx, routeY], [dx, dst.y + dst.h]]
        }
      } else {
        const routeY = maxContentBottom + 14 + backBottomCount * 14
        backBottomCount += 1
        const sx = src.x + src.w * outRatio
        const sy = src.y + src.h
        if (sr1 === snakeNumRows - 1) {
          const dx = dst.x + dst.w * inRatio
          pts = [[sx, sy], [sx, routeY], [dx, routeY], [dx, dst.y + dst.h]]
        } else if (sc1 === snakeMaxCol) {
          const routeX = maxContentRight + 16 + backRightCount * 14
          backRightCount += 1
          const dy = dst.y + dst.h * inRatio
          pts = [[sx, sy], [sx, routeY], [routeX, routeY], [routeX, dy], [dst.x + dst.w, dy]]
        } else if (sr1 === 0) {
          const routeX = maxContentRight + 16 + backRightCount * 14
          backRightCount += 1
          const topY = Math.max(8, minContentTop - 12)
          const dx = dst.x + dst.w * inRatio
          pts = [[sx, sy], [sx, routeY], [routeX, routeY], [routeX, topY], [dx, topY], [dx, dst.y]]
        } else {
          const routeX = maxContentRight + 16 + backRightCount * 14
          backRightCount += 1
          const gutterY = dst.y - 16
          const dx = dst.x + dst.w * inRatio
          pts = [[sx, sy], [sx, routeY], [routeX, routeY], [routeX, gutterY], [dx, gutterY], [dx, dst.y]]
        }
      }
    } else if (isBack) {
      if (orientation === 'row') {
        const laneOffset = 16 + backBottomCount * 14
        backBottomCount += 1
        const sx = src.x + src.w * outRatio
        const sy = src.y + src.h
        const dx = dst.x + dst.w * inRatio
        const dy = dst.y + dst.h
        const routeY = maxContentBottom + laneOffset
        pts = [[sx, sy], [sx, routeY], [dx, routeY], [dx, dy]]
      } else {
        const laneOffset = 16 + backRightCount * 14
        backRightCount += 1
        const sx = src.x + src.w
        const sy = src.y + src.h * outRatio
        const dx = dst.x + dst.w
        const dy = dst.y + dst.h * inRatio
        const routeX = maxContentRight + laneOffset
        pts = [[sx, sy], [routeX, sy], [routeX, dy], [dx, dy]]
      }
    } else if (orientation === 'row') {
      const sameRank = src.rank === dst.rank
      if (sameRank) {
        const sx = src.x + src.w
        const sy = src.y + src.h * outRatio
        const dx = dst.x + dst.w
        const dy = dst.y + dst.h * inRatio
        const mx = Math.max(sx, dx) + 20
        pts = [[sx, sy], [mx, sy], [mx, dy], [dx, dy]]
      } else {
        const sx = src.x + src.w
        const sy = src.y + src.h * outRatio
        const dx = dst.x
        const dy = dst.y + dst.h * inRatio
        if (Math.abs(sy - dy) < 2 && dst.rank === src.rank + 1) {
          pts = [[sx, sy], [dx, dy]]
        } else if (dst.rank > src.rank + 1) {
          const skipY = Math.max(minContentTop - 16, 10)
          const mx1 = sx + 18
          const mx2 = dx - 18
          pts = [[sx, sy], [mx1, sy], [mx1, skipY], [mx2, skipY], [mx2, dy], [dx, dy]]
        } else {
          const mx = sx + (dx - sx) * 0.5
          pts = [[sx, sy], [mx, sy], [mx, dy], [dx, dy]]
        }
      }
    } else {
      const sameRank = src.rank === dst.rank
      if (sameRank) {
        const sx = src.x + src.w * outRatio
        const sy = src.y + src.h
        const dx = dst.x + dst.w * inRatio
        const dy = dst.y + dst.h
        const my = Math.max(sy, dy) + 16
        pts = [[sx, sy], [sx, my], [dx, my], [dx, dy]]
      } else {
        const sx = src.x + src.w * outRatio
        const sy = src.y + src.h
        const dx = dst.x + dst.w * inRatio
        const dy = dst.y
        const my = sy + (dy - sy) * 0.5
        pts = Math.abs(sx - dx) < 2 ? [[sx, sy], [dx, dy]] : [[sx, sy], [sx, my], [dx, my], [dx, dy]]
      }
    }

    return {
      edge,
      index: idx,
      d: roundedOrthogonalPath(pts),
      labelPos: edge.label ? pointOnPolylineMid(pts) : null,
      backEdge: isBack
    }
  })

  const extraBackBottom = backBottomCount > 0 ? backBottomCount * 14 + (hasEdgeLabels ? 16 : 10) : 0
  const extraBackRight = backRightCount > 0 ? backRightCount * 14 + (hasEdgeLabels ? 36 : 12) : 0
  const width = Math.ceil(Math.max(180, maxContentRight + padX + extraBackRight))
  const height = Math.ceil(Math.max(68, maxContentBottom + padY + extraBackBottom))

  return { width, height, orientation, placed, nodeById, routedEdges }
}

export const DiagramView: React.FC<{
  node: Extract<InlineUiNode, { type: 'diagram' }>
  handlers: InlineUiHandlers
  style?: React.CSSProperties
}> = ({ node, handlers, style }) => {
  const uid = useId().replace(/:/g, '')
  const [localSelectedIdx, setLocalSelectedIdx] = useSharedViewState<number | null>(
    'node',
    null,
    (v): v is number | null => v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0)
  )

  const layout = useMemo(
    () => computeDiagramLayout(node.nodes, node.edges, node.zones.length > 0),
    [node.nodes, node.edges, node.zones.length]
  )

  if (node.nodes.length === 0) {
    return <div className="inline-ui__chart-empty">暂无架构节点</div>
  }

  const hasAnyInspectorData = node.nodes.some(n => n.detail || n.meta || n.file || n.ask)
  const activeIdx = node.selected
    ? node.selected.index
    : localSelectedIdx !== null && localSelectedIdx < node.nodes.length
      ? localSelectedIdx
      : null
  const activeNode = activeIdx !== null ? node.nodes[activeIdx] ?? null : null
  const interactiveNodes = Boolean(
    handlers.interactive && (node.selected || hasAnyInspectorData)
  )

  const selectNode = (pn: PlacedNode): void => {
    if (!interactiveNodes) return
    if (node.selected) {
      const value = node.selected.kind === 'number' ? pn.index : pn.node.id
      handlers.onSetVar(node.selected.variable, value)
    } else {
      setLocalSelectedIdx(prev => (prev === pn.index ? null : pn.index))
    }
  }

  const minSvgStyle: React.CSSProperties | undefined =
    layout.width > 420
      ? { minWidth: Math.min(layout.width, Math.max(360, Math.round(layout.width * 0.8))) }
      : undefined

  return (
    <div className="inline-ui__diagram inline-ui__item" style={style}>
      <div className="inline-ui__diagram-canvas">
        <svg
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          style={minSvgStyle}
          className="inline-ui__diagram-svg"
          role="img"
          aria-label="组件结构图"
        >
          <defs>
            <marker id={`diag-arrow-${uid}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
              <path d="M 1 2 L 8 5 L 1 8 z" className="inline-ui__diagram-arrowhead" />
            </marker>
            <marker id={`diag-arrow-active-${uid}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
              <path d="M 1 2 L 8 5 L 1 8 z" className="inline-ui__diagram-arrowhead--active" />
            </marker>
          </defs>

          {node.zones.map((zone, zi) => {
            const members = zone.nodeIds
              .map(id => layout.nodeById.get(id))
              .filter((p): p is PlacedNode => Boolean(p))
            if (members.length === 0) return null
            const minX = Math.min(...members.map(m => m.x)) - 10
            const minY = Math.min(...members.map(m => m.y)) - 20
            const maxX = Math.max(...members.map(m => m.x + m.w)) + 10
            const maxY = Math.max(...members.map(m => m.y + m.h)) + 10
            return (
              <g key={`zone-${zi}`}>
                <rect
                  x={minX}
                  y={minY}
                  width={maxX - minX}
                  height={maxY - minY}
                  rx={10}
                  className="inline-ui__diagram-zone"
                />
                <text x={minX + 9} y={minY + 13} className="inline-ui__diagram-zone-label">
                  {zone.label}
                </text>
              </g>
            )
          })}

          {layout.routedEdges.map(re => {
            const isConnected =
              activeNode !== null &&
              (re.edge.from === activeNode.id || re.edge.to === activeNode.id)
            const edgeCls = [
              'inline-ui__diagram-edge',
              re.edge.style === 'dashed' || re.backEdge ? 'inline-ui__diagram-edge--dashed' : '',
              isConnected ? 'inline-ui__diagram-edge--active' : ''
            ]
              .filter(Boolean)
              .join(' ')
            const labelW = re.edge.label ? Math.max(24, estimateTextWidth(re.edge.label, 6, 10.5) + 10) : 0
            return (
              <g key={`edge-${re.index}`}>
                <path
                  d={re.d}
                  fill="none"
                  className={edgeCls}
                  markerEnd={`url(#${isConnected ? `diag-arrow-active-${uid}` : `diag-arrow-${uid}`})`}
                />
                {re.edge.label && re.labelPos && (
                  <g transform={`translate(${re.labelPos[0]}, ${re.labelPos[1]})`}>
                    <rect
                      x={-labelW / 2}
                      y={-8}
                      width={labelW}
                      height={16}
                      rx={4}
                      className="inline-ui__diagram-edge-bg"
                    />
                    <text x={0} y={3.5} textAnchor="middle" className="inline-ui__diagram-edge-label">
                      {re.edge.label}
                    </text>
                  </g>
                )}
              </g>
            )
          })}

          {layout.placed.map(pn => {
            const isSelected = activeIdx === pn.index
            const tierClass = `inline-ui__diagram-node--${pn.node.tier}`
            const nodeCls = [
              'inline-ui__diagram-node',
              tierClass,
              isSelected ? 'inline-ui__diagram-node--selected' : '',
              interactiveNodes ? 'inline-ui__diagram-node--interactive' : ''
            ]
              .filter(Boolean)
              .join(' ')
            const centerX = pn.x + pn.w / 2
            const hasTagOrSub = Boolean(pn.node.tag) || pn.lines.length > 0
            const contentH = (pn.node.tag ? 13 : 0) + 16 + pn.lines.length * 13
            const topY = pn.y + (pn.h - contentH) / 2
            const tagY = topY + 9.5
            const labelY = hasTagOrSub ? topY + (pn.node.tag ? 13 : 0) + 12.5 : pn.y + pn.h / 2 + 4.5
            const subStartY = labelY + 13.5
            return (
              <g
                key={pn.node.id}
                className={nodeCls}
                role={interactiveNodes ? 'button' : undefined}
                tabIndex={interactiveNodes ? 0 : undefined}
                aria-pressed={interactiveNodes ? isSelected : undefined}
                aria-label={pn.node.label}
                onClick={interactiveNodes ? () => selectNode(pn) : undefined}
                onKeyDown={
                  interactiveNodes
                    ? e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          selectNode(pn)
                        }
                      }
                    : undefined
                }
              >
                <rect x={pn.x} y={pn.y} width={pn.w} height={pn.h} rx={8} className="inline-ui__diagram-box" />
                {pn.node.tag && (
                  <text x={centerX} y={tagY} textAnchor="middle" className="inline-ui__diagram-tag">
                    {pn.node.tag}
                  </text>
                )}
                <text x={centerX} y={labelY} textAnchor="middle" className="inline-ui__diagram-label">
                  {pn.node.label}
                </text>
                {pn.lines.map((line, li) => (
                  <text
                    key={li}
                    x={centerX}
                    y={subStartY + li * 13}
                    textAnchor="middle"
                    className="inline-ui__diagram-sub"
                  >
                    {line}
                  </text>
                ))}
              </g>
            )
          })}
        </svg>
      </div>

      {activeNode && (activeNode.detail || activeNode.meta || activeNode.file || activeNode.ask) && (
        <DiagramNodeInspector activeNode={activeNode} handlers={handlers} />
      )}
    </div>
  )
}

const DiagramNodeInspector: React.FC<{
  activeNode: InlineUiDiagramNode
  handlers: InlineUiHandlers
}> = ({ activeNode, handlers }) => {
  const [sourceOpen, setSourceOpen] = useState(false)
  const sourceId = useId()
  useEffect(() => {
    setSourceOpen(false)
  }, [activeNode.id, activeNode.file])

  const canLoadSource = Boolean(activeNode.file && handlers.interactive && handlers.onLoadSourceSlice)
  const sourceState = useWorkspaceSourceSlice(
    activeNode.file,
    sourceOpen,
    handlers.interactive,
    handlers.onLoadSourceSlice
  )

  return (
    <div className="inline-ui__diagram-inspector" role="region" aria-label={activeNode.label}>
      <div className="inline-ui__diagram-inspector-head">
        <div className="inline-ui__diagram-inspector-title">
          <strong>{activeNode.label}</strong>
          {activeNode.tag && <span className="inline-ui__badge inline-ui__badge--neutral">{activeNode.tag}</span>}
          {activeNode.meta && <span className="inline-ui__walk-meta">{activeNode.meta}</span>}
        </div>
        {activeNode.file && (
          canLoadSource ? (
            <button
              type="button"
              className={`inline-ui__diagram-file inline-ui__diagram-file-btn${sourceOpen ? ' is-open' : ''}`}
              aria-expanded={sourceOpen}
              aria-controls={sourceId}
              title="点击查看源码片段"
              onClick={() => setSourceOpen(prev => !prev)}
            >
              <span className="inline-ui__chevron" aria-hidden="true" />
              <code>{activeNode.file}</code>
            </button>
          ) : (
            <code className="inline-ui__diagram-file">{activeNode.file}</code>
          )
        )}
      </div>
      {activeNode.detail && (
        <p className="inline-ui__diagram-inspector-detail">{renderRichText(activeNode.detail)}</p>
      )}
      {canLoadSource && sourceOpen && (
        <div className="inline-ui__walk-source is-open">
          <InlineUiSourcePreviewBody id={sourceId} state={sourceState} />
        </div>
      )}
      {handlers.interactive && activeNode.ask && (
        <div className="inline-ui__diagram-inspector-actions">
          <Button
            label="深入讲讲这个节点"
            variant="secondary"
            size="sm"
            onClick={() => handlers.onAsk({ label: `节点：${activeNode.label}`, prompt: activeNode.ask! })}
          />
        </div>
      )}
    </div>
  )
}
