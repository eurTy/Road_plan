import { computeElevationGain, computeGeodesicLengthMeters, fastHaversineMeters, ROUTE_LEG_LIMIT_M, unknownGradeEdges } from '../../shared/geo'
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
  measured?: { ascentM: number; missingM: number; gaps: { key: string; allowanceM: number }[] }
}

type MeasuredRoute = Pick<RouteResult, 'coordinates' | 'source' | 'ascentM' | 'parts' | 'auditIncomplete'> & {
  auditRows?: readonly (StructureAuditRow | null)[]
  accessDataMissing?: boolean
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
    if (!ferry && /^(trunk|primary)(_link)?$/.test(highway ?? '')) mainRoadM += length
    else if (!ferry && /^secondary(_link)?$/.test(highway ?? '')) secondaryRoadM += length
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
  const unknownGrades = unknownGradeEdges(route.parts, false)
  const hasElevation = elevationSource && !route.auditIncomplete && !unknownGrades?.size && Number.isFinite(route.ascentM) &&
    route.coordinates.length >= 2 && route.coordinates.every((point) => isValidElevation(point[2]))
  const hasFerry = route.parts?.some((part) => part.ferry)
  let ascentM = hasElevation ? route.ascentM : undefined
  if (hasElevation && hasFerry) {
    const water = unknownGradeEdges(route.parts)
    ascentM = Math.round(computeElevationGain(route.coordinates, 0, route.coordinates.length - 1, water).ascentM)
  }
  const fromOneGraph = route.source !== 'direct' && route.source !== 'amap-cycling'
  const trace = !hasFerry && fromOneGraph && elevationSource && route.parts?.every((p) => p.source === route.source) !== false &&
    route.coordinates.some((point) => isValidElevation(point[2]))
  const measured = trace && route.auditRows?.length && !route.accessDataMissing && !hasElevation
    ? partialMeasurement(route.coordinates, distanceM, unknownGrades) : undefined
  return { distanceM, mainRoadM, secondaryRoadM, classifiedM, continuityM, roadAdjustmentM, measured,
    ascentM, elevationSource: hasElevation || trace ? elevationSource : undefined,
    elevationTrace: trace ? route.coordinates : undefined, unknownGrades }
}

export const weightedRoadDistance = (route: CyclingRouteMetrics): number =>
  route.distanceM - 0.10 * route.mainRoadM - 0.04 * route.secondaryRoadM + (route.roadAdjustmentM ?? 0)

// Use actual missing road length, not the number of vertices. This margin is
// only for ranking. Never fill a gap in the track, elevation chart or export.
function partialMeasurement(line: Coord[], distanceM: number, unknown?: ReadonlySet<number>) {
  let missingM = 0, gapM = 0, start = -1
  const gaps: { key: string; allowanceM: number }[] = []
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i]
    if (!unknown?.has(i) && isValidElevation(a[2]) && isValidElevation(b[2])) continue
    if (start < 0) start = i - 1
    gapM += fastHaversineMeters(a[0], a[1], b[0], b[1])
    if (missingM + gapM > distanceM * .05) return
    if (!isValidElevation(b[2]) && i !== line.length - 1) continue
    missingM += gapM
    const startZ = line[start][2]
    const rise = isValidElevation(startZ) && isValidElevation(b[2]) ? b[2] - startZ : 0
    const key = line.slice(start, i + 1).map(([lon, lat, z], j) =>
      [lon, lat, z, j > 0 && !!unknown?.has(start + j)].join(',')).join('|')
    gaps.push({ key, allowanceM: Math.max(gapM * .35, rise) })
    start = -1
    gapM = 0
  }
  if (!missingM) return
  const { ascentM } = computeElevationGain(line, 0, line.length - 1, unknown)
  return { ascentM, missingM, gaps }
}

// Identical unsurveyed spans cancel even if one fork has additional gaps.
// Consume each occurrence at most once, in route order, without snap tolerance.
function unmatchedAllowance(lower: CyclingRouteMetrics, higher: CyclingRouteMetrics) {
  if (!lower.measured) return 0
  const positions = new Map<string, number[]>()
  const other = higher.measured?.gaps ?? []
  for (let i = other.length - 1; i >= 0; i--) {
    const key = other[i].key, indices = positions.get(key)
    if (indices) indices.push(i)
    else positions.set(key, [i])
  }
  let last = -1, allowance = 0
  for (const { key, allowanceM } of lower.measured.gaps) {
    const indices = positions.get(key)
    while (indices?.length && indices.at(-1)! <= last) indices.pop()
    if (indices?.length) last = indices.pop()!
    else allowance += allowanceM
  }
  return allowance
}

