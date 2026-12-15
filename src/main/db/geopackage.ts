/**
 * @file src/main/db/geopackage.ts
 * @description 基于 `sql.js` (WASM SQLite) 与 `wkx` 的 OGC GeoPackage (.gpkg) 持久化引擎。
 * 核心职责：
 * - 严格按 OGC GeoPackage Binary 规范编解码 EPSG:4326 LineString 几何 BLOB
 * - 维护串行化临时文件 + 原子重命名写盘队列，防止并发保存损坏主档
 * - 统一管理草线采纳、挂起（hold）、撤回防复活锁（withdrawn geom_hash）、手动改线与快照回滚
 */
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import type { Database } from 'sql.js'
import wkx from 'wkx'
import { computeGeodesicLengthMeters, computeGeometryHash } from '../../shared/geo'
import type {
  ActivityRecord,
  Coord,
  Decision,
  EvidenceSource,
  FootprintSegment,
  Journey,
  PrivacyZone,
  ProjectStatePayload,
  ReleaseSnapshot,
  Visit
} from '../../shared/types'
import { GPKG_SCHEMA_SQL } from './migrations'
import { getSqlJs } from './sqlite'

/**
 * Encodes a 2D WGS-84 LineString into OGC GeoPackage Binary format:
 * Header (8 bytes): "GP" (0x47,0x50), version 0x00, flags 0x01 (little-endian, no envelope), srs_id 4326 (LE int32)
 * followed immediately by standard WKB.
 */
export function encodeGpkgGeometry(coords: Coord[]): Uint8Array {
  const coords2d = coords.map((c) => [c[0], c[1]])
  const geom = wkx.Geometry.parseGeoJSON({
    type: 'LineString',
    coordinates: coords2d
  })
  const wkb = geom.toWkb()
  const header = Buffer.alloc(8)
  header[0] = 0x47 // 'G'
  header[1] = 0x50 // 'P'
  header[2] = 0x00 // version 0
  header[3] = 0x01 // flags: little endian, empty envelope (0), standard geometry (0)
  header.writeInt32LE(4326, 4)
  return new Uint8Array(Buffer.concat([header, wkb]))
}

/**
 * Decodes an OGC GeoPackage Binary BLOB back into [lon, lat][] coordinates.
 */
export function decodeGpkgGeometry(blob: Uint8Array): Coord[] {
  const buf = Buffer.from(blob)
  if (buf.length < 9 || buf[0] !== 0x47 || buf[1] !== 0x50) {
    throw new Error('Invalid OGC GeoPackage geometry header')
  }
  const flags = buf[3]
  const envelopeIndicator = (flags >> 1) & 0x07
  let envelopeBytes = 0
  if (envelopeIndicator === 1) envelopeBytes = 32
  else if (envelopeIndicator === 2 || envelopeIndicator === 3) envelopeBytes = 48
  else if (envelopeIndicator === 4) envelopeBytes = 64

  const wkbOffset = 8 + envelopeBytes
  const wkbBuf = buf.subarray(wkbOffset)
  const parsed = wkx.Geometry.parse(wkbBuf) as unknown as {
    toGeoJSON: () => { type: string; coordinates: number[][] }
  }
  const gj = parsed.toGeoJSON()
  return (gj.coordinates ?? []).map((c) => [c[0], c[1]] as Coord)
}

