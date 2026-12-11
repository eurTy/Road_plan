import { ChevronRight, ExternalLink } from 'lucide-react'
import type { RouteReview } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

export function RouteReviewCard({ legId, review }: { legId: string; review: RouteReview }) {
  const sections = [review, ...(review.otherSections ?? [])]
  const statuses = sections.filter((section, index) =>
    sections.findIndex((other) => other.amapCheck?.status === section.amapCheck?.status) === index)
  const retry = () => {
    const state = useAppStore.getState()
    const i = state.legs.findIndex((leg) => leg.id === legId)
    if (i >= 0) void state.setLegMode(i, state.legs[i].mode)
  }
  return (
    <details data-testid="route-review" className="group text-[11px] text-neutral-300">
      <summary className="inline-flex cursor-pointer list-none items-center gap-0.5 rounded text-sky-300 focus-visible:outline">
        <ChevronRight className="h-3 w-3 group-open:rotate-90" aria-hidden="true" />路线详情
      </summary>
      <div className="mt-1 space-y-1 border-l border-neutral-600 pl-2">
        {statuses.map((section) => <p key={section.amapCheck?.status ?? section.reason} data-amap-status={section.amapCheck?.status}>
          {section.amapCheck?.detail ?? section.label}
        </p>)}
        <div className="flex gap-3">
          {review.amapUrl && <a href={review.amapUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sky-300">
            高德自行车 <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </a>}
          {statuses.some((s) => ['missing-key', 'unavailable', 'uncertain'].includes(s.amapCheck?.status ?? '')) &&
            <button type="button" onClick={retry} className="text-sky-300">重新核对</button>}
        </div>
      </div>
    </details>
  )
}
