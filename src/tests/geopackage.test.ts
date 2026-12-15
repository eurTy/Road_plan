import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { sha256Buffer, decodeGpkgGeometry, encodeGpkgGeometry, GeoPackageStore } from '../main/db/geopackage'
import { passesToOpacity } from '../shared/opacity'

const tmpDirs: string[] = []
function makeTmpGpkg(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-gpkg-'))
  tmpDirs.push(dir)
  return path.join(dir, 'footprints.gpkg')
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe('OGC GeoPackage Engine & 7-Table Ledger', () => {
  it('encodes OGC GeoPackage Binary header ("GP", v0, LE, SRID 4326) and decodes cleanly', () => {
    const coords: [number, number][] = [
      [116.397, 39.908],
      [116.405, 39.912],
      [116.415, 39.915]
    ]
    const blob = encodeGpkgGeometry(coords)
    expect(blob[0]).toBe(0x47) // 'G'
    expect(blob[1]).toBe(0x50) // 'P'
    expect(blob[2]).toBe(0x00) // version 0
    expect(blob[3]).toBe(0x01) // little endian, no envelope
    const srid = Buffer.from(blob).readInt32LE(4)
    expect(srid).toBe(4326)

    const decoded = decodeGpkgGeometry(blob)
    expect(decoded.length).toBe(3)
    expect(decoded[0][0]).toBeCloseTo(116.397, 6)
    expect(decoded[2][1]).toBeCloseTo(39.915, 6)
  })

  it('deduplicates pass counts within same journey/record while accumulating genuine revisits', async () => {
    const gpkgPath = makeTmpGpkg()
    const store = new GeoPackageStore()
    await store.openOrCreate(gpkgPath)

    const now = new Date().toISOString()
    store.upsertSegment({
      segmentId: 'seg_1',
      coordinates: [
        [116.39, 39.9],
        [116.4, 39.9]
      ],
      kind: 'cycling',
      roadRole: 'frontage',
      direction: 'forward',
      layerLevel: 0,
      status: 'draft',
      passes: 0,
      lengthM: 850,
      osmWayIds: [],
      journeyId: 'j_trip1',
      recordId: 'r_fit1',
      notes: '',
      createdAt: now,
      updatedAt: now
    })

    // Draft should have 0 passes
    expect(store.listSegments()[0].passes).toBe(0)

    // Accept -> 1 pass
    store.acceptSegments(['seg_1'])
    expect(store.listSegments()[0].passes).toBe(1)

    // Duplicate export or relay split within same journey j_trip1 should STILL count as 1 pass
    store.insertVisit({
      visitId: 'vis_dup_export',
      segmentId: 'seg_1',
      journeyId: 'j_trip1',
      recordId: 'r_gpx1',
      visitedAt: now,
      direction: 'forward'
    })
    store.recomputePasses()
    expect(store.listSegments()[0].passes).toBe(1)
    expect(passesToOpacity(1)).toBe(0.625)

    // Genuine second independent journey j_trip2 -> 2 passes (75%)
    store.insertVisit({
      visitId: 'vis_trip2',
      segmentId: 'seg_1',
      journeyId: 'j_trip2',
      recordId: 'r_fit2',
      visitedAt: now,
      direction: 'backward'
    })
    store.recomputePasses()
    expect(store.listSegments()[0].passes).toBe(2)
    expect(passesToOpacity(2)).toBe(0.75)

    // Third independent journey -> 3 passes (87.5%)
    store.insertVisit({
      visitId: 'vis_trip3',
      segmentId: 'seg_1',
      journeyId: 'j_trip3',
      recordId: 'r_fit3',
      visitedAt: now,
      direction: 'forward'
    })
    store.recomputePasses()
    expect(store.listSegments()[0].passes).toBe(3)
    expect(passesToOpacity(3)).toBe(0.875)
    expect(passesToOpacity(10)).toBe(0.875)
  })

  it('creates SHA-256 verified snapshot and rolls back without resurrecting newer withdrawals', async () => {
    const gpkgPath = makeTmpGpkg()
    const store = new GeoPackageStore()
    await store.openOrCreate(gpkgPath)

    const now = new Date().toISOString()
    store.upsertSegment({
      segmentId: 'seg_keep',
      coordinates: [
        [116.3, 39.9],
        [116.31, 39.9]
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
    store.acceptSegments(['seg_keep'])
    const snap = await store.createSnapshot('v1')
    expect(snap.acceptedSegmentsCount).toBe(1)

    // Withdraw seg_keep AFTER snapshot v1
    store.withdrawSegment('seg_keep', '误采纳主路')
    await store.save()
    expect(store.listSegments()[0].status).toBe('withdrawn')

    // D3: Directly accepting a withdrawn segment must throw
    expect(() => store.acceptSegments(['seg_keep'])).toThrow(/锁定/)
    // D4: Editing geometry of a withdrawn segment must throw
    expect(() =>
      store.updateSegmentGeometry('seg_keep', [
        [116.3, 39.9],
        [116.32, 39.9]
      ])
    ).toThrow(/锁定/)

    // Rollback to v1 must NOT resurrect seg_keep because withdrawal decision is preserved,
    // and D24 creates a pre-rollback safety snapshot automatically
    await store.rollbackToSnapshot(snap.releaseId)
    expect(store.listSegments()[0].status).toBe('withdrawn')
    const snapsDir = path.join(path.dirname(gpkgPath), 'snapshots')
    expect(fs.readdirSync(snapsDir).length).toBeGreaterThanOrEqual(2)
  })
})

it('serializes large writes, closes before switching projects and reopens the exact snapshot', async () => {
  const store = new GeoPackageStore()
  const first = makeTmpGpkg(), second = makeTmpGpkg()
  await store.openOrCreate(first)
  const sql = (store as unknown as { db: { run(query: string): void } }).db
  sql.run('CREATE TABLE payload (data BLOB); INSERT INTO payload VALUES (zeroblob(4300000));')
  const [, hash] = await Promise.all([store.save(), store.save(), store.openOrCreate(second)])
  expect(fs.statSync(first).size).toBeGreaterThan(4300000)
  expect(hash).toBe(sha256Buffer(fs.readFileSync(first)))
  expect(store.getLastSha256()).toBe(sha256Buffer(fs.readFileSync(second)))
  expect(fs.readdirSync(path.dirname(first))).toEqual(['footprints.gpkg'])
  await store.openOrCreate(first)
  expect(store.getLastSha256()).toBe(hash)
})
