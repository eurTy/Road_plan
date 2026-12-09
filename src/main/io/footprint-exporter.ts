/**
 * @file src/main/io/footprint-exporter.ts
 * @description 足迹脱敏与审计交付包导出模块。
 * 按全部已启用隐私禁区（圆形/多边形）对正式采纳线段执行整段几何裁切，输出：
 * - `footprints.geojson`（纯 2D WGS-84 坐标与白名单 `{ kind, passes }` 属性）
 * - `footprints-sanitized.gpkg`（清空私有台账与原始本地路径的脱敏 GeoPackage）
 * - `audit-report.md`（统计摘要与 SHA-256 校验报告）
 */
import fs from 'fs'
import path from 'path'
import initSqlJs from 'sql.js'
import { createRequire } from 'module'
import { computeGeodesicLengthMeters } from '../../shared/geo'
import type { AuditReportSummary } from '../../shared/types'
import { encodeGpkgGeometry, type GeoPackageStore, sha256Buffer } from '../db/geopackage'
import { clipLineByPrivacyZones } from './privacy-clip'

const require = createRequire(import.meta.url)

/**
 * Exports sanitized deliverables complying with Document Section 7 & 11:
 * 1) footprints.geojson: strictly 2D [lon, lat], strictly { kind, passes } properties ONLY.
 * 2) footprints-sanitized.gpkg: privacy_zones & raw local file paths stripped, accepted segments clipped.
 * 3) audit-report.md: full counts, SHA-256 verification, and open items.
 */
