/**
 * @file src/main/routing/brouter-service.ts
 * @description BRouter 本地/在线双栈骑行算路引擎。
 * 核心职责：
 * - 管理 `brouter.jar` 与 `.rd5` 离线网格下载，拉起并监管 `127.0.0.1:17777` 本地 Java 算路服务
 * - 动态将爬坡偏好（flat / balanced / climber）注入 `.brf` 规则，并支持避让点（nogos）
 * - 解析 BRouter `messages` 逐段 OSM WayTags，自动审计逆行借道、隧道禁行风险、长桥与陡坡路段
 * - 统一限制路网与复核请求并发，正式算路优先于预览和候选
 */
import { execFile, spawn, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'util'
import JSZip from 'jszip'
import { booleanIntersects, lineString, polygon } from '@turf/turf'
import {
  bearingRadians,
  computeDistanceAlongRouteMeters,
  computeElevationStats,
  computeGeodesicLengthMeters,
  destinationPointMeters,
  fastHaversineMeters,
  interpolateRouteCoordinate,
  isPointInPolygonRing,
  pointToSegmentMeters,
  unknownGradeEdges,
  ROUTE_LEG_LIMIT_M,
  ROUTE_LEG_LIMIT_MESSAGE
} from '../../shared/geo'
import { AMAP_BICYCLING_PROFILE, isCyclingMode, routeGeometry } from '../../shared/route-choices'
import type {
  BRouterOnlineCheck,
  BRouterStatus,
  ClimbPreference,
  Coord,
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
import { fetchWithProxy, untilCancelled } from './net-fetch'
import { BRouterTileCache, brouterTileName, brouterTileNames, isBRouterTileName } from './brouter-tiles'
import { bundledBRouterEntry, copyRuntimeSeed, localHttp, reserveLoopbackPort, runtimeJavaEnvironment } from './brouter-local-runtime'
import { addRouteAlternative, anchorReviewCorridor, bypassesReviewedCrossing, corridorGuides, followsCorridor } from './route-alternatives'
import { compareRoutePaths, MIN_MEANINGFUL_SAVING_M } from './route-equivalence'
import { chooseCyclingStrategy, climbBenefit, cyclingRouteMetrics, mainRoadSelection, weightedRoadDistance } from './cycling-strategy'
import { hasContinuousProviderSteps, matchesCyclingPath, queryAmapCyclingPaths, sameDirectedCrossing, usesRestrictedCarriageway, usesReviewedCrossing, verifyAmapCycling, type CyclingQueryCache, type RouteAlignmentWorker } from './amap-cycling-review'
import { buildProviderFerryRoute, markFerryParts } from './ferry-routing'
import { attachProviderRoadPreview, connectProviderRoad, joinProviderRoadSpans, providerRoadGeometry, resolveEmergencyCyclingRoute, unresolvedCarriageway, verifyProviderRoadCrossings } from './provider-road-route'
import { auditStructureAccess, auditUnmarkedCrossings, carriagewayReviewCrossings, isTrueContraflowTags, officialStructureNogos, parseTags, structureKind, structureRetryNogos, taggedAccess, type ReviewCrossing, type StructureAuditRow } from './structure-access'
import { auditMappedRoute } from './route-risk-audit'

interface NativeGraph {
  coordinates: Coord[]
  rows: ({ start: number; end: number; distM: number; tags: string } | null)[]
  complete: boolean
  distanceM: number
  trackLength?: number
  echoes: Coord[]
}
interface NativeGraphReply {
  status: number
  message?: string
  graph?: NativeGraph
  retryAt?: number
  backedOff?: boolean
}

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
const PREVIEW_MAX_SPAN_M = 60000
const MAX_ROUTING_CONCURRENCY = 2
const LOCAL_SOLVE_SECONDS = 18
const OPTIONAL_REVIEW_BUDGET_MS = 6500
const MAX_ADVISORY_CROSSING_REVIEWS = 4
const ROUTE_BUDGET_MS = 26_000
const STRATEGY_ROUTE_BUDGET_MS = 21_000
const TILE_BUDGET_MS = 7 * 60_000
const MAX_TILES_PER_LEG = 16
const ONLINE_DRAG_DEBOUNCE_MS = 500
const AMAP_FALLBACK_BUDGET_MS = 8_000
const HTTP_DENIAL_BACKOFF_MS = 60_000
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
const graphUnavailable = (status: number, error: string) =>
  graphTimedOut(status, error) || [401, 403, 404, 429].includes(status) || status >= 500 || /fetch|ERR_|network|SyntaxError/i.test(error)

function graphRetryAt(status: number, header: string | null, now: number): number | undefined {
  const denied = [401, 403, 404, 429].includes(status)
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

export interface SanitizedOnlineWaypoints {
  sanitizedWaypoints: [number, number][]
  startStub?: [number, number]
  endStub?: [number, number]
  redactedCount: number
  blocked?: boolean
}

function roundedPoint([lon, lat]: [number, number]): [number, number] {
  return [Number(lon.toFixed(6)), Number(lat.toFixed(6))]
}

function isPointInsidePrivacyZone(pt: [number, number], zone: PrivacyZone): boolean {
  if (!zone.enabled) return false
  if (zone.shapeType === 'circle' && zone.coordinates.length >= 1) {
    const center = zone.coordinates[0]
    return fastHaversineMeters(center[0], center[1], pt[0], pt[1]) <= zone.radiusM
  }
  if (zone.shapeType === 'polygon' && zone.coordinates.length >= 3) {
    return isPointInPolygonRing(pt, zone.coordinates)
  }
  return false
}

function projectOutsidePrivacyZone(
  pt: [number, number],
  neighbor: [number, number] | undefined,
  zone: PrivacyZone,
  bearingOffset: number
): [number, number] {
  if (zone.shapeType === 'circle' && zone.coordinates.length >= 1) {
    const center = zone.coordinates[0]
    const targetRef = neighbor && fastHaversineMeters(center[0], center[1], neighbor[0], neighbor[1]) > 1
      ? neighbor
      : pt
    const bearing =
      fastHaversineMeters(center[0], center[1], targetRef[0], targetRef[1]) > 1
        ? bearingRadians(center[0], center[1], targetRef[0], targetRef[1])
        : Math.PI / 2
    return destinationPointMeters(center[0], center[1], bearing + bearingOffset, Math.max(20, zone.radiusM) + 40)
  }

  if (zone.shapeType === 'polygon' && zone.coordinates.length >= 3) {
    let sumLon = 0
    let sumLat = 0
    for (const c of zone.coordinates) {
      sumLon += c[0]
      sumLat += c[1]
    }
    const cLon = sumLon / zone.coordinates.length
    const cLat = sumLat / zone.coordinates.length

    let maxRadius = 40
    for (const c of zone.coordinates) {
      const d = fastHaversineMeters(cLon, cLat, c[0], c[1])
      if (d > maxRadius) maxRadius = d
    }

    const bearing =
      neighbor && fastHaversineMeters(cLon, cLat, neighbor[0], neighbor[1]) > 1
        ? bearingRadians(cLon, cLat, neighbor[0], neighbor[1])
        : Math.PI / 2

    return destinationPointMeters(cLon, cLat, bearing + bearingOffset, maxRadius + 40)
  }

  return pt
}

function isPrivateWaypoint(point: [number, number], zones?: PrivacyZone[] | null): boolean {
  const rounded = roundedPoint(point)
  return !!zones?.some((zone) =>
    isPointInsidePrivacyZone(point, zone) || isPointInsidePrivacyZone(rounded, zone)
  )
}

/**
 * Replaces any waypoint inside an enabled PrivacyZone with a public boundary/exit-gate
 * coordinate before querying online brouter.de, returning stubs for local splicing.
 */
export function sanitizeWaypointsForOnlineRouting(
  waypoints: [number, number][],
  privacyZones?: PrivacyZone[]
): SanitizedOnlineWaypoints {
  const activeZones = (privacyZones ?? []).filter((z) => z.enabled)
  if (activeZones.length === 0 || waypoints.length === 0) {
    return { sanitizedWaypoints: waypoints, redactedCount: 0 }
  }

  const sanitized: [number, number][] = waypoints.map((w) => [w[0], w[1]])
  let startStub: [number, number] | undefined
  let endStub: [number, number] | undefined
  let redactedCount = 0

  for (let i = 0; i < waypoints.length; i++) {
    const pt = waypoints[i]
    const rounded = roundedPoint(pt)
    const matchedZones = activeZones.filter((zone) =>
      isPointInsidePrivacyZone(pt, zone) || isPointInsidePrivacyZone(rounded, zone)
    )
    if (matchedZones.length === 0) continue
    const neighbor = i === 0 ? waypoints[1] : waypoints[i - 1]
    const candidates = matchedZones.flatMap((zone) => zone.exitGates ?? [])
    const findClosestOutside = (points: [number, number][]) => {
      const target = neighbor ?? pt
      let closest: [number, number] | undefined
      let bestDistance = Infinity
      for (const point of points) {
        if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) continue
        const rounded = roundedPoint(point)
        if (
          !Number.isFinite(rounded[0]) || Math.abs(rounded[0]) > 180 ||
          !Number.isFinite(rounded[1]) || Math.abs(rounded[1]) > 90 ||
          activeZones.some((zone) => isPointInsidePrivacyZone(rounded, zone))
        ) continue
        const distance = fastHaversineMeters(rounded[0], rounded[1], target[0], target[1])
        if (distance < bestDistance) {
          closest = rounded
          bestDistance = distance
        }
      }
      return closest
    }
    let replacement = findClosestOutside(candidates)
    if (!replacement) {
      const alternatives = matchedZones.flatMap((zone) =>
        Array.from({ length: 8 }, (_, i) => projectOutsidePrivacyZone(pt, neighbor, zone, i * Math.PI / 4))
      )
      replacement = findClosestOutside(alternatives)
    }
    if (!replacement) return { sanitizedWaypoints: [], redactedCount, blocked: true }
    sanitized[i] = replacement
    redactedCount++
    if (i === 0) startStub = [pt[0], pt[1]]
    if (i === waypoints.length - 1) endStub = [pt[0], pt[1]]
  }

  return {
    sanitizedWaypoints: sanitized,
    startStub,
    endStub,
    redactedCount
  }
}

export type SingleRouteResult = RouteResult

const CLIMB_COSTS = {
  flat: { uphillcost: 145, uphillcutoff: '0.8', downhillcost: 60, downhillcutoff: '1.2' },
  balanced: { uphillcost: 65, uphillcutoff: '1.5', downhillcost: 40, downhillcutoff: '1.5' },
  climber: { uphillcost: 18, uphillcutoff: '3.5', downhillcost: 15, downhillcutoff: '2.5' }
} as const

/**
 * 根据骑行爬坡偏好动态覆写 `.brf` 脚本中的 `uphillcost`/`uphillcutoff`/`downhillcost`/`downhillcutoff`。
 */
export function applyClimbPreferenceToBrf(
  brfContent: string,
  pref: ClimbPreference = 'balanced'
): string {
  if (pref === 'balanced') return brfContent
  const params = CLIMB_COSTS[pref]
  if (!params) return brfContent
  return brfContent
    .replace(/^(\s*assign\s+uphillcost\s*=\s*)[\d.]+/m, `$1${params.uphillcost}`)
    .replace(/^(\s*assign\s+uphillcutoff\s*=\s*)[\d.]+/m, `$1${params.uphillcutoff}`)
    .replace(/^(\s*assign\s+downhillcost\s*=\s*)[\d.]+/m, `$1${params.downhillcost}`)
    .replace(/^(\s*assign\s+downhillcutoff\s*=\s*)[\d.]+/m, `$1${params.downhillcutoff}`)
}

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
  let segment = 1
  let fraction = 0
  for (const [lon, lat] of waypoints.slice(1, -1)) {
    let best: { segment: number; fraction: number; distanceM: number } | undefined
    for (let i = segment; i < coords.length; i++) {
      const offset = i === segment ? fraction : 0
      const a = offset > 0 ? interpolateRouteCoordinate(coords[i - 1], coords[i], offset) : coords[i - 1]
      const b = coords[i]
      const distanceM = pointToSegmentMeters(lon, lat, a[0], a[1], b[0], b[1])
      if (distanceM > radiusM) continue
      if (best && distanceM >= best.distanceM) continue
      const nearest = computeDistanceAlongRouteMeters([{ coordinates: [a, b] }], lon, lat)
      best = { segment: i, fraction: offset + (1 - offset) * nearest.fraction, distanceM }
      if (distanceM <= 0.1) break
    }
    if (!best) return
    segment = best.segment
    fraction = best.fraction
    const position = interpolateRouteCoordinate(coords[segment - 1], coords[segment], fraction)
    matches.push({ index: fraction < 0.5 ? segment - 1 : segment, segmentEnd: segment,
      distanceM: best.distanceM, point: [position[0], position[1]] })
  }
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
          previous.profile === part.profile && previous.warning === part.warning && previous.gradeUnknown === part.gradeUnknown) {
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
      for (let j = cursor + 1; j < coords.length; j++) {
        const distanceM = fastHaversineMeters(coords[j][0], coords[j][1], endLon, endLat)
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
  const auditedUntil = coords[cursor]
  const last = coords.at(-1)!
  return {
    rows,
    complete: complete && rows.length > 0 &&
      fastHaversineMeters(auditedUntil[0], auditedUntil[1], last[0], last[1]) <= 4
  }
}

function applyStructureElevations(rows: readonly (StructureAuditRow | null)[], coordinates: Coord[]): void {
  let cursor = 0
  let roadEnd = -1
  let span: { kind: 'bridge' | 'tunnel'; entrance: number; exit: number; hasEntrance: boolean; slope?: number } | undefined

  const finish = (hasExit: boolean) => {
    if (!span) return
    const { entrance, exit, hasEntrance, slope } = span
    span = undefined
    const firstHeight = coordinates[entrance][2], lastHeight = coordinates[exit][2]
    const startHeight = Number.isFinite(firstHeight) ? firstHeight : undefined
    const endHeight = Number.isFinite(lastHeight) ? lastHeight : undefined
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
    let distance = 0
    for (let i = entrance; i <= exit; i++) {
      const [lon, lat] = coordinates[i]
      if (i > entrance) {
        const previous = coordinates[i - 1]
        distance += fastHaversineMeters(previous[0], previous[1], lon, lat)
      }
      if ((i !== entrance || !hasEntrance || startHeight === undefined) && (i !== exit || !hasExit || endHeight === undefined)) {
        coordinates[i] = [lon, lat, base + grade * distance]
      }
    }
  }

  for (const row of rows) {
    const end = row && row.slice.length >= 2 ? coordinates.indexOf(row.slice[row.slice.length - 1], cursor + 1) : -1
    const start = end - (row?.slice.length ?? 0) + 1
    const first = row?.slice[0], matched = coordinates[start]
    const matchesStart = first && matched && (first === matched || start === cursor &&
      fastHaversineMeters(first[0], first[1], matched[0], matched[1]) <= ROUTE_CHUNK_JOIN_M)
    if (!row || end < 0 || start < cursor || !matchesStart) {
      finish(false)
      roadEnd = -1
      continue
    }
    cursor = end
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
}

function hasRouteElevationGaps(coordinates: Coord[], parts: RoutePart[]): boolean {
  return parts.some(({ source, startIndex, endIndex, gradeUnknown }) => source !== 'direct' &&
    (gradeUnknown || coordinates.slice(startIndex, endIndex + 1).some((coord) => !Number.isFinite(coord[2]))))
}

function markUnknownGradeParts(coordinates: Coord[], parts: RoutePart[], rows: readonly (StructureAuditRow | null)[]): RoutePart[] {
  const unknownEnds = new Set<Coord>()
  for (const row of rows) {
    if (row?.gradeUnknown) for (const end of row.slice.slice(1)) unknownEnds.add(end)
  }
  if (!unknownEnds.size) return parts
  return parts.flatMap((part) => {
    if (part.source === 'direct') return [part]
    const runs: RoutePart[] = []
    for (let end = part.startIndex + 1; end <= part.endIndex; end++) {
      const gradeUnknown = unknownEnds.has(coordinates[end]) ? true : undefined
      const previous = runs.at(-1)
      if (previous && previous.gradeUnknown === gradeUnknown) previous.endIndex = end
      else runs.push({ ...part, startIndex: end - 1, endIndex: end, gradeUnknown })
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
  const coordinates = [...coords]
  applyStructureElevations(rows, coordinates)
  return auditMappedRoute(rows, coordinates)
}

type RouteSpanResult = SingleRouteResult & {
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

function reviewCrossingGeometry(route: RouteSpanResult, geometryOnly = false): RouteSpanResult {
  const risks = route.risks ?? []
  const prohibited = risks.filter(({ kind, access }) => access === 'prohibited' && (kind === 'bridge' || kind === 'tunnel'))
  if (prohibited.length) {
    return { ...directResult([], `${prohibited[0].label}，未找到确认可骑的绕行路线，仅可保存草稿`), risks: prohibited,
      needsManualVerify: true, blockedByProhibition: true, routingIssue: { code: 'blocked-crossing' } }
  }
  if (route.coordinates.length < 2) return route
  const unmarked = geometryOnly ? auditStructureAccess([], route.coordinates) : auditUnmarkedCrossings(route.auditRows ?? [], risks)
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

interface RouteSearchOptions extends RouteComputeOptions {
  restrictedRoadNogos?: NogoPoint[]
  background?: boolean
  snapWaypoints?: boolean
  regionalTrunks?: boolean
  secondaryProfile?: 'local' | 'online'
  workerScope?: number
  providerFallbackAvailable?: boolean
  backupBaseUrl?: string
  providerQueryCache?: CyclingQueryCache
  strictBikeAccess?: boolean
  missingTile?: (name: string) => void
}

const strategyProfile = 'cycling-distance'
const engineObjective = (mode: RoutingMode) => mode === 'cycle-shortest' ? 'distance' :
  mode === 'cycle-main' ? 'major' : mode === 'cycle-low-climb' ? 'climb' : undefined

const complementaryMode = (mode: CyclingMode): CyclingMode =>
  mode === 'cycle-main' || mode === 'cycle-shortest' ? 'cycle-frontage' : 'cycle-main'

const unknownBoarding = (route: RouteSpanResult) => route.parts?.some((p) => p.ferry?.bicycle === 'unknown') ? 1 : 0
function compareAuditedRoutes(a: RouteSpanResult, b: RouteSpanResult, mode: CyclingMode): number {
  return Number(a.distanceM > ROUTE_LEG_LIMIT_M) - Number(b.distanceM > ROUTE_LEG_LIMIT_M) ||
    unknownBoarding(a) - unknownBoarding(b) ||
    (mode === 'cycle-low-climb' ? Number(Boolean(a.auditIncomplete)) - Number(Boolean(b.auditIncomplete)) || a.ascentM - b.ascentM : 0) ||
    a.distanceM - b.distanceM
}

type ReviewCandidate = { route: RouteSpanResult; crossing?: Coord[]; meta: Pick<RouteAlternative, 'id' | 'section' | 'source' | 'bypass' | 'roadRef'> }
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
  return JSON.stringify([window.reason, line.map(([lon, lat]) => [lon, lat])])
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

const privacyConnectionWarning = '隐私区端点采用本地直连，请核实接续路线'

function addPrivacyConnections(
  coords: Coord[],
  parts: RoutePart[],
  sanitized?: SanitizedOnlineWaypoints
): void {
  const { startStub, endStub } = sanitized ?? {}
  if (startStub && fastHaversineMeters(startStub[0], startStub[1], coords[0][0], coords[0][1]) > 1) {
    coords.unshift(startStub)
    for (const part of parts) {
      part.startIndex++
      part.endIndex++
    }
    parts.unshift({ startIndex: 0, endIndex: 1, source: 'direct', warning: privacyConnectionWarning })
  }
  const last = coords[coords.length - 1]
  if (endStub && fastHaversineMeters(endStub[0], endStub[1], last[0], last[1]) > 1) {
    parts.push({
      startIndex: coords.length - 1,
      endIndex: coords.length,
      source: 'direct',
      warning: privacyConnectionWarning
    })
    coords.push(endStub)
  }
}

/**
 * 桌面版通过回环接口调用随包 BRouter，规划分段在缺图时可使用公共骑行算路。
 */
export class BRouterService {
  private baseDir: string
  private profilesDir: string
  private readonly backupSettingsPath: string
  private backupUrl?: string
  private readonly onlineChecks = new Map<string, BRouterOnlineCheck>()
  private readonly missingStrategyProfile = new Map<string, number>()
  private proc: ChildProcess | null = null
  private localRunning = false
  private localStartJob?: Promise<BRouterStatus>
  private localStopJob?: Promise<void>
  private previewAbort: AbortController | null = null
  private activeRouteControllers = new Map<string | symbol, AbortController>()
  private readonly tileSkips = new Map<string, { download: AbortController; route: AbortSignal }>()
  private routingInFlight = 0
  private routingWaiters: { wake: () => void; background: boolean }[] = []
  private readonly offlineOnly = process.argv.includes('--offline-routing')
  private readonly tiles?: BRouterTileCache
  private port = LOCAL_PORT
  private closing = false

  constructor(userDataDir: string, profilesDir: string, private nationalRoads?: NationalRoadSource,
    private readonly native?: HistoricalWorker, private readonly bundled?: string) {
    this.baseDir = path.join(userDataDir, 'brouter')
    this.profilesDir = profilesDir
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
    const [java, workerStats] = await Promise.all([this.checkJava(), this.native?.stats()])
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
      routingBackend: this.native?.available ? 'go' : 'electron',
      workerStats,
      online: {
        publicCheck: this.onlineChecks.get(resolveOnlineBRouterUrl()),
        backupUrl: this.backupUrl,
        backupCheck: this.backupUrl ? this.onlineChecks.get(this.backupUrl) : undefined
      }
    }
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
    const filename = strategyProfile + '.brf'
    const strategyFile = [path.join(this.profilesDir, filename), path.join(process.cwd(), 'resources', 'profiles', filename)]
      .find((file) => fs.existsSync(file))
    if (!strategyFile) throw new Error(`缺少 BRouter 策略文件 ${filename}`)
    fs.copyFileSync(strategyFile, path.join(profDir, filename))
    const modes: Array<{ mode: 'cycle-frontage' | 'cycle-main'; base: string }> = [
      { mode: 'cycle-frontage', base: 'cycling-frontage-first' },
      { mode: 'cycle-main', base: 'cycling-main-road' }
    ]
    const prefs: ClimbPreference[] = ['flat', 'balanced', 'climber']
    for (const { mode, base } of modes) {
      for (const pref of prefs) {
        const content = this.readProfileBrf(mode, pref)
        const profile = pref === 'balanced' ? base : `${base}-${pref}`
        fs.writeFileSync(path.join(profDir, `${profile}.brf`), content, 'utf8')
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

  private readProfileBrf(
    mode: 'cycle-frontage' | 'cycle-main',
    climbPref: ClimbPreference = 'balanced'
  ): string {
    const fileName = mode === 'cycle-frontage' ? 'cycling-frontage-first.brf' : 'cycling-main-road.brf'
    const candidates = [
      path.join(this.profilesDir, fileName),
      path.join(process.cwd(), 'resources', 'profiles', fileName)
    ]
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        const profile = fs.readFileSync(p, 'utf8')
        return applyClimbPreferenceToBrf(profile, climbPref)
      }
    }
    throw new Error(`缺少 BRouter 策略文件 ${fileName}`)
  }

  private getLocalProfileName(
    mode: 'cycle-frontage' | 'cycle-main',
    climbPref: ClimbPreference = 'balanced'
  ): string {
    const base = mode === 'cycle-frontage' ? 'cycling-frontage-first' : 'cycling-main-road'
    return climbPref === 'balanced' ? base : `${base}-${climbPref}`
  }

  private async runWithRoutingSlot<T>(
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
    background = false
  ): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    if (this.routingInFlight >= MAX_ROUTING_CONCURRENCY) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort)
          this.routingInFlight++
          resolve()
        }
        const onAbort = () => {
          const idx = this.routingWaiters.indexOf(waiter)
          if (idx !== -1) this.routingWaiters.splice(idx, 1)
          reject(new DOMException('Aborted', 'AbortError'))
        }
        const waiter = { wake, background }
        signal?.addEventListener('abort', onAbort, { once: true })
        const position = background ? -1 : this.routingWaiters.findIndex((item) => item.background)
        if (position < 0) this.routingWaiters.push(waiter)
        else this.routingWaiters.splice(position, 0, waiter)
      })
    } else {
      this.routingInFlight++
    }
    try {
      signal?.throwIfAborted()
      return await fn()
    } finally {
      this.routingInFlight--
      const next = this.routingWaiters.shift()
      next?.wake()
    }
  }

  cancelPreview(): void {
    if (this.previewAbort) {
      this.previewAbort.abort()
      this.previewAbort = null
    }
  }

  useOnlineRouting(requestKey: string): boolean {
    const job = this.tileSkips.get(requestKey)
    if (!job || job.route.aborted || job.download.signal.aborted) return false
    job.download.abort(new DOMException('已选择全球在线应急', 'AbortError'))
    return true
  }

  cancelRoute(requestKey?: string): void {
    if (requestKey) {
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
  }

  async previewLegs(
    legs: { waypoints: [number, number][]; mode: RoutingMode }[],
    options?: {
      climbPreference?: ClimbPreference
      nogos?: NogoPoint[]
      privacyZones?: PrivacyZone[] | null
    }
  ): Promise<{ aborted: boolean; coordinatesList: Coord[][] }> {
    this.cancelPreview()
    const controller = new AbortController()
    this.previewAbort = controller
    const timer = setTimeout(() => controller.abort(), 4500)
    const publicCheck = this.onlineChecks.get(resolveOnlineBRouterUrl())
    const backupBaseUrl = !this.localRunning && !this.offlineOnly && (publicCheck?.retryAt ?? 0) > Date.now()
      ? this.backupUrl : undefined

    try {
      const results = await Promise.all(
        legs.map(async (leg) => {
          if (leg.waypoints.length < 2) return [] as Coord[]
          if (leg.mode === 'ferry' || leg.mode === 'freehand') {
            return leg.waypoints as Coord[]
          }
          const spanM = fastHaversineMeters(
            leg.waypoints[0][0],
            leg.waypoints[0][1],
            leg.waypoints[leg.waypoints.length - 1][0],
            leg.waypoints[leg.waypoints.length - 1][1]
          )
          if (spanM > PREVIEW_MAX_SPAN_M) {
            return [] as Coord[]
          }
          const res = await this.routeWithChunking(
            leg.waypoints,
            leg.mode,
            controller.signal,
            true,
            { ...options, backupBaseUrl },
            options?.privacyZones
          )
          if (!this.isNavigationCandidate(res)) return []
          const pending = carriagewayReviewCrossings(res.auditRows ?? []).some((r) =>
            r.coordinates.some(isMainlandPoint) || leg.waypoints.every(isMainlandPoint))
          return pending ? [] : res.coordinates
        })
      )
      if (controller.signal.aborted || this.previewAbort !== controller) {
        return { aborted: true, coordinatesList: [] }
      }
      return { aborted: false, coordinatesList: results }
    } catch {
      return { aborted: true, coordinatesList: [] }
    } finally {
      clearTimeout(timer)
      if (this.previewAbort === controller) {
        this.previewAbort = null
      }
    }
  }

  async route(
    waypoints: [number, number][],
    mode: RoutingMode,
    requestKeyOrOpts?: string | RouteComputeOptions,
    _acceptedSegments?: FootprintSegment[],
    privacyZones?: PrivacyZone[] | null,
    onProgress?: (stage: RouteProgressStage, tile?: RoutingTileProgress) => void
  ): Promise<SingleRouteResult> {
    if (waypoints.length < 2 || !isCyclingMode(mode)) return directResult(waypoints)
    if (waypoints.some(([lon, lat]) => !Number.isFinite(lon) || !Number.isFinite(lat) ||
      Math.abs(lon) > 180 || Math.abs(lat) > 90)) return directResult([], '路线点位无效')
    const input = typeof requestKeyOrOpts === 'string' ? { requestKey: requestKeyOrOpts } : requestKeyOrOpts
    const cycling = isCyclingMode(mode)
    const strategy = cycling && mode !== 'cycle-frontage' ? mode : undefined
    const baselineMode = strategy ? 'cycle-shortest' : mode
    const estimatedM = cycling ? computeGeodesicLengthMeters(waypoints) : 0
    const overLimit = (distanceM: number): SingleRouteResult => ({
      ...directResult([], ROUTE_LEG_LIMIT_MESSAGE), limitExceededM: distanceM
    })
    if (estimatedM > ROUTE_LEG_LIMIT_M) return overLimit(estimatedM)
    const missingTiles = new Set<string>()
    let opts: RouteSearchOptions = { ...input, workerScope: this.native?.begin(), providerQueryCache: new Map(),
      strictBikeAccess: Boolean(strategy),
      missingTile: this.tiles ? (name) => missingTiles.add(name) : undefined }
    const amapKey = (opts.amapReviewKey || process.env.AMAP_WEB_SERVICE_KEY)?.trim()
    // Local AMap reviews have their own privacy, key and coverage checks.
    const legacyAmapFallbackAvailable = !this.bundled && cycling && Boolean(amapKey) && !this.offlineOnly && privacyZones !== null &&
      waypoints.length >= 2 && waypoints.every((point) => isMainlandPoint(point) && !isPrivateWaypoint(point, privacyZones))
    const backupBaseUrl = !this.bundled && cycling && !this.offlineOnly && privacyZones !== null && this.backupUrl !== resolveOnlineBRouterUrl()
      ? this.backupUrl : undefined
    const routingStops = (options: RouteSearchOptions): RouteSearchOptions => ({
      ...options, snapWaypoints: true, providerFallbackAvailable: Boolean(legacyAmapFallbackAvailable || backupBaseUrl)
    })
    let userStops = routingStops(opts)
    const requestKey = opts.requestKey ?? Symbol()
    const plannerKey = typeof requestKey === 'string' && onProgress ? requestKey : undefined
    const canUseOnline = Boolean(this.tiles && plannerKey && !this.offlineOnly && opts.onlineFallback !== 'never' &&
      !opts.nogos?.length && Array.isArray(privacyZones) && waypoints.every((point) => !isPrivateWaypoint(point, privacyZones)))

    this.cancelPreview()
    this.activeRouteControllers.get(requestKey)?.abort()
    const controller = new AbortController()
    this.activeRouteControllers.set(requestKey, controller)
    const budgetMs = opts.strategyChange === true ? STRATEGY_ROUTE_BUDGET_MS : ROUTE_BUDGET_MS
    const graphBudgetMs = budgetMs - (legacyAmapFallbackAvailable ? AMAP_FALLBACK_BUDGET_MS : 0)
    let climbAttempt: AbortController | undefined

    try {
      const tiles = this.tiles
      const skip = new AbortController()
      const coverageFailure = async (error: unknown): Promise<RouteSpanResult> => {
        if (controller.signal.aborted) return { ...directResult([]), aborted: true }
        const message = error instanceof Error ? error.message : '离线路网瓦片未能下载'
        const failedCoverage: RouteSpanResult = { ...directResult([], message), routingIssue: { code: 'outside-coverage' }, transientFailure: true }
        if (!canUseOnline) return failedCoverage
        onProgress?.('routing-online')
        try {
          if (opts.dragEdit) await sleep(ONLINE_DRAG_DEBOUNCE_MS, undefined, { signal: controller.signal })
          const emergency = await resolveEmergencyCyclingRoute(waypoints, mode, opts.climbPreference ?? 'balanced', controller.signal)
          if (emergency) return emergency.distanceM > ROUTE_LEG_LIMIT_M ? overLimit(emergency.distanceM) :
            describeWaypointSnaps(reviewCrossingGeometry(emergency, true), waypoints)
        } catch {
          if (controller.signal.aborted) return { ...directResult([]), aborted: true }
        }
        if (controller.signal.aborted) return { ...directResult([]), aborted: true }
        return { ...failedCoverage, warning: `${message}。全球在线应急暂不可用，可重算本段` }
      }
      if (tiles) {
        try {
          await untilCancelled(this.startLocalServer(), controller.signal)
        } catch (error) {
          if (controller.signal.aborted) return { ...directResult([]), aborted: true }
          return { ...directResult([], (error as Error).message), routingIssue: { code: 'unavailable' }, transientFailure: true }
        }
      }
      const attemptedTiles = new Set<string>()
      const tileSignal = tiles ? AbortSignal.any([controller.signal, skip.signal, AbortSignal.timeout(TILE_BUDGET_MS)]) : controller.signal
      let acquiringTiles = false
      const acquire = async (names: Iterable<string>, retryCached = false) => {
        if (!tiles) return false
        let retry = false
        for (const name of names) {
          tileSignal.throwIfAborted()
          if (attemptedTiles.has(name)) continue
          const cached = await tiles.has(name)
          if (cached && !retryCached) continue
          if (attemptedTiles.size >= MAX_TILES_PER_LEG) throw new Error('本段需要的离线瓦片过多，请增加途经点分段算路')
          attemptedTiles.add(name)
          retry = true
          if (cached) continue
          if (this.offlineOnly) throw new Error(`离线模式下缺少 ${name}`)
          acquiringTiles = true
          if (canUseOnline && plannerKey) this.tileSkips.set(plannerKey, { download: skip, route: controller.signal })
          try {
            onProgress?.('preparing-coverage', { tile: name, downloadedBytes: 0, canUseOnline })
            await tiles.ensure(name, tileSignal, ({ tile, receivedBytes, totalBytes }) =>
              onProgress?.('preparing-coverage', { tile, downloadedBytes: receivedBytes, totalBytes, canUseOnline }))
            tileSignal.throwIfAborted()
          } finally {
            if (plannerKey && this.tileSkips.get(plannerKey)?.download === skip) this.tileSkips.delete(plannerKey)
          }
        }
        return retry
      }
      const acquireReported = () => {
        const requested = [...missingTiles]
        missingTiles.clear()
        return acquire(requested, true)
      }
      if (tiles) {
        try {
          // Confirm only the clicked points upfront. Ask BRouter which additional
          // tiles its search actually needs rather than guessing a bounding box.
          await acquire(new Set(waypoints.map(([lon, lat]) => brouterTileName(lon, lat))))
        } catch (error) {
          return await coverageFailure(error)
        }
      }
      const startRouteBudget = () => AbortSignal.any([controller.signal, AbortSignal.timeout(budgetMs)])
      let signal = startRouteBudget()
      const graphDeadline = legacyAmapFallbackAvailable ? AbortSignal.timeout(graphBudgetMs) : undefined
      const graphSignal = graphDeadline ? AbortSignal.any([signal, graphDeadline]) : signal
      const publicDeadline = backupBaseUrl ? AbortSignal.timeout(Math.floor(graphBudgetMs / 2)) : graphDeadline
      const primarySignal = backupBaseUrl && publicDeadline ? AbortSignal.any([graphSignal, publicDeadline]) : graphSignal
      let initialClimb: Promise<RouteSpanResult | undefined> | undefined
      const solve = (deadline: AbortSignal) => {
        climbAttempt?.abort()
        // Start the requested local objective as soon as the endpoint tiles are ready.
        // The concurrent shortest solve supplies the benchmark for the detour comparison.
        if (tiles && mode === 'cycle-low-climb' && privacyZones !== null) {
          climbAttempt = new AbortController()
          initialClimb = this.routeWithChunking(waypoints, mode, AbortSignal.any([deadline, climbAttempt.signal]),
            false, userStops, privacyZones).catch(() => undefined)
        }
        return this.routeWithChunking(waypoints, baselineMode, deadline, false, userStops, privacyZones)
      }
      const showRouting = () => {
        if (acquiringTiles) onProgress?.('routing')
        acquiringTiles = false
      }
      showRouting()
      let res = await solve(primarySignal)
      let checkedCorridor = false
      while (tiles && !this.isResolvedRoute(res) && !controller.signal.aborted) {
        try {
          if (missingTiles.size) {
            if (!await acquireReported()) break
          } else if (!checkedCorridor && (res.routingIssue?.code === 'no-route' || res.aborted)) {
            // An absent intermediate tile can appear as a disconnected graph in BRouter.
            checkedCorridor = true
            if (!await acquire(brouterTileNames(waypoints))) break
          } else {
            break
          }
        } catch (error) {
          return await coverageFailure(error)
        }
        showRouting()
        signal = startRouteBudget()
        res = await solve(signal)
      }
      let providerWarning: string | undefined
      if (res.aborted && publicDeadline?.aborted && !signal.aborted) {
        res = { ...directResult(waypoints, '在线算路超时，可重算本段'), transientFailure: true }
      }
      const publicApproximation = Boolean(strategy && this.isResolvedRoute(res) && res.objective !== 'distance' && !res.privacySanitized)
      if (backupBaseUrl && (res.transientFailure && !this.isResolvedRoute(res) || publicApproximation) && !graphSignal.aborted) {
        const standbyOptions = { ...opts, backupBaseUrl }
        const standbyStops = routingStops(standbyOptions)
        const standby = await this.routeWithChunking(waypoints, baselineMode, graphSignal, false, standbyStops, privacyZones)
        if (this.isResolvedRoute(standby) && (!publicApproximation || standby.objective === 'distance')) {
          res = standby
          opts = standbyOptions
          userStops = standbyStops
        } else if (!publicApproximation) {
          providerWarning = standby.aborted ? '备用 BRouter 算路超时' : '备用 BRouter 未能完成算路'
          if (standby.risks?.length) res = { ...res, risks: [...(res.risks ?? []), ...standby.risks] }
        }
      }
      if (cycling && amapKey && legacyAmapFallbackAvailable && privacyZones !== null && !signal.aborted &&
          !this.isResolvedRoute(res) && !res.privacySanitized) {
        if (res.transientFailure) {
          const fallback = await this.routeWithAmap(waypoints, mode, amapKey, opts, privacyZones, res.risks, signal)
          if ('route' in fallback && !signal.aborted) {
            const route = strategy ? this.describeCyclingStrategy(strategy, fallback.route, fallback.route, false) : fallback.route
            return route.distanceM > ROUTE_LEG_LIMIT_M ? overLimit(route.distanceM) : describeWaypointSnaps(route, waypoints)
          }
          if ('warning' in fallback) providerWarning = [providerWarning, fallback.warning].filter(Boolean).join('。')
        }
      }
      const review = async (original: RouteSpanResult, deadline: AbortSignal) => {
        const needsAccessCheck = !original.aborted && (original.risks?.some((risk) => risk.access) ||
          (original.source !== 'direct' && original.accessDataMissing))
        const checked = needsAccessCheck
          ? await this.resolveStructureAccess(waypoints, baselineMode, original, userStops, privacyZones, deadline)
          : original
        if (deadline.aborted || privacyZones === null) return checked
        return strategy ? this.selectCyclingRoute(waypoints, strategy, original, checked, opts, privacyZones, deadline, initialClimb) :
          this.applyLocalReviews(waypoints, mode, original, checked, opts, privacyZones, deadline)
      }
      let original = res
      res = await review(original, signal)
      // Strategy candidates and access detours can reach a different tile from the baseline.
      while (tiles && missingTiles.size && !controller.signal.aborted) {
        try {
          if (!await acquireReported()) break
        } catch (error) {
          if (skip.signal.aborted || !this.isResolvedRoute(res)) return await coverageFailure(error)
          showRouting()
          break
        }
        showRouting()
        const retrySignal = startRouteBudget()
        const retryBase = await solve(retrySignal)
        const retryRoute = await review(retryBase, retrySignal)
        if (this.isResolvedRoute(retryRoute) || !this.isResolvedRoute(res)) {
          signal = retrySignal
          original = retryBase
          res = retryRoute
        }
      }
      if (controller.signal.aborted) {
        return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
      }
      if (cycling && this.isResolvedRoute(res) && res.distanceM > ROUTE_LEG_LIMIT_M) return overLimit(res.distanceM)
      if (signal.aborted) {
        const pendingAccess = res.accessDataMissing || res.risks?.some((risk) => risk.access)
        if (res.aborted || !this.isResolvedRoute(res) || pendingAccess) {
          const route = res.coordinates.length >= 2 ? res : directResult(waypoints)
          const risks = res.risks ?? original.risks
          const accessRisk = risks?.find((risk) => risk.access)
          const warning = [accessRisk?.label, providerWarning, '本段算路或通行核对超时，可单独重算'].filter(Boolean).join('。')
          return reviewCrossingGeometry({ ...routeGeometry(route), risks, warning, source: 'direct', review: res.review,
            transientFailure: !pendingAccess && !accessRisk || undefined,
            parts: [{ startIndex: 0, endIndex: route.coordinates.length - 1, source: 'direct', warning }] })
        }
      }
      res = reviewCrossingGeometry(res)
      if (res.blockedByProhibition) return res
      if (cycling && this.isResolvedRoute(res)) {
        if (strategy && !res.strategyEvaluation) res = this.describeCyclingStrategy(strategy, res, res, res.objective === 'distance', undefined, opts.climbPreference)
        res = describeWaypointSnaps(res, waypoints)
      }
      if (providerWarning) res = { ...res, warning: [res.warning, providerWarning].filter(Boolean).join('。') }
      if (cycling && res.review?.alternatives?.some((choice) => choice.path.distanceM > ROUTE_LEG_LIMIT_M)) {
        res = { ...res, review: { ...res.review, alternatives: res.review.alternatives.filter((choice) => choice.path.distanceM <= ROUTE_LEG_LIMIT_M) } }
      }
      const { auditRows, accessDataMissing, reviewWindows, deniedSailing, dynamicSnap, objective, elevationSource, ...result } = res
      return result
    } finally {
      climbAttempt?.abort()
      this.native?.end(opts.workerScope)
      if (this.activeRouteControllers.get(requestKey) === controller) {
        this.activeRouteControllers.delete(requestKey)
      }
    }
  }

  private describeCyclingStrategy(mode: CyclingStrategy, baseline: RouteSpanResult, selected: RouteSpanResult,
    exact: boolean, comparable?: boolean, climbPreference: ClimbPreference = 'balanced'): RouteSpanResult {
    const d0 = cyclingRouteMetrics(baseline), measured = cyclingRouteMetrics(selected)
    const classified = measured.classifiedM + 2 >= measured.distanceM && measured.distanceM > 0
    const benefit = climbBenefit(d0, measured)
    const elevationComparable = comparable ?? (benefit !== undefined)
    const commonElevation = elevationComparable && (d0.ascentM === undefined || measured.ascentM === undefined)
    const slopeScored = mode === 'cycle-main' || mode === 'cycle-low-climb'
    const source = selected.source === 'amap-cycling' ? '高德普通自行车' : 'BRouter 骑行候选'
    const warning = [selected.warning, !exact && `未取得精确最短距离基准，采用${source}实测里程`,
      mode === 'cycle-low-climb' && !elevationComparable && (exact ? '缺少同源完整高程，采用可骑最短基准' :
        '缺少同源完整高程，采用当前骑行候选中的最短路线'),
      mode === 'cycle-main' && !elevationComparable && '缺少可比较的同源高程，按道路权重排序', slopeScored && commonElevation &&
        '共同路段高程不全，按同源差异路段比较爬升，全程累计爬升不完整'].filter(Boolean).join('。') || undefined
    return { ...selected, warning, strategyEvaluation: {
      mode, climbPreference: mode === 'cycle-main' ? climbPreference : undefined,
      baseline: exact ? 'distance-profile' : 'available-routes', baselineDistanceM: Math.round(d0.distanceM),
      baselineAscentM: d0.ascentM, mainRoadRatio: measured.classifiedM > 0 && measured.distanceM > 0 ?
        Math.min(1, measured.mainRoadM / measured.distanceM) : undefined,
      unclassifiedDistanceM: Math.round(Math.max(0, measured.distanceM - measured.classifiedM)),
      weightedDistanceM: classified ? weightedRoadDistance(measured) : undefined,
      elevationComparable: slopeScored ? elevationComparable : undefined,
      elevationComparison: slopeScored ? !elevationComparable ? 'unavailable' : commonElevation ? 'common-sections' : 'absolute' : undefined,
      climbBenefitM: mode === 'cycle-low-climb' && elevationComparable ? benefit : undefined
    } }
  }

  private async selectCyclingRoute(waypoints: [number, number][], mode: CyclingStrategy,
    original: RouteSpanResult, base: RouteSpanResult, opts: RouteSearchOptions,
    zones: PrivacyZone[] | undefined, signal: AbortSignal, initialClimb?: Promise<RouteSpanResult | undefined>): Promise<RouteSpanResult> {
    const frozen = this.isNavigationCandidate(base) && !base.privacySanitized ?
      matchRoutedStops(base, waypoints)?.map((stop) => stop.point) : undefined
    const mayCompare = frozen && !frozen.some((stop) => isPrivateWaypoint(stop, zones))
    const fixed = (route: RouteSpanResult) => this.isNavigationCandidate(route) && !route.privacySanitized &&
      (!frozen || !!matchRouteWaypoints(route.coordinates, frozen, 2))
    const study = async (route: RouteSpanResult, requested: CyclingMode) => {
      if (signal.aborted || !fixed(route)) return
      const checked = await this.applyLocalReviews(waypoints, requested, original, route, opts, zones, signal)
      if (fixed(checked)) return checked
    }
    const getCandidate = async () => {
      if (!mayCompare || signal.aborted) return
      if (mode === 'cycle-shortest' && (base.objective === 'distance' ||
          base.distanceM <= computeGeodesicLengthMeters(frozen) + 2)) return
      const first = await initialClimb
      if (signal.aborted) return
      if (first?.objective === 'climb' && fixed(first)) return first
      const opt = { ...opts, background: true,
        secondaryProfile: mode === 'cycle-shortest' ? 'online' as const : undefined }
      return this.routeWithChunking(frozen, mode, signal, false, opt, zones)
    }
    const nationalCandidate = mayCompare && mode === 'cycle-main' && this.nationalRoads && !this.offlineOnly &&
      waypoints.every(isMainlandPoint) && !zones?.some((zone) => zone.enabled)
      ? this.preferNationalRoad(frozen, base, opts, zones, signal) : undefined
    const [reviewed, strategyRoute, national] = await Promise.all([
      this.applyLocalReviews(waypoints, mode === 'cycle-low-climb' ? 'cycle-shortest' : mode, original, base, opts, zones, signal),
      getCandidate(), nationalCandidate
    ])
    const valid = [reviewed].filter(fixed)
    for (const route of [strategyRoute, national]) {
      if (!route || signal.aborted || !fixed(route)) continue
      if (route.coordinates === base.coordinates && reviewed.coordinates === base.coordinates) {
        if (route.reviewWindows?.length && !reviewed.review) {
          const withReview = await study(route, mode)
          if (withReview) valid[0] = withReview
        } else if (route.parts?.some((p) => p.roadRef) && valid.length) valid[0] = { ...valid[0], parts: route.parts }
        continue
      }
      if (valid.some((v) => v.coordinates === route.coordinates)) continue
      const raw = cyclingRouteMetrics(route)
      if (valid.length) {
        const shortest = valid.reduce((a, b) => a.distanceM <= b.distanceM ? a : b)
        const m0 = cyclingRouteMetrics(shortest)
        if (unknownBoarding(route) > unknownBoarding(shortest)) continue
        if (mode !== 'cycle-main' && raw.distanceM >= m0.distanceM && chooseCyclingStrategy(mode, m0, [raw]) === 0) continue
      }
      const checked = await study(route, mode)
      if (checked) valid.push(checked)
    }
    if (!valid.length) return reviewed
    // Rebase on a genuinely shorter measured full route when a generic online
    // preset, safety reroute, or graph rounding yielded a longer witness.
    const boarding = Math.min(...valid.map(unknownBoarding))
    const eligible = valid.filter((r) => unknownBoarding(r) === boarding)
    const measured = eligible.map(cyclingRouteMetrics)
    const shortestIndex = measured.reduce((at, metrics, i) => metrics.distanceM < measured[at].distanceM ? i : at, 0)
    const shortest = eligible[shortestIndex], d0 = measured[shortestIndex]
    const other = eligible.filter((_, i) => i !== shortestIndex)
    const candidateMetrics = other.map(cyclingRouteMetrics)
    const main = mode === 'cycle-main' ? mainRoadSelection(d0, candidateMetrics, opts.climbPreference) : undefined
    const index = main?.index ?? chooseCyclingStrategy(mode, d0, candidateMetrics)
    const selected = index ? other[index - 1] : shortest
    const comparable = main?.elevationComparable ?? (strategyRoute && fixed(strategyRoute)
      ? climbBenefit(d0, cyclingRouteMetrics(strategyRoute)) !== undefined : d0.ascentM !== undefined)
    const exact = shortest.objective === 'distance' && !unknownBoarding(shortest)
    return { ...this.describeCyclingStrategy(mode, shortest, selected, exact, comparable, opts.climbPreference),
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
    const prohibitedRoads = new Set<Coord[]>()
    const conditionalRoads = new Set<Coord[]>()
    const canReviewUnmarked = !this.offlineOnly && Boolean((options.amapReviewKey || process.env.AMAP_WEB_SERVICE_KEY)?.trim())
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
      [...queried.values()].find((item) => sameDirectedCrossing(item.window, window))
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
      const crossings = carriagewayReviewCrossings(route.auditRows ?? [], replacement).filter((r) =>
        !r.replacementOnly || !usesReviewedCrossing(r.coordinates, original.coordinates))
      // A corroborating provider line is advisory when RD5 lacks cycling access tags.
      if (canReviewUnmarked) for (const risk of auditUnmarkedCrossings(route.auditRows ?? [], route.risks ?? [])) {
        if ((risk.kind === 'bridge' || risk.kind === 'tunnel') &&
            !crossings.some((crossing) => usesReviewedCrossing(risk.coordinates, crossing.coordinates))) {
          crossings.push({ kind: risk.kind, label: risk.label, coordinates: risk.coordinates })
        }
      }
      const separateEntries = new Set(crossings.filter((crossing) => knownSeparateLane(route, crossing.coordinates)))
      const followsRestriction = [...disputed.values()].some((item) => item.needsAccessCheck) || !!original.risks?.some((risk) => risk.access)
      const windows = new Map(this.structureReviewWindows(route, routeStops, zones, crossings, 'carriageway')
        .map((window) => [window.crossing, window]))
      const checkCrossing = async (crossing: ReviewCrossing) => {
        const changedCrossing = replacement && !usesReviewedCrossing(crossing.coordinates, original.coordinates)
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
      r.access && (r.access !== 'prohibited' || !this.isNavigationCandidate(base) || !!(options.amapReviewKey || process.env.AMAP_WEB_SERVICE_KEY))) ?? []
    await Promise.all(this.structureReviewWindows(original, waypoints, zones, policyReviewRisks(original.coordinates, originalAccess), 'structure')
      .map((window) => getReview(window, base, true)))
    await Promise.all((base.reviewWindows ?? []).map((window) => getReview(window, base, true)))
    const baselineSafe = await inspect(base, waypoints, true)
    const needsPrimaryCorrection = () => !baselineSafe || needsConfirmation(base)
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
      const amapKey = options.amapReviewKey || process.env.AMAP_WEB_SERVICE_KEY
      const endpointChecks = new Map<string, Promise<{ provider: RouteReviewOption[]; choices: RouteReviewOption[]; amapCheck: RouteReview['amapCheck'] }>>()
      const checkEndpoints = (url: string, window: ReviewWindow, graphEnds?: ReturnType<typeof reviewEndpoints>) => {
        let check = endpointChecks.get(url)
        if (!check) {
          check = (async () => {
            const prior = reviews.find((entry) => entry.review.amapUrl === url)
            if (prior) return { provider: prior.provider, choices: prior.review.options, amapCheck: prior.review.amapCheck }
            const provider: RouteReviewOption[] = [], choices: RouteReviewOption[] = []
            const amapCheck = await verifyAmapCycling(window, mode, choices, amapKey, signal, provider, undefined, graphEnds,
              this.native, options.providerQueryCache)
            return { provider, choices, amapCheck }
          })()
          endpointChecks.set(url, check)
        }
        return check
      }
      const reviewedRoadSpans = new Set<number>()
      const roadEvidence = new Map<string, Promise<RouteSpanResult>>()
      const checkRoadProvider = async (provider: RouteReviewOption[], span: number, section: number, fullSpan: boolean) => {
        const providerRoad = provider.filter((p) => !p.hasFerry && !p.requiresWalking && hasContinuousProviderSteps(p) &&
          !conflictsWithRouteLimits(p.coordinates, options.nogos ?? [], zones)).sort((a, b) => a.distanceM - b.distanceM)
        // A complete, permitted primary route can keep an unconnected provider
        // line as a comparison. Only its optional graph proofs share this cap.
        const proofSignal = roadProofSignal()
        // Prove any potentially overlapping statutory closure against a real local
        // directed graph. Both queries use only public points on this dispute.
        const solvePublicRoad = async (points: [number, number][]) => {
          if (proofSignal.aborted || points.some((p) => isPrivateWaypoint(p, zones))) return directResult([], '接驳未核实')
          const road = await this.routeSingleSpan(points, 'cycle-shortest', proofSignal, false, {
            ...options, restrictedRoadNogos: [...disputed.values()].filter((r) => r.needsAccessCheck).map((r) => r.nogo), background: true
          }, zones)
          return conflictsWithRouteLimits(road.coordinates, options.nogos ?? [], zones) || needsConfirmation(road) ||
            road.parts?.some((p) => p.ferry) || !await inspect(road, points) ? directResult([], '接驳未核实') : road
        }
        const solve = (points: [number, number][]) => {
          const key = JSON.stringify(points.map(roundedPoint))
          const existing = roadEvidence.get(key)
          if (existing) return existing
          const checked = solvePublicRoad(points)
          roadEvidence.set(key, checked)
          void checked.then(() => {
            if (proofSignal.aborted && roadEvidence.get(key) === checked) roadEvidence.delete(key)
          }, () => { if (roadEvidence.get(key) === checked) roadEvidence.delete(key) })
          return checked
        }
        let shown = false
        for (const choice of providerRoad) {
          if (signal.aborted) return
          const raw = providerRoadGeometry(choice)
          if (!raw || passesProhibition(raw.coordinates)) continue
          const independent = [base, original, ...safeCandidates.map((c) => c.route)].filter((r) => this.isNavigationCandidate(r) && !blocked(r).length)
          const pending = reviews.some((r) => fullTripWindows.get(span)?.has(r.window) && r.window.crossing &&
            r.review.amapCheck?.status !== 'corroborated' &&
            unresolvedCarriageway(r.window.crossing, raw.coordinates, independent, r.review.amapCheck?.status === 'detour',
              fullSpan ? r.provider.filter(hasContinuousProviderSteps) : []))
          const safeCrossings = !proofSignal.aborted && !needsConfirmation(raw) && !pending &&
            ![...conditionalRoads].some((r) => usesRestrictedCarriageway(r, raw.coordinates)) &&
            await verifyProviderRoadCrossings(raw, solve, proofSignal)
          const road = safeCrossings && await connectProviderRoad(raw, stops, span, solve, proofSignal, this.isResolvedRoute(base) ? base : original)
          if (road && !conflictsWithRouteLimits(road.coordinates, options.nogos ?? [], zones) && matchRouteWaypoints(road.coordinates, stops, 2)) {
            signedRoads.add(road)
            if (await inspect(road, stops)) {
              safeCandidates.push({ route: road, meta: { id: 'provider-road-' + span, section, source: 'amap', bypass: true } })
              return true
            }
          }
          // A signed same-stop trace may legitimately snap to another street. Show
          // its actual endpoints; a straight segment to our waypoint would be fictitious.
          if (!signal.aborted) {
            const connected = !fullSpan && attachProviderRoadPreview(raw, this.isResolvedRoute(base) ? base : original)
            const preview = fullSpan && stops.length === 2 ? raw : connected && matchRouteWaypoints(connected.coordinates, stops, 2) && connected
            if (preview && !conflictsWithRouteLimits(preview.coordinates, options.nogos ?? [], zones) &&
                !passesProhibition(preview.coordinates)) {
              const middle = raw.coordinates[Math.floor(raw.coordinates.length / 2)]
              if (!providerPreviews.length && compareRoutePaths(preview, base).kind === 'different') {
                providerPreviews.push({ id: 'provider-road-review-' + span, section, source: 'amap', reviewOnly: true,
                  anchor: [middle[0], middle[1]], path: { ...routeGeometry(preview), needsManualVerify: true,
                    warning: safeCrossings ? '高德原线，途经点接驳待核' : '高德原线，桥隧车道通行待核' } })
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
        if (this.offlineOnly || !amapKey?.trim() || signal.aborted || disputed.size < 2 ||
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
            const { provider } = await checkEndpoints(url, { reason: 'carriageway', label: '本段骑行复核', coordinates: providerEndpoints }, [stops[i], stops[i + 1]])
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
          if (entry.originalOptions && recommendations < 2) {
            const attempted = await this.completeReviewOptions(stops, anchors, base, entry, candidates,
              { ...options, restrictedRoadNogos: [...disputed.values()].map((r) => r.nogo) }, zones, roadProofSignal(), needsPrimaryCorrection())
            if (attempted) recommendations++
          }
          if (entry.bypassedPortions?.length && !triedMatchedProfile) {
            triedMatchedProfile = true
            const optional = !needsPrimaryCorrection()
            const budget = roadProofSignal()
            const other = await this.routeWithChunking(stops, complementaryMode(mode), budget, false, { ...options, background: optional }, zones)
            candidates.push({ route: other, crossing: entry.window.crossing,
              meta: { id: entry.section + '-matched-approach', section: entry.section, source: 'brouter' } })
          }
        }
        if ((!baselineSafe || blocked(base).length) && disputed.size && triedNogos !== disputed.size) {
          triedNogos = disputed.size
          const optional = !needsPrimaryCorrection()
          const budget = roadProofSignal()
          const optionsWithNogos = { ...options, restrictedRoadNogos: [...disputed.values()].map((r) => r.nogo), background: optional }
          const otherMode = complementaryMode(mode)
          // These solves use the same frozen stops and exclusions. The graph queue
          // can run them together. Inspect the results in the usual order below.
          const [detour, other] = await Promise.all([
            this.routeWithChunking(stops, mode, budget, false, optionsWithNogos, zones),
            this.routeWithChunking(stops, otherMode, budget, false, optionsWithNogos, zones)
          ])
          const issue = reviews.find((entry) => entry.window.crossing && usesReviewedCrossing(entry.window.crossing, base.coordinates))
          candidates.push({ route: detour, crossing: issue?.window.crossing,
            meta: { id: (issue?.section ?? 0) + '-verified', section: issue?.section ?? 0, source: 'brouter', bypass: true } })
          candidates.push({ route: other, crossing: issue?.window.crossing,
            meta: { id: (issue?.section ?? 0) + '-frontage', section: issue?.section ?? 0, source: 'brouter' } })
          if (!optional && !budget.aborted && (!this.isNavigationCandidate(other) || blocked(other).length)) {
            // An exclusion may sit on a separately mapped cycleway on the same deck.
            const separate = await this.routeWithChunking(stops, otherMode, budget, false, { ...options, background: optional }, zones)
            candidates.push({ route: separate, crossing: issue?.window.crossing,
              meta: { id: (issue?.section ?? 0) + '-separate', section: issue?.section ?? 0, source: 'brouter' } })
          }
        }
        candidates.splice(processed, candidates.length - processed, ...candidates.slice(processed).sort((a, b) => a.route.distanceM - b.route.distanceM))
        for (; processed < candidates.length; processed++) {
          const candidate = candidates[processed]
          if (competitive(candidate.route) && matchRouteWaypoints(candidate.route.coordinates, stops)?.every((point) => point.distanceM < 2) &&
              await inspect(candidate.route, stops)) safeCandidates.push(candidate)
        }
        if (reviewIndex >= reviews.length && ((baselineSafe && !blocked(base).length) || !disputed.size || triedNogos === disputed.size)) break
      }
      // A failed review centred on the old bridge may select a dock approach on
      // the wrong street for the rider's actual stop. For one affected short
      // waypoint span only, request the rider's two real graph positions once.
      const needFerry = !signal.aborted && !this.offlineOnly && !!(options.amapReviewKey || process.env.AMAP_WEB_SERVICE_KEY) &&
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
      if (!signal.aborted && !this.offlineOnly && amapKey?.trim() && ![...waypoints, ...stops].some((p) => isPrivateWaypoint(p, zones))) {
        for (const [span, windows] of fullTripWindows) {
          if (reviewedRoadSpans.has(span)) continue
          const issues = reviews.filter((r) => r.originalOptions && windows.has(r.window) && r.window.crossing &&
            (r.window.reason === 'structure' || r.review.amapCheck?.status === 'detour' || r.review.amapCheck?.status === 'uncertain') &&
            r.provider.some((p) => !p.hasFerry && !p.requiresWalking))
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
          const full = local?.provider ?? (await checkEndpoints(url, { reason: 'carriageway', label: '本段骑行复核', coordinates: ends }, [stops[span], stops[span + 1]])).provider
          await checkRoadProvider(full, span, issues[0].section, true)
        }
      }
    }
    let safe = safeCandidates.filter((c) => competitive(c.route) &&
      (signedRoads.has(c.route) ? !needsConfirmation(c.route) && !passesProhibition(c.route.coordinates) : !blocked(c.route).length))
    const allowedOriginal = (baselineSafe || signal.aborted) && this.isNavigationCandidate(base) && !needsConfirmation(base) &&
      !ordinaryRoads(base).some(passesProhibition)
    if (!allowedOriginal && !safe.some((c) => !signedRoads.has(c.route))) {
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
    const replace = !allowedOriginal || (blocked(base).length && (originalAccess.length > 0 || confirmedWaterInstead)) ||
      (unknownBoarding(base) && safe.some((c) => !unknownBoarding(c.route)))
    if (replace) {
      if (!safe.length && !allowedOriginal) {
        // A rejected motor carriageway may have a different, ordinarily
        // rideable graph route for which the provider was unavailable or chose
        // another road. It has already passed the same full native audit.
        safe = safeCandidates.filter((c) => !needsConfirmation(c.route) && !signedRoads.has(c.route) && competitive(c.route))
      }
      const best = [...safe].sort((a, b) => rank(a.route, b.route))[0]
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
    if (allowedOriginal && this.isNavigationCandidate(selected) &&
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
        review: { ...first, otherSections: other.length ? other : undefined, alternatives } }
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
      ascentM: !candidate?.parts?.some((part) => part.gradeUnknown) && coordinates.every((coord) => Number.isFinite(coord[2]))
        ? computeElevationStats(coordinates).ascentM : undefined,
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

    const key = options.amapReviewKey || process.env.AMAP_WEB_SERVICE_KEY
    const verify = () => verifyAmapCycling(window, mode, choices, key, signal, providerPaths, bypassedPortions,
      undefined, this.native, options.providerQueryCache)
    const amapCheck: RouteReview['amapCheck'] = this.offlineOnly
      ? { status: 'unavailable', detail: '纯离线模式未请求高德' }
      : await verify()
    if (signal.aborted) return

    // Only probe a second strategy where independent traces indicate a different
    // entrance, or one local graph route for a measurable national-road detour.
    const testEntrance = localChoices && bypassedPortions.length > 0
    const testNationalRoad = localChoices && nationalRoad && amapCheck?.status !== 'national-road'
    if (testEntrance || testNationalRoad) {
      const choiceMode = testEntrance ? complementaryMode(mode) : mode
      const budget = AbortSignal.any([signal, AbortSignal.timeout(4500)])
      const candidate = await this.routeSingleSpan(points, choiceMode, budget, false, { ...options, background: true }, privacyZones,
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
      const { roads, toleranceM } = await this.nationalRoads!.find(
        longDetour ? fixedStops : [...waypoints, ...shortest.coordinates], lookupSignal,
        (url, init) => this.runWithRoutingSlot(lookupSignal, () => fetchWithProxy(url, init), true)
      ).catch(() => ({ roads: [], toleranceM: 0 }))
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
          // The regional preset lowers the cost of ordinary trunk roads. It also
          // relaxes motorway costs, so audit every way before accepting a result.
          const solveRegional = (points: [number, number][], restrictedRoadNogos: NogoPoint[] = []) =>
            this.routeSingleSpan(points, 'cycle-main', candidateSignal, false, {
              ...options, background: true, regionalTrunks: true, restrictedRoadNogos: [...(options.restrictedRoadNogos ?? []), ...restrictedRoadNogos]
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
    if (waypoints.length < 2 || mode === 'ferry' || mode === 'freehand') return directResult(waypoints)
    if (waypoints.length <= 3 && !(waypoints.length === 3 && isPrivateWaypoint(waypoints[1], privacyZones))) {
      return this.routeSingleSpan(waypoints, mode, signal, isPreview, options, privacyZones, false, alternativeIdx)
    }
    if (waypoints.length > 3 && mode !== 'cycle-frontage' && !isPreview &&
        !waypoints.slice(1, -1).some((point) => isPrivateWaypoint(point, privacyZones))) {
      // Let BRouter resolve the whole waypoint chain before trying smaller overlapping chunks.
      const whole = await this.routeSingleSpan(waypoints, mode, signal, false, options, privacyZones, false, alternativeIdx)
      if (whole.aborted || this.isResolvedRoute(whole) || (whole.transientFailure && options?.providerFallbackAvailable)) return whole
    }

    const coordinates: Coord[] = []
    const parts: RoutePart[] = []
    const auditRows: (StructureAuditRow | null)[] = []
    const warnings = new Set<string>()
    let hasRoutedSpan = false
    let hasFailedSpan = false
    let hasNonTransientFailure = false
    let auditIncomplete = false
    let accessDataMissing = false
    let privacySanitized = false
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
      privacySanitized ||= Boolean(result.privacySanitized)
      dynamicSnap ||= Boolean(result.dynamicSnap)
      if (result.warning) warnings.add(result.warning)

      const previous = coordinates[coordinates.length - 1]
      const first = result.coordinates[0]
      const joined = Boolean(previous && first &&
        fastHaversineMeters(previous[0], previous[1], first[0], first[1]) <= ROUTE_CHUNK_JOIN_M)
      const offset = coordinates.length - (joined ? 1 : 0)
      if (previous && !joined) {
        const warning = '相邻路段的吸附点未接通，请核实连接'
        parts.push({ startIndex: offset - 1, endIndex: offset, source: 'direct', warning })
        warnings.add(warning)
      }
      const spanParts = result.parts ?? [{
        startIndex: 0, endIndex: result.coordinates.length - 1, source: result.source, warning: result.warning
      }]
      for (const part of spanParts) {
        parts.push({ ...part, startIndex: part.startIndex + offset, endIndex: part.endIndex + offset })
      }
      for (let j = joined ? 1 : 0; j < result.coordinates.length; j++) coordinates.push(result.coordinates[j])

      // A continuous risk can cross a routing chunk boundary.
      if (!joined || !result.auditRows?.length || spanParts[0].source === 'direct') auditRows.push(null)
      if (result.auditRows) auditRows.push(...result.auditRows)
      if (spanParts[spanParts.length - 1].source === 'direct') auditRows.push(null)
      i = end
    }

    if (hasFailedSpan && hasRoutedSpan) warnings.add('部分路段未能连通，已局部退回直连')
    applyStructureElevations(auditRows, coordinates)
    auditIncomplete ||= !isPreview && hasRouteElevationGaps(coordinates, parts)
    const unknownGrades = unknownGradeEdges(parts)
    const elevation = computeElevationStats(coordinates, unknownGrades)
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
      transientFailure: hasFailedSpan && !hasNonTransientFailure && !privacySanitized && !accessRisks.some((risk) => risk.access) || undefined,
      warning: [...warnings].join('。') || undefined,
      needsManualVerify: audit?.needsManualVerify,
      privacySanitized: privacySanitized || undefined,
      auditIncomplete: auditIncomplete || undefined,
      parts,
      risks: audit?.risks ?? accessRisks,
      auditRows,
      accessDataMissing,
      dynamicSnap
    }
  }

  private async routeSingleSpan(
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

    const shortest = mode === 'cycle-shortest'
    const objective = engineObjective(mode)
    const exactParameters = '&profile:roadplan_strategy=' + (objective === 'major' ? '1' : objective === 'climb' ? '2' : '0') +
      '&profile:processUnusedTags=1'
    const profileMode = mode === 'cycle-main' || shortest || options?.secondaryProfile ? 'cycle-main' : 'cycle-frontage'
    const climbPref = mode === 'cycle-low-climb' ? 'flat' : (options?.climbPreference ?? 'balanced')
    const nativeProfile = shortest ? (options?.secondaryProfile ? 'fastbike' : 'trekking') :
      profileMode === 'cycle-frontage' ? 'trekking' : options?.regionalTrunks ? 'fastbike-asia-pacific' : 'fastbike'
    const onlineParameters = Object.entries(shortest ? { uphillcost: 0, downhillcost: 0, consider_elevation: 0, consider_traffic: 0 } :
      profileMode === 'cycle-frontage' ? { ...(CLIMB_COSTS[climbPref] ?? CLIMB_COSTS.balanced), ...(mode === 'cycle-low-climb' ? { consider_elevation: 1 } : {}) } :
      { uphillcost: 0, downhillcost: 0, ...(options?.regionalTrunks ? { consider_traffic: 0 } : {}) })
      .map(([key, value]) => `&profile:${key}=${value}`).join('') + '&profile:processUnusedTags=1'
    const [first, last] = [waypoints[0], waypoints[waypoints.length - 1]]
    const spanM = fastHaversineMeters(first[0], first[1], last[0], last[1])
    const snapWaypoints = !isPreview && options?.snapWaypoints && !options.background && alternativeIdx === 0
    const onlineTimeoutMs = isPreview ? 4200 : spanM > 100000 ? (options?.strategyChange ? 16_000 : 19_000) : 12_000
    const makeSignal = (ms: number) => {
      const timeout = AbortSignal.timeout(ms)
      return externalSignal ? AbortSignal.any([externalSignal, timeout]) : timeout
    }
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
      profile: string,
      baseWarning?: string,
      sanitized?: SanitizedOnlineWaypoints,
      prepared?: NativeGraph
    ): RouteSpanResult => {
      const coordinates = [...coords]
      const baseParts: RoutePart[] = [{ startIndex: 0, endIndex: coords.length - 1, source, profile, warning: baseWarning }]
      const { rows, complete } = prepared ? {
        complete: prepared.complete,
        rows: prepared.rows.map((row) => row && { distM: row.distM, tags: row.tags, slice: coords.slice(row.start, row.end + 1) })
      } : mapRouteRows(json, coords, source === 'local-brouter')
      addPrivacyConnections(coordinates, baseParts, sanitized)
      const accessParts = markFerryParts(coordinates, baseParts, rows)
      if (!accessParts) {
        const deniedSailing = complete && rows.every((row) => row && /(?:^|\s)route=ferry(?:\s|$)/.test(row.tags))
        return { ...directResult(coordinates, '轮渡未允许普通自行车登船，仅保存草稿'), deniedSailing }
      }
      const parts = markUnknownGradeParts(coordinates, accessParts, rows)
      if (!deferAudit) applyStructureElevations(rows, coordinates)
      const unknownGrades = unknownGradeEdges(parts)
      const elevation = computeElevationStats(coordinates, unknownGrades)
      const accessDataMissing = !complete
      const accessRisks = deferAudit ? [] : auditStructureAccess(rows, coords)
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
        distanceM: Math.round(prepared && coordinates.length === coords.length ? prepared.distanceM : computeGeodesicLengthMeters(coordinates)),
        ascentM: elevation.ascentM,
        descentM: elevation.descentM,
        source,
        objective: profile === strategyProfile && alternativeIdx === 0 ? objective : undefined,
        elevationSource: source === 'local-brouter' ? source : options?.backupBaseUrl ?? resolveOnlineBRouterUrl(),
        warning: [...warnings].join('。') || undefined,
        needsManualVerify: audit?.needsManualVerify,
        privacySanitized: Boolean(sanitized?.redactedCount) || undefined,
        auditIncomplete: (!isPreview && (!complete || !deferAudit && hasRouteElevationGaps(coordinates, parts))) || undefined,
        parts,
        risks: audit?.risks ?? accessRisks,
        auditRows: rows,
        accessDataMissing
      }
    }

    const matchingRadius = (json: GeoJSON.FeatureCollection | undefined, coords: Coord[], points: [number, number][],
      redacted?: boolean, prepared?: NativeGraph): number => {
      if (matchRouteWaypoints(coords, points)) return WAYPOINT_SNAP_RADIUS_M
      if (!snapWaypoints || redacted) return 0
      // A full BRouter match echoes all submitted stops in their original order.
      // Distinguish that solve from partial geometry that just passed near a stop.
      const trackM = Number(prepared?.trackLength ?? json?.features?.[0]?.properties?.['track-length'])
      const echoes = prepared?.echoes ?? (json?.features?.filter((f) => f.geometry?.type === 'Point' &&
        ['via', 'shaping'].includes(f.properties?.type)).map((f) => (f.geometry as GeoJSON.Point).coordinates) ?? [])
      if (!(trackM > 0) || echoes.length !== points.length || echoes.some(([x, y], i) =>
        !(fastHaversineMeters(x, y, ...points[i]) <= 1))) return 0
      const measuredM = prepared?.distanceM ?? computeGeodesicLengthMeters(coords)
      if (Math.abs(trackM - measuredM) > Math.max(15, measuredM * 0.08)) return 0
      return matchRouteWaypoints(coords, points, MAX_DYNAMIC_SNAP_M) ? MAX_DYNAMIC_SNAP_M : 0
    }
    const finishMatched = (
      json: GeoJSON.FeatureCollection | undefined, coords: Coord[], radius: number, source: Exclude<RouteSource, 'direct'>,
      profile: string, warning?: string, sanitized?: SanitizedOnlineWaypoints, prepared?: NativeGraph
    ) => {
      if (!radius) return
      const result = finish(json, coords, source, profile, warning, sanitized, prepared)
      if (radius === WAYPOINT_SNAP_RADIUS_M) return result
      if (this.isResolvedRoute(result) && !result.accessDataMissing) return { ...result, dynamicSnap: true }
    }

    let localWarning: string | undefined
    if (this.localRunning && !options?.backupBaseUrl && options?.secondaryProfile !== 'online') {
      try {
        // Main-road candidates use the chosen profile. The separate baseline keeps a pure distance objective.
        const useDistanceProfile = objective && mode !== 'cycle-main'
        const localProfile = useDistanceProfile ? strategyProfile : this.getLocalProfileName(profileMode, climbPref)
        const url = queryUrl(`http://${LOCAL_HOST}:${this.port}/brouter`, waypoints, localProfile, options?.nogos,
          options?.restrictedRoadNogos, useDistanceProfile ? exactParameters : '')
        const localRequest = this.runWithRoutingSlot(externalSignal, async () => {
          // RouteServer keeps computing after an HTTP client disconnects. Hold
          // this slot until the Java reply or its matching watchdog expires.
          const signal = AbortSignal.timeout(LOCAL_SOLVE_SECONDS * 1000 + 1500)
          const response = await (this.bundled ? localHttp(url, signal) : fetchWithProxy(url, { signal }))
          if (response.ok) {
            const json = (await response.json()) as GeoJSON.FeatureCollection
            if (externalSignal?.aborted) return aborted()
            const coords = extractLineCoords(json)
            const result = finishMatched(json, coords, matchingRadius(json, coords, waypoints), 'local-brouter', localProfile)
            if (result) return result
            localWarning = '本地路线未覆盖全部途经点'
          } else {
            const body = await response.text()
            const missing = body.match(/\b[EW]\d+_[NS]\d+\.rd5\b/i)
            if (missing && isBRouterTileName(missing[0])) options?.missingTile?.(missing[0])
            localWarning = missing
              ? `本地缺少 ${missing[0]}`
              : '本地引擎未能完成算路'
          }
        }, isPreview || options?.background)
        const result = await untilCancelled(localRequest, externalSignal)
        if (result) return result
      } catch {
        if (externalSignal?.aborted) return aborted()
        localWarning = '本地引擎未能完成算路'
      }
    }

    if (this.bundled) return { ...directResult(waypoints, localWarning ?? '本地 BRouter 暂无可用路线'),
      routingIssue: { code: localWarning?.includes('.rd5') ? 'outside-coverage' : 'no-route' } }
    if (this.offlineOnly) return directResult(waypoints, localWarning || '请先启动离线算路服务')
    if (privacyZones === null) return directResult(waypoints, '无法读取隐私区配置，请重试或使用本地算路')
    const sanitized = sanitizeWaypointsForOnlineRouting(waypoints, privacyZones)
    if (sanitized.blocked) return directResult(waypoints, '隐私区内无可用的区外接入点，请使用本地算路')

    const privateNogos = new Set(options?.nogos?.filter(({ lon, lat }) => isPrivateWaypoint([lon, lat], privacyZones)))
    const onlineNogos = options?.nogos?.filter((nogo) => !privateNogos.has(nogo))
    const privateRoadNogos = new Set(options?.restrictedRoadNogos?.filter(({ lon, lat }) => isPrivateWaypoint([lon, lat], privacyZones)))
    const onlineRoadNogos = options?.restrictedRoadNogos?.filter((nogo) => !privateRoadNogos.has(nogo))
    const onlineBase = options?.backupBaseUrl ?? resolveOnlineBRouterUrl()
    const backupNotice = options?.backupBaseUrl ? '已使用备用 BRouter' : undefined
    let lastError = ''
    let lastStatus = 0
    let retryAfter: string | null = null
    let retryAtFromWorker: number | undefined
    let backedOff = false
    let localNogoConflict = false
    let missedWaypoint = false
    const finishOnline = (profile: string, fallbackWarning?: string, json?: GeoJSON.FeatureCollection, prepared?: NativeGraph) => {
      const coords = prepared?.coordinates ?? (json ? extractLineCoords(json) : [])
      if (coords.length < 2) return
      const radius = matchingRadius(json, coords, sanitized.sanitizedWaypoints, !!sanitized.redactedCount, prepared)
      if (!radius) {
        missedWaypoint = true
        return
      }
      // Private avoid points stay local. Reject any online geometry that crosses one.
      for (const nogo of [...privateNogos, ...privateRoadNogos]) {
        const { lon, lat, radiusM } = nogo
        const radius = Math.max(privateRoadNogos.has(nogo) ? 1 : 20, Math.round(radiusM || 120))
        for (let i = 1; i < coords.length; i++) {
          const [a, b] = [coords[i - 1], coords[i]]
          if (pointToSegmentMeters(lon, lat, a[0], a[1], b[0], b[1]) <= radius) {
            localNogoConflict = true
            return
          }
        }
      }
      const warning = [localWarning, backupNotice, fallbackWarning].filter(Boolean).join('。') || undefined
      const result = finishMatched(json, coords, radius, 'online-brouter', profile, warning, sanitized, prepared)
      if (!result) missedWaypoint = true
      return result
    }

    const request = async (profile: string, timeout: number, warning?: string) => {
      // Queueing shares the leg deadline. Start the server request budget
      // once a slot is available, and include reading the response body.
      const url = queryUrl(onlineBase, sanitized.sanitizedWaypoints, profile, onlineNogos, onlineRoadNogos,
        profile === strategyProfile ? exactParameters : onlineParameters)
      const background = isPreview || !!options?.background
      const reply = options?.backupBaseUrl ? undefined :
        await this.native?.network<NativeGraphReply>('graph', url, timeout, background, externalSignal, options?.workerScope)
      externalSignal?.throwIfAborted()
      if (reply) {
        lastStatus = reply.status
        lastError = reply.message?.trim().slice(0, 160) ?? ''
        retryAtFromWorker = reply.retryAt
        backedOff = Boolean(reply.backedOff)
        if (reply.graph) return finishOnline(profile, warning, undefined, reply.graph)
        return
      }
      return this.runWithRoutingSlot(externalSignal, async () => {
        const signal = makeSignal(timeout)
        const response = await untilCancelled(fetchWithProxy(url,
          options?.backupBaseUrl ? { signal, redirect: 'error', credentials: 'omit' } : { signal }), signal)
        signal.throwIfAborted()
        lastStatus = response.status
        retryAfter = response.headers.get('Retry-After')
        if (!response.ok) {
          const message = await readGraphBody(response, signal)
          signal.throwIfAborted()
          lastError = message.trim().slice(0, 160)
          return
        }
        const json = JSON.parse(await readGraphBody(response, signal)) as GeoJSON.FeatureCollection
        signal.throwIfAborted()
        return finishOnline(profile, warning, json)
      }, background)
    }

    const tryOnline = async (profile: string, timeout: number, warning?: string) => {
      const recent = this.onlineChecks.get(onlineBase)
      if ((recent?.retryAt ?? 0) > Date.now()) {
        lastStatus = recent?.httpStatus ?? 0
        backedOff = true
        return
      }
      const startedAt = Date.now()
      lastStatus = 0
      lastError = ''
      retryAfter = null
      retryAtFromWorker = undefined
      backedOff = false
      let routed: RouteSpanResult | undefined
      try {
        routed = await request(profile, timeout, warning)
        return routed
      } catch (error) {
        lastError = `${(error as Error).name} ${(error as Error).message}`
        if (externalSignal?.aborted) return aborted()
      } finally {
        const phaseTimedOut = externalSignal?.reason instanceof Error && externalSignal.reason.name === 'TimeoutError'
        if ((!externalSignal?.aborted || phaseTimedOut) && (!options?.backupBaseUrl || this.backupUrl === onlineBase)) {
          const checkedAt = Date.now()
          const outcome: BRouterOnlineCheck['outcome'] = routed ? 'route' : graphTimedOut(lastStatus, lastError) || phaseTimedOut ? 'timeout' :
            /SyntaxError/.test(lastError) ? 'invalid-response' : lastStatus >= 401 ? 'http-error' :
              lastError && lastStatus === 0 ? 'network-error' : 'no-route'
          const retryAt = Math.max(this.onlineChecks.get(onlineBase)?.retryAt ?? 0, retryAtFromWorker ?? 0,
            graphRetryAt(lastStatus, retryAfter, checkedAt) ?? 0)
          this.onlineChecks.set(onlineBase, { outcome, checkedAt, elapsedMs: checkedAt - startedAt,
            httpStatus: lastStatus || undefined, retryAt: retryAt > checkedAt ? retryAt : undefined })
        }
      }
    }
    if (objective && options?.backupBaseUrl &&
        (this.missingStrategyProfile.get(onlineBase) ?? 0) < Date.now()) {
      const fixed = await tryOnline(strategyProfile, onlineTimeoutMs)
      if (fixed) return fixed
      // A RouteServer with ordinary presets may not have the project profile installed.
      // Service-wide 403/429/5xx and timeouts retain their usual backoff/failover.
      if (lastStatus === 400 && /profile|\.brf/i.test(lastError) && /not found|does not exist|cannot find|FileNotFound|No such file/i.test(lastError)) {
        this.missingStrategyProfile.set(onlineBase, Date.now() + 60_000)
      } else if (!lastStatus || lastStatus !== 400 || backedOff || graphTimedOut(lastStatus, lastError)) {
        return { ...directResult(waypoints, '备用 BRouter 暂时无法使用'), transientFailure: true }
      }
    }
    const result = await tryOnline(nativeProfile, onlineTimeoutMs)
    if (result) return result
    if (isPreview) return directResult(waypoints)
    const fallbackProfile = nativeProfile === 'fastbike' ? 'trekking' : shortest ? 'fastbike' : undefined
    const timedOut = () => graphTimedOut(lastStatus, lastError)
    if (!backedOff && fallbackProfile && waypoints.length === 2 && lastStatus !== 403 && lastStatus !== 429 && lastStatus < 500 && !deferAudit && !options?.background &&
        !(options?.providerFallbackAvailable && timedOut()) && alternativeIdx === 0 &&
        (timedOut() || /profile.*not found|invalid profile|not mapped|island|no route|disconnected/i.test(lastError))) {
      const fallback = await tryOnline(fallbackProfile, 8000, shortest ? '已采用备选骑行路网' : '大路策略未连通，已采用通用骑行道路')
      if (fallback) return fallback
    }

    let warning = '当前区域暂无算路数据，已退回直连草线'
    let transientFailure = false
    if (localNogoConflict) {
      warning = '在线路线穿过隐私区内的避让点，请使用本地算路或调整途经点'
    } else if (missedWaypoint) {
      warning = '算路结果未覆盖全部途经点，请调整点位或重算（已退回直连草线）'
    } else if (timedOut()) {
      warning = '在线算路超时，可重算本段或补充中间途经点'
      transientFailure = true
    } else if (backedOff || graphUnavailable(lastStatus, lastError)) {
      warning = lastStatus || backedOff ? '在线算路服务暂时繁忙，可稍后重算本段' : '在线算路服务连接失败，可重算本段'
      transientFailure = true
    } else if (/not mapped|island|no route|disconnected/i.test(lastError)) {
      warning = '点位附近暂无连通道路，请调整至附近路网（已退回直连草线）'
    }
    return { ...directResult(waypoints, localWarning ? `${localWarning}。${warning}` : warning), transientFailure: transientFailure || undefined }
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
        coords.push(Number.isFinite(ele) ? [lon, lat, ele] : [lon, lat])
      }
    }
  }
  return coords
}
