import { lineIntersect, lineString } from '@turf/turf'
import { version as appVersion } from '../../../package.json'
import { computeDistanceAlongRouteMeters, computeElevationStats, computeGeodesicLengthMeters, fastHaversineMeters, interpolateRouteCoordinate, unknownGradeEdges } from '../../shared/geo'
import { alignment, usesReviewedCrossing } from '../../shared/route-alignment'
import type { ClimbPreference, Coord, CyclingMode, RoutePart, RouteResult, RouteReviewOption, RouteRiskSegment } from '../../shared/types'
import { clipByDistance, distanceSamples, reviewEndpoints, sharedReviewSection } from './local-route-review'
import { fetchWithProxy, untilCancelled } from './net-fetch'
import { auditStructureAccess, carriagewayReviewCrossings, isTrueContraflowTags, parseTags, taggedAccess, type StructureAuditRow } from './structure-access'

type Point = [number, number]
type Road = RouteResult & { auditRows?: (StructureAuditRow | null)[]; accessDataMissing?: boolean }
type ProviderRoad = RouteResult & { parts: RoutePart[] }
type Solve = (points: Point[]) => Promise<Road>
const xy = ([x, y]: Coord): Point => [x, y]
const gap = (a: Coord, b: Coord) => fastHaversineMeters(a[0], a[1], b[0], b[1])
const length = computeGeodesicLengthMeters
const measures = new WeakMap<Coord[], number[]>()
function cumulative(line: Coord[]) {
  let values = measures.get(line)
  if (!values) {
    values = [0]
    for (let i = 1; i < line.length; i++) values.push(values[i - 1] + gap(line[i - 1], line[i]))
    measures.set(line, values)
  }
  return values
}
function projection(line: Coord[], p: Coord) {
  const hit = computeDistanceAlongRouteMeters([{ coordinates: line }], ...xy(p))
  // The public cursor reading rounds to whole metres. A geometry cut needs
  // the exact fractional edge distance or it can land past a real intersection.
  const i = hit.segmentEndIndex, m = cumulative(line)
  return { ...hit, distanceM: i ? m[i - 1] + (m[i] - m[i - 1]) * hit.fraction : 0 }
}
function at(line: Coord[], metres: number): Coord {
  const m = cumulative(line)
  if (metres <= 0) return line[0]
  if (metres >= m.at(-1)!) return line.at(-1)!
  let lo = 0, hi = m.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (m[mid] < metres) lo = mid
    else hi = mid
  }
  return interpolateRouteCoordinate(line[lo], line[hi], (metres - m[lo]) / (m[hi] - m[lo]))
}

export function providerRoadGeometry(choice: RouteReviewOption, allowVerifiedFerry = false): ProviderRoad | undefined {
  const parts = choice.parts, line = choice.coordinates
  if ((!allowVerifiedFerry && choice.hasFerry) || line.length < 2 || !parts?.length ||
      parts[0].startIndex !== 0 || parts.at(-1)!.endIndex !== line.length - 1 ||
      parts.some((p, i) => p.source !== 'amap-cycling' || p.warning || p.endIndex <= p.startIndex ||
        (p.ferry && (!allowVerifiedFerry || p.ferry.bicycle === 'unknown')) ||
        (i > 0 && parts[i - 1].endIndex !== p.startIndex))) return
  if (choice.requiresWalking && (!allowVerifiedFerry || !parts.some((part) => part.ferry?.bicycle === 'dismount'))) return
  return { source: 'amap-cycling', coordinates: line, parts, distanceM: choice.distanceM,
    ascentM: 0, descentM: 0, auditIncomplete: true }
}

/** The bicycle endpoint accepts two stops per request. A chain may only join
 * candidates that share a road position at each ordered intermediate stop. */
