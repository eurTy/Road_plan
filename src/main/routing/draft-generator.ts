/**
 * @file src/main/routing/draft-generator.ts
 * @description 轨迹草线（Draft Candidate）生成器。
 * 按停表断点切分后的子轨迹采样控制点并吸附至本地骑行路网，
 * 同时校检 `decisions` 撤回锁定哈希（geom_hash）防止已撤回草线复活。
 */
import crypto from 'crypto'
import { canRequestBounds, computeGeodesicLengthMeters, computeGeometryHash,
  fastHaversineMeters, pointToSegmentMeters } from '../../shared/geo'
import { alongTrack, pointAtDistance } from '../../shared/elevation-quality'
import { projectLine } from '../../shared/route-projection'
import type { Coord, FootprintSegment, ParsedTrack, PrivacyZone, SegmentKind } from '../../shared/types'
import type { GeoPackageStore } from '../db/geopackage'
import type { BRouterService } from './brouter-service'

type Point = [number, number]
type Router = Pick<BRouterService, 'route'>

// Reserve distance coverage first. Spend the rest of the waypoint budget
// on bends farthest from their chord, using recorded fixes only.
export function sampleAnchors(coords: Point[]) {
  const d = alongTrack(coords), last = coords.length - 1
  const indices = [0]
  for (let i = 1; i < last; i++) {
    if (d[i] - d[indices.at(-1)!] >= 2400 && d[last] - d[i] >= 80) indices.push(i)
  }
  indices.push(last)
  const split = (a: number, b: number) => {
    let error = 35, at = -1
    for (let i = a + 1; i < b; i++) {
      if (d[i] - d[a] < 80 || d[b] - d[i] < 80) continue
      const deviation = pointToSegmentMeters(...coords[i], ...coords[a], ...coords[b])
      if (deviation > error) { at = i; error = deviation }
    }
    return { a, b, at, error }
  }
  const spans = indices.slice(1).map((end, i) => split(indices[i], end))
  while (indices.length < 48 && spans.length) {
    const best = spans.sort((a, b) => a.error - b.error).pop()!
    if (best.at < 0) break
    indices.push(best.at)
    spans.push(split(best.a, best.at), split(best.at, best.b))
  }
  return indices.sort((a, b) => a - b).map(i => coords[i])
}

function follows(line: Coord[], reference: Coord[]) {
  const d = alongTrack(line), last = d.length - 1
  for (let at = 250; at < d[last]; at += 250) {
    const [x, y] = pointAtDistance(line, d, 0, last, at)
    const hit = projectLine(reference, x, y)
    if (fastHaversineMeters(x, y, hit.snappedLon, hit.snappedLat) > 100) return false
  }
  return true
}

function endsMatch(line: Coord[], reference: Coord[]) {
  const near = (a: Coord, b: Coord) => fastHaversineMeters(a[0], a[1], b[0], b[1]) <= 100
  return near(line[0], reference[0]) && near(line.at(-1)!, reference.at(-1)!)
}

async function matchTrack(raw: Point[], routing: Router, zones: PrivacyZone[] | null) {
  if (!zones) return { warning: '无法读取隐私设置，保留原轨迹' }
  const d = alongTrack(raw)
  const breaks = [0]
  let privateTrack = false
  for (let i = 1; i < raw.length; i++) {
    const [x, y] = raw[i - 1], [u, v] = raw[i]
    if (!privateTrack && zones.length && !canRequestBounds([Math.min(x, u) - 1e-6, Math.min(y, v) - 1e-6,
      Math.max(x, u) + 1e-6, Math.max(y, v) + 1e-6], zones)) privateTrack = true
    if (d[i] - d[i - 1] > 3000) return { warning: '轨迹采样间隔过大，保留原轨迹' }
    if (d[i] - d[breaks.at(-1)!] > 80000) breaks.push(i - 1)
  }
  breaks.push(raw.length - 1)
  const options = privateTrack ? { privateTrack: true, onlineFallback: 'never' } as const : undefined
  const coordinates: Coord[] = []
  const warnings = new Set<string>()
  for (let i = 1; i < breaks.length; i++) {
    const fixes = raw.slice(breaks[i - 1], breaks[i] + 1)
    const result = await routing.route(sampleAnchors(fixes), 'cycle-shortest', options, undefined, zones)
    const line = result.coordinates, previous = coordinates.at(-1)
    if (result.source === 'direct' || result.routingIssue || result.aborted || line.length < 2 ||
        result.parts?.some(p => p.source === 'direct') || result.risks?.some(r => r.access === 'prohibited')) {
      return { warning: (result.warning || '未找到连续可骑道路') + '，保留原轨迹' }
    }
    const span = d[breaks[i]] - d[breaks[i - 1]]
    if ((previous && fastHaversineMeters(previous[0], previous[1], line[0][0], line[0][1]) > 2) ||
        Math.abs(computeGeodesicLengthMeters(line) - span) > Math.max(100, span * .15) ||
        !endsMatch(line, fixes) || !follows(line, fixes) || !follows(fixes, line)) {
      return { warning: '道路与记录不符，保留原轨迹' }
    }
    for (let k = previous ? 1 : 0; k < line.length; k++) coordinates.push(line[k])
    if (result.warning) warnings.add(result.warning)
  }
  return { coordinates, warning: [...warnings].join('，') }
}

