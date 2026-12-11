import { computeGeodesicLengthMeters, elevationGainForDelta, ROUTE_LEG_LIMIT_M } from '../../shared/geo'
import type { Coord, CyclingStrategy, RouteResult } from '../../shared/types'
import { isTrueContraflowTags, parseTags, taggedAccess, type StructureAuditRow } from './structure-access'

export interface CyclingRouteMetrics {
  distanceM: number
  ascentM?: number
  elevationSource?: string
  mainRoadM: number
  secondaryRoadM: number
  classifiedM: number
  continuityM: number
  elevationTrace?: Coord[]
}

type MeasuredRoute = Pick<RouteResult, 'coordinates' | 'source' | 'ascentM' | 'parts' | 'auditIncomplete'> & {
  auditRows?: readonly (StructureAuditRow | null)[]
  elevationSource?: string
}

export function cyclingRouteMetrics(route: MeasuredRoute): CyclingRouteMetrics {
  const distanceM = computeGeodesicLengthMeters(route.coordinates)
  let mainRoadM = 0, secondaryRoadM = 0, classifiedM = 0, continuityM = 0, runM = 0
  let nationalRuns = new Map<string, number>()
  for (const row of route.auditRows ?? []) {
    const tags = row && parseTags(row.tags)
    if (!row || !tags || taggedAccess(tags) || isTrueContraflowTags(row.tags)) {
      runM = 0
      nationalRuns.clear()
      continue
    }
    const highway = tags.get('highway'), ferry = tags.get('route') === 'ferry'
    const length = computeGeodesicLengthMeters(row.slice)
    if (highway || ferry) classifiedM += length
    if (!ferry && (highway === 'trunk' || highway === 'primary')) mainRoadM += length
    else if (!ferry && highway === 'secondary') secondaryRoadM += length
    const refs = !ferry && highway ? (tags.get('ref') ?? '').toUpperCase().match(/\bG\d{3}\b/g) ?? [] : []
    nationalRuns = new Map(refs.map((ref) => [ref, (nationalRuns.get(ref) ?? 0) + length]))
    for (const metres of nationalRuns.values()) continuityM = Math.max(continuityM, metres)
  }
  // A rendered national-road label is usable here only when its entire span was
  // map-matched. It never supplies a highway class for distance discounts.
  let ref: string | undefined
  runM = 0
  for (const part of route.parts ?? []) {
    if (part.roadRef && part.source !== 'direct') {
      const length = computeGeodesicLengthMeters(route.coordinates.slice(part.startIndex, part.endIndex + 1))
      runM = (ref === part.roadRef ? runM : 0) + length
      continuityM = Math.max(continuityM, runM)
      ref = part.roadRef
    } else {
      runM = 0
      ref = undefined
    }
  }
  const elevationSource = route.elevationSource ?? (route.source.startsWith('local-') ? route.source : undefined)
  const hasElevation = elevationSource && !route.auditIncomplete && Number.isFinite(route.ascentM) &&
    route.coordinates.length >= 2 && route.coordinates.every((point) => Number.isFinite(point[2]))
  const fromOneGraph = route.source !== 'direct' && route.source !== 'amap-cycling'
  const trace = fromOneGraph && elevationSource && route.parts?.every((p) => p.source === route.source) !== false &&
    route.coordinates.some((point) => Number.isFinite(point[2]))
  return { distanceM, mainRoadM, secondaryRoadM, classifiedM, continuityM,
    ascentM: hasElevation ? route.ascentM : undefined, elevationSource: hasElevation || trace ? elevationSource : undefined,
    elevationTrace: trace ? route.coordinates : undefined }
}

export const weightedRoadDistance = (route: CyclingRouteMetrics): number =>
  route.distanceM - 0.10 * route.mainRoadM - 0.04 * route.secondaryRoadM

