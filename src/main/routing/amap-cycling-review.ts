import { setTimeout as delay } from 'node:timers/promises'
import { gcj02ToWgs84Coord, wgs84ToGcj02Coord } from '../../shared/coords'
import { computeDistanceAlongRouteMeters, computeGeodesicLengthMeters, fastHaversineMeters } from '../../shared/geo'
import { alignment, matchesCyclingPath, usesReviewedCrossing } from '../../shared/route-alignment'
import type { Coord, RoutePart, RouteReview, RouteReviewOption, RouteTimings } from '../../shared/types'
import { clipByDistance, distanceSamples, reviewEndpoints, sameReviewPath, type ReviewWindow } from './local-route-review'
import { followedNationalRoad } from './national-roads'
import { fetchWithProxy, untilCancelled } from './net-fetch'
export interface RouteAlignmentWorker {
  align(lines: Coord[][], comparisons: { reference: number; path: number; nearM: number; minimumLengthM: number;
    sharedRunM?: number }[], signal: AbortSignal): Promise<('matches' | 'away' | 'uncertain')[] | undefined>
}

export { avoidsCyclingCrossing, matchesCyclingPath, usesReviewedCrossing, usesRestrictedCarriageway } from '../../shared/route-alignment'

type Check = NonNullable<RouteReview['amapCheck']>
interface Step {
  polyline?: unknown; instruction?: string; road_name?: string; walk_type?: string | number
  navi?: { walk_type?: string | number; action?: string; assistant_action?: string }
}
interface AmapPath { distance?: string | number; duration?: string | number; cost?: { duration?: string | number }; steps?: Step[] }
interface AmapResponse {
  status?: string | number
  infocode?: string | number
  count?: string | number
  route?: { paths?: AmapPath[] }
}
type BicycleReply = { status: number; data: AmapResponse | null; code: string; limited: boolean }
type Ends = ReturnType<typeof reviewEndpoints>
type SharedQuery = { pair: string; reply: Promise<BicycleReply>; controller: AbortController; readers: number; done: boolean }
export class CyclingQueryCache {
  private readonly exact = new Map<string, SharedQuery>()
  private readonly corridors = new Map<SharedQuery, { ends: Ends; window: ReviewWindow }>()
  constructor(readonly timings?: RouteTimings) {}

  async query(pair: string, ends: Ends, window: ReviewWindow | undefined, signal: AbortSignal,
    request: (shared: AbortSignal) => Promise<BicycleReply>) {
    signal.throwIfAborted()
    let item = this.exact.get(pair)
    if (!item && window?.crossing) {
      for (const [candidate, nearby] of this.corridors) {
        if (nearby.ends.every((p, i) => gap(p, ends[i]) <= 15) && sameReviewCorridor(nearby.window, window)) {
          item = candidate
          break
        }
      }
    }
    if (!item) {
      const controller = new AbortController()
      const query = { pair, controller, readers: 0, done: false, reply: request(controller.signal) }
      this.exact.set(pair, query)
      if (window?.crossing) this.corridors.set(query, { ends, window })
      // This cache lives for one solve. Do not repeatedly hit a provider returning
      // 429/503 for the same crossing. A rejected or cancelled promise is never reused.
      void query.reply.then(() => { query.done = true }, () => this.drop(query))
      item = query
    } else if (this.timings) this.timings.amapReuses++
    const entry = item
    entry.readers++
    let released = false
    const release = () => {
      if (released) return
      released = true
      if (--entry.readers === 0 && !entry.done) {
        this.drop(entry)
        entry.controller.abort()
      }
    }
    signal.addEventListener('abort', release, { once: true })
    try {
      return await untilCancelled(entry.reply, signal)
    } finally {
      signal.removeEventListener('abort', release)
      release()
    }
  }

  private drop(query: SharedQuery) {
    this.corridors.delete(query)
    if (this.exact.get(query.pair) === query) this.exact.delete(query.pair)
  }
}

// Sharing applies only to the raw response. The graph checks every connection again.
// Both ends must be close, in order, on the same audited structure or directed deck.
export function sameReviewCorridor(a: ReviewWindow, b: ReviewWindow) {
  if (!a.crossing || !b.crossing || !a.kind || a.kind !== b.kind || a.reason !== b.reason ||
      a.waypointSpan !== b.waypointSpan || a.roadEvidence !== b.roadEvidence) return false
  const ends = reviewEndpoints(b.coordinates)
  if (!reviewEndpoints(a.coordinates).every((p, i) => gap(p, ends[i]) <= 15)) return false
  if (a.crossing === b.crossing) return true
  if (!a.roadEvidence || !sameDirectedCrossing(a, b)) return false
  const x = distanceSamples(a.crossing, 7), y = distanceSamples(b.crossing, 7)
  return x.length === y.length && x.every((p, i) => gap(p, y[i]) <= 1.5)
}

