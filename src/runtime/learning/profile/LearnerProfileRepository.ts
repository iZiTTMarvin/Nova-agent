import type { LearningProfile, LearningProfileUpdate } from '../../../shared/learning/profile'
import type { LearningDbWorkerClient } from '../storage/LearningDbWorkerClient'

export class LearnerProfileRepository {
  constructor(private readonly client: LearningDbWorkerClient) {}

  get(): Promise<LearningProfile> {
    return this.client.invoke({ domain: 'profile', op: 'get_profile' })
  }

  update(update: LearningProfileUpdate): Promise<LearningProfile> {
    return this.client.invoke({ domain: 'profile', op: 'update_profile', update })
  }

  dismissOnboarding(): Promise<void> {
    return this.client.invoke({ domain: 'profile', op: 'dismiss_onboarding' }).then(() => undefined)
  }

  clear(): Promise<LearningProfile> {
    return this.client.invoke({ domain: 'profile', op: 'clear_profile' })
  }
}