/**
 * Generates reviewable Draft Candidate segments ('draft') from an imported raw track.
 * - Strictly preserves timer-stop gaps (subTracks are routed independently, never bridged).
 * - Checks withdrawal regression locks in `decisions` so withdrawn segments are never resurrected.
 * - Drafts always have passes = 0 and never enter official mileage until user accepts them.
 */
export async function generateDraftCandidates(
  store: GeoPackageStore,
  routing: Router,
  track: ParsedTrack,
  zones: PrivacyZone[] | null
): Promise<{
  createdDrafts: FootprintSegment[]
  skippedWithdrawnCount: number
}> {
  const existingRecord = store.listRecords().find((r) => r.fileSha256 === track.fileSha256)
  const recordId = existingRecord?.recordId ?? null
  const journeyId = existingRecord?.journeyId ?? null

  const kind: SegmentKind = 'cycling'

  const createdDrafts: FootprintSegment[] = []
  let skippedWithdrawnCount = 0
  const now = new Date().toISOString()
  const known = new Set(store.listSegments().filter(s => s.status === 'draft' && s.recordId === recordId)
    .map(s => computeGeometryHash(s.coordinates, s.kind)))

  for (let idx = 0; idx < track.subTracks.length; idx++) {
    const sub = track.subTracks[idx]
    if (sub.length < 2) continue

    const raw2d: [number, number][] = sub.map((p) => [p.lon, p.lat])
    const rawHash = computeGeometryHash(raw2d, kind)
    if (store.isGeometryWithdrawn(rawHash)) {
      skippedWithdrawnCount++
      continue
    }
    let notes = `由 ${track.fileName} 第 ${idx + 1} 连续段生成草线`

    const routeRes = await matchTrack(raw2d, routing, zones)
    const candidateCoords = routeRes.coordinates ?? raw2d
    if (routeRes.warning) notes += ` (${routeRes.warning})`

    const geomHash = computeGeometryHash(candidateCoords, kind)
    // D1: Check BOTH routed and raw hashes so routing fallback never circumvents withdrawal lock
    if (store.isGeometryWithdrawn(geomHash) || store.isGeometryWithdrawn(rawHash)) {
      skippedWithdrawnCount++
      continue
    }

    // D2: Idempotency check - skip if identical draft already exists for this record
    if (known.has(geomHash)) continue
    known.add(geomHash)

    const seg: FootprintSegment = {
      segmentId: `seg_${crypto.randomUUID()}`,
      coordinates: candidateCoords,
      kind,
      roadRole: 'unknown',
      direction: 'forward',
      layerLevel: 0,
      status: 'draft',
      passes: 0,
      lengthM: Math.round(computeGeodesicLengthMeters(candidateCoords)),
      osmWayIds: [],
      journeyId,
      recordId,
      notes,
      createdAt: now,
      updatedAt: now
    }

    store.upsertSegment(seg)
    createdDrafts.push(seg)
  }

  return { createdDrafts, skippedWithdrawnCount }
}
