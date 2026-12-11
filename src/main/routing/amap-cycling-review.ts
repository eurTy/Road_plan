import { gcj02ToWgs84Coord, wgs84ToGcj02Coord } from '../../shared/coords'
import { computeDistanceAlongRouteMeters, computeGeodesicLengthMeters, fastHaversineMeters, interpolateRouteCoordinate } from '../../shared/geo'
import type { Coord, RoutePart, RouteReview, RouteReviewOption } from '../../shared/types'
import { clipByDistance, distanceSamples, reviewEndpoints, sameReviewPath, type ReviewWindow } from './local-route-review'
import { followedNationalRoad } from './national-roads'
import { fetchWithProxy } from './net-fetch'

type Check = NonNullable<RouteReview['amapCheck']>
interface Step {
  polyline?: unknown; instruction?: string; road_name?: string; walk_type?: string | number
  navi?: { walk_type?: string | number; action?: string; assistant_action?: string }
}
interface AmapPath { distance?: string | number; duration?: string | number; cost?: { duration?: string | number }; steps?: Step[] }
const routeIds = ['amap-1', 'amap-2', 'amap-3'] as const
const gap = (a: Coord, b: Coord) => fastHaversineMeters(a[0], a[1], b[0], b[1])

function readPath(path: AmapPath, index: number, mode: RouteReviewOption['mode'],
  ends: ReturnType<typeof reviewEndpoints>): RouteReviewOption | undefined {
  if (!Array.isArray(path?.steps) || !path.steps.length) return
  const coordinates: Coord[] = [], parts: RoutePart[] = []
  let hasFerry = false
  let requiresWalking = false
  for (const step of path.steps) {
    if (typeof step?.polyline !== 'string' || !step.polyline.trim()) return
    const codes = step.polyline.split(';').filter(Boolean)
    if (!codes.length) return
    const startIndex = Math.max(0, coordinates.length - 1)
    const type = String(step.navi?.walk_type ?? step.walk_type ?? '')
    const instruction = [step.instruction, step.navi?.action, step.navi?.assistant_action].filter(Boolean).join(' ')
    const name = typeof step.road_name === 'string' ? step.road_name.trim() : ''
    // A road leading to a ferry terminal need not itself be on the water.
    const boarding = /乘(?:坐|搭)?[^，。 ]{0,20}(?:轮渡|渡轮|渡船)|乘船|搭乘轮渡|换乘轮渡|经轮渡|需要轮渡|需轮渡/.test(instruction)
    const namedFerry = /(?:轮渡|渡轮|渡船|客渡航线)$/.test(name) || /沿[^，。 ]{1,25}(?:轮渡|渡轮)(?=骑行|前行|航行)/.test(instruction)
    const water = type === '30' || boarding || (!type && namedFerry)
    if (water && /停航|停运|仅(?:供|限)行人|(?:禁止|不得|严禁|不允许|不准|不能|不可以?)(?:携带|携|载运)?(?:自行车|非机动车)|(?:自行车|非机动车)(?:禁止|不得|不能|不可以?)(?:上船|登船)/.test(instruction)) return
    for (const [i, code] of codes.entries()) {
      const pair = code.split(',')
      if (pair.length !== 2 || pair.some((v) => !v.trim())) return
      const [lon, lat] = pair.map(Number)
      if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) return
      const point = gcj02ToWgs84Coord([lon, lat])
      const last = coordinates.at(-1)
      if (last && i === 0 && gap(last, point) > (water || parts.at(-1)?.ferry ? 2 : 30)) return
      if (!last || gap(last, point) > 0.1) coordinates.push(point)
    }
    const walking = type === '20' || /推行|步行|下车|台阶/.test(instruction)
    requiresWalking ||= walking
    hasFerry ||= water
    if (coordinates.length - 1 > startIndex) {
      const part: RoutePart = { startIndex, endIndex: coordinates.length - 1, source: 'amap-cycling' }
      if (water) {
        const push = /推(?:着)?(?:自行)?车(?:上船|登船)|推行登船/.test(instruction)
        const carriage = /(?:允许|可以|准许|可)(?:携带|携|载运)?自行车(?:登船|上船|乘船)|(?:自行车)(?:可以|可|允许)(?:上船|登船|随船)/.test(instruction)
        part.ferry = { bicycle: push ? 'dismount' : carriage ? 'allowed' : 'unknown', name: name || undefined }
      } else if (walking) part.warning = '请下车推行'
      parts.push(part)
    }
  }
  const distanceM = Number(path.distance)
  if (coordinates.length < 2 || !Number.isFinite(distanceM) || distanceM <= 0 ||
      gap(coordinates[0], ends[0]) > 100 || gap(coordinates.at(-1)!, ends[1]) > 100) return
  const lengthM = computeGeodesicLengthMeters(coordinates)
  if (Math.abs(lengthM - distanceM) > Math.max(90, distanceM * 0.18)) return
  const seconds = Number(path.duration ?? path.cost?.duration)
  return { id: routeIds[index], mode, coordinates, distanceM, requiresWalking, hasFerry, parts,
    durationSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds : undefined }
}