function sameStop(x: Coord, y: Coord) {
  return x[2] === y[2] && ((x[0] === y[0] && x[1] === y[1]) ||
    isValidElevation(x[2]) && fastHaversineMeters(x[0], x[1], y[0], y[1]) <= 2)
}

function relativeAscentSaving(a: Coord[], b: Coord[], aUnknown?: ReadonlySet<number>, bUnknown?: ReadonlySet<number>): number | undefined {
  const sameSample = (x: Coord, y: Coord) => x[0] === y[0] && x[1] === y[1] && x[2] === y[2]
  // Re-snapping a serialized road endpoint can shift it slightly. Only the
  // outer stops have the join tolerance. Missing edges still match exactly.
  if (!sameStop(a[0], b[0]) || !sameStop(a[a.length - 1], b[b.length - 1])) return
  // A shared gap may sit between two fully surveyed forks. Cancel it only
  // when both directed edges, heights, flags and traversal order match.
  const known = (line: Coord[], end: number, unknown?: ReadonlySet<number>) =>
    !unknown?.has(end) && isValidElevation(line[end - 1][2]) && isValidElevation(line[end][2])
  let i = 1, j = 1, gaps = 0
  while (i < a.length || j < b.length) {
    while (i < a.length && known(a, i, aUnknown)) i++
    while (j < b.length && known(b, j, bUnknown)) j++
    if (i === a.length && j === b.length) break
    if (i === a.length || j === b.length || !!aUnknown?.has(i) !== !!bUnknown?.has(j) ||
        !sameSample(a[i - 1], b[j - 1]) || !sameSample(a[i], b[j])) return
    i++
    j++
    gaps++
  }
  if (gaps >= Math.min(a.length, b.length) - 1) return
  return computeElevationGain(a, 0, a.length - 1, aUnknown).ascentM -
    computeElevationGain(b, 0, b.length - 1, bUnknown).ascentM
}

export function compareAscent(baseline: CyclingRouteMetrics, route: CyclingRouteMetrics) {
  if (!baseline.elevationSource || route.elevationSource !== baseline.elevationSource) return
  if (baseline.ascentM !== undefined && route.ascentM !== undefined) {
    return { saving: baseline.ascentM - route.ascentM, method: 'absolute' as const }
  }
  const a = baseline.elevationTrace, b = route.elevationTrace
  if (!a || !b || !sameStop(a[0], b[0]) || !sameStop(a.at(-1)!, b.at(-1)!)) return
  const shared = relativeAscentSaving(a, b, baseline.unknownGrades, route.unknownGrades)
  if (shared !== undefined) return { saving: shared, method: 'common-sections' as const }
  const left = baseline.ascentM ?? baseline.measured?.ascentM
  const right = route.ascentM ?? route.measured?.ascentM
  if (left === undefined || right === undefined) return
  const saving = left - right
  const margin = saving > 0 ? unmatchedAllowance(route, baseline) : unmatchedAllowance(baseline, route)
  if (Math.abs(saving) <= margin) return
  return { saving, method: 'bounded' as const }
}

export function comparableAscentSaving(baseline: CyclingRouteMetrics, route: CyclingRouteMetrics): number | undefined {
  return compareAscent(baseline, route)?.saving
}

const scoreEpsilon = 0.000001

function detourBudget(distanceM: number): number {
  return Math.min(distanceM * 0.08, 8000 + Math.max(0, distanceM - 100_000) * 0.04, ROUTE_LEG_LIMIT_M - distanceM)
}

export function mainRoadBudgetClipped(distanceM: number): boolean {
  return distanceM < ROUTE_LEG_LIMIT_M && distanceM + detourBudget(distanceM) >= ROUTE_LEG_LIMIT_M
}

// Short tunnels can require a substantial relative detour even on a short trip.
export function safetyDetourLimit(distanceM: number): number {
  return Math.min(ROUTE_LEG_LIMIT_M, distanceM * 2.5, distanceM + 5000 + Math.max(0, distanceM - 100_000) * 0.03)
}

