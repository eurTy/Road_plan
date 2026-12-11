/**
 * @file src/main/routing/draft-generator.ts
 * @description 轨迹草线（Draft Candidate）生成器。
 * 按停表断点切分后的子轨迹采样控制点并吸附至本地骑行路网，
 * 同时校检 `decisions` 撤回锁定哈希（geom_hash）防止已撤回草线复活。
 */
import crypto from 'crypto'
import * as turf from '@turf/turf'
import { computeGeodesicLengthMeters, computeGeometryHash } from '../../shared/geo'
import type { Coord, FootprintSegment, ParsedTrack, RouteResult, SegmentKind } from '../../shared/types'
import type { GeoPackageStore } from '../db/geopackage'

function sampleAnchors(coords: [number, number][], maxAnchors = 12): [number, number][] {
  if (coords.length <= 2) return coords
  const line = turf.lineString(coords)
  const totalKm = turf.length(line, { units: 'kilometers' })
  if (totalKm < 0.25) return [coords[0], coords[coords.length - 1]]

  const stepKm = Math.max(0.5, totalKm / (maxAnchors - 1))
  const anchors: [number, number][] = [coords[0]]
  for (let d = stepKm; d < totalKm - 0.1; d += stepKm) {
    const pt = turf.along(line, d, { units: 'kilometers' })
    anchors.push(pt.geometry.coordinates as [number, number])
  }
  anchors.push(coords[coords.length - 1])
  return anchors
}

/**
 * Generates reviewable Draft Candidate segments ('draft') from an imported raw track.
 * - Strictly preserves timer-stop gaps (subTracks are routed independently, never bridged).
 * - Checks withdrawal regression locks in `decisions` so withdrawn segments are never resurrected.
 * - Drafts always have passes = 0 and never enter official mileage until user accepts them.
 */
export async function generateDraftCandidates(
  store: GeoPackageStore,
  routing: { route: (points: [number, number][], mode: 'cycle-frontage' | 'cycle-main') => Promise<RouteResult> },
  track: ParsedTrack,
  preferMode: 'cycle-frontage' | 'cycle-main'
): Promise<{
  createdDrafts: FootprintSegment[]
  skippedWithdrawnCount: number
}> {
  const existingRecord = store.listRecords().find((r) => r.fileSha256 === track.fileSha256)
  const recordId = existingRecord?.recordId ?? null
  const journeyId = existingRecord?.journeyId ?? null

  const kind: SegmentKind = 'cycling'
  const roadRole: FootprintSegment['roadRole'] =
    preferMode === 'cycle-frontage' ? 'frontage' : 'main'

  const createdDrafts: FootprintSegment[] = []
  let skippedWithdrawnCount = 0
  const now = new Date().toISOString()

  for (let idx = 0; idx < track.subTracks.length; idx++) {
    const sub = track.subTracks[idx]
    if (sub.length < 2) continue

    const raw2d: [number, number][] = sub.map((p) => [p.lon, p.lat])
    const anchors = sampleAnchors(raw2d)

    let candidateCoords: Coord[] = raw2d
    let notes = `由 ${track.fileName} 第 ${idx + 1} 连续段生成草线`

    const routeRes = await routing.route(anchors, preferMode)
    if (routeRes.source !== 'direct' && routeRes.coordinates.length >= 2) {
      candidateCoords = routeRes.coordinates
    }
    if (routeRes.warning) notes += ` (${routeRes.warning})`

    const geomHash = computeGeometryHash(candidateCoords, kind)
    const rawHash = computeGeometryHash(raw2d, kind)
    // D1: Check BOTH routed and raw hashes so routing fallback never circumvents withdrawal lock
    if (store.isGeometryWithdrawn(geomHash) || store.isGeometryWithdrawn(rawHash)) {
      skippedWithdrawnCount++
      continue
    }

    // D2: Idempotency check - skip if identical draft already exists for this record
    const existingDraft = store
      .listSegments()
      .find(
        (s) =>
          s.status === 'draft' &&
          s.recordId === recordId &&
          computeGeometryHash(s.coordinates, s.kind) === geomHash
      )
    if (existingDraft) {
      continue
    }

    const seg: FootprintSegment = {
      segmentId: `seg_${crypto.randomUUID()}`,
      coordinates: candidateCoords,
      kind,
      roadRole,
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
