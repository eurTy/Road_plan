/**
 * @file src/main/io/route-exporter.ts
 * @description 骑行路书多格式导出模块。
 * 支持导出标准 GPX 1.1（含 `<wpt>` 路点提示）、Garmin FIT Course 二进制航线（含 `course_point` 分类提示）
 * 以及包含元数据与路点的 WGS-84 GeoJSON。
 */
import fs from 'fs'
import { Encoder, Profile } from '@garmin/fitsdk'
import {
  bearingRadians,
  computeDistanceAlongRouteMeters,
  computeElevationGain,
  detectSteepGradeRisks,
  fastHaversineMeters,
  navigationExportIssue,
  navigationExportReviewCrossings,
  unknownGradeEdges
} from '../../shared/geo'
import { CUE_TYPE_META } from '../../shared/opacity'
import { requiresEmergencyNavigationReview } from '../../shared/route-choices'
import { measureCompletedRoutes, projectOnCompletedRoute } from '../../shared/route-measurements'
import { ferryStatus } from '../../shared/route-ferry'
import type { Coord, CuePoint, RoutePlan } from '../../shared/types'

export type ExportNavCueType = CuePoint['type'] | 'left' | 'right'

export interface ExportNavCuePoint {
  id: string
  name: string
  type: ExportNavCueType
  lon: number
  lat: number
  distanceM: number
}

const DEG_TO_SEMICIRCLE = 2147483648 / 180

/**
 * 将十进制度经纬度转换为 Garmin FIT 协议所需的 32 位有符号半圆（semicircles）整数。
 */
export function degToSemicircles(deg: number): number {
  if (!Number.isFinite(deg)) {
    throw new Error(`非法经纬度坐标: ${String(deg)}`)
  }
  const clamped = Math.max(-180, Math.min(180, deg))
  return Math.round(clamped * DEG_TO_SEMICIRCLE)
}

export function truncateUtf8Bytes(str: string, maxBytes: number): string {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  let out = ''
  let bytes = 0
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out
}

function assertValidCoordRange(lon: number, lat: number): void {
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) {
    throw new Error(`坐标超出有效 WGS-84 范围: [${lon}, ${lat}]`)
  }
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

interface NavigationExportOptions {
  navigationReviewed?: boolean
}

function exportIssue(plan: RoutePlan, options?: NavigationExportOptions): string | undefined {
  const issue = navigationExportIssue(plan.legs)
  if (issue) return issue
  if (!options?.navigationReviewed) {
    if (navigationExportReviewCrossings(plan.legs).length) return '待核桥隧需先人工核验骑行通行条件，可使用 GeoJSON 保存草稿'
    if (requiresEmergencyNavigationReview(plan.legs)) return '在线应急路线需先人工核验骑行通行条件，可使用 GeoJSON 保存草稿'
  }
  return undefined
}

function flattenRouteCoords(plan: RoutePlan, options?: NavigationExportOptions): { coords: Coord[]; unknownGrades: Set<number> } {
  const issue = exportIssue(plan, options)
  if (issue) throw new Error(issue)
  const all: Coord[] = []
  const unknownGrades = new Set<number>()
  for (const leg of plan.legs) {
    const unknown = unknownGradeEdges(leg.parts)
    for (let i = 0; i < leg.coordinates.length; i++) {
      const c = leg.coordinates[i]
      if (all.length > 0) {
        const last = all[all.length - 1]
        if (last[0] === c[0] && last[1] === c[1]) continue
      }
      if (unknown?.has(i)) unknownGrades.add(all.length)
      all.push(c)
    }
  }
  return { coords: all, unknownGrades }
}

function sampleCoordAtDist(coords: Coord[], cumDist: number[], targetDist: number): [number, number] {
  if (coords.length === 0) return [0, 0]
  if (targetDist <= 0) return [coords[0][0], coords[0][1]]
  const lastIdx = coords.length - 1
  if (targetDist >= cumDist[lastIdx]) return [coords[lastIdx][0], coords[lastIdx][1]]
  for (let i = 1; i < coords.length; i++) {
    if (cumDist[i] >= targetDist) {
      const span = cumDist[i] - cumDist[i - 1]
      if (span <= 0) return [coords[i][0], coords[i][1]]
      const t = (targetDist - cumDist[i - 1]) / span
      return [
        coords[i - 1][0] + t * (coords[i][0] - coords[i - 1][0]),
        coords[i - 1][1] + t * (coords[i][1] - coords[i - 1][1])
      ]
    }
  }
  return [coords[lastIdx][0], coords[lastIdx][1]]
}

