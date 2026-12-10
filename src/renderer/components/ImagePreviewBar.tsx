import React, { useRef } from 'react'
import type { ImageAttachment } from '../lib/image-attachments'
import { Thumbnail } from '@astryxdesign/core/Thumbnail'
import './ImagePreviewBar.css'

interface ImagePreviewBarProps {
  attachments: ImageAttachment[]
  onRemove: (id: string) => void
  onPreview?: (index: number, originEl?: HTMLElement | null) => void
}

export const ImagePreviewBar: React.FC<ImagePreviewBarProps> = ({
  attachments,
  onRemove,
  onPreview
}) => {
  const lastClickedElRef = useRef<HTMLElement | null>(null)
  if (attachments.length === 0) return null

  return (
    <div className="image-preview-bar">
      <div className="image-preview-bar__track">
        {attachments.map((img, idx) => (
          <div
            key={img.id}
            className="image-preview-bar__item"
            onClickCapture={(e) => {
              lastClickedElRef.current =
                e.currentTarget.querySelector<HTMLElement>('img') ?? e.currentTarget
            }}
          >
            <Thumbnail
              src={img.dataUrl}
              alt={img.fileName}
              label={img.fileName}
              onClick={() => onPreview?.(idx, lastClickedElRef.current)}
              onRemove={() => onRemove(img.id)}
              showRemoveOn="always"
              className="image-preview-bar__thumb-btn"
            />
            <span className="image-preview-bar__name" title={img.fileName}>
              {img.fileName}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}
