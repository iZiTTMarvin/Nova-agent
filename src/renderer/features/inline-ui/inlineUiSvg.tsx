/**
 * Svg 受控交互图元：仅接受白名单颜色 token、几何路径与安全 transform，
 * 支持由 $var 驱动联动动画、宽拾取线条热区、分组热点与点击展开说明/追问。
 */
import React, { useId, useMemo, type CSSProperties } from 'react'
import { Button } from '@astryxdesign/core/Button'
import type {
  InlineUiNode,
  InlineUiSvgColor,
  InlineUiSvgShape,
  InlineUiSvgShapeMeta
} from '../../../shared/inline-ui/inlineUiLanguage'
import { renderRichText } from './inlineUiRichText'
import { useHandlers, useSharedViewState } from './inlineUiViewState'

type SvgNode = Extract<InlineUiNode, { type: 'svg' }>

interface SvgHotspot {
  readonly key: string
  readonly id: string | null
  readonly index: number
  readonly label: string | null
  readonly tip: string | null
  readonly ask: string | null
}

const COLOR_MAP: Readonly<Record<InlineUiSvgColor, string>> = {
  none: 'none',
  ink: 'var(--text-primary)',
  muted: 'var(--text-secondary)',
  faint: 'var(--text-muted)',
  surface: 'var(--surface-muted)',
  card: 'var(--surface-card)',
  accent: 'var(--accent-primary)',
  info: 'var(--inline-ui-series-1)',
  success: 'var(--accent-running)',
  warning: 'var(--accent-warning)',
  danger: 'var(--accent-error)',
  'accent-soft': 'var(--surface-brand)',
  'info-soft': 'color-mix(in srgb, var(--inline-ui-series-1) 14%, transparent)',
  'success-soft': 'var(--surface-success)',
  'warning-soft': 'var(--surface-warning)',
  'danger-soft': 'var(--surface-danger)',
  series1: 'var(--inline-ui-series-1)',
  series2: 'var(--inline-ui-series-2)',
  series3: 'var(--inline-ui-series-3)',
  series4: 'var(--inline-ui-series-4)',
  series5: 'var(--inline-ui-series-5)',
  series6: 'var(--inline-ui-series-6)'
}

function resolveColor(color: InlineUiSvgColor): string {
  return COLOR_MAP[color]
}

function resolveFillColor(color: InlineUiSvgColor): string {
  if (color === 'faint') return 'color-mix(in srgb, var(--text-primary) 7%, transparent)'
  if (color === 'muted') return 'color-mix(in srgb, var(--text-primary) 13%, transparent)'
  return COLOR_MAP[color]
}

const SOLID_WHITE_LABEL_FILLS = new Set<InlineUiSvgColor>([
  'info',
  'success',
  'danger',
  'series1',
  'series2',
  'series3',
  'series4',
  'series5',
  'series6'
])

// 深色主题下 --accent-primary 为 #ffffff，必须翻转前景为近黑以保证对比度
function resolveAutoLabelFill(bg: InlineUiSvgColor): string {
  if (bg === 'accent') return 'light-dark(#ffffff, #09090b)'
  if (SOLID_WHITE_LABEL_FILLS.has(bg)) return '#ffffff'
  if (bg === 'warning') return '#1c1406'
  if (bg === 'faint') return 'var(--text-muted)'
  if (bg === 'muted') return 'var(--text-secondary)'
  return 'var(--text-primary)'
}

function isInteractiveMeta(meta: InlineUiSvgShapeMeta): boolean {
  return meta.id !== null || meta.tip !== null || meta.ask !== null
}

function collectHotspots(shapes: readonly InlineUiSvgShape[], out: SvgHotspot[], prefix = ''): void {
  shapes.forEach((shape, idx) => {
    const key = prefix ? `${prefix}.${idx}` : String(idx)
    if (isInteractiveMeta(shape)) {
      out.push({
        key,
        id: shape.id,
        index: out.length,
        label: shape.label,
        tip: shape.tip,
        ask: shape.ask
      })
    }
    if (shape.type === 'group') {
      collectHotspots(shape.items, out, key)
    }
  })
}

const isNullableString = (v: unknown): v is string | null => v === null || typeof v === 'string'

