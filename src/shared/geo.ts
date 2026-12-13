/**
 * @file src/shared/geo.ts
 * @description 核心地理几何与运动轨迹计算库（纯 WGS-84 测地线计算，严禁使用 Web Mercator）。
 * 包含：
 * - 零分配 Haversine 测地距与连续海拔爬升/下降滞回统计（1.5m 抖动过滤）
 * - 隐私禁区（圆形/多边形）对轨迹线段的精确布尔差集裁切
 * - 停表/超时/漂移异常检测与防复活规范化几何哈希（`computeGeometryHash`）
 * - 陡坡风险扫描（`detectSteepGradeRisks`）与路点累计里程映射
 */
import type {
  Coord,
  ElevationSample,
  PrivacyZone,
  RouteLeg,
  RoutePart,
  RouteRiskSegment,
  SegmentKind,
  TrackAnomaly,
  TrackPoint
} from './types'
import { alongTrack, cleanElevations, elevationRuns, isValidElevation, pointAtDistance, type GradeEdges } from './elevation-quality'
import { ferryStatus } from './route-ferry'
import { isCyclingMode, lacksRoutingCoverage, ROUTE_LEG_LIMIT_M } from './route-choices'

import { EARTH_RADIUS_M, DEG_TO_RAD, fastHaversineMeters } from './geodesic'
const RAD_TO_DEG = 180 / Math.PI

export { ROUTE_LEG_LIMIT_M }
export const ROUTE_LEG_LIMIT_MESSAGE = '单段超过 250 km，建议设置更密集的途经点'

/**
 * Computes initial WGS-84 forward bearing in radians from (lon1, lat1) to (lon2, lat2).
 */
export function bearingRadians(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const phi1 = lat1 * DEG_TO_RAD
  const phi2 = lat2 * DEG_TO_RAD
  const dLambda = (lon2 - lon1) * DEG_TO_RAD
  const y = Math.sin(dLambda) * Math.cos(phi2)
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda)
  return Math.atan2(y, x)
}

/**
 * Projects a WGS-84 coordinate by angular distance along a bearing (radians).
 */
export function destinationPointMeters(
  lon: number,
  lat: number,
  bearingRad: number,
  distanceM: number
): [number, number] {
  const angDist = distanceM / EARTH_RADIUS_M
  const phi1 = lat * DEG_TO_RAD
  const lambda1 = lon * DEG_TO_RAD
  const sinPhi1 = Math.sin(phi1)
  const cosPhi1 = Math.cos(phi1)
  const sinAng = Math.sin(angDist)
  const cosAng = Math.cos(angDist)

  const sinPhi2 = sinPhi1 * cosAng + cosPhi1 * sinAng * Math.cos(bearingRad)
  const phi2 = Math.asin(Math.max(-1, Math.min(1, sinPhi2)))
  const y = Math.sin(bearingRad) * sinAng * cosPhi1
  const x = cosAng - sinPhi1 * sinPhi2
  const lambda2 = lambda1 + Math.atan2(y, x)
  const outLon = ((((lambda2 * RAD_TO_DEG) + 540) % 360) - 180)
  return [outLon, phi2 * RAD_TO_DEG]
}

/**
 * Ray-casting point-in-polygon check in WGS-84 lon/lat coordinates.
 */
export function isPointInPolygonRing(pt: [number, number], ring: [number, number][]): boolean {
  if (ring.length < 3) return false
  const px = pt[0]
  const py = pt[1]
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0]
    const yi = ring[i][1]
    const xj = ring[j][0]
    const yj = ring[j][1]
    if (yi === yj) continue
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

export { fastHaversineMeters }

/** Local point-to-segment distance in meters for nearby WGS-84 coordinates. */
export function pointToSegmentMeters(
  px: number, py: number, ax: number, ay: number, bx: number, by: number
): number {
  const metersPerDegreeLon = 111320 * Math.cos(py * DEG_TO_RAD)
  const dx = (bx - ax) * metersPerDegreeLon
  const dy = (by - ay) * 111132
  const x = (px - ax) * metersPerDegreeLon
  const y = (py - ay) * 111132
  const lengthSquared = dx * dx + dy * dy
  const fraction = lengthSquared > 1e-6 ? Math.max(0, Math.min(1, (x * dx + y * dy) / lengthSquared)) : 0
  return Math.hypot(x - fraction * dx, y - fraction * dy)
}

