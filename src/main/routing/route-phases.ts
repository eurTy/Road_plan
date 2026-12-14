import { fastHaversineMeters, ROUTE_LEG_LIMIT_M } from '../../shared/geo'
import { isValidElevation } from '../../shared/elevation-quality'
import { routeGeometry } from '../../shared/route-choices'
import { usesRestrictedCarriageway } from '../../shared/route-alignment'
import type { RouteResult, RouteReview, RouteTimings, RouteGeometry } from '../../shared/types'
import { addRouteAlternative } from './route-alternatives'
import { safetyDetourLimit } from './cycling-strategy'

export const REVIEW_TIMEOUT_MS = 19_000

export function newTimings(): RouteTimings {
  return {
    tileCheckMs: 0, baselineSolveMs: 0, strategySolveMs: 0, accessAuditMs: 0, nationalRoadLookupMs: 0,
    amapQueueWaitMs: 0, amapHttpMs: 0, providerConnectionMs: 0, nogoSolveMs: 0, firstRouteVisibleMs: 0,
    finalReviewMs: 0, amapRequests: 0, amapReuses: 0, localSolves: 0, localReuses: 0
  }
}

// Span totals overlap when searches run concurrently. First and final times use one wall clock.
export async function timed<T>(metrics: RouteTimings | undefined, field: keyof RouteTimings, work: () => Promise<T>) {
  if (!metrics) return work()
  const start = performance.now()
  try { return await work() }
  finally { metrics[field] += Math.round(performance.now() - start) }
}

function sameEnds(a: RouteGeometry, b: RouteGeometry) {
  return [0, -1].every(i => {
    const p = a.coordinates.at(i), q = b.coordinates.at(i)
    return p && q && fastHaversineMeters(p[0], p[1], q[0], q[1]) <= 2
  })
}

const unknownFerry = (r: RouteGeometry) => r.parts?.some(p => p.ferry?.bicycle === 'unknown')
const graph3D = (r: RouteGeometry) => !r.auditIncomplete && r.coordinates.every(p => isValidElevation(p[2])) &&
  r.parts?.every(p => !p.gradeUnknown && (p.source === 'local-brouter' || p.source === 'online-brouter'))

/** Only a demonstrated safety improvement may change the route a rider has already seen. */
export function mergeReviewedRoute(first: RouteResult, checked: RouteResult): RouteResult {
  if (checked.blockedByProhibition || checked.routingIssue?.code === 'blocked-ferry' ||
      checked.routingIssue?.code === 'blocked-crossing') return checked
  if (checked.limitExceededM || checked.aborted) return first
  const review = checked.review ?? first.review
  const same = first.coordinates === checked.coordinates || first.coordinates.length === checked.coordinates.length &&
    first.coordinates.every(([x, y], i) => x === checked.coordinates[i][0] && y === checked.coordinates[i][1])
  const exposed = first.risks?.filter(r => (r.kind === 'bridge' || r.kind === 'tunnel') &&
    r.access === 'unverified' && r.highMotorExposure) ?? []
  const admissible = (r: RouteGeometry) => !r.routingIssue && r.distanceM <= ROUTE_LEG_LIMIT_M && sameEnds(first, r) &&
    !!r.parts?.length && !r.parts.some(p => p.source === 'direct') && !r.risks?.some(k => k.access === 'prohibited')
  if (exposed.length || unknownFerry(first)) {
    const upgrades = [checked, ...(checked.review?.alternatives ?? []).filter(a => !a.reviewOnly).map(a => a.path)]
      .filter(r => admissible(r) && !unknownFerry(r) && !r.risks?.some(k => k.access) &&
        (graph3D(r) || r.parts?.some(p => p.source === 'amap-cycling')) &&
        (!exposed.length || r.distanceM <= safetyDetourLimit(first.distanceM)) &&
        exposed.every(k => !usesRestrictedCarriageway(k.coordinates, r.coordinates) &&
          !usesRestrictedCarriageway([...k.coordinates].reverse(), r.coordinates)))
      .sort((a, b) => Number(!!graph3D(b)) - Number(!!graph3D(a)) || a.distanceM - b.distanceM)
    const best = upgrades[0]
    if (best) return {
      ...first, ...routeGeometry(best), source: best === checked ? checked.source : best.parts![0].source,
      graphAccessComplete: best === checked ? checked.graphAccessComplete : undefined,
      strategyEvaluation: best === checked ? checked.strategyEvaluation : undefined,
      review: review && { ...review, alternatives: review.alternatives?.filter(a => a.path !== best) }
    }
  }
  if (same) {
    // Keep the original elevation and audit evidence. Newly disputed access
    // on this road still has to reach the navigation export checks.
    const extra = checked.risks?.filter(r => r.access && !first.risks?.some(old =>
      old.kind === r.kind && old.access === r.access && old.requiresExportReview === r.requiresExportReview &&
      usesRestrictedCarriageway(r.coordinates, old.coordinates)))
    return { ...first, review,
      risks: extra?.length ? [...first.risks ?? [], ...extra] : first.risks,
      needsManualVerify: first.needsManualVerify || checked.needsManualVerify }
  }
  const card: RouteReview = review ?? { reason: 'strategy', label: '备选路线', amapUrl: '', options: [] }
  const alternatives = (card.alternatives ?? []).filter(a => a.reviewOnly || (admissible(a.path) &&
    !a.path.coordinates.every(([x, y], i) => x === first.coordinates[i]?.[0] && y === first.coordinates[i]?.[1])))
  if (checked.source !== 'direct' && admissible(checked)) {
    addRouteAlternative(alternatives, first, checked, { id: 'reviewed-road', section: 0,
      source: checked.parts?.some(p => p.source === 'amap-cycling') ? 'amap' : 'brouter',
      roadRef: checked.parts?.find(p => p.roadRef)?.roadRef })
  }
  return { ...first, review: review || alternatives.length ? { ...card, alternatives } : undefined }
}
