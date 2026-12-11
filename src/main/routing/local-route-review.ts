import { booleanPointInPolygon } from '@turf/turf'
import { wgs84ToGcj02Coord } from '../../shared/coords'
import { computeDistanceAlongRouteMeters, computeGeodesicLengthMeters, fastHaversineMeters, interpolateRouteCoordinate } from '../../shared/geo'
import type { Coord, RouteReview, RouteReviewOption } from '../../shared/types'
// Natural Earth 5.1.2 (public domain), 1:10m map units. Retain the CHN map unit;
// add a 1.5 km coastal margin only outside land, excluding a 2.5 km margin around
// every other map unit (including HKG, MAC and TWN). The returned points are still
// actual route vertices: this compensates for simplified coastlines at urban piers.
import mainland from './data/route-review-region.json'
import type { NationalRoadDetour } from './national-roads'
import type { ReviewCrossing } from './structure-access'

const STRUCTURE_APPROACH_M = 180
// Keep decision points on the approaches in reach when comparing divided carriageways.
const CARRIAGEWAY_APPROACH_M = 1500
const MIN_APPROACH_M = 30

export interface ReviewWindow {
  reason: RouteReview['reason']
  label: string
  coordinates: Coord[]
  nationalRoad?: NationalRoadDetour
  crossingPoint?: [number, number]
  crossing?: Coord[]
  kind?: 'bridge' | 'tunnel'
  waypointSpan?: number
}

export function reviewEndpoints(coordinates: Coord[]): [[number, number], [number, number]] {
  const [fromLon, fromLat] = coordinates[0]
  const [toLon, toLat] = coordinates[coordinates.length - 1]
  return [[fromLon, fromLat], [toLon, toLat]]
}

export function isMainlandPoint(point: Coord): boolean {
  return booleanPointInPolygon([point[0], point[1]], mainland as GeoJSON.MultiPolygon)
}

export function amapCyclingReviewUrl(points: [[number, number], [number, number]]): string | undefined {
  if (!points.every(isMainlandPoint)) return
  const format = (point: [number, number]) => {
    const [lon, lat] = wgs84ToGcj02Coord(point)
    return `${lon.toFixed(6)},${lat.toFixed(6)},`
  }
  const params = new URLSearchParams({
    from: format(points[0]), to: format(points[1]), type: 'ride', ride_type: 'bike', platform: 'pc', src: 'RoadPlanStudio'
  })
  return `https://www.amap.com/ssr/embed/dir?${params}`
}

export function clipByDistance(route: Coord[], fromM: number, toM: number): Coord[] {
  const clipped: Coord[] = []
  let distanceM = 0
  for (let i = 1; i < route.length; i++) {
    const [a, b] = [route[i - 1], route[i]]
    const lengthM = fastHaversineMeters(a[0], a[1], b[0], b[1])
    if (lengthM === 0) continue
    const endM = distanceM + lengthM
    if (endM > fromM) {
      if (clipped.length === 0) clipped.push(interpolateRouteCoordinate(a, b, Math.max(0, (fromM - distanceM) / lengthM)))
      if (endM >= toM) {
        clipped.push(interpolateRouteCoordinate(a, b, (toM - distanceM) / lengthM))
        break
      }
      clipped.push(b)
    }
    distanceM = endM
  }
  return clipped
}

export function distanceSamples(line: Coord[], count: number): Coord[] {
  const length = computeGeodesicLengthMeters(line)
  const samples: Coord[] = []
  let travelled = 0
  for (let i = 1; i < line.length && samples.length < count; i++) {
    const a = line[i - 1], b = line[i], edge = fastHaversineMeters(a[0], a[1], b[0], b[1])
    if (!edge) continue
    while (samples.length < count) {
      const at = (samples.length + 0.5) * length / count
      if (at > travelled + edge) break
      samples.push(interpolateRouteCoordinate(a, b, (at - travelled) / edge))
    }
    travelled += edge
  }
  return samples
}