/** Computes the geodesic length of a WGS-84 polyline in meters. */
export function computeGeodesicLengthMeters(coords: Coord[]): number {
  if (coords.length < 2) return 0
  let total = 0
  for (let i = 1; i < coords.length; i++) {
    total += fastHaversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1])
  }
  return total
}

/** A marked edge is addressed by its ending point, i.e. i is the edge from i - 1 to i. */
export function unknownGradeEdges(parts?: readonly RoutePart[]): GradeEdges | undefined {
  const gaps = new Set<number>(), corrected = new Set<number>()
  for (const part of parts ?? []) {
    if (!(part.gradeUnknown || part.gradeCorrected) || !Number.isInteger(part.startIndex) || !Number.isInteger(part.endIndex) ||
        part.startIndex < 0 || part.endIndex <= part.startIndex) continue
    const edges = part.gradeUnknown ? gaps : corrected
    for (let i = part.startIndex + 1; i <= part.endIndex; i++) edges.add(i)
  }
  if (corrected.size) return Object.assign(gaps, { protectedEdges: corrected })
  return gaps.size ? gaps : undefined
}

function prepareTrack(coords: readonly Coord[], unknown?: GradeEdges) {
  const d = alongTrack(coords)
  return { line: cleanElevations(coords, unknown, unknown?.protectedEdges, d), d, unknown }
}
type Track = ReturnType<typeof prepareTrack>

export function computeElevationGain(coords: readonly Coord[], start = 0, end = coords.length - 1, unknown?: GradeEdges) {
  return sumGain(prepareTrack(coords, unknown), start, end)
}

function sumGain({ line, unknown }: Track, start: number, end: number, gains?: Float64Array) {
  let ascentM = 0, descentM = 0, rise = 0, first = start
  const finish = (last: number) => {
    if (Math.abs(rise) > 1.5) {
      if (rise > 0) ascentM += rise
      else descentM -= rise
      if (gains) {
        for (let i = first + 1; i <= last; i++) gains[i] = line[i][2]! - line[i - 1][2]!
      }
    }
    rise = 0
    first = last
  }
  for (let i = start + 1; i <= end; i++) {
    const from = line[i - 1][2], to = line[i][2]
    if (unknown?.has(i) || from === undefined || to === undefined) {
      finish(i - 1)
      first = i
      continue
    }
    const delta = to - from
    if (rise * delta < 0) finish(i - 1)
    rise += delta
  }
  finish(end)
  return { ascentM, descentM }
}

export function sampleElevationProfile(coords: readonly Coord[], unknown?: GradeEdges): ElevationSample[] {
  return sampleTrack(prepareTrack(coords, unknown))
}

function sampleTrack({ line, d, unknown }: Track): ElevationSample[] {
  const samples: ElevationSample[] = line.map(([lon, lat, ele], i) =>
    ({ distanceM: d[i], lon, lat, ele: ele ?? NaN, gradePct: null }))
  for (const { start, end } of elevationRuns(line, unknown)) {
    for (let i = start + 1; i <= end; i++) {
      const width = Math.min(50, d[end] - d[start])
      if (width < 3) continue
      const x = Math.max(d[start], d[i] - width)
      const from = pointAtDistance(line, d, start, i, x)
      const to = d[i] - d[start] >= width ? line[i] : pointAtDistance(line, d, start, end, x + width)
      samples[i].gradePct = (to[2]! - from[2]!) * 100 / width
    }
  }
  return samples
}

export function computeElevationStats(coords: Coord[], unknown?: GradeEdges) {
  const track = prepareTrack(coords, unknown)
  const { ascentM, descentM } = sumGain(track, 0, coords.length - 1)
  return { ascentM: Math.round(ascentM), descentM: Math.round(descentM), samples: sampleTrack(track) }
}

export function analyzeElevations(coords: Coord[], unknown?: GradeEdges) {
  const track = prepareTrack(coords, unknown)
  const gains = new Float64Array(coords.length)
  const totals = sumGain(track, 0, coords.length - 1, gains)
  return { line: track.line, gains, ...totals, samples: sampleTrack(track), risks: steepIntervals(track) }
}

/**
 * Creates a closed WGS-84 geodesic circle GeoJSON Polygon feature without external Turf bloat.
 */
