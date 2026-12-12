import { completedRouteParts, computeDistanceAlongRouteMeters, computeElevationGain, fastHaversineMeters, sampleElevationProfile } from './geo'
import { projectBends } from './route-bends'
import { previewVertex } from './route-preview'
import { isCyclingMode } from './route-choices'
import { ferryStatus, FERRY_LABELS } from './route-ferry'
import type { Coord, ElevationSample, RouteLeg, RoadRole, SegmentKind } from './types'

interface MeasuredRange {
  legIndex: number
  startIndex: number
  endIndex: number
  originalStartM: number
  originalEndM: number
  startM: number
}

interface LegMeasurement {
  distanceM: number
  ascentM: number
  descentM: number
  hasPath: boolean
  complete: boolean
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
const measured = new WeakMap<RouteLeg[], RouteMeasurements>()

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

export function measureCompletedRoutes(legs: RouteLeg[]): RouteMeasurements {
  const cached = measured.get(legs)
  if (cached) return cached
  const result: RouteMeasurements = {
    legs: [], ranges: [], profiles: [], distanceM: 0, ascentM: 0, descentM: 0, partialElevation: false
  }
  let originalM = 0, chartM = 0
  for (const [legIndex, leg] of legs.entries()) {
    const parts = completedRouteParts(leg)
    const startM = chartM
    const startAscent = result.ascentM, startDescent = result.descentM
    let partIndex = 0, edges = 0, runStartM = 0
    let partialElevation = false, firstGradeUnknown = false
    let range: MeasuredRange | undefined
    let elevations: Coord[] = []
    const finishProfile = () => {
      if (!elevations.length) return
      const samples = sampleElevationProfile(elevations)
      if (firstGradeUnknown) samples[0].gradePct = null
      const { ascentM, descentM } = computeElevationGain(elevations)
      for (const sample of samples) sample.distanceM += runStartM
      result.profiles.push(samples)
      result.ascentM += ascentM
      result.descentM += descentM
      elevations = []
      firstGradeUnknown = false
    }
    for (let i = 1; i < leg.coordinates.length; i++) {
      while (partIndex < parts.length && parts[partIndex].endIndex < i) partIndex++
      const part = parts[partIndex]
      const a = leg.coordinates[i - 1], b = leg.coordinates[i]
      const edgeM = fastHaversineMeters(a[0], a[1], b[0], b[1])
      if (part && part.startIndex < i) {
        if (!range) {
          range = { legIndex, startIndex: i - 1, endIndex: i, originalStartM: originalM, originalEndM: originalM, startM: chartM }
          result.ranges.push(range)
        }
        range.originalEndM = originalM + edgeM
        range.endIndex = i
        if (part.gradeUnknown) {
          partialElevation ||= edgeM > 0
          if (!elevations.length && Number.isFinite(a[2])) {
            runStartM = chartM
            elevations.push(a)
            firstGradeUnknown = true
          }
          finishProfile()
          if (Number.isFinite(b[2])) {
            runStartM = chartM + edgeM
            elevations.push(b)
            firstGradeUnknown = true
          }
        } else if (Number.isFinite(a[2]) && Number.isFinite(b[2])) {
          if (!elevations.length) { runStartM = chartM; elevations.push(a) }
          elevations.push(b)
        } else {
          partialElevation ||= edgeM > 0
          finishProfile()
        }
        edges++
        chartM += edgeM
      } else {
        range = undefined
        finishProfile()
      }
      originalM += edgeM
    }
    finishProfile()
    const complete = edges > 0 && edges === leg.coordinates.length - 1
    const distanceM = complete ? leg.distanceM : Math.round(chartM - startM)
    const completeElevation = complete && !partialElevation
    result.legs.push({ distanceM, ascentM: completeElevation ? leg.ascentM : Math.round(result.ascentM - startAscent),
      descentM: completeElevation ? leg.descentM : Math.round(result.descentM - startDescent), hasPath: edges > 0, complete })
    result.distanceM += distanceM
    result.partialElevation ||= partialElevation
  }
  result.ascentM = Math.round(result.ascentM)
  result.descentM = Math.round(result.descentM)
  measured.set(legs, result)
  return result
}

/** Project onto an actual measured run. Gaps between runs never acquire a road location or mileage. */
export function projectOnCompletedRoute(legs: RouteLeg[], lon: number, lat: number, legIndex?: number):
  { distanceM: number; snappedLon: number; snappedLat: number; legIndex: number } | undefined {
  let best: { distanceM: number; snappedLon: number; snappedLat: number; legIndex: number } | undefined
  let nearestM = Infinity
  for (const range of measureCompletedRoutes(legs).ranges) {
    if (legIndex !== undefined && range.legIndex !== legIndex) continue
    const line = legs[range.legIndex].coordinates
    const coordinates = range.startIndex === 0 && range.endIndex === line.length - 1 ? line : line.slice(range.startIndex, range.endIndex + 1)
    const hit = computeDistanceAlongRouteMeters([{ coordinates }], lon, lat)
    const offset = fastHaversineMeters(lon, lat, hit.snappedLon, hit.snappedLat)
    if (offset < nearestM) {
      nearestM = offset
      best = { legIndex: range.legIndex, distanceM: Math.round(range.startM + hit.distanceM), snappedLon: hit.snappedLon, snappedLat: hit.snappedLat }
    }
  }
  return best
}

/** Read the adjacent road anchors and locate a new bend among the existing hidden via points. */
export function prepareLegBend(leg: RouteLeg, picked: [number, number], touchRadiusM = 15, handle?: number):
  { viaIndex: number; replace: boolean; from: [number, number]; to: [number, number]
    localFrom: [number, number]; localTo: [number, number] } | undefined {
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
  const origin: [number, number] = [hit.snappedLon, hit.snappedLat]
  return { viaIndex, replace, from, to,
    localFrom: previewVertex(leg.coordinates, origin, hit.segmentEndIndex - 1, -1, from, hit.distanceM - (previous?.alongM ?? 0)),
    localTo: previewVertex(leg.coordinates, origin, hit.segmentEndIndex, 1, to, (following?.alongM ?? Infinity) - hit.distanceM) }
}

/** Convert the audit's original distance axis to the axis of calculated roads.
 * A risk overlapping a gap cannot be positioned on the displayed profile. */
export function measuredRiskSpan<T extends { legIndex: number; startDistM: number; endDistM: number }>(
  risk: T, { ranges }: RouteMeasurements
): T | undefined {
  const range = ranges.find((part) => part.legIndex === risk.legIndex &&
    risk.startDistM >= part.originalStartM - 2 && risk.endDistM <= part.originalEndM + 2)
  if (!range) return
  const offset = range.startM - range.originalStartM
  return { ...risk, startDistM: Math.max(range.startM, risk.startDistM + offset),
    endDistM: Math.min(range.originalEndM + offset, risk.endDistM + offset) }
}
