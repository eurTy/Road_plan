import { terrainSample } from './route-terrain'
import { fastHaversineMeters, longitudeAt } from '@shared/geodesic'
import { measureCompletedRoutes, normalizeRouteElevations } from '@shared/route-measurements'
import type { ElevationSample, RouteLeg, RouteRiskSegment } from '@shared/types'

export type ProfilePoint = ElevationSample & { estimated?: true; terrain?: true }

export function steepRiskDetails(risk: Pick<RouteRiskSegment, 'maxGradePct' | 'elevationChangeM'>): string {
  const { maxGradePct, elevationChangeM } = risk
  const details: string[] = []
  if (maxGradePct != null && Number.isFinite(maxGradePct)) details.push(`最大窗口坡度 ${maxGradePct.toFixed(1)}%`)
  if (elevationChangeM != null && Number.isFinite(elevationChangeM)) {
    details.push(`${elevationChangeM < 0 ? '下降' : '爬升'} ${Math.round(Math.abs(elevationChangeM))} m`)
  }
  return details.join(' · ')
}

export function elevationDomain(profiles: ElevationSample[][]) {
  let low = Infinity, high = -Infinity, endM = 0
  for (const profile of profiles) {
    for (const { ele, distanceM } of profile) {
      if (!Number.isFinite(ele)) continue
      low = Math.min(low, ele)
      high = Math.max(high, ele)
      endM = Math.max(endM, distanceM)
    }
  }
  if (!Number.isFinite(low)) return
  const padding = Math.max((high - low) * 0.05, (10 - (high - low)) / 2)
  const min = low - padding, max = high + padding
  const unit = 10 ** Math.floor(Math.log10((max - min) / 5))
  const step = [1, 2, 2.5, 5, 10].map(n => n * unit).find(n =>
    Number.isInteger(n) && Math.floor(max / n) - Math.ceil(min / n) < 5) ?? 10 * unit
  const ticks: number[] = []
  for (let v = Math.ceil(min / step) * step; v <= max; v += step) ticks.push(v || 0)
  return { min, max, ticks, endM }
}

export function sampleElevationBuckets(
  profiles: ProfilePoint[][], width: number, distanceM: number, boundaries: number[]
): (ProfilePoint | null)[] {
  const perMeter = Math.max(1, Math.floor(width)) / Math.max(1, distanceM)
  const edges = boundaries.slice().sort((a, b) => a - b)
  const result: (ProfilePoint | null)[] = []
  let edge = 0
  for (const profile of profiles) {
    if (!profile.length) continue
    if (result.length) result.push(null)
    const keep = new Set([0, profile.length - 1])
    let bucket = -1, low = 0, high = 0
    for (let i = 0; i < profile.length; i++) {
      const point = profile[i]
      if (i && (point.estimated !== profile[i - 1].estimated || point.terrain !== profile[i - 1].terrain)) keep.add(i - 1).add(i)
      const next = Math.floor(point.distanceM * perMeter)
      if (bucket !== next) {
        keep.add(low).add(high)
        low = high = i
        bucket = next
      }
      if (point.ele < profile[low].ele) low = i
      if (point.ele > profile[high].ele) high = i
      while (edge < edges.length && edges[edge] <= point.distanceM) {
        keep.add(i)
        if (i && edges[edge] < point.distanceM) keep.add(i - 1)
        edge++
      }
    }
    keep.add(low).add(high)
    for (const i of [...keep].sort((a, b) => a - b)) result.push(profile[i])
  }
  return result
}

// Match the slopes at the two shoulders where possible. Limiting the Hermite
// tangents keeps every estimate between the observed heights, even at a crest.
function fillGap(points: ProfilePoint[], left: number, right: number) {
  const a = points[left] ?? points[right], b = points[right] ?? a
  const span = b.distanceM - a.distanceM, rise = b.ele - a.ele
  const tangent = (anchor: ProfilePoint, neighbor?: ProfilePoint) => {
    if (!neighbor || neighbor.estimated || !rise || neighbor.distanceM === anchor.distanceM) return 0
    const slope = (neighbor.ele - anchor.ele) / (neighbor.distanceM - anchor.distanceM)
    return Math.max(0, Math.min(2, slope * span / rise))
  }
  const start = tangent(a, points[left - 1]), end = tangent(b, points[right + 1])
  for (let i = left + 1; i < right; i++) {
    const t = span > 0 ? (points[i].distanceM - a.distanceM) / span : 0
    const fraction = t * t * (3 - 2 * t) + t * (1 - t) * ((1 - t) * start - t * end)
    points[i].ele = a.ele + rise * fraction
  }
}