// Sample by travelled distance and require progress in order. Passing under a bridge
// at one point, or riding it in reverse, cannot corroborate an entire crossing.
function alignment(reference: Coord[], path: Coord[], nearM = 25, minimumLengthM = 50, sharedRunM = Infinity): 'matches' | 'away' | 'uncertain' {
  const lengthM = computeGeodesicLengthMeters(reference)
  if (lengthM < minimumLengthM || path.length < 2) return 'uncertain'
  const count = Math.min(80, Math.max(8, Math.ceil(lengthM / 35)))
  let sample = 0, distanceM = 0, near = 0, far = 0
  let first: number | undefined, last: number | undefined
  let runStart: { along: number; matched: number } | undefined, previousMatch = -Infinity
  for (let i = 1; i < reference.length && sample < count; i++) {
    const [a, b] = [reference[i - 1], reference[i]]
    const edgeM = gap(a, b)
    if (!edgeM) continue
    for (; sample < count; sample++) {
      const along = (sample + 0.5) * lengthM / count
      if (along > distanceM + edgeM) break
      const p = interpolateRouteCoordinate(a, b, (along - distanceM) / edgeM)
      const match = computeDistanceAlongRouteMeters([{ coordinates: path }], p[0], p[1])
      const offset = fastHaversineMeters(p[0], p[1], match.snappedLon, match.snappedLat)
      if (offset > 70) far++
      if (Number.isFinite(sharedRunM)) {
        if (offset > nearM || match.distanceM < previousMatch - 2) runStart = undefined
        if (offset <= nearM) {
          runStart ??= { along, matched: match.distanceM }
          const run = along - runStart.along, progress = match.distanceM - runStart.matched
          if (run >= sharedRunM && progress >= run * 0.8 && progress <= run * 1.25) return 'matches'
        }
        previousMatch = match.distanceM
      }
      if (offset > nearM || (last !== undefined && match.distanceM < last - 8)) continue
      first ??= match.distanceM
      last = Math.max(last ?? 0, match.distanceM)
      near++
    }
    distanceM += edgeM
  }
  if (near / count >= 0.85 && first !== undefined && last !== undefined && last - first >= lengthM * 0.70) return 'matches'
  return far / count >= 0.80 ? 'away' : 'uncertain'
}

export function matchesCyclingPath(a: Coord[], b: Coord[]): boolean {
  return alignment(a, b) === 'matches' && alignment(b, a) === 'matches'
}

export function avoidsCyclingCrossing(crossing: Coord[], route: Coord[]): boolean {
  return alignment(crossing, route) === 'away'
}

/** The same BRouter graph should follow the actual carriageway, not a parallel cycleway. */
export function usesReviewedCrossing(crossing: Coord[], route: Coord[], toleranceM = 4): boolean {
  return alignment(crossing, route, toleranceM, 2) === 'matches'
}

export function usesRestrictedCarriageway(crossing: Coord[], route: Coord[]): boolean {
  return alignment(crossing, route, 4, 2, 50) === 'matches'
}

/** Reuse a local provider result only for the same directed carriageway and its full extent. */
export function sameDirectedCrossing(a: ReviewWindow, b: ReviewWindow): boolean {
  const x = a.crossing, y = b.crossing
  if (!x || !y || a.reason !== b.reason || a.kind !== b.kind) return false
  const p = reviewEndpoints(x), q = reviewEndpoints(y)
  return p.every(([lon, lat], i) => fastHaversineMeters(lon, lat, ...q[i]) <= 4) &&
    usesReviewedCrossing(x, y) && usesReviewedCrossing(y, x)
}

function bicycleOnlyCrossing(crossing: Coord[], choice: RouteReviewOption): boolean {
  if (!choice.hasFerry && !choice.requiresWalking) return true
  let start = 0
  // A dismount or a sailing on the crossing is not riding evidence. A dismount
  // elsewhere on the same local trip does not invalidate a fully ridden bridge.
  for (const part of choice.parts ?? []) {
    if (!part.ferry && !part.warning) continue
    if (part.startIndex > start && alignment(crossing, choice.coordinates.slice(start, part.startIndex + 1), 10) === 'matches') return true
    start = part.endIndex
  }
  return !!choice.parts?.length && alignment(crossing, choice.coordinates.slice(start), 10) === 'matches'
}

