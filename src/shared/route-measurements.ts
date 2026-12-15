import { analyzeElevations, completedRouteParts, computeDistanceAlongRouteMeters, computeGeodesicLengthMeters, computeRiskKey,
  fastHaversineMeters, ROAD_JOIN_M, ROUTE_LEG_LIMIT_M } from './geo'
import { elevationRuns, isValidElevation } from './elevation-quality'
import { projectLine } from './route-projection'
import { editBends, projectBends, type BendProjection } from './route-bends'
import { isCyclingMode } from './route-choices'
import { ferryStatus, FERRY_LABELS } from './route-ferry'
import type { Coord, ElevationSample, RouteLeg, RoadRole, SegmentKind } from './types'

interface MeasuredRange {
  joined: boolean
  legIndex: number
  startIndex: number
  endIndex: number
  originalStartM: number
  originalEndM: number
  startM: number
}

interface LegMeasurement {
  gradeGaps?: Set<number>
  distanceM: number
  ascentM: number
  descentM: number
  hasPath: boolean
  complete: boolean
  elevationM: number
}

interface RouteMeasurements {
  legs: LegMeasurement[]
  ranges: MeasuredRange[]
  profiles: ElevationSample[][]
  distanceM: number
  ascentM: number
  descentM: number
  partialElevation: boolean
}

// The sidebar, chart and chart header consume the same immutable planner snapshot.
const measured = new WeakMap<RouteLeg[], { result: RouteMeasurements; normalized: RouteLeg[] }>()

// Capture only already computed elevation data. Review status, warnings, rejected
// segments and non-grade risks always come from the live leg on a cache hit.
export function measurementSnapshot(legs: RouteLeg[], identity: (line: Coord[]) => Coord[]) {
  const snapshot = measured.get(legs)
  if (!snapshot || !legs.length || legs.some(l => !isCyclingMode(l.mode) || l.isPending ||
      l.isDirectFallback || l.mergedBreaks?.length || l.limitExceededM != null || l.requestedMode)) return
  const keys = legs.map(l => ({ line: identity(l.coordinates), parts: l.parts, length: l.distanceM, mode: l.mode }))
  const data = snapshot.normalized.map(l => ({
    coordinates: l.coordinates, ascentM: l.ascentM, descentM: l.descentM,
    steep: l.risks?.filter(r => r.kind === 'steep') ?? []
  }))
  const result = snapshot.result
  return (active: RouteLeg[]) => {
    if (keys.length !== active.length || !active.every((l, i) => {
      const k = keys[i]
      return !l.isPending && !l.isDirectFallback && l.limitExceededM == null && !l.mergedBreaks?.length &&
        l.mode === k.mode && l.distanceM === k.length && l.parts === k.parts && identity(l.coordinates) === k.line
    })) return false
    const normalized = active.map((l, i) => {
      const { steep, ...values } = data[i]
      return { ...l, ...values, risks: [...(l.risks ?? []).filter(r => r.kind !== 'steep'), ...steep] }
    })
    const analysis = { result, normalized }
    measured.set(active, analysis)
    measured.set(normalized, analysis)
    return true
  }
}

/** Keep water crossings out of cycling footprints, including when a leg contains both. */
export function footprintDraftRuns(leg: RouteLeg) {
  const runs: { startIndex: number; endIndex: number; kind: SegmentKind; roadRole: RoadRole; note?: string }[] = []
  const status = ferryStatus(leg)
  const legacyFerry = status === 'unknown' && !leg.parts?.some((p) => p.ferry)
  for (const part of completedRouteParts(leg)) {
    const water = part.source !== 'direct' ? part.ferry : undefined
    const survey = leg.mode === 'freehand' || leg.mode === 'ferry' || legacyFerry
    const kind = survey ? 'survey' : water ? 'ferry' : 'cycling'
    const roadRole = survey ? 'unknown' : water ? 'ferry' : leg.mode === 'cycle-main' ? 'main' : 'frontage'
    const note = leg.mode === 'ferry' ? FERRY_LABELS.manual : legacyFerry ? '旧路书渡线位置待核' : water ? FERRY_LABELS[water.bicycle] : undefined
    const previous = runs.at(-1)
    if (previous?.endIndex === part.startIndex && previous.kind === kind && previous.roadRole === roadRole && previous.note === note) {
      previous.endIndex = part.endIndex
    } else {
      runs.push({ startIndex: part.startIndex, endIndex: part.endIndex, kind, roadRole, note })
    }
  }
  return runs
}

interface Section {
  range: MeasuredRange
  offset: number
  legStartM: number
}