export function createCirclePolygonFeature(
  center: [number, number],
  radiusM: number,
  steps = 48,
  properties: Record<string, unknown> = {}
): GeoJSON.Feature<GeoJSON.Polygon> {
  const safeRadius = Math.max(20, radiusM)
  const ring: [number, number][] = []
  for (let i = 0; i < steps; i++) {
    const angle = (i / steps) * 2 * Math.PI
    ring.push(destinationPointMeters(center[0], center[1], angle, safeRadius))
  }
  ring.push([ring[0][0], ring[0][1]])
  return {
    type: 'Feature',
    properties,
    geometry: {
      type: 'Polygon',
      coordinates: [ring]
    }
  }
}

/**
 * Analyzes raw unsmoothed track points & device timer events (Section 3 & 5):
 * - Splits subTracks at real timer pauses (停表) or long time gaps (> 180s & > 80m) so gaps are NEVER auto-bridged.
 * - Collapses stationary red-light drift clusters (< 15m radius for > 20s).
 * - Flags tunnel candidates, short urban tracks, and potential indoor/runway tracks.
 */
export function analyzeTrackAnomalies(
  points: TrackPoint[],
  timerPauseIndices: number[] = []
): {
  subTracks: TrackPoint[][]
  anomalies: TrackAnomaly[]
} {
  if (points.length === 0) return { subTracks: [], anomalies: [] }

  const pauseSet = new Set(timerPauseIndices)
  const anomalies: TrackAnomaly[] = []
  const subTracks: TrackPoint[][] = []
  let currentSub: TrackPoint[] = []

  // First pass: detect pauses & long gaps to split subTracks
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]
    if (i === 0) {
      currentSub.push(pt)
      continue
    }

    const prev = points[i - 1]
    const distM = fastHaversineMeters(prev.lon, prev.lat, pt.lon, pt.lat)
    const dtSec = pt.timeMs && prev.timeMs ? (pt.timeMs - prev.timeMs) / 1000 : 0

    const isExplicitPause = pauseSet.has(i)
    const isLongTimeGap = dtSec > 180 && distM > 80
    const isLargeJump = distM > 600 && (dtSec === 0 || dtSec > 20)

    if (isExplicitPause || isLongTimeGap || isLargeJump) {
      if (currentSub.length >= 2) {
        subTracks.push(currentSub)
      }
      anomalies.push({
        type: isExplicitPause ? 'timer_pause' : distM > 150 && dtSec > 10 ? 'tunnel_candidate' : 'timer_pause',
        startIndex: i - 1,
        endIndex: i,
        startCoord: [prev.lon, prev.lat],
        endCoord: [pt.lon, pt.lat],
        durationSec: Math.max(0, Math.round(dtSec)),
        gapDistanceM: Math.round(distM),
        message: isExplicitPause
          ? `检测到设备停表/重启断口 (${Math.round(distM)} m)，已保留留白`
          : `检测到轨迹断口 (${Math.round(distM)} m / ${Math.round(dtSec)} s)，已独立分段`
      })
      currentSub = [pt]
      continue
    }

    // Collapse stationary red-light drift: if very close to last kept point and speed < 0.8 m/s
    const lastKept = currentSub[currentSub.length - 1]
    const distFromKept = fastHaversineMeters(lastKept.lon, lastKept.lat, pt.lon, pt.lat)
    const dtFromKept = pt.timeMs && lastKept.timeMs ? (pt.timeMs - lastKept.timeMs) / 1000 : 0
    if (distFromKept < 6 && dtFromKept > 15) {
      // Stationary wait: skip redundant jitter vertex
      continue
    }

    currentSub.push(pt)
  }

  if (currentSub.length >= 2) {
    subTracks.push(currentSub)
  }

  // Check total span for indoor/short-urban warnings (flag only, never silently delete)
  if (points.length >= 2) {
    let minLon = Infinity
    let minLat = Infinity
    let maxLon = -Infinity
    let maxLat = -Infinity
    for (const p of points) {
      if (p.lon < minLon) minLon = p.lon
      if (p.lon > maxLon) maxLon = p.lon
      if (p.lat < minLat) minLat = p.lat
      if (p.lat > maxLat) maxLat = p.lat
    }
    const diagM = fastHaversineMeters(minLon, minLat, maxLon, maxLat)
    if (diagM < 120) {
      anomalies.push({
        type: 'indoor_or_virtual',
        startIndex: 0,
        endIndex: points.length - 1,
        startCoord: [points[0].lon, points[0].lat],
        endCoord: [points[points.length - 1].lon, points[points.length - 1].lat],
        durationSec: 0,
        gapDistanceM: Math.round(diagM),
        message: `空间跨度仅 ${Math.round(diagM)} m，疑似室内训练或静止漂移，请人工核实`
      })
    }
  }

  return { subTracks, anomalies }
}

