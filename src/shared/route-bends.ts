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

function retraceLength(line: Coord[], tip: number, parts?: RoutePart[]) {
  if (!tip || tip >= line.length - 1) return 0
  const sampler = (dir: number) => {
    let i = tip, along = 0
    return (distance: number) => {
      while (line[i + dir]) {
        const length = gap(line[i], line[i + dir])
        if (length > 0 && along + length >= distance) {
          return interpolateRouteCoordinate(line[i], line[i + dir], (distance - along) / length)
        }
        along += length
        i += dir
      }
    }
  }
  const backward = sampler(-1), forward = sampler(1)
  let overlap = 0
  for (const at of [3, 7, 12, 18, 25, 36, 52, 75, 105]) {
    const a = backward(at), b = forward(at)
    if (!a || !b || gap(a, b) > Math.min(1.5, at * 0.16)) break
    if (a[2] != null && b[2] != null) {
      const z = line[tip][2]
      if (Math.abs(a[2] - b[2]) > 1.5 || (z != null && (a[2] - z) * (z - b[2]) > 0.25)) return 0
    }
    overlap = at
  }
  if (overlap < 18) return 0
  return parts?.some(part => (part.ferry || part.source === 'direct') && part.startIndex <= tip && tip <= part.endIndex) ? 0 : overlap
}

/** Only shape points at a genuine out-and-back apex may be removed. Never cut out geometry. */
export function retracedBends(line: Coord[], via: Point[], parts?: RoutePart[]): number[] {
  if (!via.length || line.length < 3) return []
  const controls = projectBends(line, via)
  if (!controls) return []
  const rejected = new Set<number>()
  for (const [i, hit] of controls.entries()) {
    // A via can be snapped a little short of a dead end. Look only at its incident vertices.
    for (const tip of [hit.segmentEnd - 1, hit.segmentEnd]) {
      const offset = gap(line[tip], hit.point)
      if (offset > 5) continue
      const overlap = retraceLength(line, tip, parts)
      if (!overlap) continue
      const apex = hit.alongM + (tip === hit.segmentEnd ? offset : -offset)
      rejected.add(i)
      for (const [j, pin] of controls.entries()) {
        if (Math.abs(pin.alongM - apex) < overlap - 2) rejected.add(j)
      }
      break
    }
  }
  return [...rejected].sort((a, b) => a - b)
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