function analyzeRoute(legs: RouteLeg[]) {
  const cached = measured.get(legs)
  if (cached) return cached
  const result: RouteMeasurements = {
    legs: [], ranges: [], profiles: [], distanceM: 0, ascentM: 0, descentM: 0, partialElevation: false
  }
  const normalized = legs.map(leg => ({ ...leg, coordinates: leg.coordinates.slice(),
    risks: (leg.risks ?? []).filter(r => r.kind !== 'steep') }))
  let originalM = 0, chartM = 0
  let chain: Coord[] = [], sections: Section[] = []
  let distances: number[] = []
  let gaps = new Set<number>(), protectedEdges = new Set<number>()

  const finish = () => {
    if (!chain.length) return
    const edges = Object.assign(gaps, { protectedEdges })
    const { line, samples, gains, risks, gradeGaps } = analyzeElevations(chain, edges, Float64Array.from(distances))
    const origin = sections[0].range.startM
    for (const sample of samples) sample.distanceM += origin
    for (const { start, end } of elevationRuns(line, gradeGaps)) {
      result.profiles.push(samples.slice(start, end + 1))
    }

    // Run the hysteresis filter across waypoints once, then credit each leg its share.
    for (const { range, offset } of sections) {
      const metrics = result.legs[range.legIndex]
      for (let i = range.startIndex; i <= range.endIndex; i++) {
        const j = offset + i - range.startIndex
        if (i !== range.startIndex || !range.joined || !isValidElevation(line[j][2])) normalized[range.legIndex].coordinates[i] = line[j]
        if (i === range.startIndex) continue
        if (gradeGaps?.has(j)) (metrics.gradeGaps ??= new Set()).add(i)
        if (gaps.has(j) || line[j - 1][2] === undefined || line[j][2] === undefined) {
          result.partialElevation ||= samples[j].distanceM > samples[j - 1].distanceM
        } else metrics.elevationM += samples[j].distanceM - samples[j - 1].distanceM
        if (gains[j] > 0) metrics.ascentM += gains[j]
        else metrics.descentM -= gains[j]
      }
    }
    let section = 0
    for (const risk of risks) {
      const startM = origin + risk.startOffsetM!
      while (section + 1 < sections.length && sections[section + 1].range.startM <= startM) section++
      const { range } = sections[section]
      const leg = normalized[range.legIndex]
      risk.startOffsetM = startM - range.startM + range.originalStartM - sections[section].legStartM
      leg.risks.push(risk)
    }
    chain = []
    distances = []
    sections = []
    gaps = new Set()
    protectedEdges = new Set()
  }

  for (const [legIndex, leg] of legs.entries()) {
    const parts = completedRouteParts(leg)
    const startM = chartM, legStartM = originalM
    let partIndex = 0, edges = 0
    let range: MeasuredRange | undefined
    result.legs.push({ distanceM: 0, ascentM: 0, descentM: 0, elevationM: 0, hasPath: false, complete: false })
    if (!parts.length) finish()
    for (let i = 1; i < leg.coordinates.length; i++) {
      while (partIndex < parts.length && parts[partIndex].endIndex < i) partIndex++
      const part = parts[partIndex]
      const a = leg.coordinates[i - 1], b = leg.coordinates[i]
      const edgeM = fastHaversineMeters(a[0], a[1], b[0], b[1])
      if (part && part.startIndex < i) {
        if (!range) {
          const last = chain.at(-1)
          const before = legs[legIndex - 1]
          const exact = last && last[0] === a[0] && last[1] === a[1] && last[2] === a[2]
          const joined = !!exact || !!last && i === 1 && isCyclingMode(leg.mode) && isCyclingMode(before.mode) &&
            !part.gradeCorrected && !part.gradeUnknown && !part.ferry && !gaps.has(chain.length - 1) &&
            !protectedEdges.has(chain.length - 1) && isValidElevation(last[2]) && isValidElevation(a[2]) &&
            Math.abs(last[2] - a[2]) <= 1 && fastHaversineMeters(last[0], last[1], a[0], a[1]) <= ROAD_JOIN_M
          if (!joined) {
            finish()
            chain.push(a)
            distances.push(0)
          }
          range = { joined, legIndex, startIndex: i - 1, endIndex: i, originalStartM: originalM, originalEndM: originalM, startM: chartM }
          result.ranges.push(range)
          sections.push({ range, offset: chain.length - 1, legStartM })
        }
        range.originalEndM = originalM + edgeM
        range.endIndex = i
        if (part.gradeUnknown || part.ferry || leg.mode === 'ferry') gaps.add(chain.length)
        if (part.gradeCorrected) protectedEdges.add(chain.length)
        distances.push(distances[distances.length - 1] + edgeM)
        chain.push(b)
        edges++
        chartM += edgeM
      } else {
        range = undefined
        finish()
      }
      originalM += edgeM
    }
    const metrics = result.legs[legIndex]
    metrics.hasPath = edges > 0
    metrics.complete = metrics.hasPath && edges === leg.coordinates.length - 1
    metrics.distanceM = metrics.complete ? leg.distanceM : Math.round(chartM - startM)
    result.distanceM += metrics.distanceM
  }
  finish()
  let up = 0, down = 0
  for (const [i, m] of result.legs.entries()) {
    up += m.ascentM
    down += m.descentM
    m.ascentM = Math.round(up) - result.ascentM
    m.descentM = Math.round(down) - result.descentM
    result.ascentM += m.ascentM
    result.descentM += m.descentM
    normalized[i].ascentM = m.ascentM
    normalized[i].descentM = m.descentM
  }
  const analysis = { result, normalized }
  measured.set(legs, analysis)
  measured.set(normalized, analysis)
  return analysis
}