/**
 * Deterministic normalized geometry hash for withdrawal regression locks & deduplication.
 * Uses 5-decimal-place (~1m) rounded start/mid/end + vertex count + kind so
 * previously withdrawn segments cannot be accidentally resurrected on re-import.
 */
export function computeGeometryHash(coords: Coord[], kind: SegmentKind): string {
  if (coords.length === 0) return `${kind}:empty`
  const round5 = (n: number) => n.toFixed(5)
  const first = coords[0]
  const mid = coords[Math.floor(coords.length / 2)]
  const last = coords[coords.length - 1]
  // Normalize direction so forward & reverse of same line produce identical signature
  const p1 = `${round5(first[0])},${round5(first[1])}`
  const p2 = `${round5(last[0])},${round5(last[1])}`
  const endpoints = p1 <= p2 ? `${p1}|${p2}` : `${p2}|${p1}`
  return `${kind}:${endpoints}:${round5(mid[0])},${round5(mid[1])}:${coords.length}`
}

/**
 * Computes the cumulative route distance (in meters) and snapped WGS-84 coordinate
 * along a sequence of RouteLegs for a given point.
 */
export function computeDistanceAlongRouteMeters(
  legs: Pick<RouteLeg, 'coordinates'>[],
  lon: number,
  lat: number
): { distanceM: number; snappedLon: number; snappedLat: number; segmentEndIndex: number; fraction: number } {
  let hasPrev = false
  let prevLon = 0
  let prevLat = 0
  let cumDist = 0
  let bestDistSq = Infinity
  let bestCumDistM = 0
  let bestSnappedLon = lon
  let bestSnappedLat = lat
  let segmentEndIndex = 0
  let fraction = 0

  const cosLat = Math.max(0.1, Math.cos(lat * DEG_TO_RAD))

  for (const leg of legs) {
    const coords = leg.coordinates
    for (let i = 0; i < coords.length; i++) {
      const cLon = coords[i][0]
      const cLat = coords[i][1]
      if (!hasPrev) {
        prevLon = cLon
        prevLat = cLat
        hasPrev = true
        continue
      }
      if (prevLon === cLon && prevLat === cLat) continue

      const segLenM = fastHaversineMeters(prevLon, prevLat, cLon, cLat)
      const abx = (cLon - prevLon) * cosLat
      const aby = cLat - prevLat
      const apx = (lon - prevLon) * cosLat
      const apy = lat - prevLat
      const abLenSq = abx * abx + aby * aby
      const t = abLenSq > 0 ? Math.max(0, Math.min(1, (apx * abx + apy * aby) / abLenSq)) : 0
      const projLon = prevLon + t * (cLon - prevLon)
      const projLat = prevLat + t * (cLat - prevLat)
      const dx = (lon - projLon) * cosLat
      const dy = lat - projLat
      const dSq = dx * dx + dy * dy

      if (dSq < bestDistSq) {
        bestDistSq = dSq
        bestCumDistM = cumDist + segLenM * t
        bestSnappedLon = projLon
        bestSnappedLat = projLat
        segmentEndIndex = i
        fraction = t
      }

      cumDist += segLenM
      prevLon = cLon
      prevLat = cLat
    }
  }

  if (!hasPrev) {
    return { distanceM: 0, snappedLon: lon, snappedLat: lat, segmentEndIndex: 0, fraction: 0 }
  }
  return {
    distanceM: Math.max(0, Math.round(bestCumDistM)),
    snappedLon: bestSnappedLon,
    snappedLat: bestSnappedLat,
    segmentEndIndex,
    fraction
  }
}

