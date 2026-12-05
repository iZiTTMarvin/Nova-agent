import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { type InlineUiNode } from '../../../shared/inline-ui/inlineUiLanguage'

const SERIES_PALETTE = [
  'var(--inline-ui-series-1, #2563eb)',
  'var(--inline-ui-series-2, #059669)',
  'var(--inline-ui-series-3, #d97706)',
  'var(--inline-ui-series-4, #7c3aed)',
  'var(--inline-ui-series-5, #0891b2)',
  'var(--inline-ui-series-6, #dc2626)'
] as const

export function chartSeriesColor(index: number): string {
  return SERIES_PALETTE[index % SERIES_PALETTE.length]
}

function seriesGradId(prefix: string, index: number): string {
  return `${prefix}-area-${index}`
}

export function compactNumber(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${Number((value / 1e9).toFixed(1))}B`
  if (abs >= 1e6) return `${Number((value / 1e6).toFixed(1))}M`
  if (abs >= 1e4) return `${Number((value / 1e3).toFixed(1))}k`
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)))
}

export function fullNumber(value: number, unit?: string | null): string {
  const formatted = Number.isInteger(value)
    ? value.toLocaleString('en-US')
    : Number(value.toFixed(3)).toLocaleString('en-US')
  const cleanUnit = unit?.trim()
  if (!cleanUnit) return formatted
  return cleanUnit === '%' ? `${formatted}%` : `${formatted} ${cleanUnit}`
}

export function niceScale(
  rawMin: number,
  rawMax: number,
  targetTicks = 5
): { min: number; max: number; step: number; ticks: number[] } {
  let lo = rawMin
  let hi = rawMax
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    lo = 0
    hi = 1
  }
  if (lo > hi) {
    const tmp = lo
    lo = hi
    hi = tmp
  }
  if (lo === hi) {
    if (lo === 0) {
      hi = 1
    } else if (lo > 0) {
      lo = 0
    } else {
      hi = 0
    }
  }
  const range = hi - lo
  const rawStep = range / Math.max(1, targetTicks - 1)
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)))
  const residual = rawStep / magnitude
  const stepFactor = residual <= 1.2 ? 1 : residual <= 2.4 ? 2 : residual <= 5.5 ? 5 : 10
  const step = stepFactor * magnitude
  const min = Math.floor(lo / step) * step
  const max = Math.ceil(hi / step) * step
  const ticks: number[] = []
  const count = Math.min(12, Math.round((max - min) / step))
  for (let i = 0; i <= count; i += 1) {
    const t = Number((min + i * step).toPrecision(12))
    ticks.push(Object.is(t, -0) ? 0 : t)
  }
  return { min, max: ticks[ticks.length - 1] ?? max, step, ticks }
}

export function useMeasuredWidth(fallbackWidth = 560): {
  hostRef: React.RefObject<HTMLDivElement | null>
  width: number
} {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(fallbackWidth)

  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    const update = (next: number): void => {
      if (next > 0) {
        const rounded = Math.round(next)
        setWidth(prev => (Math.abs(prev - rounded) > 1 ? rounded : prev))
      }
    }
    update(el.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect
      if (rect) update(rect.width)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return { hostRef, width }
}

function chartStagger(index: number): React.CSSProperties {
  return { '--inline-ui-i': index } as React.CSSProperties
}

export const BarsView: React.FC<{ node: Extract<InlineUiNode, { type: 'bars' }>; style?: React.CSSProperties }> = ({ node, style }) => {
  const max = node.items.reduce((acc, item) => (item.value !== null && item.value > acc ? item.value : acc), 0)
  return (
    <div className="inline-ui__bars inline-ui__item" style={style}>
      {node.items.map((item, i) => {
        const ratio = item.value !== null && max > 0 ? Math.max(0, Math.min(1, item.value / max)) : 0
        return (
          <div key={i} className="inline-ui__bars-row" style={chartStagger(i)}>
            <span className="inline-ui__bars-label" title={item.label}>{item.label}</span>
            <div className="inline-ui__bars-track">
              <div className="inline-ui__bars-fill" style={{ width: `${ratio * 100}%` }} />
            </div>
            <span className="inline-ui__bars-value">
              {item.display}
            </span>
          </div>
        )
      })}
    </div>
  )
}

interface TooltipState {
  index: number
  leftPct: number
  topPx: number
}

function buildLineSegments(points: readonly (readonly [number, number] | null)[]): string[] {
  const paths: string[] = []
  let current: string[] = []
  for (const pt of points) {
    if (!pt) {
      if (current.length > 0) {
        paths.push(current.join(' '))
        current = []
      }
      continue
    }
    current.push(`${current.length === 0 ? 'M' : 'L'}${pt[0].toFixed(1)},${pt[1].toFixed(1)}`)
  }
  if (current.length > 0) paths.push(current.join(' '))
  return paths
}

interface BandPoint {
  x: number
  topY: number
  botY: number
}

function buildBandAreaSegments(bands: readonly (BandPoint | null)[]): string[] {
  const paths: string[] = []
  let run: BandPoint[] = []
  const flush = (): void => {
    if (run.length < 2) {
      run = []
      return
    }
    const top = run.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.topY.toFixed(1)}`).join(' ')
    const bot = [...run].reverse().map(pt => `L${pt.x.toFixed(1)},${pt.botY.toFixed(1)}`).join(' ')
    paths.push(`${top} ${bot} Z`)
    run = []
  }
  for (const pt of bands) {
    if (!pt) flush()
    else run.push(pt)
  }
  flush()
  return paths
}

