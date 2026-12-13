import { computeElevationGain, computeGeodesicLengthMeters, ROUTE_LEG_LIMIT_M, unknownGradeEdges } from '../../shared/geo'
import { isValidElevation } from '../../shared/elevation-quality'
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
  roadAdjustmentM?: number
  elevationTrace?: Coord[]
  unknownGrades?: ReadonlySet<number>
}

type MeasuredRoute = Pick<RouteResult, 'coordinates' | 'source' | 'ascentM' | 'parts' | 'auditIncomplete'> & {
  auditRows?: readonly (StructureAuditRow | null)[]
  elevationSource?: string
}

function mainRoadAdjustment(tags: Map<string, string>, highway: string | undefined, length: number): number {
  const surface = tags.get('surface') ?? ''
  const rough = /^(unpaved|gravel|ground|dirt|grass|cobblestone|sand|pebblestone|earth|sett|mud|clay|rock|stone)$/.test(surface)
  const compact = /^(compacted|fine_gravel)$/.test(surface)
  const paved = /^(paved|asphalt|concrete(?::(?:plates|lanes))?|paving_stones)$/.test(surface)
  const separated = highway === 'cycleway' || tags.get('bicycle_road') === 'yes'
  const facilities = ['cycleway', 'cycleway:left', 'cycleway:right', 'cycleway:both'].map((key) => tags.get(key) ?? '')
  const direction = tags.get('reversedirection') === 'yes' ? 'backward' : 'forward'
  const directional = tags.get('bicycle:' + direction) ?? ''
  const hasBikeEvidence = separated || /^(yes|designated)$/.test(directional) ||
    (!/^(no|use_sidepath)$/.test(directional) && /^(yes|designated|permissive)$/.test(tags.get('bicycle') ?? '')) ||
    facilities.some((facility) => /^(track|opposite_track|lane|opposite_lane|share_busway|shared_lane)$/.test(facility))
  const trunk = !hasBikeEvidence && /^(trunk|trunk_link)$/.test(highway ?? '')
  const oneWay = /^(yes|true|1|-1)$/.test(tags.get('oneway') ?? '')
  const lanes = Number(tags.get('lanes')), speed = Number(tags.get('maxspeed'))
  const structure = /^(yes|movable)$/.test(tags.get('bridge') ?? '') || tags.get('tunnel') === 'yes'
  const exposedTrunk = trunk && (lanes >= 3 || speed >= 80 || (structure && (oneWay || speed >= 60)) ||
    (tags.get('tunnel') === 'yes' && lanes === 2))
  const network = trunk && !exposedTrunk && (oneWay || lanes === 2) &&
    ['route_bicycle_lcn', 'route_bicycle_rcn', 'route_bicycle_ncn'].some(key => tags.get(key) === 'yes')
  const classified = /^(trunk|primary|secondary|tertiary)(_link)?$/.test(highway ?? '')
  const facilityDiscount = separated ? 0.22 : !classified ? 0 :
    facilities.some((facility) => /^(track|opposite_track)$/.test(facility)) ? 0.10 :
    facilities.some((facility) => /^(lane|opposite_lane|share_busway|shared_lane)$/.test(facility)) ? 0.05 : 0
  // Keep the whole-route comparison from crediting high-exposure or unpaved
  // edges as ordinary main roads when the shortest profile generated that path.
  return length * ((exposedTrunk ? 0.45 : network ? -0.02 : 0) + (highway === 'track' && !paved ? 0.45 : 0) +
    (rough ? 1.00 : compact ? 0.30 : 0) - facilityDiscount)
}

