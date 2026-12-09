/**
 * @file src/main/io/track-importer.ts
 * @description 多格式原始运动轨迹解析与入库模块（FIT / GPX / TCX / ZIP）。
 * 支持 Garmin FIT 二进制时间/停表事件解码、XML 轨迹分段读取、停表与速度/跳点异常检测，
 * 以及基于 SHA-256 与起止时间/里程窗口的重复活动去重入库。
 */
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { Decoder, Stream } from '@garmin/fitsdk'
import { gpx, tcx } from '@tmcw/togeojson'
import { DOMParser } from '@xmldom/xmldom'
import JSZip from 'jszip'
import { analyzeTrackAnomalies, computeGeodesicLengthMeters } from '../../shared/geo'
import type { ActivityRecord, ImportReport, ParsedTrack, TrackPoint } from '../../shared/types'
import type { GeoPackageStore } from '../db/geopackage'

const SEMICIRCLE_TO_DEG = 180 / 2147483648

function toDegrees(val: number): number {
  return Math.abs(val) > 180 ? val * SEMICIRCLE_TO_DEG : val
}

export function parseFitBuffer(buffer: Buffer, fileName: string, fileSha256: string): ParsedTrack {
  const stream = Stream.fromBuffer(buffer)
  const decoder = new Decoder(stream)
  if (!decoder.isFIT()) {
    throw new Error(`${fileName} 不是有效的 FIT 文件`)
  }
  const { messages, errors } = decoder.read()
  if (errors && errors.length > 0 && (!messages.recordMesgs || messages.recordMesgs.length === 0)) {
    throw new Error(`FIT 解码失败: ${String(errors[0])}`)
  }

  const recordMesgs = (messages.recordMesgs ?? []) as Record<string, unknown>[]
  const eventMesgs = (messages.eventMesgs ?? []) as Record<string, unknown>[]
  const sessionMesgs = (messages.sessionMesgs ?? []) as Record<string, unknown>[]

  const points: TrackPoint[] = []
  const pauseTimestamps: number[] = []

  for (const ev of eventMesgs) {
    if (ev.event === 'timer' && (ev.eventType === 'stop' || ev.eventType === 'stopAll')) {
      if (ev.timestamp instanceof Date) {
        pauseTimestamps.push(ev.timestamp.getTime())
      }
    }
  }

  for (const rec of recordMesgs) {
    const rawLat = rec.positionLat
    const rawLon = rec.positionLong
    if (typeof rawLat !== 'number' || typeof rawLon !== 'number') continue
    const lat = toDegrees(rawLat)
    const lon = toDegrees(rawLon)
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) continue

    const ele =
      typeof rec.enhancedAltitude === 'number'
        ? rec.enhancedAltitude
        : typeof rec.altitude === 'number'
          ? rec.altitude
          : undefined
    const timeMs = rec.timestamp instanceof Date ? rec.timestamp.getTime() : undefined
    const speedMs =
      typeof rec.enhancedSpeed === 'number'
        ? rec.enhancedSpeed
        : typeof rec.speed === 'number'
          ? rec.speed
          : undefined

    points.push({ lon, lat, ele, timeMs, speedMs })
  }

  // Map timer stop timestamps to nearest subsequent point index
  const pauseIndices: number[] = []
  for (const ts of pauseTimestamps) {
    const idx = points.findIndex((p) => p.timeMs !== undefined && p.timeMs >= ts)
    if (idx > 0) pauseIndices.push(idx)
  }

  const { subTracks, anomalies } = analyzeTrackAnomalies(points, pauseIndices)
  const session = sessionMesgs[0]
  const sport = session?.sport ? String(session.sport) : 'cycling'
  const rawDistanceM =
    typeof session?.totalDistance === 'number'
      ? session.totalDistance
      : computeGeodesicLengthMeters(points.map((p) => [p.lon, p.lat]))

  const startedAt = points[0]?.timeMs ? new Date(points[0].timeMs).toISOString() : null
  const endedAt = points[points.length - 1]?.timeMs
    ? new Date(points[points.length - 1].timeMs!).toISOString()
    : null

  return {
    fileName,
    format: 'fit',
    fileSha256,
    sport,
    startedAt,
    endedAt,
    rawDistanceM,
    hasTimerEvents: pauseTimestamps.length > 0,
    points,
    subTracks,
    anomalies
  }
}

