/**
 * @file src/main/io/route-exporter.ts
 * @description 骑行路书多格式导出模块。
 * 支持导出标准 GPX 1.1（含 `<wpt>` 路点提示）、Garmin FIT Course 二进制航线（含 `course_point` 分类提示）
 * 以及包含元数据与路点的 WGS-84 GeoJSON。
 */
import fs from 'fs'
import path from 'node:path'
import { Encoder, Profile } from '@garmin/fitsdk'
import {
  bearingRadians,
  fastHaversineMeters,
  navigationExportIssue
} from '../../shared/geo'
import { syncCueDistances } from '../../shared/route-cues'
import { longitudeAt } from '../../shared/geodesic'
import { CUE_TYPE_META } from '../../shared/opacity'
import { measureCompletedRoutes, normalizeRouteElevations, projectOnCompletedRoute } from '../../shared/route-measurements'
import { ferryStatus } from '../../shared/route-ferry'
import { transferSections } from '../../shared/transfer-sections'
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

function prepareExport(plan: RoutePlan, mode: 'navigation' | 'draft') {
  const draftIssue = navigationExportIssue(plan.legs)
  if (draftIssue && mode === 'navigation') throw new Error(draftIssue)
  const legs = normalizeRouteElevations(plan.legs)
  const coords: Coord[] = []
  if (!draftIssue && !legs.some(leg => leg.mode === 'transfer')) {
    const joined = new Set(measureCompletedRoutes(legs).ranges.filter(r => r.joined).map(r => r.legIndex))
    for (const [index, leg] of legs.entries()) for (const [i, point] of leg.coordinates.entries()) {
      if (!i && joined.has(index)) continue
      const last = coords.at(-1)
      if (last && last[0] === point[0] && last[1] === point[1]) {
        if (!Number.isFinite(last[2]) && Number.isFinite(point[2])) coords[coords.length - 1] = point
      } else {
        coords.push(point)
      }
    }
  }
  const cuePoints = plan.cuePoints.filter(cp => !cp.detached)
  return { ...plan, legs, coords, draftIssue, cuePoints }
}

type PreparedExport = ReturnType<typeof prepareExport>

function forwardSampler(coords: Coord[], cumDist: number[]) {
  let i = 1
  return (target: number): [number, number] => {
    while (i < coords.length - 1 && cumDist[i] < target) i++
    const a = coords[i - 1], b = coords[i], span = cumDist[i] - cumDist[i - 1]
    const t = span > 0 ? (target - cumDist[i - 1]) / span : 1
    return [longitudeAt(a[0], b[0], t), a[1] + t * (b[1] - a[1])]
  }
}

/**
 * Automatically generates Turn-by-Turn (`left`/`right`) and ClimbPro (`summit`) cue points
 * from route geometry & elevation, deduplicated against user manual `plan.cuePoints`.
 */
export function generateAutoNavigationCuePoints(plan: RoutePlan): ExportNavCuePoint[] {
  if (navigationExportIssue(plan.legs)) return []
  let offset = 0
  return transferSections(plan).flatMap(section => {
    const cues = autoNavigationCues(prepareExport(section, 'draft'))
      .map(cue => ({ ...cue, distanceM: offset + cue.distanceM }))
    offset += section.totalDistanceM
    return cues
  })
}

