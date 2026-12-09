/**
 * @file src/main/io/privacy-clip.ts
 * @description 主进程专用隐私禁区精确裁切引擎（依赖 `@turf/turf` 执行布尔线面交集与分段裁剪）。
 * 将 Turf 隔离在主进程中，避免将 ~500 KB Turf 打包进 Electron 渲染进程。
 */
import * as turf from '@turf/turf'
import type { Coord, PrivacyZone } from '../../shared/types'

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

  const polygons = zones
    .map(buildPrivacyPolygon)
    .filter((p): p is GeoJSON.Feature<GeoJSON.Polygon> => p !== null)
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
      const candidates = splitResult.features.length > 0 ? splitResult.features : [piece]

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