const requestIntervalMs = 1050
const rateLimitBackoffMs = 1250
const rateLimitCodes = new Set(['10014', '10015', '10019', '10020', '10021'])
let nextRequestAt = 0
type Request = { priority: number; signal: AbortSignal; execute: () => Promise<void> }
const requests: Request[] = []
let serving = false

async function serveRequests() {
  if (serving) return
  serving = true
  try {
    while (requests.length) {
      const wait = Math.ceil(nextRequestAt - performance.now())
      if (wait > 0) await delay(wait)
      // Pick after pacing, so an urgent request arriving during the interval can go first.
      const next = requests.shift()
      if (next && !next.signal.aborted) await next.execute()
    }
  } finally { serving = false }
}

function requestBicycleRoute(params: URLSearchParams, signal: AbortSignal, priority: number, timings?: RouteTimings) {
  signal.throwIfAborted()
  const queued = performance.now()
  return new Promise<BicycleReply>((resolve, reject) => {
    const cancel = () => {
      const index = requests.indexOf(item)
      if (index >= 0) requests.splice(index, 1)
      reject(signal.reason)
    }
    const item: Request = { priority, signal, execute: async () => {
      signal.removeEventListener('abort', cancel)
      const start = performance.now()
      if (timings) {
        timings.amapQueueWaitMs += Math.round(start - queued)
        timings.amapRequests++
      }
      try {
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(6500)])
        nextRequestAt = start + requestIntervalMs
        const response = await untilCancelled(fetchWithProxy('https://restapi.amap.com/v5/direction/bicycling?' + params,
          { signal: requestSignal }), requestSignal)
        const data = response.ok ? await untilCancelled(response.json(), requestSignal) as AmapResponse | null : null
        requestSignal.throwIfAborted()
        const code = String(data?.infocode ?? '')
        const limited = response.status === 429 || rateLimitCodes.has(code)
        if (limited) nextRequestAt = performance.now() + rateLimitBackoffMs
        resolve({ status: response.status, data, code, limited })
      } catch (error) { reject(error) }
      finally { if (timings) timings.amapHttpMs += Math.round(performance.now() - start) }
    } }
    signal.addEventListener('abort', cancel, { once: true })
    const pos = requests.findIndex(other => other.priority < priority)
    requests.splice(pos < 0 ? requests.length : pos, 0, item)
    void serveRequests()
  })
}

const routeIds = ['amap-1', 'amap-2', 'amap-3'] as const
const gap = (a: Coord, b: Coord) => fastHaversineMeters(a[0], a[1], b[0], b[1])
const discontinuousRoads = new WeakSet<RouteReviewOption>()
export const hasContinuousProviderSteps = (choice: RouteReviewOption) => !discontinuousRoads.has(choice)