// Long contiguous bridge tags can cover an access ramp and the viaduct beyond
// it. A provider sharing the far end says nothing about how it entered. Keep
// only continuous stretches that every complete provider trace actually bypasses.
function jointlyBypassedPortions(crossing: Coord[], paths: RouteReviewOption[]): Coord[][] {
  const length = computeGeodesicLengthMeters(crossing)
  if (length < 1200) return []
  const count = Math.min(500, Math.ceil(length / 35)), spacing = length / count
  if (spacing > 70) return []
  const far = distanceSamples(crossing, count).map((point) => paths.every((path) => {
    const nearest = computeDistanceAlongRouteMeters([{ coordinates: path.coordinates }], point[0], point[1])
    return gap(point, [nearest.snappedLon, nearest.snappedLat]) > 90
  }))
  const portions: Coord[][] = []
  let first = -1
  for (let i = 0; i <= far.length; i++) {
    if (far[i]) { if (first < 0) first = i; continue }
    if (first >= 0 && (i - first - 1) * spacing >= 500) {
      portions.push(clipByDistance(crossing, (first + 0.5) * spacing, (i - 0.5) * spacing))
    }
    first = -1
  }
  return portions
}

export async function verifyAmapCycling(window: ReviewWindow, mode: RouteReviewOption['mode'],
  options: RouteReviewOption[], key: string | undefined, signal: AbortSignal,
  providerPaths?: RouteReviewOption[], bypassedPortions?: Coord[][]): Promise<Check> {
  if (!key?.trim()) return { status: 'missing-key', detail: '在搜索框齿轮填入高德 Web 服务 Key 后重算' }
  const ends = reviewEndpoints(window.coordinates)
  const [origin, destination] = ends.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).map((v) => v.toFixed(6)).join(','))
  const params = new URLSearchParams({ key: key.trim(), origin, destination, alternative_route: '3', show_fields: 'polyline,cost,navi' })
  const unavailable = (detail: string): Check => ({ status: 'unavailable', detail })
  try {
    const response = await fetchWithProxy('https://restapi.amap.com/v5/direction/bicycling?' + params,
      { signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]) })
    if (!response.ok) return unavailable(`高德服务未完成请求（HTTP ${response.status}）`)
    const data = await response.json() as { status?: string; infocode?: string; route?: { paths?: AmapPath[] }; count?: string }
    if (data.status !== '1') {
      const code = String(data.infocode ?? '')
      return unavailable('高德未完成算路' + (/^\d{5}$/.test(code) ? `（${code}）` : ''))
    }
    const paths = data.route?.paths
    if (!Array.isArray(paths) || !paths.length) return { status: 'uncertain', detail: '高德未返回自行车路线' }
    const candidates = paths.slice(0, 3).flatMap((p, i) => readPath(p, i, mode, ends) ?? [])
    const complete = candidates.length === paths.length && (!data.count || Number(data.count) === paths.length)
    const reference = window.crossing ?? window.coordinates
    const evidence = candidates.map((p) => alignment(reference, p.coordinates, window.crossing ? 10 : 25))
    const roads = window.nationalRoad
    const localOptions = [...options]
    for (const [i, candidate] of candidates.entries()) {
      if (roads) candidate.roadRef = followedNationalRoad(candidate.coordinates, new Map([[roads.ref, roads.lines]]), roads.toleranceM, new Set())
      candidate.passesReviewCrossing = window.crossing && evidence[i] === 'matches' && bicycleOnlyCrossing(reference, candidate) || undefined
      providerPaths?.push(candidate)
      const local = localOptions.find((option) => Math.abs(option.distanceM - candidate.distanceM) <= Math.max(45, candidate.distanceM * 0.06) &&
        matchesCyclingPath(option.coordinates, candidate.coordinates))
      if (local && !candidate.hasFerry && !candidate.requiresWalking) local.amapMatched = true
      if (candidate.hasFerry || candidate.requiresWalking || !options.some((option) => sameReviewPath(option, candidate))) {
        options.push(candidate)
      }
    }
    if (roads && candidates.some((p) => p.roadRef === roads.ref && !p.hasFerry && !p.requiresWalking)) {
      return { status: 'national-road', detail: `高德自行车方案沿 ${roads.ref} 通过本段` }
    }
    if (candidates.some((p, i) => evidence[i] === 'matches' && (window.crossing ? p.passesReviewCrossing : !p.hasFerry && !p.requiresWalking))) {
      return { status: 'corroborated', detail: window.crossing ? '高德普通自行车路线经过同一通道，具体车道以标志为准' : '高德普通自行车路线也采用这段走向' }
    }
    if (window.crossing && complete && evidence.every((value) => value === 'away')) {
      return { status: 'detour', detail: '高德返回的自行车方案均绕开此处' }
    }
    if (bypassedPortions && window.reason === 'carriageway' && window.crossing && complete && candidates.length >= 2 &&
        candidates.slice(1).some((choice) => !sameReviewPath(candidates[0], choice)) &&
        !localOptions.some((p) => p.id === 'current' && p.amapMatched) &&
        localOptions.some((p) => p.id !== 'current' && p.amapMatched)) {
      bypassedPortions.push(...jointlyBypassedPortions(window.crossing, candidates))
    }
    return { status: 'uncertain', detail: candidates.some((p) => p.requiresWalking || p.hasFerry)
      ? '高德方案涉及推行或轮渡，连续骑行条件待核实' : '高德路线覆盖或走向不足以确认此段' }
  } catch {
    return unavailable('高德连接失败或超时，可重算此段')
  }
}
