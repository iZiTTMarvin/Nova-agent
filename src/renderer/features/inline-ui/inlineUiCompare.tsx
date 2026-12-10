import React from 'react'
import { type InlineUiNode } from '../../../shared/inline-ui/inlineUiLanguage'
import { renderRichText } from './inlineUiRichText'
import { useHandlers, useSharedViewState } from './inlineUiViewState'

export const CompareView: React.FC<{
  node: Extract<InlineUiNode, { type: 'compare' | 'compare-media' }>
  style?: React.CSSProperties
}> = ({ node, style }) => {
  const { interactive } = useHandlers()
  const [sliderPos, setSliderPos] = useSharedViewState<number>(
    'pos',
    50,
    (v): v is number => typeof v === 'number' && Number.isFinite(v)
  )
  const [sideBySide, setSideBySide] = useSharedViewState<boolean>(
    'side',
    false,
    (v): v is boolean => typeof v === 'boolean'
  )

  if (node.type === 'compare-media') {
    const beforeLabel = node.before.label ?? '对比前'
    const afterLabel = node.after.label ?? '对比后'
    return (
      <div className="inline-ui__compare-media inline-ui__item" style={style}>
        <div className="inline-ui__compare-header">
          {node.title && <span className="inline-ui__compare-title">{node.title}</span>}
          <button
            type="button"
            className="inline-ui__compare-toggle"
            disabled={!interactive}
            onClick={() => {
              if (interactive) setSideBySide(prev => !prev)
            }}
          >
            {sideBySide ? '滑块对比' : '并排对比'}
          </button>
        </div>
        {sideBySide ? (
          <div className="inline-ui__compare-sidegrid">
            <figure className="inline-ui__compare-figure">
              <div className="inline-ui__compare-tag">{beforeLabel}</div>
              <img src={node.before.src} alt={beforeLabel} className="inline-ui__compare-img" />
              {node.before.caption && <figcaption className="inline-ui__compare-caption">{renderRichText(node.before.caption)}</figcaption>}
            </figure>
            <figure className="inline-ui__compare-figure">
              <div className="inline-ui__compare-tag">{afterLabel}</div>
              <img src={node.after.src} alt={afterLabel} className="inline-ui__compare-img" />
              {node.after.caption && <figcaption className="inline-ui__compare-caption">{renderRichText(node.after.caption)}</figcaption>}
            </figure>
          </div>
        ) : (
          <div className="inline-ui__compare-stage">
            <img src={node.after.src} alt={afterLabel} className="inline-ui__compare-img inline-ui__compare-img--base" />
            <img
              src={node.before.src}
              alt={beforeLabel}
              className="inline-ui__compare-img inline-ui__compare-img--overlay"
              style={{ clipPath: `inset(0 ${100 - sliderPos}% 0 0)` }}
            />
            <div className="inline-ui__compare-divider" style={{ left: `${sliderPos}%` }} aria-hidden="true" />
            <span className="inline-ui__compare-pill inline-ui__compare-pill--left">{beforeLabel}</span>
            <span className="inline-ui__compare-pill inline-ui__compare-pill--right">{afterLabel}</span>
            <input
              type="range"
              min={0}
              max={100}
              value={sliderPos}
              disabled={!interactive}
              aria-disabled={!interactive || undefined}
              aria-label="前后对比滑块"
              className="inline-ui__compare-range"
              onChange={e => {
                if (interactive) setSliderPos(Number(e.target.value))
              }}
            />
          </div>
        )}
        {!sideBySide && (node.before.caption || node.after.caption) && (
          <div className="inline-ui__compare-captions">
            <span>{node.before.caption ? `${beforeLabel}：${node.before.caption}` : ''}</span>
            <span>{node.after.caption ? `${afterLabel}：${node.after.caption}` : ''}</span>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="inline-ui__compare inline-ui__item" style={style}>
      {node.title && <div className="inline-ui__compare-title">{node.title}</div>}
      <div className="inline-ui__compare-grid">
        {[node.left, node.right].map((side, idx) => (
          <div key={idx} className={`inline-ui__compare-card inline-ui__compare-card--${side.tone}`}>
            <div className="inline-ui__compare-card-head">
              <strong className="inline-ui__compare-card-title">{side.title}</strong>
              {side.badge && (
                <span className={`inline-ui__badge inline-ui__badge--${side.tone}`}>{side.badge}</span>
              )}
            </div>
            {side.summary && <p className="inline-ui__compare-card-summary">{renderRichText(side.summary)}</p>}
            {side.items.length > 0 && (
              <dl className="inline-ui__kv">
                {side.items.map((item, ii) => (
                  <div key={ii} className="inline-ui__kv-row">
                    {item.label !== null && <dt>{item.label}</dt>}
                    <dd>{renderRichText(item.value)}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
