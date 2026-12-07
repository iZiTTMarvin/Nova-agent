import { createContext, useContext, useState } from 'react'
import type { InlineUiAsk, InlineUiNode, InlineUiPrimitive } from '../../../shared/inline-ui/inlineUiLanguage'
import type { LearningSourceResult } from '../../../shared/learning/surface'
import type { PythonRunRequest, PythonRunResult } from '../../../shared/learning/pythonSandbox'
import type { InterfaceStateWidget } from '../../../shared/visualization/interfaceState'

export interface InlineUiHandlers {
  readonly interactive: boolean
  readonly onSetVar: (variable: string, value: InlineUiPrimitive) => void
  readonly onButton: (node: Extract<InlineUiNode, { type: 'button' }>) => void
  /** 组件自带的追问入口（如 Walkthrough 的「深入讲讲这一步」、Quiz 的「让 Nova 讲错题」） */
  readonly onAsk: (ask: InlineUiAsk) => void
  /** 按需读取节点关联的工作区源码片段（仅学习会话提供） */
  readonly onLoadSourceSlice?: (fileRef: string) => Promise<LearningSourceResult>
  /** 离线沙箱执行 Python 代码与实时追踪（仅学习会话提供） */
  readonly onRunPython?: (req: PythonRunRequest) => Promise<PythonRunResult>
  /** 复合组件把内部交互摘要上报到会话界面状态待发箱（如 Quiz 作答进度与错题） */
  readonly onReportState?: (widget: InterfaceStateWidget) => void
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
      const latestRaw = readViewState(fullKey)
      const latest = isValid(latestRaw) ? latestRaw : initial
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(latest) : next
      writeViewState(fullKey, resolved)
    }
    return [current, setShared] as const
  }
  return [fallbackState, setFallbackState] as const
}