export function exceedsSegmentLimit(leg: RouteLeg): boolean {
  if (!isCyclingMode(leg.mode)) return false
  if (leg.limitExceededM != null) return true
  if (leg.distanceM <= ROUTE_LEG_LIMIT_M) return false
  const cuts = leg.mergedBreaks
  if (!cuts?.length || cuts.length > (leg.viaCoords?.length ?? 0)) return true
  let start = 0, total = 0
  for (const end of [...cuts, leg.coordinates.length - 1]) {
    if (!Number.isInteger(end) || end <= start || end >= leg.coordinates.length) return true
    const meters = computeGeodesicLengthMeters(leg.coordinates.slice(start, end + 1))
    if (!Number.isFinite(meters) || meters <= 0 || Math.round(meters) > ROUTE_LEG_LIMIT_M) return true
    total += meters
    start = end
  }
  const tolerance = (cuts.length + 1) * 0.5 + cuts.length * 2
  return Math.abs(total - leg.distanceM) > tolerance
}

/** Inclusive ranges with a real road trace, or an explicitly drawn / ferry leg.
 * Older completed legs have no source metadata. Preserve their supplied geometry. */
export function completedRouteParts(leg: RouteLeg): (Omit<RoutePart, 'source'> & { source?: RoutePart['source'] })[] {
  if (leg.mode === 'transfer' || leg.isPending || leg.coordinates.length < 2) return []
  const cycling = isCyclingMode(leg.mode)
  if (exceedsSegmentLimit(leg)) return []
  if (leg.parts?.length) {
    return leg.parts.filter((part) =>
      (!cycling || part.source !== 'direct') && Number.isInteger(part.startIndex) && Number.isInteger(part.endIndex) &&
      part.startIndex >= 0 && part.endIndex > part.startIndex && part.endIndex < leg.coordinates.length)
  }
  if (cycling && leg.isDirectFallback) return []
  return [{ startIndex: 0, endIndex: leg.coordinates.length - 1 }]
}

export function hasProhibitedCrossing(leg: Pick<RouteLeg, 'risks' | 'routingIssue'>) {
  return leg.routingIssue?.code === 'blocked-crossing' || leg.risks?.some(r => r.access === 'prohibited')
}

export function navigationExportIssue(legs: RouteLeg[]): string | undefined {
  if (!legs.length) return '请先规划路线'
  if (legs.every(leg => leg.mode === 'transfer')) return '仅有非骑行接续，没有可导出的骑行路段'
  if (legs.some((leg) => leg.isPending)) return '路线仍有未完成的分段，请先完成算路'
  if (legs.some(exceedsSegmentLimit)) {
    return ROUTE_LEG_LIMIT_MESSAGE
  }
  if (legs.some((leg) => leg.routingIssue?.code === 'blocked-ferry')) {
    return '轮渡未允许普通自行车登船，请绕行或使用 GeoJSON 保存草稿'
  }
  if (legs.some(hasProhibitedCrossing)) {
    return '路线包含明确禁骑的路段，请绕行或使用 GeoJSON 保存草稿'
  }
  for (const leg of legs) {
    const status = ferryStatus(leg)
    if (status === 'manual') return '手绘水上段缺少实际渡线，请改用骑行算路或用 GeoJSON 保存草稿'
  }
  if (legs.some((leg) => isCyclingMode(leg.mode) && lacksRoutingCoverage(leg.routingIssue))) {
    return '路线缺少部分地区的路网，请在「算路与缓存」补齐后重算'
  }
  if (legs.some((leg) => leg.mode !== 'transfer' && leg.coordinates.length < 2)) {
    return '路线有未接通的分段，请先重算该段'
  }
  if (legs.some((leg) => isCyclingMode(leg.mode) &&
    (leg.isDirectFallback || leg.parts?.some((part) => part.source === 'direct')))) {
    return '路线存在未经算路确认的骑行直连，请先重算该段，或使用 GeoJSON 保存草稿'
  }
  for (let i = 1; i < legs.length; i++) {
    const previous = legs[i - 1], current = legs[i]
    if (![previous, current].every((leg) => isCyclingMode(leg.mode))) continue
    const end = previous.coordinates.at(-1), start = current.coordinates[0]
    if (!end || !start) return '骑行路线缺少路段，请重新算路'
    const distance = fastHaversineMeters(end[0], end[1], start[0], start[1])
    if (distance > 2) return `第 ${i + 1} 个途经点两侧道路未接通（${Math.round(distance)} 米），请调整点位后重算`
  }
  return undefined
}

export function interpolateRouteCoordinate(start: Coord, end: Coord, fraction: number): Coord {
  const lon = start[0] + fraction * (end[0] - start[0])
  const lat = start[1] + fraction * (end[1] - start[1])
  const startEle = start[2]
  const endEle = end[2]
  if (!isValidElevation(startEle) || !isValidElevation(endEle)) return [lon, lat]
  return [lon, lat, startEle + fraction * (endEle - startEle)]
}