export function parseXmlTrackBuffer(
  xmlText: string,
  format: 'gpx' | 'tcx',
  fileName: string,
  fileSha256: string
): ParsedTrack {
  const doc = new DOMParser().parseFromString(xmlText, 'text/xml')
  const fc = format === 'gpx' ? gpx(doc as unknown as Document) : tcx(doc as unknown as Document)

  const points: TrackPoint[] = []
  const explicitPauseIndices: number[] = []

  for (const feat of fc.features) {
    if (!feat.geometry) continue
    const coordTimes = (feat.properties?.coordinateProperties?.times ?? []) as string[]

    if (feat.geometry.type === 'LineString') {
      const coords = feat.geometry.coordinates
      for (let i = 0; i < coords.length; i++) {
        const c = coords[i]
        const t = coordTimes[i] ? Date.parse(coordTimes[i]) : undefined
        points.push({
          lon: c[0],
          lat: c[1],
          ele: typeof c[2] === 'number' ? c[2] : undefined,
          timeMs: Number.isFinite(t) ? t : undefined
        })
      }
    } else if (feat.geometry.type === 'MultiLineString') {
      // Each trkseg in GPX becomes a separate LineString in MultiLineString — preserve segment breaks as pauses
      for (let segIdx = 0; segIdx < feat.geometry.coordinates.length; segIdx++) {
        if (segIdx > 0 && points.length > 0) {
          explicitPauseIndices.push(points.length)
        }
        const segCoords = feat.geometry.coordinates[segIdx]
        const segTimes = Array.isArray(coordTimes[segIdx]) ? (coordTimes[segIdx] as unknown as string[]) : []
        for (let i = 0; i < segCoords.length; i++) {
          const c = segCoords[i]
          const t = segTimes[i] ? Date.parse(segTimes[i]) : undefined
          points.push({
            lon: c[0],
            lat: c[1],
            ele: typeof c[2] === 'number' ? c[2] : undefined,
            timeMs: Number.isFinite(t) ? t : undefined
          })
        }
      }
    }
  }

  const { subTracks, anomalies } = analyzeTrackAnomalies(points, explicitPauseIndices)
  const rawDistanceM = computeGeodesicLengthMeters(points.map((p) => [p.lon, p.lat]))
  const startedAt = points[0]?.timeMs ? new Date(points[0].timeMs).toISOString() : null
  const endedAt = points[points.length - 1]?.timeMs
    ? new Date(points[points.length - 1].timeMs!).toISOString()
    : null

  return {
    fileName,
    sourcePath: fileName,
    format,
    fileSha256,
    sport: 'cycling',
    startedAt,
    endedAt,
    rawDistanceM,
    hasTimerEvents: explicitPauseIndices.length > 0,
    points,
    subTracks,
    anomalies
  }
}

export async function parseTrackFileEntries(
  filePaths: string[]
): Promise<{ parsedTracks: ParsedTrack[]; errors: string[] }> {
  const parsedTracks: ParsedTrack[] = []
  const errors: string[] = []

  for (const fp of filePaths) {
    const ext = path.extname(fp).toLowerCase()
    let buf: Buffer
    try {
      buf = fs.readFileSync(fp)
    } catch (err) {
      errors.push(`${path.basename(fp)}: 读取文件失败 (${(err as Error).message})`)
      continue
    }

    if (ext === '.zip') {
      try {
        // Stream-read inside ZIP without unpacking onto disk (Section 2.6)
        const zip = await JSZip.loadAsync(buf)
        for (const [entryName, zipObj] of Object.entries(zip.files)) {
          if (zipObj.dir) continue
          const entryExt = path.extname(entryName).toLowerCase()
          if (!['.fit', '.gpx', '.tcx'].includes(entryExt)) continue
          try {
            const entryBuf = await zipObj.async('nodebuffer')
            const sha = crypto.createHash('sha256').update(entryBuf).digest('hex')
            const displayName = `${path.basename(fp)}::${entryName}`
            const parsed =
              entryExt === '.fit'
                ? parseFitBuffer(entryBuf, displayName, sha)
                : parseXmlTrackBuffer(entryBuf.toString('utf8'), entryExt.slice(1) as 'gpx' | 'tcx', displayName, sha)
            if (parsed.points.length === 0) {
              errors.push(`${displayName}: 文件中未包含有效轨迹点`)
              continue
            }
            parsed.sourcePath = `${fp}::${entryName}`
            parsedTracks.push(parsed)
          } catch (err) {
            errors.push(`${entryName}: ${(err as Error).message}`)
          }
        }
      } catch (err) {
        errors.push(`${path.basename(fp)}: ZIP 压缩包损坏 (${(err as Error).message})`)
      }
      continue
    }

    if (!['.fit', '.gpx', '.tcx'].includes(ext)) {
      errors.push(`${path.basename(fp)}: 不支持的文件格式 (${ext || '无扩展名'})`)
      continue
    }

    const sha = crypto.createHash('sha256').update(buf).digest('hex')
    try {
      const parsed =
        ext === '.fit'
          ? parseFitBuffer(buf, path.basename(fp), sha)
          : parseXmlTrackBuffer(buf.toString('utf8'), ext.slice(1) as 'gpx' | 'tcx', path.basename(fp), sha)
      if (parsed.points.length === 0) {
        errors.push(`${path.basename(fp)}: 文件中未包含有效轨迹点`)
        continue
      }
      parsed.sourcePath = fp
      parsedTracks.push(parsed)
    } catch (err) {
      errors.push(`${path.basename(fp)}: ${(err as Error).message}`)
    }
  }

  return { parsedTracks, errors }
}

