import { fastHaversineMeters } from './geo'
import { measureCompletedRoutes, normalizeRouteElevations, projectOnCompletedRoute } from './route-measurements'
import type { RoutePlan } from './types'

/** Split only at explicit transfers. Every other leg must still pass the navigation export checks. */
export function transferSections(plan: RoutePlan): RoutePlan[] {
  if (!plan.legs.some(leg => leg.mode === 'transfer')) return [plan]

  const sections: RoutePlan[] = []
  let start = 0
  for (let end = 0; end <= plan.legs.length; end++) {
    if (end < plan.legs.length && plan.legs[end].mode !== 'transfer') continue
    if (end > start) {
      const number = String(sections.length + 1).padStart(2, '0')
      const legs = normalizeRouteElevations(plan.legs.slice(start, end).map((leg, index) => ({
        ...leg, fromIndex: index, toIndex: index + 1
      })))
      const stats = measureCompletedRoutes(legs)
      sections.push({
        id: `${plan.id}-${number}`,
        name: `${number} · ${plan.name}`,
        waypoints: plan.waypoints.slice(start, end + 1),
        legs,
        cuePoints: [],
        totalDistanceM: stats.distanceM,
        totalAscentM: stats.ascentM,
        totalDescentM: stats.descentM
      })
    }
    start = end + 1
  }

  // Both ends of a zero-distance transfer share a mileage. Resolve ties on overlapping roads by chainage.
  for (const cue of plan.cuePoints) {
    let best: { section: RoutePlan; offset: number; error: number; distanceM: number } | undefined
    let priorM = 0
    for (const section of sections) {
      const hit = projectOnCompletedRoute(section.legs, cue.lon, cue.lat, undefined, cue.distanceM - priorM)
      if (hit) {
        const offset = fastHaversineMeters(cue.lon, cue.lat, hit.snappedLon, hit.snappedLat)
        const error = Math.abs(priorM + hit.distanceM - cue.distanceM)
        if (!best || offset < best.offset || (offset === best.offset && error < best.error)) {
          best = { section, offset, error, distanceM: hit.distanceM }
        }
      }
      priorM += section.totalDistanceM
    }
    if (best) best.section.cuePoints.push({ ...cue, distanceM: best.distanceM })
  }
  for (const section of sections) section.cuePoints.sort((a, b) => a.distanceM - b.distanceM)
  return sections
}
