import React, { useMemo } from 'react'
import { type InlineUiNode, type InlineUiTableCell } from '../../../shared/inline-ui/inlineUiLanguage'
import { chartSeriesColor } from './inlineUiCharts'
import { renderRichText } from './inlineUiRichText'
import { useHandlers, useSharedViewState } from './inlineUiViewState'

type SortDir = 'asc' | 'desc' | null

function isSortState(value: unknown): value is { col: number | null; dir: SortDir } {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { col?: unknown; dir?: unknown }
  const colOk = candidate.col === null || (typeof candidate.col === 'number' && Number.isInteger(candidate.col) && candidate.col >= 0)
  const dirOk = candidate.dir === null || candidate.dir === 'asc' || candidate.dir === 'desc'
  return colOk && dirOk
}

function looksNumericCell(raw: string): number | null {
  const cleaned = raw.trim().replace(/^[$€¥£]/, '').replace(/,/g, '')
  const match = /^([-+]?\d+(?:\.\d+)?)(?:\s*(?:%|ms|s|KB|MB|GB|B|px))?$/i.exec(cleaned)
  if (!match) return null
  const num = Number(match[1])
  return Number.isFinite(num) ? num : null
}

function isNumericColumn(rows: readonly string[][], colIdx: number): boolean {
  let nonEmpty = 0
  for (const row of rows) {
    const cell = row[colIdx]?.trim() ?? ''
    if (!cell || cell === '—' || cell === '-') continue
    nonEmpty += 1
    if (looksNumericCell(cell) === null) return false
  }
  return nonEmpty > 0
}

function renderCellContent(raw: string, rich: InlineUiTableCell | null | undefined): React.ReactNode {
  if (!rich) return renderRichText(raw)
  if (rich.spark && rich.spark.length >= 2) {
    const min = Math.min(...rich.spark)
    const max = Math.max(...rich.spark)
    const span = max - min || 1
    const w = 56
    const h = 18
    const pts = rich.spark
      .map((v, i) => {
        const x = (i / (rich.spark!.length - 1)) * (w - 4) + 2
        const y = h - 3 - ((v - min) / span) * (h - 6)
        return `${x.toFixed(1)},${y.toFixed(1)}`
      })
      .join(' ')
    return (
      <span className="inline-ui__cell-spark">
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
          <polyline fill="none" stroke={chartSeriesColor(0)} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" points={pts} />
        </svg>
        {rich.text && <span>{renderRichText(rich.text)}</span>}
      </span>
    )
  }
  if (rich.bar !== undefined) {
    const denom = rich.max && rich.max > 0 ? rich.max : 100
    const pct = Math.max(0, Math.min(100, (rich.bar / denom) * 100))
    return (
      <span className="inline-ui__cell-bar">
        <span className="inline-ui__cell-bar-track">
          <span className="inline-ui__cell-bar-fill" style={{ width: `${pct}%` }} />
        </span>
        <span className="inline-ui__cell-bar-text">{rich.text}</span>
      </span>
    )
  }
  if (rich.delta !== undefined) {
    const cls = rich.deltaSign === 1
      ? 'inline-ui__cell-delta--up'
      : rich.deltaSign === -1
        ? 'inline-ui__cell-delta--down'
        : 'inline-ui__cell-delta--flat'
    return (
      <span className="inline-ui__cell-delta-wrap">
        {rich.text && <span>{renderRichText(rich.text)}</span>}
        <span className={`inline-ui__cell-delta ${cls}`}>{rich.delta}</span>
      </span>
    )
  }
  if (rich.badge !== undefined) {
    return (
      <span className={`inline-ui__badge inline-ui__badge--${rich.tone ?? 'neutral'}`}>
        {rich.badge}
      </span>
    )
  }
  return renderRichText(rich.text)
}

export const TableView: React.FC<{ node: Extract<InlineUiNode, { type: 'table' }>; style?: React.CSSProperties }> = ({ node, style }) => {
  const { interactive } = useHandlers()
  const [{ col: sortCol, dir: sortDir }, setSortState] = useSharedViewState<{ col: number | null; dir: SortDir }>(
    'sort',
    { col: null, dir: null },
    isSortState
  )
  const sortable = node.sortable !== false && node.rows.length > 1

  const numericCols = useMemo(
    () => node.headers.map((_, ci) => isNumericColumn(node.rows, ci)),
    [node.headers, node.rows]
  )

  const orderedRows = useMemo(() => {
    const entries = node.rows.map((cells, origIdx) => ({
      cells,
      rich: node.richCells?.[origIdx] ?? null,
      origIdx
    }))
    if (sortCol === null || sortDir === null) return entries
    const mult = sortDir === 'asc' ? 1 : -1
    const numeric = numericCols[sortCol] ?? false
    return [...entries].sort((a, b) => {
      const av = a.cells[sortCol] ?? ''
      const bv = b.cells[sortCol] ?? ''
      if (numeric) {
        const an = looksNumericCell(av)
        const bn = looksNumericCell(bv)
        if (an !== null && bn !== null) return (an - bn) * mult
      }
      return av.localeCompare(bv, 'zh-Hans') * mult
    })
  }, [node.rows, node.richCells, sortCol, sortDir, numericCols])

  const handleSort = (colIdx: number): void => {
    if (!sortable || !interactive) return
    setSortState(prev => {
      if (prev.col !== colIdx) return { col: colIdx, dir: 'asc' }
      if (prev.dir === 'asc') return { col: colIdx, dir: 'desc' }
      return { col: null, dir: null }
    })
  }

  return (
    <div className="inline-ui__table-wrap inline-ui__item" style={style}>
      <table className="inline-ui__table">
        {node.headers.length > 0 && (
          <thead>
            <tr>
              {node.headers.map((header, i) => {
                const isSorted = sortCol === i && sortDir !== null
                const arrow = isSorted ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''
                return (
                  <th key={i} className={numericCols[i] ? 'inline-ui__cell--num' : undefined}>
                    {sortable ? (
                      <button
                        type="button"
                        className="inline-ui__th-btn"
                        disabled={!interactive}
                        aria-sort={isSorted ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                        onClick={() => handleSort(i)}
                      >
                        <span>{header}</span>
                        {arrow && <span className="inline-ui__sort-ind">{arrow}</span>}
                      </button>
                    ) : (
                      header
                    )}
                  </th>
                )
              })}
            </tr>
          </thead>
        )}
        <tbody>
          {orderedRows.length === 0 ? (
            <tr>
              <td colSpan={Math.max(1, node.headers.length)} className="inline-ui__table-empty">
                {node.filteredEmpty ? '没有匹配的数据行' : '暂无表格数据'}
              </td>
            </tr>
          ) : (
            orderedRows.map(({ cells, rich, origIdx }) => (
              <tr key={origIdx} className={node.highlight === origIdx ? 'inline-ui__table-highlight' : undefined}>
                {cells.map((cell, j) => (
                  <td key={j} className={numericCols[j] ? 'inline-ui__cell--num' : undefined}>
                    {renderCellContent(cell, rich?.[j])}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  )
}