export function joinProviderRoadSpans(spans: ProviderRoad[][]): ProviderRoad | undefined {
  interface Chain { road: ProviderRoad; distanceM: number; previous?: Chain }
  let candidates: Chain[] = []
  for (const [i, roads] of spans.entries()) {
    const next: Chain[] = []
    for (const road of roads) {
      const previous = candidates.find((entry) => gap(entry.road.coordinates.at(-1)!, road.coordinates[0]) <= 1)
      if (i === 0 || previous) next.push({ road, distanceM: road.distanceM + (previous?.distanceM ?? 0), previous })
    }
    if (!next.length) return
    candidates = next.sort((a, b) => a.distanceM - b.distanceM)
  }
  const ordered: ProviderRoad[] = []
  for (let node: Chain | undefined = candidates[0]; node; node = node.previous) ordered.push(node.road)
  if (!ordered.length) return
  if (ordered.length === 1) return ordered[0]
  const coordinates: Coord[] = [], parts: RoutePart[] = []
  for (const road of ordered.reverse()) {
    const offset = Math.max(0, coordinates.length - 1)
    coordinates.push(...(coordinates.length ? road.coordinates.slice(1) : road.coordinates))
    parts.push(...road.parts.map((part) => ({ ...part, startIndex: part.startIndex + offset, endIndex: part.endIndex + offset })))
  }
  return { source: 'amap-cycling', coordinates, parts, distanceM: Math.round(length(coordinates)),
    ascentM: 0, descentM: 0, auditIncomplete: true }
}

const rideable = (row: StructureAuditRow) => !taggedAccess(parseTags(row.tags)) && !isTrueContraflowTags(row.tags)
function usableRoad(road: Road): boolean {
  return !road.aborted && !road.accessDataMissing && road.source !== 'direct' && !!road.parts?.length &&
    !road.parts.some((p) => p.source === 'direct' || p.ferry) && !road.risks?.some((risk) => risk.access) &&
    !!road.auditRows?.length && road.auditRows.every((r) => r && rideable(r))
}

/** An ordinary-bicycle response identifies its route, not the level of every
 * closely parallel carriageway. Reuse an explicitly permitted, covered graph
 * lane when available. A signed path clearly elsewhere has no conflict here. */
export function unresolvedCarriageway(crossing: Coord[], route: Coord[], knownRoads: Road[], providerBypassed: boolean,
  localRides: RouteReviewOption[] = []): boolean {
  const position = alignment(crossing, route, 10, 2)
  if (position === 'away' || (position === 'matches' && !providerBypassed)) return false
  const nearby = sharedReviewSection(route, reviewEndpoints(crossing))
  if (!nearby) return true
  // Independent local and whole-waypoint ordinary-bicycle requests can follow
  // a parallel bridge or ramp, even where OSM lacks an explicit bicycle tag.
  // Match the signed roads to each other across both approaches in both
  // directions of comparison, not just at their closest point to the old deck.
  const from = projection(route, nearby[0]).distanceM, to = projection(route, nearby.at(-1)!).distanceM
  const frontage = clipByDistance(route, Math.max(0, from - 100), Math.min(length(route), to + 100))
  for (const choice of localRides) {
    if (choice.coordinates === route || choice.requiresWalking || choice.hasFerry ||
        !choice.parts?.every((part) => part.source === 'amap-cycling' && !part.ferry && !part.warning)) continue
    const local = sharedReviewSection(choice.coordinates, reviewEndpoints(frontage))
    if (local && alignment(frontage, local, 6, 20) === 'matches' && alignment(local, frontage, 6, 20) === 'matches' &&
        Math.abs(length(local) - length(frontage)) <= Math.max(8, length(frontage) * 0.04)) return false
  }
  for (const road of knownRoads) {
    let run: Coord[] = []
    for (const row of [...(road.auditRows ?? []), null]) {
      const tags = row && parseTags(row.tags)
      const positive = row && tags && rideable(row) && (tags.get('highway') === 'cycleway' ||
        /^(yes|designated|permissive|official)$/.test(tags.get('bicycle') ?? ''))
      if (run.length && (!positive || gap(run.at(-1)!, row!.slice[0]) > 0.2)) {
        if (usesReviewedCrossing(nearby, run, 6)) return false
        run = []
      }
      if (positive) run.push(...(run.length ? row.slice.slice(1) : row.slice))
    }
  }
  return true
}

/** A nearby graph route is evidence only for the same ordered street, including
 * both approaches to the actual overlap. A parallel expressway or a shortcut
 * between the sample points cannot validate the provider's carriageway. */