export function sha256Buffer(data: Uint8Array | Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

export class GeoPackageStore {
  private db: Database | null = null
  private filePath = ''
  private lastSha256 = ''
  private saveQueue: Promise<string> = Promise.resolve('')

  async openOrCreate(filePath: string): Promise<void> {
    const SQL = await getSqlJs()
    await this.saveQueue
    const dir = path.dirname(filePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }

    if (this.db) {
      try {
        this.db.close()
      } catch {
        // ignore
      }
      this.db = null
    }

    if (fs.existsSync(filePath)) {
      const bytes = fs.readFileSync(filePath)
      this.db = new SQL.Database(bytes)
      this.db.run(GPKG_SCHEMA_SQL)
      this.filePath = filePath
      this.lastSha256 = sha256Buffer(bytes)
    } else {
      this.db = new SQL.Database()
      this.db.run(GPKG_SCHEMA_SQL)
      this.filePath = filePath
      await this.save()
    }
  }

  getFilePath(): string {
    return this.filePath
  }

  getLastSha256(): string {
    return this.lastSha256
  }

  /**
   * Serialized atomic write via unique temp file + rename to prevent concurrent write races (D8).
   */
  async save(): Promise<string> {
    const target = this.filePath
    const database = this.db
    const task = this.saveQueue.then(async () => {
      if (!database || database !== this.db || target !== this.filePath) throw new Error('GeoPackage 项目已关闭或切换')
      this.updateContentsExtent()
      const data = database.export()
      const tmpPath = `${target}.${crypto.randomUUID()}.tmp`
      const file = await fs.promises.open(tmpPath, 'wx')
      try {
        const hash = crypto.createHash('sha256')
        const chunk = 2 * 1024 * 1024
        try {
          for (let offset = 0; offset < data.length; offset += chunk) {
            const bytes = data.subarray(offset, offset + chunk)
            hash.update(bytes)
            await file.writeFile(bytes)
          }
        } finally {
          await file.close()
        }
        if (database !== this.db || target !== this.filePath) throw new Error('保存过程中项目已切换')
        await fs.promises.rename(tmpPath, target)
        this.lastSha256 = hash.digest('hex')
      } catch (err) {
        await fs.promises.unlink(tmpPath).catch(() => undefined)
        throw err
      }
      return this.lastSha256
    })
    this.saveQueue = task.catch(() => this.lastSha256)
    return task
  }

  exportBytes(): Uint8Array {
    if (!this.db) throw new Error('GeoPackage 数据库尚未打开')
    this.updateContentsExtent()
    return this.db.export()
  }

  private updateContentsExtent(): void {
    if (!this.db) return
    const segments = this.listSegments().filter((s) => s.status !== 'withdrawn')
    if (segments.length === 0) {
      this.db.run(
        `UPDATE gpkg_contents SET min_x = NULL, min_y = NULL, max_x = NULL, max_y = NULL, last_change = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE table_name = 'footprint_segments'`
      )
      return
    }
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const seg of segments) {
      for (const [lon, lat] of seg.coordinates) {
        if (lon < minX) minX = lon
        if (lat < minY) minY = lat
        if (lon > maxX) maxX = lon
        if (lat > maxY) maxY = lat
      }
    }
    if (Number.isFinite(minX)) {
      this.db.run(
        `UPDATE gpkg_contents SET min_x = ?, min_y = ?, max_x = ?, max_y = ?, last_change = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE table_name = 'footprint_segments'`,
        [minX, minY, maxX, maxY]
      )
    }
  }

  private queryAll<T = Record<string, unknown>>(sql: string, params: (string | number | Uint8Array | null)[] = []): T[] {
    if (!this.db) throw new Error('GeoPackage 数据库尚未打开')
    const stmt = this.db.prepare(sql)
    stmt.bind(params)
    const rows: T[] = []
    while (stmt.step()) {
      rows.push(stmt.getAsObject() as T)
    }
    stmt.free()
    return rows
  }

  listJourneys(): Journey[] {
    return this.queryAll<Record<string, unknown>>('SELECT * FROM journeys ORDER BY started_at DESC').map((r) => ({
      journeyId: String(r.journey_id),
      name: String(r.name),
      region: String(r.region ?? ''),
      startedAt: String(r.started_at ?? ''),
      endedAt: String(r.ended_at ?? ''),
      notes: String(r.notes ?? '')
    }))
  }

  upsertJourney(j: Journey): void {
    this.db!.run(
      `INSERT INTO journeys (journey_id, name, region, started_at, ended_at, notes)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(journey_id) DO UPDATE SET name=excluded.name, region=excluded.region, started_at=excluded.started_at, ended_at=excluded.ended_at, notes=excluded.notes`,
      [j.journeyId, j.name, j.region, j.startedAt, j.endedAt, j.notes]
    )
  }

  insertSource(src: EvidenceSource): void {
    this.db!.run(
      `INSERT OR IGNORE INTO sources (source_id, source_type, local_ref, file_sha256, captured_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [src.sourceId, src.sourceType, src.localRef, src.fileSha256, src.capturedAt, src.metadataJson]
    )
  }

  listRecords(): ActivityRecord[] {
    return this.queryAll<Record<string, unknown>>('SELECT * FROM records ORDER BY started_at DESC, file_name ASC').map((r) => ({
      recordId: String(r.record_id),
      journeyId: r.journey_id ? String(r.journey_id) : null,
      sourceId: String(r.source_id),
      fileName: String(r.file_name),
      fileFormat: String(r.file_format) as ActivityRecord['fileFormat'],
      fileSha256: String(r.file_sha256),
      sport: String(r.sport ?? 'cycling'),
      startedAt: r.started_at ? String(r.started_at) : null,
      endedAt: r.ended_at ? String(r.ended_at) : null,
      rawDistanceM: Number(r.raw_distance_m ?? 0),
      hasTimerEvents: Boolean(r.has_timer_events),
      reviewStatus: String(r.review_status) as ActivityRecord['reviewStatus'],
      windowRange: String(r.window_range ?? ''),
      anomaliesJson: String(r.anomalies_json ?? '[]')
    }))
  }

  insertRecord(rec: ActivityRecord): void {
    this.db!.run(
      `INSERT OR REPLACE INTO records (record_id, journey_id, source_id, file_name, file_format, file_sha256, sport, started_at, ended_at, raw_distance_m, has_timer_events, review_status, window_range, anomalies_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        rec.recordId,
        rec.journeyId,
        rec.sourceId,
        rec.fileName,
        rec.fileFormat,
        rec.fileSha256,
        rec.sport,
        rec.startedAt,
        rec.endedAt,
        rec.rawDistanceM,
        rec.hasTimerEvents ? 1 : 0,
        rec.reviewStatus,
        rec.windowRange,
        rec.anomaliesJson
      ]
    )
  }

  updateRecordReviewStatus(recordId: string, reviewStatus: ActivityRecord['reviewStatus']): void {
    this.db!.run('UPDATE records SET review_status = ? WHERE record_id = ?', [reviewStatus, recordId])
  }

  listSegments(): FootprintSegment[] {
    return this.queryAll<Record<string, unknown>>('SELECT * FROM footprint_segments ORDER BY created_at ASC').map((r) => ({
      fid: Number(r.fid),
      segmentId: String(r.segment_id),
      coordinates: decodeGpkgGeometry(r.geom as Uint8Array),
      kind: String(r.kind) as FootprintSegment['kind'],
      roadRole: String(r.road_role ?? 'unknown') as FootprintSegment['roadRole'],
      direction: String(r.direction ?? 'forward') as FootprintSegment['direction'],
      layerLevel: Number(r.layer_level ?? 0),
      status: String(r.status) as FootprintSegment['status'],
      passes: Number(r.passes ?? 0),
      lengthM: Number(r.length_m ?? 0),
      osmWayIds: JSON.parse(String(r.osm_way_ids ?? '[]')),
      journeyId: r.journey_id ? String(r.journey_id) : null,
      recordId: r.record_id ? String(r.record_id) : null,
      notes: String(r.notes ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at)
    }))
  }

  upsertSegment(seg: FootprintSegment): void {
    const geomBlob = encodeGpkgGeometry(seg.coordinates)
    const lengthM = seg.lengthM > 0 ? seg.lengthM : computeGeodesicLengthMeters(seg.coordinates)
    this.db!.run(
      `INSERT INTO footprint_segments (segment_id, geom, kind, road_role, direction, layer_level, status, passes, length_m, osm_way_ids, journey_id, record_id, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(segment_id) DO UPDATE SET
         geom=excluded.geom,
         kind=excluded.kind,
         road_role=excluded.road_role,
         direction=excluded.direction,
         layer_level=excluded.layer_level,
         status=excluded.status,
         passes=excluded.passes,
         length_m=excluded.length_m,
         osm_way_ids=excluded.osm_way_ids,
         journey_id=excluded.journey_id,
         record_id=excluded.record_id,
         notes=excluded.notes,
         updated_at=excluded.updated_at`,
      [
        seg.segmentId,
        geomBlob,
        seg.kind,
        seg.roadRole,
        seg.direction,
        seg.layerLevel,
        seg.status,
        seg.passes,
        lengthM,
        JSON.stringify(seg.osmWayIds),
        seg.journeyId,
        seg.recordId,
        seg.notes,
        seg.createdAt,
        seg.updatedAt
      ]
    )
  }

  listVisits(): Visit[] {
    return this.queryAll<Record<string, unknown>>('SELECT * FROM visits').map((r) => ({
      visitId: String(r.visit_id),
      segmentId: String(r.segment_id),
      journeyId: r.journey_id ? String(r.journey_id) : null,
      recordId: r.record_id ? String(r.record_id) : null,
      visitedAt: r.visited_at ? String(r.visited_at) : null,
      direction: (String(r.direction ?? 'forward') as 'forward' | 'backward')
    }))
  }

  insertVisit(v: Visit): void {
    this.db!.run(
      `INSERT OR IGNORE INTO visits (visit_id, segment_id, journey_id, record_id, visited_at, direction)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [v.visitId, v.segmentId, v.journeyId, v.recordId, v.visitedAt, v.direction]
    )
  }

  listDecisions(): Decision[] {
    return this.queryAll<Record<string, unknown>>('SELECT * FROM decisions ORDER BY created_at DESC').map((r) => ({
      decisionId: String(r.decision_id),
      segmentId: String(r.segment_id),
      status: String(r.status) as Decision['status'],
      reason: String(r.reason ?? ''),
      evidenceRef: String(r.evidence_ref ?? ''),
      geomHash: String(r.geom_hash),
      supersedesId: r.supersedes_id ? String(r.supersedes_id) : null,
      createdAt: String(r.created_at)
    }))
  }

  insertDecision(d: Decision): void {
    this.db!.run(
      `INSERT INTO decisions (decision_id, segment_id, status, reason, evidence_ref, geom_hash, supersedes_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [d.decisionId, d.segmentId, d.status, d.reason, d.evidenceRef, d.geomHash, d.supersedesId, d.createdAt]
    )
  }

  /**
   * Checks whether a candidate geometry hash has an active withdrawal decision that has not been superseded.
   */
  isGeometryWithdrawn(geomHash: string): boolean {
    const decisions = this.listDecisions().filter((d) => d.geomHash === geomHash)
    if (decisions.length === 0) return false
    // Latest decision wins
    return decisions[0].status === 'withdrawn'
  }

  /**
   * Recomputes exact independent pass counts per segment (Section 9):
   * - Draft / Hold / Withdrawn segments always have passes = 0.
   * - Accepted segments count distinct independent visits:
   *   deduplicated by (journeyId || recordId || visitId) so relay splits or duplicate exports
   *   within the same journey/record only count once, while genuine separate trips accumulate.
   */
  recomputePasses(): void {
    const segments = this.listSegments()
    const visits = this.listVisits()

    for (const seg of segments) {
      if (seg.status !== 'accepted') {
        if (seg.passes !== 0) {
          this.db!.run('UPDATE footprint_segments SET passes = 0 WHERE segment_id = ?', [seg.segmentId])
        }
        continue
      }

      const segVisits = visits.filter((v) => v.segmentId === seg.segmentId)
      const uniqueKeys = new Set<string>()
      for (const v of segVisits) {
        const key = v.journeyId
          ? `j:${v.journeyId}`
          : v.recordId
            ? `r:${v.recordId}`
            : `v:${v.visitId}`
        uniqueKeys.add(key)
      }
      const computedPasses = Math.max(1, uniqueKeys.size)
      if (seg.passes !== computedPasses) {
        this.db!.run('UPDATE footprint_segments SET passes = ? WHERE segment_id = ?', [computedPasses, seg.segmentId])
      }
    }
  }

  acceptSegments(segmentIds: string[]): void {
    const now = new Date().toISOString()
    const segments = this.listSegments()
    const segById = new Map(segments.map((s) => [s.segmentId, s]))
    const visits = this.listVisits()
    const touchedRecords = new Set<string>()

    for (const segId of segmentIds) {
      const seg = segById.get(segId)
      if (!seg) continue
      const geomHash = computeGeometryHash(seg.coordinates, seg.kind)
      // D3: refuse resurrecting withdrawn segments or geometries locked as withdrawn
      if (seg.status === 'withdrawn' || this.isGeometryWithdrawn(geomHash)) {
        throw new Error(`线段 ${segId} 已撤回锁定，禁止直接采纳激活`)
      }
      this.db!.run(`UPDATE footprint_segments SET status = 'accepted', updated_at = ? WHERE segment_id = ?`, [now, segId])
      this.insertDecision({
        decisionId: `dec_${crypto.randomUUID()}`,
        segmentId: segId,
        status: 'accepted',
        reason: '人工核验采纳入库',
        evidenceRef: seg.recordId ?? 'manual',
        geomHash,
        supersedesId: null,
        createdAt: now
      })
      const existingVisits = visits.filter((v) => v.segmentId === segId)
      if (existingVisits.length === 0) {
        this.insertVisit({
          visitId: `vis_${crypto.randomUUID()}`,
          segmentId: segId,
          journeyId: seg.journeyId,
          recordId: seg.recordId,
          visitedAt: now,
          direction: seg.direction === 'backward' ? 'backward' : 'forward'
        })
      }
      if (seg.recordId) touchedRecords.add(seg.recordId)
    }

    for (const rid of touchedRecords) {
      this.refreshRecordReviewStatus(rid)
    }
    this.recomputePasses()
  }

  holdSegment(segmentId: string, reason: string): void {
    const now = new Date().toISOString()
    const seg = this.listSegments().find((s) => s.segmentId === segmentId)
    if (!seg) return
    this.db!.run(`UPDATE footprint_segments SET status = 'hold', passes = 0, notes = ?, updated_at = ? WHERE segment_id = ?`, [
      reason || seg.notes,
      now,
      segmentId
    ])
    this.insertDecision({
      decisionId: `dec_${crypto.randomUUID()}`,
      segmentId,
      status: 'hold',
      reason,
      evidenceRef: seg.recordId ?? 'manual',
      geomHash: computeGeometryHash(seg.coordinates, seg.kind),
      supersedesId: null,
      createdAt: now
    })
    if (seg.recordId) {
      this.refreshRecordReviewStatus(seg.recordId)
    }
  }

  withdrawSegment(segmentId: string, reason: string): void {
    const now = new Date().toISOString()
    const seg = this.listSegments().find((s) => s.segmentId === segmentId)
    if (!seg) return
    this.db!.run(`UPDATE footprint_segments SET status = 'withdrawn', passes = 0, notes = ?, updated_at = ? WHERE segment_id = ?`, [
      reason || seg.notes,
      now,
      segmentId
    ])
    this.insertDecision({
      decisionId: `dec_${crypto.randomUUID()}`,
      segmentId,
      status: 'withdrawn',
      reason: reason || '用户明确撤回',
      evidenceRef: seg.recordId ?? 'manual',
      geomHash: computeGeometryHash(seg.coordinates, seg.kind),
      supersedesId: null,
      createdAt: now
    })
    if (seg.recordId) {
      this.refreshRecordReviewStatus(seg.recordId)
    }
  }

  updateSegmentGeometry(segmentId: string, coordinates: Coord[]): void {
    if (!Array.isArray(coordinates) || coordinates.length < 2) {
      throw new Error('线段几何至少需要 2 个有效坐标点')
    }
    for (const c of coordinates) {
      if (
        !Array.isArray(c) ||
        c.length < 2 ||
        !Number.isFinite(c[0]) ||
        !Number.isFinite(c[1]) ||
        Math.abs(c[0]) > 180 ||
        Math.abs(c[1]) > 90
      ) {
        throw new Error('线段坐标超出有效 WGS-84 范围')
      }
    }
    const seg = this.listSegments().find((s) => s.segmentId === segmentId)
    if (!seg) throw new Error(`未找到线段 ${segmentId}`)
    const oldHash = computeGeometryHash(seg.coordinates, seg.kind)
    if (seg.status === 'withdrawn' || this.isGeometryWithdrawn(oldHash)) {
      throw new Error('已撤回线段处于锁定状态，禁止直接修改几何')
    }

    const now = new Date().toISOString()
    const geomBlob = encodeGpkgGeometry(coordinates)
    const lengthM = computeGeodesicLengthMeters(coordinates)
    this.db!.run(
      `UPDATE footprint_segments SET geom = ?, length_m = ?, updated_at = ? WHERE segment_id = ?`,
      [geomBlob, lengthM, now, segmentId]
    )

    const latestPrevDecision = this.listDecisions().find((d) => d.segmentId === segmentId)
    this.insertDecision({
      decisionId: `dec_${crypto.randomUUID()}`,
      segmentId,
      status: seg.status,
      reason: `更新线段几何 (${oldHash.slice(0, 20)})`,
      evidenceRef: seg.recordId ?? 'manual',
      geomHash: computeGeometryHash(coordinates, seg.kind),
      supersedesId: latestPrevDecision?.decisionId ?? null,
      createdAt: now
    })
  }

  deleteDraftSegment(segmentId: string): void {
    const seg = this.listSegments().find((s) => s.segmentId === segmentId)
    if (!seg) throw new Error(`未找到线段 ${segmentId}`)
    if (seg.status !== 'draft') {
      throw new Error(`仅允许删除待核草线 (draft)，当前状态为 ${seg.status}`)
    }
    this.db!.run(`DELETE FROM footprint_segments WHERE segment_id = ? AND status = 'draft'`, [segmentId])
    this.db!.run(`DELETE FROM visits WHERE segment_id = ?`, [segmentId])
    this.db!.run(`DELETE FROM decisions WHERE segment_id = ?`, [segmentId])
  }

  private refreshRecordReviewStatus(recordId: string): void {
    const segs = this.listSegments().filter((s) => s.recordId === recordId)
    if (segs.length === 0) return
    const accepted = segs.filter((s) => s.status === 'accepted').length
    const hold = segs.filter((s) => s.status === 'hold').length
    const draft = segs.filter((s) => s.status === 'draft').length
    const withdrawn = segs.filter((s) => s.status === 'withdrawn').length
    let status: ActivityRecord['reviewStatus'] = 'partial'
    if (accepted === segs.length) status = 'verified'
    else if (withdrawn === segs.length) status = 'excluded'
    else if (accepted === 0 && hold > 0 && draft === 0) status = 'hold_only'
    else if (accepted === 0 && hold === 0 && draft === segs.length) status = 'unstarted'
    this.updateRecordReviewStatus(recordId, status)
  }

  listPrivacyZones(): PrivacyZone[] {
    return this.queryAll<Record<string, unknown>>('SELECT * FROM privacy_zones ORDER BY created_at DESC').map((r) => ({
      zoneId: String(r.zone_id),
      name: String(r.name),
      shapeType: String(r.shape_type) as PrivacyZone['shapeType'],
      coordinates: JSON.parse(String(r.coordinates_json ?? '[]')),
      radiusM: Number(r.radius_m ?? 500),
      exitGates: JSON.parse(String(r.exit_gates_json ?? '[]')),
      enabled: Boolean(r.enabled),
      createdAt: String(r.created_at)
    }))
  }

  savePrivacyZone(zone: PrivacyZone): void {
    if (zone.shapeType === 'polygon') {
      if (!Array.isArray(zone.coordinates) || zone.coordinates.length < 3) {
        throw new Error('多边形隐私区至少需要 3 个有效顶点')
      }
    } else if (zone.shapeType === 'circle') {
      if (
        !Array.isArray(zone.coordinates) ||
        zone.coordinates.length < 1 ||
        !Number.isFinite(zone.radiusM) ||
        zone.radiusM <= 0
      ) {
        throw new Error('圆形隐私区需要有效圆心坐标与正数半径')
      }
    }
    this.db!.run(
      `INSERT INTO privacy_zones (zone_id, name, shape_type, coordinates_json, radius_m, exit_gates_json, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(zone_id) DO UPDATE SET
         name=excluded.name,
         shape_type=excluded.shape_type,
         coordinates_json=excluded.coordinates_json,
         radius_m=excluded.radius_m,
         exit_gates_json=excluded.exit_gates_json,
         enabled=excluded.enabled`,
      [
        zone.zoneId,
        zone.name,
        zone.shapeType,
        JSON.stringify(zone.coordinates),
        zone.radiusM,
        JSON.stringify(zone.exitGates),
        zone.enabled ? 1 : 0,
        zone.createdAt
      ]
    )
  }

  deletePrivacyZone(zoneId: string): void {
    this.db!.run('DELETE FROM privacy_zones WHERE zone_id = ?', [zoneId])
  }

  listReleases(): ReleaseSnapshot[] {
    return this.queryAll<Record<string, unknown>>('SELECT * FROM releases ORDER BY created_at DESC').map((r) => ({
      releaseId: String(r.release_id),
      filePath: String(r.file_path),
      fileSha256: String(r.file_sha256),
      acceptedSegmentsCount: Number(r.accepted_segments_count ?? 0),
      acceptedLengthM: Number(r.accepted_length_m ?? 0),
      totalVisitsCount: Number(r.total_visits_count ?? 0),
      note: String(r.note ?? ''),
      createdAt: String(r.created_at)
    }))
  }

  async createSnapshot(note: string): Promise<ReleaseSnapshot> {
    await this.save()
    const releaseId = `rel_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`
    const snapshotsDir = path.join(path.dirname(this.filePath), 'snapshots')
    if (!fs.existsSync(snapshotsDir)) {
      fs.mkdirSync(snapshotsDir, { recursive: true })
    }
    const snapPath = path.join(snapshotsDir, `${releaseId}.gpkg`)
    const bytes = fs.readFileSync(this.filePath)
    fs.writeFileSync(snapPath, bytes)
    const fileSha256 = sha256Buffer(bytes)

    const accepted = this.listSegments().filter((s) => s.status === 'accepted')
    const acceptedLengthM = accepted.reduce((sum, s) => sum + s.lengthM, 0)
    const visitsCount = this.listVisits().length
    const snap: ReleaseSnapshot = {
      releaseId,
      filePath: snapPath,
      fileSha256,
      acceptedSegmentsCount: accepted.length,
      acceptedLengthM: Math.round(acceptedLengthM),
      totalVisitsCount: visitsCount,
      note: note || '手动版本快照',
      createdAt: new Date().toISOString()
    }

    this.db!.run(
      `INSERT INTO releases (release_id, file_path, file_sha256, accepted_segments_count, accepted_length_m, total_visits_count, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        snap.releaseId,
        snap.filePath,
        snap.fileSha256,
        snap.acceptedSegmentsCount,
        snap.acceptedLengthM,
        snap.totalVisitsCount,
        snap.note,
        snap.createdAt
      ]
    )
    await this.save()
    return snap
  }

  async rollbackToSnapshot(releaseId: string): Promise<void> {
    const snap = this.listReleases().find((r) => r.releaseId === releaseId)
    if (!snap) throw new Error(`未找到快照 ${releaseId}`)
    if (!fs.existsSync(snap.filePath)) throw new Error(`快照文件不存在: ${snap.filePath}`)

    const snapBytes = fs.readFileSync(snap.filePath)
    const actualSha = sha256Buffer(snapBytes)
    if (actualSha !== snap.fileSha256) {
      throw new Error(`快照 SHA-256 校验失败，拒绝回滚 (期望 ${snap.fileSha256}, 实际 ${actualSha})`)
    }

    // D24: Create automatic safety backup snapshot before rollback
    await this.createSnapshot(`回滚前自动保护快照 (目标: ${snap.note})`)

    // Preserve any newer withdrawal decisions so withdrawn segments are never resurrected by rollback
    const currentWithdrawals = this.listDecisions().filter((d) => d.status === 'withdrawn')

    const SQL = await getSqlJs()
    await this.saveQueue
    if (this.db) {
      try {
        this.db.close()
      } catch {
        // ignore
      }
    }
    this.db = new SQL.Database(snapBytes)
    this.db.run(GPKG_SCHEMA_SQL)

    for (const w of currentWithdrawals) {
      const seg = this.listSegments().find(
        (s) => s.segmentId === w.segmentId || computeGeometryHash(s.coordinates, s.kind) === w.geomHash
      )
      if (seg && seg.status !== 'withdrawn') {
        this.db.run(`UPDATE footprint_segments SET status = 'withdrawn', passes = 0 WHERE segment_id = ?`, [seg.segmentId])
      }
      this.db.run(
        `INSERT OR IGNORE INTO decisions (decision_id, segment_id, status, reason, evidence_ref, geom_hash, supersedes_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [w.decisionId, w.segmentId, w.status, w.reason, w.evidenceRef, w.geomHash, w.supersedesId, w.createdAt]
      )
    }

    this.recomputePasses()
    await this.save()
  }

  getStatePayload(): ProjectStatePayload {
    return {
      filePath: this.filePath,
      fileSha256: this.lastSha256,
      journeys: this.listJourneys(),
      records: this.listRecords(),
      segments: this.listSegments(),
      visits: this.listVisits(),
      decisions: this.listDecisions(),
      releases: this.listReleases(),
      privacyZones: this.listPrivacyZones()
    }
  }
}
