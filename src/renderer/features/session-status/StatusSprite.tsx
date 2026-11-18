import React from 'react'

/** 状态浮窗头部标识图标：默认展示静态清单追踪图标，全部任务完成时展示勾选徽标，不做误导性常驻旋转。 */
export function StatusSprite({ complete }: { complete: boolean }) {
  return (
    <span className="status-sprite" data-complete={complete} aria-hidden="true">
      <svg
        className="status-sprite__drawing"
        viewBox="0 0 24 24"
        fill="none"
      >
        {complete ? (
          <>
            <circle className="status-sprite__body" cx="12" cy="12" r="9" />
            <g className="status-sprite__face">
              <path d="m8.5 12.2 2.4 2.4 4.8-5" />
            </g>
          </>
        ) : (
          <g className="status-sprite__face">
            <rect x="3" y="5" width="6" height="6" rx="1" />
            <path d="m3 17 2 2 4-4" />
            <path d="M13 6h8" />
            <path d="M13 12h8" />
            <path d="M13 18h8" />
          </g>
        )}
      </svg>
    </span>
  )
}
