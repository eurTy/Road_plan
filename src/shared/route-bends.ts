import { computeDistanceAlongRouteMeters, fastHaversineMeters, interpolateRouteCoordinate, pointToSegmentMeters } from './geo'
import type { Coord, RoutePart } from './types'

type Point = [number, number]
const gap = (a: Coord, b: Coord) => fastHaversineMeters(a[0], a[1], b[0], b[1])

export interface BendProjection {
  index: number
  point: Point
  segmentEnd: number
  distanceM: number
  alongM: number
}

// Forward-only matching gives repeated visits to the same junction the same ordering in the UI and the solver.
export function projectBends(coords: Coord[], controls: Point[], radiusM = Infinity): BendProjection[] | undefined {
  const matches: BendProjection[] = []
  if (!controls.length) return matches
  let travelled = 0
  let segment = 1
  let fraction = 0
  for (const [lon, lat] of controls) {
    let best: { segment: number; distanceM: number } | undefined
    for (let i = segment; i < coords.length; i++) {
      const offset = i === segment ? fraction : 0
      const a = offset > 0 ? interpolateRouteCoordinate(coords[i - 1], coords[i], offset) : coords[i - 1]
      const b = coords[i]
      const distanceM = pointToSegmentMeters(lon, lat, a[0], a[1], b[0], b[1])
      if (distanceM > radiusM) continue
      if (best && distanceM >= best.distanceM) continue
      best = { segment: i, distanceM }
      if (distanceM <= 0.1) break
    }
    if (!best) return
    for (let i = segment; i < best.segment; i++) travelled += gap(coords[i - 1], coords[i])
    const offset = best.segment === segment ? fraction : 0
    segment = best.segment
    const start = interpolateRouteCoordinate(coords[segment - 1], coords[segment], offset)
    const nearest = computeDistanceAlongRouteMeters([{ coordinates: [start, coords[segment]] }], lon, lat)
    fraction = offset + (1 - offset) * nearest.fraction
    const position = interpolateRouteCoordinate(coords[segment - 1], coords[segment], fraction)
    matches.push({ index: fraction < 0.5 ? segment - 1 : segment, segmentEnd: segment,
      distanceM: best.distanceM, alongM: travelled + gap(coords[segment - 1], coords[segment]) * fraction, point: [position[0], position[1]] })
  }
  return matches
}

const retraceChecks = [3, 7, 12, 18, 25, 36, 52, 75, 105]

function partsByEdge(line: Coord[], parts?: RoutePart[]) {
  if (!parts?.length) return
  const edges = new Array<RoutePart>(line.length - 1)
  for (const part of parts) edges.fill(part, part.startIndex, part.endIndex)
  return edges
}

/** Walk both arms at equal chainage. Beyond the initial probes, compare every vertex of either arm. */
function traceAt(line: Coord[], tip: number, limit: number, edges?: RoutePart[]) {
  let left = tip, right = tip, back = 0, ahead = 0, probe = 0, overlap = 0
  while (left > 0 && right + 1 < line.length && overlap < limit) {
    const u = gap(line[left], line[left - 1]), v = gap(line[right], line[right + 1])
    if (!u) { left--; continue }
    if (!v) { right++; continue }
    const l = edges?.[left - 1], r = edges?.[right]
    if (l?.ferry || r?.ferry || l?.source === 'direct' || r?.source === 'direct' ||
        !!l?.gradeCorrected !== !!r?.gradeCorrected || l?.roadRef && r?.roadRef && l.roadRef !== r.roadRef) break
    const at = Math.min(back + u, ahead + v, retraceChecks[probe] ?? Infinity, limit)
    const a = interpolateRouteCoordinate(line[left], line[left - 1], (at - back) / u)
    const b = interpolateRouteCoordinate(line[right], line[right + 1], (at - ahead) / v)
    if (gap(a, b) > Math.min(1.5, Math.max(3, at) * 0.16)) break
    if (a[2] != null && b[2] != null) {
      const z = line[tip][2]
      if (Math.abs(a[2] - b[2]) > 1.5 || (z != null && (a[2] - z) * (z - b[2]) > 0.25)) {
        if (at <= 105) return
        break
      }
    }
    if (at === back + u) { left--; back = at }
    if (at === ahead + v) { right++; ahead = at }
    if (at === retraceChecks[probe]) probe++
    overlap = at
  }
  if (overlap < 18) return
  return { oneWayM: overlap, extraM: overlap * 2, startIndex: left, endIndex: right, tipIndex: tip }
}