/**
 * Automatically generates Turn-by-Turn (`left`/`right`) and ClimbPro (`summit`) cue points
 * from route geometry & elevation, deduplicated against user manual `plan.cuePoints`.
 */
export function generateAutoNavigationCuePoints(plan: RoutePlan, options?: NavigationExportOptions): ExportNavCuePoint[] {
  if (exportIssue(plan, options)) return []
  const { coords, unknownGrades } = flattenRouteCoords(plan, options)
  if (coords.length < 3) return []

  const cumDist: number[] = new Array(coords.length).fill(0)
  for (let i = 1; i < coords.length; i++) {
    cumDist[i] =
      cumDist[i - 1] + fastHaversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1])
  }
  const totalLen = cumDist[cumDist.length - 1]
  if (totalLen < 80) return []

  const candidates: ExportNavCuePoint[] = []

  // 1. Turn-by-Turn detection using 25m pre/post chord bearings
  let lastTurnDistM = -Infinity
  for (let i = 1; i < coords.length - 1; i++) {
    const d = cumDist[i]
    if (d < 35 || totalLen - d < 35) continue
    if (d - lastTurnDistM < 180) continue

    const backPt = sampleCoordAtDist(coords, cumDist, Math.max(0, d - 25))
    const aheadPt = sampleCoordAtDist(coords, cumDist, Math.min(totalLen, d + 25))
    const bIn = bearingRadians(backPt[0], backPt[1], coords[i][0], coords[i][1])
    const bOut = bearingRadians(coords[i][0], coords[i][1], aheadPt[0], aheadPt[1])
    let deltaDeg = ((bOut - bIn) * 180) / Math.PI
    while (deltaDeg <= -180) deltaDeg += 360
    while (deltaDeg > 180) deltaDeg -= 360

    if (Math.abs(deltaDeg) >= 48 && Math.abs(deltaDeg) <= 165) {
      const turnType: 'left' | 'right' = deltaDeg > 0 ? 'right' : 'left'
      candidates.push({
        id: `auto_turn_${i}`,
        name: turnType === 'right' ? '右转' : '左转',
        type: turnType,
        lon: coords[i][0],
        lat: coords[i][1],
        distanceM: Math.round(d)
      })
      lastTurnDistM = d
    }
  }

  // 2. ClimbPro summit detection on sustained uphill segments
  const steepRisks = detectSteepGradeRisks(coords, unknownGrades)
  for (let rIdx = 0; rIdx < steepRisks.length; rIdx++) {
    const r = steepRisks[rIdx]
    if (r.label.includes('下坡') || r.coordinates.length < 2) continue
    const startEle = typeof r.coordinates[0][2] === 'number' ? r.coordinates[0][2]! : 0
    let peakCoord = r.coordinates[r.coordinates.length - 1]
    let peakEle = typeof peakCoord[2] === 'number' ? peakCoord[2]! : startEle
    for (const pt of r.coordinates) {
      if (typeof pt[2] === 'number' && pt[2] > peakEle) {
        peakEle = pt[2]
        peakCoord = pt
      }
    }
    const gain = peakEle - startEle
    if (gain >= 25 || (typeof r.maxGradePct === 'number' && r.maxGradePct >= 7 && gain >= 20)) {
      const snapped = computeDistanceAlongRouteMeters(plan.legs, peakCoord[0], peakCoord[1])
      candidates.push({
        id: `auto_summit_${rIdx}`,
        name: `坡顶 +${Math.round(gain)}m`,
        type: 'summit',
        lon: peakCoord[0],
        lat: peakCoord[1],
        distanceM: Math.round(snapped.distanceM)
      })
    }
  }

  // Deduplicate against manual cues (within 100m) and among auto cues of the same type
  const kept: ExportNavCuePoint[] = []
  for (const cand of candidates.sort((a, b) => a.distanceM - b.distanceM)) {
    const nearManual = plan.cuePoints.some((m) => Math.abs(m.distanceM - cand.distanceM) < 100)
    if (nearManual) continue
    const nearSameAuto = kept.some(
      (k) => k.type === cand.type && Math.abs(k.distanceM - cand.distanceM) < 100
    )
    if (nearSameAuto) continue
    kept.push(cand)
    if (kept.length >= 80) break
  }

  return kept
}