/**
 * Deduplicates parsed tracks against existing records in GeoPackageStore by:
 * 1) Exact file SHA-256 match
 * 2) Same start time (±120s) + similar raw distance (±5%) to catch FIT/GPX duplicate exports of the same activity.
 */
export function ingestTracksIntoStore(
  store: GeoPackageStore,
  parsedTracks: ParsedTrack[],
  sourcePaths: string[],
  errors: string[] = []
): ImportReport {
  const existing = store.listRecords()
  const importedRecords: ActivityRecord[] = []
  const duplicateFiles: ImportReport['duplicateFiles'] = []
  const acceptedParsed: ParsedTrack[] = []

  for (let i = 0; i < parsedTracks.length; i++) {
    const tr = parsedTracks[i]

    const shaDup = existing.find((r) => r.fileSha256 === tr.fileSha256)
    if (shaDup) {
      duplicateFiles.push({
        fileName: tr.fileName,
        reason: `文件 SHA-256 与已有记录 ${shaDup.fileName} 完全一致`,
        existingRecordId: shaDup.recordId
      })
      continue
    }

    const exportDup = existing.find((r) => {
      if (!r.startedAt || !tr.startedAt) return false
      const dt = Math.abs(Date.parse(r.startedAt) - Date.parse(tr.startedAt))
      const distDiff = Math.abs(r.rawDistanceM - tr.rawDistanceM) / Math.max(1, r.rawDistanceM)
      return dt < 120_000 && distDiff < 0.05
    })

    if (exportDup) {
      duplicateFiles.push({
        fileName: tr.fileName,
        reason: `疑似同一活动的重复导出（与 ${exportDup.fileName} 起止时间及里程重合）`,
        existingRecordId: exportDup.recordId
      })
      continue
    }

    const sourceId = `src_${crypto.randomUUID()}`
    const recordId = `rec_${crypto.randomUUID()}`
    const localRef = tr.sourcePath ?? sourcePaths[i] ?? sourcePaths[0] ?? tr.fileName

    store.insertSource({
      sourceId,
      sourceType: tr.format === 'fit' ? 'device_fit' : tr.format === 'gpx' ? 'device_gpx' : 'device_tcx',
      localRef,
      fileSha256: tr.fileSha256,
      capturedAt: tr.startedAt,
      metadataJson: JSON.stringify({ sport: tr.sport, pointsCount: tr.points.length })
    })

    const rec: ActivityRecord = {
      recordId,
      journeyId: null,
      sourceId,
      fileName: tr.fileName,
      fileFormat: tr.format,
      fileSha256: tr.fileSha256,
      sport: tr.sport,
      startedAt: tr.startedAt,
      endedAt: tr.endedAt,
      rawDistanceM: Math.round(tr.rawDistanceM),
      hasTimerEvents: tr.hasTimerEvents,
      reviewStatus: 'unstarted',
      windowRange: `0..${tr.points.length}`,
      anomaliesJson: JSON.stringify(tr.anomalies)
    }

    store.insertRecord(rec)
    existing.push(rec)
    importedRecords.push(rec)
    acceptedParsed.push(tr)
  }

  return {
    importedRecords,
    duplicateFiles,
    parsedTracks: acceptedParsed,
    errors
  }
}
