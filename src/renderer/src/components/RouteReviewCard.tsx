import { ExternalLink } from 'lucide-react'
import { canReconstructCorridor } from '@shared/route-choices'
import { ferryStatus } from '@shared/route-ferry'
import type { RouteReview, RouteReviewSection } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { CorridorChoice, ReviewDot } from './CorridorChoice'

export const CHECK_LABELS = {
  corroborated: '同向匹配',
  'national-road': '国道匹配',
  detour: '高德绕行',
  uncertain: '待核',
  'rate-limited': '限流',
  unavailable: '服务未完成',
  'not-requested': '未请求高德',
  'missing-key': '未配置 Key'
} as const

export function checkStatus(section: RouteReviewSection): keyof typeof CHECK_LABELS {
  const status: string | undefined = section.amapCheck?.status
  if (status === 'unavailable' && section.amapCheck?.detail?.includes('未请求高德')) return 'not-requested'
  if (status === 'unavailable' && /\b10021\b|HTTP\s*429\b|限流|频控/i.test(section.amapCheck?.detail ?? '')) return 'rate-limited'
  return status && Object.hasOwn(CHECK_LABELS, status) ? status as keyof typeof CHECK_LABELS : 'uncertain'
}

export function hasProviderReview(review: RouteReview) {
  return review.reason !== 'strategy' || review.otherSections?.some(s => s.reason !== 'strategy') ||
    !!review.alternatives?.some(a => a.source === 'amap' && a.path.coordinates.length >= 2)
}

export function RouteReviewCard({ legId, review }: { legId: string; review: RouteReview }) {
  const busy = useAppStore((s) => s.isLegRouting(legId))
  const retry = useAppStore((s) => s.retryLeg)
  const showAlternatives = useAppStore((s) => s.showRouteAlternatives)
  const select = useAppStore((s) => s.selectRouteAlternative)
  const leg = useAppStore((s) => s.legs?.find(l => l.id === legId))
  const selected = leg?.selectedAlternativeId
  const sections = [review, ...(review.otherSections ?? [])]
  const provider = hasProviderReview(review)
  const choices = (review.alternatives ?? []).filter(a => a.path.coordinates.length >= 2)
  const alternatives = choices.filter(a => a.source === 'amap')
  const checks = new Map<keyof typeof CHECK_LABELS, Set<string>>()
  for (const section of sections) {
    if (section.reason === 'strategy') continue
    const status = checkStatus(section)
    const details = checks.get(status) ?? new Set<string>()
    const detail = section.amapCheck?.detail.trim()
    if (detail && (status === 'unavailable' || status === 'rate-limited' || status === 'missing-key')) details.add(detail)
    checks.set(status, details)
  }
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
          const distance = trip ? (trip.connectedDistanceM == null ? '原报 ' + km(trip.reportedDistanceM)
            : '接驳后 ' + km(trip.connectedDistanceM)) : km(choice.path.distanceM)
          const details = trip ? '高德原报 ' + km(trip.reportedDistanceM) + ' · ' +
            (trip.connectedDistanceM == null ? '接驳后里程待核' : distance) : distance
          const action = choice.reviewOnly ? '待核 · 查看原因' : selected === choice.id ? '已选中' : '切换路线'
          return <div key={choice.id} className="py-0.5">
            <button type="button" data-testid={amap ? 'sidebar-amap-choice' : 'sidebar-network-choice'}
              data-review-only={choice.reviewOnly || undefined} aria-pressed={selected === choice.id}
              title={[details, choice.reviewOnly && choice.path.warning, action].filter(Boolean).join(' · ')}
              aria-label={name + ' · ' + details + ' · ' + action}
              onClick={() => select(legId, choice.id)}
              className="group/choice flex min-h-7 w-full items-center justify-between gap-1.5 text-left text-ink">
              <span className="min-w-0 text-[11px] tabular-nums [overflow-wrap:anywhere]">{name} · {distance}</span>
              <span className="ui-key inline-flex shrink-0 items-center gap-1.5 rounded-md bg-hover px-2 py-0.5 text-[11px] group-hover/choice:bg-white/10">
                {choice.reviewOnly && <ReviewDot choice={choice} />}
                {choice.reviewOnly ? '待核' : selected === choice.id ? '已选中' : '切换'}
              </span>
            </button>
            {amap && <CorridorChoice legId={legId} choice={choice} />}
          </div>
        })}
      </div>}
      {checks.size > 0 && <div data-testid="amap-review-summary" className="flex flex-wrap gap-x-2.5 text-[11px]">
        {[...checks].map(([status, details]) => {
          const tooltipId = `amap-detail-${legId}-${status}`
          return <span key={status} data-amap-status={status} tabIndex={details.size ? 0 : undefined}
            aria-describedby={details.size ? tooltipId : undefined} className="group/check relative rounded focus-visible:outline">
            {CHECK_LABELS[status]}
            {details.size > 0 && <span id={tooltipId} role="tooltip"
              className="pointer-events-none absolute bottom-full left-0 z-20 mb-1 hidden w-max max-w-44 whitespace-normal rounded-md border border-white/[0.07] bg-hover px-2 py-1 text-ink shadow-lg group-hover/check:block group-focus/check:block">
              {[...details].join(' · ')}
            </span>}
          </span>
        })}
      </div>}
      {review.providerWarning && <p><span aria-hidden="true" className="ui-dot is-warning mr-1.5" />{review.providerWarning}</p>}
      {(provider || (selected && !restoreElsewhere)) && <div className="flex flex-wrap items-center gap-x-3 text-[11px]">
        {selected && !restoreElsewhere &&
          <button type="button" className="min-h-6 hover:text-ink" onClick={() => select(legId)}>恢复原路线</button>}
        {provider && <button type="button" data-testid="retry-amap-review" disabled={busy} aria-busy={busy}
          onClick={() => void retry(legId)} className="min-h-6 hover:text-ink disabled:opacity-50">
          {busy ? '核对中…' : '重新核对'}
        </button>}
        {provider && link && <a href={link} target="_blank" rel="noopener noreferrer"
          aria-label={trip ? '高德自行车 · 整段' : '高德自行车'} title={trip ? '在高德打开本段起终点' : '在高德打开局部核查位置'}
          className="inline-flex min-h-6 items-center gap-1 hover:text-ink">
          在高德打开 <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>}
      </div>}
    </div>
  )
}
