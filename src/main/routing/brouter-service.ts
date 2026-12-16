/**
 * @file src/main/routing/brouter-service.ts
 * @description BRouter 本地/在线双栈骑行算路引擎。
 * 核心职责：
 * - 管理 `brouter.jar` 与 `.rd5` 离线网格下载，拉起并监管 `127.0.0.1:17777` 本地 Java 算路服务
 * - 本地与在线使用同一组骑行策略脚本，支持避让点（nogos）
 * - 解析 BRouter `messages` 逐段 OSM WayTags，自动审计逆行借道、隧道禁行风险、长桥与陡坡路段
 * - 统一限制路网与复核请求并发，正式算路优先于预览和候选
 */
import { execFile, spawn, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { promisify } from 'util'
import { resolveAmapKey } from './amap-key'
import JSZip from 'jszip'
import { booleanIntersects, lineString, polygon } from '@turf/turf'
import {
  computeDistanceAlongRouteMeters,
  computeElevationGain,
  computeGeodesicLengthMeters,
  fastHaversineMeters,
  interpolateRouteCoordinate,
  isPointInsidePrivacyZone,
  pointToSegmentMeters,
  unknownGradeEdges,
  ROUTE_LEG_LIMIT_M,
  ROUTE_LEG_LIMIT_MESSAGE
} from '../../shared/geo'
import { cleanElevations, isValidElevation } from '../../shared/elevation-quality'
import { normalizePassagePreferences, ROUTE_TASKS, type RouteTask, type PassagePreferences } from '../../shared/types'
import { projectBends, measureRetraces, measurePreviewRetrace } from '../../shared/route-bends'
import { PREVIEW_MAX_SPAN_M } from '../../shared/route-preview'
import { AMAP_BICYCLING_PROFILE, canReconstructCorridor, isCyclingMode, routeGeometry } from '../../shared/route-choices'
import { divergentRuns, graphGuide, type CorridorGuide } from './corridor-reconstruction'
import type {
  BRouterAttempt,
  BRouterProbe,
  StartupRoutingCheck,
  BRouterTarget,
  RouteDiagnostics, RouteReviewUpdate, ReviewIdentity, RouteTimings,
  PreviewSegment,
  PreviewLegRequest,
  RoutePreview,
  BRouterOnlineCheck,
  BRouterStatus,
  Coord,
  CorridorRequest,
  CorridorResult,
  CyclingMode,
  CyclingStrategy,
  FootprintSegment,
  NogoPoint,
  PrivacyZone,
  RouteAlternative,
  RouteComputeOptions,
  RoutePart,
  RouteResult,
  RouteProgressStage,
  RouteWorkProgress,
  RouteReview,
  RouteReviewOption,
  RouteRiskSegment,
  RouteSource,
  RoutingTileProgress,
  RoutingMode
} from '../../shared/types'
import {
  findNationalRoadDetour,
  followedNationalRoad,
  longNationalRoadGuides,
  nationalRoadGuides,
  nationalRoadsBetweenWaypoints,
  type NationalRoadSource
} from './national-roads'
import { amapCyclingReviewUrl, isMainlandPoint, reviewEndpoints, sameReviewPath, sharedReviewSection, structureReviewWindow, type ReviewWindow } from './local-route-review'
import { passengerTransfer } from './port-access'
import { expiredProfile, onlineDeadlines, OnlineProfileCache, PROBE_TIMEOUT_MS, validProfileId } from './online-brouter'
import { fetchWithProxy, onlineNetworkAvailable, untilCancelled } from './net-fetch'
import { BRouterTileCache, brouterTileName, brouterTileNames, isBRouterTileName } from './brouter-tiles'
import { bundledBRouterEntry, copyRuntimeSeed, localHttp, reserveLoopbackPort, runtimeJavaEnvironment } from './brouter-local-runtime'
import { addRouteAlternative, anchorReviewCorridor, bypassesReviewedCrossing, corridorGuides, followsCorridor } from './route-alternatives'
import { compareRoutePaths, MIN_MEANINGFUL_SAVING_M } from './route-equivalence'
import { selectMeasuredCandidate, chooseCyclingStrategy, comparableAscentSaving, compareAscent, cyclingRouteMetrics, mainRoadBudgetClipped, mainRoadSelection, safetyDetourLimit, weightedRoadDistance } from './cycling-strategy'
import { mergeReviewedRoute, newTimings, timed, REVIEW_TIMEOUT_MS } from './route-phases'
import { hasContinuousProviderSteps, matchesCyclingPath, queryAmapCyclingPaths, usesRestrictedCarriageway, usesReviewedCrossing, verifyAmapCycling, CyclingQueryCache, sameReviewCorridor, type RouteAlignmentWorker } from './amap-cycling-review'
import { buildProviderFerryRoute, markFerryParts } from './ferry-routing'
import { attachProviderRoadPreview, connectProviderRoad, joinProviderRoadSpans, providerRoadGeometry, providerRoadWarnings,
  unresolvedCarriageway, verifyProviderRoadCrossings, type ProviderRoadFailure } from './provider-road-route'
import { auditStructureAccess, auditUnmarkedCrossings, carriagewayReviewCrossings, isTrueContraflowTags, officialStructureNogos, parseTags, structureKind, structureRetryNogos, taggedAccess, type ReviewCrossing, type StructureAuditRow } from './structure-access'
import { auditMappedRoute } from './route-risk-audit'

// Retained for the regression harnesses for earlier releases.
interface HistoricalWorker extends RouteAlignmentWorker {
  available: boolean
  begin(): number | undefined
  end(scope?: number): void
  stats(): Promise<BRouterStatus['workerStats']>
  network<T>(op: 'graph', url: string, timeoutMs: number, background: boolean,
    signal?: AbortSignal, scope?: number): Promise<T | undefined>
}

const execFileAsync = promisify(execFile)

const LOCAL_HOST = '127.0.0.1'
function localRoutingPort(): number {
  if (process.env.ROADPLAN_ALLOW_MULTI_INSTANCE === '1' && /^\d+$/.test(process.env.ROADPLAN_LOCAL_PORT ?? '')) {
    const port = Number(process.env.ROADPLAN_LOCAL_PORT)
    if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port
  }
  return 17777
}
const LOCAL_PORT = localRoutingPort()
const DEFAULT_ONLINE_BROUTER_URL = 'https://brouter.de/brouter'
const BROUTER_RELEASE = 'brouter-1.7.10'
const BROUTER_RELEASE_ZIP = `https://github.com/abrensch/brouter/releases/download/v1.7.10/${BROUTER_RELEASE}.zip`
const BROUTER_RELEASE_SHA256 = '023fec3ba997758e8cd7ab9e1bae52e962af3f00b57683e3de86b84ffad01532'
const SEGMENTS_BASE_URL = 'https://brouter.de/brouter/segments4'
const MAX_ROUTING_CONCURRENCY = 2
const LOCAL_SOLVE_SECONDS = 18
const OPTIONAL_REVIEW_BUDGET_MS = 6500
const MAX_ADVISORY_CROSSING_REVIEWS = 4
const ROUTE_BUDGET_MS = 26_000
const STRATEGY_ROUTE_BUDGET_MS = 21_000
const TILE_BUDGET_MS = 7 * 60_000
const MAX_TILES_PER_LEG = 16
const PUBLIC_GRAPH_GET_LIMIT = 6
const AMAP_FALLBACK_BUDGET_MS = 8_000
const HTTP_DENIAL_BACKOFF_MS = 90_000
const MAX_GRAPH_RESPONSE_BYTES = 64 * 1024 * 1024
// Match the default waypoint snapping radius of BRouter 1.7.10.
const WAYPOINT_SNAP_RADIUS_M = 250
// BRouter's documented dynamic search limit. Only a completed, audited solve
// that echoes the user waypoints may use matches outside the normal range.
const MAX_DYNAMIC_SNAP_M = 50000
const WAYPOINT_SNAP_NOTICE_M = 50
const ROUTE_CHUNK_JOIN_M = 1

export function resolveOnlineBRouterUrl(env: NodeJS.ProcessEnv = process.env): string {
  const isTestMode =
    env.ROADPLAN_ALLOW_MULTI_INSTANCE === '1' ||
    env.NODE_ENV === 'test' ||
    Boolean(env.VITEST)
  const override = env.ROADPLAN_BROUTER_URL?.trim()
  if (
    isTestMode &&
    override &&
    /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(override)
  ) {
    return override.replace(/\/+$/, '')
  }
  return DEFAULT_ONLINE_BROUTER_URL
}

export function normalizeBRouterBackupUrl(value: string): string | undefined {
  if (!value || value.length > 2048 || /[?#]/.test(value)) return
  try {
    const url = new URL(value)
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    const endpoint = url.pathname.replace(/\/+$/, '')
    if (!(url.protocol === 'https:' || url.protocol === 'http:' && loopback) ||
        url.username || url.password || (endpoint && endpoint !== '/brouter')) return
    const address = url.origin + '/brouter'
    if (address !== DEFAULT_ONLINE_BROUTER_URL) return address
  } catch {
    return
  }
}

const graphTimedOut = (status: number, error: string) => status === 408 || status === 504 || /watchdog|timeout|timed out/i.test(error)
function graphRetryAt(status: number, header: string | null, now: number): number | undefined {
  const denied = status === 403 || status === 429
  if (!denied && !(header && status >= 500)) return
  if (header) {
    if (/^\d+$/.test(header) && Number.isSafeInteger(Number(header) * 1000 + now)) return now + Number(header) * 1000
    const date = Date.parse(header)
    if (Number.isFinite(date)) return Math.max(now, date)
  }
  return denied ? now + HTTP_DENIAL_BACKOFF_MS : undefined
}

async function readGraphBody(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  const chunks: string[] = []
  const limit = response.ok ? MAX_GRAPH_RESPONSE_BYTES : 512
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await untilCancelled(reader.read(), signal)
      if (done) return chunks.join('') + decoder.decode()
      const remaining = limit - bytes
      if (value.byteLength > remaining) {
        if (response.ok) throw new SyntaxError('BRouter response exceeds the graph size limit')
        return chunks.join('') + decoder.decode(value.subarray(0, remaining))
      }
      bytes += value.byteLength
      chunks.push(decoder.decode(value, { stream: true }))
      if (!response.ok && bytes === limit) return chunks.join('') + decoder.decode()
    }
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function roundedPoint([lon, lat]: [number, number]): [number, number] {
  return [Number(lon.toFixed(6)), Number(lat.toFixed(6))]
}

function isPrivateWaypoint(point: [number, number], zones?: PrivacyZone[] | null): boolean {
  const rounded = roundedPoint(point)
  return !!zones?.some((zone) =>
    isPointInsidePrivacyZone(point, zone) || isPointInsidePrivacyZone(rounded, zone)
  )
}

export type SingleRouteResult = RouteResult

/**
 * 将用户设置的避让点过滤（仅保留途经点外接矩形附近）并格式化为 BRouter `nogos` 查询参数。
 */
export function formatNogosParam(waypoints: [number, number][], nogos?: readonly NogoPoint[], minimumRadiusM = 20): string {
  if (!nogos?.length || waypoints.length === 0) return ''
  let minLon = Infinity
  let minLat = Infinity
  let maxLon = -Infinity
  let maxLat = -Infinity
  for (const [lon, lat] of waypoints) {
    if (lon < minLon) minLon = lon
    if (lat < minLat) minLat = lat
    if (lon > maxLon) maxLon = lon
    if (lat > maxLat) maxLat = lat
  }
  const pad = 1.2
  const filtered = nogos.filter(
    (n) =>
      Number.isFinite(n.lon) &&
      Number.isFinite(n.lat) &&
      n.lon >= minLon - pad &&
      n.lon <= maxLon + pad &&
      n.lat >= minLat - pad &&
      n.lat <= maxLat + pad
  )
  if (filtered.length === 0) return ''
  return filtered
    .slice(0, 64)
    .map((n) => `${n.lon.toFixed(6)},${n.lat.toFixed(6)},${Math.max(minimumRadiusM, Math.round(n.radiusM || 120))}`)
    .join('|')
}

interface MatchedRoutePoint {
  index: number
  distanceM: number
  point: [number, number]
  segmentEnd: number
}

function matchRouteWaypoints(coords: Coord[], waypoints: [number, number][], radiusM = WAYPOINT_SNAP_RADIUS_M): MatchedRoutePoint[] | undefined {
  if (coords.length < 2 || waypoints.length < 2) return
  const start = coords[0]
  const end = coords[coords.length - 1]
  const from = waypoints[0]
  const to = waypoints[waypoints.length - 1]
  const startDistance = fastHaversineMeters(from[0], from[1], start[0], start[1])
  const endDistance = fastHaversineMeters(to[0], to[1], end[0], end[1])
  if (startDistance > radiusM || endDistance > radiusM) return

  const matches: MatchedRoutePoint[] = [{ index: 0, segmentEnd: 1, distanceM: startDistance, point: [start[0], start[1]] }]
  const interior = projectBends(coords, waypoints.slice(1, -1), radiusM)
  if (!interior) return
  matches.push(...interior)
  matches.push({ index: coords.length - 1, segmentEnd: coords.length - 1, distanceM: endDistance, point: [end[0], end[1]] })
  return matches
}

function waypointSpan(coordinates: Coord[], stops: MatchedRoutePoint[], span: number): Coord[] {
  const from = stops[span], to = stops[span + 1]
  return [from.point, ...coordinates.slice(from.segmentEnd, to.segmentEnd), to.point]
}

function findEndpointRevisit(
  coordinates: Coord[],
  waypoint: [number, number],
  originalSnapM: number
): { point: [number, number]; travelledM: number } | undefined {
  // Look for the same endpoint after the route has travelled beyond a simple access connection.
  const minimumTravelM = WAYPOINT_SNAP_RADIUS_M * 2
  let travelledM = 0
  for (let i = 1; i < coordinates.length; i++) {
    const from = coordinates[i - 1]
    const to = coordinates[i]
    const lengthM = fastHaversineMeters(from[0], from[1], to[0], to[1])
    if (travelledM + lengthM <= minimumTravelM) {
      travelledM += lengthM
      continue
    }
    const start = interpolateRouteCoordinate(from, to, (minimumTravelM - travelledM) / lengthM)
    const remaining = [start, ...coordinates.slice(i)]
    const match = computeDistanceAlongRouteMeters([{ coordinates: remaining }], ...waypoint)
    const { snappedLon, snappedLat } = match
    const offsetM = fastHaversineMeters(waypoint[0], waypoint[1], snappedLon, snappedLat)
    const first = coordinates[0]
    if (offsetM > originalSnapM + 1 || offsetM < 1 ||
        (match.segmentEndIndex === remaining.length - 1 && match.fraction === 1) ||
        fastHaversineMeters(first[0], first[1], snappedLon, snappedLat) < 1) return
    return { point: [snappedLon, snappedLat], travelledM: minimumTravelM + match.distanceM }
  }
}

function markNationalRoadParts(parts: RoutePart[], anchors: MatchedRoutePoint[], refs: (string | undefined)[]): RoutePart[] {
  const output: RoutePart[] = []
  for (const part of parts) {
    for (const [i, roadRef] of refs.entries()) {
      const startIndex = Math.max(part.startIndex, anchors[i].index)
      const endIndex = Math.min(part.endIndex, anchors[i + 1].index)
      if (endIndex <= startIndex) continue
      const previous = output[output.length - 1]
      if (previous?.endIndex === startIndex && previous.roadRef === roadRef && previous.source === part.source &&
          previous.profile === part.profile && previous.warning === part.warning && previous.gradeUnknown === part.gradeUnknown &&
          previous.gradeCorrected === part.gradeCorrected) {
        previous.endIndex = endIndex
      } else {
        output.push({ ...part, startIndex, endIndex, roadRef })
      }
    }
  }
  return output
}

/**
 * 基于 BRouter 返回的逐段 `messages` WayTags 与 3D 高程序列审计路线风险：
 * 只将道路标签关联到能在坐标序列中定位的段，避免把主线禁令套到相邻车道。
 */
function mapRouteRows(
  gj: GeoJSON.FeatureCollection | null | undefined,
  coords: Coord[],
  local = false
): { rows: (StructureAuditRow | null)[]; complete: boolean } {
  const rawMessages = (gj?.features?.[0]?.properties as { messages?: unknown } | undefined)?.messages
  if (coords.length < 2 || !Array.isArray(rawMessages)) return { rows: [], complete: false }
  const rows: (StructureAuditRow | null)[] = []
  let cursor = 0
  let lost = false
  let complete = true
  const blocks: [number, number, number, number][] = []
  const blockSize = 64
  const outside = (start: number, lon: number, lat: number) => {
    const index = start / blockSize
    if (!blocks[index]) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (let i = start; i < Math.min(start + blockSize, coords.length); i++) {
        const [x, y] = coords[i]
        minX = Math.min(minX, x)
        minY = Math.min(minY, y)
        maxX = Math.max(maxX, x)
        maxY = Math.max(maxY, y)
      }
      blocks[index] = [minX, minY, maxX, maxY]
    }
    const [x0, y0, x1, y1] = blocks[index]
    if (lat < y0 - .00004 || lat > y1 + .00004) return true
    const dx = .00004 / Math.cos(lat * Math.PI / 180)
    return Math.abs(lon) < 180 - dx && (lon < x0 - dx || lon > x1 + dx)
  }
  for (let r = 1; r < rawMessages.length; r++) {
    const message = rawMessages[r]
    const [rawLon, rawLat, , rawDistance] = Array.isArray(message) ? message : []
    const distM = Number(rawDistance)
    const endLon = Number(rawLon) / 1e6
    const endLat = Number(rawLat) / 1e6
    if (distM === 0) continue
    let end = -1
    if (Number.isFinite(endLon) && Number.isFinite(endLat)) {
      let closestM = 4
      // Stay on the first visit. A later return along the same road may have a
      // closer rounded vertex, but it belongs to a different audit row.
      for (let j = cursor + 1; j < coords.length; j++) {
        if (end < 0 && j % blockSize === 0 && j - cursor > blockSize && outside(j, endLon, endLat)) {
          j += blockSize - 1
          continue
        }
        const distanceM = fastHaversineMeters(coords[j][0], coords[j][1], endLon, endLat)
        if (end >= 0 && distanceM > 4) break
        if (distanceM < closestM) {
          end = j
          closestM = distanceM
          if (distanceM < 0.15) break
        }
      }
    }
    if (end < 0) {
      complete = false
      lost = true
      rows.push(null)
      continue
    }
    const tags = Array.isArray(message) ? String(message[9] ?? '').trim() : ''
    if (!lost && tags && distM > 0) {
      const nodeTags = Array.isArray(message) && typeof message[10] === 'string' ? message[10] : undefined
      const structureSlope = local ? Number(/(?:^|\s)roadplan:structure_grade=(\S+)/.exec(tags)?.[1]) : NaN
      rows.push({ distM, tags, nodeTags, slice: coords.slice(cursor, end + 1),
        ...(local && /(?:^|\s)roadplan:portal_grade_unknown=1(?=\s|$)/.test(tags) ? { gradeUnknown: true } : {}),
        ...(Number.isFinite(structureSlope) ? { structureSlope } : {}) })
    } else {
      complete = false
      rows.push(null)
    }
    lost = false
    cursor = end
  }
  let unaudited = 0
  for (let i = cursor + 1; i < coords.length && unaudited <= 4; i++) {
    unaudited += fastHaversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1])
  }
  return {
    rows,
    complete: complete && rows.length > 0 && unaudited <= 4
  }
}

function prepareRouteElevations(rows: (StructureAuditRow | null)[], raw: Coord[], inputParts: RoutePart[]) {
  const coordinates = raw.slice()
  const rowStarts = new Int32Array(rows.length).fill(-1)
  const unknown = new Set<number>(), corrected = new Set<number>()
  let cursor = 0
  let roadEnd = -1
  let span: { kind: 'bridge' | 'tunnel'; entrance: number; exit: number; hasEntrance: boolean; slope?: number } | undefined

  const finish = (hasExit: boolean) => {
    if (!span) return
    const { entrance, exit, hasEntrance, slope } = span
    span = undefined
    const firstHeight = coordinates[entrance][2], lastHeight = coordinates[exit][2]
    const startHeight = isValidElevation(firstHeight) ? firstHeight : undefined
    const endHeight = isValidElevation(lastHeight) ? lastHeight : undefined
    const complete = hasEntrance && hasExit && startHeight !== undefined && endHeight !== undefined
    if ((!complete && slope === undefined) || (startHeight === undefined && endHeight === undefined)) {
      // A route may start or end on the structure, before reaching its real boundary.
      for (let i = entrance + Number(hasEntrance); i <= exit - Number(hasExit); i++) {
        const [lon, lat] = coordinates[i]
        coordinates[i] = [lon, lat]
      }
      return
    }
    const length = computeGeodesicLengthMeters(coordinates.slice(entrance, exit + 1))
    if (length === 0) return
    const grade = complete ? (endHeight - startHeight) / length : slope!
    // The local engine can resolve the physical portals beyond the selected waypoints.
    const startFromExit = !hasEntrance && hasExit && endHeight !== undefined
    const base = startFromExit ? endHeight - grade * length : (startHeight ?? endHeight! - grade * length)
    const reliable = isValidElevation(base) && isValidElevation(base + grade * length) &&
      (Math.abs(grade) <= 0.35 || Math.abs(grade * length) <= 1.5)
    let distance = 0
    for (let i = entrance; i <= exit; i++) {
      const [lon, lat] = coordinates[i]
      if (i > entrance) {
        const previous = coordinates[i - 1]
        distance += fastHaversineMeters(previous[0], previous[1], lon, lat)
        if (reliable) corrected.add(i)
      }
      if ((i !== entrance || !hasEntrance || startHeight === undefined) && (i !== exit || !hasExit || endHeight === undefined)) {
        coordinates[i] = [lon, lat, base + grade * distance]
      }
    }
  }

  for (const [index, row] of rows.entries()) {
    const expected = cursor + (row?.slice.length ?? 0) - 1
    const tail = row && row.slice.length >= 2 ? row.slice.at(-1) : undefined
    const end = !tail ? -1 : raw[expected] === tail ? expected : raw.indexOf(tail, cursor + 1)
    const start = end - (row?.slice.length ?? 0) + 1
    const first = row?.slice[0], matched = raw[start]
    const matchesStart = first && matched && (first === matched || start === cursor &&
      fastHaversineMeters(first[0], first[1], matched[0], matched[1]) <= ROUTE_CHUNK_JOIN_M)
    if (!row || end < 0 || start < cursor || !matchesStart) {
      finish(false)
      roadEnd = -1
      continue
    }
    cursor = end
    rowStarts[index] = start
    if (row.gradeUnknown) for (let i = start + 1; i <= end; i++) unknown.add(i)
    const tags = parseTags(row.tags)
    const isRoad = !tags.has('direct_segment') && tags.get('route') !== 'ferry'
    const kind = isRoad ? structureKind(tags) : undefined
    const connected = roadEnd === start
    if (span && (span.kind !== kind || span.slope !== row.structureSlope || !connected)) finish(isRoad && connected)
    if (kind) {
      if (span) span.exit = end
      else span = { kind, entrance: start, exit: end, hasEntrance: connected, slope: row.structureSlope }
    }
    roadEnd = isRoad ? end : -1
  }
  finish(false)
  const parts = markGradeParts(inputParts, unknown, corrected)
  const unknownGrades = unknownGradeEdges(parts)
  const cleaned = cleanElevations(coordinates, unknownGrades)
  // Chunk rows can be shared by memoized solves. Align only this result's slices.
  for (const [index, row] of rows.entries()) {
    const start = rowStarts[index]
    if (row && start >= 0 && row.slice.some((p, i) => p !== cleaned[start + i])) {
      rows[index] = { ...row, slice: cleaned.slice(start, start + row.slice.length) }
    }
  }
  return { coordinates: cleaned, parts, unknownGrades }
}

function hasRouteElevationGaps(coordinates: Coord[], parts: RoutePart[]): boolean {
  return parts.some(({ source, startIndex, endIndex, gradeUnknown }) => {
    if (source === 'direct') return false
    if (gradeUnknown) return true
    for (let i = startIndex; i <= endIndex; i++) if (!isValidElevation(coordinates[i][2])) return true
    return false
  })
}

function routeGain(coordinates: Coord[], unknown?: ReadonlySet<number>) {
  const gain = computeElevationGain(coordinates, 0, coordinates.length - 1, unknown)
  return { ascentM: Math.round(gain.ascentM), descentM: Math.round(gain.descentM) }
}

function markGradeParts(parts: RoutePart[], unknown: ReadonlySet<number>, corrected: ReadonlySet<number>): RoutePart[] {
  if (!unknown.size && !corrected.size) return parts
  return parts.flatMap((part) => {
    if (part.source === 'direct') return [part]
    const runs: RoutePart[] = []
    for (let end = part.startIndex + 1; end <= part.endIndex; end++) {
      const gradeUnknown = unknown.has(end) ? true : undefined
      const gradeCorrected = !gradeUnknown && corrected.has(end) ? true : undefined
      const previous = runs.at(-1)
      if (previous && previous.gradeUnknown === gradeUnknown && previous.gradeCorrected === gradeCorrected) previous.endIndex = end
      else runs.push({ ...part, startIndex: end - 1, endIndex: end, gradeUnknown, gradeCorrected })
    }
    return runs
  })
}

export function auditRouteRisks(
  gj: GeoJSON.FeatureCollection | null | undefined,
  coords: Coord[],
  _acceptedSegments?: FootprintSegment[]
): { risks: RouteRiskSegment[]; needsManualVerify: boolean; riskSummary?: string } {
  const { rows } = mapRouteRows(gj, coords)
  const { coordinates, unknownGrades } = prepareRouteElevations(rows, coords, [
    { startIndex: 0, endIndex: coords.length - 1, source: 'online-brouter' }
  ])
  return auditMappedRoute(rows, coordinates, undefined, false, unknownGrades)
}

type RouteSpanResult = SingleRouteResult & {
  graphFailure?: ProviderRoadFailure
  auditRows?: (StructureAuditRow | null)[]
  accessDataMissing?: boolean
  reviewWindows?: ReviewWindow[]
  deniedSailing?: boolean
  dynamicSnap?: boolean
  objective?: 'distance' | 'major' | 'climb'
  elevationSource?: string
}

const matchRoutedStops = (route: RouteSpanResult, points: [number, number][]) =>
  matchRouteWaypoints(route.coordinates, points, route.dynamicSnap ? MAX_DYNAMIC_SNAP_M : WAYPOINT_SNAP_RADIUS_M)

function shapeRetraces(route: RouteSpanResult, points: [number, number][], shapes?: number[]) {
  if (!shapes?.length || route.blockedByProhibition || route.routingIssue?.code === 'blocked-ferry' ||
      route.risks?.some(risk => risk.access === 'prohibited') ||
      route.auditRows?.some(row => row && taggedAccess(parseTags(row.tags)) === 'prohibited') ||
      !matchRoutedStops(route, points)) return []
  return measureRetraces(route.coordinates, points.slice(1, -1), route.parts, shapes)
}

const crossingAudits = new WeakMap<RouteSpanResult, RouteRiskSegment[]>()
function unmarkedCrossings(route: RouteSpanResult): RouteRiskSegment[] {
  let crossings = crossingAudits.get(route)
  if (!crossings) {
    crossings = auditUnmarkedCrossings(route.auditRows ?? [], route.risks)
    crossingAudits.set(route, crossings)
  }
  return crossings
}

