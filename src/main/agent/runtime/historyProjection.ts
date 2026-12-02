import { resolveCacheProfile } from '../../../runtime/model/cacheProfile'
import type { ModelClientConfig } from '../../../runtime/model/types'
import type { BuildConversationContextOptions } from '../../../runtime/sessions'

export function resolveHistoryProjection(
  model: Pick<ModelClientConfig, 'baseUrl' | 'modelId' | 'cacheProfile' | 'cacheStrategy'>,
  resolveImageUrl?: BuildConversationContextOptions['resolveImageUrl']
): BuildConversationContextOptions {
  const profile = resolveCacheProfile(model.baseUrl, model.modelId, model)
  return { resolveImageUrl, reasoningReplay: profile.reasoningReplay, currentProviderId: profile.id }
}