function readPath(path: AmapPath, index: number, mode: RouteReviewOption['mode'],
  ends: ReturnType<typeof reviewEndpoints>, graphEnds?: ReturnType<typeof reviewEndpoints>, endpointRadiusM = 100): RouteReviewOption | undefined {
  if (!Array.isArray(path?.steps) || !path.steps.length) return
  const coordinates: Coord[] = [], parts: RoutePart[] = []
  let hasFerry = false
  let requiresWalking = false
  let discontinuous = false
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
    const motorway = /(?:高速公路|高速)(?:主线|匝道)?(?:$|[\/、])/.test(name) && !/辅路|桥下|便道/.test(name)
    const prohibited = /(?:禁止|严禁|不得|不允许)(?:骑行|自行车|非机动车)|(?:自行车|非机动车)(?:禁止|不得|禁行)/.test(instruction)
    if (!water && (motorway || prohibited)) return
    for (const [i, code] of codes.entries()) {
      const pair = code.split(',')
      if (pair.length !== 2 || pair.some((v) => !v.trim())) return
      const [lon, lat] = pair.map(Number)
      if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) return
      const point = gcj02ToWgs84Coord([lon, lat])
      const last = coordinates.at(-1)
      if (last && i === 0 && gap(last, point) > (water || parts.at(-1)?.ferry ? 2 : 30)) return
      if (last && i === 0 && gap(last, point) > 2) discontinuous = true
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
  if (coordinates.length < 2 || !Number.isFinite(distanceM) || distanceM <= 0) return
  // Identical public click queries can snap to a street hundreds of metres
  // from the pin in both graphs. This narrowly validates the parsed response
  // against that already-resolved graph endpoint, never against an arbitrary road.
  if ([coordinates[0], coordinates.at(-1)!].some((p, i) => gap(p, ends[i]) > endpointRadiusM &&
      (!graphEnds || hasFerry || requiresWalking || gap(p, graphEnds[i]) > 12))) return
  const lengthM = computeGeodesicLengthMeters(coordinates)
  if (Math.abs(lengthM - distanceM) > Math.max(90, distanceM * 0.18)) return
  const seconds = Number(path.duration ?? path.cost?.duration)
  const choice = { id: routeIds[index], mode, coordinates, distanceM, requiresWalking, hasFerry, parts,
    durationSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds : undefined }
  if (discontinuous) discontinuousRoads.add(choice)
  return choice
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

const unavailable = (detail: string): Check => ({ status: 'unavailable', detail })
const providerFailure = (error: unknown) => unavailable(error instanceof SyntaxError
  ? '高德返回数据格式有误' : '高德连接失败或超时，可重算此段')

export async function queryAmapCyclingPaths(ends: ReturnType<typeof reviewEndpoints>, mode: RouteReviewOption['mode'],
  key: string | undefined, signal: AbortSignal, settings: {
    graphEnds?: ReturnType<typeof reviewEndpoints>; endpointRadiusM?: number
    cache?: CyclingQueryCache
    window?: ReviewWindow
    optional?: boolean
  } = {}): Promise<{ candidates: RouteReviewOption[]; complete: boolean } | { failure: Check }> {
  if (!key?.trim()) return { failure: { status: 'missing-key', detail: '在搜索框齿轮填入高德 Web 服务 Key 后重算' } }
  const [origin, destination] = ends.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).map((v) => v.toFixed(6)).join(','))
  const params = new URLSearchParams({ key: key.trim(), origin, destination, alternative_route: '3', show_fields: 'polyline,cost,navi' })
  try {
    // Only the provider response is shared. Each graph route still independently
    // verifies its direction, carriageway, legal evidence and accepted endpoints.
    const { cache, window } = settings
    const pair = JSON.stringify([origin, destination, window?.reason, window?.kind, window?.roadEvidence, window?.waypointSpan])
    const priority = !window ? 2 : window.crossing && !settings.optional ? 1 : 0
    const query = async (shared: AbortSignal) => {
      const request = () => requestBicycleRoute(params, shared, priority, cache?.timings)
      const first = await request()
      return first.limited ? request() : first
    }
    const reply = await (cache ? cache.query(pair, ends, window, signal, query) : query(signal))
    signal.throwIfAborted()
    const { data, code, limited, status } = reply
    if (limited) return { failure: { status: 'rate-limited', detail: '高德请求频率受限，可稍后重新核对' } }
    if (status < 200 || status >= 300) return { failure: unavailable(`高德服务未完成请求（HTTP ${status}）`) }
    if (!data || typeof data !== 'object') return { failure: unavailable('高德返回数据格式有误') }
    const successful = code ? code === '10000' && (data.status == null || String(data.status) === '1') : String(data.status) === '1'
    if (!successful) {
      if (['10001', '10009', '10012', '10013'].includes(code)) return { failure: unavailable('请检查高德 Web 服务 Key 和骑行权限') }
      if (code === '10003' || code === '10044') return { failure: unavailable('高德接口日调用额度已用完') }
      return { failure: unavailable('高德未完成算路' + (/^\d{5}$/.test(code) ? `（${code}）` : '')) }
    }
    const paths = data.route?.paths
    if (!Array.isArray(paths) || !paths.length) return { failure: { status: 'uncertain', detail: '高德未返回自行车路线' } }
    const candidates = paths.slice(0, 3).flatMap((p, i) => readPath(p, i, mode, ends, settings.graphEnds, settings.endpointRadiusM) ?? [])
    if (!candidates.length) return { failure: { status: 'uncertain', detail: '高德路线接道待核' } }
    const complete = candidates.length === paths.length && (!data.count || Number(data.count) === paths.length)
    return { candidates, complete }
  } catch (error) {
    return { failure: providerFailure(error) }
  }
}

export async function verifyAmapCycling(window: ReviewWindow, mode: RouteReviewOption['mode'],
  options: RouteReviewOption[], key: string | undefined, signal: AbortSignal,
  providerPaths?: RouteReviewOption[], bypassedPortions?: Coord[][], graphEnds?: ReturnType<typeof reviewEndpoints>,
  native?: RouteAlignmentWorker, cache?: CyclingQueryCache, optional = false): Promise<Check> {
  const lookup = await queryAmapCyclingPaths(reviewEndpoints(window.coordinates), mode, key, signal, { graphEnds, cache, window, optional })
  if ('failure' in lookup) return lookup.failure
  const { candidates, complete } = lookup
  try {
    const reference = window.crossing ?? window.coordinates
    const nearM = window.crossing ? 10 : 25
    const batch = await native?.align([reference, ...candidates.map((p) => p.coordinates)], candidates.map((_, i) => ({
      reference: 0, path: i + 1, nearM, minimumLengthM: 50
    })), signal).catch(() => undefined)
    signal.throwIfAborted()
    const evidence = batch?.length === candidates.length ? batch : candidates.map((p) => alignment(reference, p.coordinates, nearM))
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
        !localOptions.some((p) => p.id === 'current' && p.amapMatched)) {
      bypassedPortions.push(...jointlyBypassedPortions(window.crossing, candidates))
    }
    return { status: 'uncertain', detail: candidates.some((p) => p.requiresWalking || p.hasFerry)
      ? '高德方案涉及推行或轮渡，通行待核' : '高德与路网的通道匹配待核' }
  } catch (error) {
    return providerFailure(error)
  }
}
