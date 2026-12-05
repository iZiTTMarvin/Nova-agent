import { createContext, useContext, useState } from 'react'
import type { InlineUiAsk, InlineUiNode, InlineUiPrimitive } from '../../../shared/inline-ui/inlineUiLanguage'
import type { LearningSourceResult } from '../../../shared/learning/surface'

export interface InlineUiHandlers {
  readonly interactive: boolean
  readonly onSetVar: (variable: string, value: InlineUiPrimitive) => void
  readonly onButton: (node: Extract<InlineUiNode, { type: 'button' }>) => void
  /** 组件自带的追问入口（如 Walkthrough 的「深入讲讲这一步」） */
  readonly onAsk: (ask: InlineUiAsk) => void
  /** 按需读取节点关联的工作区源码片段（仅学习会话提供） */
  readonly onLoadSourceSlice?: (fileRef: string) => Promise<LearningSourceResult>
  readonly readViewState?: (key: string) => unknown
  readonly writeViewState?: (key: string, value: unknown) => void
}

export const HandlersContext = createContext<InlineUiHandlers>({
  interactive: false,
  onSetVar: () => {},
  onButton: () => {},
  onAsk: () => {}
})

export const PathContext = createContext<string>('0')

export const useHandlers = (): InlineUiHandlers => useContext(HandlersContext)

export function useSharedViewState<T>(
  subKey: string,
  initial: T,
  isValid: (v: unknown) => v is T
): readonly [T, (next: T | ((prev: T) => T)) => void] {
  const [fallbackState, setFallbackState] = useState<T>(initial)
  const handlers = useHandlers()
  const path = useContext(PathContext)
  const fullKey = `${path}:${subKey}`
  const { readViewState, writeViewState } = handlers
  if (readViewState && writeViewState) {
    const raw = readViewState(fullKey)
    const current = isValid(raw) ? raw : initial
    const setShared = (next: T | ((prev: T) => T)): void => {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(current) : next
      writeViewState(fullKey, resolved)
    }
    return [current, setShared] as const
  }
  return [fallbackState, setFallbackState] as const
}