export async function verifyProviderRoadCrossings(road: Road, solve: Solve, signal: AbortSignal): Promise<boolean> {
  const risks: RouteRiskSegment[] = []
  for (const part of road.parts ?? []) {
    const coordinates = road.coordinates.slice(part.startIndex, part.endIndex + 1)
    risks.push(...auditStructureAccess([], coordinates))
  }
  const checked: Coord[][] = []
  for (const risk of risks) {
    if (checked.some((line) => usesReviewedCrossing(risk.coordinates, line, 5))) continue
    if (risk.access === 'prohibited' || risk.distanceM > 180 || checked.length >= 3 || signal.aborted) return false
    const line = road.coordinates
    const a = projection(line, risk.coordinates[0]).distanceM, b = projection(line, risk.coordinates.at(-1)!).distanceM
    if (b <= a || b - a > 200) return false
    const lo = Math.max(0, a - 100), hi = Math.min(length(line), b + 100)
    if (a - lo < 30 || hi - b < 30) return false
    const connected = await solve([lo, a, b, hi].map((d) => xy(at(line, d))))
    if (!usableRoad(connected)) return false
    const middle = clipByDistance(line, Math.max(lo, a - 15), Math.min(hi, b + 15))
    const samples = distanceSamples(middle, Math.max(10, Math.ceil(length(middle) / 5)))
    let last = -Infinity
    for (const point of samples) {
      const p = projection(connected.coordinates, point)
      if (gap(point, [p.snappedLon, p.snappedLat]) > 6 || p.distanceM < last - 1) return false
      last = p.distanceM
    }
    checked.push(middle)
  }
  return !signal.aborted
}

type Section = { coordinates: Coord[]; parts: RoutePart[] }
function fragment(road: Road, fromM: number, toM: number): Section {
  const line = road.coordinates, coordinates: Coord[] = [], parts: RoutePart[] = []
  const distances = cumulative(line)
  for (const part of road.parts ?? []) {
    const from = Math.max(fromM, distances[part.startIndex]), to = Math.min(toM, distances[part.endIndex])
    if (to <= from + 0.01) continue
    const piece = clipByDistance(line.slice(part.startIndex, part.endIndex + 1), from - distances[part.startIndex], to - distances[part.startIndex])
    if (piece.length < 2) continue
    const startIndex = Math.max(0, coordinates.length - 1)
    coordinates.push(...(coordinates.length ? piece.slice(1) : piece))
    parts.push({ ...part, startIndex, endIndex: coordinates.length - 1 })
  }
  return { coordinates, parts }
}

/** The local comparison was requested on the original route. When both signed
 * endpoints land on it, the full comparison can reuse its prefix and suffix
 * without another provider request. Point coincidence alone is preview evidence. */
export function attachProviderRoadPreview(raw: Road, base: Road): RouteResult | undefined {
  if (!base.parts?.length || base.parts.some((p) => p.source === 'direct') || raw.coordinates.length < 2) return
  const line = base.coordinates, first = raw.coordinates[0], last = raw.coordinates.at(-1)!
  const a = projection(line, first), b = projection(line, last)
  if (b.distanceM <= a.distanceM || gap(first, [a.snappedLon, a.snappedLat]) > 1.5 ||
      gap(last, [b.snappedLon, b.snappedLat]) > 1.5) return
  const sections = [fragment(base, 0, a.distanceM), { coordinates: raw.coordinates, parts: raw.parts! },
    fragment(base, b.distanceM, length(line))]
  const coordinates: Coord[] = [], parts: RoutePart[] = []
  for (const piece of sections) {
    if (!piece.parts.length) continue
    const offset = Math.max(0, coordinates.length - 1)
    if (coordinates.length && gap(coordinates.at(-1)!, piece.coordinates[0]) > 1.6) return
    coordinates.push(...(coordinates.length ? piece.coordinates.slice(1) : piece.coordinates))
    parts.push(...piece.parts.map((p) => ({ ...p, startIndex: p.startIndex + offset, endIndex: p.endIndex + offset })))
  }
  return { ...raw, coordinates, parts, distanceM: Math.round(length(coordinates)), needsManualVerify: true }
}

/** Join at a genuine shared point with a co-directed run nearby. Mere
 * intersection in the horizontal plane proves nothing about a flyover. */
