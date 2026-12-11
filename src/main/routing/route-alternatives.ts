import { geojsonRbush, lineString } from '@turf/turf'
import { computeDistanceAlongRouteMeters, computeGeodesicLengthMeters, fastHaversineMeters, interpolateRouteCoordinate, pointToSegmentMeters } from '../../shared/geo'
import { routeGeometry } from '../../shared/route-choices'
import type { Coord, RouteAlternative, RouteGeometry } from '../../shared/types'
import { avoidsCyclingCrossing, matchesCyclingPath } from './amap-cycling-review'
import { distanceSamples, reviewEndpoints, sharedReviewSection } from './local-route-review'
import { compareRoutePaths, retainRoadEvidence, type AuditedGeometry } from './route-equivalence'

const xy = ([x, y]: Coord): [number, number] => [x, y]
const gap = (a: Coord, b: Coord) => fastHaversineMeters(a[0], a[1], b[0], b[1])
const node = (p: Coord) => p[0].toFixed(6) + ',' + p[1].toFixed(6)
const sameNode = (a: Coord, b: Coord) => a[0] === b[0] && a[1] === b[1]
const reviewedBypasses = new WeakMap<RouteGeometry, Coord[]>()

function differentReviewedCrossing(a: RouteGeometry, b: RouteGeometry): boolean {
  return [[a,b], [b,a]].some(([avoiding, passing]) => {
    const crossing = reviewedBypasses.get(avoiding)
    if (!crossing || !avoidsCyclingCrossing(crossing, avoiding.coordinates)) return false
    const section = sharedReviewSection(passing.coordinates, reviewEndpoints(crossing))
    return !!section && matchesCyclingPath(crossing, section)
  })
}

function commonEndpoint(base: Coord[], candidate: Coord[], end: boolean): boolean {
  const i = end ? base.length - 1 : 0, j = end ? candidate.length - 1 : 0
  const a = base[i], b = candidate[j]
  if (sameNode(a, b)) return true
  if (gap(a, b) > 2) return false
  // BRouter's projected waypoint can shift by several microdegrees on a second
  // solve. Reuse the original endpoint only on the same edge to the same graph node.
  const step = end ? -1 : 1
  let nextA = i + step, nextB = j + step
  while (base[nextA] && sameNode(base[nextA], a)) nextA += step
  while (candidate[nextB] && sameNode(candidate[nextB], b)) nextB += step
  const nodeA = base[nextA], nodeB = candidate[nextB]
  if (!nodeA || !nodeB || !sameNode(nodeA, nodeB)) return false
  return Math.min(pointToSegmentMeters(...xy(a), ...xy(b), ...xy(nodeB)),
    pointToSegmentMeters(...xy(b), ...xy(a), ...xy(nodeA))) <= 0.35
}

function offRoad(point: Coord, road: Coord[]): number {
  const projection = computeDistanceAlongRouteMeters([{ coordinates: road }], point[0], point[1])
  return gap(point, [projection.snappedLon, projection.snappedLat])
}

/** Use the interior of a divergent corridor. Forcing the old bridgeheads produces
 * needless returns on the approaches when the actual turn is farther upstream. */
export function corridorGuides(reference: Coord[], original: Coord[], toleranceM: number): [number, number][] {
  const length = computeGeodesicLengthMeters(reference)
  const distinct = distanceSamples(reference, Math.min(120, Math.max(12, Math.ceil(length / 60))))
    .filter((point) => offRoad(point, original) > toleranceM)
  if (distinct.length <= 5) return distinct.map(xy)
  return Array.from({ length: 5 }, (_, i) => xy(distinct[Math.round((i + 0.5) * distinct.length / 5 - 0.5)]))
}

/** Find an upstream departure and downstream rejoin on the original road. A
 * provider queried at bridge approaches can backtrack to roads we already passed.
 * The matches guide a fresh graph solve. They are never used to splice geometry. */
