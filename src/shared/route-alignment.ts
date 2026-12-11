import { computeDistanceAlongRouteMeters, computeGeodesicLengthMeters, fastHaversineMeters, interpolateRouteCoordinate } from './geo'
import type { Coord } from './types'

const gap = (a: Coord, b: Coord) => fastHaversineMeters(a[0], a[1], b[0], b[1])

// Sample by travelled distance and require progress in order. Passing under a bridge
// at one point, or riding it in reverse, cannot corroborate an entire crossing.
export function alignment(reference: Coord[], path: Coord[], nearM = 25, minimumLengthM = 50, sharedRunM = Infinity): 'matches' | 'away' | 'uncertain' {
  const lengthM = computeGeodesicLengthMeters(reference)
  if (lengthM < minimumLengthM || path.length < 2) return 'uncertain'
  const count = Math.min(80, Math.max(8, Math.ceil(lengthM / 35)))
  let sample = 0, distanceM = 0, near = 0, far = 0
  let first: number | undefined, last: number | undefined
  let runStart: { along: number; matched: number } | undefined, previousMatch = -Infinity
  for (let i = 1; i < reference.length && sample < count; i++) {
    const [a, b] = [reference[i - 1], reference[i]]
    const edgeM = gap(a, b)
    if (!edgeM) continue
    for (; sample < count; sample++) {
      const along = (sample + 0.5) * lengthM / count
      if (along > distanceM + edgeM) break
      const p = interpolateRouteCoordinate(a, b, (along - distanceM) / edgeM)
      const match = computeDistanceAlongRouteMeters([{ coordinates: path }], p[0], p[1])
      const offset = fastHaversineMeters(p[0], p[1], match.snappedLon, match.snappedLat)
      if (offset > 70) far++
      if (Number.isFinite(sharedRunM)) {
        if (offset > nearM || match.distanceM < previousMatch - 2) runStart = undefined
        if (offset <= nearM) {
          runStart ??= { along, matched: match.distanceM }
          const run = along - runStart.along, progress = match.distanceM - runStart.matched
          if (run >= sharedRunM && progress >= run * 0.8 && progress <= run * 1.25) return 'matches'
        }
        previousMatch = match.distanceM
      }
      if (offset > nearM || (last !== undefined && match.distanceM < last - 8)) continue
      first ??= match.distanceM
      last = Math.max(last ?? 0, match.distanceM)
      near++
    }
    distanceM += edgeM
  }
  if (near / count >= 0.85 && first !== undefined && last !== undefined && last - first >= lengthM * 0.70) return 'matches'
  return far / count >= 0.80 ? 'away' : 'uncertain'
}

export function matchesCyclingPath(a: Coord[], b: Coord[]): boolean {
  return alignment(a, b) === 'matches' && alignment(b, a) === 'matches'
}

export function avoidsCyclingCrossing(crossing: Coord[], route: Coord[]): boolean {
  return alignment(crossing, route) === 'away'
}

/** The same BRouter graph should follow the actual carriageway, not a parallel cycleway. */
export function usesReviewedCrossing(crossing: Coord[], route: Coord[], toleranceM = 4): boolean {
  return alignment(crossing, route, toleranceM, 2) === 'matches'
}

export function usesRestrictedCarriageway(crossing: Coord[], route: Coord[]): boolean {
  return alignment(crossing, route, 4, 2, 50) === 'matches'
}