function sharedJoin(provider: Coord[], graph: Coord[], end: boolean) {
  const pLen = length(provider), gLen = length(graph), extent = Math.min(1000, pLen * 0.45)
  const pLine = clipByDistance(provider, end ? pLen - extent : 0, end ? pLen : extent)
  const gLine = clipByDistance(graph, end ? 0 : Math.max(0, gLen - 5500), end ? Math.min(5500, gLen) : gLen)
  if (gLine.length < 2 || pLine.length < 2) return
  const points = lineIntersect(lineString(pLine), lineString(gLine)).features.map((f) => f.geometry.coordinates as Point)
  points.push(xy(end ? gLine[0] : gLine.at(-1)!))
  for (const p of pLine) {
    const near = projection(gLine, p)
    if (gap(p, [near.snappedLon, near.snappedLat]) <= 1.5) points.push(xy(p))
  }
  let best: { onProvider: number; onGraph: number; cost: number } | undefined
  for (const point of points) {
    const p = projection(provider, point), g = projection(graph, point)
    if (gap([p.snappedLon, p.snappedLat], [g.snappedLon, g.snappedLat]) > 1.5) continue
    const shared = [-1, 1].some((sign) => [12, 25].every((d) => {
      const a = p.distanceM + sign * d, b = g.distanceM + sign * d
      return a >= 0 && a <= pLen && b >= 0 && b <= gLen && gap(at(provider, a), at(graph, b)) <= 6
    }))
    if (!shared) continue
    const cost = end ? p.distanceM + gLen - g.distanceM : g.distanceM - p.distanceM
    if (!best || cost < best.cost) best = { onProvider: p.distanceM, onGraph: g.distanceM, cost }
  }
  return best
}

/** These are the two user-order endpoint groups. A hidden via stays on its
 * original side of the provider span and must also be visited by the joined route. */
export async function connectProviderRoad(road: Road, stops: Point[], span: number, solve: Solve,
  signal: AbortSignal, original?: Road): Promise<RouteResult | undefined> {
  const line = road.coordinates, total = length(line)
  if (span < 0 || span + 1 >= stops.length || !total) return
  const connect = async (end: boolean) => {
    const group = end ? stops.slice(span + 1) : stops.slice(0, span + 1)
    const stop = end ? group[0] : group.at(-1)!
    if (group.length === 1 && gap(stop, end ? line.at(-1)! : line[0]) <= 1.5) {
      return { m: end ? total : 0, piece: { coordinates: [stop as Coord], parts: [] as RoutePart[] } }
    }
    if (original?.auditRows?.length && original.source !== 'direct' && !original.accessDataMissing) {
      const join = sharedJoin(line, original.coordinates, end)
      if (join) {
        const from = end ? join.onGraph : 0, to = end ? length(original.coordinates) : join.onGraph
        const piece = fragment(original, from, to)
        // Only the retained approach is relevant. Checks on the discarded
        // middle of the original route cannot invalidate or approve this join.
        const index = new Map(original.coordinates.map((p, i) => [p, i]))
        const m = cumulative(original.coordinates)
        const rows = original.auditRows.flatMap((r) => {
          if (!r) return []
          const first = index.get(r.slice[0]), last = index.get(r.slice.at(-1)!)
          if (first === undefined || last === undefined || last <= first) return []
          const a = Math.max(from, m[first]), b = Math.min(to, m[last])
          if (b - a < 0.01) return []
          return [{ ...r, distM: b - a, slice: clipByDistance(r.slice, a - m[first], b - m[first]) }]
        })
        const covered = rows.reduce((sum, r) => sum + r.distM, 0)
        if (piece.parts.length && !piece.parts.some((part) => part.ferry || part.source === 'direct') &&
            Math.abs(covered - (to - from)) < 1 && rows.every(rideable) &&
            !auditStructureAccess(rows, piece.coordinates).length && !carriagewayReviewCrossings(rows, true).length) {
          return { m: join.onProvider, piece }
        }
      }
    }
    const inset = Math.min(600, total * 0.20), target = xy(at(line, end ? total - inset : inset))
    const route = await solve(end ? [target, ...group] : [...group, target])
    if (!usableRoad(route) || signal.aborted || gap(end ? route.coordinates.at(-1)! : route.coordinates[0],
        end ? group.at(-1)! : group[0]) > 2) return
    const join = sharedJoin(line, route.coordinates, end)
    if (!join) return
    return { m: join.onProvider, piece: fragment(route, end ? join.onGraph : 0, end ? length(route.coordinates) : join.onGraph),
      risks: route.risks }
  }
  const [start, end] = await Promise.all([connect(false), connect(true)])
  if (signal.aborted || !start || !end || end.m <= start.m) return
  const coordinates: Coord[] = [], parts: RoutePart[] = []
  for (const piece of [start.piece, fragment(road, start.m, end.m), end.piece]) {
    if (!piece.coordinates.length) return
    const offset = Math.max(0, coordinates.length - 1)
    if (coordinates.length && gap(coordinates.at(-1)!, piece.coordinates[0]) > 1.6) return
    coordinates.push(...(coordinates.length ? piece.coordinates.slice(1) : piece.coordinates))
    parts.push(...piece.parts.map((p) => ({ ...p, startIndex: p.startIndex + offset, endIndex: p.endIndex + offset })))
  }
  if (!parts.length || gap(coordinates[0], stops[0]) > 2 || gap(coordinates.at(-1)!, stops.at(-1)!) > 2) return
  coordinates[0] = stops[0]; coordinates[coordinates.length - 1] = stops.at(-1)!
  let ascentM = 0, descentM = 0
  for (const piece of [start.piece, end.piece]) {
    const elevation = computeElevationStats(piece.coordinates, unknownGradeEdges(piece.parts))
    ascentM += elevation.ascentM
    descentM += elevation.descentM
  }
  return { source: 'amap-cycling', coordinates, parts, distanceM: Math.round(length(coordinates)),
    ascentM, descentM, risks: [...(start.risks ?? []), ...(end.risks ?? [])],
    auditIncomplete: true, warning: '高德普通自行车原报 ' + (road.distanceM / 1000).toFixed(2) + ' km，已按路书途经点接驳' }
}