export function cyclingRouteMetrics(route: MeasuredRoute): CyclingRouteMetrics {
  const distanceM = computeGeodesicLengthMeters(route.coordinates)
  let mainRoadM = 0, secondaryRoadM = 0, classifiedM = 0, continuityM = 0, runM = 0, roadAdjustmentM = 0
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
    if (!ferry) {
      roadAdjustmentM += mainRoadAdjustment(tags, highway, length)
      if (row.nodeTags && /(?:^|\s)highway=traffic_signals(?:\s|$)/.test(row.nodeTags)) roadAdjustmentM += 55
    }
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
  const unknownGrades = unknownGradeEdges(route.parts)
  const hasElevation = elevationSource && !route.auditIncomplete && !unknownGrades?.size && Number.isFinite(route.ascentM) &&
    route.coordinates.length >= 2 && route.coordinates.every((point) => isValidElevation(point[2]))
  const hasFerry = route.parts?.some((part) => part.ferry)
  let ascentM = hasElevation ? route.ascentM : undefined
  if (hasElevation && hasFerry) {
    const water = Object.assign(new Set<number>(), { protectedEdges: unknownGrades?.protectedEdges })
    for (const part of route.parts!) {
      if (part.ferry) for (let i = part.startIndex + 1; i <= part.endIndex; i++) water.add(i)
    }
    ascentM = Math.round(computeElevationGain(route.coordinates, 0, route.coordinates.length - 1, water).ascentM)
  }
  const fromOneGraph = route.source !== 'direct' && route.source !== 'amap-cycling'
  const trace = !hasFerry && fromOneGraph && elevationSource && route.parts?.every((p) => p.source === route.source) !== false &&
    route.coordinates.some((point) => isValidElevation(point[2]))
  return { distanceM, mainRoadM, secondaryRoadM, classifiedM, continuityM, roadAdjustmentM,
    ascentM, elevationSource: hasElevation || trace ? elevationSource : undefined,
    elevationTrace: trace ? route.coordinates : undefined, unknownGrades }
}

export const weightedRoadDistance = (route: CyclingRouteMetrics): number =>
  route.distanceM - 0.10 * route.mainRoadM - 0.04 * route.secondaryRoadM + (route.roadAdjustmentM ?? 0)

function relativeAscentSaving(a: Coord[], b: Coord[], aUnknown?: ReadonlySet<number>, bUnknown?: ReadonlySet<number>): number | undefined {
  const sameSample = (x: Coord, y: Coord) => x[0] === y[0] && x[1] === y[1] && x[2] === y[2]
  const sameGrade = (aEnd: number, bEnd: number) => Boolean(aUnknown?.has(aEnd)) === Boolean(bUnknown?.has(bEnd))
  let prefix = 0, aEnd = a.length, bEnd = b.length
  while (prefix < Math.min(aEnd, bEnd) && sameSample(a[prefix], b[prefix]) && sameGrade(prefix, prefix)) prefix++
  if (prefix === aEnd && prefix === bEnd) return 0
  while (aEnd > prefix && bEnd > prefix && sameSample(a[aEnd - 1], b[bEnd - 1]) && sameGrade(aEnd, bEnd)) {
    aEnd--
    bEnd--
  }
  if (!prefix && aEnd === a.length) return
  const start = Math.max(0, prefix - 1)
  const ascent = (line: Coord[], end: number, unknown?: ReadonlySet<number>): number | undefined => {
    const last = Math.min(end, line.length - 1)
    for (let i = start; i <= last; i++) {
      if (!isValidElevation(line[i][2]) || i > start && unknown?.has(i)) return
    }
    return computeElevationGain(line, start, last, unknown).ascentM
  }
  const aGain = ascent(a, aEnd, aUnknown), bGain = ascent(b, bEnd, bUnknown)
  // Compare the fully known fork, including its entry and exit junctions.
  return aGain !== undefined && bGain !== undefined ? aGain - bGain : undefined
}

export function comparableAscentSaving(baseline: CyclingRouteMetrics, route: CyclingRouteMetrics): number | undefined {
  if (!baseline.elevationSource || route.elevationSource !== baseline.elevationSource) return
  return baseline.ascentM !== undefined && route.ascentM !== undefined ? baseline.ascentM - route.ascentM :
    baseline.elevationTrace && route.elevationTrace
      ? relativeAscentSaving(baseline.elevationTrace, route.elevationTrace, baseline.unknownGrades, route.unknownGrades) : undefined
}

export function climbBenefit(baseline: CyclingRouteMetrics, route: CyclingRouteMetrics): number | undefined {
  const saved = comparableAscentSaving(baseline, route)
  return saved === undefined ? undefined : 20 * Math.max(saved - 20, 0) - (route.distanceM - baseline.distanceM)
}