export function structureReviewWindow(
  route: Coord[], risk: Pick<ReviewCrossing, 'label' | 'coordinates'>, reason: 'structure' | 'carriageway'
): ReviewWindow | undefined {
  if (route.length < 2 || risk.coordinates.length < 2) return
  const [start, end] = reviewEndpoints(risk.coordinates)
  const first = computeDistanceAlongRouteMeters([{ coordinates: route }], ...start)
  const last = computeDistanceAlongRouteMeters([{ coordinates: route }], ...end)
  if (fastHaversineMeters(...start, first.snappedLon, first.snappedLat) > 5 ||
      fastHaversineMeters(...end, last.snappedLon, last.snappedLat) > 5 || last.distanceM <= first.distanceM) return
  const approachM = reason === 'carriageway' ? CARRIAGEWAY_APPROACH_M : STRUCTURE_APPROACH_M
  const totalM = computeGeodesicLengthMeters(route)
  let coordinates = clipByDistance(route, Math.max(0, first.distanceM - approachM), last.distanceM + approachM)
  if (coordinates.length < 2) return
  // Shorelines on a land polygon can cut across a reclaimed approach. Select actual
  // on-road points on the respective approaches, keeping both queries inside the region.
  const ends = reviewEndpoints(coordinates)
  if (!ends.every(isMainlandPoint)) {
    const landAnchor = (target: Coord, lower: number, upper: number) => {
      if (isMainlandPoint(target)) return target
      return clipByDistance(route, Math.max(0, lower), upper).filter(isMainlandPoint).sort((a, b) =>
        fastHaversineMeters(a[0], a[1], target[0], target[1]) -
        fastHaversineMeters(b[0], b[1], target[0], target[1]))[0]
    }
    const startAnchor = landAnchor(ends[0], first.distanceM - approachM - 1500, first.distanceM - MIN_APPROACH_M)
    const endAnchor = landAnchor(ends[1], last.distanceM + MIN_APPROACH_M, last.distanceM + approachM + 1500)
    if (!startAnchor || !endAnchor) return
    const section = sharedReviewSection(route, [[startAnchor[0], startAnchor[1]], [endAnchor[0], endAnchor[1]]])
    if (!section) return
    coordinates = section
  }
  const [from, to] = reviewEndpoints(coordinates)
  // A clicked endpoint can be exactly at the first tagged bridge edge. Query
  // that actual point when no further approach exists on the user's route;
  // any proposed replacement still has to reach the original graph position.
  if ((first.distanceM >= MIN_APPROACH_M && fastHaversineMeters(...from, ...start) < MIN_APPROACH_M) ||
      (totalM - last.distanceM >= MIN_APPROACH_M && fastHaversineMeters(...end, ...to) < MIN_APPROACH_M)) return
  const middle = Math.floor(risk.coordinates.length / 2)
  const [lon, lat] = interpolateRouteCoordinate(risk.coordinates[middle - 1], risk.coordinates[middle], 0.5)
  return { reason, label: risk.label, coordinates, crossingPoint: [lon, lat], crossing: risk.coordinates }
}

export function sharedReviewSection(route: Coord[], points: [[number, number], [number, number]]): Coord[] | undefined {
  const start = computeDistanceAlongRouteMeters([{ coordinates: route }], ...points[0])
  const end = computeDistanceAlongRouteMeters([{ coordinates: route }], ...points[1])
  if (end.distanceM - start.distanceM < 30 ||
      fastHaversineMeters(...points[0], start.snappedLon, start.snappedLat) > 40 ||
      fastHaversineMeters(...points[1], end.snappedLon, end.snappedLat) > 40) return
  return clipByDistance(route, start.distanceM, end.distanceM)
}

export function sameReviewPath(a: RouteReviewOption, b: RouteReviewOption): boolean {
  if (Math.abs(a.distanceM - b.distanceM) > Math.max(30, a.distanceM * 0.01)) return false
  const stride = Math.max(1, Math.floor(a.coordinates.length / 24))
  return a.coordinates.every(([lon, lat], i) => {
    if (i % stride !== 0 && i !== a.coordinates.length - 1) return true
    const match = computeDistanceAlongRouteMeters([{ coordinates: b.coordinates }], lon, lat)
    return fastHaversineMeters(lon, lat, match.snappedLon, match.snappedLat) <= 8
  })
}