const valhallaUrl = 'https://valhalla1.openstreetmap.de/route'
// OSRM profiles are chosen at graph extraction. The /routed-bike prefix selects the bicycle graph.
const osrmBikeUrl = 'https://routing.openstreetmap.de/routed-bike/route/v1/driving/'
const publicRoutingHeaders = {
  'User-Agent': `RoadPlanStudio/${appVersion} (+https://github.com/eurTy/Road_plan)`,
  'X-Client-Id': 'roadplan-studio',
  Accept: 'application/json'
}
const publicRouteTimeoutMs = 7000
const requestIntervalMs = 1050
const snapRadiusM = 250
let lastPublicRequestMs = -Infinity

async function waitForPublicRouteSlot(signal: AbortSignal): Promise<void> {
  for (;;) {
    signal.throwIfAborted()
    const now = performance.now()
    const wait = lastPublicRequestMs + requestIntervalMs - now
    if (wait <= 0) {
      lastPublicRequestMs = now
      return
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel)
        resolve()
      }, Math.ceil(wait))
      const cancel = () => {
        clearTimeout(timer)
        reject(signal.reason)
      }
      signal.addEventListener('abort', cancel, { once: true })
    })
  }
}

async function requestPublicRoute(url: string, options: RequestInit, signal: AbortSignal): Promise<{ body?: unknown; fallback?: true }> {
  await waitForPublicRouteSlot(signal)
  signal.throwIfAborted()
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(new DOMException('Public routing request timed out', 'TimeoutError')), publicRouteTimeoutMs)
  const deadline = AbortSignal.any([signal, timeout.signal])
  try {
    const response = await untilCancelled(fetchWithProxy(url, { ...options, signal: deadline,
      credentials: 'omit', redirect: 'error' }), deadline)
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      return { fallback: response.status === 408 || response.status === 429 || response.status >= 500 ? true : undefined }
    }
    return { body: await untilCancelled(response.json(), deadline) }
  } catch (error) {
    signal.throwIfAborted()
    return { fallback: timeout.signal.aborted || error instanceof TypeError ? true : undefined }
  } finally {
    clearTimeout(timer)
  }
}

function validPosition(point: unknown): point is Point {
  return Array.isArray(point) && point.length >= 2 && Number.isFinite(point[0]) && Number.isFinite(point[1]) &&
    Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90
}

function decodePolyline6(shape: unknown): Point[] | undefined {
  if (typeof shape !== 'string') return
  let index = 0
  const delta = (): number | undefined => {
    let value = 0
    for (let shift = 0; index < shape.length && shift < 35; shift += 5) {
      const digit = shape.charCodeAt(index++) - 63
      if (digit < 0 || digit > 63) return
      value += (digit & 31) * 2 ** shift
      if (digit < 32) return value % 2 ? -(value + 1) / 2 : value / 2
    }
  }
  const line: Point[] = []
  let lat = 0, lon = 0
  while (index < shape.length) {
    const deltaLat = delta(), deltaLon = delta()
    if (deltaLat === undefined || deltaLon === undefined) return
    lat += deltaLat
    lon += deltaLon
    const point: Point = [lon / 1e6, lat / 1e6]
    if (!validPosition(point)) return
    line.push(point)
  }
  if (line.length >= 2) return line
}

