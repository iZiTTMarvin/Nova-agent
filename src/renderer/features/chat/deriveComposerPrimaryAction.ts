import type { InputQueueMode } from '../../../shared/session/inputQueue'

export type ComposerPrimaryAction =
  | { kind: 'send'; disabled: boolean; loading: boolean; submitMode: 'normal' | 'steer' | 'queue' }
  | { kind: 'stop'; disabled: boolean; loading: boolean; showEscHint: boolean }
  | { kind: 'resume'; disabled: boolean; loading: boolean }

export function deriveComposerPrimaryAction(input: {
  hasContent: boolean
  running: boolean
  starting: boolean
  stopping: boolean
  stopGraceExceeded: boolean
  resuming: boolean
  canResume: boolean
  learning: boolean
  pendingInteraction: boolean
  escArmed: boolean
  runningEnterAction?: InputQueueMode
}): ComposerPrimaryAction {
  const busy = input.running || input.starting || input.stopping
  if (input.hasContent) {
    return { kind: 'send', disabled: input.stopping || input.learning || input.resuming && !input.running,
      loading: false, submitMode: busy ? (input.runningEnterAction ?? 'steer') : 'normal' }
  }
  if (input.pendingInteraction && !input.stopping) {
    return { kind: 'send', disabled: true, loading: false, submitMode: 'normal' }
  }
  if (busy) {
    const loading = (!input.running && input.starting) || (input.stopping && !input.stopGraceExceeded)
    return { kind: 'stop', disabled: loading, loading,
      showEscHint: input.escArmed && !input.stopping }
  }
  if ((input.canResume || input.resuming) && !input.learning && !input.pendingInteraction) {
    return { kind: 'resume', disabled: input.resuming, loading: input.resuming }
  }
  return { kind: 'send', disabled: true, loading: false, submitMode: 'normal' }
}