function computeXLabelStep(labels: readonly string[], plotWidth: number): number {
  if (labels.length <= 1 || plotWidth <= 0) return 1
  const maxChars = labels.reduce((m, s) => Math.max(m, s.length), 0)
  const slotWidth = Math.max(28, Math.min(96, maxChars * 8 + 14))
  return Math.max(1, Math.ceil((labels.length * slotWidth) / plotWidth))
}

export const ChartView: React.FC<{ node: Extract<InlineUiNode, { type: 'chart' }>; style?: React.CSSProperties }> = ({ node, style }) => {
  const uid = useId().replace(/:/g, '')
  const { hostRef, width } = useMeasuredWidth(560)
  const [tooltip, setTooltip] = useState<TooltipState | null>(null)
  const { labels, series, kind, unit } = node
  const stacked = Boolean(node.stacked)

  if (labels.length === 0 || series.length === 0) {
    return <div className="inline-ui__chart-empty">暂无图表数据</div>
  }

  const showLegend = series.length > 1 || kind === 'line' || kind === 'area'
  const activeIdx = tooltip && tooltip.index >= 0 && tooltip.index < labels.length ? tooltip.index : null

  const legendEl = showLegend && (
    <div className="inline-ui__chart-legend">
      {series.map((s, si) => (
        <span key={si} className="inline-ui__chart-legend-item">
          <span className="inline-ui__chart-dot" style={{ background: chartSeriesColor(si) }} />
          <span>{s.name}</span>
        </span>
      ))}
    </div>
  )

  const tooltipEl = activeIdx !== null && tooltip && (
    <div
      className="inline-ui__chart-tooltip"
      role="status"
      style={{
        left: `${Math.min(82, Math.max(18, tooltip.leftPct))}%`,
        top: `${Math.max(8, tooltip.topPx)}px`
      }}
    >
      <div className="inline-ui__chart-tooltip-title">{labels[activeIdx]}</div>
      {series.map((s, si) => {
        const val = s.values[activeIdx]
        return (
          <div key={si} className="inline-ui__chart-tooltip-row">
            <span className="inline-ui__chart-dot" style={{ background: chartSeriesColor(si) }} />
            <span className="inline-ui__chart-tooltip-name">{s.name}</span>
            <span className="inline-ui__chart-tooltip-val">
              {val === null || val === undefined ? '—' : fullNumber(val, unit)}
            </span>
          </div>
        )
      })}
    </div>
  )

  if (kind === 'hbar') {
    let rawMin = 0
    let rawMax = 0
    for (let i = 0; i < labels.length; i += 1) {
      if (stacked) {
        let posSum = 0
        let negSum = 0
        for (const s of series) {
          const v = s.values[i]
          if (typeof v !== 'number') continue
          if (v >= 0) posSum += v
          else negSum += v
        }
        rawMax = Math.max(rawMax, posSum)
        rawMin = Math.min(rawMin, negSum)
      } else {
        for (const s of series) {
          const v = s.values[i]
          if (typeof v !== 'number') continue
          rawMax = Math.max(rawMax, v)
          rawMin = Math.min(rawMin, v)
        }
      }
    }
    const scale = niceScale(rawMin, rawMax, 5)
    const span = scale.max - scale.min || 1
    const maxLabelChars = labels.reduce((m, s) => Math.max(m, s.length), 2)
    const padL = Math.min(148, Math.max(64, maxLabelChars * 8 + 16))
    const padR = 24
    const padT = 10
    const padB = 26
    const rowHeight = stacked || series.length === 1 ? 30 : Math.min(54, 14 + series.length * 14)
    const plotW = Math.max(120, width - padL - padR)
    const plotH = Math.max(40, labels.length * rowHeight)
    const svgH = padT + plotH + padB
    const xOf = (v: number): number => padL + ((v - scale.min) / span) * plotW
    const zeroX = xOf(0)

    return (
      <div className="inline-ui__chart inline-ui__item" ref={hostRef} style={style} onMouseLeave={() => setTooltip(null)}>
        {legendEl}
        <div className="inline-ui__chart-canvas">
          <svg
            viewBox={`0 0 ${width} ${svgH}`}
            className="inline-ui__chart-svg"
            style={{ height: svgH }}
            role="img"
            aria-label="水平柱状图"
          >
            {scale.ticks.map((tick, ti) => {
              const tx = xOf(tick)
              return (
                <g key={ti}>
                  <line
                    x1={tx}
                    y1={padT}
                    x2={tx}
                    y2={padT + plotH}
                    className={tick === 0 ? 'inline-ui__chart-axis' : 'inline-ui__chart-grid'}
                  />
                  <text x={tx} y={padT + plotH + 16} textAnchor="middle" className="inline-ui__chart-tick">
                    {compactNumber(tick)}
                  </text>
                </g>
              )
            })}
            {labels.map((label, ci) => {
              const rowY = padT + ci * rowHeight
              const isHover = activeIdx === ci
              let posAcc = 0
              let negAcc = 0
              return (
                <g
                  key={ci}
                  onMouseEnter={() => setTooltip({ index: ci, leftPct: 50, topPx: Math.max(4, rowY - 6) })}
                >
                  {isHover && (
                    <rect
                      x={padL}
                      y={rowY + 1}
                      width={plotW}
                      height={rowHeight - 2}
                      rx={4}
                      className="inline-ui__chart-hoverband"
                    />
                  )}
                  <text
                    x={padL - 8}
                    y={rowY + rowHeight / 2 + 4}
                    textAnchor="end"
                    className="inline-ui__chart-label"
                  >
                    {label.length > 14 ? `${label.slice(0, 13)}…` : label}
                  </text>
                  {series.map((s, si) => {
                    const v = s.values[ci]
                    if (v === null || v === undefined) return null
                    if (stacked) {
                      const barH = Math.max(10, Math.min(18, rowHeight - 10))
                      const y = rowY + (rowHeight - barH) / 2
                      const startVal = v >= 0 ? posAcc : negAcc + v
                      const endVal = v >= 0 ? posAcc + v : negAcc
                      if (v >= 0) posAcc += v
                      else negAcc += v
                      const bx = xOf(startVal)
                      const bw = Math.max(2, xOf(endVal) - bx)
                      return (
                        <rect
                          key={si}
                          x={bx}
                          y={y}
                          width={bw}
                          height={barH}
                          rx={2}
                          fill={chartSeriesColor(si)}
                          className="inline-ui__chart-bar"
                        />
                      )
                    }
                    const slotH = Math.max(6, (rowHeight - 10) / series.length - 2)
                    const totalGroupH = series.length * slotH + (series.length - 1) * 2
                    const y = rowY + (rowHeight - totalGroupH) / 2 + si * (slotH + 2)
                    const vx = xOf(v)
                    const bx = Math.min(vx, zeroX)
                    const bw = Math.max(2, Math.abs(vx - zeroX))
                    return (
                      <rect
                        key={si}
                        x={bx}
                        y={y}
                        width={bw}
                        height={slotH}
                        rx={3}
                        fill={chartSeriesColor(si)}
                        className="inline-ui__chart-bar"
                      />
                    )
                  })}
                </g>
              )
            })}
          </svg>
          {tooltipEl}
        </div>
      </div>
    )
  }

  // 'bar' | 'line' | 'area'
  let rawMin = 0
  let rawMax = 0
  let hasNonZeroMin = false
  for (let i = 0; i < labels.length; i += 1) {
    if ((kind === 'bar' || kind === 'area') && stacked) {
      if (kind === 'bar') {
        let pos = 0
        let neg = 0
        for (const s of series) {
          const v = s.values[i]
          if (typeof v !== 'number') continue
          if (v >= 0) pos += v
          else neg += v
        }
        rawMax = Math.max(rawMax, pos)
        rawMin = Math.min(rawMin, neg)
      } else {
        let running = 0
        for (const s of series) {
          const v = s.values[i]
          if (typeof v !== 'number') continue
          running += v
          rawMax = Math.max(rawMax, running)
          rawMin = Math.min(rawMin, running)
        }
      }
    } else {
      for (const s of series) {
        const v = s.values[i]
        if (typeof v !== 'number') continue
        if (!hasNonZeroMin && kind !== 'bar') {
          rawMin = v
          rawMax = v
          hasNonZeroMin = true
        } else {
          rawMin = Math.min(rawMin, v)
          rawMax = Math.max(rawMax, v)
        }
      }
    }
  }
  if (kind !== 'bar' && !(kind === 'area' && stacked) && rawMin > 0 && rawMin / (rawMax || 1) < 0.35) rawMin = 0

  const scale = niceScale(rawMin, rawMax, 5)
  const span = scale.max - scale.min || 1
  const padL = 46
  const padR = 16
  const padT = 14
  const padB = 28
  const svgH = 228
  const plotW = Math.max(120, width - padL - padR)
  const plotH = svgH - padT - padB
  const yOf = (v: number): number => padT + ((scale.max - v) / span) * plotH
  const zeroY = Math.min(padT + plotH, Math.max(padT, yOf(0)))
  const labelStep = computeXLabelStep(labels, plotW)

  const xCenterOf = (ci: number): number => {
    if (kind === 'bar') {
      return padL + ((ci + 0.5) / labels.length) * plotW
    }
    return labels.length === 1
      ? padL + plotW / 2
      : padL + (ci / (labels.length - 1)) * plotW
  }

  return (
    <div className="inline-ui__chart inline-ui__item" ref={hostRef} style={style} onMouseLeave={() => setTooltip(null)}>
      {legendEl}
      <div className="inline-ui__chart-canvas">
        <svg
          viewBox={`0 0 ${width} ${svgH}`}
          className="inline-ui__chart-svg"
          style={{ height: svgH }}
          role="img"
          aria-label="数据图表"
        >
          {kind === 'area' && (
            <defs>
              {series.map((_, si) => (
                <linearGradient key={si} id={seriesGradId(uid, si)} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={chartSeriesColor(si)} stopOpacity="0.28" />
                  <stop offset="100%" stopColor={chartSeriesColor(si)} stopOpacity="0.02" />
                </linearGradient>
              ))}
            </defs>
          )}
          {scale.ticks.map((tick, ti) => {
            const ty = yOf(tick)
            return (
              <g key={ti}>
                <line
                  x1={padL}
                  y1={ty}
                  x2={padL + plotW}
                  y2={ty}
                  className={tick === 0 ? 'inline-ui__chart-axis' : 'inline-ui__chart-grid'}
                />
                <text x={padL - 8} y={ty + 4} textAnchor="end" className="inline-ui__chart-tick">
                  {compactNumber(tick)}
                </text>
              </g>
            )
          })}
          {labels.map((label, ci) => {
            if (ci % labelStep !== 0 && ci !== labels.length - 1) return null
            const cx = xCenterOf(ci)
            return (
              <text key={ci} x={cx} y={padT + plotH + 18} textAnchor="middle" className="inline-ui__chart-label">
                {label.length > 10 ? `${label.slice(0, 9)}…` : label}
              </text>
            )
          })}
          {activeIdx !== null && (
            kind === 'bar' ? (
              <rect
                x={padL + (activeIdx / labels.length) * plotW + 2}
                y={padT}
                width={Math.max(4, plotW / labels.length - 4)}
                height={plotH}
                rx={4}
                className="inline-ui__chart-hoverband"
              />
            ) : (
              <line
                x1={xCenterOf(activeIdx)}
                y1={padT}
                x2={xCenterOf(activeIdx)}
                y2={padT + plotH}
                className="inline-ui__chart-crosshair"
              />
            )
          )}
          {kind === 'bar' && labels.map((_, ci) => {
            const colW = plotW / labels.length
            const colX = padL + ci * colW
            if (stacked) {
              const barW = Math.min(34, Math.max(8, colW * 0.54))
              const bx = colX + (colW - barW) / 2
              let posAcc = 0
              let negAcc = 0
              return (
                <g key={ci}>
                  {series.map((s, si) => {
                    const v = s.values[ci]
                    if (v === null || v === undefined) return null
                    const topVal = v >= 0 ? posAcc + v : negAcc
                    const botVal = v >= 0 ? posAcc : negAcc + v
                    if (v >= 0) posAcc += v
                    else negAcc += v
                    const yTop = yOf(topVal)
                    const bh = Math.max(2, yOf(botVal) - yTop)
                    return (
                      <rect
                        key={si}
                        x={bx}
                        y={yTop}
                        width={barW}
                        height={bh}
                        rx={2}
                        fill={chartSeriesColor(si)}
                        className="inline-ui__chart-bar"
                      />
                    )
                  })}
                </g>
              )
            }
            const groupW = Math.min(48, Math.max(10, colW * 0.68))
            const barW = Math.max(4, (groupW - (series.length - 1) * 2) / series.length)
            const gx = colX + (colW - (barW * series.length + (series.length - 1) * 2)) / 2
            return (
              <g key={ci}>
                {series.map((s, si) => {
                  const v = s.values[ci]
                  if (v === null || v === undefined) return null
                  const vy = yOf(v)
                  const by = Math.min(vy, zeroY)
                  const bh = Math.max(2, Math.abs(vy - zeroY))
                  return (
                    <rect
                      key={si}
                      x={gx + si * (barW + 2)}
                      y={by}
                      width={barW}
                      height={bh}
                      rx={3}
                      fill={chartSeriesColor(si)}
                      className="inline-ui__chart-bar"
                    />
                  )
                })}
              </g>
            )
          })}
          {kind !== 'bar' && (() => {
            const runningTotals = new Array<number>(labels.length).fill(0)
            return series.map((s, si) => {
              const bands: (BandPoint | null)[] = []
              const pts: (readonly [number, number] | null)[] = []
              for (let ci = 0; ci < labels.length; ci += 1) {
                const v = s.values[ci]
                if (v === null || v === undefined) {
                  bands.push(null)
                  pts.push(null)
                  continue
                }
                const x = xCenterOf(ci)
                if (kind === 'area' && stacked) {
                  const botVal = runningTotals[ci]
                  const topVal = botVal + v
                  runningTotals[ci] = topVal
                  const topY = yOf(topVal)
                  bands.push({ x, topY, botY: yOf(botVal) })
                  pts.push([x, topY])
                } else {
                  const topY = yOf(v)
                  bands.push({ x, topY, botY: zeroY })
                  pts.push([x, topY])
                }
              }
              const color = chartSeriesColor(si)
              return (
                <g key={si}>
                  {kind === 'area' && buildBandAreaSegments(bands).map((d, di) => (
                    <path key={`a-${di}`} d={d} fill={`url(#${seriesGradId(uid, si)})`} />
                  ))}
                  {buildLineSegments(pts).map((d, di) => (
                    <path
                      key={`l-${di}`}
                      d={d}
                      fill="none"
                      stroke={color}
                      strokeWidth={2.2}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  ))}
                  {pts.map((pt, ci) => {
                    if (!pt) return null
                    const isActive = activeIdx === ci
                    if (!isActive && labels.length > 24) return null
                    return (
                      <circle
                        key={`d-${ci}`}
                        cx={pt[0]}
                        cy={pt[1]}
                        r={isActive ? 4.5 : 2.8}
                        fill={color}
                        stroke="var(--surface-card)"
                        strokeWidth={isActive ? 2 : 1.5}
                      />
                    )
                  })}
                </g>
              )
            })
          })()}
          {/* 悬停命中条：按索引捕获鼠标，不影响圆角柱体与折线 */}
          {labels.map((_, ci) => {
            const colW = plotW / labels.length
            const hx = kind === 'bar'
              ? padL + ci * colW
              : ci === 0
                ? padL - colW / 2
                : xCenterOf(ci) - (labels.length > 1 ? plotW / (labels.length - 1) / 2 : colW / 2)
            const hw = kind === 'bar' || labels.length === 1 ? colW : plotW / (labels.length - 1)
            const leftPct = (xCenterOf(ci) / width) * 100
            return (
              <rect
                key={`hit-${ci}`}
                x={Math.max(padL, hx)}
                y={padT}
                width={Math.min(plotW, hw)}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setTooltip({ index: ci, leftPct, topPx: 8 })}
              />
            )
          })}
        </svg>
        {tooltipEl}
      </div>
    </div>
  )
}