function valhallaLine(body: unknown, points: readonly Point[]): Point[] | undefined {
  const trip = (body as { trip?: { status?: number; legs?: Array<{ shape?: unknown }> } } | undefined)?.trip
  if (trip?.status !== 0 || !Array.isArray(trip.legs) || trip.legs.length !== points.length - 1) return
  const line: Point[] = []
  for (const [index, leg] of trip.legs.entries()) {
    const section = decodePolyline6(leg?.shape)
    if (!section || gap(points[index], section[0]) > snapRadiusM || gap(points[index + 1], section.at(-1)!) > snapRadiusM) return
    if (line.length && gap(line.at(-1)!, section[0]) > 1.5) return
    for (const [pointIndex, point] of section.entries()) {
      if (!index || pointIndex) line.push(point)
    }
  }
  return line
}

function osrmLine(body: unknown, points: readonly Point[]): Point[] | undefined {
  const reply = body as { code?: string; waypoints?: Array<{ location?: unknown }>; routes?: Array<{
    geometry?: { type?: string; coordinates?: unknown }
  }> } | undefined
  if (reply?.code !== 'Ok' || !Array.isArray(reply.waypoints) || reply.waypoints.length !== points.length) return
  if (reply.waypoints.some((waypoint, index) => {
    const location = waypoint?.location
    return !validPosition(location) || gap(points[index], location) > snapRadiusM
  })) return
  const geometry = reply.routes?.[0]?.geometry
  if (geometry?.type !== 'LineString' || !Array.isArray(geometry.coordinates) ||
      geometry.coordinates.length < 2 || !geometry.coordinates.every(validPosition)) return
  const line = geometry.coordinates.map(xy)
  if (gap(points[0], line[0]) <= snapRadiusM && gap(points.at(-1)!, line.at(-1)!) <= snapRadiusM) return line
}

function emergencyGeometry(coordinates: Point[] | undefined, source: 'online-valhalla' | 'online-osrm'): RouteResult | undefined {
  if (!coordinates?.length) return
  const distanceM = Math.round(length(coordinates))
  if (distanceM <= 0) return
  return { coordinates, distanceM, ascentM: 0, descentM: 0, source, auditIncomplete: true,
    parts: [{ startIndex: 0, endIndex: coordinates.length - 1, source }] }
}

/** A committed route may make at most one request to each bicycle service. */
export async function resolveEmergencyCyclingRoute(points: readonly Point[], mode: CyclingMode,
  climbPreference: ClimbPreference | undefined, signal: AbortSignal): Promise<RouteResult | undefined> {
  if (points.length < 2 || !points.every(validPosition)) return
  const mainRoad = mode === 'cycle-main'
  const hills = { flat: 0.15, balanced: 0.5, climber: 0.85 }
  const valhalla = await requestPublicRoute(valhallaUrl, { method: 'POST',
    headers: { ...publicRoutingHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({
      locations: points.map(([lon, lat]) => ({ lon, lat, type: 'break', radius: snapRadiusM })),
      costing: 'bicycle',
      costing_options: { bicycle: {
        bicycle_type: mainRoad ? 'Road' : 'Hybrid',
        use_roads: mainRoad ? 0.8 : mode === 'cycle-frontage' ? 0.25 : 0.5,
        use_hills: hills[climbPreference ?? 'balanced'] ?? hills.balanced,
        avoid_bad_surfaces: mainRoad ? 0.85 : 0.6,
        use_ferry: 0.15
      } },
      shape_format: 'polyline6',
      directions_type: 'none'
    }) }, signal)
  if (!valhalla.fallback) return emergencyGeometry(valhallaLine(valhalla.body, points), 'online-valhalla')

  const parameters = new URLSearchParams({ overview: 'full', geometries: 'geojson', steps: 'false',
    generate_hints: 'false', radiuses: points.map(() => snapRadiusM).join(';') })
  const path = points.map(([lon, lat]) => `${lon},${lat}`).join(';')
  const osrm = await requestPublicRoute(`${osrmBikeUrl}${path}?${parameters}`, { headers: publicRoutingHeaders }, signal)
  return emergencyGeometry(osrmLine(osrm.body, points), 'online-osrm')
}