export function anchorReviewCorridor(original: Coord[], window: Coord[]) {
  const ends = [window[0], window[window.length - 1]].map((p) => computeDistanceAlongRouteMeters([{ coordinates: original }], ...xy(p)))
  const canLocateWindow = ends[1].distanceM > ends[0].distanceM && ends.every((e, i) =>
    gap([e.snappedLon, e.snappedLat], i === 0 ? window[0] : window[window.length - 1]) <= 40)
  const tree = geojsonRbush<GeoJSON.LineString, { i: number; along: number }>()
  let along = 0
  if (canLocateWindow) tree.load(original.slice(1).map((p, i) => {
    const edge = lineString([original[i], p], { i, along })
    along += gap(original[i], p)
    return edge
  }))
  return (reference: Coord[]) => {
    if (!canLocateWindow || reference.length < 2) return { coordinates: reference, extraM: Infinity }
    const length = computeGeodesicLengthMeters(reference)
    const spacing = Math.max(50, length / 400)
    const points: Coord[] = [reference[0]]
    for (let i = 1; i < reference.length; i++) {
      const divisions = Math.ceil(gap(reference[i - 1], reference[i]) / spacing)
      for (let j = 1; j < divisions; j++) points.push(interpolateRouteCoordinate(reference[i - 1], reference[i], j / divisions))
      points.push(reference[i])
    }
    let travelled = 0, firstIndex = 0, lastIndex = points.length - 1
    let bestStart = { index: 0, cost: ends[0].distanceM }
    let extraM = length + ends[0].distanceM - ends[1].distanceM
    for (let i = 0; i < points.length; i++) {
      if (i) travelled += gap(points[i - 1], points[i])
      const [lon, lat] = points[i]
      const dy = 25 / 110000, dx = dy / Math.max(0.1, Math.cos(lat * Math.PI / 180))
      const neighbours = tree.search([lon - dx, lat - dy, lon + dx, lat + dy]).features
      const at: number[] = []
      for (const { properties } of neighbours) {
        const edge = [original[properties.i], original[properties.i + 1]]
        const hit = computeDistanceAlongRouteMeters([{ coordinates: edge }], lon, lat)
        if (gap(points[i], [hit.snappedLon, hit.snappedLat]) <= 22) at.push(properties.along + hit.distanceM)
      }
      if (i === points.length - 1) at.push(ends[1].distanceM)
      for (const distance of at) {
        if (i > bestStart.index && distance >= ends[1].distanceM - 25) {
          const cost = bestStart.cost + travelled - distance
          if (cost < extraM - 30) {
            firstIndex = bestStart.index
            lastIndex = i
            extraM = cost
          }
        }
        if (distance <= ends[0].distanceM + 25 && distance - travelled < bestStart.cost) bestStart = { index: i, cost: distance - travelled }
      }
    }
    return { coordinates: points.slice(firstIndex, lastIndex + 1), extraM }
  }
}

// Only the different stretches are compared. A five-hundred-metre diversion on
// a hundred-kilometre leg must not disappear inside an overall similarity score.
function differingStretch(path: Coord[], other: Coord[]): Coord[] {
  let start = 0, tail = 0
  const common = Math.min(path.length, other.length)
  while (start < common && sameNode(path[start], other[start])) start++
  if (start === common && path.length === other.length) return []
  while (tail < common - start && sameNode(path[path.length - tail - 1], other[other.length - tail - 1])) tail++
  return path.slice(Math.max(0, start - 1), Math.min(path.length, path.length - tail + 1))
}

function progressDifference(path: Coord[], other: Coord[]): { separation: number; point: Coord } {
  const length = computeGeodesicLengthMeters(path)
  const scale = length > 0 ? computeGeodesicLengthMeters(other) / length : 0
  let travelled = 0, offset = 0, at = 1
  let edge = gap(other[0], other[1])
  let largest = { separation: 0, point: path[0] }
  for (let i = 1; i < path.length; i++) {
    travelled += gap(path[i - 1], path[i])
    const distance = travelled * scale
    while (at < other.length - 1 && offset + edge < distance) {
      offset += edge
      at++
      edge = gap(other[at - 1], other[at])
    }
    const ratio = edge ? Math.max(0, Math.min(1, (distance - offset) / edge)) : 0
    const separation = gap(path[i], interpolateRouteCoordinate(other[at - 1], other[at], ratio))
    if (separation > largest.separation) largest = { separation, point: path[i] }
  }
  return largest
}

function doubledEdges(line: Coord[]): Set<string> {
  const forward = new Set<string>(), doubled = new Set<string>()
  for (let i = 1; i < line.length; i++) {
    const a = node(line[i - 1]), b = node(line[i])
    if (a === b) continue
    if (forward.has(b + '/' + a) && gap(line[i - 1], line[i]) > 4) doubled.add(a < b ? a + '/' + b : b + '/' + a)
    forward.add(a + '/' + b)
  }
  return doubled
}