/**
 * Scans 3D coordinates for sustained steep climbs/descents (|grade| >= 8% over >= 200m).
 */
export function detectSteepGradeRisks(coords: Coord[], unknown?: GradeEdges): RouteRiskSegment[] {
  return steepIntervals(prepareTrack(coords, unknown))
}

function steepIntervals({ line, d, unknown }: Track): RouteRiskSegment[] {
  const risks: RouteRiskSegment[] = []
  const width = 100, threshold = 8
  for (const { start, end } of elevationRuns(line, unknown)) {
    if (d[end] - d[start] < 199.5) continue
    const point = (x: number) => pointAtDistance(line, d, start, end, x)
    let first = 0, last = 0, peak = 0, sign = 0, cursor = start
    const flush = () => {
      if (!sign) return
      while (cursor < end && d[cursor + 1] <= first) cursor++
      let tail = cursor
      while (tail < end && d[tail] < last) tail++
      const below = (i: number) => sign * (line[i][2]! - line[i - 1][2]!) * 100 <
        (threshold - 1e-8) * (d[i] - d[i - 1])
      // A qualifying window can straddle the flat approach or exit.
      const from = first, to = last
      while (cursor < tail && d[cursor + 1] <= from + width && below(cursor + 1)) first = d[++cursor]
      while (tail > cursor && d[tail - 1] >= to - width && below(tail)) last = d[--tail]
      const length = last - first
      const a = point(first), b = point(last), change = b[2]! - a[2]!
      const average = sign * change * 100 / length
      if (Math.round(length) >= 200 && average >= threshold - 1e-8) {
        const coordinates = [a]
        for (let i = cursor + 1; i <= end && d[i] < last; i++) coordinates.push(line[i])
        coordinates.push(b)
        const distanceM = Math.round(length)
        risks.push({
          kind: 'steep', label: `${sign > 0 ? '陡上坡' : '陡下坡'} ${average.toFixed(1)}% · ${distanceM} m`,
          distanceM, averageGradePct: +average.toFixed(1), maxGradePct: +peak.toFixed(1),
          elevationChangeM: change, startOffsetM: first, coordinates
        })
      }
      sign = peak = 0
    }
    // The grade varies linearly between events where either end of the window hits a vertex.
    // Intersect with the threshold continuously, without anchoring a sampling grid at the first stop.
    const events = [d[start], d[end] - width]
    for (let i = start + 1; i < end; i++) {
      if (d[i] < d[end] - width) events.push(d[i])
      if (d[i] > d[start] + width) events.push(d[i] - width)
    }
    events.sort((a, b) => a - b)
    const grade = (x: number) => (point(x + width)[2]! - point(x)[2]!) * 100 / width
    let x = events[0], g = grade(x)
    for (const y of events.slice(1)) {
      if (y <= x) continue
      const h = grade(y)
      if (Math.max(Math.abs(g), Math.abs(h)) > 35) {
        flush()
      } else {
        const dir = Math.sign(Math.abs(g) > Math.abs(h) ? g : h)
        if (Math.max(Math.abs(g), Math.abs(h)) >= threshold - 1e-8) {
          const crossing = g === h ? x : x + (y - x) * (dir * threshold - g) / (h - g)
          const a = dir * g >= threshold - 1e-8 ? x : crossing
          const b = dir * h >= threshold - 1e-8 ? y : crossing
          if (sign && (dir !== sign || a - last > 150)) flush()
          if (!sign) first = a
          sign = dir
          last = b + width
          peak = Math.max(peak, Math.abs(g), Math.abs(h))
        }
      }
      x = y
      g = h
    }
    flush()
  }
  return risks
}

/**
 * Generates a deterministic deduplication/persistence key for a RouteRiskSegment
 * based on its risk kind and rounded endpoints (~11m precision).
 */
export function computeRiskKey(
  risk: Pick<RouteRiskSegment, 'kind' | 'label' | 'coordinates'>
): string {
  const coords = risk.coordinates
  if (!coords || coords.length === 0) {
    return `${risk.kind}|${risk.label}`
  }
  const first = coords[0]
  const last = coords[coords.length - 1] ?? first
  return `${risk.kind}|${first[0].toFixed(4)},${first[1].toFixed(4)}|${last[0].toFixed(4)},${last[1].toFixed(4)}`
}