export interface Retrace {
  indices: number[]
  oneWayM: number
  extraM: number
  startIndex: number
  endIndex: number
  tipIndex: number
}

export function measureRetraces(line: Coord[], via: Point[], parts?: RoutePart[], allowedShapeIndices?: number[]): Retrace[] {
  if (!via.length || line.length < 3) return []
  const controls = projectBends(line, via)
  if (!controls) return []
  const allowed = allowedShapeIndices && new Set(allowedShapeIndices)
  const stops = allowed ? controls.filter((_, i) => !allowed.has(i)) : []
  const edges = partsByEdge(line, parts)
  const results: Retrace[] = []
  let measuredUntil = 0
  for (const [i, hit] of controls.entries()) {
    if (allowed && !allowed.has(i)) continue
    // A via can be snapped a little short of a dead end. Look only at its incident vertices.
    for (const tip of [hit.segmentEnd - 1, hit.segmentEnd]) {
      const offset = gap(line[tip], hit.point)
      if (offset > 5) continue
      const apex = hit.alongM + (tip === hit.segmentEnd ? offset : -offset)
      let limit = apex - measuredUntil
      for (const stop of stops) limit = Math.min(limit, Math.abs(stop.alongM - apex))
      if (limit < 18) continue
      const trace = traceAt(line, tip, limit, edges)
      if (!trace) continue
      const indices: number[] = []
      for (const [j, pin] of controls.entries()) {
        if ((!allowed || allowed.has(j)) && Math.abs(pin.alongM - apex) < trace.oneWayM - 2) indices.push(j)
      }
      results.push({ ...trace, indices })
      measuredUntil = apex + trace.oneWayM
      break
    }
  }
  return results
}

export function measurePreviewRetrace(left: Coord[], right: Coord[], leftParts?: RoutePart[], rightParts?: RoutePart[]) {
  if (left.length < 2 || right.length < 2 || gap(left.at(-1)!, right[0]) > 1) return
  const line = left.concat(right.slice(1))
  const offset = left.length - 1
  const parts = rightParts?.length ? [...leftParts ?? [], ...rightParts.map(part => ({
    ...part, startIndex: offset + part.startIndex, endIndex: offset + part.endIndex
  }))] : leftParts
  const trace = traceAt(line, offset, Infinity, partsByEdge(line, parts))
  if (trace) return { oneWayM: trace.oneWayM, extraM: trace.extraM, coordinates: line.slice(trace.startIndex, trace.endIndex + 1) }
}

export function retracedBends(line: Coord[], via: Point[], parts?: RoutePart[]): number[] {
  return measureRetraces(line, via, parts).flatMap(trace => trace.indices)
}

export function editBends(via: Point[], index: number, replace: boolean, target: Point | undefined,
  from: Coord, to: Coord, toleranceM: number, line?: Coord[]): Point[] {
  const next = via.slice()
  if (replace) next.splice(index, 1)
  // A drop on a different stretch of the same road must not force the solver backwards through a neighbour.
  if (target && line && next.length) {
    const targetOnRoad = projectBends(line, [target], Math.min(2, toleranceM))?.[0]
    if (targetOnRoad) {
      const pins = projectBends(line, via)
      if (pins) {
        const remaining = pins.filter((_, i) => !replace || i !== index)
        if (remaining.some(p => Math.abs(p.alongM - targetOnRoad.alongM) <= toleranceM)) return next
        index = remaining.filter(p => p.alongM < targetOnRoad.alongM).length
      }
    }
  }
  if (target && gap(target, next[index - 1] ?? from) > toleranceM && gap(target, next[index] ?? to) > toleranceM) {
    next.splice(index, 0, target)
  }
  return next
}