function exposedTunnels(route: RouteSpanResult) {
  return unmarkedCrossings(route).filter((risk) => risk.kind === 'tunnel' && risk.access === 'unverified' && risk.highMotorExposure)
}

function avoidsExposedTunnels(base: RouteSpanResult, tunnels: RouteRiskSegment[], route: RouteSpanResult) {
  if (!tunnels.length || route.coordinates === base.coordinates || route.distanceM > safetyDetourLimit(base.distanceM) ||
      unknownBoarding(route) || exposedTunnels(route).length) return false
  return tunnels.every(({ coordinates }) => !usesRestrictedCarriageway(coordinates, route.coordinates) &&
    !usesRestrictedCarriageway([...coordinates].reverse(), route.coordinates))
}

function auditedGraphRoute(route: RouteSpanResult) {
  return (route.source === 'local-brouter' || route.source === 'online-brouter') &&
    !!route.auditRows?.length && !route.accessDataMissing && route.parts?.every((p) => p.source === route.source)
}

function completeGraphRoute(route: RouteSpanResult) {
  return auditedGraphRoute(route) && !route.auditIncomplete && !route.parts?.some((p) => p.gradeUnknown) &&
    route.coordinates.every((p) => isValidElevation(p[2]))
}

function reviewCrossingGeometry(route: RouteSpanResult): RouteSpanResult {
  const risks = route.risks ?? []
  const prohibited = risks.filter(({ kind, access }) => access === 'prohibited' && (kind === 'bridge' || kind === 'tunnel'))
  if (prohibited.length) {
    return { ...directResult([], `${prohibited[0].label}，未找到确认可骑的绕行路线，仅可保存草稿`), risks: prohibited,
      needsManualVerify: true, blockedByProhibition: true, routingIssue: { code: 'blocked-crossing' } }
  }
  if (route.coordinates.length < 2) return route
  const unmarked = unmarkedCrossings(route)
  if (!unmarked.length) return route
  const first = unmarked[0]
  const warning = [route.warning, `${first.label}，${first.requiresExportReview ? '导出导航前请人工核验' : '仅保存草稿'}`]
    .filter(Boolean).join('。')
  return { ...route, warning, needsManualVerify: true, risks: [...risks, ...unmarked] }
}

function describeWaypointSnaps(route: RouteSpanResult, waypoints: [number, number][]): RouteSpanResult {
  const moved = matchRoutedStops(route, waypoints)?.flatMap(({ distanceM }, i) => distanceM >= WAYPOINT_SNAP_NOTICE_M
    ? [`第 ${i + 1} 个路线点吸附到约 ${Math.round(distanceM)} 米外的可骑道路`] : [])
  if (!moved?.length) return route
  return { ...route, warning: [route.warning, ...moved].filter(Boolean).join('。') }
}

class PublicGraphLimit extends Error {}

class OnlineFailure extends Error {
  constructor(message: string, readonly check: BRouterOnlineCheck, readonly uploading: boolean) {
    super(message)
  }
}

function parseProfileId(body: string): string {
  const { error, profileid } = JSON.parse(body)
  if (error || !validProfileId(profileid)) {
    throw new Error('BRouter rejected the custom profile')
  }
  return profileid
}

function recordFailure(attempt: BRouterAttempt | undefined, error: unknown) {
  if (!attempt || !(error instanceof OnlineFailure)) return
  const { outcome, httpStatus, retryAt } = error.check
  if (attempt.retryAt && !retryAt) return
  attempt.result = error.uploading && outcome !== 'timeout' ? 'upload' : outcome
  attempt.httpStatus = httpStatus
  attempt.retryAt = retryAt
}

// A recorded track can cross a protected area between the sampled anchors.
type RouteInput = RouteComputeOptions & { privateTrack?: true }

interface RouteSearchOptions extends RouteComputeOptions {
  graphScope?: string
  preview?: boolean
  onlineAttempt?: BRouterAttempt
  restrictedRoadNogos?: NogoPoint[]
  background?: boolean
  snapWaypoints?: boolean
  workerScope?: number
  onlineBase?: string
  deadlines?: ReturnType<typeof onlineDeadlines>
  publicGraphs?: { remaining: number; limited: boolean; requiredFailure?: BRouterAttempt['result']; signal: AbortSignal; replies: Map<string, Promise<GeoJSON.FeatureCollection>> }
  requiredStrategy?: boolean
  /** Only speculative probes yield the last public slots to pending endpoint proofs. */
  reserveEndpoints?: boolean
  onlineAllowed?: boolean
  providerQueryCache?: CyclingQueryCache
  phase?: 'first' | 'review'
  timings?: RouteTimings
  localSolves?: Map<string, Promise<RouteSpanResult>>
  strictBikeAccess?: boolean
  missingTile?: (name: string) => void
}

const strategyProfile = 'cycling-distance'
function passageParameters(value?: PassagePreferences): string {
  const { river, mountain } = normalizePassagePreferences(value)
  // The Java profile cache sums parameter hashes, so swapping two enum
  // values must not produce another valid combination with the same key.
  const ferry = { bridge: 0, balanced: 10, ferry: 20 }[river]
  const tunnel = { balanced: 0, tunnel: 100, pass: 200 }[mountain]
  return `&profile:roadplan_ferry_pref=${ferry}&profile:roadplan_tunnel_pref=${tunnel}`
}
const roadProfiles = { 'cycle-main': 'cycling-main-road', 'cycle-frontage': 'cycling-frontage-first' } as const
function profileFor(mode: RoutingMode) {
  return mode === 'cycle-shortest' || mode === 'cycle-low-climb' ? strategyProfile :
    roadProfiles[mode === 'cycle-main' ? mode : 'cycle-frontage']
}
const engineObjective = (mode: RoutingMode) => mode === 'cycle-shortest' ? 'distance' :
  mode === 'cycle-main' ? 'major' : mode === 'cycle-low-climb' ? 'climb' : undefined

const complementaryMode = (mode: CyclingMode): CyclingMode =>
  mode === 'cycle-main' || mode === 'cycle-shortest' ? 'cycle-frontage' : 'cycle-main'

const unknownBoarding = (route: RouteSpanResult) => route.parts?.some((p) => p.ferry?.bicycle === 'unknown') ? 1 : 0
function compareAuditedClimbs(a: RouteSpanResult, b: RouteSpanResult): number {
  const knownA = !!completeGraphRoute(a) && Number.isFinite(a.ascentM)
  const knownB = !!completeGraphRoute(b) && Number.isFinite(b.ascentM)
  return knownA && knownB && a.elevationSource && a.elevationSource === b.elevationSource
    ? a.ascentM - b.ascentM : Number(knownB) - Number(knownA)
}

function compareAuditedRoutes(a: RouteSpanResult, b: RouteSpanResult, mode: CyclingMode): number {
  return Number(a.distanceM > ROUTE_LEG_LIMIT_M) - Number(b.distanceM > ROUTE_LEG_LIMIT_M) ||
    unknownBoarding(a) - unknownBoarding(b) ||
    (mode === 'cycle-low-climb' ? compareAuditedClimbs(a, b) : 0) ||
    a.distanceM - b.distanceM
}

type ReviewCandidate = { route: RouteSpanResult; crossing?: Coord[]; meta: Omit<RouteAlternative, 'path' | 'anchor'> }
interface CrossingReview {
  window: ReviewWindow
  review: RouteReview
  provider: RouteReviewOption[]
  section: number
  originalOptions: boolean
  bypassedPortions?: Coord[][]
}
interface ReviewedRestriction {
  risk: RouteRiskSegment
  nogo: NogoPoint
  needsAccessCheck: boolean
}

function reviewKey(window: ReviewWindow): string {
  const line = window.crossing ?? window.coordinates
  return JSON.stringify([window.reason, window.kind, window.waypointSpan, window.roadEvidence, reviewEndpoints(window.coordinates), line.map(([lon, lat]) => [lon, lat])])
}

// The official policy can span several graph pieces with and without tunnel/bridge
// tags. Query its two real approaches once, retaining the access audit on each piece.
function policyReviewRisks(road: Coord[], risks: RouteRiskSegment[]): RouteRiskSegment[] {
  const result: RouteRiskSegment[] = []
  for (const risk of risks) {
    const prior = result.at(-1)
    if (prior?.sourceUrl && prior.sourceUrl === risk.sourceUrl && prior.kind === risk.kind) {
      const end = prior.coordinates.at(-1)!, start = risk.coordinates[0]
      if (fastHaversineMeters(end[0], end[1], start[0], start[1]) <= 20) {
        const first = prior.coordinates[0], last = risk.coordinates.at(-1)!
        const joined = sharedReviewSection(road, [[first[0], first[1]], [last[0], last[1]]])
        if (joined) {
          const info = risk.access === 'prohibited' ? risk : prior
          result[result.length - 1] = { ...info, coordinates: joined, distanceM: Math.round(computeGeodesicLengthMeters(joined)) }
          continue
        }
      }
    }
    result.push(risk)
  }
  return result
}

// A ferry or local provider route can pass through a circle or polygon without
// placing a vertex inside it. Check entire edges before adopting provider geometry.
function conflictsWithRouteLimits(line: Coord[], nogos: NogoPoint[], zones: PrivacyZone[] | undefined): boolean {
  if (line.length < 2) return true
  const crossesCircle = (lon: number, lat: number, radius: number) => line.slice(1).some((b, index) => {
    const a = line[index]
    return pointToSegmentMeters(lon, lat, a[0], a[1], b[0], b[1]) <= radius
  })
  if (nogos.some(({lon, lat, radiusM}) => crossesCircle(lon, lat, radiusM))) return true
  return zones?.some((zone) => {
    if (!zone.enabled || !zone.coordinates.length) return false
    if (zone.shapeType === 'circle') return crossesCircle(zone.coordinates[0][0], zone.coordinates[0][1], zone.radiusM)
    const ring = zone.coordinates
    if (ring.length < 3) return false
    return booleanIntersects(lineString(line), polygon([[...ring, ring[0]]]))
  }) ?? false
}


function mainRoadStructureEnds(rows?: RouteSpanResult['auditRows']): Set<Coord> {
  const ends = new Set<Coord>()
  for (const row of rows ?? []) {
    if (!row || !/(?:^|\s)highway=(?:trunk|primary|secondary|tertiary)(?:\s|$)/.test(row.tags) ||
        !/(?:^|\s)(?:bridge|tunnel)=(?!no(?:\s|$))\S+/.test(row.tags)) continue
    for (const end of row.slice.slice(1)) ends.add(end)
  }
  return ends
}

function directResult(coordinates: Coord[], warning?: string): SingleRouteResult {
  return {
    coordinates,
    distanceM: Math.round(computeGeodesicLengthMeters(coordinates)),
    ascentM: 0,
    descentM: 0,
    source: 'direct',
    warning
  }
}

/**
 * 正式算路优先使用已有路网。缺图时先尝试在线 BRouter，预览始终在本机求解。
 */
export class BRouterService {
  private baseDir: string
  private profilesDir: string
  private readonly backupSettingsPath: string
  private backupUrl?: string
  private probing = false
  private startupJob?: Promise<void>
  private readonly startupChecks: StartupRoutingCheck[] = []
  private nextProbeAt = 0
  private readonly onlineChecks = new Map<string, BRouterOnlineCheck>()
  private readonly uploadedProfiles: OnlineProfileCache
  private readonly transientFailures = new Map<string, number>()
  private lastRecoveryAt = 0
  private readonly graphResponses = new Map<string, { data: GeoJSON.FeatureCollection; bytes: number; expires: number }>()
  private graphResponseBytes = 0
  private readonly localMisses = new Map<string, number>()
  private readonly roadCandidates = new Map<string, { expires: number; route: RouteSpanResult }>()
  private readonly profileUploads = new Map<string, Promise<string>>()
  private proc: ChildProcess | null = null
  private localRunning = false
  private localStartJob?: Promise<BRouterStatus>
  private localStopJob?: Promise<void>
  private previewAbort: AbortController | null = null
  private readonly slowPreviewAnchors = new Map<string, number>()
  private activeRouteControllers = new Map<string | symbol, AbortController>()
  private routingInFlight = 0
  private readonly backgroundReviews = new Map<string, AbortController>()
  private activeReviewSlots = 0
  private routingWaiters: { wake: () => void; background: boolean; review: boolean }[] = []
  private readonly offlineOnly = process.argv.includes('--offline-routing')
  private readonly tiles?: BRouterTileCache
  private port = LOCAL_PORT
  private closing = false

  constructor(userDataDir: string, profilesDir: string, private nationalRoads?: NationalRoadSource,
    private readonly native?: HistoricalWorker, private readonly bundled?: string) {
    this.baseDir = path.join(userDataDir, 'brouter')
    this.profilesDir = profilesDir
    this.uploadedProfiles = new OnlineProfileCache(bundled ? this.baseDir : undefined)
    if (bundled) this.tiles = new BRouterTileCache(this.getSegmentsDir(), path.join(bundled, 'segments4'),
      path.join(bundled, 'profiles2', 'lookups.dat'))
    this.backupSettingsPath = path.join(this.baseDir, 'online-settings.json')
    try {
      const settings = JSON.parse(fs.readFileSync(this.backupSettingsPath, 'utf8'))
      if (typeof settings?.backupUrl === 'string') this.backupUrl = normalizeBRouterBackupUrl(settings.backupUrl)
    } catch {
      // An empty profile starts with the public service.
    }
  }

  // Keep only raw, successful graph replies. Every reuse rechecks snaps,
  // elevation, access and private avoidances under the new strategy.
  private graphReply(key: string, read: boolean): GeoJSON.FeatureCollection | undefined {
    const hit = this.graphResponses.get(key)
    if (!hit) return
    this.graphResponses.delete(key)
    if (read && hit.expires > Date.now()) {
      this.graphResponses.set(key, hit)
      // extractLineCoords always copies every tuple before a route can mutate it.
      return hit.data
    }
    this.graphResponseBytes -= hit.bytes
  }

  private rememberGraph(key: string, data: GeoJSON.FeatureCollection, chars: number): void {
    if (!chars || chars > 2 * 1024 * 1024) return
    const bytes = 4 * chars + 512
    this.graphReply(key, false)
    this.graphResponses.set(key, { data, bytes, expires: Date.now() + 10 * 60_000 })
    this.graphResponseBytes += bytes
    while (this.graphResponseBytes > 20 * 1024 * 1024 || this.graphResponses.size > 64) {
      this.graphReply(this.graphResponses.keys().next().value!, false)
    }
  }

  async setOnlineBackup(value: unknown): Promise<BRouterStatus> {
    if (typeof value !== 'string') throw new Error('请输入备用 BRouter 地址')
    const input = value.trim()
    const backupUrl = normalizeBRouterBackupUrl(input)
    if (input && !backupUrl) throw new Error('请输入独立的 HTTPS BRouter 地址，或本机 HTTP 地址')
    if (backupUrl !== this.backupUrl) {
      fs.mkdirSync(this.baseDir, { recursive: true })
      const pendingPath = this.backupSettingsPath + '.tmp'
      try {
        fs.writeFileSync(pendingPath, JSON.stringify({ backupUrl }), 'utf8')
        fs.renameSync(pendingPath, this.backupSettingsPath)
      } finally {
        fs.rmSync(pendingPath, { force: true })
      }
      if (this.backupUrl) this.onlineChecks.delete(this.backupUrl)
      this.backupUrl = backupUrl
    }
    return this.getStatus()
  }

  private getJarPath(): string {
    return path.join(this.bundled ?? this.baseDir, 'brouter.jar')
  }

  private getLookupsPath(): string {
    return path.join(this.baseDir, 'profiles2', 'lookups.dat')
  }

  private getSegmentsDir(): string {
    return path.join(this.baseDir, 'segments4')
  }

