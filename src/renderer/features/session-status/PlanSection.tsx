import React from 'react'
import { ChevronIcon, PlanIcon } from '../../components/Icons'
import type { ActivePlanDocument } from '../../../shared/workspace/types'
import type { PlanTarget } from '../../stores/useLayoutStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { OverviewSection } from './OverviewSection'

/** 计划分区：固定在动态分区最后；读取失败时原地重试。 */
export function PlanSection({ plan, planError, savedPlan, sessionId, onRetry }: {
  plan: ActivePlanDocument | null
  planError: string | null
  savedPlan: (PlanTarget & { title: string }) | null
  sessionId: string
  onRetry: () => void
}) {
  const openPlan = useLayoutStore(state => state.openPlan)
  if (!plan && !planError) return null
  return (
    <OverviewSection title="计划">
      {plan && (
        <button type="button" className="session-status__link" onClick={() => openPlan(savedPlan ?? { sessionId })}>
          <PlanIcon size={15} />
          <span>{plan.title}</span>
          <ChevronIcon size={13} direction="right" />
        </button>
      )}
      {planError && (
        <div className="session-status__error" role="alert">
          计划读取失败
          <button type="button" onClick={onRetry}>重试</button>
        </div>
      )}
    </OverviewSection>
  )
}