export function mainRoadSelection(baseline: CyclingRouteMetrics, candidates: CyclingRouteMetrics[]): { index: number; elevationComparable: boolean } {
  const pool = [baseline, ...candidates]
  if (baseline.distanceM > ROUTE_LEG_LIMIT_M) {
    return { index: chooseCyclingStrategy('cycle-shortest', baseline, candidates), elevationComparable: false }
  }
  const cap = detourBudget(baseline.distanceM)
  const eligible = candidates.flatMap((route, i) => route.distanceM > 0 && route.distanceM <= ROUTE_LEG_LIMIT_M &&
    route.distanceM - baseline.distanceM <= cap + scoreEpsilon && route.classifiedM + 2 >= route.distanceM ? [i + 1] : [])
  const gains = [0, ...candidates.map((route) => comparableAscentSaving(baseline, route))]
  const known = eligible.filter(i => gains[i] !== undefined)
  // Keep one scoring basis for the entire comparison. A missing elevation
  // must not erase the ascent advantage of an already compared route.
  const ranked = known.length ? known : eligible
  const score = (i: number) => weightedRoadDistance(pool[i]) - (known.length ? 8 * gains[i]! : 0)
  const better = (index: number, i: number) => {
    const costDiff = score(i) - score(index)
    const distanceDiff = pool[i].distanceM - pool[index].distanceM
    return costDiff < -scoreEpsilon || Math.abs(costDiff) <= scoreEpsilon &&
      (distanceDiff < -scoreEpsilon || Math.abs(distanceDiff) <= scoreEpsilon && pool[i].continuityM > pool[index].continuityM)
  }
  let index = baseline.classifiedM + 2 >= baseline.distanceM ? 0 : ranked[0] ?? 0
  for (const i of ranked) if (better(index, i)) index = i
  const elevationComparable = index === 0
    ? (eligible.length ? known.length > 0 : comparableAscentSaving(baseline, baseline) !== undefined)
    : gains[index] !== undefined
  return { index, elevationComparable }
}

/** Index 0 is the shortest legal baseline. All candidates must connect the same fixed road points. */
export function chooseCyclingStrategy(mode: CyclingStrategy, baseline: CyclingRouteMetrics, candidates: CyclingRouteMetrics[]): number {
  if (mode === 'cycle-main') return mainRoadSelection(baseline, candidates).index
  const pool = [baseline, ...candidates]
  let best = 0, bestSaving = 0
  for (let i = 1; i < pool.length; i++) {
    const candidate = pool[i], current = pool[best]
    if (!(candidate.distanceM > 0) || candidate.distanceM > ROUTE_LEG_LIMIT_M) continue
    if (current.distanceM > ROUTE_LEG_LIMIT_M || mode === 'cycle-shortest') {
      if (candidate.distanceM < current.distanceM) best = i
      continue
    }
    const extra = candidate.distanceM - baseline.distanceM
    if (extra > detourBudget(baseline.distanceM) + scoreEpsilon) continue
    // Once within the same distance cap as the main road, minimize measured
    // climbing. A shorter trip can only break a tie between comparable climbs.
    const saved = comparableAscentSaving(baseline, candidate)
    if (saved === undefined) continue
    if (saved > bestSaving + scoreEpsilon || Math.abs(saved - bestSaving) <= scoreEpsilon && candidate.distanceM < current.distanceM) {
      best = i
      bestSaving = saved
    }
  }
  return best
}

/** Select only from the caller's snap-, access-, ferry- and bypass-checked pool. */
export function selectMeasuredCandidate(mode: CyclingStrategy, measured: CyclingRouteMetrics[], reviewedFirst: boolean) {
  if (!measured.length) throw new Error('缺少可比较的已核验路线')
  const baseline = mode === 'cycle-low-climb' && reviewedFirst && measured[0].distanceM <= ROUTE_LEG_LIMIT_M
    ? 0 : measured.reduce((at, metrics, i) => metrics.distanceM < measured[at].distanceM ? i : at, 0)
  const order = measured.map((_, i) => i).filter(i => i !== baseline)
  const rest = order.map(i => measured[i])
  const main = mode === 'cycle-main' ? mainRoadSelection(measured[baseline], rest) : undefined
  const index = main?.index ?? chooseCyclingStrategy(mode, measured[baseline], rest)
  return { baseline, selected: index ? order[index - 1] : baseline, comparable: main?.elevationComparable }
}
