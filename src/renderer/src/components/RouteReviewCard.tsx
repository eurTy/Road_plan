import { ChevronRight, ExternalLink } from 'lucide-react'
import type { RouteReview, RouteReviewSection } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { CorridorChoice } from './CorridorChoice'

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

export function RouteReviewCard({ legId, review }: { legId: string; review: RouteReview }) {
  const busy = useAppStore((s) => s.isLegRouting(legId))
  const retry = useAppStore((s) => s.retryLeg)
  const showAlternatives = useAppStore((s) => s.showRouteAlternatives)
  const select = useAppStore((s) => s.selectRouteAlternative)
  const selected = useAppStore((s) => s.legs?.find((leg) => leg.id === legId)?.selectedAlternativeId)
  const sections = [review, ...(review.otherSections ?? [])]
  const alternatives = (review.alternatives ?? []).filter((choice) => choice.source === 'amap' && choice.path.coordinates.length >= 2)
  if (!alternatives.length && sections.every((section) => section.reason === 'strategy')) return (
    <div data-testid="local-route-review" className="text-[11px] text-neutral-400">
      {showAlternatives ? '本地备选已在地图上显示' : '本地备选图层已隐藏'}
    </div>
  )
  const counts = new Map<keyof typeof CHECK_LABELS, number>()
  const failureDetails = new Map<keyof typeof CHECK_LABELS, Set<string>>()
  for (const section of sections) {
    if (section.reason === 'strategy') continue
    const status = checkStatus(section)
    counts.set(status, (counts.get(status) ?? 0) + 1)
    const detail = section.amapCheck?.detail.trim()
    if (detail && (status === 'unavailable' || status === 'rate-limited' || status === 'missing-key')) {
      const details = failureDetails.get(status) ?? new Set<string>()
      details.add(detail)
      failureDetails.set(status, details)
    }
  }
  const pending = alternatives.filter((choice) => choice.reviewOnly).length
  const available = alternatives.length - pending
  const trip = alternatives.find(choice => choice.providerTrip)?.providerTrip
  const link = trip?.amapUrl ?? sections.find((section) => section.amapUrl)?.amapUrl
  return (
    <details data-testid="route-review" className="group text-[11px] text-neutral-300">
      <summary className="inline-flex cursor-pointer list-none items-center gap-0.5 rounded text-sky-300 focus-visible:outline">
        <ChevronRight className="h-3 w-3 group-open:rotate-90" aria-hidden="true" />路线详情
      </summary>
      <div className="mt-1 space-y-1 border-l border-neutral-600 pl-2">
        <div data-testid="amap-review-summary" className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-neutral-400">本段及候选核查 {sections.filter((section) => section.reason !== 'strategy').length} 项</span>
          {(Object.keys(CHECK_LABELS) as (keyof typeof CHECK_LABELS)[]).filter((status) => counts.has(status)).map((status) => {
            const details = failureDetails.get(status)
            const tooltipId = `amap-detail-${legId}-${status}`
            return <span key={status} data-amap-status={status} tabIndex={details ? 0 : undefined}
              aria-describedby={details ? tooltipId : undefined} className="group/check relative whitespace-nowrap rounded focus-visible:outline">
              {CHECK_LABELS[status]} {counts.get(status)}
              {details && <span id={tooltipId} role="tooltip"
                className="pointer-events-none absolute bottom-full left-0 z-20 mb-1 hidden w-max max-w-44 whitespace-normal rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-neutral-200 shadow group-hover/check:block group-focus/check:block">
                {[...details].join(' · ')}
              </span>}
            </span>
          })}
        </div>
        {alternatives.length > 0 && <p data-testid="amap-map-status" className="flex flex-wrap gap-x-2">
          <span>{showAlternatives ? '高德方案已上图' : '高德备选图层已隐藏'}</span>
          {available > 0 && <span>{available} 条可选</span>}
          {pending > 0 && <span className="text-amber-300">{pending} 条待核</span>}
        </p>}
        {review.providerWarning && <p className="text-amber-300">{review.providerWarning}</p>}
        {alternatives.map((choice) => <div key={choice.id}>
          <button type="button" data-testid="sidebar-amap-choice"
            data-review-only={choice.reviewOnly || undefined} aria-pressed={selected === choice.id}
            onClick={() => select(legId, choice.id)}
            className={`flex w-full items-center justify-between rounded border px-2 py-1 text-left ${choice.reviewOnly
              ? 'border-amber-700/60 text-amber-300' : 'border-sky-700/60 text-sky-300'}`}>
            <span>{choice.providerTrip ? <>高德原报 {(choice.providerTrip.reportedDistanceM / 1000).toFixed(2)} km
              <span className="block">{choice.providerTrip.connectedDistanceM == null ? '接驳后里程待核'
                : '接驳后 ' + (choice.providerTrip.connectedDistanceM / 1000).toFixed(2) + ' km'}</span></>
              : <>高德骑行 · {(choice.path.distanceM / 1000).toFixed(2)} km</>}</span>
            <span>{choice.reviewOnly ? '待核 · 查看原因' : selected === choice.id ? '已选中' : '切换路线'}</span>
          </button>
          <CorridorChoice legId={legId} choice={choice} />
        </div>)}
        {selected && !review.alternatives?.some(a => a.id === selected && a.reconstructedFrom) &&
          <button type="button" className="text-sky-300" onClick={() => select(legId)}>恢复原路线</button>}
        <div className="flex items-center gap-3">
          {link && <a href={link} target="_blank" rel="noopener noreferrer" title={trip ? '在高德打开本段起终点' : '在高德打开局部核查位置'} className="inline-flex items-center gap-1 text-sky-300">
            高德自行车{trip ? ' · 整段' : ''} <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </a>}
          <button type="button" data-testid="retry-amap-review" disabled={busy} aria-busy={busy}
            onClick={() => void retry(legId)} className="text-sky-300 disabled:opacity-50">
            {busy ? '核对中…' : '重新核对'}
          </button>
        </div>
      </div>
    </details>
  )
}