const visible = new WeakMap<RouteLeg[], { keys: readonly string[]; legs: RouteLeg[] }>()

export function normalizeRouteElevations(legs: RouteLeg[], dismissed?: readonly string[]): RouteLeg[] {
  const analysis = analyzeRoute(legs)
  if (!dismissed?.length) return analysis.normalized
  const hit = visible.get(legs)
  if (hit?.keys === dismissed) return hit.legs
  const keys = new Set(dismissed)
  const filtered = analysis.normalized.map(leg => ({ ...leg,
    risks: leg.risks?.filter(r => r.access || !keys.has(computeRiskKey(r))) }))
  visible.set(legs, { keys: dismissed, legs: filtered })
  measured.set(filtered, analysis)
  return filtered
}

export function measureCompletedRoutes(legs: RouteLeg[]): RouteMeasurements {
  return analyzeRoute(legs).result
}

/** Project onto an actual measured run. Gaps between runs never acquire a road location or mileage. */
export function projectOnCompletedRoute(legs: RouteLeg[], lon: number, lat: number, legIndex?: number, preferredM?: number) {
  let best: { distanceM: number; snappedLon: number; snappedLat: number; legIndex: number } | undefined
  let nearestM = Infinity
  for (const range of measureCompletedRoutes(legs).ranges) {
    if (legIndex !== undefined && range.legIndex !== legIndex) continue
    const line = legs[range.legIndex].coordinates
    const hit = projectLine(line, lon, lat, range.startIndex, range.endIndex,
      preferredM === undefined ? undefined : preferredM - range.startM)
    if (!Number.isFinite(hit.gap)) continue
    const offset = fastHaversineMeters(lon, lat, hit.snappedLon, hit.snappedLat)
    const distanceM = Math.round(range.startM + hit.distanceM)
    if (preferredM !== undefined && best && Math.abs(offset - nearestM) <= .001
      ? Math.abs(distanceM - preferredM) < Math.abs(best.distanceM - preferredM) : offset < nearestM) {
      nearestM = offset
      best = { legIndex: range.legIndex, distanceM, snappedLon: hit.snappedLon, snappedLat: hit.snappedLat }
    }
  }
  return best
}

/** Read the adjacent road anchors and locate a new bend among the existing hidden via points. */
export function prepareLegBend(leg: RouteLeg, picked: [number, number], touchRadiusM = 15, handle?: number) {
  if (!isCyclingMode(leg.mode) || leg.isPending || leg.isDirectFallback || leg.coordinates.length < 2) return
  const controls = projectBends(leg.coordinates, leg.viaCoords ?? [])
  if (!controls) return
  const exact = handle === undefined ? undefined : controls[handle]
  if (handle !== undefined && !exact) return
  const hit = exact ? { distanceM: exact.alongM, snappedLon: exact.point[0], snappedLat: exact.point[1],
    segmentEndIndex: exact.segmentEnd } : computeDistanceAlongRouteMeters([leg], ...picked)
  if (!hit.segmentEndIndex || leg.parts?.some((part) =>
    (part.ferry || part.source === 'direct') && part.startIndex < hit.segmentEndIndex && part.endIndex >= hit.segmentEndIndex)) return

  let closest = -1
  let delta = touchRadiusM
  for (const [i, control] of controls.entries()) {
    const distance = Math.abs(control.alongM - hit.distanceM)
    if (distance <= delta) { delta = distance; closest = i }
  }
  const replace = handle !== undefined || closest >= 0
  const viaIndex = handle ?? (replace ? closest : controls.filter(c => c.alongM < hit.distanceM).length)
  const previous = controls[viaIndex - 1]
  const following = controls[viaIndex + Number(replace)]
  const from: [number, number] = previous?.point ?? [leg.coordinates[0][0], leg.coordinates[0][1]]
  const to: [number, number] = following?.point ?? [leg.coordinates.at(-1)![0], leg.coordinates.at(-1)![1]]
  return { viaIndex, replace, from, to, hit, controls }
}