export function SvgView({ node, style }: { node: SvgNode; style?: CSSProperties }): React.ReactElement {
  const { interactive, onSetVar, onAsk } = useHandlers()
  const rawId = useId()
  const arrowId = `iu-arrow-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`

  const hotspots = useMemo(() => {
    const list: SvgHotspot[] = []
    collectHotspots(node.shapes, list)
    return list
  }, [node.shapes])

  const namedHotspots = useMemo(
    () => hotspots.filter(h => (h.label !== null || h.id !== null) && (h.tip !== null || h.ask !== null || node.binding !== null)),
    [hotspots, node.binding]
  )

  const hotspotByKey = useMemo(() => new Map(hotspots.map(h => [h.key, h])), [hotspots])
  const [selectedKey, setSelectedKey] = useSharedViewState<string | null>('svg-sel', null, isNullableString)

  const activeHotspot = useMemo<SvgHotspot | null>(() => {
    if (node.binding !== null && node.active !== null) {
      if (node.binding.kind === 'string') {
        const byId = hotspots.find(h => h.id === node.active || h.label === node.active)
        if (byId) return byId
      } else if (typeof node.active === 'number') {
        const byIdx = hotspots[node.active]
        if (byIdx) return byIdx
      }
    }
    if (selectedKey !== null) {
      const found = hotspotByKey.get(selectedKey)
      if (found) return found
    }
    return hotspots.find(h => h.tip !== null) ?? null
  }, [hotspots, hotspotByKey, node.active, node.binding, selectedKey])

  const handleSelect = (hotspot: SvgHotspot): void => {
    if (!interactive) return
    setSelectedKey(hotspot.key)
    if (node.binding) {
      if (node.binding.kind === 'string' && hotspot.id !== null) {
        onSetVar(node.binding.variable, hotspot.id)
      } else if (node.binding.kind === 'number') {
        onSetVar(node.binding.variable, hotspot.index)
      }
    }
  }

  const renderShape = (shape: InlineUiSvgShape, key: string): React.ReactNode => {
    const hotspot = hotspotByKey.get(key) ?? null
    const isSelected = Boolean(
      shape.active || (hotspot !== null && activeHotspot !== null && hotspot.key === activeHotspot.key)
    )
    const clickable = interactive && hotspot !== null
    const interactiveProps = clickable
      ? {
          role: 'button' as const,
          tabIndex: 0,
          'aria-label': shape.label ?? shape.id ?? '图形元素',
          'aria-pressed': isSelected,
          onClick: (e: React.MouseEvent) => {
            e.stopPropagation()
            handleSelect(hotspot)
          },
          onKeyDown: (e: React.KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              e.stopPropagation()
              handleSelect(hotspot)
            }
          }
        }
      : {}
    const cls = `inline-ui__svg-shape${clickable ? ' is-clickable' : ''}${isSelected ? ' is-active' : ''}`

    if (shape.type === 'group') {
      return (
        <g
          key={key}
          transform={shape.transform ?? undefined}
          opacity={shape.opacity < 1 ? shape.opacity : undefined}
          className={`inline-ui__svg-group${clickable ? ' is-clickable' : ''}${isSelected ? ' is-active' : ''}`}
          {...interactiveProps}
        >
          {shape.items.map((child, idx) => renderShape(child, `${key}.${idx}`))}
        </g>
      )
    }

    switch (shape.type) {
      case 'rect': {
        const minSide = Math.min(shape.w, shape.h)
        const showLabel = shape.label !== null && shape.w >= 14 && shape.h >= 14
        return (
          <g key={key} className={cls} opacity={shape.opacity < 1 ? shape.opacity : undefined} {...interactiveProps}>
            <rect
              x={shape.x}
              y={shape.y}
              width={shape.w}
              height={shape.h}
              rx={shape.rx}
              fill={resolveFillColor(shape.fill)}
              stroke={isSelected && shape.stroke === 'none' ? 'var(--accent-primary)' : resolveColor(shape.stroke)}
              strokeWidth={isSelected ? Math.max(shape.strokeWidth, 2) : shape.strokeWidth}
            />
            {showLabel && (
              <text
                x={shape.x + shape.w / 2}
                y={shape.y + shape.h / 2}
                textAnchor="middle"
                dominantBaseline="central"
                className="inline-ui__svg-auto-label"
                style={minSide < 24 ? { fontSize: '10.5px' } : undefined}
                fill={resolveAutoLabelFill(shape.fill)}
              >
                {shape.label}
              </text>
            )}
          </g>
        )
      }
      case 'circle': {
        const showLabel = shape.label !== null && shape.r >= 9
        return (
          <g key={key} className={cls} opacity={shape.opacity < 1 ? shape.opacity : undefined} {...interactiveProps}>
            <circle
              cx={shape.cx}
              cy={shape.cy}
              r={shape.r}
              fill={resolveFillColor(shape.fill)}
              stroke={isSelected && shape.stroke === 'none' ? 'var(--accent-primary)' : resolveColor(shape.stroke)}
              strokeWidth={isSelected ? Math.max(shape.strokeWidth, 2) : shape.strokeWidth}
            />
            {showLabel && (
              <text
                x={shape.cx}
                y={shape.cy}
                textAnchor="middle"
                dominantBaseline="central"
                className="inline-ui__svg-auto-label"
                style={shape.r < 14 ? { fontSize: '10.5px' } : undefined}
                fill={resolveAutoLabelFill(shape.fill)}
              >
                {shape.label}
              </text>
            )}
          </g>
        )
      }
      case 'ellipse': {
        const showLabel = shape.label !== null && shape.rx >= 14 && shape.ry >= 10
        return (
          <g key={key} className={cls} opacity={shape.opacity < 1 ? shape.opacity : undefined} {...interactiveProps}>
            <ellipse
              cx={shape.cx}
              cy={shape.cy}
              rx={shape.rx}
              ry={shape.ry}
              fill={resolveFillColor(shape.fill)}
              stroke={isSelected && shape.stroke === 'none' ? 'var(--accent-primary)' : resolveColor(shape.stroke)}
              strokeWidth={isSelected ? Math.max(shape.strokeWidth, 2) : shape.strokeWidth}
            />
            {showLabel && (
              <text
                x={shape.cx}
                y={shape.cy}
                textAnchor="middle"
                dominantBaseline="central"
                className="inline-ui__svg-auto-label"
                fill={resolveAutoLabelFill(shape.fill)}
              >
                {shape.label}
              </text>
            )}
          </g>
        )
      }
      case 'line': {
        const midX = (shape.x1 + shape.x2) / 2
        const midY = (shape.y1 + shape.y2) / 2 - 7
        return (
          <g key={key} className={cls} opacity={shape.opacity < 1 ? shape.opacity : undefined} {...interactiveProps}>
            {clickable && (
              <line
                x1={shape.x1}
                y1={shape.y1}
                x2={shape.x2}
                y2={shape.y2}
                stroke="transparent"
                strokeWidth={14}
              />
            )}
            <line
              x1={shape.x1}
              y1={shape.y1}
              x2={shape.x2}
              y2={shape.y2}
              stroke={isSelected ? 'var(--accent-primary)' : resolveColor(shape.stroke)}
              strokeWidth={isSelected ? Math.max(shape.strokeWidth + 0.6, 2.4) : shape.strokeWidth}
              strokeDasharray={shape.dashed ? '5 4' : undefined}
              strokeLinecap="round"
              markerStart={shape.arrowStart ? `url(#${arrowId})` : undefined}
              markerEnd={shape.arrow ? `url(#${arrowId})` : undefined}
            />
            {shape.label !== null && (
              <text
                x={midX}
                y={midY}
                textAnchor="middle"
                dominantBaseline="central"
                className="inline-ui__svg-edge-label"
              >
                {shape.label}
              </text>
            )}
          </g>
        )
      }
      case 'path':
        return (
          <g key={key} className={cls} opacity={shape.opacity < 1 ? shape.opacity : undefined} {...interactiveProps}>
            {clickable && <path d={shape.d} fill="none" stroke="transparent" strokeWidth={14} />}
            <path
              d={shape.d}
              fill={resolveFillColor(shape.fill)}
              stroke={isSelected && shape.stroke !== 'none' ? 'var(--accent-primary)' : resolveColor(shape.stroke)}
              strokeWidth={isSelected ? Math.max(shape.strokeWidth + 0.6, 2.4) : shape.strokeWidth}
              strokeDasharray={shape.dashed ? '5 4' : undefined}
              strokeLinecap="round"
              strokeLinejoin="round"
              markerStart={shape.arrowStart ? `url(#${arrowId})` : undefined}
              markerEnd={shape.arrow ? `url(#${arrowId})` : undefined}
            />
          </g>
        )
      case 'polyline':
        return (
          <g key={key} className={cls} opacity={shape.opacity < 1 ? shape.opacity : undefined} {...interactiveProps}>
            {clickable && <polyline points={shape.points} fill="none" stroke="transparent" strokeWidth={14} />}
            <polyline
              points={shape.points}
              fill={resolveColor(shape.fill)}
              stroke={isSelected ? 'var(--accent-primary)' : resolveColor(shape.stroke)}
              strokeWidth={isSelected ? Math.max(shape.strokeWidth + 0.6, 2.4) : shape.strokeWidth}
              strokeDasharray={shape.dashed ? '5 4' : undefined}
              strokeLinecap="round"
              strokeLinejoin="round"
              markerStart={shape.arrowStart ? `url(#${arrowId})` : undefined}
              markerEnd={shape.arrow ? `url(#${arrowId})` : undefined}
            />
          </g>
        )
      case 'polygon':
        return (
          <polygon
            key={key}
            className={cls}
            points={shape.points}
            fill={resolveFillColor(shape.fill)}
            stroke={isSelected && shape.stroke === 'none' ? 'var(--accent-primary)' : resolveColor(shape.stroke)}
            strokeWidth={isSelected ? Math.max(shape.strokeWidth, 2) : shape.strokeWidth}
            strokeDasharray={shape.dashed ? '5 4' : undefined}
            strokeLinejoin="round"
            opacity={shape.opacity < 1 ? shape.opacity : undefined}
            {...interactiveProps}
          />
        )
      case 'text':
        return (
          <text
            key={key}
            className={cls}
            x={shape.x}
            y={shape.y}
            textAnchor={shape.anchor}
            dominantBaseline="central"
            fontSize={shape.size}
            fontWeight={shape.weight === 'semibold' || isSelected ? 600 : shape.weight === 'medium' ? 500 : 400}
            fill={isSelected ? 'var(--accent-primary)' : resolveColor(shape.fill)}
            opacity={shape.opacity < 1 ? shape.opacity : undefined}
            {...interactiveProps}
          >
            {shape.text}
          </text>
        )
    }
  }

  const vb = node.viewBox
  const hasDetail = activeHotspot !== null && (activeHotspot.tip !== null || activeHotspot.ask !== null)

  return (
    <section className="inline-ui__svg-card inline-ui__item" style={style}>
      {node.label !== null && (
        <header className="inline-ui__svg-head">
          <span className="inline-ui__svg-title">{renderRichText(node.label)}</span>
          {hotspots.length > 0 && <span className="inline-ui__svg-hint">点击节点查看说明</span>}
        </header>
      )}
      <div className="inline-ui__svg-stage">
        <svg
          className="inline-ui__svg-canvas"
          viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}
          style={
            {
              '--iu-svg-max-w': `${Math.max(180, Math.round(vb.w * 1.15))}px`,
              '--iu-svg-modal-max-w': `${Math.max(260, Math.round(vb.w * 1.6))}px`
            } as CSSProperties
          }
          role="img"
          aria-label={node.label ?? '交互示意图'}
        >
          <defs>
            <marker
              id={arrowId}
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.2 L 9.5 5 L 0 8.8 z" fill="context-stroke" />
            </marker>
          </defs>
          {node.shapes.map((shape, idx) => renderShape(shape, String(idx)))}
        </svg>
      </div>
      {namedHotspots.length >= 2 && (
        <div className="inline-ui__svg-hotspots" role="group" aria-label="图中可探查节点">
          {namedHotspots.map(hotspot => {
            const isCurrent = activeHotspot?.key === hotspot.key
            return (
              <button
                key={hotspot.key}
                type="button"
                disabled={!interactive}
                aria-pressed={isCurrent}
                className={`inline-ui__svg-chip${isCurrent ? ' is-active' : ''}`}
                onClick={() => handleSelect(hotspot)}
              >
                {hotspot.label ?? hotspot.id}
              </button>
            )
          })}
        </div>
      )}
      {hasDetail && activeHotspot && (
        <div className="inline-ui__svg-detail" role="status">
          <div className="inline-ui__svg-detail-main">
            {activeHotspot.label !== null && (
              <div className="inline-ui__svg-detail-title">{renderRichText(activeHotspot.label)}</div>
            )}
            {activeHotspot.tip !== null && (
              <div className="inline-ui__svg-detail-body">{renderRichText(activeHotspot.tip)}</div>
            )}
          </div>
          {activeHotspot.ask !== null && (
            <Button
              label="深入讲讲"
              variant="secondary"
              size="sm"
              isDisabled={!interactive}
              onClick={() => onAsk({ label: activeHotspot.label ?? '深入讲讲', prompt: activeHotspot.ask! })}
            />
          )}
        </div>
      )}
    </section>
  )
}