function autoNavigationCues(plan: PreparedExport): ExportNavCuePoint[] {
  const { coords } = plan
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
  const behind = forwardSampler(coords, cumDist), ahead = forwardSampler(coords, cumDist)
  for (let i = 1; i < coords.length - 1; i++) {
    const d = cumDist[i]
    if (d < 35 || totalLen - d < 35) continue
    if (d - lastTurnDistM < 180) continue

    const backPt = behind(d - 25)
    const aheadPt = ahead(d + 25)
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
  const origins = new Map(measureCompletedRoutes(plan.legs).ranges.map(r => [r.legIndex, r.startM]))
  const steepRisks = plan.legs.flatMap((leg, index) => (leg.risks ?? []).filter(r => r.kind === 'steep')
    .map(r => ({ r, origin: origins.get(index) ?? 0 })))
  for (let rIdx = 0; rIdx < steepRisks.length; rIdx++) {
    const { r, origin } = steepRisks[rIdx]
    if (r.coordinates.length < 2 || (r.elevationChangeM === undefined ? r.label.includes('下坡') : r.elevationChangeM <= 0)) continue
    let peakCoord = r.coordinates[0]
    const startEle = peakCoord[2]
    if (startEle === undefined || !Number.isFinite(startEle)) continue
    let peakEle = startEle
    for (const pt of r.coordinates) {
      if (pt[2] !== undefined && Number.isFinite(pt[2]) && pt[2] > peakEle) {
        peakEle = pt[2]
        peakCoord = pt
      }
    }
    const gain = peakEle - startEle
    if (gain >= 25 || (typeof r.maxGradePct === 'number' && r.maxGradePct >= 7 && gain >= 20)) {
      const snapped = projectOnCompletedRoute(plan.legs, peakCoord[0], peakCoord[1], undefined,
        origin + (r.startOffsetM ?? 0) + r.distanceM)
      if (!snapped) continue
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
  const manual = plan.cuePoints.map(m => m.distanceM).sort((a, b) => a - b)
  let cursor = 0
  const last = new Map<ExportNavCueType, number>()
  for (const cand of candidates.sort((a, b) => a.distanceM - b.distanceM)) {
    while (cursor < manual.length && manual[cursor] <= cand.distanceM - 100) cursor++
    if (manual[cursor] < cand.distanceM + 100 || cand.distanceM - (last.get(cand.type) ?? -Infinity) < 100) continue
    kept.push(cand)
    last.set(cand.type, cand.distanceM)
  }
  if (kept.length <= 80) return kept
  // Reserve summits and spread remaining turns over the whole course, including the final approach.
  const summits = kept.filter(c => c.type === 'summit')
  const turns = kept.filter(c => c.type !== 'summit')
  const spread = (items: ExportNavCuePoint[], slots: number) => Array.from({ length: slots }, (_, i) =>
    items[slots === 1 ? items.length - 1 : Math.round(i * (items.length - 1) / (slots - 1))])
  const count = Math.min(summits.length, Math.max(40, 80 - turns.length))
  return [...spread(summits, count), ...spread(turns, 80 - count)].sort((a, b) => a.distanceM - b.distanceM)
}

function getAllExportCuePoints(plan: PreparedExport): ExportNavCuePoint[] {
  const manual: ExportNavCuePoint[] = plan.cuePoints.map((c) => ({ ...c }))
  const autoCues = autoNavigationCues(plan)
  return [...manual, ...autoCues].sort((a, b) => a.distanceM - b.distanceM)
}

/**
 * 生成包含 `<wpt>` 补给/转向/坡顶提示与 `<trkseg>` 高程轨迹点的标准 GPX 1.1 XML 字符串。
 */
export function buildRouteGpxXml(input: RoutePlan): string {
  const issue = navigationExportIssue(input.legs)
  if (issue) throw new Error(issue)
  const sections = transferSections(input).map(section => prepareExport(section, 'navigation'))
  const allCues = sections.flatMap(getAllExportCuePoints)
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

  const segments = sections.map(({ coords }) => {
    if (coords.length < 2) throw new Error('路线至少需要 2 个坐标点才能导出 GPX 路书')
    const trkpts = coords.map((c) => {
      assertValidCoordRange(c[0], c[1])
      const eleTag = Number.isFinite(c[2]) ? `<ele>${c[2]!.toFixed(1)}</ele>` : ''
      return `      <trkpt lat="${c[1].toFixed(7)}" lon="${c[0].toFixed(7)}">${eleTag}</trkpt>`
    }).join('\n')
    return `    <trkseg>\n${trkpts}\n    </trkseg>`
  })

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="RoadPlan Studio" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${escapeXml(input.name)}</name>
    <time>${new Date().toISOString()}</time>
  </metadata>
${wpts ? wpts + '\n' : ''}  <trk>
    <name>${escapeXml(input.name)}</name>
${segments.join('\n')}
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
export function buildRouteFitBytes(input: RoutePlan, startTime = new Date()): Uint8Array {
  const plan = prepareExport(input, 'navigation')
  if (plan.legs.some(leg => leg.mode === 'transfer')) throw new Error('含非骑行接续的路书需要分开导出 FIT 文件')
  const { coords } = plan
  if (coords.length < 2) {
    throw new Error('路线至少需要 2 个坐标点才能导出 FIT 路书')
  }

  for (const c of coords) assertValidCoordRange(c[0], c[1])

  const encoder = new Encoder()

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
  const { ascentM, descentM, profiles } = measureCompletedRoutes(plan.legs)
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

  const allCues = getAllExportCuePoints(plan)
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
    ...(ascentM || descentM || profiles.some(profile => profile.length > 1) ? { totalAscent: ascentM, totalDescent: descentM } : {})
  } as Parameters<Encoder['writeMesg']>[0])

  return encoder.close()
}

export function buildRouteGeoJson(input: RoutePlan): GeoJSON.FeatureCollection<GeoJSON.Geometry | null> {
  const plan = prepareExport(input, 'draft')
  const measurements = measureCompletedRoutes(plan.legs)
  const { draftIssue } = plan
  const features: GeoJSON.Feature<GeoJSON.Geometry | null>[] = plan.legs.map((leg, idx) => ({
    type: 'Feature',
    properties: {
      legIndex: idx,
      fromPlace: plan.waypoints[leg.fromIndex]?.place,
      toPlace: plan.waypoints[leg.toIndex]?.place,
      mode: leg.mode,
      distanceM: measurements.legs[idx].distanceM,
      ascentM: measurements.legs[idx].ascentM,
      descentM: measurements.legs[idx].descentM,
      limitExceededM: leg.limitExceededM,
      waypoints: leg.mode === 'transfer' || (leg.limitExceededM && !leg.coordinates.length)
        ? [plan.waypoints[leg.fromIndex], plan.waypoints[leg.toIndex]].filter(Boolean).map(({ lon, lat }) => [lon, lat])
        : undefined,
      pending: !!leg.isPending,
      directFallback: !!leg.isDirectFallback,
      auditIncomplete: !!leg.auditIncomplete,
      draftOnly: draftIssue ? true : undefined,
      navigationWarning: leg.mode === 'transfer' ? '非骑行接续，仅记录两端位置，导航按段导出' : draftIssue,
      parts: leg.parts,
      ferryStatus: ferryStatus(leg),
      risks: leg.risks,
      warning: leg.warning
    },
    geometry: leg.mode !== 'transfer' && leg.coordinates.length >= 2 ? {
      type: 'LineString',
      coordinates: leg.coordinates
    } : null
  }))

  // The draft keeps its control geometry for recovery. Do not generate turns
  // or claim mileage on an uncomputed connection.
  const cues = draftIssue ? syncCueDistances(plan.cuePoints, plan.legs) : plan.legs.some(l => l.mode === 'transfer')
    ? [...plan.cuePoints, ...generateAutoNavigationCuePoints(plan)].sort((a, b) => a.distanceM - b.distanceM)
    : getAllExportCuePoints(plan)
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

/** Encode every course first. Exclusive creation protects both existing files and simultaneous exports. */
function writeTransferCourses(plan: RoutePlan, outputPath: string): string[] {
  const issue = navigationExportIssue(plan.legs)
  if (issue) throw new Error(issue)
  const sections = transferSections(plan)
  // FIT FILE_ID timestamps have one-second precision. Each part needs a distinct identity on the device.
  const first = Date.now() - (sections.length - 1) * 1000
  const courses = sections.map((section, i) => buildRouteFitBytes(section, new Date(first + i * 1000)))
  const { dir, name } = path.parse(outputPath)
  for (let copy = 1; copy <= 1000; copy++) {
    const prefix = copy === 1 ? name : `${name} (${copy})`
    const files = courses.map((_, i) => {
      const suffix = courses.length === 1 ? '' : `-${String(i + 1).padStart(2, '0')}`
      return path.join(dir, `${prefix}${suffix}.fit`)
    })
    if (files.some(file => fs.existsSync(file))) continue
    const created: string[] = []
    try {
      for (const [index, file] of files.entries()) {
        const fd = fs.openSync(file, 'wx')
        created.push(file)
        try { fs.writeFileSync(fd, courses[index]) } finally { fs.closeSync(fd) }
      }
      return created
    } catch (error) {
      for (const file of created) fs.rmSync(file, { force: true })
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error('同名 FIT 路书过多，请更换导出名称')
}

export function exportRouteToFile(
  plan: RoutePlan,
  format: 'gpx' | 'fit' | 'geojson',
  outputPath: string
): string[] {
  if (format === 'gpx') {
    fs.writeFileSync(outputPath, buildRouteGpxXml(plan), 'utf8')
  } else if (format === 'fit') {
    if (plan.legs.some(leg => leg.mode === 'transfer')) return writeTransferCourses(plan, outputPath)
    const bytes = buildRouteFitBytes(plan)
    fs.writeFileSync(outputPath, bytes)
  } else {
    fs.writeFileSync(outputPath, JSON.stringify(buildRouteGeoJson(plan), null, 2), 'utf8')
  }
  return [outputPath]
}
