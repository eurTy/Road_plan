import { ExternalLink } from 'lucide-react'
import { canReconstructCorridor } from '@shared/route-choices'
import { ferryStatus } from '@shared/route-ferry'
import type { RouteReview } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { CorridorChoice } from './CorridorChoice'

export function hasProviderReview(review: RouteReview) {
  return review.reason !== 'strategy' || review.otherSections?.some(s => s.reason !== 'strategy') ||
    !!review.alternatives?.some(a => a.source === 'amap' && a.path.coordinates.length >= 2)
}

export function RouteReviewCard({ legId, review }: { legId: string; review: RouteReview }) {
  const showAlternatives = useAppStore((s) => s.showRouteAlternatives)
  const select = useAppStore((s) => s.selectRouteAlternative)
  const leg = useAppStore((s) => s.legs?.find(l => l.id === legId))
  const selected = leg?.selectedAlternativeId
  const sections = [review, ...(review.otherSections ?? [])]
  const provider = hasProviderReview(review)
  const choices = (review.alternatives ?? []).filter(a => a.path.coordinates.length >= 2)
  const alternatives = choices.filter(a => a.source === 'amap')
  const trip = alternatives.find(choice => choice.providerTrip)?.providerTrip
  const link = trip?.amapUrl ?? sections.find((section) => section.amapUrl)?.amapUrl
  // CorridorChoice and LegFerry each supply their own restore action.
  const restoreElsewhere = choices.some(a => a.id === selected && a.reconstructedFrom) ||
    (leg?.originalPath && ferryStatus(leg) && !ferryStatus(leg.originalPath))
  return (
    <div data-testid={provider ? undefined : 'local-route-review'} className="space-y-1 text-xs leading-5 text-muted">
      {choices.length > 0 && <div data-testid={alternatives.length ? 'amap-map-status' : undefined} className="space-y-1">
        {!showAlternatives && <p>{alternatives.length ? '高德备选图层已隐藏' : '本地备选图层已隐藏'}</p>}
        {choices.map(choice => {
          if (choice.reconstructedFrom && alternatives.some(a => a.id === choice.reconstructedFrom && canReconstructCorridor(a))) return null
          const amap = choice.source === 'amap'
          const name = amap ? '高德骑行' : choice.roadRef || (choice.bypass ? '路网绕行' : '路网备选')
          const trip = choice.providerTrip
          const km = (distance: number) => (distance / 1000).toFixed(2) + ' km'
          const distance = km(choice.path.distanceM)
          const details = trip ? '高德原报 ' + km(trip.reportedDistanceM) +
            (trip.connectedDistanceM != null ? ' · 接驳后 ' + distance : '') : distance
          const action = selected === choice.id ? '再次点击还原' : '切换路线'
          return <div key={choice.id} className="py-0.5">
            <button type="button" data-testid={amap ? 'sidebar-amap-choice' : 'sidebar-network-choice'}
              aria-pressed={selected === choice.id}
              title={[details, action].join(' · ')}
              aria-label={name + ' · ' + details + ' · ' + action}
              onClick={() => select(legId, choice.id)}
              className="group/choice flex min-h-7 w-full items-center justify-between gap-1.5 text-left text-ink">
              <span className="min-w-0 text-[11px] tabular-nums [overflow-wrap:anywhere]">{name} · {distance}</span>
              <span className="ui-key inline-flex shrink-0 items-center gap-1.5 rounded-md bg-hover px-2 py-0.5 text-[11px] group-hover/choice:bg-hover">
                {selected === choice.id ? '恢复' : '切换'}
              </span>
            </button>
            {amap && <CorridorChoice legId={legId} choice={choice} />}
          </div>
        })}
      </div>}
      {(provider && link || (selected && !restoreElsewhere)) && <div className="flex flex-wrap items-center gap-x-3 text-[11px]">
        {selected && !restoreElsewhere &&
          <button type="button" className="min-h-6 hover:text-ink" onClick={() => select(legId)}>恢复原路线</button>}
        {provider && link && <a href={link} target="_blank" rel="noopener noreferrer"
          aria-label={trip ? '高德自行车 · 整段' : '高德自行车'} title={trip ? '在高德打开本段起终点' : '在高德打开局部核查位置'}
          className="inline-flex min-h-6 items-center gap-1 hover:text-ink">
          在高德打开 <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>}
      </div>}
    </div>
  )
}
