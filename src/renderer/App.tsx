import React, { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Theme } from '@astryxdesign/core/theme'
import { AppShell } from '@astryxdesign/core/AppShell'
import { registerIcons } from '@astryxdesign/core/Icon'
import { neutralIconRegistry } from '@astryxdesign/theme-neutral'
import { clineTheme } from './styles/cline-theme'
import { useChatStore } from './stores/useChatStore'
import { useSettingsStore } from './stores/useSettingsStore'
import { useWorkspaceStore } from './stores/useWorkspaceStore'
import { startWorkspaceDispatcher } from './stores/workspaceDispatcher'
import { Sidebar, SidebarChrome } from './components/Sidebar'
import { BrowserGuestLayer } from './features/browser/BrowserGuestLayer'
import { BrowserWorkspaceBody } from './features/browser/BrowserWorkspaceBody'
import { startBrowserStore } from './features/browser/useBrowserStore'
import { ContentTopBar } from './components/ContentTopBar'
import { WorkspaceInitError } from './components/WorkspaceInitError'
import { ConfirmDialogHost } from './features/confirm/ConfirmDialogHost'
import { useTodoStore } from './features/todo/useTodoStore'
import { useRunStore } from './stores/useRunStore'
import { useSubagentProjectionStore } from './features/subagents/projection'
import { useCodeIndexStore } from './stores/useCodeIndexStore'
import { useBackgroundTaskStore } from './features/background-tasks/useBackgroundTaskStore'
import { createStreamDeltaBuffer } from './lib/streamDeltaBuffer'
import { installStreamingPerfMonitor } from './lib/streamingPerf'
import { gateAgentEvent } from './lib/agentEventGate'
import { isTerminalRunStatus } from '../shared/run/types'
import type { AppUpdateSnapshot } from '../shared/update'
import { APP_UPDATE_STATE_CHANGED, GET_APP_UPDATE_STATE, PROCESS_CHANGED } from '../shared/ipc/channels'
import './App.css'

// 图标注册：built 主题产物（parchment.js）由 CLI 生成时丢弃 icons 字段
// （ReactNode 无法序列化），这里补上语义图标注册表，保证 Astryx 组件
// 的图标（chevron/check/stop 等）在运行时可用。
// registerIcons 语义是 app 初始化时调用一次（全局注册表幂等合并），
// 必须留在模块级；放进组件体会在每次 render 重复执行（StrictMode 下双次）。
registerIcons(neutralIconRegistry)

const SettingsModal = lazy(() =>
  import('./features/settings/SettingsModal').then(m => ({ default: m.SettingsModal }))
)

/**
 * App 根组件
 *
 * 职责：
 * 1. 启动时加载模型配置与会话列表
 * 2. 注册主进程 AgentLoop 流式事件监听器
 * 3. 装配流式缓冲（buffer → store 直连，已去掉中间 rAF 调度层）
 *
 * 订阅策略：事件处理只订阅稳定 action；主题 mode 是根 Theme 的只读投影，
 * 除此之外不订阅 messages / streaming 字段，保证 text delta 不会触发 App 根 commit。
 */
