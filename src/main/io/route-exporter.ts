/**
 * @file src/main/io/route-exporter.ts
 * @description 骑行路书多格式导出模块。
 * 支持导出标准 GPX 1.1（含 `<wpt>` 路点提示）、Garmin FIT Course 二进制航线（含 `course_point` 分类提示）
 * 以及包含元数据与路点的 WGS-84 GeoJSON。
 */
import fs from 'fs'
import { Encoder, Profile } from '@garmin/fitsdk'
import { fastHaversineMeters } from '../../shared/geo'
import { CUE_TYPE_META } from '../../shared/opacity'
import type { Coord, CuePoint, RoutePlan } from '../../shared/types'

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

function flattenRouteCoords(plan: RoutePlan): Coord[] {
  const all: Coord[] = []
  for (const leg of plan.legs) {
    for (let i = 0; i < leg.coordinates.length; i++) {
      const c = leg.coordinates[i]
      if (all.length > 0) {
        const last = all[all.length - 1]
        if (last[0] === c[0] && last[1] === c[1]) continue
      }
      all.push(c)
    }
  }
  return all
}

/**
 * 生成包含 `<wpt>` 补给提示与 `<trkseg>` 高程轨迹点的标准 GPX 1.1 XML 字符串。
 */
export function buildRouteGpxXml(plan: RoutePlan): string {
  const coords = flattenRouteCoords(plan)
  if (coords.length < 2) {
    throw new Error('路线至少需要 2 个坐标点才能导出 GPX 路书')
  }
  for (const c of coords) assertValidCoordRange(c[0], c[1])
  const wpts = plan.cuePoints
    .map((cp) => {
      const wpName = cp.name.trim() || CUE_TYPE_META[cp.type]?.label || 'Waypt'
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

const CUE_TO_FIT_TYPE: Record<CuePoint['type'], string> = {
  generic: 'generic',
  summit: 'summit',
  water: 'water',
  food: 'food',
  lodging: 'campsite'
}

/**
 * 编码生成可直接导入码表的 Garmin FIT Course 二进制字节流（FILE_ID + COURSE + RECORD + COURSE_POINT）。
 */
export function buildRouteFitBytes(plan: RoutePlan): Uint8Array {
  const coords = flattenRouteCoords(plan)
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
  let totalAscentM = 0
  let totalDescentM = 0
  const assumedSpeedMps = 5.5 // ~20 km/h for course ETA timestamps

  for (let i = 0; i < coords.length; i++) {
    const c = coords[i]
    if (i > 0) {
      const prev = coords[i - 1]
      cumDistM += fastHaversineMeters(prev[0], prev[1], c[0], c[1])
      const eleCurr = typeof c[2] === 'number' ? c[2] : 0
      const elePrev = typeof prev[2] === 'number' ? prev[2] : eleCurr
      const dEle = eleCurr - elePrev
      if (dEle > 1.5) totalAscentM += dEle
      else if (dEle < -1.5) totalDescentM += Math.abs(dEle)
    }

    const ptTime = new Date(startTime.getTime() + Math.round((cumDistM / assumedSpeedMps) * 1000))
    const eleVal = typeof c[2] === 'number' ? c[2] : 0

    encoder.writeMesg({
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: ptTime,
      positionLat: degToSemicircles(c[1]),
      positionLong: degToSemicircles(c[0]),
      altitude: eleVal,
      distance: cumDistM
    } as Parameters<Encoder['writeMesg']>[0])
  }

  for (const cp of plan.cuePoints) {
    assertValidCoordRange(cp.lon, cp.lat)
    const cpTime = new Date(startTime.getTime() + Math.round((cp.distanceM / assumedSpeedMps) * 1000))
    const cpName = cp.name.trim() || CUE_TYPE_META[cp.type]?.label || 'Waypt'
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

export function buildRouteGeoJson(plan: RoutePlan): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = plan.legs.map((leg, idx) => ({
    type: 'Feature',
    properties: {
      legIndex: idx,
      mode: leg.mode,
      distanceM: leg.distanceM,
      ascentM: leg.ascentM,
      descentM: leg.descentM
    },
    geometry: {
      type: 'LineString',
      coordinates: leg.coordinates
    }
  }))

  for (const cp of plan.cuePoints) {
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
  outputPath: string
): void {
  if (format === 'gpx') {
    fs.writeFileSync(outputPath, buildRouteGpxXml(plan), 'utf8')
  } else if (format === 'fit') {
    const bytes = buildRouteFitBytes(plan)
    fs.writeFileSync(outputPath, bytes)
  } else {
    fs.writeFileSync(outputPath, JSON.stringify(buildRouteGeoJson(plan), null, 2), 'utf8')
  }
}
