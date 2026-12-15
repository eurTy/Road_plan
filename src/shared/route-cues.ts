import type { CuePoint, RouteLeg } from './types'
import { fastHaversineMeters } from './geodesic'
import { measureCompletedRoutes, projectOnCompletedRoute } from './route-measurements'

export function syncCueDistances(cuePoints: CuePoint[], legs: RouteLeg[]): CuePoint[] {
  if (!cuePoints.length) return cuePoints
  const measured = measureCompletedRoutes(legs)
  const pending = legs.some(l => l.isPending)
  return cuePoints.map(cp => {
    const index = cp.anchor ? legs.findIndex(l => l.id === cp.anchor!.legId) : -1
    if (pending && (index < 0 || legs.slice(0, index + 1).some(l => l.isPending))) return cp
    const range = measured.ranges.find(r => r.legIndex === index)
    const expected = range && cp.anchor ? range.startM + measured.legs[index].distanceM * cp.anchor.fraction : cp.distanceM
    const prior = range && projectOnCompletedRoute(legs, cp.lon, cp.lat, index, expected)
    const offset = (p: NonNullable<typeof prior>) => fastHaversineMeters(cp.lon, cp.lat, p.snappedLon, p.snappedLat)
    const hit = prior && offset(prior) <= 2 ? prior : projectOnCompletedRoute(legs, cp.lon, cp.lat, undefined, expected)
    if (!hit || (cp.anchor && offset(hit) > Math.max(50, cp.anchor.offsetM + 25))) {
      return { ...cp, detached: true as const }
    }
    const start = measured.ranges.find(r => r.legIndex === hit.legIndex)!.startM
    const fraction = Math.min(1, Math.max(0, (hit.distanceM - start) / Math.max(1, measured.legs[hit.legIndex].distanceM)))
    return { ...cp, distanceM: hit.distanceM, detached: undefined,
      anchor: { legId: legs[hit.legIndex].id, fraction, offsetM: offset(hit) } }
  }).sort((a, b) => a.distanceM - b.distanceM)
}

export function reverseCues(cues: CuePoint[], before: RouteLeg[], after: RouteLeg[]) {
  const totalM = measureCompletedRoutes(before).distanceM
  return cues.map(cp => {
    const i = before.findIndex(l => l.id === cp.anchor?.legId)
    const mirror = after[after.length - i - 1]
    return { ...cp, distanceM: Math.max(0, totalM - cp.distanceM),
      anchor: mirror && cp.anchor ? { ...cp.anchor, legId: mirror.id, fraction: 1 - cp.anchor.fraction } : undefined }
  }).reverse()
}