function arcPath(cx: number, cy: number, r: number, startAngle: number, endAngle: number): string {
  const x1 = cx + r * Math.cos(startAngle)
  const y1 = cy + r * Math.sin(startAngle)
  const x2 = cx + r * Math.cos(endAngle)
  const y2 = cy + r * Math.sin(endAngle)
  const large = endAngle - startAngle > Math.PI ? 1 : 0
  return `M${cx},${cy} L${x1.toFixed(2)},${y1.toFixed(2)} A${r},${r} 0 ${large} 1 ${x2.toFixed(2)},${y2.toFixed(2)} Z`
}

export const PieView: React.FC<{ node: Extract<InlineUiNode, { type: 'pie' }>; style?: React.CSSProperties }> = ({ node, style }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const total = useMemo(() => node.items.reduce((sum, item) => sum + item.value, 0), [node.items])
  const activeHoverIdx = hoverIdx !== null && hoverIdx >= 0 && hoverIdx < node.items.length ? hoverIdx : null

  if (node.items.length === 0 || total <= 0) {
    return <div className="inline-ui__chart-empty">暂无占比数据</div>
  }

  let cursor = -Math.PI / 2
  const cx = 80
  const cy = 80
  const r = 68

  return (
    <div className="inline-ui__pie inline-ui__item" style={style}>
      <svg viewBox="0 0 160 160" className="inline-ui__pie-svg" role="img" aria-label={node.donut ? '环形图' : '饼图'}>
        {node.items.map((item, i) => {
          const slice = (item.value / total) * Math.PI * 2
          const start = cursor
          cursor += slice
          const active = activeHoverIdx === i
          const fill = chartSeriesColor(i)
          if (slice >= Math.PI * 2 - 1e-4) {
            return (
              <circle
                key={i}
                cx={cx}
                cy={cy}
                r={active ? r + 3 : r}
                fill={fill}
                onMouseEnter={() => setHoverIdx(i)}
                onMouseLeave={() => setHoverIdx(null)}
              />
            )
          }
          return (
            <path
              key={i}
              d={arcPath(cx, cy, active ? r + 3 : r, start, start + slice)}
              fill={fill}
              stroke="var(--surface-card)"
              strokeWidth={1.8}
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
            />
          )
        })}
        {node.donut && (
          <>
            <circle cx={cx} cy={cy} r={38} fill="var(--surface-card)" />
            <text x={cx} y={cy - 2} textAnchor="middle" className="inline-ui__pie-center-val">
              {activeHoverIdx !== null ? `${Math.round((node.items[activeHoverIdx].value / total) * 100)}%` : compactNumber(total)}
            </text>
            <text x={cx} y={cy + 13} textAnchor="middle" className="inline-ui__pie-center-sub">
              {activeHoverIdx !== null ? node.items[activeHoverIdx].label.slice(0, 8) : node.unit ?? '合计'}
            </text>
          </>
        )}
      </svg>
      <div className="inline-ui__pie-legend">
        {node.items.map((item, i) => {
          const pct = Math.round((item.value / total) * 100)
          return (
            <div
              key={i}
              className={`inline-ui__pie-row${activeHoverIdx === i ? ' inline-ui__pie-row--active' : ''}`}
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
            >
              <span className="inline-ui__chart-dot" style={{ background: chartSeriesColor(i) }} />
              <span className="inline-ui__pie-label">{item.label}</span>
              <span className="inline-ui__pie-pct">{pct}%</span>
              <span className="inline-ui__pie-val">
                {item.display}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