export async function exportSanitizedFootprints(
  store: GeoPackageStore,
  outputDir: string
): Promise<AuditReportSummary> {
  fs.mkdirSync(outputDir, { recursive: true })
  const gpkgSha256 = await store.save()

  const allSegments = store.listSegments()
  const accepted = allSegments.filter((s) => s.status === 'accepted')
  const drafts = allSegments.filter((s) => s.status === 'draft')
  const holds = allSegments.filter((s) => s.status === 'hold')
  const withdrawn = allSegments.filter((s) => s.status === 'withdrawn')
  const privacyZones = store.listPrivacyZones()
  const records = store.listRecords()
  const visits = store.listVisits()

  const geojsonFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = []
  let clippedSegmentsCount = 0
  let verifiedLengthM = 0

  for (const seg of accepted) {
    const clippedPieces = clipLineByPrivacyZones(seg.coordinates, privacyZones)
    const wasClipped =
      clippedPieces.length !== 1 ||
      clippedPieces[0].length !== seg.coordinates.length ||
      clippedPieces[0][0][0] !== seg.coordinates[0][0] ||
      clippedPieces[0][0][1] !== seg.coordinates[0][1]
    if (wasClipped) {
      clippedSegmentsCount++
    }
    for (const piece of clippedPieces) {
      verifiedLengthM += computeGeodesicLengthMeters(piece)
      // Strict whitelist: ONLY { kind, passes } and strictly 2D [lon, lat]
      geojsonFeatures.push({
        type: 'Feature',
        properties: {
          kind: seg.kind,
          passes: seg.passes
        },
        geometry: {
          type: 'LineString',
          coordinates: piece.map((c) => [c[0], c[1]])
        }
      })
    }
  }

  const geojson: GeoJSON.FeatureCollection = {
    type: 'FeatureCollection',
    features: geojsonFeatures
  }
  const geojsonPath = path.join(outputDir, 'footprints.geojson')
  const geojsonStr = JSON.stringify(geojson, null, 2)
  fs.writeFileSync(geojsonPath, geojsonStr, 'utf8')
  const geojsonSha256 = sha256Buffer(geojsonStr)

  // Build sanitized .gpkg copy: strictly clear ALL private tables (R2/D21) and preserve ALL clipped pieces (D22)
  const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm')
  const SQL = await initSqlJs({ locateFile: () => wasmPath })
  const sanitizedDb = new SQL.Database(store.exportBytes())

  sanitizedDb.run('DELETE FROM privacy_zones;')
  sanitizedDb.run('DELETE FROM records;')
  sanitizedDb.run('DELETE FROM visits;')
  sanitizedDb.run('DELETE FROM journeys;')
  sanitizedDb.run('DELETE FROM decisions;')
  sanitizedDb.run('DELETE FROM releases;')
  sanitizedDb.run('DELETE FROM sources;')
  sanitizedDb.run('DELETE FROM footprint_segments;')

  const nowIso = new Date().toISOString()
  let pubIdx = 0
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  for (const seg of accepted) {
    const clippedPieces = clipLineByPrivacyZones(seg.coordinates, privacyZones)
    for (const piece of clippedPieces) {
      if (piece.length < 2) continue
      pubIdx += 1
      for (const [lon, lat] of piece) {
        if (lon < minX) minX = lon
        if (lat < minY) minY = lat
        if (lon > maxX) maxX = lon
        if (lat > maxY) maxY = lat
      }
      const blob = encodeGpkgGeometry(piece)
      const pieceLen = Math.round(computeGeodesicLengthMeters(piece))
      sanitizedDb.run(
        `INSERT INTO footprint_segments (segment_id, geom, kind, road_role, direction, layer_level, status, passes, length_m, osm_way_ids, journey_id, record_id, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'accepted', ?, ?, '[]', NULL, NULL, '', ?, ?)`,
        [
          `seg_pub_${pubIdx}`,
          blob,
          seg.kind,
          seg.roadRole,
          seg.direction,
          seg.layerLevel,
          seg.passes,
          pieceLen,
          nowIso,
          nowIso
        ]
      )
    }
  }

  if (Number.isFinite(minX)) {
    sanitizedDb.run(
      `UPDATE gpkg_contents SET min_x = ?, min_y = ?, max_x = ?, max_y = ?, last_change = ? WHERE table_name = 'footprint_segments'`,
      [minX, minY, maxX, maxY, nowIso]
    )
  } else {
    sanitizedDb.run(
      `UPDATE gpkg_contents SET min_x = NULL, min_y = NULL, max_x = NULL, max_y = NULL, last_change = ? WHERE table_name = 'footprint_segments'`,
      [nowIso]
    )
  }

  const sanitizedBytes = sanitizedDb.export()
  sanitizedDb.close()
  const sanitizedGpkgPath = path.join(outputDir, 'footprints-sanitized.gpkg')
  fs.writeFileSync(sanitizedGpkgPath, sanitizedBytes)
  const sanitizedGpkgSha256 = sha256Buffer(sanitizedBytes)

  const reportPath = path.join(outputDir, 'audit-report.md')
  const reportMd = `# RoadPlan Studio · 足迹重建与脱敏交付报告

- 生成时间：${new Date().toISOString()}
- 私有主档：\`${store.getFilePath()}\`
  - SHA-256：\`${gpkgSha256}\`
- 脱敏展示层：\`${geojsonPath}\`
  - SHA-256：\`${geojsonSha256}\`
- 脱敏 GeoPackage：\`${sanitizedGpkgPath}\`
  - SHA-256：\`${sanitizedGpkgSha256}\`

## 统计口径（严格区分记录数、分段数、独立通过次数与核验里程）

| 指标 | 数值 | 说明 |
| --- | ---: | --- |
| 原始活动记录数 (\`records\`) | ${records.length} | 已去重登记的设备/来源记录 |
| 已采纳正式线段 (\`accepted\`) | ${accepted.length} | 计入足迹底图与里程 |
| 独立通过事件 (\`visits\`) | ${visits.length} | 按行程/记录去重后的真实通过次数 |
| 核验里程（脱敏裁切后） | ${(verifiedLengthM / 1000).toFixed(2)} km | 基于 WGS-84 测地线计算 |
| 待核草线 (\`draft\`) | ${drafts.length} | 不计入正式里程与次数 |
| 待核实 (\`hold\`) | ${holds.length} | 存在多解或待补证据 |
| 已撤回 (\`withdrawn\`) | ${withdrawn.length} | 已锁定防复活回归 |
| 隐私区裁切影响段数 | ${clippedSegmentsCount} | 整段几何检测并干净留白 |

## 脱敏白名单核查

- \`footprints.geojson\` 仅包含 2D \`[lon, lat]\` 坐标，属性字段严格白名单为 \`kind\` 与 \`passes\`。
- \`footprints-sanitized.gpkg\` 已彻底清空 \`privacy_zones\`、\`records\`、\`visits\`、\`journeys\`、\`decisions\`、\`releases\` 与 \`sources\` 表，清空公开线段私有外键与备注，并完整保留全部隐私裁切区外片段。
`
  fs.writeFileSync(reportPath, reportMd, 'utf8')

  return {
    gpkgPath: store.getFilePath(),
    gpkgSha256,
    geojsonPath,
    geojsonSha256,
    sanitizedGpkgPath,
    sanitizedGpkgSha256,
    reportPath,
    recordsCount: records.length,
    acceptedSegmentsCount: accepted.length,
    draftSegmentsCount: drafts.length,
    holdSegmentsCount: holds.length,
    withdrawnSegmentsCount: withdrawn.length,
    independentVisitsCount: visits.length,
    verifiedLengthM: Math.round(verifiedLengthM),
    clippedSegmentsCount
  }
}
