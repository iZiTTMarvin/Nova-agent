import type { LearningProfileUpdate } from '../../../shared/learning/profile'
import type { LearnerProfileRepository } from './LearnerProfileRepository'

/** 全局档案的唯一应用层入口；只接受界面声明，不向学习工具暴露。 */
export class LearnerProfile {
  constructor(private readonly repo: LearnerProfileRepository) {}

  get() {
    return this.repo.get()
  }

  update(update: LearningProfileUpdate) {
    return this.repo.update(update)
  }

  dismissOnboarding() {
    return this.repo.dismissOnboarding()
  }

  clear() {
    return this.repo.clear()
  }
}