function relativeAscentSaving(a: Coord[], b: Coord[]): number | undefined {
  const sameSample = (x: Coord, y: Coord) => x[0] === y[0] && x[1] === y[1] && x[2] === y[2]
  let prefix = 0, aEnd = a.length, bEnd = b.length
  while (prefix < Math.min(aEnd, bEnd) && sameSample(a[prefix], b[prefix])) prefix++
  if (prefix === aEnd && prefix === bEnd) return 0
  while (aEnd > prefix && bEnd > prefix && sameSample(a[aEnd - 1], b[bEnd - 1])) {
    aEnd--
    bEnd--
  }
  if (!prefix && aEnd === a.length) return
  const start = Math.max(0, prefix - 1)
  const ascent = (line: Coord[], end: number): number | undefined => {
    let gain = 0
    for (let i = start; i <= Math.min(end, line.length - 1); i++) {
      const height = line[i][2]
      if (height === undefined || !Number.isFinite(height)) return
      if (i > start) gain += elevationGainForDelta(height - line[i - 1][2]!)
    }
    return gain
  }
  const aGain = ascent(a, aEnd), bGain = ascent(b, bEnd)
  // Each unknown common directed edge adds precisely the same gain to both
  // whole routes. Only the finite unmatched edges and their junctions remain.
  return aGain !== undefined && bGain !== undefined ? aGain - bGain : undefined
}

export function climbBenefit(baseline: CyclingRouteMetrics, route: CyclingRouteMetrics): number | undefined {
  if (!baseline.elevationSource || route.elevationSource !== baseline.elevationSource) return
  const saved = baseline.ascentM !== undefined && route.ascentM !== undefined ? baseline.ascentM - route.ascentM :
    baseline.elevationTrace && route.elevationTrace ? relativeAscentSaving(baseline.elevationTrace, route.elevationTrace) : undefined
  return saved === undefined ? undefined : 20 * Math.max(saved - 20, 0) - (route.distanceM - baseline.distanceM)
}

/** Index 0 is the shortest legal baseline. All candidates must connect the same fixed road points. */
export function chooseCyclingStrategy(mode: CyclingStrategy, baseline: CyclingRouteMetrics, candidates: CyclingRouteMetrics[]): number {
  const pool = [baseline, ...candidates]
  const epsilon = 0.000001 // Floating point subtraction only; all scores are in metres.
  let best = 0, bestBenefit = 0
  for (let i = 1; i < pool.length; i++) {
    const candidate = pool[i], current = pool[best]
    if (!(candidate.distanceM > 0) || candidate.distanceM > ROUTE_LEG_LIMIT_M) continue
    if (current.distanceM > ROUTE_LEG_LIMIT_M || mode === 'cycle-shortest') {
      if (candidate.distanceM < current.distanceM) best = i
      continue
    }
    const extra = candidate.distanceM - baseline.distanceM
    if (mode === 'cycle-main') {
      if (extra > Math.min(baseline.distanceM * 0.08, 8000) + epsilon) continue
      if (candidate.classifiedM + 2 < candidate.distanceM || baseline.classifiedM + 2 < baseline.distanceM) continue
      const costDiff = weightedRoadDistance(candidate) - weightedRoadDistance(current)
      if (costDiff < -epsilon || Math.abs(costDiff) <= epsilon &&
          (candidate.distanceM < current.distanceM - epsilon || Math.abs(candidate.distanceM - current.distanceM) <= epsilon &&
          candidate.continuityM > current.continuityM)) best = i
    } else {
      if (extra > Math.min(baseline.distanceM * 0.05, 5000) + epsilon) continue
      const benefit = climbBenefit(baseline, candidate)
      if (benefit === undefined || benefit <= epsilon) continue
      if (benefit > bestBenefit + epsilon || Math.abs(benefit - bestBenefit) <= epsilon && candidate.distanceM < current.distanceM) {
        best = i
        bestBenefit = benefit
      }
    }
  }
  return best
}
