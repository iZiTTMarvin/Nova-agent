import React, { useId, useState } from 'react'
import { type InlineUiNode } from '../../../shared/inline-ui/inlineUiLanguage'
import { chartSeriesColor, compactNumber, niceScale, useMeasuredWidth } from './inlineUiCharts'

function buildPlotPaths(
  points: readonly (readonly [number, number | null])[],
  xOf: (x: number) => number,
  yOf: (y: number) => number,
  yMin: number,
  yMax: number,
  zeroY: number,
  wantArea: boolean,
  breaks?: readonly number[]
): { strokes: string[]; areas: string[] } {
  const strokes: string[] = []
  const areas: string[] = []
  const spanY = Math.max(1e-9, yMax - yMin)
  const clampPad = spanY * 1.5
  const breakSet = breaks && breaks.length > 0 ? new Set(breaks) : null
  let run: [number, number][] = []
  let prevY: number | null = null

  const flush = (): void => {
    if (run.length >= 2) {
      strokes.push(run.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt[0].toFixed(1)},${pt[1].toFixed(1)}`).join(' '))
      if (wantArea) {
        const first = run[0]
        const last = run[run.length - 1]
        areas.push(
          `${strokes[strokes.length - 1]} L${last[0].toFixed(1)},${zeroY.toFixed(1)} L${first[0].toFixed(1)},${zeroY.toFixed(1)} Z`
        )
      }
    }
    run = []
  }

  for (let i = 0; i < points.length; i += 1) {
    const [x, y] = points[i]
    if (y === null || !Number.isFinite(y) || y < yMin - clampPad || y > yMax + clampPad) {
      flush()
      prevY = null
      continue
    }
    if (prevY !== null && ((prevY < yMin && y > yMax) || (prevY > yMax && y < yMin))) {
      flush()
    }
    run.push([xOf(x), yOf(y)])
    prevY = y
    if (breakSet?.has(i)) {
      flush()
      prevY = null
    }
  }
  flush()
  return { strokes, areas }
}

export const PlotView: React.FC<{ node: Extract<InlineUiNode, { type: 'plot' }>; style?: React.CSSProperties }> = ({ node, style }) => {
  const uid = useId().replace(/:/g, '')
  const { hostRef, width } = useMeasuredWidth(560)
  const [hoverXIdx, setHoverXIdx] = useState<number | null>(null)
  const { xMin, xMax, yMin, yMax, series, unit } = node

  if (series.length === 0 || !(xMax > xMin) || !(yMax > yMin)) {
    return <div className="inline-ui__chart-empty">暂无函数曲线数据</div>
  }

  const xScale = niceScale(xMin, xMax, 6)
  const yScale = niceScale(yMin, yMax, 5)
  const padL = 46
  const padR = 16
  const padT = 14
  const padB = 28
  const svgH = 240
  const plotW = Math.max(120, width - padL - padR)
  const plotH = svgH - padT - padB

  const xOf = (x: number): number => padL + ((x - xMin) / (xMax - xMin)) * plotW
  const yOf = (y: number): number => padT + ((yMax - y) / (yMax - yMin)) * plotH
  const zeroY = Math.min(padT + plotH, Math.max(padT, yOf(0)))

  const sampleCount = series[0]?.points.length ?? 0
  const activePointIdx = hoverXIdx !== null && hoverXIdx >= 0 && hoverXIdx < sampleCount ? hoverXIdx : null
  const activeX = activePointIdx !== null ? series[0].points[activePointIdx]?.[0] ?? null : null

  const handleMouseMove = (event: React.MouseEvent<SVGRectElement>): void => {
    if (sampleCount <= 1) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
    setHoverXIdx(Math.round(ratio * (sampleCount - 1)))
  }

  return (
    <div className="inline-ui__plot inline-ui__item" ref={hostRef} style={style} onMouseLeave={() => setHoverXIdx(null)}>
      <div className="inline-ui__chart-legend">
        {series.map((s, si) => (
          <span key={si} className="inline-ui__chart-legend-item">
            <span className="inline-ui__chart-dot" style={{ background: chartSeriesColor(si) }} />
            <span>{s.name}</span>
            {s.expr && s.expr !== s.name && <code className="inline-ui__plot-expr">{s.expr}</code>}
          </span>
        ))}
      </div>
      <div className="inline-ui__chart-canvas">
        <svg viewBox={`0 0 ${width} ${svgH}`} className="inline-ui__chart-svg" style={{ height: svgH }} role="img" aria-label="数学函数曲线图">
          <defs>
            <clipPath id={`plot-clip-${uid}`}>
              <rect x={padL} y={padT} width={plotW} height={plotH} />
            </clipPath>
            {series.map((s, si) => (
              s.area ? (
                <linearGradient key={si} id={`plot-grad-${uid}-${si}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={chartSeriesColor(si)} stopOpacity="0.24" />
                  <stop offset="100%" stopColor={chartSeriesColor(si)} stopOpacity="0.02" />
                </linearGradient>
              ) : null
            ))}
          </defs>
          {yScale.ticks.map((tick, ti) => {
            if (tick < yMin - 1e-6 || tick > yMax + 1e-6) return null
            const ty = yOf(tick)
            return (
              <g key={`y-${ti}`}>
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
          {xScale.ticks.map((tick, ti) => {
            if (tick < xMin - 1e-6 || tick > xMax + 1e-6) return null
            const tx = xOf(tick)
            return (
              <g key={`x-${ti}`}>
                <line
                  x1={tx}
                  y1={padT}
                  x2={tx}
                  y2={padT + plotH}
                  className={tick === 0 ? 'inline-ui__chart-axis' : 'inline-ui__chart-grid'}
                />
                <text x={tx} y={padT + plotH + 18} textAnchor="middle" className="inline-ui__chart-tick">
                  {compactNumber(tick)}
                </text>
              </g>
            )
          })}
          <g clipPath={`url(#plot-clip-${uid})`}>
            {series.map((s, si) => {
              const color = chartSeriesColor(si)
              const { strokes, areas } = buildPlotPaths(s.points, xOf, yOf, yMin, yMax, zeroY, s.area, s.breaks)
              return (
                <g key={si}>
                  {areas.map((d, ai) => (
                    <path key={`a-${ai}`} d={d} fill={`url(#plot-grad-${uid}-${si})`} />
                  ))}
                  {strokes.map((d, li) => (
                    <path
                      key={`l-${li}`}
                      d={d}
                      fill="none"
                      stroke={color}
                      strokeWidth={2.2}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  ))}
                </g>
              )
            })}
          </g>
          {activeX !== null && activePointIdx !== null && (
            <g>
              <line x1={xOf(activeX)} y1={padT} x2={xOf(activeX)} y2={padT + plotH} className="inline-ui__chart-crosshair" />
              {series.map((s, si) => {
                const pt = s.points[activePointIdx]
                if (!pt || pt[1] === null || pt[1] < yMin || pt[1] > yMax) return null
                return (
                  <circle
                    key={`p-${si}`}
                    cx={xOf(pt[0])}
                    cy={yOf(pt[1])}
                    r={4}
                    fill={chartSeriesColor(si)}
                    stroke="var(--surface-card)"
                    strokeWidth={1.8}
                  />
                )
              })}
            </g>
          )}
          <rect
            x={padL}
            y={padT}
            width={plotW}
            height={plotH}
            fill="transparent"
            onMouseMove={handleMouseMove}
          />
        </svg>
        {activeX !== null && activePointIdx !== null && (
          <div
            className="inline-ui__chart-tooltip"
            role="status"
            style={{
              left: `${Math.min(80, Math.max(20, (xOf(activeX) / width) * 100))}%`,
              top: '8px'
            }}
          >
            <div className="inline-ui__chart-tooltip-title">x = {Number(activeX.toFixed(3))}</div>
            {series.map((s, si) => {
              const y = s.points[activePointIdx]?.[1]
              return (
                <div key={si} className="inline-ui__chart-tooltip-row">
                  <span className="inline-ui__chart-dot" style={{ background: chartSeriesColor(si) }} />
                  <span className="inline-ui__chart-tooltip-name">{s.name}</span>
                  <span className="inline-ui__chart-tooltip-val">
                    {y === null || y === undefined ? '未定义' : `${Number(y.toFixed(3))}${unit ? ` ${unit}` : ''}`}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