/** Reuse measured points. Only the chart owns the estimates, all with unknown grade. */
export function sampleRouteElevation(legs: RouteLeg[], width: number, distanceM: number, boundaries: number[], roads?: RouteLeg[]) {
  const measured = measureCompletedRoutes(legs)
  if (!measured.profiles.length || (!roads && !measured.partialElevation && !measured.legs.some(l => l.gradeGaps?.size))) {
    return sampleElevationBuckets(measured.profiles, width, distanceM, boundaries)
  }
  const normalized = normalizeRouteElevations(legs)
  const profiles: ProfilePoint[][] = []
  let chain: ProfilePoint[] = []
  const finish = () => {
    const start = chain.findIndex(p => !p.estimated)
    let left = start
    if (start >= 0) {
      for (let i = start + 1; i < chain.length; i++) {
        if (chain[i].estimated) continue
        if (i > left + 1) fillGap(chain, left, i)
        left = i
      }
      profiles.push(chain.slice(start, left + 1))
    }
    chain = []
  }
  let profile = 0, sample = 0
  let previous: typeof measured.ranges[number] | undefined
  const perMeter = width / Math.max(1, distanceM)
  for (const range of measured.ranges) {
    const { legIndex, startIndex, endIndex } = range
    const line = normalized[legIndex].coordinates, first = line[startIndex]
    const last = previous && normalized[previous.legIndex].coordinates
    const tail = last && previous?.endIndex === last.length - 1 ? last.at(-1) : undefined
    // An omitted part or transfer can share the same chart mileage as its neighbors.
    const joined = range.joined || previous && tail && previous.legIndex + 1 === legIndex && !startIndex &&
      first[0] === tail[0] && first[1] === tail[1] &&
      (first[2] === tail[2] || first[2] === undefined || tail[2] === undefined)
    if (!joined) finish()
    for (let i = startIndex; i <= endIndex; i++) {
      if (i === startIndex && range.joined) continue
      const [lon, lat, ele] = line[i], prev = chain.at(-1)
      let point: ProfilePoint
      if (ele === undefined) {
        const d = prev ? prev.distanceM + fastHaversineMeters(prev.lon, prev.lat, lon, lat) : range.startM
        point = { lon, lat, distanceM: d, ele: NaN, gradePct: null, estimated: true }
      } else {
        const source = measured.profiles[profile]
        point = source[sample++]
        if (roads && (terrainSample(legs[legIndex].coordinates[i]) ||
          (roads[legIndex].coordinates.length === line.length && roads[legIndex].coordinates[i][2] === undefined))) point = { ...point, gradePct: null, terrain: true }
        else if (prev?.terrain) point = { ...point, gradePct: null }
        if (sample === source.length) { profile++; sample = 0 }
      }
      if (prev && (prev.estimated || point.estimated || measured.legs[legIndex].gradeGaps?.has(i))) {
        // Use each road edge separately so the map cursor follows bends. Even a
        // short gap between two known portals needs an interior gray point.
        const span = point.distanceM - prev.distanceM
        const steps = Math.max(prev.estimated || point.estimated ? 1 : 2, Math.ceil(span * perMeter / 2))
        for (let k = 1; k < steps; k++) {
          const t = k / steps
          chain.push({ lon: longitudeAt(prev.lon, lon, t), lat: prev.lat + t * (lat - prev.lat),
            distanceM: prev.distanceM + t * span, ele: NaN, gradePct: null, estimated: true })
        }
      }
      chain.push(point)
    }
    previous = range
  }
  finish()
  return sampleElevationBuckets(profiles, width, distanceM, boundaries)
}