function App(): React.ReactNode {
  const [updateSnapshot, setUpdateSnapshot] = useState<AppUpdateSnapshot | null>(null)
  const workspaceInitFailed = useWorkspaceStore(state => state.initError !== null)

  // settings：仅稳定 action
  const loadModelConfig = useSettingsStore(state => state.loadModelConfig)
  const loadTheme = useSettingsStore(state => state.loadTheme)
  const loadStreamSmoothness = useSettingsStore(state => state.loadStreamSmoothness)
  const theme = useSettingsStore(state => state.theme)
  const applySessionUsage = useSettingsStore(state => state.applySessionUsage)
  const setContextBreakdown = useSettingsStore(state => state.setContextBreakdown)

  // chat：低频最终事件 action（不走 buffer）
  const handleMessageStart = useChatStore(state => state.handleMessageStart)
  const handleToolCallStart = useChatStore(state => state.handleToolCallStart)
  const handleToolCall = useChatStore(state => state.handleToolCall)
  const handleToolResult = useChatStore(state => state.handleToolResult)
  const handleDiffUpdate = useChatStore(state => state.handleDiffUpdate)
  const handleMessageEnd = useChatStore(state => state.handleMessageEnd)
  const handleError = useChatStore(state => state.handleError)

  // todo: 由事件总线独立维护，订阅 IPC 即可
  const applyTodoUpdate = useTodoStore(state => state.applyUpdate)

  // 1. 初始化时加载持久化的配置和会话列表
  //    会话列表改为由 workspace:get 统一拉取（单一事实源），
  //    startWorkspaceDispatcher 订阅 workspace:changed 并分发到 chat/settings/agent。
  useEffect(() => {
    installStreamingPerfMonitor()
    loadModelConfig()
    void loadTheme()
    void loadStreamSmoothness()
    // 启动工作区分发器（订阅 workspace:changed）
    const stopDispatcher = startWorkspaceDispatcher()
    const stopBrowser = startBrowserStore()
    // 拉取初始工作区状态（会触发首次 dispatch，加载会话列表 + 选中最近会话）
    void useWorkspaceStore.getState().init().then(() => {
      // 运行态由 chat hydration 拉权威 snapshot；这里只刷新等待徽标。
      void useRunStore.getState().refreshWaitingBadges()
      void useCodeIndexStore.getState().refreshStatus()
    })
    return () => {
      stopDispatcher()
      stopBrowser()
    }
  }, [loadModelConfig, loadTheme, loadStreamSmoothness])

  // 自动更新只在发现版本后等待用户决定，不在后台静默下载。
  useEffect(() => {
    let cancelled = false
    const unsubscribe = window.api.on(APP_UPDATE_STATE_CHANGED, (snapshot) => {
      if (!cancelled) setUpdateSnapshot(snapshot)
    })

    void window.api.invoke(GET_APP_UPDATE_STATE)
      .then((snapshot) => {
        if (!cancelled) setUpdateSnapshot(snapshot)
      })
      .catch((error: unknown) => {
        if (!cancelled) console.error('[app-update] 获取更新状态失败:', error)
      })

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  // 系统通知点击后跳转到对应会话（通知由主进程弹出，会话选择是 renderer 状态）
  useEffect(() => {
    const unsubscribe = window.api.on('notifications:navigate', ({ sessionId }) => {
      const store = useChatStore.getState()
      if (store.currentSessionId !== sessionId) void store.selectSession(sessionId)
    })
    return unsubscribe
  }, [])

  // 后台任务登记/退出/移除：重拉对应会话快照；列表不轮询
  useEffect(() => {
    return window.api.on(PROCESS_CHANGED, ({ sessionId }) => {
      void useBackgroundTaskStore.getState().refresh(sessionId)
    })
  }, [])

  // 2. 注册并清理主进程中 AgentLoop 跑出来的各种流式状态推送事件
  useEffect(() => {
    // ── 装配流式缓冲（直连 store，已移除 rAF 调度层） ──
    //
    // 数据流：IPC delta → buffer(16ms 文本 / 300ms 工具参数 聚合) → store.applyStreamDeltas（一次 setState）
    //
    // 此前 buffer → rAF scheduler → store 三层；
    // 现在去掉中间 rAF 聚合层（与 useStreamingRenderPool 节奏叠加 1~2 帧，且冗余），
    // buffer 在 timer 到期时直接把 batch 同步喂给 applyStreamDeltas。
    // 节奏与 React commit 的关系更可控，少 1 帧延迟。
    const buffer = createStreamDeltaBuffer((batch) => {
      useChatStore.getState().applyStreamDeltas(batch)
    })

    // 监听：Agent 思考开始
    const unsubMessageStart = window.api.on('agent:message-start', gateAgentEvent('message-start', (data) => {
      handleMessageStart(data.messageId)
    }))

    // 监听：Agent 思考实时增量 → 进 buffer
    const unsubThinkingDelta = window.api.on('agent:thinking-delta', gateAgentEvent('thinking-delta', (data) => {
      buffer.pushThinking(data.messageId, data.delta)
    }))

    // 监听：Agent 流式字符输出 → 进 buffer
    const unsubTextDelta = window.api.on('agent:text-delta', gateAgentEvent('text-delta', (data) => {
      buffer.pushText(data.messageId, data.delta)
    }))

    // 监听：Agent 流式工具调用开始（low-freq 元数据，直接 store）
    const unsubUserSteering = window.api.on('agent:user-steering', gateAgentEvent('user-steering', data => {
      buffer.flushNow()
      useChatStore.getState().handleUserSteering(data)
    }))

    const unsubToolCallStart = window.api.on('agent:tool-call-start', gateAgentEvent('tool-call-start', (data) => {
      // 与 tool-call 最终事件同理：text_delta 走 16ms 缓冲而 start 直达 store。
      // 若不先 flush，本应落在 tool 块之前的正文会被追加到 tool 之后的 text 块，
      // 造成工具卡片与旁白顺序颠倒、Markdown 在工具边界被截断（如孤立的「`方法」）。
      buffer.flushNow()
      handleToolCallStart(data.messageId, data.toolCallId, data.toolName)
    }))

    // 监听：Agent 流式工具调用参数增量 → 进 buffer
    const unsubToolCallDelta = window.api.on('agent:tool-call-delta', gateAgentEvent('tool-call-delta', (data) => {
      buffer.pushToolCallDelta(data.messageId, data.toolCallId, data.argumentsDelta)
    }))

    // 监听：Agent 工具调用完成（最终事件，携带完整参数）→ 直接 store
    const unsubToolCall = window.api.on('agent:tool-call', gateAgentEvent('tool-call', (data) => {
      // 关键修复（竞态）：工具参数 delta 走 300ms 缓冲，而本最终事件直接进 store。
      // 若不先 flush，缓冲中迟到的 partial delta 会在 handleToolCall 写入完整 args 之后
      // 才 flush，用残缺的 partial 解析结果覆盖完整 args，导致文件名/内容丢失
      // （UI 表现为「未命名文件」+ 空内容，但后端实际已用完整 args 写盘）。
      // 因此先把缓冲中该轮残留的 delta 同步刷入 store，再用完整 args 覆盖，保证顺序正确。
      buffer.flushNow()
      handleToolCall(data.messageId, data.toolCallId, data.toolName, data.args, data.parentToolCallId)
    }))

    // 监听：运行中终端输出的瞬态增量（按 sessionId + toolCallId 隔离，不落会话盘）
    const unsubToolOutputDelta = window.api.on('agent:tool-output-delta', (data) => {
      if (data.sessionId) {
        useRunStore.getState().appendLiveToolOutput(data.sessionId, data.toolCallId, data.delta, data.truncated)
      }
    })

    // 监听：Agent 工具执行完毕拿到结果（先按 sessionId 清瞬态输出，避免后台会话残留缓冲）
    const unsubToolResult = window.api.on('agent:tool-result', (data) => {
      if (data.sessionId) {
        useRunStore.getState().clearLiveToolOutput(data.sessionId, data.toolCallId)
      }
      gateAgentEvent('tool-result', (gated: typeof data) => {
        handleToolResult(gated.messageId, gated.toolCallId, gated.toolName, gated.result, gated.parentToolCallId, gated.failed, gated.processHandle, gated.evidence)
      })(data)
    })

    // 监听：Agent 执行中实时 diff 更新
    const unsubDiffUpdate = window.api.on('agent:diff-update', gateAgentEvent('diff-update', (data) => {
      handleDiffUpdate(data.messageId, data.phase, data.diffs, data.reviews)
    }))

    // 监听：Agent 执行出错 → 强制 flush 后再走最终事件
    const unsubError = window.api.on('agent:error', (data) => {
      if (data.sessionId) useRunStore.getState().clearSessionLiveToolOutputs(data.sessionId)
      gateAgentEvent('error', (gated: typeof data) => {
        buffer.flushNow()
        handleError(gated.messageId, gated.error)
      })(data)
    })

    // 权限与提问仅由完整 run:snapshot 恢复，不从流式通知创建第二份 pending。

    // 完整快照可合帧跳号；终态先刷出尚在缓冲中的最后一段展示。
    const unsubRunSnapshot = window.api.on('run:snapshot', (data) => {
      if (isTerminalRunStatus(data.snapshot.status)) buffer.flushNow()
      useRunStore.getState().handleSnapshotEvent(data.snapshot, data.event)
      useSubagentProjectionStore.getState().applyRunSnapshot(data.snapshot)
    })

    const unsubCodeIndexStatus = window.api.on('codeindex:status', (data) => {
      useCodeIndexStore.getState().handleStatusEvent(data)
    })

    const unsubSubagentLinked = window.api.on('subagent:linked', (data) => {
      void useSubagentProjectionStore.getState().refreshParent(data.parentSessionId)
    })

    // 监听：todo 列表更新（IPC 链路终点）
    const unsubTodosUpdated = window.api.on('agent:todos-updated', (data) => {
      applyTodoUpdate({
        sessionId: data.sessionId,
        todos: data.todos,
        view: data.view,
        ...(data.meta ? { meta: data.meta } : {})
      })
    })

    // 监听：Agent 本轮思考和应答全部完成 → 强制 flush
    const unsubMessageEnd = window.api.on('agent:message-end', (data) => {
      if (data.sessionId) useRunStore.getState().clearSessionLiveToolOutputs(data.sessionId)
      gateAgentEvent('message-end', (gated: typeof data) => {
        buffer.flushNow()
        Promise.resolve(handleMessageEnd(gated.messageId, gated.interrupted)).catch((err) => {
          console.error('[message-end] handleMessageEnd 异常:', err)
        })
      })(data)
    })

    // 会话用量使用权威累计快照，不依赖消息是否仍在前台生成。
    const unsubUsage = window.api.on('agent:usage', (data) => {
      applySessionUsage(data.snapshot)
    })

    // 监听：缓存前缀诊断（展示在 ContextIndicator hover）
    const unsubCacheDiagnostic = window.api.on('agent:cache-diagnostic', gateAgentEvent('cache-diagnostic', (data) => {
      useSettingsStore.getState().setCacheDiagnostic({
        messageId: data.messageId,
        cacheBreakDetected: data.diagnostic.cacheBreakDetected,
        reason: data.diagnostic.reason,
        suggestion: data.diagnostic.suggestion,
        firstDiffIndex: data.diagnostic.firstDiffIndex,
        firstDiffPart: data.diagnostic.firstDiffPart ?? undefined,
        estimatedInvalidatedTokens: data.diagnostic.prefixDiff?.estimatedInvalidatedTokens,
        expectedReuseTokens: data.diagnostic.expectedReuseTokens,
        actualCacheReadTokens: data.diagnostic.actualCacheReadTokens,
        purpose: data.diagnostic.prefixDiff?.purpose
      })
    }))

    const unsubContextBreakdown = window.api.on('agent:context-breakdown', (data) => {
      // 不能在 effect 建立时捕获 currentSessionId；会话切换/首次打开历史会话后，
      // 旧闭包会一直拿到陈旧值，导致主进程刚推送的 breakdown 被误丢弃。
      const activeSessionId = useChatStore.getState().currentSessionId
      if (data.sessionId && data.sessionId !== activeSessionId) return
      setContextBreakdown(data)
    })

    // 监听：Hook 执行异常（不中断 Agent，仅 UI 提示）
    const unsubHookError = window.api.on('agent:hook-error', gateAgentEvent('hook-error', (data) => {
      useChatStore.getState().handleHookError(data.messageId, data.hookEvent, data.error)
    }))

    // 监听：恢复状态机切换（retrying / recovering 等）
    const unsubRecoveryState = window.api.on('agent:recovery-state', gateAgentEvent('recovery-state', (data) => {
      useChatStore.getState().handleRecoveryState(data.messageId, data.state)
    }))

    // 监听：消息流内上下文压缩状态（started → completed / aborted）
    const unsubCompactionStatus = window.api.on('agent:compaction-status', gateAgentEvent('compaction-status', (data) => {
      buffer.flushNow()
      useChatStore.getState().handleCompactionStatus(data)
    }))

    // 监听：某次模型 attempt 失败 → 丢弃临时流式块，避免与下一次 attempt 文本重复
    const unsubAttemptFailed = window.api.on('agent:attempt-failed', gateAgentEvent('attempt-failed', (data) => {
      buffer.flushNow()
      useChatStore.getState().handleAttemptFailed(data.messageId, data.attemptId)
    }))

    // 轮次归属改由 run:snapshot（useRunStore）投影到 handleTurnState；
    // agent:turn-state 裸广播已移除。

    // 清理函数：解绑所有主进程事件监听器，释放 buffer
    // 顺序很关键（防御性）：
    // 1. 先解绑所有主进程 IPC 监听器，避免清理过程中又有新 delta 进来
    // 2. buffer.flushNow() 把 buffer 还在 pending 的 delta 同步推给 store
    //    （HMR / StrictMode 二次 effect 跑之前，旧 buffer 的最后一批 delta 不会丢失）
    // 3. dispose buffer（内部还会 flushNow 一次，此时已空，no-op）
    return () => {
      unsubMessageStart()
      unsubThinkingDelta()
      unsubTextDelta()
      unsubUserSteering()
      unsubToolCallStart()
      unsubToolCallDelta()
      unsubToolCall()
      unsubToolOutputDelta()
      unsubToolResult()
      unsubDiffUpdate()
      unsubError()
      unsubRunSnapshot()
      unsubCodeIndexStatus()
      unsubSubagentLinked()
      unsubTodosUpdated()
      unsubMessageEnd()
      unsubUsage()
      unsubCacheDiagnostic()
      unsubContextBreakdown()
      unsubHookError()
      unsubRecoveryState()
      unsubCompactionStatus()
      unsubAttemptFailed()
      buffer.flushNow()
      buffer.dispose()
    }
  }, [
    handleMessageStart,
    handleToolCallStart,
    handleToolCall,
    handleToolResult,
    handleDiffUpdate,
    handleError,
    applyTodoUpdate,
    handleMessageEnd,
    applySessionUsage,
    setContextBreakdown
  ])

  useEffect(() => {
    // @astryxdesign/core AppShell 内置的 skip-to-content 写死英文文案且无定制 prop；
    // 仅观察其直接父容器（AppShell 根层），流式输出期间不触发回调，同时防护重挂恢复英文。
    const syncSkipLink = (blurIfFocused: boolean): HTMLAnchorElement | null => {
      const skipLink = document.querySelector<HTMLAnchorElement>('a[data-testid="skip-to-content"]')
      if (!skipLink) return null
      if (skipLink.textContent !== '跳至正文') {
        skipLink.textContent = '跳至正文'
      }
      if (blurIfFocused && document.activeElement === skipLink) {
        skipLink.blur()
      }
      return skipLink
    }
    const initial = syncSkipLink(true)
    const shellHost = initial?.parentElement
    if (!shellHost || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      syncSkipLink(false)
    })
    observer.observe(shellHost, { childList: true, subtree: false })
    return () => observer.disconnect()
  }, [])

  return (
    <Theme theme={clineTheme} mode={theme}>
      {/*
        壳结构由 AppShell 拥有：sideNav=Sidebar；无贯穿顶栏（topNav 缺省），
        左右两栏各自通顶——侧栏顶行在 Sidebar 内，内容区壳顶栏是 ContentTopBar
        （纯包裹带：拖拽 + 窗口控制），会话头在玻璃面顶行 GlassSessionHeader。
        content 为「顶行 + 对话/inspector 行」纵向堆叠（AppShell 无右侧槽）。
        height="fill" → 100dvh 内部滚动；contentPadding=0 → 对话区边到边；
        mobileNav=false → Electron 桌面端无移动断点抽屉。
        variant="surface" 而非 "section"：两者底色同为 background-surface，差别只在
        section 会额外画一条 LayoutPanel 分隔线。分隔线由 .sidebar-shell 独占——它需要在
        侧栏折叠时随之消失，而 AppShell 那条会留下 1px 孤线，且与自带 border 叠成 2px。
      */}
      <AppShell
        variant="surface"
        sideNav={<Sidebar />}
        contentPadding={0}
        height="fill"
        mobileNav={false}
      >
        <div className="app-workspace">
          <ContentTopBar />
          {workspaceInitFailed ? <WorkspaceInitError /> : <BrowserWorkspaceBody />}
        </div>
        <BrowserGuestLayer />
        {/* 模型参数配置模态窗：须叠在 guest 之上，DOM 合成才能挡住网页 */}
        <Suspense fallback={null}>
          <SettingsModal />
        </Suspense>
        {/* 确认框按需打开，原生 top layer 中后开的叠在设置模态之上 */}
        <ConfirmDialogHost />
      </AppShell>
      {/*
        常驻窗口 chrome：挂在 AppShell 之外（#root 直属、fixed 钉左上），
        DOM 上不被任何栏位插槽裁切——留在侧栏插槽内时，折叠态插槽 0 宽会把
        按钮的 app-region 豁免区裁成空，导致看得见却点不到。
      */}
      <SidebarChrome updateSnapshot={updateSnapshot} />
    </Theme>
  )
}

export default App
