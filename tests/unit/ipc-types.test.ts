/**
 * IPC 类型系统验证测试
 * 验证共享类型定义的正确性和完整性
 */
import { describe, it, expect } from 'vitest'
import type { IpcCommands, IpcEvents } from '../../src/shared/ipc/types'
import {
  PING, SEND_MESSAGE, CANCEL_EXECUTION,
  SAVE_MODEL_CONFIG, WORKSPACE_SET_MODE,
  ACCEPT_FILE, REJECT_FILE,
  RESPOND_PERMISSION, LOAD_SESSIONS, LOAD_SESSION,
  WORKSPACE_CREATE_SESSION,
  AGENT_MESSAGE_END, RUN_SNAPSHOT, WORKSPACE_CHANGED, SKILL_CHANGED
} from '../../src/shared/ipc/channels'

describe('IPC channel 常量', () => {
  it('核心命令 channel 唯一且非空', () => {
    const commandChannels = [
      PING, SEND_MESSAGE, CANCEL_EXECUTION,
      SAVE_MODEL_CONFIG, WORKSPACE_SET_MODE,
      ACCEPT_FILE, REJECT_FILE,
      RESPOND_PERMISSION, LOAD_SESSIONS, LOAD_SESSION, WORKSPACE_CREATE_SESSION
    ]
    expect(commandChannels).toHaveLength(11)
    expect(new Set(commandChannels).size).toBe(11)
  })

  it('事件 channel 唯一且非空', () => {
    const eventChannels = [
      AGENT_MESSAGE_END, RUN_SNAPSHOT, WORKSPACE_CHANGED, SKILL_CHANGED
    ]
    expect(eventChannels).toHaveLength(4)
    expect(new Set(eventChannels).size).toBe(4)
  })
})

describe('IpcCommands 类型完整性', () => {
  it('ping 命令返回 string 类型', () => {
    type PingResult = IpcCommands['ping']['result']
    const _assertString: PingResult = 'test-value'
    expect(typeof _assertString).toBe('string')
  })

  it('send-message 命令参数包含 sessionId 和 content', () => {
    type Params = IpcCommands['send-message']['params']
    const params: Params = { sessionId: 's1', content: 'hello' }
    expect(params.sessionId).toBe('s1')
    expect(params.content).toBe('hello')
  })

  it('workspace:set-mode 命令参数包含 mode 和可选 sessionId', () => {
    type Params = IpcCommands['workspace:set-mode']['params']
    const params: Params = { mode: 'plan', sessionId: 'sess_1' }
    expect(params.mode).toBe('plan')
    expect(params.sessionId).toBe('sess_1')
  })
})

describe('IpcEvents 类型完整性', () => {
  it('agent:text-delta 事件包含 messageId 和 delta', () => {
    type Event = IpcEvents['agent:text-delta']
    const data: Event = { messageId: 'm1', delta: 'hello' }
    expect(data.messageId).toBe('m1')
    expect(data.delta).toBe('hello')
  })
})
