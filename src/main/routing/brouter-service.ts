/**
 * @file src/main/routing/brouter-service.ts
 * @description BRouter 本地/在线双栈骑行算路引擎。
 * 核心职责：
 * - 管理 `brouter.jar` 与 `.rd5` 离线网格下载，拉起并监管 `127.0.0.1:17777` 本地 Java 算路服务
 * - 动态将爬坡偏好（flat / balanced / climber）注入 `.brf` 规则，并支持避让点（nogos）
 * - 解析 BRouter `messages` 逐段 OSM WayTags，自动审计逆行借道、隧道禁行风险、长桥与陡坡路段
 * - 提供在线并发限流（MAX_ONLINE_CONCURRENCY）、可中止预览算路与超大跨度（>60km）轻量降级
 */
import { execFile, spawn, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { promisify } from 'util'
import JSZip from 'jszip'
import { booleanIntersects, lineString, polygon } from '@turf/turf'
import {
  bearingRadians,
  computeDistanceAlongRouteMeters,
  computeElevationStats,
  computeGeodesicLengthMeters,
  destinationPointMeters,
  detectSteepGradeRisks,
  fastHaversineMeters,
  interpolateRouteCoordinate,
  isPointInPolygonRing,
  pointToSegmentMeters
} from '../../shared/geo'
import type {
  BRouterStatus,
  ClimbPreference,
  Coord,
  FootprintSegment,
  NogoPoint,
  PrivacyZone,
  RouteAlternative,
  RouteGeometry,
  RouteComputeOptions,
  RoutePart,
  RouteResult,
  RouteReview,
  RouteReviewOption,
  RouteRiskSegment,
  RouteSource,
  RoutingMode
} from '../../shared/types'
import {
  findNationalRoadDetour,
  followedNationalRoad,
  nationalRoadGuides,
  nationalRoadsBetweenWaypoints,
  type NationalRoadSource
} from './national-roads'
import { amapCyclingReviewUrl, isMainlandPoint, reviewEndpoints, sameReviewPath, sharedReviewSection, structureReviewWindow, type ReviewWindow } from './local-route-review'
import { fetchWithProxy } from './net-fetch'
import { addRouteAlternative, anchorReviewCorridor, corridorGuides, followsCorridor } from './route-alternatives'
import { avoidsCyclingCrossing, matchesCyclingPath, sameDirectedCrossing, usesRestrictedCarriageway, usesReviewedCrossing, verifyAmapCycling } from './amap-cycling-review'
import { buildProviderFerryRoute, markFerryParts } from './ferry-routing'
import { auditStructureAccess, carriagewayReviewCrossings, officialStructureNogos, parseTags, structureRetryNogos, type StructureAuditRow } from './structure-access'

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
const MAX_ONLINE_CONCURRENCY = 2
// Match the default waypoint snapping radius of BRouter 1.7.10.
const WAYPOINT_SNAP_RADIUS_M = 250
const WAYPOINT_SNAP_NOTICE_M = 50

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

/**
 * 根据骑行爬坡偏好动态覆写 `.brf` 脚本中的 `uphillcost`/`uphillcutoff`/`downhillcost`/`downhillcutoff`。
 */
export function applyClimbPreferenceToBrf(
  brfContent: string,
  pref: ClimbPreference = 'balanced'
): string {
  if (pref === 'balanced') return brfContent
  const params =
    pref === 'flat'
      ? { uphillcost: 145, uphillcutoff: '0.8', downhillcost: 60, downhillcutoff: '1.2' }
      : { uphillcost: 18, uphillcutoff: '3.5', downhillcost: 15, downhillcutoff: '2.5' }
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

function matchRouteWaypoints(coords: Coord[], waypoints: [number, number][]): MatchedRoutePoint[] | undefined {
  if (coords.length < 2 || waypoints.length < 2) return
  const start = coords[0]
  const end = coords[coords.length - 1]
  const from = waypoints[0]
  const to = waypoints[waypoints.length - 1]
  const startDistance = fastHaversineMeters(from[0], from[1], start[0], start[1])
  const endDistance = fastHaversineMeters(to[0], to[1], end[0], end[1])
  if (startDistance > WAYPOINT_SNAP_RADIUS_M || endDistance > WAYPOINT_SNAP_RADIUS_M) return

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
      if (distanceM > WAYPOINT_SNAP_RADIUS_M) continue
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
          previous.profile === part.profile && previous.warning === part.warning) {
        previous.endIndex = endIndex
      } else {
        output.push({ ...part, startIndex, endIndex, roadRef })
      }
    }
  }
  return output
}

function isTrueContraflowTags(tags: string): boolean {
  if (/\boneway:bicycle=no\b/.test(tags)) return false
  const bicycleOneway = /\boneway:bicycle=yes\b/.test(tags)
  if (!bicycleOneway && /\bcycleway(?::(?:left|right))?=opposite(?:_lane|_track)?\b/.test(tags)) return false
  const rev = /\breversedirection=yes\b/.test(tags)
  if (/(?:^|\s)oneway=-1(?:\s|$)/.test(tags)) return !rev
  return rev && (bicycleOneway ||
    /(?:^|\s)oneway=(?:yes|true|1)(?:\s|$)/.test(tags) ||
    (!/(?:^|\s)oneway=\S+/.test(tags) && /\bjunction=(?:roundabout|circular)\b/.test(tags)))
}

function appendDedupCoords(target: Coord[], slice: Coord[]): void {
  for (const c of slice) {
    if (target.length > 0) {
      const last = target[target.length - 1]
      if (last[0] === c[0] && last[1] === c[1]) continue
    }
    target.push(c)
  }
}

/**
 * 基于 BRouter 返回的逐段 `messages` WayTags 与 3D 高程序列审计路线风险：
 * 只将道路标签关联到能在坐标序列中定位的段，避免把主线禁令套到相邻车道。
 */
