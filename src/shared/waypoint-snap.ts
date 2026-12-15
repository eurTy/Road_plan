import { fastHaversineMeters } from './geodesic'
import { isCyclingMode } from './route-choices'
import type { RouteLeg, RouteWaypoint } from './types'

export function roadMatches(legs: RouteLeg[], waypoint: RouteWaypoint, index: number) {
  const matches: { lon: number; lat: number; distanceM: number; leg: number }[] = []
  for (const i of [index - 1, index]) {
    const leg = legs[i]
    if (!leg || !isCyclingMode(leg.mode) || leg.isPending || leg.isDirectFallback || leg.routingIssue ||
        leg.coordinates.length < 2 || leg.parts?.some(p => p.source === 'direct')) continue
    const [lon, lat] = leg.coordinates.at(i === index ? 0 : -1)!
    const distanceM = fastHaversineMeters(waypoint.lon, waypoint.lat, lon, lat)
    if (distanceM <= 50 || matches.some(p => fastHaversineMeters(p.lon, p.lat, lon, lat) <= 2)) continue
    matches.push({ lon, lat, distanceM, leg: i })
  }
  return matches
}

export const matchLabel = (meters: number) => meters < 1000 ? Math.round(meters) + ' m' : (meters / 1000).toFixed(2) + ' km'