export function addRouteAlternative(
  alternatives: RouteAlternative[], base: AuditedGeometry, result: AuditedGeometry,
  meta: Pick<RouteAlternative, 'id' | 'section' | 'source' | 'roadRef' | 'bypass'>, crossing?: Coord[]
): RouteAlternative | undefined {
  const line = result.coordinates, original = base.coordinates
  if (line.length < 2 || original.length < 2 || !commonEndpoint(original, line, false) ||
      !commonEndpoint(original, line, true)) return
  const path = routeGeometry(result)
  path.coordinates = line.slice()
  path.coordinates[0] = original[0]
  path.coordinates[line.length - 1] = original[original.length - 1]
  retainRoadEvidence(result, path)
  const reviewed = crossing ?? reviewedBypasses.get(result)
  if (meta.bypass && reviewed) reviewedBypasses.set(path, reviewed)
  const comparison = compareRoutePaths(path, base)
  if (comparison.kind !== 'different' && !differentReviewedCrossing(path, base)) return
  const returns = doubledEdges(path.coordinates)
  if (returns.size) {
    const existing = doubledEdges(original)
    if ([...returns].some((edge) => !existing.has(edge))) return
  }
  const duplicate = alternatives.find((a) => compareRoutePaths(path, a.path).kind !== 'different' && !differentReviewedCrossing(path, a.path))
  // Keep the geometry and evidence of the same candidate together. An Amap
  // match or confirmed crossing detour on a nearby road cannot relabel our line.
  const evidenceRank = (c: Pick<RouteAlternative, 'source' | 'bypass'>, p: RouteGeometry) =>
    (p.parts?.some((part) => part.ferry?.bicycle === 'unknown') ? -4 : 0) + (c.bypass ? 2 : 0) + (c.source === 'amap' ? 1 : 0)
  if (duplicate && evidenceRank(duplicate, duplicate.path) >= evidenceRank(meta, path)) return duplicate
  const branch = differingStretch(path.coordinates, original), other = differingStretch(original, path.coordinates)
  let anchor = comparison.kind === 'different' && comparison.point || line[Math.floor(line.length / 2)]
  if (branch.length >= 2 && other.length >= 2) {
    const samples = [...distanceSamples(branch, 25), progressDifference(branch, other).point]
    let separation = offRoad(anchor, other)
    for (const p of samples) {
      const offset = offRoad(p, other)
      if (offset > separation + 0.5) {
        anchor = p
        separation = offset
      }
    }
  }
  path.distanceM = Math.round(computeGeodesicLengthMeters(path.coordinates))
  const alternative = { ...meta, anchor: xy(anchor), path }
  if (duplicate) {
    Object.assign(duplicate, alternative, { id: duplicate.id, bypass: meta.bypass, roadRef: meta.roadRef })
    return duplicate
  }
  alternatives.push(alternative)
  return alternative
}

/** Verify the guided path actually visits the offered corridor in travel order.
 * Both graphs may have different approach geometry before and after this span. */
export function followsCorridor(reference: Coord[], path: Coord[], guides: [number, number][], provider = false): boolean {
  if (!guides.length || reference.length < 2 || path.length < 2) return false
  let previous = -1
  for (const p of guides) {
    const hit = computeDistanceAlongRouteMeters([{ coordinates: path }], ...p)
    if (gap(p, [hit.snappedLon, hit.snappedLat]) > 25 || hit.distanceM < previous - 5) return false
    previous = hit.distanceM
  }
  const aligned = (ref: Coord[], actual: Coord[]) => {
    if (!matchesCyclingPath(ref, actual)) return false
    if (!provider) return true
    // The broader alignment test alone can match the wrong parallel carriageway.
    // Compare the returned provider polyline itself, in both travel directions.
    return [[ref, actual], [actual, ref]].every(([line, target]) => {
      const samples = distanceSamples(line, 24)
      return samples.filter((p) => offRoad(p, target) <= 12).length >= samples.length * 0.75
    })
  }
  const fullEnds: [[number, number], [number, number]] = [xy(reference[0]), xy(reference[reference.length - 1])]
  const full = sharedReviewSection(path, fullEnds)
  if (full && aligned(reference, full)) return true
  if (guides.length < 2) return false
  const ends: [[number, number], [number, number]] = [guides[0], guides[guides.length - 1]]
  const ref = sharedReviewSection(reference, ends), actual = sharedReviewSection(path, ends)
  return !!ref && !!actual && aligned(ref, actual)
}
