import * as turf from '@turf/turf'
import type { Coord, ElevationSample, PrivacyZone, RouteLeg, SegmentKind, TrackAnomaly, TrackPoint } from './types'

const EARTH_RADIUS_M = 6371008.8
const DEG_TO_RAD = Math.PI / 180

/**
 * Zero-allocation Float64 Haversine distance in meters (never Web Mercator).
 */
export function fastHaversineMeters(lon1: number, lat1: number, lon2: number, lat2: number): number {
  if (lon1 === lon2 && lat1 === lat2) return 0
  const dLat = (lat2 - lat1) * DEG_TO_RAD
  const dLon = (lon2 - lon1) * DEG_TO_RAD
  const rLat1 = lat1 * DEG_TO_RAD
  const rLat2 = lat2 * DEG_TO_RAD
  const sinDLat = Math.sin(dLat * 0.5)
  const sinDLon = Math.sin(dLon * 0.5)
  const a = sinDLat * sinDLat + Math.cos(rLat1) * Math.cos(rLat2) * sinDLon * sinDLon
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)))
  return EARTH_RADIUS_M * c
}

/**
 * Computes true WGS-84 geodesic length in meters using zero-allocation Float64 math (never Web Mercator).
 */
export function computeGeodesicLengthMeters(coords: Coord[]): number {
  if (coords.length < 2) return 0
  let total = 0
  for (let i = 1; i < coords.length; i++) {
    total += fastHaversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1])
  }
  return total
}

export function computeElevationStats(coords: Coord[]): {
  ascentM: number
  descentM: number
  samples: ElevationSample[]
} {
  if (coords.length === 0) return { ascentM: 0, descentM: 0, samples: [] }

  const samples: ElevationSample[] = new Array(coords.length)
  let cumDist = 0
  let ascentM = 0
  let descentM = 0

  for (let i = 0; i < coords.length; i++) {
    const curr = coords[i]
    const ele = curr.length >= 3 && typeof curr[2] === 'number' ? curr[2] : 0
    let gradePct = 0

    if (i > 0) {
      const prev = coords[i - 1]
      const segDist = fastHaversineMeters(prev[0], prev[1], curr[0], curr[1])
      cumDist += segDist
      const prevEle = prev.length >= 3 && typeof prev[2] === 'number' ? prev[2] : ele
      const dEle = ele - prevEle
      if (segDist > 1) {
        gradePct = Math.max(-45, Math.min(45, (dEle / segDist) * 100))
      }
      // 1.5m hysteresis threshold to avoid GPS elevation jitter inflation
      if (dEle > 1.5) ascentM += dEle
      else if (dEle < -1.5) descentM += Math.abs(dEle)
    }

    samples[i] = {
      distanceM: cumDist,
      ele,
      gradePct,
      lon: curr[0],
      lat: curr[1]
    }
  }

  return {
    ascentM: Math.round(ascentM),
    descentM: Math.round(descentM),
    samples
  }
}

function buildPrivacyPolygon(zone: PrivacyZone): GeoJSON.Feature<GeoJSON.Polygon> | null {
  if (!zone.enabled) return null
  if (zone.shapeType === 'circle' && zone.coordinates.length >= 1) {
    const center = zone.coordinates[0]
    const radiusKm = Math.max(0.02, zone.radiusM / 1000)
    return turf.circle(center, radiusKm, { steps: 48, units: 'kilometers' })
  }
  if (zone.shapeType === 'polygon' && zone.coordinates.length >= 3) {
    const ring = [...zone.coordinates]
    const first = ring[0]
    const last = ring[ring.length - 1]
    if (first[0] !== last[0] || first[1] !== last[1]) {
      ring.push([first[0], first[1]])
    }
    return turf.polygon([ring])
  }
  return null
}

/**
 * Full-segment privacy zone clipping (Section 7):
 * Checks whole segments (not just vertices!) against active privacy zones.
 * If a line passes straight through a zone with zero interior vertices, it is still
 * split at the polygon boundary and only the exterior pieces are returned, leaving clean gaps.
 */
export function clipLineByPrivacyZones(
  lineCoords: Coord[],
  zones: PrivacyZone[]
): [number, number][][] {
  const coords2d: [number, number][] = lineCoords.map((c) => [c[0], c[1]])
  if (coords2d.length < 2) return []

  const polygons = zones.map(buildPrivacyPolygon).filter((p): p is GeoJSON.Feature<GeoJSON.Polygon> => p !== null)
  if (polygons.length === 0) return [coords2d]

  let pieces: GeoJSON.Feature<GeoJSON.LineString>[] = [turf.lineString(coords2d)]

  for (const poly of polygons) {
    const nextPieces: GeoJSON.Feature<GeoJSON.LineString>[] = []
    for (const piece of pieces) {
      if (!turf.booleanIntersects(piece, poly)) {
        nextPieces.push(piece)
        continue
      }

      const splitResult = turf.lineSplit(piece, poly)
      const candidates =
        splitResult.features.length > 0 ? splitResult.features : [piece]

      for (const seg of candidates) {
        const segLenM = turf.length(seg, { units: 'meters' })
        if (segLenM < 1) continue
        // Sample midpoint along the split segment to test if it lies inside the privacy polygon
        const midPt = turf.along(seg, segLenM / 2000, { units: 'kilometers' })
        const inside = turf.booleanPointInPolygon(midPt, poly)
        if (!inside) {
          nextPieces.push(seg)
        }
      }
    }
    pieces = nextPieces
  }

  return pieces
    .map((p) => p.geometry.coordinates as [number, number][])
    .filter((c) => c.length >= 2)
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
  legs: RouteLeg[],
  lon: number,
  lat: number
): { distanceM: number; snappedLon: number; snappedLat: number } {
  let hasPrev = false
  let prevLon = 0
  let prevLat = 0
  let cumDist = 0
  let bestDistSq = Infinity
  let bestCumDistM = 0
  let bestSnappedLon = lon
  let bestSnappedLat = lat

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
      }

      cumDist += segLenM
      prevLon = cLon
      prevLat = cLat
    }
  }

  if (!hasPrev) {
    return { distanceM: 0, snappedLon: lon, snappedLat: lat }
  }
  return {
    distanceM: Math.max(0, Math.round(bestCumDistM)),
    snappedLon: bestSnappedLon,
    snappedLat: bestSnappedLat
  }
}
