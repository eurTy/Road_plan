import { fastHaversineMeters } from './geodesic'
import { isCyclingMode } from './route-choices'
import type { Coord, RouteLeg, RouteWaypoint } from './types'

const AUTO_SNAP_M = 50
const JOIN_M = 2

function roadEnd(leg: RouteLeg | undefined, end: boolean): Coord | undefined {
  if (!leg || !isCyclingMode(leg.mode) || leg.isPending || leg.isDirectFallback || leg.routingIssue ||
      leg.coordinates.length < 2 || leg.parts?.some(p => p.source === 'direct') ||
      leg.risks?.some(r => r.access === 'prohibited')) return
  const point = leg.coordinates.at(end ? -1 : 0)!
  if (Number.isFinite(point[0]) && Number.isFinite(point[1])) return point
}

// Retain the requested coordinate for drafts, privacy, undo and cache lookup.
export function routedWaypoint(legs: RouteLeg[], waypoint: RouteWaypoint, index: number): RouteWaypoint {
  const before = legs[index - 1], after = legs[index]
  const a = roadEnd(before, true), b = roadEnd(after, false)
  if ((before && !a) || (after && !b)) return waypoint
  if (a && b && fastHaversineMeters(a[0], a[1], b[0], b[1]) > JOIN_M) return waypoint
  const point = a ?? b
  if (!point || (point[0] === waypoint.lon && point[1] === waypoint.lat)) return waypoint
  for (const side of [a, b]) {
    if (side && fastHaversineMeters(waypoint.lon, waypoint.lat, side[0], side[1]) > AUTO_SNAP_M) return waypoint
  }
  return { ...waypoint, lon: point[0], lat: point[1] }
}

export function roadMatches(legs: RouteLeg[], waypoint: RouteWaypoint, index: number) {
  const matches: { lon: number; lat: number; distanceM: number; leg: number }[] = []
  for (const i of [index - 1, index]) {
    const point = roadEnd(legs[i], i !== index)
    if (!point) continue
    const [lon, lat] = point
    const distanceM = fastHaversineMeters(waypoint.lon, waypoint.lat, lon, lat)
    if (matches.some(p => fastHaversineMeters(p.lon, p.lat, lon, lat) <= JOIN_M)) continue
    matches.push({ lon, lat, distanceM, leg: i })
  }
  return matches.filter(p => p.distanceM > (matches.length > 1 ? JOIN_M : AUTO_SNAP_M))
}

export const matchLabel = (meters: number) => meters < 1000 ? Math.round(meters) + ' m' : (meters / 1000).toFixed(2) + ' km'
