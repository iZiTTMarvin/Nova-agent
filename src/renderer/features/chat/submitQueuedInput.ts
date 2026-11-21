import { INPUT_QUEUE_SUBMIT } from '../../../shared/ipc/channels'
import type { InputQueueMode } from '../../../shared/session/inputQueue'
import type { ImageAttachment } from '../../lib/image-attachments'
import { selectSessionSnapshot, useRunStore } from '../../stores/useRunStore'

export async function submitQueuedInput(
  sessionId: string, content: string, mode: InputQueueMode, images: readonly ImageAttachment[] = []
) {
  const run = selectSessionSnapshot(useRunStore.getState(), sessionId)
  const result = await window.api.invoke(INPUT_QUEUE_SUBMIT, {
    sessionId, content, mode, submissionId: crypto.randomUUID(),
    images: images.map(image => ({ fileName: image.fileName, data: image.dataUrl, mimeType: image.mimeType })),
    ...(run && run.executionGeneration
      ? { expectedRunId: run.runId, expectedGeneration: run.executionGeneration }
      : {})
  })
  if (result.kind === 'rejected') throw new Error(result.message)
  return result.kind
}