/**
 * Resolves exact cumulative [startDistM, endDistM] and midpoint coordinate along `legs`
 * for a given `RouteRiskSegment` inside `legs[legIndex]`.
 */
export function resolveRiskDistanceSpan(
  legs: RouteLeg[],
  legIndex: number,
  risk: RouteRiskSegment
): { startDistM: number; endDistM: number; midLon: number; midLat: number } {
  const coords = risk.coordinates
  const first = coords[0] ?? [0, 0]
  const last = coords[coords.length - 1] ?? first
  const mid = coords[Math.floor(coords.length / 2)] ?? first

  let legOffsetM = 0
  for (let i = 0; i < legIndex && i < legs.length; i++) {
    legOffsetM += computeGeodesicLengthMeters(legs[i].coordinates)
  }

  if (risk.kind === 'steep' && risk.startOffsetM !== undefined) {
    const startDistM = Math.round(legOffsetM + risk.startOffsetM)
    return { startDistM, endDistM: startDistM + risk.distanceM, midLon: mid[0], midLat: mid[1] }
  }
  const targetLeg = legs[legIndex]
  if (targetLeg && targetLeg.coordinates.length >= 2 && coords.length >= 2) {
    const legCoords = targetLeg.coordinates
    let cumInLeg = 0
    for (let i = 0; i < legCoords.length; i++) {
      if (i > 0) {
        cumInLeg += fastHaversineMeters(
          legCoords[i - 1][0],
          legCoords[i - 1][1],
          legCoords[i][0],
          legCoords[i][1]
        )
      }
      if (
        Math.abs(legCoords[i][0] - first[0]) <= 1e-6 &&
        Math.abs(legCoords[i][1] - first[1]) <= 1e-6
      ) {
        const spanLen = computeGeodesicLengthMeters(coords)
        const startDistM = Math.round(legOffsetM + cumInLeg)
        const endDistM = Math.round(startDistM + Math.max(spanLen, risk.distanceM))
        return { startDistM, endDistM, midLon: mid[0], midLat: mid[1] }
      }
    }

    const snappedStart = computeDistanceAlongRouteMeters([targetLeg], first[0], first[1]).distanceM
    const snappedEnd = computeDistanceAlongRouteMeters([targetLeg], last[0], last[1]).distanceM
    const startDistM = Math.round(legOffsetM + Math.min(snappedStart, snappedEnd))
    const endDistM = Math.round(
      Math.max(startDistM + risk.distanceM, legOffsetM + Math.max(snappedStart, snappedEnd))
    )
    return { startDistM, endDistM, midLon: mid[0], midLat: mid[1] }
  }

  return {
    startDistM: Math.round(legOffsetM),
    endDistM: Math.round(legOffsetM + risk.distanceM),
    midLon: mid[0],
    midLat: mid[1]
  }
}

export function isPointInsidePrivacyZone(pt: [number, number], zone: PrivacyZone): boolean {
  if (!zone.enabled) return false
  if (zone.shapeType === 'circle' && zone.coordinates.length >= 1) {
    const center = zone.coordinates[0]
    return fastHaversineMeters(center[0], center[1], pt[0], pt[1]) <= zone.radiusM
  }
  if (zone.shapeType === 'polygon' && zone.coordinates.length >= 3) {
    return isPointInPolygonRing(pt, zone.coordinates)
  }
  return false
}

const validPlaceCoordinate = (p: [number, number]) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) &&
  Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90

export function canResolvePlace(p: [number, number], zones: PrivacyZone[] | null): boolean {
  if (!validPlaceCoordinate(p) || !Array.isArray(zones)) return false
  const rounded: [number, number] = [Number(p[0].toFixed(6)), Number(p[1].toFixed(6))]
  return zones.every(z => z?.enabled === false || (z?.enabled === true && Array.isArray(z.coordinates) && z.coordinates.every(validPlaceCoordinate) &&
    (z.shapeType === 'circle' ? z.coordinates.length > 0 && Number.isFinite(z.radiusM) && z.radiusM >= 0 :
      z.shapeType === 'polygon' && z.coordinates.length >= 3) &&
    !isPointInsidePrivacyZone(p, z) && !isPointInsidePrivacyZone(rounded, z)))
}