function mapRouteRows(
  gj: GeoJSON.FeatureCollection | null | undefined,
  coords: Coord[]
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
      rows.push({ distM, tags, slice: coords.slice(cursor, end + 1) })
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

function auditMappedRoute(
  rows: readonly (StructureAuditRow | null)[],
  coords: Coord[],
  accessRisks = auditStructureAccess(rows, coords)
): { risks: RouteRiskSegment[]; needsManualVerify: boolean; riskSummary?: string } {
  const risks: RouteRiskSegment[] = []
  let runDist = 0
  let runCoords: Coord[] = []
  const flushContraflow = () => {
    if (runDist >= 80 && runCoords.length >= 2) {
      const distanceM = Math.round(runDist)
      risks.push({ kind: 'contraflow', label: `逆行借道 ${distanceM}m`, distanceM, coordinates: runCoords })
    }
    runDist = 0
    runCoords = []
  }
  for (const row of rows) {
    if (row && isTrueContraflowTags(row.tags)) {
      runDist += row.distM
      appendDedupCoords(runCoords, row.slice)
    } else if (runDist > 0) {
      flushContraflow()
    }
  }
  flushContraflow()
  risks.push(...accessRisks)

  const steepRisks = detectSteepGradeRisks(coords)
  if (steepRisks.length > 0) {
    risks.push(...steepRisks)
  }

  const importantRisks = risks.filter(
    (r) => r.kind === 'tunnel' || r.kind === 'bridge' || (r.kind === 'contraflow' && r.distanceM >= 150)
  )
  const riskSummary =
    importantRisks.length > 0
      ? `路线含需关注路段：${importantRisks
          .slice(0, 2)
          .map((r) => r.label)
          .join('；')}`
      : undefined

  return { risks, needsManualVerify: accessRisks.length > 0, riskSummary }
}

export function auditRouteRisks(
  gj: GeoJSON.FeatureCollection | null | undefined,
  coords: Coord[],
  _acceptedSegments?: FootprintSegment[]
): { risks: RouteRiskSegment[]; needsManualVerify: boolean; riskSummary?: string } {
  return auditMappedRoute(mapRouteRows(gj, coords).rows, coords)
}

type RouteSpanResult = SingleRouteResult & {
  auditRows?: (StructureAuditRow | null)[]
  accessDataMissing?: boolean
  reviewWindows?: ReviewWindow[]
  deniedSailing?: boolean
}
interface RouteSearchOptions extends RouteComputeOptions {
  restrictedRoadNogos?: NogoPoint[]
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
 * BRouter 算路核心服务类：优先使用本地 `127.0.0.1:17777` 离线服务，未启动时自动回退在线 `brouter.de`。
 */
export class BRouterService {
  private baseDir: string
  private profilesDir: string
  private proc: ChildProcess | null = null
  private localRunning = false
  private localStartJob?: Promise<BRouterStatus>
  private localStopJob?: Promise<void>
  private onlineProfileCache = new Map<string, string>()
  private onlineProfilePromises = new Map<string, Promise<string | undefined>>()
  private previewAbort: AbortController | null = null
  private activeRouteControllers = new Map<string | symbol, AbortController>()
  private onlineInFlight = 0
  private onlineWaiters: Array<() => void> = []
  private readonly offlineOnly = process.argv.includes('--offline-routing')

  constructor(userDataDir: string, profilesDir: string, private nationalRoads?: NationalRoadSource) {
    this.baseDir = path.join(userDataDir, 'brouter')
    this.profilesDir = profilesDir
  }

  private getJarPath(): string {
    return path.join(this.baseDir, 'brouter.jar')
  }

  private getLookupsPath(): string {
    return path.join(this.baseDir, 'profiles2', 'lookups.dat')
  }

  private getSegmentsDir(): string {
    return path.join(this.baseDir, 'segments4')
  }

  async checkJava(): Promise<{ available: boolean; version: string | null }> {
    try {
      const { stderr, stdout } = await execFileAsync('java', ['-version'], { timeout: 5000 })
      const out = `${stdout}\n${stderr}`
      const match = out.match(/version\s+"([^"]+)"/)
      return { available: true, version: match ? match[1] : out.split('\n')[0].trim() }
    } catch {
      return { available: false, version: null }
    }
  }

  async getStatus(): Promise<BRouterStatus> {
    const java = await this.checkJava()
    const jarInstalled = fs.existsSync(this.getJarPath()) && fs.existsSync(this.getLookupsPath())
    const segDir = this.getSegmentsDir()
    const installedSegments = fs.existsSync(segDir)
      ? fs.readdirSync(segDir).filter((f) => f.endsWith('.rd5'))
      : []

    return {
      javaAvailable: java.available,
      javaVersion: java.version,
      jarInstalled,
      localRunning: this.localRunning,
      localUrl: `http://${LOCAL_HOST}:${LOCAL_PORT}/brouter`,
      installedSegments
    }
  }

  async installBRouterJar(): Promise<BRouterStatus> {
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
    const modes: Array<{ mode: 'cycle-frontage' | 'cycle-main'; base: string }> = [
      { mode: 'cycle-frontage', base: 'cycling-frontage-first' },
      { mode: 'cycle-main', base: 'cycling-main-road' }
    ]
    const prefs: ClimbPreference[] = ['flat', 'balanced', 'climber']
    for (const { mode, base } of modes) {
      for (const pref of mode === 'cycle-main' ? ['balanced' as const] : prefs) {
        const content = this.readProfileBrf(mode, pref)
        const profile = pref === 'balanced' ? base : `${base}-${pref}`
        fs.writeFileSync(path.join(profDir, `${profile}.brf`), content, 'utf8')
      }
    }
  }

  async downloadSegment(segmentName: string): Promise<BRouterStatus> {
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
    if (this.localRunning && this.proc) return this.getStatus()
    if (!this.localStartJob) {
      this.localStartJob = this.launchLocalServer().finally(() => { this.localStartJob = undefined })
    }
    return this.localStartJob
  }

  private async launchLocalServer(): Promise<BRouterStatus> {
    await this.localStopJob
    const jarPath = this.getJarPath()
    if (!fs.existsSync(jarPath) || !fs.existsSync(this.getLookupsPath())) {
      throw new Error('离线引擎缺少 brouter.jar 或 lookups.dat，请重新下载引擎')
    }
    const java = await this.checkJava()
    if (!java.available) {
      throw new Error('未检测到 Java 环境')
    }

    const segDir = this.getSegmentsDir()
    const profDir = path.join(this.baseDir, 'profiles2')
    this.syncLocalProfiles(profDir)

    // Strictly bind to 127.0.0.1 (never 0.0.0.0)
    const proc = spawn(
      'java',
      [
        '-Xmx512m',
        '-cp',
        jarPath,
        'btools.server.RouteServer',
        segDir,
        profDir,
        profDir,
        String(LOCAL_PORT),
        '1',
        LOCAL_HOST
      ],
      {
        cwd: this.baseDir,
        stdio: 'ignore',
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
    const probeUrl = `http://${LOCAL_HOST}:${LOCAL_PORT}/brouter?lonlats=0,0|0.002,0&profile=cycling-main-road&format=geojson`
    while (Date.now() < deadline && this.proc === proc) {
      try {
        const probe = await fetchWithProxy(probeUrl, { signal: AbortSignal.timeout(500) })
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
      await new Promise((r) => setTimeout(r, 250))
    }
    if (this.proc === proc) await this.stopLocalServer()
    throw new Error(`本地 BRouter 端口 ${LOCAL_PORT} 未能按时就绪，请检查 Java 或占用端口`)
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
        return mode === 'cycle-main' ? profile : applyClimbPreferenceToBrf(profile, climbPref)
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

  private ensureOnlineCustomProfile(
    mode: 'cycle-frontage' | 'cycle-main',
    climbPref: ClimbPreference = 'balanced'
  ): Promise<string | undefined> {
    const cacheKey = `${mode}:${climbPref}`
    const cached = this.onlineProfileCache.get(cacheKey)
    if (cached) return Promise.resolve(cached)

    const pending = this.onlineProfilePromises.get(cacheKey)
    if (pending) return pending

    const nativeProfile = mode === 'cycle-frontage' ? 'trekking' : undefined
    let brfContent: string
    try {
      brfContent = this.readProfileBrf(mode, climbPref)
    } catch {
      return Promise.resolve(nativeProfile)
    }
    const shortHash = crypto.createHash('sha256').update(brfContent).digest('hex').slice(0, 8)
    const customId = `custom_rp_${shortHash}`

    const job = (async () => {
      try {
        const res = await fetchWithProxy(`${resolveOnlineBRouterUrl()}/profile/${customId}`, {
          method: 'POST',
          body: brfContent,
          signal: AbortSignal.timeout(8000)
        })
        if (res.ok) {
          const json = (await res.json()) as { profileid?: string; error?: string }
          if (json.profileid && !json.error) {
            this.onlineProfileCache.set(cacheKey, json.profileid)
            return json.profileid
          }
        }
      } catch {
        // Fallback to native regional cycling profile if custom profile upload is unavailable
      } finally {
        this.onlineProfilePromises.delete(cacheKey)
      }
      return nativeProfile
    })()

    this.onlineProfilePromises.set(cacheKey, job)
    return job
  }

  warmUpOnlineProfiles(): void {
    if (this.offlineOnly) return
    void this.ensureOnlineCustomProfile('cycle-frontage', 'balanced').catch(() => {})
    void this.ensureOnlineCustomProfile('cycle-main', 'balanced').catch(() => {})
  }

  private async runWithOnlineSlot<T>(
    signal: AbortSignal | undefined,
    fn: () => Promise<T>
  ): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    if (this.onlineInFlight >= MAX_ONLINE_CONCURRENCY) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort)
          this.onlineInFlight++
          resolve()
        }
        const onAbort = () => {
          const idx = this.onlineWaiters.indexOf(wake)
          if (idx !== -1) this.onlineWaiters.splice(idx, 1)
          reject(new DOMException('Aborted', 'AbortError'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        this.onlineWaiters.push(wake)
      })
    } else {
      this.onlineInFlight++
    }
    try {
      signal?.throwIfAborted()
      return await fn()
    } finally {
      this.onlineInFlight--
      const next = this.onlineWaiters.shift()
      if (next) next()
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
            options,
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
    privacyZones?: PrivacyZone[] | null
  ): Promise<SingleRouteResult> {
    const opts: RouteComputeOptions =
      typeof requestKeyOrOpts === 'string'
        ? { requestKey: requestKeyOrOpts }
        : (requestKeyOrOpts ?? {})
    const requestKey = opts.requestKey ?? Symbol()

    this.cancelPreview()
    this.activeRouteControllers.get(requestKey)?.abort()
    const controller = new AbortController()
    this.activeRouteControllers.set(requestKey, controller)

    try {
      let res = await this.routeWithChunking(
        waypoints,
        mode,
        controller.signal,
        false,
        opts,
        privacyZones
      )
      const cycling = mode === 'cycle-main' || mode === 'cycle-frontage'
      const original = res
      if (cycling && !res.aborted &&
          (res.risks?.some((risk) => risk.access) || (res.source !== 'direct' && res.accessDataMissing))) {
        res = await this.resolveStructureAccess(waypoints, mode, res, opts, privacyZones, controller.signal)
      }
      if (mode === 'cycle-main' && this.nationalRoads && privacyZones !== null &&
          !privacyZones?.some((zone) => zone.enabled) && this.isNavigationCandidate(res)) {
        res = await this.preferNationalRoad(waypoints, res, opts, privacyZones, controller.signal)
      }
      if (cycling && !controller.signal.aborted && privacyZones !== null) {
        res = await this.applyLocalReviews(waypoints, mode, original, res, opts, privacyZones, controller.signal)
      }
      if (controller.signal.aborted) {
        return { coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, source: 'direct', aborted: true }
      }
      if (cycling && this.isResolvedRoute(res)) {
        const matches = matchRouteWaypoints(res.coordinates, waypoints)
        const moved = matches?.flatMap(({ distanceM }, i) => distanceM >= WAYPOINT_SNAP_NOTICE_M
          ? [`第 ${i + 1} 个路线点吸附到约 ${Math.round(distanceM)} 米外的可骑道路`]
          : [])
        if (moved?.length) res.warning = [res.warning, ...moved].filter(Boolean).join('。')
      }
      const { auditRows, accessDataMissing, reviewWindows, deniedSailing, ...result } = res
      return result
    } finally {
      if (this.activeRouteControllers.get(requestKey) === controller) {
        this.activeRouteControllers.delete(requestKey)
      }
    }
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
    options: RouteComputeOptions, zones: PrivacyZone[] | undefined, signal: AbortSignal
  ): Promise<RouteSpanResult> {
    const stops = matchRouteWaypoints(base.coordinates, waypoints)?.map((p) => p.point)
    const reviews: CrossingReview[] = []
    const queried = new Map<string, { window: ReviewWindow; result: Promise<CrossingReview | undefined> }>()
    const disputed = new Map<string, { risk: RouteRiskSegment; nogo: NogoPoint }>()
    const candidates: ReviewCandidate[] = []
    const ordinaryRuns = new WeakMap<RouteSpanResult, Coord[][]>()
    const checkedVersion = new WeakMap<RouteSpanResult, { version: number; conflicts: { risk: RouteRiskSegment; nogo: NogoPoint }[] }>()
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
    const remember = (coordinates: Coord[], kind: 'bridge' | 'tunnel', label: string, check?: CrossingReview) => {
      const key = JSON.stringify(coordinates.map(([x, y]) => [x, y]))
      if (disputed.has(key)) return
      const i = Math.max(1, Math.floor(coordinates.length / 2))
      const [lon, lat] = interpolateRouteCoordinate(coordinates[i - 1], coordinates[i], 0.5)
      disputed.set(key, { risk: { kind, access: 'unverified', label, coordinates, sourceUrl: check?.review.amapUrl,
        distanceM: Math.round(computeGeodesicLengthMeters(coordinates)) }, nogo: { id: 'review-' + disputed.size, lon, lat, radiusM: 6 } })
    }
    const getReview = (window: ReviewWindow, selected: RouteSpanResult, localChoices: boolean) => {
      const key = reviewKey(window)
      const existing = queried.get(key) ?? [...queried.values()].find((item) => sameDirectedCrossing(item.window, window))
      if (existing) return existing.result
      const pending = (async () => {
          const provider: RouteReviewOption[] = [], bypassedPortions: Coord[][] = []
          const review = await this.buildRouteReview(window, selected, mode, options, zones, signal, provider, localChoices, bypassedPortions)
          if (!review) return
          const entry = { review, provider, window, section: reviews.length, originalOptions: localChoices, bypassedPortions }
          reviews.push(entry)
          const crossing = window.crossing
          const nonCycling = crossing && review.amapCheck?.status === 'uncertain' && provider.some((choice) =>
            choice.parts?.some((p) => (p.ferry || p.warning) &&
              usesReviewedCrossing(crossing, choice.coordinates.slice(p.startIndex, p.endIndex + 1), 10)))
          if (crossing && window.kind && (window.reason === 'structure' || review.amapCheck?.status === 'detour' || nonCycling)) {
            const detail = review.amapCheck?.status === 'detour' ? '高德普通自行车方案均绕行，此处骑行通道待核实' : window.label
            remember(crossing, window.kind, detail, entry)
          }
          return entry
        })()
      queried.set(key, { window, result: pending })
      return pending
    }
    const inspect = async (route: RouteSpanResult, routeStops: [number, number][], localChoices = false) => {
      if (!this.isNavigationCandidate(route) || (!localChoices && blocked(route).length)) return false
      if (route.parts?.some((part) => part.source === 'amap-cycling' && !part.ferry &&
          auditStructureAccess([], route.coordinates.slice(part.startIndex, part.endIndex + 1)).some((risk) => risk.access))) return false
      const replacement = disputed.size > 0 || !!original.risks?.some((risk) => risk.access)
      const crossings = carriagewayReviewCrossings(route.auditRows ?? [], replacement).filter((r) =>
        !r.replacementOnly || !usesReviewedCrossing(r.coordinates, original.coordinates))
      const windows = this.structureReviewWindows(route, routeStops, zones, crossings, 'carriageway')
      let clear = true
      for (const crossing of crossings) {
        const changedCrossing = replacement && !usesReviewedCrossing(crossing.coordinates, original.coordinates)
        const window = windows.find((w) => w.crossing === crossing.coordinates)
        if (window) {
          const entry = await getReview(window, route, localChoices)
          if (changedCrossing && entry?.review.amapCheck?.status !== 'corroborated') {
            remember(crossing.coordinates, crossing.kind, crossing.label, entry)
            clear = false
          }
          if (!localChoices && (!clear || blocked(route).length)) return false
        }
        // An endpoint on a suspicious bridge may leave no approach on one side.
        // Keep such a section unresolved; never query a private point to fill a gap.
        else if (changedCrossing && (crossing.coordinates.some(isMainlandPoint) || (routeStops.every(isMainlandPoint) && routeStops.length > 0))) {
          remember(crossing.coordinates, crossing.kind, crossing.label)
          clear = false
        }
      }
      return clear && !signal.aborted && !blocked(route).length
    }
    const originalAccess = original.risks?.filter((r) => (r.kind === 'bridge' || r.kind === 'tunnel') &&
      r.access && (r.access !== 'prohibited' || !this.isNavigationCandidate(base) || !!(options.amapReviewKey || process.env.AMAP_WEB_SERVICE_KEY))) ?? []
    for (const window of this.structureReviewWindows(original, waypoints, zones, policyReviewRisks(original.coordinates, originalAccess), 'structure')) {
      await getReview(window, base, true)
    }
    for (const window of base.reviewWindows ?? []) await getReview(window, base, true)
    const baselineSafe = await inspect(base, waypoints, true)
    if (!reviews.length && !disputed.size) return base

    const safeCandidates: ReviewCandidate[] = []
    const unknownBoarding = (route: RouteSpanResult) => route.parts?.some((p) => p.ferry?.bicycle === 'unknown') ? 1 : 0
    const competitive = (route: RouteSpanResult) => {
      const ferries = safeCandidates.filter((c) => c.route.parts?.some((p) => p.ferry) && !blocked(c.route).length &&
        (!unknownBoarding(c.route) || unknownBoarding(route)))
      const bestM = Math.min(...ferries.map((c) => c.route.distanceM))
      return route.distanceM <= bestM + Math.max(4500, bestM * 0.25)
    }
    const waterEvidence = new Map<string, Promise<RouteSpanResult>>()
    let processed = 0, reviewIndex = 0, triedNogos = -1, triedMatchedProfile = false
    if (stops && (this.isResolvedRoute(base) || this.isResolvedRoute(original))) {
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
      // Bound iterative searches; exhausting a budget never turns a pending bridge into a recommendation.
      for (let round = 0; round < 5 && !signal.aborted; round++) {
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
          if (entry.originalOptions) await this.completeReviewOptions(stops, base, entry.window, entry.review, entry.provider,
            entry.section, candidates, { ...options, restrictedRoadNogos: [...disputed.values()].map((r) => r.nogo) }, zones, signal)
          if (entry.bypassedPortions?.length && !triedMatchedProfile) {
            triedMatchedProfile = true
            const other = await this.routeWithChunking(stops, mode === 'cycle-main' ? 'cycle-frontage' : 'cycle-main', signal, false, options, zones)
            candidates.push({ route: other, crossing: entry.window.crossing,
              meta: { id: entry.section + '-matched-approach', section: entry.section, source: 'brouter' } })
          }
        }
        if ((!baselineSafe || blocked(base).length) && disputed.size && triedNogos !== disputed.size) {
          triedNogos = disputed.size
          const optionsWithNogos = { ...options, restrictedRoadNogos: [...disputed.values()].map((r) => r.nogo) }
          // North/south endpoints remain the original graph positions. A longer land or ferry
          // crossing is valid if it serves every mandated stop and passes the same full audit.
          const detour = await this.routeWithChunking(stops, mode, signal, false, optionsWithNogos, zones)
          const issue = reviews.find((entry) => entry.window.crossing && usesReviewedCrossing(entry.window.crossing, base.coordinates))
          candidates.push({ route: detour, crossing: issue?.window.crossing,
            meta: { id: (issue?.section ?? 0) + '-verified', section: issue?.section ?? 0, source: 'brouter', bypass: true } })
          const otherMode = mode === 'cycle-main' ? 'cycle-frontage' : 'cycle-main'
          // Both profiles must receive the accumulated exclusions. The unmodified
          // frontage route may itself cross a second carriageway already rejected.
          const other = await this.routeWithChunking(stops, otherMode, signal, false, optionsWithNogos, zones)
          candidates.push({ route: other, crossing: issue?.window.crossing,
            meta: { id: (issue?.section ?? 0) + '-frontage', section: issue?.section ?? 0, source: 'brouter' } })
          if (!this.isNavigationCandidate(other) || blocked(other).length) {
            // An exclusion may sit on a separately mapped cycleway on the same deck.
            const separate = await this.routeWithChunking(stops, otherMode, signal, false, options, zones)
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
              const provider: RouteReviewOption[] = [], choices: RouteReviewOption[] = []
              const amapCheck = await verifyAmapCycling(window, mode, choices, options.amapReviewKey || process.env.AMAP_WEB_SERVICE_KEY, signal, provider)
              if (provider.some((p) => p.hasFerry)) {
                checked = { window, section: reviews.length, provider, originalOptions: false, review: {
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
    }
    let safe = safeCandidates.filter((c) => !blocked(c.route).length && competitive(c.route))
    let selected = base
    if (!baselineSafe || blocked(base).length || (unknownBoarding(base) && safe.some((c) => !unknownBoarding(c.route)))) {
      const best = [...safe].sort((a, b) => unknownBoarding(a.route) - unknownBoarding(b.route) || a.route.distanceM - b.route.distanceM)[0]
      if (best) {
        selected = { ...best.route, warning: [best.route.warning, '已避开未获确认的骑行通道'].filter(Boolean).join('。') }
      } else if (this.isResolvedRoute(base)) {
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
    if (reviews.length) {
      const alternatives: RouteAlternative[] = []
      if (this.isNavigationCandidate(selected)) for (const c of safe) {
        if (c.route.coordinates !== selected.coordinates) addRouteAlternative(alternatives, selected, c.route, c.meta, c.crossing)
      }
      const [first, ...other] = reviews.map((r) => r.review)
      selected = { ...selected, review: { ...first, otherSections: other.length ? other : undefined, alternatives } }
    }
    return selected
  }

  private structureReviewWindows(
    original: RouteSpanResult, waypoints: [number, number][], privacyZones: PrivacyZone[] | undefined,
    risks: Pick<RouteRiskSegment, 'label' | 'coordinates' | 'kind'>[], reason: 'structure' | 'carriageway'
  ): ReviewWindow[] {
    if (!risks.length || !this.isResolvedRoute(original)) return []
    const anchors = matchRouteWaypoints(original.coordinates, waypoints)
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
    options: RouteComputeOptions,
    privacyZones: PrivacyZone[] | undefined,
    signal: AbortSignal, providerPaths: RouteReviewOption[], localChoices: boolean, bypassedPortions: Coord[][]
  ): Promise<RouteReview | undefined> {
    const points = reviewEndpoints(window.coordinates)
    if (points.some((point) => isPrivateWaypoint(point, privacyZones))) return
    const amapUrl = amapCyclingReviewUrl(points)
    if (!amapUrl) return

    const { nationalRoad, crossingPoint } = window
    const bypassRadiusM = 70
    const passesCrossing = (coordinates: Coord[]) => crossingPoint && coordinates.slice(1).some((b, i) => {
      const a = coordinates[i]
      return pointToSegmentMeters(...crossingPoint, a[0], a[1], b[0], b[1]) <= bypassRadiusM
    })
    const makeOption = (id: RouteReviewOption['id'], mode: RouteReviewOption['mode'], coordinates: Coord[], candidate?: RouteSpanResult): RouteReviewOption => ({
      id, mode, coordinates,
      distanceM: Math.round(computeGeodesicLengthMeters(coordinates)),
      ascentM: coordinates.every((coord) => Number.isFinite(coord[2])) ? computeElevationStats(coordinates).ascentM : undefined,
      roadRef: nationalRoad && followedNationalRoad(coordinates, new Map([[nationalRoad.ref, nationalRoad.lines]]), nationalRoad.toleranceM,
        mainRoadStructureEnds(candidate?.auditRows)),
      hasFerry: candidate?.warning?.includes('路线含轮渡') || undefined,
      passesReviewCrossing: window.reason === 'carriageway' && passesCrossing(coordinates) || undefined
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

    const reviewSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)])
    const otherMode = mode === 'cycle-main' ? 'cycle-frontage' : 'cycle-main'
    const requests: { id: RouteReviewOption['id']; mode: RouteReviewOption['mode']; route: Promise<RouteSpanResult> }[] = localChoices ? [
      { id: 'alternate', mode, route: this.routeSingleSpan(points, mode, reviewSignal, false, options, privacyZones, false, 1) },
      { id: 'other-mode', mode: otherMode, route: this.routeSingleSpan(points, otherMode, reviewSignal, false, options, privacyZones) }
    ] : []
    if (localChoices && window.reason === 'carriageway' && crossingPoint) {
      const [lon, lat] = crossingPoint
      const bypass = { id: 'review-crossing', lon, lat, radiusM: bypassRadiusM }
      requests.push({ id: 'bypass', mode, route: this.routeSingleSpan(points, mode, reviewSignal, false,
        { ...options, nogos: [...(options.nogos ?? []), bypass] }, privacyZones) })
    }
    const candidates = await Promise.allSettled(requests.map((r) => r.route))
    for (const [i, result] of candidates.entries()) {
      if (result.status !== 'fulfilled' || !this.isNavigationCandidate(result.value)) continue
      const candidate = result.value
      const matches = matchRouteWaypoints(candidate.coordinates, points)
      if (!matches || matches.some((match) => match.distanceM > 80)) continue
      const { id, mode: choiceMode } = requests[i]
      if (id === 'bypass' && passesCrossing(candidate.coordinates)) continue
      add(makeOption(id, choiceMode, candidate.coordinates, candidate))
    }
    if (signal.aborted) return
    const amapCheck: RouteReview['amapCheck'] = this.offlineOnly
      ? { status: 'unavailable', detail: '纯离线模式未请求高德' }
      : await verifyAmapCycling(window, mode, choices, options.amapReviewKey || process.env.AMAP_WEB_SERVICE_KEY, signal, providerPaths, bypassedPortions)
    return { reason: window.reason, label: window.label, amapUrl, options: choices, amapCheck }
  }

  private async completeReviewOptions(
    stops: [number, number][], baseline: RouteSpanResult, window: ReviewWindow, review: RouteReview,
    providerPaths: RouteReviewOption[], section: number, candidates: ReviewCandidate[], options: RouteSearchOptions, privacyZones: PrivacyZone[] | undefined,
    signal: AbortSignal
  ): Promise<void> {
    const span = window.waypointSpan
    if (span === undefined || span + 1 >= stops.length || signal.aborted) return
    const originalStops = matchRouteWaypoints(baseline.coordinates, stops)
    if (!originalStops) return
    const original = waypointSpan(baseline.coordinates, originalStops, span)
    const anchorCorridor = anchorReviewCorridor(original, window.coordinates)
    const budget = AbortSignal.any([signal, AbortSignal.timeout(14000)])
    const localPaths = review.options.filter((choice) => ['alternate', 'other-mode', 'bypass'].includes(choice.id))
    const optionsToRoute = [...providerPaths.filter((choice) => !choice.hasFerry), ...localPaths].filter((choice) => !choice.requiresWalking)
    const inFlight = new Map<string, Promise<RouteSpanResult>>()
    // One full road-graph path per recommendation. The local provider line is evidence,
    // never a drawable connector or a substitution for the distance between the stops.
    const completed = await Promise.allSettled(optionsToRoute.map(async (choice) => {
      const provider = choice.id.startsWith('amap-')
      if (provider && conflictsWithRouteLimits(choice.coordinates, options.nogos ?? [], privacyZones)) return
      const corridor = anchorCorridor(choice.coordinates)
      const via = corridorGuides(corridor.coordinates, original, provider ? 12 : 5)
      if (!via.length) return
      const guided = [...stops.slice(0, span + 1), ...via, ...stops.slice(span + 1)]
      const choiceMode = provider ? localPaths.find((p) => p.amapMatched && matchesCyclingPath(p.coordinates, choice.coordinates))?.mode ?? choice.mode : choice.mode
      const key = JSON.stringify([choiceMode, guided.map(([x, y]) => [x.toFixed(6), y.toFixed(6)])])
      let request = inFlight.get(key)
      if (!request) {
        // Keep approach direction across all artificial guides, also for the frontage profile.
        request = this.routeSingleSpan(guided, choiceMode, budget, false, options, privacyZones)
        inFlight.set(key, request)
      }
      const route = await request
      if (!this.isNavigationCandidate(route) || (choice.hasFerry && !route.parts?.some((p) => p.ferry))) return
      const viaOriginalM = baseline.distanceM + corridor.extraM
      if (!window.crossing && route.distanceM > viaOriginalM + Math.max(150, viaOriginalM * 0.02)) return
      const anchors = matchRouteWaypoints(route.coordinates, stops)
      if (!anchors || anchors.some((m) => m.distanceM >= 2)) return
      const road = waypointSpan(route.coordinates, anchors, span)
      if (!followsCorridor(corridor.coordinates, road, via, provider)) return
      const bypass = window.crossing && avoidsCyclingCrossing(window.crossing, road)
      if ((choice.id === 'bypass' || (provider && review.amapCheck?.status === 'detour')) && window.crossing && !bypass) return
      if (provider && choice.passesReviewCrossing && window.crossing) {
        const crossing = sharedReviewSection(road, reviewEndpoints(window.crossing))
        if (!crossing || !matchesCyclingPath(window.crossing, crossing)) return
      }
      const local = sharedReviewSection(road, reviewEndpoints(choice.coordinates))
      const national = window.nationalRoad
      const roadRef = national && local && followedNationalRoad(local, new Map([[national.ref, national.lines]]),
        national.toleranceM, mainRoadStructureEnds(route.auditRows))
      return { route, choice, provider, roadRef, bypass }
    }))
    for (const entry of completed) {
      if (entry.status !== 'fulfilled' || !entry.value) continue
      const { route, choice, provider, roadRef, bypass } = entry.value
      candidates.push({ route, crossing: window.crossing, meta: {
        id: section + '-' + choice.id, section, source: provider ? 'amap' : 'brouter',
        bypass, roadRef
      } })
    }
  }


  private async resolveStructureAccess(
    waypoints: [number, number][],
    mode: RoutingMode,
    original: RouteSpanResult,
    options: RouteComputeOptions,
    privacyZones: PrivacyZone[] | null | undefined,
    signal: AbortSignal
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
      let usedFrontage = false
      if (!safe && mode === 'cycle-main' && !retrySignal.aborted) {
        const frontage = await this.routeWithChunking(waypoints, 'cycle-frontage', retrySignal, false, options, privacyZones)
        const checked = frontage.risks?.some((risk) => risk.access)
          ? await this.resolveStructureAccess(waypoints, 'cycle-frontage', frontage, options, privacyZones, retrySignal)
          : frontage
        if (this.isNavigationCandidate(checked)) {
          safe = checked
          usedFrontage = true
        }
      }
      if (safe) {
        const avoided = `已绕开${hazards.some((risk) => risk.access === 'prohibited') ? '禁骑' : '通行待核实的'}路段`
        const notices = new Set([...(safe.warning?.split('。') ?? []), avoided, usedFrontage ? '采用已核对的辅路方案' : undefined])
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
    options: RouteComputeOptions,
    privacyZones: PrivacyZone[] | undefined,
    signal: AbortSignal
  ): Promise<RouteSpanResult> {
    try {
      const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(3000)])
      const { roads, toleranceM } = await this.nationalRoads!.find(
        [...waypoints, ...shortest.coordinates], lookupSignal,
        (url, init) => this.runWithOnlineSlot(lookupSignal, () => fetchWithProxy(url, init))
      )
      const roadsBySpan = nationalRoadsBetweenWaypoints(waypoints, roads)
      const eligible = roadsBySpan.filter((roads) => roads.size > 0).length
      if (eligible === 0 || signal.aborted) return shortest

      const evaluate = (route: RouteSpanResult) => {
        if (!this.isNavigationCandidate(route)) return
        const anchors = matchRouteWaypoints(route.coordinates, waypoints)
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
      const candidateSignal = AbortSignal.any([signal, AbortSignal.timeout(6000)])
      const routeCandidate = (points: [number, number][], alternative = 0) =>
        this.routeSingleSpan(points, 'cycle-main', candidateSignal, false, options, privacyZones, false, alternative)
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
      if (baseline.followedSpans < eligible) {
        const guided: [number, number][] = [waypoints[0]]
        for (const [i, roads] of roadsBySpan.entries()) {
          if (roads.size > 0 && !baseline.refs[i]) {
            const span = shortest.coordinates.slice(baseline.anchors[i].index, baseline.anchors[i + 1].index + 1)
            guided.push(...nationalRoadGuides(
              [waypoints[i], waypoints[i + 1]], [...roads.values()].flat(), span, toleranceM, baseline.structureEnds
            ))
          }
          guided.push(waypoints[i + 1])
        }
        candidates.push(routeCandidate(waypoints, 1))
        if (guided.length > waypoints.length) candidates.push(routeCandidate(guided))
      }
      for (const result of await Promise.allSettled(candidates)) {
        if (result.status !== 'fulfilled' || !result.value) continue
        const candidate = evaluate(result.value)
        if (!candidate || baseline.refs.some((ref, i) => ref && !candidate.refs[i])) continue
        if (candidate.followedSpans > best.followedSpans ||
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
      return { ...best.route, parts, reviewWindows }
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
    if (waypoints.length > 3 && mode === 'cycle-main' && !isPreview &&
        !waypoints.slice(1, -1).some((point) => isPrivateWaypoint(point, privacyZones))) {
      // Let BRouter resolve the whole waypoint chain before trying smaller overlapping chunks.
      const whole = await this.routeSingleSpan(waypoints, mode, signal, false, options, privacyZones, false, alternativeIdx)
      if (whole.aborted || this.isResolvedRoute(whole)) return whole
    }

    const coordinates: Coord[] = []
    const parts: RoutePart[] = []
    const auditRows: (StructureAuditRow | null)[] = []
    const warnings = new Set<string>()
    let hasRoutedSpan = false
    let hasFailedSpan = false
    let auditIncomplete = false
    let accessDataMissing = false
    let privacySanitized = false
    let source: RouteSource = 'local-brouter'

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
      if (result.source === 'direct') hasFailedSpan = true
      else hasRoutedSpan = true
      if (result.source === 'online-brouter') source = 'online-brouter'
      auditIncomplete ||= Boolean(result.auditIncomplete)
      accessDataMissing ||= Boolean(result.accessDataMissing)
      privacySanitized ||= Boolean(result.privacySanitized)
      if (result.warning) warnings.add(result.warning)

      const previous = coordinates[coordinates.length - 1]
      const first = result.coordinates[0]
      const joined = Boolean(previous && first &&
        fastHaversineMeters(previous[0], previous[1], first[0], first[1]) <= 1)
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
    const elevation = computeElevationStats(coordinates)
    const accessRisks = auditStructureAccess(auditRows, coordinates)
    const audit = isPreview ? undefined : auditMappedRoute(auditRows, coordinates, accessRisks)
    return {
      coordinates,
      distanceM: Math.round(computeGeodesicLengthMeters(coordinates)),
      ascentM: elevation.ascentM,
      descentM: elevation.descentM,
      source: hasRoutedSpan ? source : 'direct',
      warning: [...warnings].join('。') || undefined,
      needsManualVerify: audit?.needsManualVerify,
      privacySanitized: privacySanitized || undefined,
      auditIncomplete: auditIncomplete || undefined,
      parts,
      risks: audit?.risks ?? accessRisks,
      auditRows,
      accessDataMissing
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

    const profileMode = mode === 'cycle-main' ? 'cycle-main' : 'cycle-frontage'
    const climbPref = profileMode === 'cycle-main' ? 'balanced' : (options?.climbPreference ?? 'balanced')
    const nativeProfile = profileMode === 'cycle-frontage' ? 'trekking' : undefined
    const [first, last] = [waypoints[0], waypoints[waypoints.length - 1]]
    const spanM = fastHaversineMeters(first[0], first[1], last[0], last[1])
    const onlineTimeoutMs = isPreview ? 4200 : spanM > 100000 ? 24000 : 14000
    const makeSignal = (ms: number) => {
      const timeout = AbortSignal.timeout(ms)
      return externalSignal ? AbortSignal.any([externalSignal, timeout]) : timeout
    }
    const queryUrl = (
      base: string, points: [number, number][], profile: string,
      nogos?: NogoPoint[], restrictedRoadNogos?: NogoPoint[]
    ): string => {
      const lonlats = points.map(([lon, lat]) => `${lon.toFixed(6)},${lat.toFixed(6)}`).join('|')
      const avoid = [
        formatNogosParam(points, [...officialStructureNogos, ...(restrictedRoadNogos ?? [])], 1),
        formatNogosParam(points, nogos)
      ].filter(Boolean).join('|')
      return `${base}?lonlats=${lonlats}${avoid ? `&nogos=${avoid}` : ''}&profile=${profile}&alternativeidx=${alternativeIdx}&format=geojson`
    }
    const finish = (
      json: GeoJSON.FeatureCollection,
      coords: Coord[],
      source: Exclude<RouteSource, 'direct'>,
      profile: string,
      baseWarning?: string,
      sanitized?: SanitizedOnlineWaypoints
    ): RouteSpanResult => {
      const coordinates = [...coords]
      const baseParts: RoutePart[] = [{ startIndex: 0, endIndex: coords.length - 1, source, profile, warning: baseWarning }]
      addPrivacyConnections(coordinates, baseParts, sanitized)
      const elevation = computeElevationStats(coordinates)
      const { rows, complete } = mapRouteRows(json, coords)
      const parts = markFerryParts(coordinates, baseParts, rows)
      if (!parts) {
        const deniedSailing = complete && rows.every((row) => row && /(?:^|\s)route=ferry(?:\s|$)/.test(row.tags))
        return { ...directResult(coordinates, '轮渡未允许普通自行车登船，仅保存草稿'), deniedSailing }
      }
      const accessDataMissing = !complete
      const accessRisks = deferAudit ? [] : auditStructureAccess(rows, coords)
      const audit = isPreview || deferAudit ? undefined : auditMappedRoute(rows, coordinates, accessRisks)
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
        warning: [...warnings].join('。') || undefined,
        needsManualVerify: audit?.needsManualVerify,
        privacySanitized: Boolean(sanitized?.redactedCount) || undefined,
        auditIncomplete: (!isPreview && (!complete || coords.some((coord) => !Number.isFinite(coord[2])))) || undefined,
        parts,
        risks: audit?.risks ?? accessRisks,
        auditRows: rows,
        accessDataMissing
      }
    }

    let localWarning: string | undefined
    if (this.localRunning) {
      try {
        const localProfile = this.getLocalProfileName(profileMode, climbPref)
        const url = queryUrl(`http://${LOCAL_HOST}:${LOCAL_PORT}/brouter`, waypoints, localProfile, options?.nogos, options?.restrictedRoadNogos)
        const response = await fetchWithProxy(url, { signal: makeSignal(isPreview ? 2500 : 12000) })
        if (response.ok) {
          const json = (await response.json()) as GeoJSON.FeatureCollection
          const coords = extractLineCoords(json)
          if (matchRouteWaypoints(coords, waypoints)) {
            return finish(json, coords, 'local-brouter', localProfile)
          }
          localWarning = '本地路线未覆盖全部途经点，已尝试在线算路'
        } else {
          const missing = (await response.text()).match(/\b[EW]\d+_[NS]\d+\.rd5\b/i)
          localWarning = missing
            ? `本地缺少 ${missing[0]}，已尝试在线算路`
            : '本地引擎未能完成算路，已尝试在线算路'
        }
      } catch {
        if (externalSignal?.aborted) return aborted()
        localWarning = '本地引擎未能完成算路，已尝试在线算路'
      }
    }

    if (this.offlineOnly) return directResult(waypoints, localWarning?.split('，')[0] || '请先启动离线算路服务')
    if (privacyZones === null) return directResult(waypoints, '无法读取隐私区配置，请重试或使用本地算路')
    const sanitized = sanitizeWaypointsForOnlineRouting(waypoints, privacyZones)
    if (sanitized.blocked) return directResult(waypoints, '隐私区内无可用的区外接入点，请使用本地算路')

    const privateNogos = new Set(options?.nogos?.filter(({ lon, lat }) => isPrivateWaypoint([lon, lat], privacyZones)))
    const onlineNogos = options?.nogos?.filter((nogo) => !privateNogos.has(nogo))
    const privateRoadNogos = new Set(options?.restrictedRoadNogos?.filter(({ lon, lat }) => isPrivateWaypoint([lon, lat], privacyZones)))
    const onlineRoadNogos = options?.restrictedRoadNogos?.filter((nogo) => !privateRoadNogos.has(nogo))
    const onlineBase = resolveOnlineBRouterUrl()
    const request = (profile: string, timeout: number) => this.runWithOnlineSlot(externalSignal, () =>
      fetchWithProxy(queryUrl(onlineBase, sanitized.sanitizedWaypoints, profile, onlineNogos, onlineRoadNogos), {
        signal: makeSignal(timeout)
      })
    )

    let lastError = ''
    let localNogoConflict = false
    let missedWaypoint = false
    const readOnline = async (response: Response, profile: string, fallbackWarning?: string) => {
      if (externalSignal?.aborted) return aborted()
      if (!response.ok) {
        lastError = (await response.text().catch(() => '')).trim().slice(0, 160)
        return
      }
      const json = (await response.json()) as GeoJSON.FeatureCollection
      const coords = extractLineCoords(json)
      if (coords.length < 2) return
      if (!matchRouteWaypoints(coords, sanitized.sanitizedWaypoints)) {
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
      const warning = [localWarning, fallbackWarning].filter(Boolean).join('。') || undefined
      return finish(json, coords, 'online-brouter', profile, warning, sanitized)
    }

    const cacheKey = `${profileMode}:${climbPref}`
    if (isPreview) {
      try {
        const profile = this.onlineProfileCache.get(cacheKey) ?? nativeProfile
        if (!profile) return directResult(waypoints)
        return await readOnline(await request(profile, onlineTimeoutMs), profile) ?? directResult(waypoints)
      } catch {
        return externalSignal?.aborted ? aborted() : directResult(waypoints)
      }
    }

    const unavailable = () => {
      const message = '主路距离策略暂不可用，请重试或启用离线算路（已退回直连草线）'
      return directResult(waypoints, localWarning ? `${localWarning}。${message}` : message)
    }
    let profile = await this.ensureOnlineCustomProfile(profileMode, climbPref)
    if (externalSignal?.aborted) return aborted()
    if (!profile) return unavailable()
    try {
      let response = await request(profile, onlineTimeoutMs)
      if (!response.ok && profile !== nativeProfile) {
        const detail = await response.clone().text().catch(() => '')
        if (response.status === 404 || /profile.*not found|invalid profile/i.test(detail)) {
          this.onlineProfileCache.delete(cacheKey)
          profile = await this.ensureOnlineCustomProfile(profileMode, climbPref)
          if (!profile) return unavailable()
          response = await request(profile, onlineTimeoutMs)
        }
      }
      const warning = profile === nativeProfile ? '自定义算路策略不可用，已使用服务器内置规则' : undefined
      const result = await readOnline(response, profile, warning)
      if (result) return result
    } catch (error) {
      if (externalSignal?.aborted) return aborted()
      lastError = `${(error as Error).name} ${(error as Error).message}`
    }

    if (nativeProfile && profile !== nativeProfile && (spanM > 80000 || /watchdog|timeout|aborted/i.test(lastError))) {
      try {
        const result = await readOnline(
          await request(nativeProfile, 22000), nativeProfile,
          '自定义策略未能完成算路，已切换服务器内置规则'
        )
        if (result) return result
      } catch (error) {
        if (externalSignal?.aborted) return aborted()
        lastError = `${(error as Error).name} ${(error as Error).message}`
      }
    }

    let warning = '当前区域暂无算路数据，已退回直连草线'
    if (localNogoConflict) {
      warning = '在线路线穿过隐私区内的避让点，请使用本地算路或调整途经点'
    } else if (missedWaypoint) {
      warning = '算路结果未覆盖全部途经点，请调整点位或重算（已退回直连草线）'
    } else if (/watchdog|timeout/i.test(lastError)) {
      warning = '在线算路熔断或超时，请补充中间途经点或启用离线引擎（已退回直连草线）'
    } else if (/not mapped|island|no route|disconnected/i.test(lastError)) {
      warning = '点位附近暂无连通道路，请调整至附近路网（已退回直连草线）'
    }
    return directResult(waypoints, localWarning ? `${localWarning}。${warning}` : warning)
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