const scoreEpsilon = 0.000001

// Distance budgets are relative to the same legal baseline, never to a previous detour.
function absoluteAllowance(distanceM: number, main = false): number {
  return (main ? 8000 : 5000) + Math.max(0, distanceM - 100_000) * (main ? 0.04 : 0.03)
}

function detourBudget(distanceM: number, main = false): number {
  return Math.min(distanceM * (main ? 0.08 : 0.05), absoluteAllowance(distanceM, main), ROUTE_LEG_LIMIT_M - distanceM)
}

export function mainRoadBudgetClipped(distanceM: number): boolean {
  return distanceM < ROUTE_LEG_LIMIT_M && distanceM + detourBudget(distanceM, true) >= ROUTE_LEG_LIMIT_M
}

// Short tunnels can require a substantial relative detour even on a short trip.
export function safetyDetourLimit(distanceM: number): number {
  return Math.min(ROUTE_LEG_LIMIT_M, distanceM * 2.5, distanceM + absoluteAllowance(distanceM))
}

export function mainRoadSelection(baseline: CyclingRouteMetrics, candidates: CyclingRouteMetrics[]): { index: number; elevationComparable: boolean } {
  const pool = [baseline, ...candidates]
  if (baseline.distanceM > ROUTE_LEG_LIMIT_M) {
    return { index: chooseCyclingStrategy('cycle-shortest', baseline, candidates), elevationComparable: false }
  }
  const cap = detourBudget(baseline.distanceM, true)
  const eligible = candidates.flatMap((route, i) => route.distanceM > 0 && route.distanceM <= ROUTE_LEG_LIMIT_M &&
    route.distanceM - baseline.distanceM <= cap + scoreEpsilon && route.classifiedM + 2 >= route.distanceM &&
    baseline.classifiedM + 2 >= baseline.distanceM ? [i + 1] : [])
  const gains = [0, ...candidates.map((route) => comparableAscentSaving(baseline, route))]
  // A single absolute ascent term would bias routes with partial or different-source elevation.
  const elevationComparable = eligible.length > 0 ? eligible.every((i) => gains[i] !== undefined) :
    comparableAscentSaving(baseline, baseline) !== undefined
  const weight = elevationComparable ? 8 : 0
  const score = (i: number) => weightedRoadDistance(pool[i]) - weight * (gains[i] ?? 0)
  let index = 0
  for (const i of eligible) {
    const costDiff = score(i) - score(index)
    const distanceDiff = pool[i].distanceM - pool[index].distanceM
    if (costDiff < -scoreEpsilon || Math.abs(costDiff) <= scoreEpsilon &&
        (distanceDiff < -scoreEpsilon || Math.abs(distanceDiff) <= scoreEpsilon && pool[i].continuityM > pool[index].continuityM)) index = i
  }
  return { index, elevationComparable }
}

/** Index 0 is the shortest legal baseline. All candidates must connect the same fixed road points. */
export function chooseCyclingStrategy(mode: CyclingStrategy, baseline: CyclingRouteMetrics, candidates: CyclingRouteMetrics[]): number {
  if (mode === 'cycle-main') return mainRoadSelection(baseline, candidates).index
  const pool = [baseline, ...candidates]
  let best = 0, bestBenefit = 0
  for (let i = 1; i < pool.length; i++) {
    const candidate = pool[i], current = pool[best]
    if (!(candidate.distanceM > 0) || candidate.distanceM > ROUTE_LEG_LIMIT_M) continue
    if (current.distanceM > ROUTE_LEG_LIMIT_M || mode === 'cycle-shortest') {
      if (candidate.distanceM < current.distanceM) best = i
      continue
    }
    const extra = candidate.distanceM - baseline.distanceM
    if (extra > detourBudget(baseline.distanceM) + scoreEpsilon) continue
    const benefit = climbBenefit(baseline, candidate)
    if (benefit === undefined || benefit <= scoreEpsilon) continue
    if (benefit > bestBenefit + scoreEpsilon || Math.abs(benefit - bestBenefit) <= scoreEpsilon && candidate.distanceM < current.distanceM) {
      best = i
      bestBenefit = benefit
    }
  }
  return best
}
