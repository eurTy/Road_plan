import fs from 'fs'
import { createRequire } from 'module'
import os from 'os'
import path from 'path'
import initSqlJs from 'sql.js'
import { afterEach, describe, expect, it } from 'vitest'
import { GeoPackageStore } from '../main/db/geopackage'
import { exportSanitizedFootprints } from '../main/io/footprint-exporter'
import { clipLineByPrivacyZones } from '../main/io/privacy-clip'
import { computeGeometryHash } from '../shared/geo'
import type { PrivacyZone } from '../shared/types'

const require = createRequire(import.meta.url)

const tmpDirs: string[] = []
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-priv-'))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe('Privacy Clipping & Strict Sanitized Export Whitelist', () => {
  it('clips a straight 2-vertex line passing THROUGH a privacy zone without interior vertices', () => {
    const zone: PrivacyZone = {
      zoneId: 'pz_1',
      name: 'Home',
      shapeType: 'circle',
      coordinates: [[116.4, 39.9]],
      radiusM: 500,
      exitGates: [],
      enabled: true,
      createdAt: new Date().toISOString()
    }

    // Long east-west line crossing straight across [116.4, 39.9] with only 2 endpoints
    const pieces = clipLineByPrivacyZones(
      [
        [116.38, 39.9],
        [116.42, 39.9]
      ],
      [zone]
    )

    // Should split into 2 exterior pieces (west of zone & east of zone), leaving a clean gap inside
    expect(pieces.length).toBe(2)
  })

  it('enforces strict { kind, passes } whitelist & 2D coords in footprints.geojson and excludes draft/hold/withdrawn', async () => {
    const dir = makeTmpDir()
    const gpkgPath = path.join(dir, 'footprints.gpkg')
    const outDir = path.join(dir, 'export')

    const store = new GeoPackageStore()
    await store.openOrCreate(gpkgPath)

    const now = new Date().toISOString()
    store.upsertSegment({
      segmentId: 'seg_acc',
      coordinates: [
        [116.38, 39.9, 55], // includes Z elevation which MUST be stripped in footprints.geojson
        [116.42, 39.9, 60]
      ],
      kind: 'cycling',
      roadRole: 'frontage',
      direction: 'forward',
      layerLevel: 0,
      status: 'draft',
      passes: 0,
      lengthM: 3400,
      osmWayIds: ['way/12345'],
      journeyId: null,
      recordId: null,
      notes: 'SECRET_HOME_NOTE',
      createdAt: now,
      updatedAt: now
    })
    store.acceptSegments(['seg_acc'])

    store.upsertSegment({
      segmentId: 'seg_draft_only',
      coordinates: [
        [116.5, 39.95],
        [116.51, 39.95]
      ],
      kind: 'cycling',
      roadRole: 'frontage',
      direction: 'forward',
      layerLevel: 0,
      status: 'draft',
      passes: 0,
      lengthM: 850,
      osmWayIds: [],
      journeyId: null,
      recordId: null,
      notes: '',
      createdAt: now,
      updatedAt: now
    })

    store.savePrivacyZone({
      zoneId: 'pz_home',
      name: 'My Secret Home',
      shapeType: 'circle',
      coordinates: [[116.4, 39.9]],
      radiusM: 400,
      exitGates: [],
      enabled: true,
      createdAt: now
    })

    const summary = await exportSanitizedFootprints(store, outDir)
    expect(summary.acceptedSegmentsCount).toBe(1)
    expect(summary.clippedSegmentsCount).toBe(1)

    const geojson = JSON.parse(fs.readFileSync(summary.geojsonPath, 'utf8')) as GeoJSON.FeatureCollection
    expect(geojson.features.length).toBe(2) // split into 2 exterior pieces
    for (const feat of geojson.features) {
      expect(Object.keys(feat.properties ?? {}).sort()).toEqual(['kind', 'passes'])
      expect(feat.properties?.kind).toBe('cycling')
      expect(feat.properties?.passes).toBe(1)
      if (feat.geometry.type === 'LineString') {
        for (const c of feat.geometry.coordinates) {
          expect(c.length).toBe(2) // strictly 2D [lon, lat]
        }
      }
    }

    // Verify withdrawal regression lock
    const hash = computeGeometryHash(
      [
        [116.5, 39.95],
        [116.51, 39.95]
      ],
      'cycling'
    )
    store.withdrawSegment('seg_draft_only', '不走该段')
    expect(store.isGeometryWithdrawn(hash)).toBe(true)

    // Verify sanitized GeoPackage contains zero private records/zones and both clipped exterior pieces
    const sqlDistDir = path.dirname(require.resolve('sql.js'))
    const SQL = await initSqlJs({
      locateFile: (file: string) => path.join(sqlDistDir, file)
    })
    const exportedBytes = fs.readFileSync(summary.sanitizedGpkgPath)
    const exportedDb = new SQL.Database(exportedBytes)
    try {
      for (const tbl of ['privacy_zones', 'records', 'visits', 'journeys', 'decisions', 'releases', 'sources']) {
        const stmt = exportedDb.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`)
        expect(stmt.step()).toBe(true)
        expect(stmt.getAsObject().cnt).toBe(0)
        stmt.free()
      }
      const segStmt = exportedDb.prepare(
        'SELECT status, notes, record_id, journey_id FROM footprint_segments'
      )
      const segRows: Record<string, unknown>[] = []
      while (segStmt.step()) {
        segRows.push(segStmt.getAsObject())
      }
      segStmt.free()
      expect(segRows.length).toBe(2)
      for (const row of segRows) {
        expect(row.status).toBe('accepted')
        expect(row.notes).toBe('')
        expect(row.record_id).toBeNull()
        expect(row.journey_id).toBeNull()
      }
    } finally {
      exportedDb.close()
    }

    // Polygon privacy zone with < 3 vertices must be rejected
    expect(() =>
      store.savePrivacyZone({
        zoneId: 'pz_bad_poly',
        name: '无效多边形',
        shapeType: 'polygon',
        coordinates: [
          [116.39, 39.89],
          [116.41, 39.91]
        ],
        radiusM: 0,
        exitGates: [],
        enabled: true,
        createdAt: new Date().toISOString()
      })
    ).toThrow(/至少需要 3 个有效顶点/)
  })
})