function getAllExportCuePoints(plan: RoutePlan, options?: NavigationExportOptions): ExportNavCuePoint[] {
  const manual: ExportNavCuePoint[] = plan.cuePoints.map((c) => ({ ...c }))
  const autoCues = generateAutoNavigationCuePoints(plan, options)
  return [...manual, ...autoCues].sort((a, b) => a.distanceM - b.distanceM)
}

/**
 * 生成包含 `<wpt>` 补给/转向/坡顶提示与 `<trkseg>` 高程轨迹点的标准 GPX 1.1 XML 字符串。
 */
export function buildRouteGpxXml(plan: RoutePlan, options?: NavigationExportOptions): string {
  const { coords } = flattenRouteCoords(plan, options)
  if (coords.length < 2) {
    throw new Error('路线至少需要 2 个坐标点才能导出 GPX 路书')
  }
  for (const c of coords) assertValidCoordRange(c[0], c[1])
  const allCues = getAllExportCuePoints(plan, options)
  const wpts = allCues
    .map((cp) => {
      const fallbackLabel =
        cp.type === 'left'
          ? '左转'
          : cp.type === 'right'
            ? '右转'
            : CUE_TYPE_META[cp.type]?.label || 'Waypt'
      const wpName = cp.name.trim() || fallbackLabel
      return `  <wpt lat="${cp.lat.toFixed(7)}" lon="${cp.lon.toFixed(7)}">\n    <name>${escapeXml(wpName)}</name>\n    <type>${escapeXml(cp.type)}</type>\n  </wpt>`
    })
    .join('\n')

  const trkpts = coords
    .map((c) => {
      const eleTag = typeof c[2] === 'number' ? `<ele>${c[2].toFixed(1)}</ele>` : ''
      return `      <trkpt lat="${c[1].toFixed(7)}" lon="${c[0].toFixed(7)}">${eleTag}</trkpt>`
    })
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="RoadPlan Studio" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${escapeXml(plan.name)}</name>
    <time>${new Date().toISOString()}</time>
  </metadata>
${wpts ? wpts + '\n' : ''}  <trk>
    <name>${escapeXml(plan.name)}</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>
`
}

const CUE_TO_FIT_TYPE: Record<ExportNavCueType, string> = {
  generic: 'generic',
  summit: 'summit',
  water: 'water',
  food: 'food',
  lodging: 'campsite',
  left: 'left',
  right: 'right'
}

/**
 * 编码生成可直接导入码表的 Garmin FIT Course 二进制字节流（FILE_ID + COURSE + RECORD + COURSE_POINT）。
 */
export function buildRouteFitBytes(plan: RoutePlan, options?: NavigationExportOptions): Uint8Array {
  const { coords, unknownGrades } = flattenRouteCoords(plan, options)
  if (coords.length < 2) {
    throw new Error('路线至少需要 2 个坐标点才能导出 FIT 路书')
  }

  for (const c of coords) assertValidCoordRange(c[0], c[1])

  const encoder = new Encoder()
  const startTime = new Date()

  encoder.writeMesg({
    mesgNum: Profile.MesgNum.FILE_ID,
    type: 'course',
    manufacturer: 'development',
    product: 1001,
    serialNumber: 1,
    timeCreated: startTime
  } as Parameters<Encoder['writeMesg']>[0])

  encoder.writeMesg({
    mesgNum: Profile.MesgNum.COURSE,
    sport: 'cycling',
    name: truncateUtf8Bytes(plan.name || 'RoadPlan Route', 31)
  } as Parameters<Encoder['writeMesg']>[0])

  let cumDistM = 0
  const { ascentM: totalAscentM, descentM: totalDescentM } = computeElevationGain(coords, 0, coords.length - 1, unknownGrades)
  const assumedSpeedMps = 5.5 // ~20 km/h for course ETA timestamps

  for (let i = 0; i < coords.length; i++) {
    const c = coords[i]
    if (i > 0) {
      const prev = coords[i - 1]
      cumDistM += fastHaversineMeters(prev[0], prev[1], c[0], c[1])
    }

    const ptTime = new Date(startTime.getTime() + Math.round((cumDistM / assumedSpeedMps) * 1000))
    encoder.writeMesg({
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: ptTime,
      positionLat: degToSemicircles(c[1]),
      positionLong: degToSemicircles(c[0]),
      ...(Number.isFinite(c[2]) ? { altitude: c[2] } : {}),
      distance: cumDistM
    } as Parameters<Encoder['writeMesg']>[0])
  }

  const allCues = getAllExportCuePoints(plan, options)
  for (const cp of allCues) {
    assertValidCoordRange(cp.lon, cp.lat)
    const cpTime = new Date(startTime.getTime() + Math.round((cp.distanceM / assumedSpeedMps) * 1000))
    const fallbackLabel =
      cp.type === 'left'
        ? '左转'
        : cp.type === 'right'
          ? '右转'
          : CUE_TYPE_META[cp.type]?.label || 'Waypt'
    const cpName = cp.name.trim() || fallbackLabel
    encoder.writeMesg({
      mesgNum: Profile.MesgNum.COURSE_POINT,
      timestamp: cpTime,
      positionLat: degToSemicircles(cp.lat),
      positionLong: degToSemicircles(cp.lon),
      distance: cp.distanceM,
      name: truncateUtf8Bytes(cpName, 15),
      type: CUE_TO_FIT_TYPE[cp.type] ?? 'generic'
    } as Parameters<Encoder['writeMesg']>[0])
  }

  const endTime = new Date(startTime.getTime() + Math.round((cumDistM / assumedSpeedMps) * 1000))
  encoder.writeMesg({
    mesgNum: Profile.MesgNum.LAP,
    timestamp: endTime,
    startTime,
    totalElapsedTime: Math.max(1, Math.round(cumDistM / assumedSpeedMps)),
    totalTimerTime: Math.max(1, Math.round(cumDistM / assumedSpeedMps)),
    totalDistance: cumDistM,
    totalAscent: Math.round(totalAscentM),
    totalDescent: Math.round(totalDescentM)
  } as Parameters<Encoder['writeMesg']>[0])

  return encoder.close()
}

export function buildRouteGeoJson(plan: RoutePlan): GeoJSON.FeatureCollection<GeoJSON.Geometry | null> {
  const measurements = measureCompletedRoutes(plan.legs)
  const draftIssue = exportIssue(plan)
  const features: GeoJSON.Feature<GeoJSON.Geometry | null>[] = plan.legs.map((leg, idx) => ({
    type: 'Feature',
    properties: {
      legIndex: idx,
      mode: leg.mode,
      distanceM: measurements.legs[idx].distanceM,
      ascentM: measurements.legs[idx].ascentM,
      descentM: measurements.legs[idx].descentM,
      limitExceededM: leg.limitExceededM,
      waypoints: leg.limitExceededM && !leg.coordinates.length
        ? [plan.waypoints[leg.fromIndex], plan.waypoints[leg.toIndex]].filter(Boolean).map(({ lon, lat }) => [lon, lat])
        : undefined,
      pending: !!leg.isPending,
      directFallback: !!leg.isDirectFallback,
      auditIncomplete: !!leg.auditIncomplete,
      draftOnly: draftIssue ? true : undefined,
      navigationWarning: draftIssue,
      parts: leg.parts,
      ferryStatus: ferryStatus(leg),
      risks: leg.risks,
      warning: leg.warning
    },
    geometry: leg.coordinates.length >= 2 ? {
      type: 'LineString',
      coordinates: leg.coordinates
    } : null
  }))

  // The draft keeps its control geometry for recovery. Do not generate turns
  // or claim mileage on an uncomputed connection.
  const cues = draftIssue ? plan.cuePoints.map((cp) => ({
    ...cp, distanceM: projectOnCompletedRoute(plan.legs, cp.lon, cp.lat)?.distanceM ?? 0
  })) : getAllExportCuePoints(plan)
  for (const cp of cues) {
    features.push({
      type: 'Feature',
      properties: {
        name: cp.name,
        cueType: cp.type,
        distanceM: cp.distanceM
      },
      geometry: {
        type: 'Point',
        coordinates: [cp.lon, cp.lat]
      }
    })
  }

  return {
    type: 'FeatureCollection',
    features
  }
}

export function exportRouteToFile(
  plan: RoutePlan,
  format: 'gpx' | 'fit' | 'geojson',
  outputPath: string,
  options?: NavigationExportOptions
): void {
  if (format === 'gpx') {
    fs.writeFileSync(outputPath, buildRouteGpxXml(plan, options), 'utf8')
  } else if (format === 'fit') {
    const bytes = buildRouteFitBytes(plan, options)
    fs.writeFileSync(outputPath, bytes)
  } else {
    fs.writeFileSync(outputPath, JSON.stringify(buildRouteGeoJson(plan), null, 2), 'utf8')
  }
}