  private getJavaPath(): string {
    return this.bundled ? path.join(this.bundled, 'jre', 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : 'java'
  }

  private bundledSegments(): string[] {
    if (!this.bundled) return []
    const dir = path.join(this.bundled, 'segments4')
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter(isBRouterTileName).sort() : []
  }

  private async prepareBundledRuntime(): Promise<void> {
    const { bundled, tiles } = this
    if (!bundled || !tiles) return
    await Promise.all([
      copyRuntimeSeed(path.join(bundled, 'profiles2', 'lookups.dat'), this.getLookupsPath()),
      ...this.bundledSegments().map(async name => {
        const source = await tiles.find(name)
        if (!source) throw new Error(`内置离线路网 ${name} 校验失败`)
        const target = path.join(this.getSegmentsDir(), name)
        if (source !== target) await copyRuntimeSeed(source, target, true)
      })
    ])
  }

  async checkJava(): Promise<{ available: boolean; version: string | null }> {
    if (this.bundled) {
      try {
        const metadata = fs.readFileSync(path.join(this.bundled, 'jre', 'release'), 'utf8')
        return { available: fs.existsSync(this.getJavaPath()), version: /^JAVA_VERSION="([^"]+)"/m.exec(metadata)?.[1] ?? null }
      } catch {
        return { available: false, version: null }
      }
    }
    try {
      const { stderr, stdout } = await execFileAsync(this.getJavaPath(), ['-version'], { timeout: 5000 })
      const out = `${stdout}\n${stderr}`
      const match = out.match(/version\s+"([^"]+)"/)
      return { available: true, version: match ? match[1] : out.split('\n')[0].trim() }
    } catch {
      return { available: false, version: null }
    }
  }

  async getStatus(): Promise<BRouterStatus> {
    const [java, workerStats, cache] = await Promise.all([this.checkJava(), this.native?.stats(), this.tiles?.getStatus()])
    const jarInstalled = fs.existsSync(this.getJarPath()) &&
      fs.existsSync(this.bundled ? path.join(this.bundled, 'profiles2', 'lookups.dat') : this.getLookupsPath())
    const segDir = this.getSegmentsDir()
    const installedSegments = fs.existsSync(segDir)
      ? fs.readdirSync(segDir).filter((f) => f.endsWith('.rd5'))
      : []

    return {
      javaAvailable: java.available,
      javaVersion: java.version,
      jarInstalled,
      localRunning: this.localRunning,
      localUrl: `http://${LOCAL_HOST}:${this.port}/brouter`,
      installedSegments: [...new Set([...installedSegments, ...this.bundledSegments()])].sort(),
      bundledSegments: this.bundledSegments(),
      cache,
      routingBackend: this.native?.available ? 'go' : 'electron',
      workerStats,
      online: {
        startupChecks: [...this.startupChecks],
        publicUrl: resolveOnlineBRouterUrl(),
        publicCheck: this.onlineChecks.get(resolveOnlineBRouterUrl()),
        backupUrl: this.backupUrl,
        backupCheck: this.backupUrl ? this.onlineChecks.get(this.backupUrl) : undefined
      }
    }
  }

  async setTileCacheLimit(limit: unknown): Promise<BRouterStatus> {
    await this.tiles?.setLimitMiB(limit)
    return this.getStatus()
  }

  async deleteCachedTile(name: unknown): Promise<BRouterStatus> {
    if (typeof name !== 'string' || !isBRouterTileName(name)) throw new Error('无效的离线路网边块名称')
    await this.tiles?.delete(name)
    return this.getStatus()
  }

  async clearCachedTiles(): Promise<BRouterStatus> {
    await this.tiles?.clear()
    return this.getStatus()
  }

  async installBRouterJar(): Promise<BRouterStatus> {
    if (this.bundled) return this.startLocalServer()
    fs.mkdirSync(this.baseDir, { recursive: true })
    fs.mkdirSync(this.getSegmentsDir(), { recursive: true })
    fs.mkdirSync(path.join(this.baseDir, 'profiles2'), { recursive: true })

    const res = await fetchWithProxy(BROUTER_RELEASE_ZIP)
    if (!res.ok) {
      throw new Error(`下载 BRouter 官方包失败 (${res.status})`)
    }
    const bytes = Buffer.from(await res.arrayBuffer())
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== BROUTER_RELEASE_SHA256) {
      throw new Error('BRouter 官方包校验失败，请重试下载')
    }
    const zip = await JSZip.loadAsync(bytes)
    const profileDir = path.join(this.baseDir, 'profiles2')
    const profilePrefix = `${BROUTER_RELEASE}/profiles2/`
    const jar = zip.file(`${BROUTER_RELEASE}/${BROUTER_RELEASE}-all.jar`)
    const lookups = zip.file(`${profilePrefix}lookups.dat`)
    if (!jar || !lookups) throw new Error('BRouter 官方包缺少引擎或路网标签字典')
    const [jarBytes, lookupBytes] = await Promise.all([jar.async('nodebuffer'), lookups.async('nodebuffer')])
    for (const file of Object.values(zip.files)) {
      if (file.dir || !file.name.startsWith(profilePrefix)) continue
      const name = file.name.slice(profilePrefix.length)
      if (name !== path.basename(name) || !name.endsWith('.brf')) continue
      fs.writeFileSync(path.join(profileDir, name), await file.async('nodebuffer'))
    }
    this.syncLocalProfiles(profileDir)
    fs.writeFileSync(this.getLookupsPath(), lookupBytes)
    fs.writeFileSync(this.getJarPath(), jarBytes)

    return this.getStatus()
  }

  private syncLocalProfiles(profDir: string): void {
    fs.mkdirSync(profDir, { recursive: true })
    for (const name of [strategyProfile, ...Object.values(roadProfiles)]) {
      const file = name + '.brf'
      fs.writeFileSync(path.join(profDir, file), this.readBrf(file), 'utf8')
    }
    // Only remove the four variants previously generated by this application.
    for (const base of Object.values(roadProfiles)) {
      for (const suffix of ['-flat.brf', '-climber.brf']) {
        try { fs.unlinkSync(path.join(profDir, base + suffix)) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('旧版骑行策略暂未清理', base + suffix)
        }
      }
    }
  }

  async downloadSegment(segmentName: string): Promise<BRouterStatus> {
    if (this.tiles) {
      await this.tiles.ensure(segmentName)
      return this.getStatus()
    }
    const safeName = path.basename(segmentName)
    if (!safeName.endsWith('.rd5')) {
      throw new Error('仅支持下载 .rd5 路由网格文件')
    }
    fs.mkdirSync(this.getSegmentsDir(), { recursive: true })
    const url = `${SEGMENTS_BASE_URL}/${safeName}`
    const res = await fetchWithProxy(url)
    if (!res.ok) {
      throw new Error(`下载离线分块 ${safeName} 失败 (${res.status})`)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    fs.writeFileSync(path.join(this.getSegmentsDir(), safeName), buf)
    return this.getStatus()
  }

  startLocalServer(): Promise<BRouterStatus> {
    if (this.closing) return Promise.reject(new Error('本地 BRouter 已关闭'))
    if (this.localRunning && this.proc) return this.getStatus()
    if (!this.localStartJob) {
      this.localStartJob = this.launchLocalServer().finally(() => { this.localStartJob = undefined })
    }
    return this.localStartJob
  }

  private async launchLocalServer(): Promise<BRouterStatus> {
    await this.localStopJob
    await this.prepareBundledRuntime()
    const jarPath = this.getJarPath()
    if (!fs.existsSync(jarPath) || !fs.existsSync(this.getLookupsPath())) {
      throw new Error('离线引擎缺少 brouter.jar 或 lookups.dat')
    }
    const java = await this.checkJava()
    if (!java.available) {
      throw new Error(this.bundled ? '随应用提供的 Java 运行环境缺失' : '未检测到 Java 环境')
    }

    const segDir = this.getSegmentsDir()
    const profDir = path.join(this.baseDir, 'profiles2')
    this.syncLocalProfiles(profDir)

    if (this.bundled) this.port = await reserveLoopbackPort()
    if (this.closing) throw new Error('本地 BRouter 已关闭')
    const entry = this.bundled ? bundledBRouterEntry(this.bundled, jarPath) : { classPath: jarPath, mainClass: 'btools.server.RouteServer' }
    // Strictly bind to 127.0.0.1.
    const proc = spawn(
      this.getJavaPath(),
      [
        '-Xmx512m',
        `-DmaxRunningTime=${LOCAL_SOLVE_SECONDS}`,
        '-cp',
        entry.classPath,
        entry.mainClass,
        segDir,
        profDir,
        profDir,
        String(this.port),
        String(MAX_ROUTING_CONCURRENCY),
        LOCAL_HOST
      ],
      {
        cwd: this.baseDir,
        stdio: this.bundled ? ['pipe', 'ignore', 'ignore'] : 'ignore',
        env: this.bundled ? runtimeJavaEnvironment() : process.env,
        windowsHide: true
      }
    )

    this.proc = proc
    const reset = () => {
      if (this.proc !== proc) return
      this.localRunning = false
      this.proc = null
    }
    proc.once('exit', reset)
    proc.once('error', reset)

    const deadline = Date.now() + 6000
    const probeUrl = `http://${LOCAL_HOST}:${this.port}/brouter?lonlats=0,0|0.002,0&profile=cycling-main-road&format=geojson`
    while (Date.now() < deadline && this.proc === proc) {
      try {
        const signal = AbortSignal.timeout(500)
        const probe = await (this.bundled ? localHttp(probeUrl, signal) : fetchWithProxy(probeUrl, { signal }))
        const body = await probe.text()
        const validResponse = probe.ok
          ? body.includes('"FeatureCollection"')
          : /datafile [EW]\d+_[NS]\d+\.rd5 not found|waypoint .* not mapped/i.test(body)
        if (this.proc === proc && validResponse) {
          this.localRunning = true
          return this.getStatus()
        }
      } catch {
        // retry until deadline
      }
      await new Promise((r) => setTimeout(r, this.bundled ? 80 : 250))
    }
    if (this.proc === proc) await this.stopLocalServer()
    throw new Error(`本地 BRouter 端口 ${this.port} 未能按时就绪`)
  }

  async close(): Promise<void> {
    this.closing = true
    this.cancelPreview()
    this.cancelRoute()
    await this.stopLocalServer()
  }

  stopLocalServer(): Promise<void> {
    if (this.localStopJob) return this.localStopJob
    const proc = this.proc
    this.proc = null
    this.localRunning = false
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve()

    this.localStopJob = new Promise<void>((resolve, reject) => {
      const onExit = () => finish()
      const finish = (error?: Error) => {
        clearTimeout(timer)
        proc.off('exit', onExit)
        proc.off('error', finish)
        if (error) reject(error)
        else resolve()
      }
      const timer = setTimeout(() => finish(new Error('本地 BRouter 进程未能按时退出')), 5000)
      proc.once('exit', onExit)
      proc.once('error', finish)
      try {
        proc.kill()
      } catch (error) {
        finish(error as Error)
      }
    }).finally(() => { this.localStopJob = undefined })
    return this.localStopJob
  }

  private readBrf(fileName: string): string {
    const candidates = [
      path.join(this.profilesDir, fileName),
      path.join(process.cwd(), 'resources', 'profiles', fileName)
    ]
    for (const p of candidates) {
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8')
    }
    throw new Error(`缺少 BRouter 策略文件 ${fileName}`)
  }

  private async onlineRequest<T>(
    base: string, url: string, read: (body: string) => T, externalSignal?: AbortSignal, body?: string,
    timeoutMs = onlineDeadlines(false, 0).route
  ): Promise<T> {
    const recent = this.onlineChecks.get(base)
    if ((recent?.retryAt ?? 0) > Date.now()) throw new Error('BRouter endpoint is cooling down')
    const startedAt = Date.now()
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = externalSignal ? AbortSignal.any([externalSignal, timeout]) : timeout
    let status = 0
    let retryAfter: string | null = null
    const record = (outcome: BRouterOnlineCheck['outcome'], retryAt?: number) => {
      const checkedAt = Date.now()
      const previous = this.onlineChecks.get(base)
      if ((previous?.retryAt ?? 0) > checkedAt && (previous?.retryAt ?? 0) >= (retryAt ?? 0)) return
      if (outcome === 'route') this.transientFailures.delete(base)
      const coolingDownUntil = retryAt ?? 0
      this.onlineChecks.set(base, { outcome, checkedAt, elapsedMs: checkedAt - startedAt,
        httpStatus: status || undefined, retryAt: coolingDownUntil > checkedAt ? coolingDownUntil : undefined })
    }
    try {
      signal.throwIfAborted()
      const response = await untilCancelled(fetchWithProxy(url, {
        signal, redirect: 'error', credentials: 'omit',
        ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body })
      }), signal)
      status = response.status
      retryAfter = response.headers.get('Retry-After')
      // Publish a denial before reading its body so concurrent solves also skip the endpoint.
      if (status === 403 || status === 429) record('http-error', graphRetryAt(status, retryAfter, Date.now()))
      const text = await readGraphBody(response, signal)
      signal.throwIfAborted()
      if (!response.ok) throw new Error(text.trim().slice(0, 160) || `HTTP ${status}`)
      if (body === undefined && text.length < 4096 && expiredProfile(text)) throw new Error('Custom profile not found')
      const result = read(text)
      if (body === undefined) record('route')
      return result
    } catch (error) {
      const timedOut = graphTimedOut(status, String(error)) || signal.reason?.name === 'TimeoutError'
      if (timedOut || !externalSignal?.aborted) {
        const now = Date.now()
        const outcome = timedOut ? 'timeout' : status >= 400 ? 'http-error' :
          error instanceof SyntaxError ? 'invalid-response' : status ? 'no-route' : 'network-error'
        let retryAt = graphRetryAt(status, retryAfter, now)
        if (retryAt === undefined && !expiredProfile(error) &&
            (timedOut || !status || status >= 500 || outcome === 'invalid-response') &&
            (this.onlineChecks.get(base)?.retryAt ?? 0) <= now) {
          const failures = this.transientFailures.get(base) ?? 0
          retryAt = now + [5000, 15_000, 30_000][Math.min(failures, 2)]
          this.transientFailures.set(base, failures + 1)
        }
        record(outcome, retryAt)
        throw new OnlineFailure(error instanceof Error ? error.message : String(error), this.onlineChecks.get(base)!, body !== undefined)
      }
      throw error
    }
  }

  private uploadOnlineProfile(base: string, key: string, hash: string, script: string, timeoutMs: number): Promise<string> {
    const cached = this.uploadedProfiles.get(key)
    if (cached) return Promise.resolve(cached)
    const pending = this.profileUploads.get(key)
    if (pending) return pending
    const upload = this.onlineRequest(base, `${base}/profile/custom_${hash}`, (body) => {
      const profileid = parseProfileId(body)
      this.uploadedProfiles.set(key, profileid)
      return profileid
    }, undefined, script, timeoutMs).finally(() => this.profileUploads.delete(key))
    this.profileUploads.set(key, upload)
    return upload
  }

  private onlineProfile(base: string, mode: RoutingMode, timeoutMs = onlineDeadlines(false, 0).upload) {
    const script = this.readBrf(profileFor(mode) + '.brf')
    const hash = crypto.createHash('sha256').update(script).digest('hex')
    const key = OnlineProfileCache.key(base, hash)
    return { key, getId: () => this.uploadOnlineProfile(base, key, hash, script, timeoutMs) }
  }

  probeOnStartup(zones: PrivacyZone[] | null): Promise<void> {
    return this.startupJob ??= this.runStartupChecks(zones)
  }

  async probeAfterReconnect(zones: PrivacyZone[] | null) {
    if (!this.startupJob || this.probing || this.closing || !onlineNetworkAvailable() ||
        this.offlineOnly || zones === null || Date.now() - this.lastRecoveryAt < 15_000) return
    this.lastRecoveryAt = Date.now()
    await this.runStartupChecks(zones, true)
  }

  private async runStartupChecks(zones: PrivacyZone[] | null, reconnect = false) {
    for (const target of ['public', 'backup'] as const) {
      const address = target === 'public' ? resolveOnlineBRouterUrl() : this.backupUrl
      if (!address || this.closing || target === 'backup' && address === resolveOnlineBRouterUrl()) return
      if (reconnect && (this.onlineChecks.get(address)?.retryAt ?? 0) > Date.now()) continue
      const start = Date.now()
      const result = await this.probe(target, zones, true)
      if (reconnect) {
        if (result.skipped || !result.error) return
        continue
      }
      const check = this.onlineChecks.get(address)
      const checkedAt = Date.now()
      const outcome = result.skipped ?? check?.outcome ?? 'invalid-response'
      this.startupChecks.push({ target, checkedAt, elapsedMs: checkedAt - start, outcome,
        httpStatus: result.skipped ? undefined : check?.httpStatus, uploadMs: result.uploadMs, routeMs: result.routeMs })
      if (result.skipped || !result.error) return
    }
  }

  testOnline(target: BRouterTarget, zones?: PrivacyZone[] | null): Promise<BRouterProbe> {
    return this.probe(target, zones, false)
  }

  private async probe(target: BRouterTarget, zones: PrivacyZone[] | null | undefined,
    startup: boolean): Promise<BRouterProbe & { skipped?: 'privacy' | 'offline' }> {
    const address = target === 'public' ? resolveOnlineBRouterUrl() : this.backupUrl
    const result: BRouterProbe = { target, address: address ?? '' }
    if (!address) return { ...result, error: '请先保存备用地址' }
    const points: [number, number][] = [[6.363631, 43.734857], [6.367347, 43.735509]]
    if (zones === null || points.some((p) => isPrivateWaypoint(p, zones))) return { ...result, skipped: 'privacy', error: '隐私保护已阻止测试' }
    if (this.offlineOnly || !onlineNetworkAvailable()) return { ...result, skipped: 'offline', error: '当前处于离线状态' }
    const retryAt = Math.max(startup ? 0 : this.nextProbeAt, this.onlineChecks.get(address)?.retryAt ?? 0)
    if (this.probing || retryAt > Date.now()) return { ...result, retryAt, error: '正在测试或冷却中' }
    this.probing = true
    const begin = Date.now()
    let started = begin
    let upload = false
    try {
      const test = async (id: string) => {
        upload = false
        started = Date.now()
        const url = address + '?lonlats=' + points.map((point) => point.join(',')).join('|') +
          '&profile=' + id + (startup ? '' : '&profile:roadplan_strategy=0') + '&alternativeidx=0&format=geojson'
        await this.onlineRequest(address, url, (body) => {
          const line = extractLineCoords(JSON.parse(body))
          if (line.length < 2 || !matchRouteWaypoints(line, points)) throw new Error('No route')
        }, undefined, undefined, PROBE_TIMEOUT_MS)
        result.routeMs = Date.now() - started
      }
      if (startup) {
        await test('trekking')
      } else {
        const distance = this.onlineProfile(address, 'cycle-shortest', PROBE_TIMEOUT_MS)
        const cached = this.uploadedProfiles.get(distance.key)
        if (cached) {
          try {
            await test(cached)
            result.reusedProfile = true
          } catch (error) {
            if (!expiredProfile(error)) throw error
            this.uploadedProfiles.invalidate(distance.key, cached)
          }
        }
        if (!result.reusedProfile) {
          upload = true
          started = Date.now()
          const id = await distance.getId()
          result.uploadMs = Date.now() - started
          await test(id)
        }
      }
    } catch (error) {
      const check = error instanceof OnlineFailure ? error.check : undefined
      const reason = check?.outcome === 'timeout' ? '请求超时' : check?.outcome === 'network-error' ? '网络连接失败' :
        check?.httpStatus && check.httpStatus >= 400 ? 'HTTP ' + check.httpStatus :
        upload ? '未取得有效策略 ID' : '未取得有效测试路线'
      result.error = (upload ? 'BRF 上传' : 'GET 算路') + '失败 · ' + reason + ' · ' + (Date.now() - started) + ' ms'
    } finally {
      this.probing = false
      this.nextProbeAt = Date.now() + 5000
      const checkedAt = Date.now()
      const check = this.onlineChecks.get(address)
      const failure = check && check.outcome !== 'route' ? check.outcome : 'invalid-response'
      result.checkedAt = checkedAt
      if ((check?.retryAt ?? 0) <= checkedAt) this.onlineChecks.set(address, {
        outcome: result.error ? failure : 'route',
        checkedAt, elapsedMs: checkedAt - begin, httpStatus: check?.httpStatus,
        retryAt: undefined
      })
    }
    result.retryAt = Math.max(this.nextProbeAt, this.onlineChecks.get(address)?.retryAt ?? 0)
    return result
  }

  private async runWithRoutingSlot<T>(
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
    background = false, review = false
  ): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    // Never fill the last Java slot with speculative work. A running JVM read
    // cannot be safely preempted by simply dropping its HTTP connection.
    const enter = () => {
      this.routingInFlight++
      if (review) this.activeReviewSlots++
    }
    if (this.routingInFlight >= MAX_ROUTING_CONCURRENCY || (review && this.activeReviewSlots > 0)) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort)
          enter()
          resolve()
        }
        const onAbort = () => {
          const idx = this.routingWaiters.indexOf(waiter)
          if (idx !== -1) this.routingWaiters.splice(idx, 1)
          reject(new DOMException('Aborted', 'AbortError'))
        }
        const waiter = { wake, background, review }
        signal?.addEventListener('abort', onAbort, { once: true })
        const position = background ? -1 : this.routingWaiters.findIndex((item) => item.background)
        if (position < 0) this.routingWaiters.push(waiter)
        else this.routingWaiters.splice(position, 0, waiter)
      })
    } else {
      enter()
    }
    try {
      signal?.throwIfAborted()
      return await fn()
    } finally {
      this.routingInFlight--
      if (review) this.activeReviewSlots--
      const at = this.routingWaiters.findIndex(w => !w.review || !this.activeReviewSlots)
      if (at >= 0) this.routingWaiters.splice(at, 1)[0].wake()
    }
  }

  cancelPreview(): void {
    if (this.previewAbort) {
      this.previewAbort.abort()
      this.previewAbort = null
    }
  }

  cancelRoute(requestKey?: string): void {
    if (requestKey) {
      this.backgroundReviews.get(requestKey)?.abort()
      this.backgroundReviews.delete(requestKey)
      const ctrl = this.activeRouteControllers.get(requestKey)
      if (ctrl) {
        ctrl.abort()
        this.activeRouteControllers.delete(requestKey)
      }
      return
    }
    for (const ctrl of this.activeRouteControllers.values()) {
      ctrl.abort()
    }
    this.activeRouteControllers.clear()
    for (const ctrl of this.backgroundReviews.values()) ctrl.abort()
    this.backgroundReviews.clear()
  }

  private scheduleReview(
    identity: ReviewIdentity, first: RouteResult, timings: RouteTimings, started: number,
    tileNames: Iterable<string>, work: (signal: AbortSignal, scope?: number) => Promise<RouteResult>,
    emit: (event: RouteReviewUpdate) => void
  ) {
    const { requestKey } = identity
    const controller = new AbortController()
    const { signal } = controller
    this.backgroundReviews.set(requestKey, controller)
    // Reserve before the foreground lease is released. No deletion gap on Windows.
    const lease = this.tiles?.reserve(tileNames)
    const deadline = setTimeout(() => controller.abort(), REVIEW_TIMEOUT_MS)
    setImmediate(async () => {
      let result = first
      let status: RouteReviewUpdate['status'] = 'unavailable'
      let scope: number | undefined
      try {
        signal.throwIfAborted()
        scope = this.native?.begin()
        const checked = await untilCancelled(work(signal, scope), signal)
        signal.throwIfAborted()
        result = mergeReviewedRoute(first, checked)
        const unavailable = [checked.review, ...checked.review?.otherSections ?? []].some(card =>
          card?.amapCheck?.status === 'unavailable' || card?.amapCheck?.status === 'rate-limited')
        if (!checked.aborted && !checked.transientFailure && !unavailable) status = 'reviewed'
      } catch {
        if (signal.aborted) status = 'timeout'
      } finally {
        clearTimeout(deadline)
        controller.abort()
        if (scope !== undefined) this.native?.end(scope)
        await lease?.release().catch(() => undefined)
      }
      if (this.backgroundReviews.get(requestKey) !== controller) return
      this.backgroundReviews.delete(requestKey)
      timings.finalReviewMs = Math.round(performance.now() - started)
      result = { ...result, reviewPending: undefined, diagnostics: {
        ...first.diagnostics!, timings: { ...timings }, reviewStatus: status
      } }
      emit({ ...identity, status, result })
    })
  }

  /** Formal first pass and settled previews use the same snaps, audits and strategy comparison. */
  private graphSearch(waypoints: [number, number][], mode: CyclingMode, zones?: PrivacyZone[] | null,
    completed?: (task: RouteTask) => void) {
    const baseline = mode === 'cycle-frontage' ? mode : 'cycle-shortest'
    const solve = (options: RouteSearchOptions, signal: AbortSignal) => {
      return timed(options.timings, 'baselineSolveMs', async () => {
        completed?.('engine')
        const route = await this.routeWithChunking(waypoints, baseline, signal, false, options, zones)
        // A dynamic snap may rescue a distant city pin, but returning to the
        // original corridor kilometres away is not a successful line drag.
        if (route.dynamicSnap && options.dragEdit && options.shapeIndices?.length && this.isResolvedRoute(route)) {
          const matched = matchRoutedStops(route, waypoints)
          const missed = options.shapeIndices.find(i => (matched?.[i + 1]?.distanceM ?? Infinity) > WAYPOINT_SNAP_RADIUS_M)
          if (missed !== undefined) return {
            ...directResult([], '改道点附近未找到可骑道路'), routingIssue: { code: 'no-nearby-road' as const, stop: missed + 2 }
          }
        }
        return route
      })
    }
    const inspect = async (base: RouteSpanResult, options: RouteSearchOptions, signal: AbortSignal) => {
      if (this.isResolvedRoute(base)) completed?.('baseline')
      const needsAudit = !base.aborted && (base.risks?.some(r => r.access) || (base.source !== 'direct' && base.accessDataMissing))
      const checked = needsAudit
        ? await this.resolveStructureAccess(waypoints, baseline, base, options, zones, signal) : base
      if (this.isResolvedRoute(checked) && !signal.aborted) completed?.('access')
      const evaluate = (opts: RouteSearchOptions, token: AbortSignal) => mode === 'cycle-frontage'
        ? this.applyLocalReviews(waypoints, mode, base, checked, opts, zones ?? undefined, token)
        : this.selectCyclingRoute(waypoints, mode, base, checked, opts, zones ?? undefined, token)
      const result = signal.aborted || zones === null && !exposedTunnels(checked).length
        ? checked : await evaluate(options, signal)
      if (this.isResolvedRoute(result) && !signal.aborted) completed?.('selection')
      return { checked, result, evaluate }
    }
    return { solve, inspect }
  }

  async previewLegs(
    legs: PreviewLegRequest[], options?: { nogos?: NogoPoint[]; privacyZones?: PrivacyZone[] | null; passagePreferences?: PassagePreferences }
  ): Promise<RoutePreview> {
    this.cancelPreview()
    if (this.activeRouteControllers.size || !legs.length || legs.length > 2) return { aborted: true, segments: [] }
    const controller = new AbortController()
    this.previewAbort = controller
    const signal = controller.signal
    const timer = setTimeout(() => controller.abort(), legs.some(leg => leg.precise) ? 880 : 4500)
    const zones = options?.privacyZones
    const graph: RouteSearchOptions = {
      passagePreferences: normalizePassagePreferences(options?.passagePreferences),
      phase: 'first', preview: true, onlineAllowed: false, onlineFallback: 'never',
      strictBikeAccess: true, nogos: options?.nogos, snapWaypoints: true, localSolves: new Map()
    }
    const known = new Map<string, Promise<boolean>>()
    const covered = async (points: [number, number][]) => {
      const tiles = this.tiles
      if (!tiles) return true
      const present = brouterTileNames(points).map(name => {
        if (!known.has(name)) known.set(name, tiles.has(name, false).catch(() => false))
        return known.get(name)!
      })
      return (await untilCancelled(Promise.all(present), signal)).every(Boolean)
    }
    const parts: (RoutePart[] | undefined)[] = []
    let retrace: RoutePreview['retrace']
    const solve = async (leg: PreviewLegRequest, side: number): Promise<PreviewSegment> => {
      const { mode, precise, localAnchor } = leg
      let points = leg.waypoints
      const fail = (status: PreviewSegment['status']): PreviewSegment => ({ status, coordinates: [] })
      if (points.length < 2 || points.some(([x, y]) => !(Math.abs(x) <= 180 && Math.abs(y) <= 90))) return fail('no-route')
      if (mode === 'transfer') return fail('no-route')
      if (!isCyclingMode(mode)) return { status: 'ready', coordinates: points }
      const anchorIndex = leg.localAnchorIndex ?? (side ? 1 : 0)
      const anchor = points[anchorIndex]
      const key = [mode, passageParameters(graph.passagePreferences), anchorIndex, ...anchor].join('/')
      const span = computeGeodesicLengthMeters(points)
      const costly = (this.slowPreviewAnchors.get(key) ?? 0) > Date.now()
      let local = false
      const full = await covered(points)
      if (!precise && localAnchor && points.length === 2 &&
          (!full || span > ROUTE_LEG_LIMIT_M || costly && span > PREVIEW_MAX_SPAN_M)) {
        points = points.slice()
        points[anchorIndex] = localAnchor
        local = true
        if (!await covered(points)) return { ...fail('missing'), local, anchor: localAnchor }
      } else if (!full) return fail('missing')
      if (!precise && computeGeodesicLengthMeters(points) > ROUTE_LEG_LIMIT_M) return fail('too-far')
      signal.throwIfAborted()
      const started = performance.now()
      let res: RouteSpanResult
      if (precise) {
        const search = this.graphSearch(points, mode, zones)
        const base = await search.solve(graph, signal)
        signal.throwIfAborted()
        res = reviewCrossingGeometry((await search.inspect(base, graph, signal)).result)
      } else {
        res = await this.routeWithChunking(points, mode, signal, true, graph, zones)
      }
      const detour = res.distanceM > Math.max(5000, 3.5 * computeGeodesicLengthMeters(points))
      if (!precise && !local && (performance.now() - started > 350 || detour)) {
        if (this.slowPreviewAnchors.size >= 16) this.slowPreviewAnchors.delete(this.slowPreviewAnchors.keys().next().value!)
        this.slowPreviewAnchors.set(key, Date.now() + 5000)
      }
      const anchorInfo = local ? { local, anchor: localAnchor } : {}
      if (res.blockedByProhibition || res.routingIssue?.code === 'blocked-ferry' ||
          res.risks?.some(risk => risk.access === 'prohibited') ||
          res.auditRows?.some(row => row && taggedAccess(parseTags(row.tags)) === 'prohibited')) {
        return fail('blocked')
      }
      if (signal.aborted || res.aborted) return { ...fail('timeout'), ...anchorInfo }
      if (!this.isResolvedRoute(res) || res.accessDataMissing) {
        const missing = res.routingIssue?.code === 'outside-coverage' || res.routingIssue?.code === 'missing-map'
        return { ...fail(missing ? 'missing' : 'no-route'), ...anchorInfo }
      }
      parts[side] = res.parts
      if (precise) {
        const trace = shapeRetraces(res, points, leg.shapeIndices).sort((a, b) => b.extraM - a.extraM)[0]
        if (trace) retrace = { extraM: trace.extraM, coordinates: res.coordinates.slice(trace.startIndex, trace.endIndex + 1) }
      }
      const pending = res.risks?.some(risk => risk.access === 'unverified') ||
        carriagewayReviewCrossings(res.auditRows ?? []).length > 0 || unmarkedCrossings(res).length > 0
      return { status: pending ? 'review' : 'ready', coordinates: res.coordinates, ...anchorInfo, detour: detour || undefined }
    }
    try {
      const settled = await Promise.allSettled(legs.map(solve))
      if (this.previewAbort !== controller) return { aborted: true, segments: [] }
      const segments = settled.map((r): PreviewSegment => r.status === 'fulfilled' ? r.value :
        { status: signal.aborted ? 'timeout' : 'no-route', coordinates: [] })
      if (segments.length === 2 && !legs.some(l => l.precise)) {
        retrace = measurePreviewRetrace(segments[0].coordinates, segments[1].coordinates, parts[0], parts[1])
      }
      return { aborted: false, segments, retrace }
    } finally {
      clearTimeout(timer)
      if (this.previewAbort === controller) this.previewAbort = null
    }
  }

  private recordCoverage(route: Pick<RouteResult, 'coordinates' | 'parts'>, diagnostics: RouteDiagnostics) {
    if (!this.tiles || !route.parts?.some(p => p.source === 'local-brouter')) return
    const bundled = new Set(this.bundledSegments())
    for (const [lon, lat] of route.coordinates) {
      if (bundled.has(brouterTileName(lon, lat))) diagnostics.bundled = true
      else diagnostics.cached = true
      if (diagnostics.bundled && diagnostics.cached) break
    }
  }

  /** A rider action, independent of the six requests available to the original leg.
   * Never splice provider coordinates, inherit a provider clearance or call AMap. */
  async reconstructCorridor(input: CorridorRequest, zones: PrivacyZone[] | null): Promise<CorridorResult> {
    const { requestKey, waypoints, reference, choice, nogos, prohibitions } = input
    if (!canReconstructCorridor(choice)) return { error: '该高德方案不符合试算条件' }
    const target = choice.path.coordinates
    const validPoint = ([x, y]: Coord) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 180 && Math.abs(y) <= 90
    if (!requestKey?.startsWith('corridor:') || waypoints.length < 2 || reference.coordinates.length < 2 ||
        ![waypoints, target, reference.coordinates].every(line => line.every(validPoint)) ||
        nogos.some(n => !validPoint([n.lon, n.lat]) || !Number.isFinite(n.radiusM) || n.radiusM <= 0)) {
      return { error: '路线或避让点数据不完整' }
    }
    if (!zones || conflictsWithRouteLimits(target, [], zones) || conflictsWithRouteLimits(reference.coordinates, [], zones) ||
        waypoints.some(p => isPrivateWaypoint(p, zones))) return { error: '隐私保护已阻止走廊试算' }
    const pins = matchRouteWaypoints(reference.coordinates, waypoints)?.map(p => p.point)
    if (!pins) return { error: '当前路网与原途经点不匹配，请先重新算路' }
    // Never infer the order of hidden stops by sorting their straight-line distances.
    const [first, last] = [target[0], target.at(-1)!]
    const ordered = matchRouteWaypoints(target, [[first[0], first[1]], ...pins.slice(1, -1), [last[0], last[1]]])
    if (!ordered) return { error: '高德走向与原途经点顺序不匹配' }
    const splits = divergentRuns(target, reference.coordinates)
    if (!splits.windows.length) return { error: '与当前路网走向接近，没有可独立试算的分歧路段' }
    const forbidden = prohibitions.filter(r => r.access === 'prohibited')
    const tiles = this.tiles
    const names = [...new Set([...brouterTileNames(pins), ...brouterTileNames(target.map(([x, y]) => [x, y]))])]
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(ROUTE_BUDGET_MS)])
    this.cancelRoute(requestKey)
    this.activeRouteControllers.set(requestKey, controller)
    const lease = tiles?.reserve(names)
    const scope = this.native?.begin()
    try {
      const cached = tiles ? (await Promise.all(names.map(n => tiles.has(n)))).every(Boolean) : this.localRunning
      if (cached && !this.localRunning) await untilCancelled(this.startLocalServer(), signal)
      const onlineBase = cached || this.offlineOnly || !onlineNetworkAvailable() ? undefined :
        [resolveOnlineBRouterUrl(), this.backupUrl].find(url => url && (this.onlineChecks.get(url)?.retryAt ?? 0) <= Date.now())
      if (!cached && !onlineBase) return { error: this.offlineOnly || !onlineNetworkAvailable()
        ? '离线时缺少本段路网，联网后可再次试算' : '在线 BRouter 正在冷却，稍后可再次试算' }
      const options: RouteSearchOptions = {
        passagePreferences: normalizePassagePreferences(input.passagePreferences),
        phase: 'first', snapWaypoints: false, strictBikeAccess: true, workerScope: scope, nogos,
        restrictedRoadNogos: structureRetryNogos(forbidden), onlineAllowed: !!onlineBase, onlineBase,
        publicGraphs: { remaining: PUBLIC_GRAPH_GET_LIMIT, limited: false, replies: new Map(), signal },
        localSolves: new Map()
      }
      const solve = async (points: [number, number][], mode: CyclingMode) => {
        signal.throwIfAborted()
        const route = await this.routeWithChunking(points, mode, signal, false, options, zones)
        signal.throwIfAborted()
        return route
      }
      const exclude = (p: [number, number]) => isPrivateWaypoint(p, zones) ||
        nogos.some(n => fastHaversineMeters(...p, n.lon, n.lat) <= n.radiusM)
      const guides: CorridorGuide[] = []
      for (const window of splits.windows.slice(0, 2)) {
        if (guides.length && options.onlineBase && (options.publicGraphs?.remaining ?? 0) < 4) break
        const probe = await solve(window.probe, 'cycle-shortest')
        if (probe.transientFailure && guides.length) break
        if (probe.transientFailure) return { error: probe.warning || '路网探测超时，请稍后重试' }
        if (!auditedGraphRoute(probe)) continue
        const guide = graphGuide(target, window, probe.auditRows!, exclude)
        if (guide && guides.every(other => Math.abs(other.along - guide.along) >= 100)) guides.push(guide)
      }
      if (!guides.length) return { error: '未找到同向、连续且远离桥隧的地面路网引导点' }
      const stops = () => {
        const result = [pins[0]]
        const pending = [...guides].sort((a, b) => a.along - b.along)
        let end = 0
        for (let i = 1; i < pins.length; i++) {
          end += i === pins.length - 1 ? Infinity : computeGeodesicLengthMeters(waypointSpan(target, ordered, i - 1))
          while (pending.length && pending[0].along < end) result.push(pending.shift()!.point)
          result.push(pins[i])
        }
        return result
      }
      let mode: CyclingMode = 'cycle-low-climb'
      let points = stops()
      let raw = await solve(points, mode)
      if (raw.distanceM > ROUTE_LEG_LIMIT_M && auditedGraphRoute(raw)) {
        // A distance solve may satisfy the cap by abandoning a different part of
        // the corridor. Recover only those losses backed by the terrain solve.
        const terrain = raw
        mode = 'cycle-shortest'
        raw = await solve(points, mode)
        if (auditedGraphRoute(raw)) {
          const lost = divergentRuns(target, raw.coordinates)
          for (const window of lost.windows.slice(0, 2)) {
            if (guides.some(g => g.along >= window.start && g.along <= window.end)) continue
            const guide = graphGuide(target, window, terrain.auditRows!, exclude)
            if (guide) guides.push(guide)
          }
          if (guides.length + pins.length > points.length) {
            points = stops()
            raw = await solve(points, mode)
          }
        }
      }
      if (raw.routingIssue?.code === 'blocked-ferry') return { error: '该走向需要乘坐禁携车轮渡' }
      if (!this.isResolvedRoute(raw)) return { error: raw.warning || '未找到连续的可骑道路' }
      const checked = raw.accessDataMissing || raw.risks?.some(r => r.access)
        ? await this.resolveStructureAccess(points, mode, raw, options, zones, signal) : raw
      const result = reviewCrossingGeometry(await this.applyLocalReviews(points, mode, raw, checked, options, zones, signal))
      signal.throwIfAborted()
      if (result.routingIssue?.code === 'blocked-ferry') return { error: '该走向需要乘坐禁携车轮渡' }
      if (result.blockedByProhibition || result.risks?.some(r => r.access === 'prohibited') ||
          forbidden.some(r => usesRestrictedCarriageway(r.coordinates, result.coordinates))) {
        return { error: '试算路线仍命中明确禁行路段，未找到合法绕行' }
      }
      if (result.distanceM > ROUTE_LEG_LIMIT_M || computeGeodesicLengthMeters(result.coordinates) > ROUTE_LEG_LIMIT_M) {
        return { error: ROUTE_LEG_LIMIT_MESSAGE }
      }
      if (!auditedGraphRoute(result) || !result.parts?.length ||
          result.parts.some((part, i, parts) => part.startIndex !== (i ? parts[i - 1].endIndex : 0) ||
            part.endIndex <= part.startIndex) || result.parts.at(-1)!.endIndex !== result.coordinates.length - 1 ||
          !matchRouteWaypoints(result.coordinates, points, 2) ||
          !matchRouteWaypoints(result.coordinates, waypoints) || conflictsWithRouteLimits(result.coordinates, nogos, zones)) {
        return { error: '没有找到满足原途经点、避让和通行条件的连续路网路线' }
      }
      if (result.parts?.some(p => p.ferry)) return { error: '走廊试算包含轮渡，无法提供完整骑行高程' }
      if (!completeGraphRoute(result) || !Number.isFinite(result.ascentM) || !Number.isFinite(result.descentM)) {
        return { error: '路网高程缺失或坡度未知，无法生成完整 3D 路线' }
      }
      if (divergentRuns(target, result.coordinates).missingM >= splits.missingM) {
        return { error: '路网绕行未能更贴近高德走向，已保留当前路线' }
      }
      const alternative = addRouteAlternative([], reference, result, {
        id: 'corridor-' + choice.id, source: 'brouter', section: choice.section, reconstructedFrom: choice.id
      })
      if (!alternative || alternative.path.coordinates.some(p => !isValidElevation(p[2]))) {
        return { error: '未得到与原线同端点、无折返的独立 3D 方案' }
      }
      if (computeGeodesicLengthMeters(alternative.path.coordinates) > ROUTE_LEG_LIMIT_M) return { error: ROUTE_LEG_LIMIT_MESSAGE }
      const diagnostics: RouteDiagnostics = { passagePreferences: options.passagePreferences, policy: onlineBase ? 'online' : 'covered', attempts: onlineBase ?
        [{ target: onlineBase === resolveOnlineBRouterUrl() ? 'public' : 'backup', result: 'route' }] : [] }
      this.recordCoverage(alternative.path, diagnostics)
      return { alternative, diagnostics }
    } catch {
      return { error: controller.signal.aborted ? '试算已取消' : signal.aborted ? '走廊试算超时，请稍后重试' : '路网试算失败，请检查路网与连接' }
    } finally {
      controller.abort()
      if (this.activeRouteControllers.get(requestKey) === controller) this.activeRouteControllers.delete(requestKey)
      this.native?.end(scope)
      await lease?.release().catch(() => undefined)
    }
  }

  suggestPassengerTransfer(from: [number, number], to: [number, number], zones?: PrivacyZone[] | null, nogos?: NogoPoint[]) {
    if (zones === null || [from, to].some(p => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite) ||
      Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90 || isPrivateWaypoint(p, zones))) return
    const port = passengerTransfer(from, to)
    if (port && !port.endpoints.some(p => isPrivateWaypoint(p, zones) ||
      nogos?.some(n => fastHaversineMeters(...p, n.lon, n.lat) <= n.radiusM))) return port
  }

  async route(
    waypoints: [number, number][],
    mode: RoutingMode,
    requestKeyOrOpts?: string | RouteInput,
    _acceptedSegments?: FootprintSegment[],
    privacyZones?: PrivacyZone[] | null,
    onProgress?: (stage: RouteProgressStage, tile?: RoutingTileProgress) => void,
    onReview?: (update: RouteReviewUpdate) => void,
    onWork?: (work: RouteWorkProgress) => void
  ): Promise<SingleRouteResult> {
    const input = typeof requestKeyOrOpts === 'string' ? { requestKey: requestKeyOrOpts } : requestKeyOrOpts
    // Count finished tasks once across failover, tile retries and bend cleanup.
    // Server search time is opaque. The last unit is final geometry validation.
    const done = new Set<RouteTask>()
    const task = (name: RouteTask) => {
      if (done.has(name)) return
      done.add(name)
      onWork?.({ completed: done.size, total: ROUTE_TASKS.length })
    }
    const route = await this.solveLeg(waypoints, mode, input, privacyZones, onProgress, onReview, PUBLIC_GRAPH_GET_LIMIT, performance.now(), task)
    if (!route.aborted && this.isResolvedRoute(route)) task('geometry')
    const issue = route.routingIssue
    if (waypoints.length === 2 && isCyclingMode(mode) && !route.aborted && !route.blockedByProhibition &&
        (issue?.code === 'no-route' || issue?.code === 'disconnected')) {
      const port = this.suggestPassengerTransfer(waypoints[0], waypoints[1], privacyZones, input?.nogos)
      if (port) {
        return { ...route, routingIssue: { ...issue, port }, warning: `可经${port.name}非骑行接续，请确认通关及携车条件` }
      }
    }
    return route
  }

  private async solveLeg(
    waypoints: [number, number][], mode: RoutingMode, input: RouteInput | undefined,
    privacyZones: PrivacyZone[] | null | undefined,
    onProgress: ((stage: RouteProgressStage, tile?: RoutingTileProgress) => void) | undefined,
    onReview: ((update: RouteReviewUpdate) => void) | undefined,
    remainingGets: number, started: number, task: (name: RouteTask) => void, retry?: { retainPrivacy: boolean }
  ): Promise<SingleRouteResult> {
    if (mode === 'transfer') return directResult([])
    if (waypoints.length < 2 || !isCyclingMode(mode)) return directResult(waypoints)
    if (waypoints.some(([lon, lat]) => !Number.isFinite(lon) || !Number.isFinite(lat) ||
      Math.abs(lon) > 180 || Math.abs(lat) > 90)) return directResult([], '路线点位无效')
    const strategy = mode !== 'cycle-frontage' ? mode : undefined
    const shapes = new Set(input?.shapeIndices)
    const mandatory = waypoints.filter((_, i) => i === 0 || i === waypoints.length - 1 || !shapes.has(i - 1))
    const estimatedM = computeGeodesicLengthMeters(mandatory)
    const overLimit = (distanceM: number, limitKind: 'routed' | 'mandatory' = 'routed'): SingleRouteResult => ({
      ...directResult([], ROUTE_LEG_LIMIT_MESSAGE), limitExceededM: distanceM, limitKind
    })
    // The single cleanup retry only removes shapes. Its mandatory stops already passed this check.
    if (!retry && estimatedM > ROUTE_LEG_LIMIT_M) return overLimit(estimatedM, 'mandatory')
    // Headless callers without an event channel still need a complete, synchronous result.
    const context = input?.reviewContext
    const identity = onReview && context && input?.requestKey ? {
      requestKey: input.requestKey, projectRevision: context.projectRevision, legId: context.legId,
      legRevision: context.legRevision, inputHash: context.inputHash
    } : undefined
    const timings = identity ? newTimings() : undefined
    const opts: RouteSearchOptions = {
      ...input, workerScope: this.native?.begin(), providerQueryCache: new CyclingQueryCache(timings), snapWaypoints: true,
      passagePreferences: normalizePassagePreferences(input?.passagePreferences),
      timings, phase: identity ? 'first' : undefined, localSolves: identity ? new Map() : undefined,
      strictBikeAccess: Boolean(strategy)
    }
    const priority = input?.routingPriority ?? 'smart'
    const localOnly = opts.onlineFallback === 'never' || priority === 'local'
    const privacy = input?.privateTrack || retry?.retainPrivacy || privacyZones === null ||
      waypoints.some((point) => isPrivateWaypoint(point, privacyZones))
    if (identity && !privacy) opts.graphScope = crypto.createHash('sha256').update(JSON.stringify([
      identity.projectRevision, identity.legId, privacyZones, input?.nogos, priority
    ])).digest('hex')
    const onlineAllowed = !this.offlineOnly && !privacy && onlineNetworkAvailable()
    const diagnostics: RouteDiagnostics = {
      passagePreferences: opts.passagePreferences,
      policy: privacy ? 'privacy' : !onlineAllowed ? 'offline' : localOnly ? 'local-only' : 'covered',
      attempts: []
    }
    opts.onlineAllowed = onlineAllowed
    const amapKey = resolveAmapKey(opts.amapReviewKey)
    const amapAvailable = Boolean(onlineAllowed && amapKey && waypoints.every(isMainlandPoint))
    const requestKey = opts.requestKey ?? Symbol()
    this.cancelPreview()
    if (typeof requestKey === 'string') this.cancelRoute(requestKey)
    const controller = new AbortController()
    const publicGraphs: NonNullable<RouteSearchOptions['publicGraphs']> = {
      remaining: remainingGets, limited: false, signal: controller.signal, replies: new Map()
    }
    opts.publicGraphs = publicGraphs
    this.activeRouteControllers.set(requestKey, controller)
    const budgetMs = opts.strategyChange === true ? STRATEGY_ROUTE_BUDGET_MS : ROUTE_BUDGET_MS
    const routeDeadline = () => AbortSignal.any([controller.signal, AbortSignal.timeout(budgetMs)])
    const aborted = () => ({ ...directResult([]), aborted: true })
    const tiles = this.tiles
    let lease: ReturnType<BRouterTileCache['reserve']> | undefined
    const { solve, inspect } = this.graphSearch(waypoints, mode, privacyZones, task)
    // Only launch work belonging to the accepted graph. An online attempt can
    // lose to a later local retry, or a neighbouring tile can change the result.
    type Continuation = (signal: AbortSignal, scope?: number) => Promise<RouteSpanResult>
    const pending = new WeakMap<RouteSpanResult, Continuation>()
    const review = async (base: RouteSpanResult, routeOptions: RouteSearchOptions, signal: AbortSignal) => {
      const { checked, result, evaluate } = await inspect(base, routeOptions, signal)
      if (signal.aborted || privacyZones === null) return result
      if (identity && onlineAllowed && waypoints.every(isMainlandPoint) && this.isResolvedRoute(result)) {
        const national = mode === 'cycle-main' && this.nationalRoads && !privacyZones?.some(z => z.enabled) &&
          this.isNavigationCandidate(checked)
        const provider = amapAvailable && [base, checked, result].some(r => r.review || r.reviewWindows?.length ||
          r.risks?.some(risk => risk.access) || unmarkedCrossings(r).length || carriagewayReviewCrossings(r.auditRows ?? [], true).length)
        if (national || provider) pending.set(result, (token, scope) => {
          const background: RouteSearchOptions = {
            ...routeOptions, phase: 'review', workerScope: scope, onlineAttempt: undefined, missingTile: undefined,
            publicGraphs: { ...publicGraphs, signal: token }
          }
          // Review the actual winner, including a lower-climb main-road graph.
          if ((strategy === 'cycle-low-climb' || strategy === 'cycle-shortest') && this.isNavigationCandidate(result)) {
            return this.applyLocalReviews(waypoints, strategy, base, result, background, privacyZones ?? undefined, token)
          }
          if (result.objective === 'climb' && completeGraphRoute(result) && this.isNavigationCandidate(result)) {
            // Review the winning graph's actual stops before consulting a national-road
            // alternative. Nearby snaps on a rejected baseline can be on a different lane.
            if (strategy === 'cycle-main') {
              return this.selectCyclingRoute(waypoints, strategy, base, result, background, privacyZones ?? undefined, token)
            }
          }
          return evaluate(background, token)
        })
      }
      return result
    }
    const audit = (route: RouteSpanResult): RouteSpanResult => {
      const auditStart = performance.now()
      const res = reviewCrossingGeometry(route)
      if (timings) timings.accessAuditMs += Math.round(performance.now() - auditStart)
      if (res.routingIssue?.code === 'blocked-ferry') return {
        ...directResult([], res.warning), routingIssue: res.routingIssue, blockedByProhibition: true, needsManualVerify: true, diagnostics
      }
      return res
    }
    const finalize = (checked: RouteSpanResult): SingleRouteResult => {
      let res = checked
      if (res.blockedByProhibition) return { ...res, diagnostics }
      if (this.isResolvedRoute(res)) {
        if (res.distanceM > ROUTE_LEG_LIMIT_M) return overLimit(res.distanceM)
        if (strategy && !res.strategyEvaluation) {
          res = this.describeCyclingStrategy(strategy, res, res, res.objective === 'distance')
        }
        res = describeWaypointSnaps(res, waypoints)
      }
      if (res.review?.alternatives?.some((choice) => choice.path.distanceM > ROUTE_LEG_LIMIT_M)) {
        res = { ...res, review: { ...res.review, alternatives: res.review.alternatives.filter((choice) => choice.path.distanceM <= ROUTE_LEG_LIMIT_M) } }
      }
      const { auditRows, accessDataMissing, reviewWindows, deniedSailing, dynamicSnap, objective, elevationSource, graphFailure, ...result } = res
      this.recordCoverage(result, diagnostics)
      return { ...result, diagnostics, graphAccessComplete: auditedGraphRoute(res) ? true : undefined }
    }
    const finish = (route: RouteSpanResult): SingleRouteResult | Promise<SingleRouteResult> => {
      const checked = audit(route)
      if (!retry && input?.shapeIndices?.length && !controller.signal.aborted && this.isResolvedRoute(checked)) {
        const via = waypoints.slice(1, -1)
        const retraces = shapeRetraces(checked, waypoints, input.shapeIndices)
        const remove = [...new Set(retraces.flatMap(trace => trace.indices))].filter(i => shapes.has(i)).sort((a, b) => a - b)
        if (remove.length) {
          const retraceExtraM = retraces.reduce((total, trace) => total + trace.extraM, 0)
          const kept = via.filter((_, i) => !remove.includes(i))
          const stops = [waypoints[0], ...kept, waypoints.at(-1)!]
          // Drop all proven spikes in one pass, sharing the original GET budget. Only the final route may start review.
          const options: RouteComputeOptions = { ...input, shapeIndices: undefined, onlineFallback: privacy ? 'never' : input.onlineFallback }
          return this.solveLeg(stops, mode, options, privacyZones, onProgress, onReview, publicGraphs.remaining, started, task, { retainPrivacy: privacy })
            .then(result => ({ ...result, removedShapeIndices: remove, retraceExtraM }))
        }
      }
      const first = finalize(checked)
      if (!timings || !identity || !onReview) return first
      timings.firstRouteVisibleMs = Math.round(performance.now() - started)
      timings.finalReviewMs = timings.firstRouteVisibleMs
      first.diagnostics = { ...diagnostics, timings: { ...timings } }
      const resume = pending.get(route)
      if (!resume || !this.isResolvedRoute(first) || first.blockedByProhibition || controller.signal.aborted) return first
      first.diagnostics.timings!.finalReviewMs = 0
      const names = new Set(brouterTileNames(waypoints))
      for (const [x, y] of first.coordinates) names.add(brouterTileName(x, y))
      this.scheduleReview(identity, first, timings, started, names,
        async (token, scope) => finalize(audit(await resume(token, scope))), onReview)
      return { ...first, reviewPending: identity }
    }

    try {
      let failedOnline: RouteSpanResult | undefined
      let refusedFerry: RouteSpanResult | undefined
      let triedOnline = false
      const corridorTiles = brouterTileNames(waypoints)
      lease = tiles?.reserve(corridorTiles)
      const covered = tiles && onlineAllowed && !localOnly
        ? (await timed(timings, 'tileCheckMs', () => Promise.all(corridorTiles.map(name => tiles.has(name, false))))).every(Boolean)
        : false
      const tryOnline = async (hasFallback = false): Promise<RouteSpanResult | undefined> => {
        if (triedOnline || !onlineAllowed || localOnly || !onlineNetworkAvailable()) return
        const deadlines = onlineDeadlines(hasFallback, computeGeodesicLengthMeters(waypoints))
        triedOnline = true
        diagnostics.policy = 'online'
        const publicUrl = resolveOnlineBRouterUrl()
        for (const onlineBase of new Set([publicUrl, this.backupUrl])) {
          if (!publicGraphs.remaining) break
          if (!onlineBase) continue
          const attempt: BRouterAttempt = { target: onlineBase === publicUrl ? 'public' : 'backup', result: 'no-route' }
          diagnostics.attempts.push(attempt)
          const previous = this.onlineChecks.get(onlineBase)
          if (previous?.retryAt && previous.retryAt > Date.now()) {
            Object.assign(attempt, { result: 'cooldown', retryAt: previous.retryAt, httpStatus: previous.httpStatus })
            continue
          }
          if (controller.signal.aborted) return aborted()
          onProgress?.('routing-online')
          publicGraphs.requiredFailure = undefined
          const routeOptions = { ...opts, onlineBase, onlineAttempt: attempt, deadlines }
          const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(deadlines.first)])
          // Main-road selection uses a separate distance baseline. Verify that
          // this server also accepts the requested main-road script.
          const preflight = (mode === 'cycle-main' ? this.runWithRoutingSlot(deadline, () =>
            untilCancelled(this.onlineProfile(onlineBase, mode, deadlines.upload).getId(), deadline)) :
            Promise.resolve()).then(() => true, (error) => {
              attempt.result = 'upload'
              recordFailure(attempt, error)
              return false
            })
          const [base, acceptsProfile] = await Promise.all([solve(routeOptions, deadline), preflight])
          if (controller.signal.aborted) return aborted()
          if (base.routingIssue?.code === 'blocked-ferry') {
            refusedFerry = base
            attempt.result = 'audit'
            continue
          }
          if (deadline.aborted) attempt.result = 'timeout'
          if (acceptsProfile && this.isResolvedRoute(base)) {
            if (opts.dragEdit || !hasFallback) onProgress?.('routing-online')
            const checked = await review(base, routeOptions, routeDeadline())
            if (controller.signal.aborted) return aborted()
            const tunnels = publicGraphs.limited ? exposedTunnels(base) : []
            const needsLocalProof = tunnels.length > 0 && !(completeGraphRoute(checked) && avoidsExposedTunnels(base, tunnels, checked))
            const denied = (this.onlineChecks.get(onlineBase)?.retryAt ?? 0) > Date.now()
            const incompleteChange = opts.strategyChange && publicGraphs.requiredFailure
            if (!denied && (!tiles && !this.localRunning && !incompleteChange || !publicGraphs.requiredFailure &&
                this.isResolvedRoute(checked) && !checked.accessDataMissing && !needsLocalProof)) {
              attempt.result = 'route'
              return checked
            }
            if (!denied) attempt.result = publicGraphs.requiredFailure ?? (needsLocalProof ? 'limit' : 'audit')
            // A cached distance baseline alone cannot certify a strategy whose
            // mandatory solve failed. Try the backup/local graph before retrying.
            failedOnline = incompleteChange && this.isNavigationCandidate(checked)
              ? { ...checked, transientFailure: true } : checked
            continue
          }
          if (publicGraphs.limited && !publicGraphs.remaining) attempt.result = 'limit'
          failedOnline = acceptsProfile ? base : {
            ...directResult(waypoints, '在线 BRouter 未能使用本段的自定义策略'), transientFailure: true
          }
        }
      }
      let onlineResult: RouteSpanResult | undefined
      if (!covered || priority === 'online' && !opts.preferLocal) {
        onlineResult = await tryOnline(covered)
        if (onlineResult) return finish(onlineResult)
      }
      if (controller.signal.aborted) return aborted()

      const endpointTiles = new Set(waypoints.map(([lon, lat]) => brouterTileName(lon, lat)))
      const missingTiles = new Set<string>()
      const localOptions: RouteSearchOptions = { ...opts, missingTile: tiles ? (name) => missingTiles.add(name) : undefined }
      const tileSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(TILE_BUDGET_MS)])
      const attempted = new Set<string>()
      const acquire = async (names: Iterable<string>, retryCached = false) => {
        if (!tiles || !lease) return false
        let retry = false
        lease.add(names)
        for (const name of names) {
          tileSignal.throwIfAborted()
          if (attempted.has(name)) continue
          const cached = await timed(timings, 'tileCheckMs', () => tiles.has(name))
          if (cached && !retryCached) continue
          if (attempted.size >= MAX_TILES_PER_LEG) throw new Error('本段需要的离线瓦片过多，请增加途经点分段算路')
          attempted.add(name)
          retry = true
          if (cached) continue
          // Even a tile name reveals the region of a detour when privacy settings cannot be read.
          if (privacyZones === null) throw new Error(`隐私区配置读取失败，仅可使用本机路网，缺少 ${name}`)
          if (privacy) throw new Error('隐私区仅使用本机已有路网')
          // A graph detour can leave the initial corridor. Offer the missing area online before downloading it.
          onlineResult = await tryOnline()
          if (onlineResult) return false
          if (this.offlineOnly || !onlineNetworkAvailable()) throw new Error(`离线模式下缺少 ${name}`)
          onProgress?.('preparing-coverage', { tile: name, downloadedBytes: 0 })
          await timed(timings, 'tileCheckMs', () => tiles.ensure(name, tileSignal, ({ tile, receivedBytes, totalBytes }) =>
            onProgress?.('preparing-coverage', { tile, downloadedBytes: receivedBytes, totalBytes })))
          // A no-route answer from an incomplete graph is invalid after a
          // neighbouring tile arrives, even when the URL is unchanged.
          opts.localSolves?.clear()
          diagnostics.downloaded = true
        }
        return retry
      }
      const acquireReported = () => {
        const names = [...missingTiles]
        missingTiles.clear()
        return acquire(names, true)
      }
      const coverageFailure = (error: unknown): RouteSpanResult => ({
        ...directResult([], error instanceof Error ? error.message : '离线路网瓦片未能下载'),
        routingIssue: { code: 'outside-coverage' }, transientFailure: true
      })
      let result: RouteSpanResult
      let localFailed = false
      let ready = this.localRunning
      if (!ready && (tiles || fs.existsSync(this.getJarPath()))) {
        try {
          await untilCancelled(this.startLocalServer(), controller.signal)
          ready = this.localRunning
        } catch {
          if (controller.signal.aborted) return aborted()
        }
      }
      if (ready) {
        try {
          await acquire(endpointTiles)
          if (onlineResult) return finish(onlineResult)
          onProgress?.('routing')
          let deadline = routeDeadline()
          let base = await solve(localOptions, deadline)
          let checkedCorridor = false
          while (tiles && !this.isResolvedRoute(base) && !controller.signal.aborted) {
            if (missingTiles.size) {
              if (!await acquireReported()) break
            } else if (!checkedCorridor && (base.routingIssue?.code === 'no-route' || base.aborted)) {
              checkedCorridor = true
              if (!await acquire(brouterTileNames(waypoints))) break
            } else break
            onProgress?.('routing')
            deadline = routeDeadline()
            base = await solve(localOptions, deadline)
          }
          if (onlineResult) return finish(onlineResult)
          result = await review(base, localOptions, deadline)
          while (tiles && missingTiles.size && !controller.signal.aborted) {
            try {
              if (!await acquireReported()) break
            } catch (error) {
              if (!this.isResolvedRoute(result)) throw error
              break
            }
            onProgress?.('routing')
            deadline = routeDeadline()
            const retry = await review(await solve(localOptions, deadline), localOptions, deadline)
            if (this.isResolvedRoute(retry) || !this.isResolvedRoute(result)) result = retry
          }
          if (onlineResult) return finish(onlineResult)
          localFailed = Boolean(result.transientFailure || result.routingIssue?.code === 'outside-coverage' ||
            !this.isResolvedRoute(result) && deadline.aborted && !result.risks?.some((risk) => risk.access))
          if (deadline.aborted && !controller.signal.aborted && !this.isResolvedRoute(result) && result.aborted) {
            result = { ...directResult(waypoints, '本段算路或通行核对超时，可单独重算'), transientFailure: true }
          }
        } catch (error) {
          result = coverageFailure(error)
          localFailed = true
        }
      } else {
        result = failedOnline && !failedOnline.aborted ? failedOnline : {
          ...directResult(waypoints, '本地 BRouter 暂不可用'), routingIssue: { code: 'unavailable' }, transientFailure: true
        }
        localFailed = true
      }

      if (controller.signal.aborted) return aborted()
      if (localFailed && !triedOnline && !result.blockedByProhibition &&
          !result.risks?.some(risk => risk.access === 'prohibited')) {
        onlineResult = await tryOnline()
        if (onlineResult) return finish(onlineResult)
      }
      if (localFailed && failedOnline && this.isNavigationCandidate(failedOnline) && !this.isResolvedRoute(result) &&
          !result.risks?.some((risk) => risk.access === 'prohibited')) return finish(failedOnline)
      // An explicit bicycle refusal is not a service outage. A usable graph detour
      // can still win above, but an unaudited whole-leg fallback cannot clear it.
      if (localFailed && refusedFerry && !this.isResolvedRoute(result)) return finish(refusedFerry)
      if (localFailed && !this.isResolvedRoute(result) && failedOnline?.blockedByProhibition) return finish(failedOnline)
      if (localFailed && !this.isResolvedRoute(result) && amapAvailable && amapKey) {
        const fallbackSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(AMAP_FALLBACK_BUDGET_MS)])
        const fallback = await this.routeWithAmap(waypoints, mode, amapKey, localOptions, privacyZones ?? undefined,
          [...(result.risks ?? []), ...(failedOnline?.risks ?? [])], fallbackSignal)
        if (controller.signal.aborted) return aborted()
        if ('route' in fallback && !fallbackSignal.aborted) return finish(fallback.route)
      }
      return finish(result)
    } finally {
      controller.abort()
      await lease?.release()
      this.native?.end(opts.workerScope)
      if (this.activeRouteControllers.get(requestKey) === controller) {
        this.activeRouteControllers.delete(requestKey)
      }
    }
  }

  private describeCyclingStrategy(mode: CyclingStrategy, baseline: RouteSpanResult, selected: RouteSpanResult,
    exact: boolean, comparable?: boolean, metrics: (r: RouteSpanResult) => ReturnType<typeof cyclingRouteMetrics> = cyclingRouteMetrics): RouteSpanResult {
    const d0 = metrics(baseline), measured = baseline === selected ? d0 : metrics(selected)
    const classified = measured.classifiedM + 2 >= measured.distanceM && measured.distanceM > 0
    const comparison = compareAscent(d0, measured)
    const benefit = comparison?.saving
    const elevationComparable = comparable ?? (benefit !== undefined)
    const commonElevation = elevationComparable && comparison?.method === 'common-sections'
    const slopeScored = mode === 'cycle-main' || mode === 'cycle-low-climb'
    const source = selected.source === 'amap-cycling' ? '高德普通自行车' : 'BRouter 骑行候选'
    const warning = [selected.warning, !exact && `未取得精确最短距离基准，采用${source}实测里程`,
      mode === 'cycle-low-climb' && !elevationComparable && (exact ? '缺少同源完整高程，采用可骑最短基准' :
        '缺少同源完整高程，采用当前骑行候选中的最短路线'),
      mode === 'cycle-main' && !elevationComparable && '缺少可比较的同源高程，按道路权重排序', slopeScored && commonElevation &&
        '共同路段高程不全，按同源差异路段比较爬升，全程累计爬升不完整',
      slopeScored && elevationComparable && comparison?.method === 'bounded' &&
        '少量路段缺少高程，比较已知爬升时已为缺测路段预留余量'].filter(Boolean).join('。') || undefined
    return { ...selected, warning, strategyEvaluation: {
      mode,
      baseline: exact ? 'distance-profile' : 'available-routes', baselineDistanceM: Math.round(d0.distanceM),
      baselineAscentM: d0.ascentM, mainRoadRatio: measured.classifiedM > 0 && measured.distanceM > 0 ?
        Math.min(1, measured.mainRoadM / measured.distanceM) : undefined,
      unclassifiedDistanceM: Math.round(Math.max(0, measured.distanceM - measured.classifiedM)),
      weightedDistanceM: classified ? weightedRoadDistance(measured) : undefined,
      elevationComparable: slopeScored ? elevationComparable : undefined,
      elevationComparison: slopeScored ? elevationComparable && comparison ? comparison.method : 'unavailable' : undefined,
      climbBenefitM: mode === 'cycle-low-climb' && elevationComparable ? benefit : undefined
    } }
  }

  private async selectCyclingRoute(waypoints: [number, number][], mode: CyclingStrategy,
    original: RouteSpanResult, base: RouteSpanResult, opts: RouteSearchOptions,
    zones: PrivacyZone[] | undefined, signal: AbortSignal): Promise<RouteSpanResult> {
    const measurements = new Map<RouteSpanResult, ReturnType<typeof cyclingRouteMetrics>>()
    const metrics = (route: RouteSpanResult) => {
      const hit = measurements.get(route)
      if (hit) return hit
      const result = cyclingRouteMetrics(route)
      measurements.set(route, result)
      return result
    }
    const frozen = this.isNavigationCandidate(base) ?
      matchRoutedStops(base, waypoints)?.map((stop) => stop.point) : undefined
    // A distance profile still prices turns and crossings. Only the physical
    // lower bound through the same snapped stops can rule out a shorter road.
    const minimumM = frozen ? computeGeodesicLengthMeters(frozen) : Infinity
    const tunnels = exposedTunnels(base)
    const atLowerBound = mode === 'cycle-shortest' && !unknownBoarding(base) && !tunnels.length &&
      computeGeodesicLengthMeters(base.coordinates) <= minimumM + 1e-5
    const mayCompare = frozen && minimumM <= ROUTE_LEG_LIMIT_M && !atLowerBound &&
      (!opts.onlineBase || !frozen.some((stop) => isPrivateWaypoint(stop, zones)))
    const fixed = (route: RouteSpanResult) => this.isNavigationCandidate(route) &&
      (!frozen || !!matchRouteWaypoints(route.coordinates, frozen, 2))
    const constrained = mode === 'cycle-main' && mainRoadBudgetClipped(base.distanceM)
    const reviewingTerrain = opts.phase === 'review' && mode === 'cycle-main' && base.objective === 'climb'
    const safeGraphBypass = (route: RouteSpanResult) => tunnels.length > 0 && completeGraphRoute(route) &&
      avoidsExposedTunnels(base, tunnels, route)
    const study = async (route: RouteSpanResult, requested: CyclingMode) => {
      if (signal.aborted || !fixed(route)) return
      const checked = await this.applyLocalReviews(waypoints, requested, original, route, opts, zones, signal)
      if (fixed(checked)) return checked
    }
    const getCandidate = async () => {
      if (!mayCompare || signal.aborted || reviewingTerrain) return
      const opt = { ...opts, background: true, requiredStrategy: true }
      return timed(opts.timings, 'strategySolveMs', async () => {
        // Under a binding leg cap, spend the metered comparison on a bounded
        // distance-profile candidate first. Never promote it without main-road scoring.
        if (constrained && opts.onlineBase) {
          const terrain = await this.routeWithChunking(frozen, 'cycle-low-climb', signal, false, opt, zones)
          if (signal.aborted || fixed(terrain) && completeGraphRoute(terrain) && terrain.distanceM <= ROUTE_LEG_LIMIT_M &&
              mainRoadSelection(metrics(base), [metrics(terrain)]).index) return terrain
        }
        const profile = mode === 'cycle-shortest' ? 'cycle-low-climb' : mode
        const candidate = await this.routeWithChunking(frozen, profile, signal, false, opt, zones)
        // An over-limit main-road solve cannot enter the comparison. Try the
        // terrain-aware distance profile at the same snaps, still scored as main-road.
        if (mode === 'cycle-main' && !(constrained && opts.onlineBase) && candidate.distanceM > ROUTE_LEG_LIMIT_M && !signal.aborted &&
            (!opts.onlineBase || opts.phase === 'review' || (opts.publicGraphs?.remaining ?? 0) > 2)) {
          return this.routeWithChunking(frozen, 'cycle-low-climb', signal, false, opt, zones)
        }
        return candidate
      })
    }
    const nationalAllowed = mayCompare && !!this.nationalRoads && !this.offlineOnly && !opts.preview &&
      opts.onlineAllowed !== false && waypoints.every(isMainlandPoint) && !zones?.some(zone => zone.enabled)
    const roadKey = nationalAllowed && opts.graphScope && crypto.createHash('sha256').update(JSON.stringify([
      opts.graphScope, waypoints, frozen, opts.shapeIndices, opts.onlineBase, this.tiles?.revision, opts.passagePreferences,
      opts.nogos, opts.restrictedRoadNogos, opts.strictBikeAccess, base.source, base.elevationSource
    ])).digest('hex')
    if (roadKey && (!opts.strategyChange || opts.refreshGraph)) this.roadCandidates.delete(roadKey)
    const previous = roadKey ? this.roadCandidates.get(roadKey) : undefined
    const priorRoad = previous && previous.expires > Date.now() && fixed(previous.route) ? previous.route : undefined
    const nationalCandidate = priorRoad ?? (opts.phase !== 'first' && nationalAllowed && frozen && mode === 'cycle-main'
      ? this.preferNationalRoad(frozen, base, { ...opts, reserveEndpoints: !!opts.onlineBase &&
          !!resolveAmapKey(opts.amapReviewKey) && unmarkedCrossings(base).length > 0 }, zones, signal) : undefined)
    const compareMain = () => {
      if (mode === 'cycle-main' || !mayCompare || signal.aborted) return
      const reserve = opts.onlineBase && (tunnels.length || resolveAmapKey(opts.amapReviewKey)) ? 2 : 0
      if (opts.onlineBase && (opts.publicGraphs?.remaining ?? 0) <= reserve) return
      return timed(opts.timings, 'strategySolveMs', () => this.routeWithChunking(frozen, 'cycle-main', signal, false,
        { ...opts, background: true, reserveEndpoints: !!reserve }, zones))
    }
    const parallel = !opts.onlineBase || !tunnels.length && (opts.publicGraphs?.remaining ?? 0) >= 4
    const [reviewed, strategyRoute, national, parallelMain] = await Promise.all([
      // Keep a tunnel exclusion on the distance baseline in its own profile.
      // Trying the unconstrained main-road profile here duplicates the candidate
      // search and can consume the safety budget before a legal bypass is checked.
      this.applyLocalReviews(waypoints, reviewingTerrain ? 'cycle-low-climb' :
        mode === 'cycle-low-climb' || (tunnels.length && base.objective === 'distance')
        ? 'cycle-shortest' : mode, original, base, opts, zones, signal),
      getCandidate(), nationalCandidate, parallel ? compareMain() : undefined
    ])
    // On a metered server, finish the required profile and safety checks first.
    const extraMain = parallel ? parallelMain : await compareMain()
    let reviewedNational: RouteSpanResult | undefined
    const valid = [reviewed].filter(fixed)
    for (const route of [strategyRoute, extraMain, national]) {
      if (!route || signal.aborted || !fixed(route)) continue
      if (route.coordinates === base.coordinates && reviewed.coordinates === base.coordinates) {
        if (route.reviewWindows?.length && !reviewed.review) {
          const withReview = await study(route, mode)
          if (withReview) valid[0] = withReview
        } else if (route.parts?.some((p) => p.roadRef) && valid.length) valid[0] = { ...valid[0], parts: route.parts }
        continue
      }
      if (valid.some((v) => v.coordinates === route.coordinates)) continue
      const raw = metrics(route)
      if (valid.length) {
        const shortest = mode === 'cycle-low-climb' ? valid[0] : valid.reduce((a, b) => a.distanceM <= b.distanceM ? a : b)
        const m0 = metrics(shortest)
        if (unknownBoarding(route) > unknownBoarding(shortest)) continue
        if (!safeGraphBypass(route) && !exposedTunnels(route).length && mode !== 'cycle-main' && raw.distanceM >= m0.distanceM &&
            chooseCyclingStrategy(mode, m0, [raw]) === 0) continue
      }
      const checked = await study(route, route === extraMain ? 'cycle-main' : route.objective === 'climb' ? 'cycle-low-climb' : mode)
      if (checked) {
        valid.push(checked)
        if (route === national) {
          reviewedNational = checked
          // Only retain raw graph geometry which survived this review. On
          // reuse it still goes through fixed(), study() and the safety pool.
          if (roadKey && !priorRoad && !signal.aborted && auditedGraphRoute(route) && auditedGraphRoute(checked) &&
              route.coordinates.length <= 12000 && !route.review && !route.transientFailure &&
              !checked.transientFailure && !checked.blockedByProhibition && checked.distanceM <= ROUTE_LEG_LIMIT_M) {
            this.roadCandidates.set(roadKey, { expires: Date.now() + 5 * 60_000, route })
            if (this.roadCandidates.size > 6) this.roadCandidates.delete(this.roadCandidates.keys().next().value!)
          }
        }
      }
    }
    if (!valid.length) return reviewed
    // A safety reroute or graph rounding can yield a shorter audited baseline.
    const bypasses = valid.filter(safeGraphBypass)
    const reviewedBypass = !bypasses.length && fixed(reviewed) && avoidsExposedTunnels(base, tunnels, reviewed) &&
      [reviewed.review, ...reviewed.review?.otherSections ?? []].some((r) => r?.amapCheck?.status === 'detour')
    const pool = bypasses.length ? bypasses : reviewedBypass ? [reviewed] : valid
    const boarding = Math.min(...pool.map(unknownBoarding))
    const eligible = pool.filter((r) => unknownBoarding(r) === boarding)
    const measured = eligible.map(metrics)
    const choice = selectMeasuredCandidate(mode, measured, eligible[0] === reviewed)
    const shortest = eligible[choice.baseline], d0 = measured[choice.baseline]
    let selected = eligible[choice.selected]
    if (opts.phase === 'review' && reviewedNational && reviewedNational !== selected &&
        eligible.includes(reviewedNational) && reviewedNational.distanceM <= ROUTE_LEG_LIMIT_M) {
      const roadRef = reviewedNational.parts?.find(p => p.roadRef)?.roadRef
      const audited = reviewCrossingGeometry(reviewedNational)
      if (roadRef && !audited.blockedByProhibition) {
        const alternatives = [...selected.review?.alternatives ?? []]
        const choice = addRouteAlternative(alternatives, selected, audited,
          { id: 'national-road', source: 'brouter', section: 0, roadRef })
        if (choice) selected = { ...selected, review: {
          ...(selected.review ?? { reason: 'strategy', label: '国道备选', amapUrl: '', options: [] }), alternatives
        } }
      }
    }
    const assessed = [strategyRoute, extraMain].filter((r): r is RouteSpanResult => !!r && fixed(r))
    const comparable = choice.comparable ?? (choice.selected !== choice.baseline || (assessed.length
      ? assessed.some(route => comparableAscentSaving(d0, metrics(route)) !== undefined) : d0.ascentM !== undefined))
    const reference = bypasses.length || reviewedBypass ? base : shortest
    const exact = reference.objective === 'distance' && !unknownBoarding(reference)
    return { ...this.describeCyclingStrategy(mode, reference, selected, exact,
      bypasses.length ? undefined : comparable, metrics),
      dynamicSnap: base.dynamicSnap || selected.dynamicSnap }
  }

  private async routeWithAmap(waypoints: [number, number][], mode: CyclingMode, key: string, opts: RouteSearchOptions,
    privacyZones: PrivacyZone[] | undefined, previousRisks: RouteRiskSegment[] | undefined, signal: AbortSignal
  ): Promise<{ route: SingleRouteResult } | { warning: string }> {
    const avoid = opts.nogos ?? []
    const restrictions = previousRisks?.filter((risk) => risk.access || risk.kind === 'contraflow') ?? []
    const permitsRoad = (route: RouteResult) => {
      const line = route.coordinates
      if (conflictsWithRouteLimits(line, avoid, privacyZones)) return false
      const carriageways = route.parts?.some((part) => part.ferry)
        ? route.parts.filter((part) => !part.ferry).map((part) => line.slice(part.startIndex, part.endIndex + 1)) : [line]
      return carriageways.every((road) => !auditStructureAccess([], road).some((risk) => risk.access) &&
        !restrictions.some((risk) => usesRestrictedCarriageway(risk.coordinates, road)))
    }
    const replies = await Promise.all(waypoints.slice(1).map((to, i) => queryAmapCyclingPaths([waypoints[i], to], mode, key, signal, {
      endpointRadiusM: WAYPOINT_SNAP_RADIUS_M, cache: opts.providerQueryCache
    })))
    const spans = []
    for (const reply of replies) {
      if ('failure' in reply) return { warning: reply.failure.detail }
      const routes = reply.candidates.filter(hasContinuousProviderSteps).flatMap((choice) => {
        const route = providerRoadGeometry(choice, true)
        return route && permitsRoad(route) ? [{ ...route, distanceM: Math.round(computeGeodesicLengthMeters(route.coordinates)) }] : []
      })
      spans.push(routes)
    }
    const route = joinProviderRoadSpans(spans)
    if (!route || !permitsRoad(route)) return { warning: '高德未找到符合通行及接道条件的完整骑行路线' }
    const ferryNotice = route.parts.some((part) => part.ferry) ? '。含轮渡，请核对当日班次' : ''
    return { route: { ...route, warning: 'BRouter 服务暂不可用，已用高德普通自行车算路' + ferryNotice,
      parts: route.parts.map((part) => ({ ...part, profile: AMAP_BICYCLING_PROFILE })) } }
  }

  private isResolvedRoute(result: SingleRouteResult): boolean {
    return !result.aborted && result.source !== 'direct' && !!result.parts?.length &&
      result.parts.every((part) => part.source !== 'direct')
  }

  private isNavigationCandidate(result: RouteSpanResult): boolean {
    return this.isResolvedRoute(result) && !result.accessDataMissing && !result.risks?.some((risk) => risk.access)
  }

  /** Every returned choice goes through the same crossing audit, including a new
   * crossing reached while avoiding the first one. Restrictions live for this
   * calculation and direction only; a provider detour is not a legal prohibition. */
  private async applyLocalReviews(
    waypoints: [number, number][], mode: RouteReviewOption['mode'], original: RouteSpanResult, base: RouteSpanResult,
    options: RouteSearchOptions, zones: PrivacyZone[] | undefined, signal: AbortSignal
  ): Promise<RouteSpanResult> {
    const anchors = matchRoutedStops(base, waypoints)
    const stops = anchors?.map((p) => p.point)
    const reviews: CrossingReview[] = []
    const fullTripWindows = new Map<number, Set<ReviewWindow>>()
    const queried = new Map<string, { window: ReviewWindow; result: Promise<CrossingReview | undefined> }>()
    const disputed = new Map<string, ReviewedRestriction>()
    const candidates: ReviewCandidate[] = []
    const signedRoads = new WeakSet<RouteSpanResult>()
    const providerPreviews: RouteAlternative[] = []
    let providerWarning: string | undefined
    const prohibitedRoads = new Set<Coord[]>()
    const conditionalRoads = new Set<Coord[]>()
    const providersAllowed = options.phase !== 'first' && !this.offlineOnly && options.onlineAllowed !== false
    const canReviewUnmarked = providersAllowed && Boolean(resolveAmapKey(options.amapReviewKey))
    let advisoryReviews = 0
    const retainProhibitions = (route: RouteSpanResult) => {
      for (const risk of route.risks ?? []) if (risk.access === 'prohibited') prohibitedRoads.add(risk.coordinates)
      for (const row of route.auditRows ?? []) if (row) {
        const access = taggedAccess(parseTags(row.tags))
        if (access === 'prohibited') prohibitedRoads.add(row.slice)
        else if (access === 'unverified' || isTrueContraflowTags(row.tags)) conditionalRoads.add(row.slice)
      }
    }
    const passesProhibition = (line: Coord[]) => [...prohibitedRoads].some((axis) => usesRestrictedCarriageway(axis, line))
    retainProhibitions(original)
    retainProhibitions(base)
    const ordinaryRuns = new WeakMap<RouteSpanResult, Coord[][]>()
    const checkedVersion = new WeakMap<RouteSpanResult, { version: number; conflicts: ReviewedRestriction[] }>()
    const ordinaryRoads = (route: RouteSpanResult) => {
      let roads = ordinaryRuns.get(route)
      if (!roads) {
        // Check the motor carriageway to which the evidence applies. A separately
        // mapped cycleway can share a bridge and even its 2-D centre line.
        const separate = new Set<Coord>()
        for (const row of route.auditRows ?? []) {
          if (!row) continue
          const tags = parseTags(row.tags)
          if (tags.get('highway') === 'cycleway' || (tags.get('highway') === 'path' &&
              /^(yes|designated|permissive)$/.test(tags.get('bicycle') ?? ''))) {
            for (const p of row.slice.slice(1)) separate.add(p)
          }
        }
        for (const part of route.parts ?? []) if (part.ferry) {
          for (let i = part.startIndex + 1; i <= part.endIndex; i++) separate.add(route.coordinates[i])
        }
        roads = []
        let start = 0
        for (let i = 1; i <= route.coordinates.length; i++) {
          if (i < route.coordinates.length && !separate.has(route.coordinates[i])) continue
          if (i > start + 1) roads.push(route.coordinates.slice(start, i))
          start = i
        }
        ordinaryRuns.set(route, roads)
      }
      return roads
    }
    const blocked = (route: RouteSpanResult) => {
      if (!disputed.size) return []
      const cached = checkedVersion.get(route)
      if (cached?.version === disputed.size) return cached.conflicts
      const roads = ordinaryRoads(route)
      const conflicts = [...disputed.values()].filter(({ risk }) => roads.some((road) => usesRestrictedCarriageway(risk.coordinates, road)))
      checkedVersion.set(route, { version: disputed.size, conflicts })
      return conflicts
    }
    const batchRestrictions = async (route: RouteSpanResult) => {
      const version = disputed.size
      if (!this.native?.available || !version || checkedVersion.get(route)?.version === version) return
      const roads = ordinaryRoads(route)
      if (!roads.length || version * roads.length > 512 || version + roads.length > 512) return
      const restrictions = [...disputed.values()]
      const queries = restrictions.flatMap((_, reference) => roads.map((_, index) => ({
        reference, path: version + index, nearM: 4, minimumLengthM: 2, sharedRunM: 50
      })))
      const result = await this.native.align([...restrictions.map(({ risk }) => risk.coordinates), ...roads], queries, signal)
        .catch(() => undefined)
      if (result?.length !== queries.length || disputed.size !== version || signal.aborted) return
      const conflicts = restrictions.filter((_, index) =>
        result.slice(index * roads.length, (index + 1) * roads.length).includes('matches'))
      checkedVersion.set(route, { version, conflicts })
    }
    const needsConfirmation = (route: RouteSpanResult) => blocked(route).some((item) => item.needsAccessCheck)
    const knownSeparateLane = (route: RouteSpanResult, crossing: Coord[]) => route.auditRows?.some((r) => {
      if (!r || !r.tags.includes('separate')) return false
      const tags = parseTags(r.tags), side = tags.get('reversedirection') === 'yes' ? 'left' : 'right'
      return (tags.get('cycleway:' + side) ?? tags.get('cycleway:both') ?? tags.get('cycleway')) === 'separate' &&
        usesReviewedCrossing(r.slice, crossing)
    })
    const remember = (coordinates: Coord[], kind: 'bridge' | 'tunnel', label: string, check?: CrossingReview, needsAccessCheck = false) => {
      const key = JSON.stringify(coordinates.map(([x, y]) => [x, y]))
      const existing = disputed.get(key)
      if (existing) { existing.needsAccessCheck ||= needsAccessCheck; return }
      const i = Math.max(1, Math.floor(coordinates.length / 2))
      const [lon, lat] = interpolateRouteCoordinate(coordinates[i - 1], coordinates[i], 0.5)
      disputed.set(key, { risk: { kind, access: 'unverified', label, coordinates, sourceUrl: check?.review.amapUrl,
        distanceM: Math.round(computeGeodesicLengthMeters(coordinates)) }, nogo: { id: 'review-' + disputed.size, lon, lat, radiusM: 6 }, needsAccessCheck })
    }
    const priorReview = (window: ReviewWindow) => queried.get(reviewKey(window)) ??
      [...queried.values()].find(({ window: other }) => sameReviewCorridor(other, window))
    const getReview = (window: ReviewWindow, selected: RouteSpanResult, localChoices: boolean, onFullTrip = true) => {
      const key = reviewKey(window)
      const existing = priorReview(window)
      if (onFullTrip && window.waypointSpan !== undefined) {
        const inSpan = fullTripWindows.get(window.waypointSpan) ?? new Set<ReviewWindow>()
        inSpan.add(existing?.window ?? window)
        fullTripWindows.set(window.waypointSpan, inSpan)
      }
      if (existing) return existing.result
      const section = queried.size
      const pending = (async () => {
          const provider: RouteReviewOption[] = [], bypassedPortions: Coord[][] = []
          const review = await this.buildRouteReview(window, selected, mode, options, zones, signal, provider, localChoices, bypassedPortions)
          if (!review) return
          const entry = { review, provider, window, section, originalOptions: localChoices, bypassedPortions }
          reviews.push(entry)
          const crossing = window.crossing
          const nonCycling = crossing && review.amapCheck?.status === 'uncertain' && provider.some((choice) =>
            choice.parts?.some((p) => (p.ferry || p.warning) &&
              usesReviewedCrossing(crossing, choice.coordinates.slice(p.startIndex, p.endIndex + 1), 10)))
          if (crossing && window.kind && (window.reason === 'structure' || review.amapCheck?.status === 'detour' || nonCycling)) {
            const detail = review.amapCheck?.status === 'detour' ? '高德普通自行车方案均绕行，此处骑行通道待核实' : window.label
            remember(crossing, window.kind, detail, entry, window.reason === 'structure' || !!nonCycling || !!knownSeparateLane(selected, crossing))
          }
          return entry
        })()
      queried.set(key, { window, result: pending })
      return pending
    }
    const inspect = async (route: RouteSpanResult, routeStops: [number, number][], localChoices = false) => {
      retainProhibitions(route)
      if (!this.isNavigationCandidate(route)) return false
      if (this.native?.available) await batchRestrictions(route)
      if (!localChoices && needsConfirmation(route)) return false
      if (!signedRoads.has(route) && route.parts?.some((part) => part.source === 'amap-cycling' && !part.ferry &&
          auditStructureAccess([], route.coordinates.slice(part.startIndex, part.endIndex + 1)).some((risk) => risk.access))) return false
      const replacement = disputed.size > 0 || !!original.risks?.some((risk) => risk.access)
      // Each strategy has its own audited approach. A tunnel exclusion does
      // not turn an unchanged bridge on that approach into a new crossing.
      const followsRestriction = [...disputed.values()].some((item) => item.needsAccessCheck) || !!original.risks?.some((risk) => risk.access)
      const reference = !followsRestriction && this.isNavigationCandidate(original) ? base : original
      const crossings = carriagewayReviewCrossings(route.auditRows ?? [], replacement).filter((r) =>
        !r.replacementOnly || !usesReviewedCrossing(r.coordinates, reference.coordinates))
      // A corroborating provider line is advisory when RD5 lacks cycling access tags.
      if (canReviewUnmarked) for (const risk of unmarkedCrossings(route)) {
        if ((risk.kind === 'bridge' || risk.kind === 'tunnel') &&
            !crossings.some((crossing) => usesReviewedCrossing(risk.coordinates, crossing.coordinates))) {
          crossings.push({ kind: risk.kind, label: risk.label, coordinates: risk.coordinates })
        }
      }
      const separateEntries = new Set(crossings.filter((crossing) => knownSeparateLane(route, crossing.coordinates)))
      const windows = new Map(this.structureReviewWindows(route, routeStops, zones, crossings, 'carriageway')
        .map((window) => [window.crossing, window]))
      const checkCrossing = async (crossing: ReviewCrossing) => {
        const changedCrossing = replacement && !usesReviewedCrossing(crossing.coordinates, reference.coordinates)
        const window = windows.get(crossing.coordinates)
        if (window) {
          // An already audited ordinary bridge is eligible without a bicycle
          // tag. Reserve provider capacity for actual access and entrance doubts.
          if (!separateEntries.has(crossing) && !(changedCrossing && followsRestriction) && !priorReview(window)) {
            if (advisoryReviews >= MAX_ADVISORY_CROSSING_REVIEWS) return !signal.aborted
            advisoryReviews++
          }
          const entry = await getReview(window, route, localChoices, routeStops === stops || routeStops === waypoints)
          if (changedCrossing && entry?.review.amapCheck?.status !== 'corroborated') {
            remember(crossing.coordinates, crossing.kind, crossing.label, entry, !!knownSeparateLane(route, crossing.coordinates))
            if (needsConfirmation(route)) return false
          }
        }
        // An endpoint on a suspicious bridge may leave no approach on one side.
        // Keep such a section unresolved; never query a private point to fill a gap.
        else if (changedCrossing && (crossing.coordinates.some(isMainlandPoint) || (routeStops.every(isMainlandPoint) && routeStops.length > 0))) {
          remember(crossing.coordinates, crossing.kind, crossing.label, undefined, !!knownSeparateLane(route, crossing.coordinates))
          if (needsConfirmation(route)) return false
        }
        return !signal.aborted
      }
      crossings.sort((a, b) => Number(separateEntries.has(b)) - Number(separateEntries.has(a)) ||
        Number(b.kind === 'tunnel') - Number(a.kind === 'tunnel') ||
        computeGeodesicLengthMeters(b.coordinates) - computeGeodesicLengthMeters(a.coordinates))
      if (localChoices) {
        const checked = await Promise.all(crossings.map(checkCrossing))
        if (checked.includes(false)) return false
      } else for (const crossing of crossings) {
        if (!await checkCrossing(crossing) || needsConfirmation(route)) return false
      }
      return !signal.aborted && !needsConfirmation(route)
    }
    const originalAccess = original.risks?.filter((r) => (r.kind === 'bridge' || r.kind === 'tunnel') &&
      r.access && (r.access !== 'prohibited' || !this.isNavigationCandidate(base) || canReviewUnmarked)) ?? []
    await Promise.all(this.structureReviewWindows(original, waypoints, zones, policyReviewRisks(original.coordinates, originalAccess), 'structure')
      .map((window) => getReview(window, base, true)))
    await Promise.all((base.reviewWindows ?? []).map((window) => getReview(window, base, true)))
    const baselineSafe = await inspect(base, waypoints, true)
    const tunnels = exposedTunnels(base)
    for (const tunnel of tunnels) remember(tunnel.coordinates, 'tunnel', tunnel.label)
    const needsPrimaryCorrection = () => !baselineSafe || needsConfirmation(base) || tunnels.length > 0
    let optionalRoadBudget: AbortSignal | undefined
    const roadProofSignal = () => needsPrimaryCorrection() ? signal :
      (optionalRoadBudget ??= AbortSignal.any([signal, AbortSignal.timeout(options.strategyChange ? 3600 : OPTIONAL_REVIEW_BUDGET_MS)]))
    reviews.sort((a, b) => a.section - b.section)
    if (!reviews.length && !disputed.size) return base

    const safeCandidates: ReviewCandidate[] = []
    const competitive = (route: RouteSpanResult) => {
      const ferries = safeCandidates.filter((c) => c.route.parts?.some((p) => p.ferry) && !blocked(c.route).length &&
        (!unknownBoarding(c.route) || unknownBoarding(route)))
      const bestM = Math.min(...ferries.map((c) => c.route.distanceM))
      return route.distanceM <= bestM + Math.max(4500, bestM * 0.25)
    }
    const waterEvidence = new Map<string, Promise<RouteSpanResult>>()
    let recommendations = 0
    let processed = 0, reviewIndex = 0, triedNogos = -1, triedMatchedProfile = false
    if (stops && anchors && (this.isResolvedRoute(base) || this.isResolvedRoute(original))) {
      const amapKey = resolveAmapKey(options.amapReviewKey)
      const endpointChecks = new Map<string, Promise<{ provider: RouteReviewOption[]; choices: RouteReviewOption[]; amapCheck: RouteReview['amapCheck'] }>>()
      // One unambiguous dispute spanning both pins has the same lookup intent
      // even when the graph snapped the pins a few metres along the approaches.
      const spanWindow = (issues: CrossingReview[], ends: ReturnType<typeof reviewEndpoints>): ReviewWindow => {
        const matching = issues.filter(r => reviewEndpoints(r.window.coordinates).every((p, i) =>
          fastHaversineMeters(...p, ...ends[i]) <= 15))
        return matching.length === 1 ? { ...matching[0].window, coordinates: ends } :
          { reason: 'carriageway', label: '本段骑行复核', coordinates: ends }
      }
      const checkEndpoints = (url: string, window: ReviewWindow, graphEnds?: ReturnType<typeof reviewEndpoints>) => {
        let check = endpointChecks.get(url)
        if (!check) {
          check = (async () => {
            const prior = reviews.find((entry) => entry.review.amapUrl === url)
            if (prior) return { provider: prior.provider, choices: prior.review.options, amapCheck: prior.review.amapCheck }
            const provider: RouteReviewOption[] = [], choices: RouteReviewOption[] = []
            const amapCheck: RouteReview['amapCheck'] = providersAllowed
              ? await verifyAmapCycling(window, mode, choices, amapKey, signal, provider, undefined, graphEnds,
                this.native, options.providerQueryCache, true)
              : { status: 'unavailable', detail: '本段仅使用本地算路，未请求高德' }
            return { provider, choices, amapCheck }
          })()
          endpointChecks.set(url, check)
        }
        return check
      }
      const reviewedRoadSpans = new Set<number>()
      const roadEvidence = new Map<string, Promise<RouteSpanResult>>()
      const checkRoadProvider = (provider: RouteReviewOption[], span: number, section: number, fullSpan: boolean) =>
        timed(options.timings, 'providerConnectionMs', () => connectRoad(provider, span, section, fullSpan))
      const connectRoad = async (provider: RouteReviewOption[], span: number, section: number, fullSpan: boolean) => {
        const providerRoad = provider.filter((p) => !p.hasFerry && !p.requiresWalking && hasContinuousProviderSteps(p) &&
          !conflictsWithRouteLimits(p.coordinates, options.nogos ?? [], zones)).sort((a, b) => a.distanceM - b.distanceM)
        // A complete, permitted primary route can keep an unconnected provider
        // line as a comparison. Only its optional graph proofs share this cap.
        const proofSignal = roadProofSignal()
        // Prove any potentially overlapping statutory closure against a real local
        // directed graph. Both queries use only public points on this dispute.
        const solvePublicRoad = async (points: [number, number][]): Promise<RouteSpanResult> => {
          if (proofSignal.aborted || points.some((p) => isPrivateWaypoint(p, zones))) return directResult([], '接驳未核实')
          const road = await this.solveProviderConnection(points, proofSignal, {
            ...options, restrictedRoadNogos: [...disputed.values()].filter((r) => r.needsAccessCheck).map((r) => r.nogo), background: true
          }, zones)
          if (conflictsWithRouteLimits(road.coordinates, options.nogos ?? [], zones) || needsConfirmation(road) ||
              road.parts?.some((p) => p.ferry) || !await inspect(road, points)) {
            const graphFailure = road.graphFailure ?? (road.blockedByProhibition || road.risks?.some(r => r.access === 'prohibited')
              ? 'prohibited' : road.routingIssue?.code === 'unavailable' ? 'unavailable' :
                road.risks?.some(r => r.access) || needsConfirmation(road) ? 'crossing' : undefined)
            return { ...directResult([], '接驳未核实'), graphFailure }
          }
          return road
        }
        let shown = false
        const amapUrl = fullSpan && amapCyclingReviewUrl([waypoints[span], waypoints[span + 1]])
        for (const choice of providerRoad) {
          if (signal.aborted) return
          const raw = providerRoadGeometry(choice)
          if (!raw) continue
          if (passesProhibition(raw.coordinates)) {
            providerWarning = providerRoadWarnings.prohibited
            continue
          }
          const proof: { failure?: ProviderRoadFailure } = {}
          const solve = async (points: [number, number][]) => {
            const key = JSON.stringify(points.map(roundedPoint))
            const checked = roadEvidence.get(key) ?? solvePublicRoad(points)
            roadEvidence.set(key, checked)
            const result = await checked
            if (result.graphFailure || proofSignal.aborted) roadEvidence.delete(key)
            if (result.graphFailure === 'budget' || !proof.failure) proof.failure = result.graphFailure
            return result
          }
          const independent = [base, original, ...safeCandidates.map((c) => c.route)].filter((r) => this.isNavigationCandidate(r) && !blocked(r).length)
          const pending = reviews.some((r) => fullTripWindows.get(span)?.has(r.window) && r.window.crossing &&
            r.review.amapCheck?.status !== 'corroborated' &&
            unresolvedCarriageway(r.window.crossing, raw.coordinates, independent, r.review.amapCheck?.status === 'detour',
              fullSpan && r.review.amapUrl !== amapUrl ? r.provider.filter(hasContinuousProviderSteps) : []))
          const safeCrossings = !proofSignal.aborted && !needsConfirmation(raw) && !pending &&
            ![...conditionalRoads].some((r) => usesRestrictedCarriageway(r, raw.coordinates)) &&
            await verifyProviderRoadCrossings(raw, solve, proofSignal, () => { proof.failure = 'prohibited' })
          const road = safeCrossings ? await connectProviderRoad(raw, stops, span, solve, proofSignal,
            this.isResolvedRoute(base) ? base : original, reason => { proof.failure ??= reason }) : undefined
          const providerTrip = amapUrl ? { amapUrl, reportedDistanceM: choice.distanceM, connectedDistanceM: road?.distanceM } : undefined
          if (road && road.distanceM > ROUTE_LEG_LIMIT_M) proof.failure = 'limit'
          else if (road && !conflictsWithRouteLimits(road.coordinates, options.nogos ?? [], zones) && matchRouteWaypoints(road.coordinates, stops, 2)) {
            signedRoads.add(road)
            if (await inspect(road, stops)) {
              safeCandidates.push({ route: road, meta: { id: 'provider-road-' + span, section, source: 'amap', bypass: true, providerTrip } })
              return true
            }
            proof.failure = 'crossing'
          } else if (road) proof.failure = 'gap'
          const reason = proofSignal.aborted ? 'timeout' : proof.failure ?? (safeCrossings ? 'gap' : 'crossing')
          if (fullSpan) providerWarning ??= providerRoadWarnings[reason]
          if (reason === 'prohibited') continue
          // A signed same-stop trace may legitimately snap to another street. Show
          // its actual endpoints; a straight segment to our waypoint would be fictitious.
          if (!signal.aborted) {
            const connected = !fullSpan && attachProviderRoadPreview(raw, this.isResolvedRoute(base) ? base : original)
            const preview = fullSpan && stops.length === 2 ? raw : connected && matchRouteWaypoints(connected.coordinates, stops, 2) && connected
            if (preview && preview.distanceM > ROUTE_LEG_LIMIT_M) {
              providerWarning = '高德方案超过单段 250 km 上限，请拆分路段'
              continue
            }
            if (preview && !conflictsWithRouteLimits(preview.coordinates, options.nogos ?? [], zones) &&
                !passesProhibition(preview.coordinates)) {
              const middle = raw.coordinates[Math.floor(raw.coordinates.length / 2)]
              if (!providerPreviews.length && compareRoutePaths(preview, base).kind === 'different') {
                providerPreviews.push({ id: 'provider-road-review-' + span, section, source: 'amap', reviewOnly: true, providerTrip,
                  anchor: [middle[0], middle[1]], path: { ...routeGeometry(preview), needsManualVerify: true,
                    warning: '高德原线，' + providerRoadWarnings[reason] } })
              }
              shown = true
              if (!fullSpan || proofSignal.aborted) return true
            }
          }
          // Keep one genuine preview. A second variant in this same response
          // may ride another crossing and qualify without a new provider call.
        }
        return shown
      }
      let guidedExclusions = 0
      const solveAffectedRoadSpan = async () => {
        if (!providersAllowed || !amapKey?.trim() || signal.aborted || disputed.size < 2 ||
            disputed.size === guidedExclusions || (baselineSafe && !blocked(base).length) ||
            safeCandidates.some((c) => !blocked(c.route).length) ||
            [...waypoints, ...stops].some((point) => isPrivateWaypoint(point, zones))) return
        guidedExclusions = disputed.size
        const disputes = new Set([...disputed.values()].map((entry) => entry.risk.coordinates))
        const guided: [number, number][] = [stops[0]]
        let section: number | undefined
        for (let i = 0; i + 1 < stops.length; i++) {
          const reviewed = reviews.filter((entry) => entry.provider.length && entry.window.crossing && disputes.has(entry.window.crossing) &&
            fullTripWindows.get(i)?.has(entry.window))
          const providerEndpoints: [[number, number], [number, number]] = [waypoints[i], waypoints[i + 1]]
          const url = reviewed.length >= 2 && amapCyclingReviewUrl(providerEndpoints)
          if (url) {
            // Query only these adjacent user stops. Approach-only windows from a
            // ferry probe never inherit the index of an unrelated itinerary leg.
            const { provider } = await checkEndpoints(url, spanWindow(reviewed, providerEndpoints), [stops[i], stops[i + 1]])
            if (!reviewedRoadSpans.has(i)) {
              reviewedRoadSpans.add(i)
              await checkRoadProvider(provider, i, reviewed[0].section, true)
            }
            const ride = provider.filter((p) => !p.hasFerry && !p.requiresWalking &&
              !conflictsWithRouteLimits(p.coordinates, options.nogos ?? [], zones)).sort((a, b) => a.distanceM - b.distanceM)[0]
            if (ride) {
              const via = corridorGuides(ride.coordinates, waypointSpan(base.coordinates, anchors, i), 12)
              if (via.length) { guided.push(...via); section ??= reviewed[0].section }
            }
          }
          guided.push(stops[i + 1])
        }
        if (section === undefined || signal.aborted) return
        const budget = AbortSignal.any([roadProofSignal(), AbortSignal.timeout(OPTIONAL_REVIEW_BUDGET_MS)])
        const modeForConnection = mode === 'cycle-low-climb' ? mode : 'cycle-shortest'
        const candidate = await this.routeSingleSpan(guided, modeForConnection, budget, false, {
          ...options, restrictedRoadNogos: [...disputed.values()].map((entry) => entry.nogo), background: true
        }, zones)
        if (!candidate.parts?.some((part) => part.ferry) && matchRouteWaypoints(candidate.coordinates, stops, 2) &&
            matchRouteWaypoints(candidate.coordinates, guided, 25) &&
            competitive(candidate) && await inspect(candidate, stops)) {
          safeCandidates.push({ route: candidate, meta: { id: 'connected-road-span', section, source: 'brouter', bypass: true } })
        }
      }
      const addFerry = async (entry: CrossingReview, choice: RouteReviewOption, providerMatchesStops = false) => {
        const span = entry.window.waypointSpan
        if (span === undefined || !choice.hasFerry || conflictsWithRouteLimits(choice.coordinates, options.nogos ?? [], zones)) return
        const solveApproach = async (points: [number, number][]) => {
          const waterGates = new Map<string, NogoPoint>()
          for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
            const restrictedRoadNogos = [...disputed.values()].map((r) => r.nogo).concat([...waterGates.values()])
            const route = await this.routeWithChunking(points, mode, signal, false, { ...options, restrictedRoadNogos }, zones)
            const before = disputed.size + waterGates.size
            const ferries = route.parts?.filter((part) => part.ferry) ?? []
            if (!ferries.length && competitive(route) && await inspect(route, points)) return route
            // An approach to a chosen ferry must be on land. The road graph can otherwise
            // put the rider on a second boat back to the bank they just left.
            for (const part of ferries) {
              const i = Math.max(part.startIndex + 1, Math.ceil((part.startIndex + part.endIndex) / 2))
              const [lon, lat] = interpolateRouteCoordinate(route.coordinates[i - 1], route.coordinates[i], 0.5)
              const id = lon + ',' + lat
              waterGates.set(id, { id, lon, lat, radiusM: 6 })
            }
            if (disputed.size + waterGates.size === before) break
          }
          return directResult([], '渡口接驳尚未核实')
        }
        const probeWater = (points: [number, number][]) => {
          const key = JSON.stringify(points.map(roundedPoint))
          let probe = waterEvidence.get(key)
          if (!probe) {
            probe = this.routeSingleSpan(points, mode, signal, false, options, zones)
            waterEvidence.set(key, probe)
          }
          return probe
        }
        const ferry = await buildProviderFerryRoute(choice, stops, span, solveApproach, signal, probeWater, providerMatchesStops)
        if (ferry && competitive(ferry) && matchRouteWaypoints(ferry.coordinates, stops)?.every((p) => p.distanceM < 2) && await inspect(ferry, stops)) {
          safeCandidates.push({ route: ferry, crossing: entry.window.crossing,
            meta: { id: entry.section + '-' + choice.id, section: entry.section, source: 'amap', bypass: true } })
        }
      }
      const inspectCandidate = async (candidate: ReviewCandidate) => {
        if (competitive(candidate.route) && matchRouteWaypoints(candidate.route.coordinates, stops)?.every((point) => point.distanceM < 2) &&
            await inspect(candidate.route, stops)) {
          safeCandidates.push(candidate)
          return true
        }
        return false
      }
      const addRecommendation = async (entry: CrossingReview) => {
        if (recommendations >= 2 || signal.aborted) return
        const attempted = await timed(options.timings, 'providerConnectionMs', () =>
          this.completeReviewOptions(stops, anchors, base, entry, candidates,
            { ...options, restrictedRoadNogos: [...disputed.values()].map((r) => r.nogo) }, zones, roadProofSignal(), needsPrimaryCorrection()))
        if (attempted) recommendations++
      }
      const pendingOptions: CrossingReview[] = []
      const issuesFor = (windows: Set<ReviewWindow>) => reviews.filter((r) =>
        r.originalOptions && windows.has(r.window) && r.window.crossing &&
        (r.window.reason === 'structure' || r.review.amapCheck?.status === 'detour' || r.review.amapCheck?.status === 'uncertain') &&
        r.provider.some((p) => !p.hasFerry && !p.requiresWalking))
      const reserveEndpoints = !!options.onlineBase && canReviewUnmarked && [...fullTripWindows].some(([i, windows]) => {
        const issues = issuesFor(windows)
        return issues.length > 0 && !issues.some(r => r.provider.some(p => p.hasFerry)) &&
          !!amapCyclingReviewUrl([waypoints[i], waypoints[i + 1]])
      })
      if (disputed.size > 1 && !reviews.some((entry) => entry.provider.some((choice) => choice.hasFerry))) {
        await solveAffectedRoadSpan()
      }
      // Bound iterative searches; exhausting a budget never turns a pending bridge into a recommendation.
      for (let round = 0; round < 5 && !signal.aborted; round++) {
        if (safeCandidates.some((c) => c.meta.id === 'connected-road-span' && !blocked(c.route).length)) break
        const end = reviews.length
        for (; reviewIndex < end; reviewIndex++) {
          const entry = reviews[reviewIndex]
          const correction = entry.window.crossing && (entry.review.amapCheck?.status === 'detour' || entry.review.amapCheck?.status === 'uncertain')
          if (entry.originalOptions || (correction && !safeCandidates.some((c) => !unknownBoarding(c.route) && !blocked(c.route).length))) {
            for (const choice of entry.provider.filter((c) => c.hasFerry).sort((a, b) => a.distanceM - b.distanceM)) await addFerry(entry, choice)
          }
          // Rechecking a proposed path is a safety test, not a new request for more
          // alternatives. Recursively branching at each inspected bridge wastes API
          // calls and can turn a short crossing into an 80 km suggestion.
          if (entry.originalOptions) {
            // Safety detours run first. Drain optional local proposals only
            // after both ends of the whole provider trip have had a chance.
            if (reserveEndpoints && baselineSafe && !needsConfirmation(base)) pendingOptions.push(entry)
            else await addRecommendation(entry)
          }
          if (entry.bypassedPortions?.length && !triedMatchedProfile) {
            triedMatchedProfile = true
            const optional = !needsPrimaryCorrection()
            const budget = roadProofSignal()
            const other = await this.routeWithChunking(stops, complementaryMode(mode), budget, false,
              { ...options, background: optional, reserveEndpoints: reserveEndpoints && optional }, zones)
            candidates.push({ route: other, crossing: entry.window.crossing,
              meta: { id: entry.section + '-matched-approach', section: entry.section, source: 'brouter' } })
          }
        }
        const needsNogo = needsPrimaryCorrection() || reviews.some(({ window, review }) =>
          review.amapCheck?.status === 'detour' && window.crossing && usesRestrictedCarriageway(window.crossing, base.coordinates))
        if (needsNogo && disputed.size && triedNogos !== disputed.size) {
          triedNogos = disputed.size
          const optional = !needsPrimaryCorrection()
          const budget = roadProofSignal()
          const optionsWithNogos = { ...options, restrictedRoadNogos: [...disputed.values()].map((r) => r.nogo), background: optional }
          const otherMode = complementaryMode(mode)
          const issue = reviews.find((entry) => entry.window.crossing && usesReviewedCrossing(entry.window.crossing, base.coordinates))
          // Keep local parallelism. On a metered public graph, try a second
          // profile only if the first one failed to prove a complete bypass.
          const metered = !!options.onlineBase && tunnels.length > 0
          const secondary = () => this.routeWithChunking(stops, otherMode, budget, false, optionsWithNogos, zones)
          const [detour, parallel] = await Promise.all([
            this.routeWithChunking(stops, mode, budget, false, optionsWithNogos, zones),
            metered ? undefined : secondary()
          ])
          const primary: ReviewCandidate = { route: detour, crossing: issue?.window.crossing,
            meta: { id: (issue?.section ?? 0) + '-verified', section: issue?.section ?? 0, source: 'brouter', bypass: true } }
          const checkFirst = metered && completeGraphRoute(detour) && avoidsExposedTunnels(base, tunnels, detour)
          if (!checkFirst) candidates.push(primary)
          if (!checkFirst || !await inspectCandidate(primary) || blocked(detour).length) {
            const other = parallel ?? await secondary()
            candidates.push({ route: other, crossing: issue?.window.crossing,
              meta: { id: (issue?.section ?? 0) + '-frontage', section: issue?.section ?? 0, source: 'brouter' } })
            if (!optional && !budget.aborted && (!this.isNavigationCandidate(other) || blocked(other).length)) {
              // An exclusion may sit on a separately mapped cycleway on the same deck.
              const separate = await this.routeWithChunking(stops, otherMode, budget, false, { ...options, background: optional }, zones)
              candidates.push({ route: separate, crossing: issue?.window.crossing,
                meta: { id: (issue?.section ?? 0) + '-separate', section: issue?.section ?? 0, source: 'brouter' } })
            }
          }
        }
        candidates.splice(processed, candidates.length - processed, ...candidates.slice(processed).sort((a, b) => a.route.distanceM - b.route.distanceM))
        for (; processed < candidates.length; processed++) {
          await inspectCandidate(candidates[processed])
        }
        if (reviewIndex >= reviews.length && ((baselineSafe && !blocked(base).length) || !disputed.size || triedNogos === disputed.size)) break
      }
      // A failed review centred on the old bridge may select a dock approach on
      // the wrong street for the rider's actual stop. For one affected short
      // waypoint span only, request the rider's two real graph positions once.
      const needFerry = !signal.aborted && canReviewUnmarked &&
        (!baselineSafe || !!blocked(base).length) && !safeCandidates.some((c) => !blocked(c.route).length)
      if (needFerry) {
        const affected = reviews.filter(({ window, review }) => window.waypointSpan !== undefined && window.crossing &&
          (window.reason === 'structure' || review.amapCheck?.status === 'detour' || blocked(base).some(({ risk }) => risk.coordinates === window.crossing)))
        const spans = new Set(affected.map((r) => r.window.waypointSpan!))
        // A same-stop query resolves a known sailing's landside connection. Without
        // an actual ferry step in this span the provider has given no such lead.
        const entry = affected.find(({ provider }) => provider.some((p) => p.hasFerry))
        if (spans.size === 1 && entry) {
          const span = entry.window.waypointSpan!
          const endpoints: [[number, number], [number, number]] = [stops[span], stops[span + 1]]
          const url = amapCyclingReviewUrl(endpoints)
          if (url && fastHaversineMeters(...endpoints[0], ...endpoints[1]) <= 12000 && !endpoints.some((p) => isPrivateWaypoint(p, zones))) {
            const prior = reviews.find((r) => r.review.amapUrl === url && r.window.waypointSpan === span)
            let checked = prior
            if (!checked) {
              const window: ReviewWindow = { ...entry.window, coordinates: endpoints }
              const { provider, choices, amapCheck } = await checkEndpoints(url, window)
              if (provider.some((p) => p.hasFerry)) {
                checked = { window, section: queried.size, provider, originalOptions: false, review: {
                  reason: window.reason, label: '实际途经点轮渡复核', amapUrl: url, options: choices, amapCheck } }
                reviews.push(checked)
              }
            }
            if (checked) for (const choice of checked.provider.filter((p) => p.hasFerry).sort((a, b) => a.distanceM - b.distanceM)) {
              await addFerry(checked, choice, true)
            }
          }
        }
      }
      await solveAffectedRoadSpan()
      if (!signal.aborted && providersAllowed && amapKey?.trim() && ![...waypoints, ...stops].some((p) => isPrivateWaypoint(p, zones))) {
        for (const [span, windows] of fullTripWindows) {
          if (reviewedRoadSpans.has(span)) continue
          const issues = issuesFor(windows)
          if (!issues.length || issues.some((r) => r.provider.some((p) => p.hasFerry))) continue
          const ends: [[number, number], [number, number]] = [waypoints[span], waypoints[span + 1]], url = amapCyclingReviewUrl(ends)
          if (!url) continue
          const local = issues.find((r) => r.review.amapUrl === url)
          // One uncertain crossing can often be resolved with the existing local
          // response, connected to both original stops over the road network.
          if (!local && issues.length === 1 && base.distanceM <= ROUTE_LEG_LIMIT_M && mode !== 'cycle-shortest') {
            const attached = await checkRoadProvider(issues[0].provider, span, issues[0].section, false)
            if (attached) continue
          }
          // Rechecking the same crossing from the original pins (rather than
          // the graph snaps) must still revalidate the provider connections.
          const window = spanWindow(issues, ends)
          const full = local?.provider ?? (await checkEndpoints(url, window, [stops[span], stops[span + 1]])).provider
          await checkRoadProvider(full, span, issues[0].section, true)
        }
      }
      for (const entry of pendingOptions) {
        if (!options.publicGraphs?.remaining || signal.aborted) break
        if (baselineSafe && !blocked(base).length && safeCandidates.some(c => signedRoads.has(c.route) && !blocked(c.route).length)) break
        await addRecommendation(entry)
        for (; processed < candidates.length; processed++) await inspectCandidate(candidates[processed])
      }
    }
    let safe = safeCandidates.filter((c) => competitive(c.route) &&
      (signedRoads.has(c.route) ? !needsConfirmation(c.route) && !passesProhibition(c.route.coordinates) : !blocked(c.route).length))
    const allowedOriginal = (baselineSafe || signal.aborted) && this.isNavigationCandidate(base) && !needsConfirmation(base) &&
      !ordinaryRoads(base).some(passesProhibition)
    const confirmedTunnelDetour = tunnels.some((tunnel) => reviews.some(({ window, review }) =>
      review.amapCheck?.status === 'detour' && window.kind === 'tunnel' && window.crossing &&
      usesRestrictedCarriageway(tunnel.coordinates, window.crossing)))
    const graphBypasses = safe.filter(({ route }) => tunnels.length && auditedGraphRoute(route) && avoidsExposedTunnels(base, tunnels, route))
    let tunnelBypasses = graphBypasses.filter(({ route }) => completeGraphRoute(route))
    if (!tunnelBypasses.length && confirmedTunnelDetour) {
      tunnelBypasses = graphBypasses.length ? graphBypasses : safe.filter(({ route }) => signedRoads.has(route) &&
        avoidsExposedTunnels(base, tunnels, route) && tunnels.every((t) => bypassesReviewedCrossing(t.coordinates, base.coordinates, route.coordinates)))
    }
    if (!allowedOriginal && !tunnelBypasses.length && !safe.some((c) => !signedRoads.has(c.route))) {
      // The service's line by itself cannot establish a new river crossing
      // when the native graph found no connected and audited crossing at all.
      const [unconfirmed] = safe.filter((c) => signedRoads.has(c.route))
      if (unconfirmed && !providerPreviews.length) {
        const { route, meta } = unconfirmed, [x, y] = route.coordinates[Math.floor(route.coordinates.length / 2)]
        providerPreviews.push({ ...meta, anchor: [x, y], reviewOnly: true, path: { ...routeGeometry(route),
          needsManualVerify: true, warning: '高德原线，路网尚未核实连续过桥或过隧通道' } })
      }
      safe = safe.filter((c) => !signedRoads.has(c.route))
    }
    let selected = base
    const rank = (a: RouteSpanResult, b: RouteSpanResult) => compareAuditedRoutes(a, b, mode)
    // The provider's choice of a different road alone never turns an ordinary
    // non-motorway into a closure. A genuine prohibition, concrete opposite-
    // lane/walking evidence or an independently verified water crossing can
    // justify preferring a replacement; regular alternatives remain selectable.
    const confirmedWaterInstead = safe.some((c) => c.route.parts?.some((p) => p.ferry && p.ferry.bicycle !== 'unknown')) &&
      reviews.some((r) => r.review.amapCheck?.status === 'detour' && r.provider.some((p) => p.hasFerry) &&
        r.window.crossing && usesRestrictedCarriageway(r.window.crossing, base.coordinates))
    const replace = !allowedOriginal || tunnelBypasses.length > 0 || confirmedWaterInstead ||
      (unknownBoarding(base) && safe.some((c) => !unknownBoarding(c.route)))
    if (replace) {
      if (!safe.length && !allowedOriginal) {
        // A rejected motor carriageway may have a different, ordinarily
        // rideable graph route for which the provider was unavailable or chose
        // another road. It has already passed the same full native audit.
        safe = safeCandidates.filter((c) => !needsConfirmation(c.route) && !signedRoads.has(c.route) && competitive(c.route))
      }
      const best = [...(tunnelBypasses.length ? tunnelBypasses : safe)].sort((a, b) => rank(a.route, b.route))[0]
      if (best) {
        selected = { ...best.route, warning: [best.route.warning, '已避开未获确认的骑行通道'].filter(Boolean).join('。') }
        if (allowedOriginal && best.route.coordinates !== base.coordinates) safe.push({ route: base,
          meta: { id: 'original-road', section: 0, source: 'brouter' } })
      } else if (!allowedOriginal && this.isResolvedRoute(base)) {
        const risks = [...(base.risks ?? []), ...blocked(base).map((hit) => hit.risk)]
        const warning = [base.warning, '未找到已核实的过桥、过隧或携车轮渡路线，仅保存草稿'].filter(Boolean).join('。')
        selected = { ...base, source: 'direct', needsManualVerify: true, risks, warning,
          parts: base.parts?.map((part) => ({ ...part, source: 'direct', warning })) }
      }
    } else {
      // Prefer a confirmed alternative to a bypassed entrance only if a real,
      // continuous waypoint route follows the independently matched local road.
      // A difference of geometry alone never changes access or invalidates a trip.
      const portionsUsed = (entry: CrossingReview, route: RouteSpanResult) => entry.bypassedPortions?.some((portion) =>
        ordinaryRoads(route).some((road) => usesRestrictedCarriageway(portion, road)))
      const partial = reviews.filter((entry) => portionsUsed(entry, base))
      const aligns = (route: RouteSpanResult) => partial.every((entry) => !portionsUsed(entry, route) &&
        entry.review.options.some((choice) => choice.id !== 'current' && choice.amapMatched && usesReviewedCrossing(choice.coordinates, route.coordinates, 20)))
      if (partial.length) {
        const best = safe.filter((c) => !unknownBoarding(c.route) && aligns(c.route)).sort((a, b) => a.route.distanceM - b.route.distanceM)[0]?.route
        if (best) {
          selected = { ...best, warning: [best.warning, '已采用本地与高德骑行路线一致的接道'].filter(Boolean).join('。') }
          safe = safe.filter((c) => !blocked(c.route).length && partial.every((entry) => !portionsUsed(entry, c.route)))
        }
      }
    }
    if (allowedOriginal && !tunnelBypasses.length && this.isNavigationCandidate(selected) &&
        (mode === 'cycle-shortest' || mode === 'cycle-low-climb' || selected.distanceM > ROUTE_LEG_LIMIT_M)) {
      const better = safe.filter(({ route }) => route.distanceM <= ROUTE_LEG_LIMIT_M && rank(route, selected) < 0)
        .sort((a, b) => rank(a.route, b.route))[0]
      if (better) {
        if (selected.distanceM <= ROUTE_LEG_LIMIT_M && !blocked(selected).length) safe.push({ route: selected,
          meta: { id: 'original-road', section: 0, source: 'brouter' } })
        selected = better.route
      }
    }
    if (reviews.length) {
      const alternatives: RouteAlternative[] = []
      const value = ({ route, meta }: ReviewCandidate) => route.parts?.some((p) => p.ferry && p.ferry.bicycle !== 'unknown') ? 3 :
        meta.bypass ? 2 : meta.roadRef ? 1 : 0
      const realProvider = safe.filter((c) => signedRoads.has(c.route))
      if (this.isNavigationCandidate(selected)) for (const c of [...realProvider, ...safe.sort((a, b) => unknownBoarding(a.route) - unknownBoarding(b.route) ||
        value(b) - value(a) || a.route.distanceM - b.route.distanceM || Number(b.meta.source === 'amap') - Number(a.meta.source === 'amap'))]) {
        if (c.route.coordinates === selected.coordinates) continue
        const audited = reviewCrossingGeometry(c.route)
        if (audited.blockedByProhibition) continue
        const alternative = addRouteAlternative(alternatives, selected, c.route, c.meta, c.crossing)
        if (!alternative) continue
        if (audited !== c.route) {
          alternative.path.risks = audited.risks
          alternative.path.needsManualVerify = audited.needsManualVerify
          alternative.path.warning = audited.warning
        }
        break
      }
      if (!realProvider.length && providerPreviews.length && !passesProhibition(providerPreviews[0].path.coordinates)) alternatives.push(providerPreviews[0])
      const [first, ...other] = reviews.map((r) => r.review)
      selected = { ...selected, dynamicSnap: base.dynamicSnap || selected.dynamicSnap,
        review: { ...first, otherSections: other.length ? other : undefined, alternatives,
          providerWarning: !realProvider.length && !providerPreviews.length ? providerWarning : undefined } }
    }
    return selected
  }

  private structureReviewWindows(
    original: RouteSpanResult, waypoints: [number, number][], privacyZones: PrivacyZone[] | undefined,
    risks: Pick<RouteRiskSegment, 'label' | 'coordinates' | 'kind'>[], reason: 'structure' | 'carriageway'
  ): ReviewWindow[] {
    if (!risks.length || !this.isResolvedRoute(original)) return []
    const anchors = matchRoutedStops(original, waypoints)
    if (!anchors) return []
    const windows: ReviewWindow[] = []
    for (let i = 0; i < anchors.length - 1; i++) {
      const span = waypointSpan(original.coordinates, anchors, i)
      for (const risk of risks) {
        const window = structureReviewWindow(span, risk, reason)
        if (!window) continue
        const points = reviewEndpoints(window.coordinates)
        if (!points.some((point) => isPrivateWaypoint(point, privacyZones)) && amapCyclingReviewUrl(points)) {
          if (risk.kind === 'bridge' || risk.kind === 'tunnel') windows.push({ ...window, kind: risk.kind, waypointSpan: i })
        }
      }
    }
    for (const risk of risks) {
      if (windows.some((w) => w.crossing === risk.coordinates) || (risk.kind !== 'bridge' && risk.kind !== 'tunnel')) continue
      // A real via can fall on the crossing. The provider still checks both approaches;
      // a local option without a single waypoint span cannot replace that via.
      const window = structureReviewWindow(original.coordinates, risk, reason)
      if (window && amapCyclingReviewUrl(reviewEndpoints(window.coordinates)) &&
          !reviewEndpoints(window.coordinates).some((p) => isPrivateWaypoint(p, privacyZones))) windows.push({ ...window, kind: risk.kind })
    }
    for (const window of windows) {
      if (!window.crossing) continue
      const axis = new Set(window.crossing.map(p => p[0] + ',' + p[1]))
      const roads = new Set<string>()
      for (const row of original.auditRows ?? []) {
        if (!row || !row.slice.some(p => axis.has(p[0] + ',' + p[1]))) continue
        const tags = parseTags(row.tags)
        if (!tags.has(window.kind!)) continue
        roads.add(['highway', 'bridge', 'tunnel', 'layer', 'oneway', 'reversedirection', 'ref', 'bicycle', 'access']
          .map(k => tags.get(k) ?? '').join('|'))
      }
      if (roads.size) window.roadEvidence = [...roads].sort().join(';')
    }
    return windows
  }

  private async buildRouteReview(
    window: ReviewWindow,
    selected: RouteSpanResult,
    mode: RouteReviewOption['mode'],
    options: RouteSearchOptions,
    privacyZones: PrivacyZone[] | undefined,
    signal: AbortSignal, providerPaths: RouteReviewOption[], localChoices: boolean, bypassedPortions: Coord[][]
  ): Promise<RouteReview | undefined> {
    const points = reviewEndpoints(window.coordinates)
    if (points.some((point) => isPrivateWaypoint(point, privacyZones))) return
    const amapUrl = amapCyclingReviewUrl(points)
    if (!amapUrl) return

    const { nationalRoad } = window
    const makeOption = (id: RouteReviewOption['id'], mode: RouteReviewOption['mode'], coordinates: Coord[], candidate?: RouteSpanResult): RouteReviewOption => ({
      id, mode, coordinates,
      distanceM: Math.round(computeGeodesicLengthMeters(coordinates)),
      ascentM: !candidate?.parts?.some((part) => part.gradeUnknown) && coordinates.every((coord) => isValidElevation(coord[2]))
        ? routeGain(coordinates, unknownGradeEdges(candidate?.parts)).ascentM : undefined,
      roadRef: nationalRoad && followedNationalRoad(coordinates, new Map([[nationalRoad.ref, nationalRoad.lines]]), nationalRoad.toleranceM,
        mainRoadStructureEnds(candidate?.auditRows)),
      hasFerry: candidate?.parts?.some((part) => part.ferry) || undefined
    })
    const choices: RouteReviewOption[] = []
    const add = (option: RouteReviewOption) => {
      if (!choices.some((existing) => sameReviewPath(existing, option))) choices.push(option)
    }
    if (window.reason === 'structure') {
      const uncertain = makeOption('unverified', mode, window.coordinates)
      if (this.isNavigationCandidate(selected)) {
        const section = sharedReviewSection(selected.coordinates, points)
        if (section) {
          const current = makeOption('current', mode, section)
          if (!sameReviewPath(current, uncertain)) add(current)
        }
      }
      add(uncertain)
    } else {
      add(makeOption('current', mode, window.coordinates))
    }

    const key = resolveAmapKey(options.amapReviewKey)
    const verify = () => verifyAmapCycling(window, mode, choices, key, signal, providerPaths, bypassedPortions,
      undefined, this.native, options.providerQueryCache, !localChoices)
    const amapCheck: RouteReview['amapCheck'] = options.phase === 'first' || this.offlineOnly || options.onlineAllowed === false
      ? { status: 'unavailable', detail: '本段仅使用本地算路，未请求高德' }
      : await verify()
    if (signal.aborted) return

    // Only probe a second strategy where independent traces indicate a different
    // entrance, or one local graph route for a measurable national-road detour.
    const testEntrance = localChoices && bypassedPortions.length > 0
    const testNationalRoad = localChoices && nationalRoad && amapCheck?.status !== 'national-road'
    if (testEntrance || testNationalRoad) {
      const choiceMode = testEntrance ? complementaryMode(mode) : mode
      const budget = AbortSignal.any([signal, AbortSignal.timeout(4500)])
      const candidate = await this.routeSingleSpan(points, choiceMode, budget, false,
        { ...options, background: true, reserveEndpoints: !!key?.trim() && providerPaths.length > 0 }, privacyZones,
        false, testEntrance ? 0 : 1)
      const matches = this.isNavigationCandidate(candidate) && matchRouteWaypoints(candidate.coordinates, points)
      if (matches && matches.every((match) => match.distanceM <= 80)) {
        const choice = makeOption(testEntrance ? 'other-mode' : 'alternate', choiceMode, candidate.coordinates, candidate)
        if (testEntrance && !choice.hasFerry) choice.amapMatched = providerPaths.some((provided) => !provided.hasFerry && !provided.requiresWalking &&
          Math.abs(choice.distanceM - provided.distanceM) <= Math.max(45, provided.distanceM * 0.06) &&
          matchesCyclingPath(choice.coordinates, provided.coordinates))
        if (choice.amapMatched) {
          const duplicate = choices.findIndex((option) => option.id.startsWith('amap-') && sameReviewPath(choice, option))
          if (duplicate < 0) choices.push(choice)
          else choices[duplicate] = choice
        } else if (testNationalRoad && choice.roadRef === nationalRoad.ref &&
            choice.distanceM + MIN_MEANINGFUL_SAVING_M < choices[0].distanceM) add(choice)
      }
      if (testEntrance && !choices.some((choice) => choice.id === 'other-mode' && choice.amapMatched)) bypassedPortions.length = 0
    }
    return { reason: window.reason, label: window.label, amapUrl, options: choices, amapCheck }
  }

  private async completeReviewOptions(
    stops: [number, number][], originalStops: MatchedRoutePoint[], baseline: RouteSpanResult, entry: CrossingReview,
    candidates: ReviewCandidate[], options: RouteSearchOptions, privacyZones: PrivacyZone[] | undefined, signal: AbortSignal,
    needsSafePath: boolean
  ): Promise<boolean> {
    const { window, review, provider: providerPaths, section } = entry
    const span = window.waypointSpan
    if (span === undefined || span + 1 >= stops.length || signal.aborted) return false
    const local = review.options.filter((choice) => choice.id === 'alternate' || (choice.id === 'other-mode' && choice.amapMatched))
    const proposals = [...local, ...providerPaths].filter((choice) => !choice.requiresWalking && !choice.hasFerry)
    if (!proposals.length) return false
    const original = waypointSpan(baseline.coordinates, originalStops, span)
    const originalSection = { coordinates: window.coordinates }
    const originalLength = computeGeodesicLengthMeters(window.coordinates)
    const optionalExtraM = Math.max(1500, baseline.distanceM * 0.25)
    const useful = proposals.filter((choice) => {
      if (!needsSafePath && !choice.amapMatched && choice.distanceM > originalLength + optionalExtraM) return false
      return !!choice.amapMatched || (!!window.crossing && bypassesReviewedCrossing(window.crossing, window.coordinates, choice.coordinates)) ||
        (window.nationalRoad ? choice.roadRef === window.nationalRoad.ref && choice.distanceM + MIN_MEANINGFUL_SAVING_M < originalLength :
          compareRoutePaths({ coordinates: choice.coordinates }, originalSection).kind === 'different')
    }).sort((a, b) => Number(!!b.amapMatched) - Number(!!a.amapMatched) || a.distanceM - b.distanceM)
    if (!useful.length) return false
    const anchorCorridor = anchorReviewCorridor(original, window.coordinates)
    for (const choice of useful) {
      const provider = choice.id.startsWith('amap-')
      if (provider && conflictsWithRouteLimits(choice.coordinates, options.nogos ?? [], privacyZones)) continue
      const corridor = anchorCorridor(choice.coordinates)
      const via = corridorGuides(corridor.coordinates, original, provider ? 12 : 5)
      if (!via.length) continue
      const guided = [...stops.slice(0, span + 1), ...via, ...stops.slice(span + 1)]
      // Draw only the audited BRouter geometry. Provider points constrain a single
      // graph solve and cannot supply road segments or overwrite mandatory stops.
      const budget = AbortSignal.any([signal, AbortSignal.timeout(needsSafePath ? 8000 : 4500)])
      const route = await this.routeSingleSpan(guided, choice.mode, budget, false, { ...options, background: !needsSafePath }, privacyZones)
      if (!this.isNavigationCandidate(route)) return true
      if (!needsSafePath && !choice.amapMatched && route.distanceM > baseline.distanceM + optionalExtraM) return true
      const viaOriginalM = baseline.distanceM + corridor.extraM
      if (!window.crossing && route.distanceM > viaOriginalM + Math.max(150, viaOriginalM * 0.02)) return true
      const anchors = matchRouteWaypoints(route.coordinates, stops)
      if (!anchors || anchors.some((m) => m.distanceM >= 2)) return true
      const road = waypointSpan(route.coordinates, anchors, span)
      if (!followsCorridor(corridor.coordinates, road, via, provider)) return true
      const bypass = window.crossing && bypassesReviewedCrossing(window.crossing, window.coordinates, road)
      if (provider && review.amapCheck?.status === 'detour' && window.crossing && !bypass) return true
      if (provider && choice.passesReviewCrossing && window.crossing) {
        const crossing = sharedReviewSection(road, reviewEndpoints(window.crossing))
        if (!crossing || !matchesCyclingPath(window.crossing, crossing)) return true
      }
      const sectionPath = sharedReviewSection(road, reviewEndpoints(choice.coordinates))
      const national = window.nationalRoad
      const roadRef = national && sectionPath && followedNationalRoad(sectionPath, new Map([[national.ref, national.lines]]),
        national.toleranceM, mainRoadStructureEnds(route.auditRows))
      if (national && !roadRef) return true
      candidates.push({ route, crossing: window.crossing, meta: {
        id: section + '-' + choice.id, section, source: provider || choice.amapMatched ? 'amap' : 'brouter',
        bypass, roadRef
      } })
      return true
    }
    return false
  }


  private async resolveStructureAccess(
    waypoints: [number, number][],
    mode: RoutingMode,
    original: RouteSpanResult,
    options: RouteSearchOptions,
    privacyZones: PrivacyZone[] | null | undefined,
    signal: AbortSignal, allowProfileFallback = true
  ): Promise<RouteSpanResult> {
    const hazards = original.risks?.filter((risk) => risk.access) ?? []
    if (hazards.length) {
      const retrySignal = AbortSignal.any([signal, AbortSignal.timeout(8000)])
      const restrictedRoadNogos = structureRetryNogos(hazards)
      const attempts = [this.routeWithChunking(waypoints, mode, retrySignal, false, options, privacyZones, 1)]
      if (restrictedRoadNogos.length) {
        attempts.push(this.routeWithChunking(waypoints, mode, retrySignal, false, { ...options, restrictedRoadNogos }, privacyZones))
      }
      const alternatives = await Promise.allSettled(attempts)
      const completed = alternatives.flatMap((route) => route.status === 'fulfilled' ? [route.value] : [])
      let safe = completed.filter((route) => this.isNavigationCandidate(route)).sort((a, b) => a.distanceM - b.distanceM)[0]
      if (!safe && !retrySignal.aborted) {
        // A detour can reach another closed carriageway. Keep the first restriction while evaluating the next one.
        const additional = structureRetryNogos(completed.flatMap((route) => route.risks ?? []))
          .filter((point) => restrictedRoadNogos.every((existing) =>
            fastHaversineMeters(existing.lon, existing.lat, point.lon, point.lat) > existing.radiusM))
        if (additional.length) {
          const next = await this.routeWithChunking(waypoints, mode, retrySignal, false, {
            ...options, restrictedRoadNogos: [...restrictedRoadNogos, ...additional]
          }, privacyZones)
          if (this.isNavigationCandidate(next)) safe = next
        }
      }
      let fallbackMode: CyclingMode | undefined
      if (!safe && allowProfileFallback && isCyclingMode(mode) && mode !== 'cycle-frontage' && !retrySignal.aborted) {
        const otherMode = complementaryMode(mode)
        const alternate = await this.routeWithChunking(waypoints, otherMode, retrySignal, false, options, privacyZones)
        const checked = alternate.risks?.some((risk) => risk.access)
          ? await this.resolveStructureAccess(waypoints, otherMode, alternate, options, privacyZones, retrySignal, false)
          : alternate
        if (this.isNavigationCandidate(checked)) {
          safe = checked
          fallbackMode = otherMode
        }
      }
      if (safe) {
        const avoided = `已绕开${hazards.some((risk) => risk.access === 'prohibited') ? '禁骑' : '通行待核实的'}路段`
        const fallbackNotice = fallbackMode === 'cycle-frontage' ? '采用已核对的辅路方案' : fallbackMode ? '采用已核对的主路方案' : undefined
        const notices = new Set([...(safe.warning?.split('。') ?? []), avoided, fallbackNotice])
        return { ...safe, warning: [...notices].filter(Boolean).join('。') }
      }
    }
    const mostRelevant = hazards.find((risk) => risk.access === 'prohibited') ??
      hazards.sort((a, b) => b.distanceM - a.distanceM)[0]
    const accessWarning = mostRelevant ? `${mostRelevant.label}。未找到可确认通行的绕行路线，仅保存草稿` :
      '道路通行资料不完整，仅保存草稿'
    const warning = [original.warning, accessWarning].filter(Boolean).join('。')
    return {
      ...original,
      source: 'direct',
      warning,
      parts: original.parts?.map((part) => ({ ...part, source: 'direct', warning }))
    }
  }

  private async preferNationalRoad(
    waypoints: [number, number][],
    shortest: RouteSpanResult,
    options: RouteSearchOptions,
    privacyZones: PrivacyZone[] | undefined,
    signal: AbortSignal
  ): Promise<RouteSpanResult> {
    try {
      const frozen = matchRoutedStops(shortest, waypoints)
      if (!frozen) return shortest
      const fixedStops = frozen.map((m) => m.point)
      const mainland = waypoints.every(isMainlandPoint)
      const longSpans = fixedStops.slice(1).map((to, i) => {
        const direct = fastHaversineMeters(...fixedStops[i], ...to)
        if (!mainland || direct < 40000) return false
        const actual = computeGeodesicLengthMeters(waypointSpan(shortest.coordinates, frozen, i))
        return actual > direct * 1.5 || (actual > ROUTE_LEG_LIMIT_M && direct < ROUTE_LEG_LIMIT_M)
      })
      const longDetour = longSpans.includes(true)
      const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(3000)])
      const { roads, toleranceM } = await timed(options.timings, 'nationalRoadLookupMs', () => this.nationalRoads!.find(
        longDetour ? fixedStops : [...waypoints, ...shortest.coordinates], lookupSignal,
        (url, init) => this.runWithRoutingSlot(lookupSignal, () => fetchWithProxy(url, init), true, options.phase === 'review')
      )).catch(() => ({ roads: [], toleranceM: 0 }))
      const roadsBySpan = nationalRoadsBetweenWaypoints(fixedStops, roads)
      const eligible = roadsBySpan.filter((roads) => roads.size > 0).length
      if ((!eligible && !longDetour) || signal.aborted) return shortest

      const evaluate = (route: RouteSpanResult) => {
        if (!this.isNavigationCandidate(route)) return
        const anchors = route === shortest ? frozen : longDetour || shortest.dynamicSnap
          ? matchRouteWaypoints(route.coordinates, fixedStops, 2) : matchRoutedStops(route, waypoints)
        if (!anchors) return
        const structureEnds = mainRoadStructureEnds(route.auditRows)
        let lastRef: string | undefined
        let followedSpans = 0
        let changes = 0
        const refs = roadsBySpan.map((roads, i) => {
          const span = route.coordinates.slice(anchors[i].index, anchors[i + 1].index + 1)
          const ref = followedNationalRoad(span, roads, toleranceM, structureEnds, lastRef)
          if (ref) {
            followedSpans++
            if (lastRef && lastRef !== ref) changes++
            lastRef = ref
          }
          return ref
        })
        return { route, anchors, refs, followedSpans, changes, structureEnds }
      }
      const baseline = evaluate(shortest)
      if (!baseline) return shortest
      let best = baseline
      const last = waypoints.length - 1
      const { anchors } = baseline
      const retryStart = roadsBySpan[0].size > 0
        ? findEndpointRevisit(shortest.coordinates.slice(0, anchors[1].index + 1), waypoints[0], anchors[0].distanceM)
        : undefined
      const retryEnd = roadsBySpan[last - 1].size > 0
        ? findEndpointRevisit(shortest.coordinates.slice(anchors[last - 1].index).reverse(), waypoints[last], anchors[last].distanceM)
        : undefined
      const candidateSignal = AbortSignal.any([signal, AbortSignal.timeout(longDetour ? 14000 : 6000)])
      const routeCandidate = (points: [number, number][], alternative = 0) =>
        this.routeSingleSpan(points, 'cycle-main', candidateSignal, false, { ...options, background: true }, privacyZones, false, alternative)
      const candidates: Promise<RouteSpanResult | undefined>[] = []
      const removesWholeRoute = last === 1 && (retryStart?.travelledM ?? 0) + (retryEnd?.travelledM ?? 0) >= shortest.distanceM
      if ((retryStart || retryEnd) && !removesWholeRoute) {
        const points = [retryStart?.point ?? waypoints[0], ...waypoints.slice(1, -1), retryEnd?.point ?? waypoints[last]]
        candidates.push(routeCandidate(points).then((route) => {
          const matched = matchRouteWaypoints(route.coordinates, waypoints)
          if (!matched || matched[0].distanceM > anchors[0].distanceM + 1 ||
              matched[last].distanceM > anchors[last].distanceM + 1 || route.distanceM >= shortest.distanceM) return
          return route
        }))
      }
      if (baseline.followedSpans < eligible || longDetour) {
        const referenceStops = longDetour || shortest.dynamicSnap ? fixedStops : waypoints
        const guided: [number, number][] = [referenceStops[0]]
        for (const [i, byRef] of roadsBySpan.entries()) {
          if (longSpans[i]) {
            guided.push(...longNationalRoadGuides(referenceStops[i], referenceStops[i + 1], roads))
          } else if (byRef.size > 0 && !baseline.refs[i]) {
            const span = shortest.coordinates.slice(baseline.anchors[i].index, baseline.anchors[i + 1].index + 1)
            guided.push(...nationalRoadGuides(
              [referenceStops[i], referenceStops[i + 1]], [...byRef.values()].flat(), span, toleranceM, baseline.structureEnds
            ))
          }
          guided.push(referenceStops[i + 1])
        }
        if (shortest.source === 'online-brouter' && mainland) {
          // Probe the main-road profile on the measured corridor and audit every way.
          const solveRegional = (points: [number, number][], restrictedRoadNogos: NogoPoint[] = []) =>
            this.routeSingleSpan(points, 'cycle-main', candidateSignal, false, {
              ...options, background: true, restrictedRoadNogos: [...(options.restrictedRoadNogos ?? []), ...restrictedRoadNogos]
            }, privacyZones)
          const forbidden = (route: RouteSpanResult) => structureRetryNogos(route.auditRows?.flatMap((row) => {
              if (!row) return []
              const tags = parseTags(row.tags)
              if (tags.get('route') === 'ferry' || (tags.has('highway') && !taggedAccess(tags) && !isTrueContraflowTags(row.tags))) return []
              return [{ coordinates: row.slice, access: 'prohibited' as const }]
            }) ?? [])
          const improves = (route: RouteSpanResult) => this.isNavigationCandidate(route) && route.distanceM < shortest.distanceM
          const checkedRegional = async (points: [number, number][], retry: boolean) => {
            let route = await solveRegional(points)
            if (this.isResolvedRoute(route) && route.distanceM < shortest.distanceM) {
              const exclusions = forbidden(route)
              if (!exclusions.length && improves(route)) return route
              if (exclusions.length && retry && !candidateSignal.aborted) {
                route = await solveRegional(points, exclusions)
                if (improves(route) && !forbidden(route).length) return route
              }
            }
          }
          if (longDetour) {
            // One unconstrained regional solve and at most one guided corridor.
            // Both must keep all frozen user stops and pass the same access audit.
            candidates.push(checkedRegional(referenceStops, guided.length === referenceStops.length))
            if (guided.length > referenceStops.length) candidates.push(checkedRegional(guided, false))
          } else {
            candidates.push(checkedRegional(referenceStops, true).then((route) => route ??
              (guided.length > referenceStops.length ? routeCandidate(guided) : undefined)))
          }
        } else {
          candidates.push(routeCandidate(referenceStops, 1))
          if (guided.length > waypoints.length) candidates.push(routeCandidate(guided))
        }
      }
      for (const result of await Promise.allSettled(candidates)) {
        if (result.status !== 'fulfilled' || !result.value) continue
        const candidate = evaluate(result.value)
        if (!candidate || baseline.refs.some((ref, i) => ref && !longSpans[i] && !candidate.refs[i])) continue
        const shorter = Math.min(candidate.route.distanceM, best.route.distanceM)
        const longer = Math.max(candidate.route.distanceM, best.route.distanceM)
        const byDistance = longDetour && (longer > ROUTE_LEG_LIMIT_M || longer > shorter * 1.3)
        if (byDistance ? candidate.route.distanceM < best.route.distanceM : candidate.followedSpans > best.followedSpans ||
            (candidate.followedSpans === best.followedSpans && candidate.changes < best.changes) ||
            (candidate.followedSpans === best.followedSpans && candidate.changes === best.changes &&
              candidate.route.distanceM < best.route.distanceM)) {
          best = candidate
        }
      }
      const detours = roadsBySpan.flatMap((roads, i) => {
        if (best.refs[i] || roads.size === 0) return []
        const section = best.route.coordinates.slice(best.anchors[i].index, best.anchors[i + 1].index + 1)
        const detour = findNationalRoadDetour(section, roads, toleranceM, best.structureEnds)
        return detour && amapCyclingReviewUrl(reviewEndpoints(detour.coordinates)) ? [{ ...detour, waypointSpan: i }] : []
      })
      const reviewWindows: ReviewWindow[] = detours.sort((a, b) => b.excessOverDirectM - a.excessOverDirectM).map((detour) => ({
        reason: 'national-road-detour', label: `${detour.ref} 国道段明显绕行`, coordinates: detour.coordinates,
        nationalRoad: detour, waypointSpan: detour.waypointSpan
      }))
      const parts = best.followedSpans && best.route.parts
        ? markNationalRoadParts(best.route.parts, best.anchors, best.refs)
        : best.route.parts
      return { ...best.route, dynamicSnap: best.route.dynamicSnap || shortest.dynamicSnap, parts, reviewWindows }
    } catch {
      return shortest
    }
  }

  private async routeWithChunking(
    waypoints: [number, number][],
    mode: RoutingMode,
    signal?: AbortSignal,
    isPreview = false,
    options?: RouteSearchOptions,
    privacyZones?: PrivacyZone[] | null,
    alternativeIdx = 0
  ): Promise<RouteSpanResult> {
    if (signal?.aborted) return { ...directResult([]), aborted: true }
    if (mode === 'transfer') return directResult([])
    if (waypoints.length < 2 || mode === 'ferry' || mode === 'freehand') return directResult(waypoints)
    if (waypoints.length <= 3 && !(waypoints.length === 3 && isPrivateWaypoint(waypoints[1], privacyZones))) {
      return this.routeSingleSpan(waypoints, mode, signal, isPreview, options, privacyZones, false, alternativeIdx)
    }
    if (waypoints.length > 3 && mode !== 'cycle-frontage' && !isPreview &&
        !waypoints.slice(1, -1).some((point) => isPrivateWaypoint(point, privacyZones))) {
      // Let BRouter resolve the whole waypoint chain before trying smaller overlapping chunks.
      const whole = await this.routeSingleSpan(waypoints, mode, signal, false, options, privacyZones, false, alternativeIdx)
      if (whole.aborted || this.isResolvedRoute(whole) || (whole.transientFailure && options?.onlineBase)) return whole
    }

    const rawCoordinates: Coord[] = []
    const rawParts: RoutePart[] = []
    const auditRows: (StructureAuditRow | null)[] = []
    const warnings = new Set<string>()
    let hasRoutedSpan = false
    let hasFailedSpan = false
    let hasNonTransientFailure = false
    let auditIncomplete = false
    let accessDataMissing = false
    let dynamicSnap = false
    let source: RouteSource = 'local-brouter'
    const objectives = new Set<RouteSpanResult['objective']>()
    const elevationSources = new Set<string | undefined>()

    for (let i = 0; i < waypoints.length - 1; ) {
      // Make a private via an endpoint so its local connectors remain visible.
      const end = isPrivateWaypoint(waypoints[i + 1], privacyZones)
        ? i + 1
        : Math.min(waypoints.length - 1, i + 2)
      const result = await this.routeSingleSpan(
        waypoints.slice(i, end + 1), mode, signal, isPreview,
        options, privacyZones, true, alternativeIdx
      )
      if (signal?.aborted || result.aborted) return { ...directResult([]), aborted: true }
      if (result.routingIssue?.code === 'blocked-ferry') return result
      if (result.source === 'direct') {
        hasFailedSpan = true
        hasNonTransientFailure ||= !result.transientFailure
      } else {
        hasRoutedSpan = true
      }
      if (result.source === 'online-brouter') source = 'online-brouter'
      objectives.add(result.objective)
      elevationSources.add(result.elevationSource)
      auditIncomplete ||= Boolean(result.auditIncomplete)
      accessDataMissing ||= Boolean(result.accessDataMissing)
      dynamicSnap ||= Boolean(result.dynamicSnap)
      if (result.warning) warnings.add(result.warning)

      const previous = rawCoordinates[rawCoordinates.length - 1]
      const first = result.coordinates[0]
      const joined = Boolean(previous && first &&
        fastHaversineMeters(previous[0], previous[1], first[0], first[1]) <= ROUTE_CHUNK_JOIN_M)
      const offset = rawCoordinates.length - (joined ? 1 : 0)
      if (previous && !joined) {
        const warning = '相邻路段的吸附点未接通，请核实连接'
        rawParts.push({ startIndex: offset - 1, endIndex: offset, source: 'direct', warning })
        warnings.add(warning)
      }
      const spanParts = result.parts ?? [{
        startIndex: 0, endIndex: result.coordinates.length - 1, source: result.source, warning: result.warning
      }]
      for (const part of spanParts) {
        rawParts.push({ ...part, startIndex: part.startIndex + offset, endIndex: part.endIndex + offset })
      }
      for (let j = joined ? 1 : 0; j < result.coordinates.length; j++) rawCoordinates.push(result.coordinates[j])

      // A continuous risk can cross a routing chunk boundary.
      if (!joined || !result.auditRows?.length || spanParts[0].source === 'direct') auditRows.push(null)
      if (result.auditRows) auditRows.push(...result.auditRows)
      if (spanParts[spanParts.length - 1].source === 'direct') auditRows.push(null)
      i = end
    }

    if (hasFailedSpan && hasRoutedSpan) warnings.add('部分路段未能连通，已局部退回直连')
    const { coordinates, parts, unknownGrades } = prepareRouteElevations(auditRows, rawCoordinates, rawParts)
    auditIncomplete ||= !isPreview && hasRouteElevationGaps(coordinates, parts)
    const elevation = routeGain(coordinates, unknownGrades)
    const accessRisks = auditStructureAccess(auditRows, coordinates)
    const audit = isPreview ? undefined : auditMappedRoute(auditRows, coordinates, accessRisks,
      Boolean(options?.strictBikeAccess || engineObjective(mode)), unknownGrades)
    return {
      coordinates,
      distanceM: Math.round(computeGeodesicLengthMeters(coordinates)),
      ascentM: elevation.ascentM,
      descentM: elevation.descentM,
      source: hasRoutedSpan ? source : 'direct',
      objective: objectives.size === 1 && !hasFailedSpan ? [...objectives][0] : undefined,
      elevationSource: elevationSources.size === 1 && !hasFailedSpan ? [...elevationSources][0] : undefined,
      transientFailure: hasFailedSpan && !hasNonTransientFailure && !accessRisks.some((risk) => risk.access) || undefined,
      warning: [...warnings].join('。') || undefined,
      needsManualVerify: audit?.needsManualVerify,
      auditIncomplete: auditIncomplete || undefined,
      parts,
      risks: audit?.risks ?? accessRisks,
      auditRows,
      accessDataMissing,
      dynamicSnap
    }
  }

  // An online trip may have both endpoints on cached tiles. Never download a
  // tile for a proof, or replace a local access rejection with an online guess.
  private async solveProviderConnection(points: [number, number][], signal: AbortSignal,
    options: RouteSearchOptions, zones?: PrivacyZone[]): Promise<RouteSpanResult> {
    const solve = (opts: RouteSearchOptions) => this.routeSingleSpan(points, 'cycle-shortest', signal, false, opts, zones)
    const tiles = this.tiles
    if (options.onlineBase && tiles) {
      const names = brouterTileNames(points)
      const lease = tiles.reserve(names)
      try {
        const covered = await Promise.all(names.map(name => tiles.has(name).catch(() => false)))
        if (covered.every(Boolean) && !signal.aborted) {
          if (!this.localRunning) await untilCancelled(this.startLocalServer(), signal).catch(() => undefined)
          if (this.localRunning && !signal.aborted) {
            const local = await solve({ ...options, onlineBase: undefined })
            if (!local.transientFailure || signal.aborted) return local
          }
        }
      } finally {
        await lease.release()
      }
    }
    return solve(options)
  }

  private routeSingleSpan(...args: Parameters<BRouterService['solveSpan']>) {
    const opts = args[4]
    return opts?.restrictedRoadNogos?.length
      ? timed(opts.timings, 'nogoSolveMs', () => this.solveSpan(...args))
      : this.solveSpan(...args)
  }

  private async solveSpan(
    waypoints: [number, number][],
    mode: RoutingMode,
    externalSignal?: AbortSignal,
    isPreview = false,
    options?: RouteSearchOptions,
    privacyZones?: PrivacyZone[] | null,
    deferAudit = false,
    alternativeIdx = 0
  ): Promise<RouteSpanResult> {
    const aborted = () => ({ ...directResult([]), aborted: true })
    if (externalSignal?.aborted) return aborted()

    const objective = engineObjective(mode)
    const useDistanceProfile = mode === 'cycle-shortest' || mode === 'cycle-low-climb'
    const profile = profileFor(mode)
    const parameters = (useDistanceProfile ? `&profile:roadplan_strategy=${objective === 'climb' ? 2 : 0}` : '') +
      passageParameters(options?.passagePreferences) + '&profile:processUnusedTags=1'
    const snapWaypoints = !isPreview && options?.snapWaypoints && !options.background && alternativeIdx === 0
    const queryUrl = (
      base: string, points: [number, number][], profile: string,
      nogos?: NogoPoint[], restrictedRoadNogos?: NogoPoint[], parameters = ''
    ): string => {
      const lonlats = points.map(([lon, lat]) => `${lon.toFixed(6)},${lat.toFixed(6)}`).join('|')
      const avoid = [
        formatNogosParam(points, [...officialStructureNogos, ...(restrictedRoadNogos ?? [])], 1),
        formatNogosParam(points, nogos)
      ].filter(Boolean).join('|')
      const matching = snapWaypoints ? '&exportWaypoints=1&profile:use_dynamic_range=1&profile:add_beeline=0' : ''
      return `${base}?lonlats=${lonlats}${avoid ? `&nogos=${avoid}` : ''}&profile=${profile}&alternativeidx=${alternativeIdx}&format=geojson${matching}${parameters}`
    }
    const finish = (
      json: GeoJSON.FeatureCollection | undefined,
      coords: Coord[],
      source: Exclude<RouteSource, 'direct'>,
      baseWarning?: string
    ): RouteSpanResult => {
      const baseParts: RoutePart[] = [{ startIndex: 0, endIndex: coords.length - 1, source, profile, warning: baseWarning }]
      const { rows, complete } = mapRouteRows(json, coords, source === 'local-brouter')
      const accessParts = markFerryParts(coords, baseParts, rows)
      if (!accessParts) {
        const deniedSailing = complete && rows.every((row) => row && /(?:^|\s)route=ferry(?:\s|$)/.test(row.tags))
        return { ...directResult(coords, '轮渡未允许普通自行车登船，仅保存草稿'), deniedSailing,
          routingIssue: { code: 'blocked-ferry' } }
      }
      const { coordinates, parts, unknownGrades } = deferAudit
        ? { coordinates: coords, parts: accessParts, unknownGrades: undefined }
        : prepareRouteElevations(rows, coords, accessParts)
      const elevation = routeGain(coordinates, unknownGrades)
      const accessDataMissing = !complete
      const accessRisks = deferAudit ? [] : auditStructureAccess(rows, coordinates)
      const audit = isPreview || deferAudit ? undefined : auditMappedRoute(rows, coordinates, accessRisks,
        Boolean(options?.strictBikeAccess || objective), unknownGrades)
      if ((options?.strictBikeAccess || objective) && options?.nogos?.length && conflictsWithRouteLimits(coords, options.nogos, undefined)) {
        return directResult(coordinates, '算得的路线经过用户避让区域，请调整点位或避让范围')
      }
      const warnings = new Set(parts.flatMap((part) => part.warning ? [part.warning] : []))
      if (rows.some((row) => row && /(?:^|\s)route=ferry(?=\s|$)/.test(row.tags))) {
        warnings.add('路线含轮渡，请核对班次和自行车登船条件')
      }
      return {
        coordinates,
        distanceM: Math.round(computeGeodesicLengthMeters(coordinates)),
        ascentM: elevation.ascentM,
        descentM: elevation.descentM,
        source,
        objective: useDistanceProfile && alternativeIdx === 0 ? objective : undefined,
        elevationSource: options?.onlineBase ?? source,
        warning: [...warnings].join('。') || undefined,
        needsManualVerify: audit?.needsManualVerify,
        auditIncomplete: (!isPreview && (!complete || !deferAudit && hasRouteElevationGaps(coordinates, parts))) || undefined,
        parts,
        risks: audit?.risks ?? accessRisks,
        auditRows: rows,
        accessDataMissing
      }
    }

    const matchingRadius = (json: GeoJSON.FeatureCollection, coords: Coord[]): number => {
      if (matchRouteWaypoints(coords, waypoints)) return WAYPOINT_SNAP_RADIUS_M
      if (!snapWaypoints) return 0
      // A full BRouter match echoes all submitted stops in their original order.
      // Distinguish that solve from partial geometry that just passed near a stop.
      const trackM = Number(json.features?.[0]?.properties?.['track-length'])
      const echoes = (json.features?.filter((f) => f.geometry?.type === 'Point' &&
        ['via', 'shaping'].includes(f.properties?.type)).map((f) => (f.geometry as GeoJSON.Point).coordinates) ?? [])
      if (!(trackM > 0) || echoes.length !== waypoints.length || echoes.some(([x, y], i) =>
        !(fastHaversineMeters(x, y, ...waypoints[i]) <= 1))) return 0
      const measuredM = computeGeodesicLengthMeters(coords)
      if (Math.abs(trackM - measuredM) > Math.max(15, measuredM * 0.08)) return 0
      return matchRouteWaypoints(coords, waypoints, MAX_DYNAMIC_SNAP_M) ? MAX_DYNAMIC_SNAP_M : 0
    }
    const finishMatched = (
      json: GeoJSON.FeatureCollection, coords: Coord[], source: 'local-brouter' | 'online-brouter', warning?: string
    ) => {
      const radius = matchingRadius(json, coords)
      if (!radius) return
      const start = performance.now()
      const result = finish(json, coords, source, warning)
      if (options?.timings) options.timings.accessAuditMs += Math.round(performance.now() - start)
      if (radius === WAYPOINT_SNAP_RADIUS_M) return result
      if (this.isResolvedRoute(result) && !result.accessDataMissing) return { ...result, dynamicSnap: true }
    }

    const review = options?.phase === 'review' || !!options?.preview
    const background = options?.phase ? review : isPreview || options?.background
    const onlineBase = options?.onlineBase
    const replyKey = (url: string) => options?.phase === 'first' && options.graphScope && !isPreview
      ? crypto.createHash('sha256').update([options.graphScope, onlineBase ? '' : this.tiles?.revision, profile, url].join('|')).digest('hex')
      : undefined
    if (!onlineBase) {
      if (!this.localRunning) return isPreview ? directResult([]) : {
        ...directResult(waypoints, '本地 BRouter 暂不可用'), routingIssue: { code: 'unavailable' }, transientFailure: true
      }
      const url = queryUrl(`http://${LOCAL_HOST}:${this.port}/brouter`, waypoints, profile, options?.nogos,
        options?.restrictedRoadNogos, parameters)
      try {
        const memo = options?.localSolves
        const key = url + '|' + Number(deferAudit) + '|' + Number(!!options?.strictBikeAccess)
        const existing = memo?.get(key)
        if (existing) {
          if (options?.timings) options.timings.localReuses++
          return await untilCancelled(existing, externalSignal)
        }
        const cacheKey = replyKey(url)
        const reuse = !!options?.strategyChange && !options.refreshGraph
        const hit = cacheKey && this.graphReply(cacheKey, !options?.refreshGraph)
        // A definite local graph miss is scoped to this exact query, not to
        // the whole leg. Never suppress a fresh online attempt or a retry.
        const missKey = cacheKey && this.bundled && !options?.onlineAllowed ? cacheKey : undefined
        if (missKey && reuse && (this.localMisses.get(missKey) ?? 0) > Date.now()) {
          if (options?.timings) options.timings.localReuses++
          return { ...directResult(waypoints, '点位附近暂无连通道路'), routingIssue: { code: 'no-route' } }
        }
        if (cacheKey) this.localMisses.delete(cacheKey)
        if (hit) {
          const coords = extractLineCoords(hit)
          const result = finishMatched(hit, coords, 'local-brouter')
          if (result) {
            if (options?.timings) options.timings.localReuses++
            await this.tiles?.touch(brouterTileNames(coords.map(([lon, lat]) => [lon, lat])))
            return result
          }
        }
        const local = this.runWithRoutingSlot(externalSignal, async () => {
          if (options?.timings) options.timings.localSolves++
          // The JVM can keep reading tiles after the HTTP caller cancels.
          const release = await this.tiles?.beginSolve()
          try {
            externalSignal?.throwIfAborted()
            const signal = AbortSignal.timeout(LOCAL_SOLVE_SECONDS * 1000 + 1500)
            const response = await (this.bundled ? localHttp(url, signal) : fetchWithProxy(url, { signal }))
            if (response.ok) {
              const body = await response.text()
              const json = JSON.parse(body) as GeoJSON.FeatureCollection
              const coords = extractLineCoords(json)
              const result = finishMatched(json, coords, 'local-brouter')
              if (result) {
                if (cacheKey && !externalSignal?.aborted && this.isResolvedRoute(result) && !result.accessDataMissing &&
                    !result.risks?.some(r => r.access === 'prohibited')) {
                  this.rememberGraph(cacheKey, json, body.length)
                }
                if (!isPreview && !options?.preview) await this.tiles?.touch(brouterTileNames(coords.map(([lon, lat]) => [lon, lat])))
                return result
              }
              return { ...directResult(waypoints, '本地路线未覆盖全部途经点'), routingIssue: { code: 'no-route' } } as RouteSpanResult
            }
            const body = await response.text()
            const missing = body.match(/\b[EW]\d+_[NS]\d+\.rd5\b/i)?.[0]
            if (missing && isBRouterTileName(missing)) {
              options?.missingTile?.(missing)
              return { ...directResult(waypoints, `本地缺少 ${missing}`),
                routingIssue: { code: 'outside-coverage' }, transientFailure: true } as RouteSpanResult
            }
            const stableMiss = /not mapped|island|no route|no track found|disconnected/i.test(body) &&
              !/timed? ?out|timeout|busy|cancel|memory|error reading|missing|limit exceeded/i.test(body)
            if (missKey && stableMiss && !externalSignal?.aborted && [400, 404, 500].includes(response.status)) {
              this.localMisses.set(missKey, Date.now() + 45_000)
              if (this.localMisses.size > 64) this.localMisses.delete(this.localMisses.keys().next().value!)
            }
            const unavailable = response.status >= 500 && !stableMiss
            return { ...directResult(waypoints, '本地引擎未能完成算路'),
              routingIssue: { code: unavailable ? 'unavailable' : 'no-route' }, transientFailure: unavailable || undefined } as RouteSpanResult
          } finally {
            await release?.()
          }
        }, background, review)
        if (memo) {
          memo.set(key, local)
          const forget = () => { if (memo.get(key) === local) memo.delete(key) }
          void local.then(result => { if (result.transientFailure || result.aborted) forget() }, forget)
        }
        return await untilCancelled(local, externalSignal)
      } catch {
        return externalSignal?.aborted ? aborted() : {
          ...directResult(waypoints, '本地引擎未能完成算路'), routingIssue: { code: 'unavailable' }, transientFailure: true
        }
      }
    }

    const unavailable = (warning: string): RouteSpanResult => ({
      ...directResult(waypoints, warning), routingIssue: { code: 'unavailable' }, transientFailure: true
    })
    if (isPreview || options?.onlineAllowed === false || privacyZones === null ||
        waypoints.some((point) => isPrivateWaypoint(point, privacyZones))) {
      return unavailable('本段需要使用本地算路')
    }
    const privateNogos = new Set(options?.nogos?.filter(({ lon, lat }) => isPrivateWaypoint([lon, lat], privacyZones)))
    const privateRoadNogos = new Set(options?.restrictedRoadNogos?.filter(({ lon, lat }) => isPrivateWaypoint([lon, lat], privacyZones)))
    try {
      return await this.runWithRoutingSlot(externalSignal, async () => {
        const { key, getId } = this.onlineProfile(onlineBase, mode, options?.deadlines?.upload)
        const cachedId = this.uploadedProfiles.get(key)
        let cacheKey: string | undefined
        let responseChars = 0
        const request = async () => {
          const budget = options?.publicGraphs
          const limitReached = () => {
            if (budget) budget.limited = true
            throw new PublicGraphLimit('本段公网路网请求已达上限')
          }
          if (budget && !budget.remaining && !this.uploadedProfiles.has(key)) limitReached()
          const profileId = await untilCancelled(getId(), externalSignal)
          const url = queryUrl(onlineBase, waypoints, profileId, options?.nogos?.filter((nogo) => !privateNogos.has(nogo)),
            options?.restrictedRoadNogos?.filter((nogo) => !privateRoadNogos.has(nogo)), parameters)
          const existing = budget?.replies.get(url)
          if (existing) return untilCancelled(existing, externalSignal)
          cacheKey = replyKey(url)
          const hit = cacheKey && this.graphReply(cacheKey, !options?.refreshGraph)
          if (hit) {
            budget?.replies.set(url, Promise.resolve(hit))
            cacheKey = undefined
            return hit
          }
          if (options?.reserveEndpoints && budget && budget.remaining <= 2) throw new PublicGraphLimit('保留公网接驳额度')
          if (budget && !budget.remaining) limitReached()
          const reply = this.onlineRequest(onlineBase, url, (body) => {
            responseChars = body.length
            return JSON.parse(body) as GeoJSON.FeatureCollection
          },
            budget?.signal ?? externalSignal, undefined, options?.deadlines?.route)
          if (budget) {
            budget.remaining--
            budget.replies.set(url, reply)
            void reply.catch(() => budget.replies.delete(url))
          }
          return untilCancelled(reply, externalSignal)
        }
        let json: GeoJSON.FeatureCollection
        try {
          json = await request()
        } catch (error) {
          // Servers may expire uploaded profiles even while the process is running.
          if (!cachedId || !expiredProfile(error)) throw error
          this.uploadedProfiles.invalidate(key, cachedId)
          externalSignal?.throwIfAborted()
          json = await request()
        }
        const coords = extractLineCoords(json)
        // Private avoid points stay on this machine even when all waypoints are public.
        for (const nogo of [...privateNogos, ...privateRoadNogos]) {
          const radius = Math.max(privateRoadNogos.has(nogo) ? 1 : 20, Math.round(nogo.radiusM || 120))
          for (let i = 1; i < coords.length; i++) {
            const [a, b] = [coords[i - 1], coords[i]]
            if (pointToSegmentMeters(nogo.lon, nogo.lat, a[0], a[1], b[0], b[1]) <= radius) {
              return unavailable('在线路线经过隐私区内的避让点')
            }
          }
        }
        const result = finishMatched(json, coords, 'online-brouter', onlineBase === resolveOnlineBRouterUrl() ? undefined : '已使用备用 BRouter')
        if (cacheKey && result && !externalSignal?.aborted && this.isResolvedRoute(result) && !result.accessDataMissing &&
            !result.risks?.some(r => r.access === 'prohibited')) {
          this.rememberGraph(cacheKey, json, responseChars)
        }
        return result ?? unavailable('在线算路结果未覆盖全部途经点')
      }, background, review)
    } catch (error) {
      recordFailure(options?.onlineAttempt, error)
      if (options?.publicGraphs && options.phase !== 'review' && (!options.background || options.requiredStrategy) &&
          !options.reserveEndpoints && (error instanceof PublicGraphLimit || error instanceof OnlineFailure && error.check.outcome !== 'no-route')) {
        options.publicGraphs.requiredFailure = error instanceof PublicGraphLimit ? 'limit' : error.check.outcome
      }
      if (error instanceof PublicGraphLimit) return { ...unavailable(error.message), graphFailure: 'budget' }
      const message = String(error)
      if (externalSignal?.aborted) return externalSignal.reason?.name === 'TimeoutError'
        ? unavailable('在线 BRouter 算路超时，可重算本段') : aborted()
      if (graphTimedOut(0, message) || error instanceof OnlineFailure && error.check.outcome === 'timeout') {
        return { ...unavailable('在线 BRouter 算路超时，可重算本段'), graphFailure: 'timeout' }
      }
      if (/not mapped|island|no route|no track found|disconnected/i.test(message)) {
        return { ...directResult(waypoints, '点位附近暂无连通道路'), routingIssue: { code: 'no-route' } }
      }
      return unavailable('在线 BRouter 暂不可用')
    }
  }
}

function extractLineCoords(fc: GeoJSON.FeatureCollection): Coord[] {
  const coords: Coord[] = []
  for (const feat of fc.features ?? []) {
    if (!feat?.geometry) continue
    const lines = feat.geometry.type === 'LineString' ? [feat.geometry.coordinates]
      : feat.geometry.type === 'MultiLineString' ? feat.geometry.coordinates : []
    for (const line of lines) {
      if (line.length < 2) continue
      const previous = coords.at(-1)
      const first = line[0]
      if (previous && fastHaversineMeters(previous[0], previous[1], first[0], first[1]) > 1) return []
      for (let i = previous ? 1 : 0; i < line.length; i++) {
        const [lon, lat, ele] = line[i]
        if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) return []
        coords.push(isValidElevation(ele) ? [lon, lat, ele] : [lon, lat])
      }
    }
  }
  return coords
}