type BendPoint = [number, number]
export type BendEdit = { viaIndex: number; replace: boolean; controls?: BendProjection[] }

export function bendSolvePoints(leg: RouteLeg, endpoints: [BendPoint, BendPoint], via: BendPoint[]): BendPoint[] {
  if (!via.length || leg.isDirectFallback || leg.coordinates.length < 2) return [endpoints[0], ...via, endpoints[1]]
  const start = leg.coordinates[0], end = leg.coordinates.at(-1)!
  return [[start[0], start[1]], ...via, [end[0], end[1]]]
}

/** Preserve the same stops, snapping and section boundaries in preview and on release. */
export function planLegBend(leg: RouteLeg, bend: BendEdit, target: BendPoint, context: {
  endpoints: [BendPoint, BendPoint]
  mergedStops: number[]
  origin?: BendPoint
  previousRoad?: Coord[]
  radiusM: number
}) {
  const old = leg.viaCoords ?? [], line = leg.coordinates
  const { replace, viaIndex: index } = bend
  if (line.length < 2 || index < 0 || index > old.length ||
    (replace && (index === old.length || context.mergedStops.includes(index)))) return
  const controls = bend.controls ?? projectBends(line, old)
  if (!controls) return
  const { radiusM, origin, previousRoad } = context
  const tolerance = Math.min(10, Math.max(2, radiusM / 3))
  const restore = replace && ((origin && fastHaversineMeters(...origin, ...target) <= Math.max(5, Math.min(25, radiusM))) ||
    (previousRoad && projectBends(previousRoad, [target], Math.min(5, tolerance))))
  const via = editBends(old, index, replace, restore ? undefined : target, line[0], line.at(-1)!, tolerance, line)
  if (!replace && via.length === old.length) return
  const inserted = via.indexOf(target)
  const returning = inserted < 0
  const viaIndex = returning ? index : inserted
  const points = bendSolvePoints(leg, context.endpoints, via)
  const mergedStops = context.mergedStops.map(i => via.indexOf(old[i]))
  const shapeIndices = via.flatMap((_, i) => mergedStops.includes(i) ? [] : [i])
  const projection = (i: number) => controls[old.indexOf(via[i])]
  const prev = projection(viaIndex - 1), next = projection(viaIndex + Number(!returning))
  const last = line.length - 1
  const split = mergedStops.length && (leg.mergedBreaks?.length || computeGeodesicLengthMeters(points) > ROUTE_LEG_LIMIT_M)
  const start = split ? (mergedStops.filter(i => i < viaIndex).at(-1) ?? -1) + 1 : 0
  const end = split ? (mergedStops.find(i => i >= viaIndex) ?? via.length) + 1 : points.length - 1
  return {
    points, shapeIndices, via, viaIndex, mergedStops, replace, returning,
    from: prev?.point ?? points[0], to: next?.point ?? points.at(-1)!,
    fromM: prev?.alongM ?? 0, toM: next?.alongM ?? leg.distanceM,
    fastStartIndex: prev?.index ?? 0, fastEndIndex: next?.index ?? last,
    waypoints: points.slice(start, end + 1),
    sectionShapeIndices: shapeIndices.filter(i => i >= start && i < end - 1).map(i => i - start),
    targetIndex: returning ? -1 : viaIndex + 1 - start,
    startIndex: projection(start - 1)?.index ?? 0, endIndex: projection(end - 1)?.index ?? last
  }
}

/** Convert the audit's original distance axis to the axis of calculated roads.
 * A risk overlapping a gap cannot be positioned on the displayed profile. */
export function measuredRiskSpan<T extends { legIndex: number; startDistM: number; endDistM: number }>(
  risk: T, { ranges }: RouteMeasurements
): T | undefined {
  const index = ranges.findIndex((part) => part.legIndex === risk.legIndex &&
    risk.startDistM >= part.originalStartM - 2 && risk.startDistM <= part.originalEndM + 2)
  if (index < 0) return
  const range = ranges[index]
  let last = index
  while (risk.endDistM > ranges[last].originalEndM + 2) {
    const next = ranges[last + 1]
    if (!next || next.originalStartM > ranges[last].originalEndM + 1e-6) return
    last++
  }
  const offset = range.startM - range.originalStartM
  return { ...risk, startDistM: Math.max(range.startM, risk.startDistM + offset),
    endDistM: Math.min(ranges[last].originalEndM + offset, risk.endDistM + offset) }
}
