import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  computeElevationStats, computeGeodesicLengthMeters, fastHaversineMeters, ROUTE_LEG_LIMIT_M, ROUTE_LEG_LIMIT_MESSAGE
} from '../../shared/geo'
import { isCyclingMode, routeGeometry } from '../../shared/route-choices'
import type {
  Coord, CyclingMode, LocalRoadMap, LocalRoutingStatus, NogoPoint, PrivacyZone, RouteAlternative, RouteComputeOptions, RoutePart, RouteResult, RoutingMode, RoutingIssue
} from '../../shared/types'
import { chooseCyclingStrategy, climbBenefit, cyclingRouteMetrics, weightedRoadDistance } from './cycling-strategy'
import { markFerryParts } from './ferry-routing'
import { reviewLocalCrossings } from './local-crossing-review'
import type { LocalProfile, LocalRouteReply, NativeGraph, NativeNogo, NativeRouting } from './native-routing'
import { coverageContainsPoints, RegionalRouting, type CoverageBounds } from './regional-routing'
import { addRouteAlternative } from './route-alternatives'
import { auditMappedRoute } from './route-risk-audit'
import { officialStructureNogos, parseTags, structureRetryNogos, type StructureAuditRow } from './structure-access'

type Point = [number, number]
type RouteFromMap = RouteResult & { auditRows: StructureAuditRow[]; snapDistances: number[] }
type PreviewOptions = Pick<RouteComputeOptions, 'climbPreference' | 'nogos'>
interface BundleMetadata {
  bounds: CoverageBounds[]
  map: LocalRoadMap
}
interface CoverageProbe {
  attempted: Set<string>
  needsCoverage?: boolean
}
const snapRadiusM = 250
const snapGeometryToleranceM = 0.5
const mapCell = ([lon, lat]: Point) => `${Math.floor(lon * 4)},${Math.floor(lat * 4)}`

const PROFILE: Record<CyclingMode, LocalProfile> = {
  'cycle-shortest': 'distance',
  'cycle-main': 'major',
  'cycle-low-climb': 'climb',
  'cycle-frontage': 'frontage'
}

function draft(coordinates: Coord[], warning?: string): RouteResult {
  return { coordinates, source: 'direct', distanceM: Math.round(computeGeodesicLengthMeters(coordinates)),
    ascentM: 0, descentM: 0, warning }
}

function unresolved(code: RoutingIssue['code'], warning: string, stop?: number): RouteResult {
  return { ...draft([], warning), routingIssue: { code, stop } }
}

function routeIssue(reply: LocalRouteReply): RouteResult {
  switch (reply.issue) {
    case 'blocked-stop': return unresolved('blocked-stop', `第 ${reply.stop} 个路线点位于避让范围内`, reply.stop)
    case 'outside': return unresolved('outside-coverage',
      `本地路网缺少第 ${reply.missingStops?.join('、') || reply.stop} 个路线点附近的数据`, reply.stop)
    case 'no-snap': return unresolved('no-nearby-road',
      `第 ${reply.stop} 个路线点附近已有路网，但 250 米内找不到可接入的骑行道路`, reply.stop)
    case 'disconnected': return unresolved('disconnected', '这些路线点之间的本地路网不连通')
    default: return unresolved('no-route', '按当前通行规则和避让设置，未找到连通的可骑路线')
  }
}

function bundleMetadata(filename: string): BundleMetadata | undefined {
  try {
    const value = JSON.parse(readFileSync(filename.replace(/\.rpg$/, '.json'), 'utf8')) as BundleMetadata
    if (!Array.isArray(value.bounds) || !value.bounds.length ||
        !value.bounds.every(box => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) &&
          box[0] >= -180 && box[0] <= box[2] && box[2] <= 180 && box[1] >= -90 && box[1] <= box[3] && box[3] <= 90) ||
        !Array.isArray(value.map?.sources) || !value.map.sources.every(name => typeof name === 'string') ||
        !Number.isInteger(value.map.nodes) || value.map.nodes < 0 ||
        !Number.isInteger(value.map.segments) || value.map.segments <= 0) return
    return value
  } catch { return }
}

function materialize(graph: NativeGraph, profile: LocalProfile, preview: boolean, snaps: Point[],
  snapDistances: number[]): RouteFromMap | undefined {
  const { coordinates, distanceM } = graph
  if (coordinates.length < 2 || !(distanceM > 0) || !graph.complete) return
  const reaches = ([lon, lat]: Coord, [x, y]: Point) => fastHaversineMeters(lon, lat, x, y) <= snapGeometryToleranceM
  if (!reaches(coordinates[0], snaps[0]) || !reaches(coordinates.at(-1)!, snaps.at(-1)!)) return
  let vertex = 0
  for (const snap of snaps.slice(1, -1)) {
    while (vertex < coordinates.length && !reaches(coordinates[vertex], snap)) vertex++
    if (vertex === coordinates.length) return
  }
  const auditRows: StructureAuditRow[] = []
  const baseParts: RoutePart[] = []
  let end = 0
  for (const row of graph.rows) {
    if (!row || row.start !== end || !Number.isInteger(row.end) || row.end <= end || row.end >= coordinates.length) return
    end = row.end
    auditRows.push({ tags: row.tags, distM: row.distM, slice: coordinates.slice(row.start, row.end + 1) })
    const roadRef = parseTags(row.tags).get('ref')?.toUpperCase().match(/[GS]\d{3}\b/)?.[0]
    const part = baseParts.at(-1)
    if (part?.roadRef === roadRef && part?.endIndex === row.start) part.endIndex = row.end
    else baseParts.push({ source: 'local-go', startIndex: row.start, endIndex: row.end, profile, roadRef })
  }
  if (end !== coordinates.length - 1) return
  const parts = markFerryParts(coordinates, baseParts, auditRows)
  if (!parts) return
  const audit = auditMappedRoute(auditRows, coordinates, undefined, true)
  const elevation = preview ? { ascentM: 0, descentM: 0 } : computeElevationStats(coordinates)
  const warning = [audit.riskSummary,
    parts.some((part) => part.ferry) && '路线含轮渡，请核对班次和自行车登船条件'].filter(Boolean).join('。') || undefined
  return {
    coordinates, distanceM: Math.round(distanceM), source: 'local-go', ...elevation,
    parts, auditRows, snapDistances, needsManualVerify: audit.needsManualVerify || undefined,
    auditIncomplete: coordinates.some((point) => !Number.isFinite(point[2])) || undefined,
    risks: audit.risks, warning
  }
}

const hasProhibition = (route: RouteResult | undefined) => route?.risks?.some((risk) => risk.access === 'prohibited')
const allowNearbySnap = (nogos: readonly NogoPoint[]): NativeNogo[] =>
  nogos.map((point) => ({ ...point, allowNearbySnap: true }))

function chooseRoute(mode: CyclingMode, baseline: RouteFromMap, candidate?: RouteFromMap): RouteFromMap {
  if (mode === 'cycle-frontage') return baseline
  const metrics = cyclingRouteMetrics(baseline)
  const requested = candidate && candidate.distanceM <= ROUTE_LEG_LIMIT_M && !hasProhibition(candidate) ?
    cyclingRouteMetrics(candidate) : undefined
  const selected = candidate && requested && chooseCyclingStrategy(mode, metrics, [requested]) === 1 ? candidate : baseline
  const stats = selected === baseline ? metrics : requested!
  const benefit = climbBenefit(metrics, stats)
  const elevationComparable = benefit !== undefined
  const elevationComparison = !elevationComparable ? 'unavailable' :
    (metrics.ascentM === undefined || stats.ascentM === undefined) ? 'common-sections' : 'absolute'
  const warning = [selected.warning,
    mode === 'cycle-low-climb' && elevationComparison === 'unavailable' && '本地路网高程不足，采用可骑最短路线',
    mode === 'cycle-low-climb' && elevationComparison === 'common-sections' && '全程高程不完整，按有高程的差异路段比较爬升'
  ].filter(Boolean).join('。') || undefined
  const alternatives: RouteAlternative[] = []
  if (candidate && requested && candidate.distanceM <= ROUTE_LEG_LIMIT_M && baseline.distanceM <= ROUTE_LEG_LIMIT_M) {
    addRouteAlternative(alternatives, selected, selected === baseline ? candidate : baseline,
      { id: 'go-route-alternate', section: 0, source: 'local-go' })
  }
  return {
    ...selected, warning,
    review: alternatives.length ? { reason: 'strategy', label: '本地 Go 算路备选', amapUrl: '', alternatives,
      options: [baseline, candidate!].map((route, index) => ({
        id: route === selected ? 'current' : 'alternate', mode: index === 0 ? 'cycle-shortest' : mode,
        ...routeGeometry(route)
      })) } : undefined,
    strategyEvaluation: {
      mode, baseline: 'distance-profile', baselineDistanceM: Math.round(metrics.distanceM),
      baselineAscentM: metrics.ascentM, mainRoadRatio: stats.distanceM > 0 ? Math.min(1, stats.mainRoadM / stats.distanceM) : undefined,
      unclassifiedDistanceM: Math.round(Math.max(0, stats.distanceM - stats.classifiedM)),
      weightedDistanceM: weightedRoadDistance(stats),
      elevationComparable: mode === 'cycle-low-climb' ? elevationComparable : undefined,
      elevationComparison: mode === 'cycle-low-climb' ? elevationComparison : undefined,
      climbBenefitM: mode === 'cycle-low-climb' ? benefit : undefined
    }
  }
}

export class LocalRoutingService {
  private readonly installedMap: string
  private readonly bundledMaps: string[]
  private readonly bundleInfo = new Map<string, BundleMetadata>()
  private readonly regional: RegionalRouting
  private readonly mapInfo = new Map<string, { map: LocalRoadMap; revision: string }>()
  private readonly recentMaps = new Map<string, string>()
  private importing = false
  private readonly routes = new Map<string | symbol, AbortController>()
  private preview?: AbortController

  constructor(userData: string, bundledMap: string, private readonly native: NativeRouting) {
    this.installedMap = path.join(userData, 'local-routing', 'road-network.rpg')
    const directory = path.dirname(bundledMap)
    this.bundledMaps = [bundledMap, ...(existsSync(directory) ? readdirSync(directory)
      .filter(file => /^road-network-.+\.rpg$/.test(file)).map(file => path.join(directory, file)) : [])]
    for (const filename of this.bundledMaps) {
      const metadata = bundleMetadata(filename)
      if (metadata) this.bundleInfo.set(filename, metadata)
    }
    this.bundledMaps.sort((a, b) => (this.bundleInfo.get(a)?.map.segments ?? 0) -
      (this.bundleInfo.get(b)?.map.segments ?? 0))
    this.regional = new RegionalRouting(path.join(userData, 'local-routing', 'regional'), native)
  }

  private async mapMetadata(filename: string, signal: AbortSignal) {
    const info = await stat(filename)
    const revision = `${info.mtimeMs}-${info.size}`
    const cached = this.mapInfo.get(filename)
    if (cached?.revision === revision) return cached
    const map = this.bundleInfo.get(filename)?.map ?? await this.native.localMap(filename, signal)
    if (!map) return
    const result = { map, revision }
    this.mapInfo.set(filename, result)
    return result
  }

  async status(): Promise<LocalRoutingStatus> {
    if (!this.native.available) return { state: 'unavailable' }
    const files = [this.installedMap, ...this.bundledMaps].filter(existsSync)
    const available = []
    const signal = AbortSignal.timeout(60_000)
    for (const file of files) {
      const info = await this.mapMetadata(file, signal).catch(() => undefined)
      if (info) available.push(info)
    }
    const regional = await this.regional.maps()
    const maps = [...available.map(info => info.map), ...regional]
    const [map, ...additionalMaps] = maps
    return map ? { state: 'ready', map, additionalMaps,
      revision: [...available.map(info => info.revision), ...regional.flatMap(info => info.sources)].join('|') } :
      { state: files.length ? 'invalid' : 'missing' }
  }

  async prepareCoverage(routes: Point[][]): Promise<LocalRoutingStatus> {
    if (this.importing) throw new Error('正在准备本地路网')
    await this.regional.prepare(routes)
    this.recentMaps.clear()
    return this.status()
  }

  async importMap(files: string[]): Promise<LocalRoutingStatus> {
    if (this.importing || this.regional.busy) throw new Error('正在准备本地路网，请稍后再导入')
    const pending = this.installedMap + '.' + randomUUID()
    this.importing = true
    try {
      await this.native.importRoadMap(pending, files)
      const map = await this.native.localMap(pending, AbortSignal.timeout(120_000))
      if (!map) throw new Error('本地路网载入失败')
      const info = await stat(pending)
      await rename(pending, this.installedMap)
      this.recentMaps.clear()
      this.mapInfo.set(this.installedMap, { map, revision: `${info.mtimeMs}-${info.size}` })
      this.cancelPreview()
      this.cancelRoute()
      return this.status()
    } finally {
      this.importing = false
      await rm(pending, { force: true })
    }
  }

  cancelPreview(): void {
    this.preview?.abort()
    this.preview = undefined
  }

  cancelRoute(key?: string): void {
    if (key !== undefined) {
      this.routes.get(key)?.abort()
      this.routes.delete(key)
      return
    }
    for (const route of this.routes.values()) route.abort()
    this.routes.clear()
  }

  async previewLegs(legs: { waypoints: Point[]; mode: RoutingMode }[], options?: PreviewOptions):
    Promise<{ aborted: boolean; coordinatesList: Coord[][] }> {
    this.cancelPreview()
    const controller = new AbortController()
    this.preview = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5500)])
    try {
      const coordinatesList = await Promise.all(legs.map(async ({ waypoints, mode }) => {
        if (waypoints.length < 2) return []
        if (!isCyclingMode(mode)) return waypoints
        if (computeGeodesicLengthMeters(waypoints) > 60000) return []
        const result = await this.solve(waypoints, mode, signal, options, true)
        return result.source === 'local-go' && !result.risks?.some((risk) => risk.access) ? result.coordinates : []
      }))
      return signal.aborted ? { aborted: true, coordinatesList: [] } : { aborted: false, coordinatesList }
    } catch {
      return { aborted: true, coordinatesList: [] }
    } finally {
      if (this.preview === controller) this.preview = undefined
    }
  }

  async route(waypoints: Point[], mode: RoutingMode, input?: string | RouteComputeOptions,
    zones?: PrivacyZone[] | null, onCoverageProgress?: (stage: 'preparing-coverage' | 'routing') => void): Promise<RouteResult> {
    if (!isCyclingMode(mode)) return draft(waypoints)
    if (waypoints.length < 2) return unresolved('no-route', '请至少选择起点和终点')
    const estimated = computeGeodesicLengthMeters(waypoints)
    if (estimated > ROUTE_LEG_LIMIT_M) return { ...draft([], ROUTE_LEG_LIMIT_MESSAGE), limitExceededM: estimated }
    const options = typeof input === 'string' ? { requestKey: input } : input
    const key = options?.requestKey ?? Symbol()
    this.cancelPreview()
    this.routes.get(key)?.abort()
    const controller = new AbortController()
    this.routes.set(key, controller)
    const routeSignal = () => AbortSignal.any([controller.signal, AbortSignal.timeout(options?.strategyChange ? 21000 : 27000)])
    let signal = routeSignal()
    try {
      const coverage: CoverageProbe = { attempted: new Set() }
      let result = await this.solve(waypoints, mode, signal, options, false, zones, coverage)
      if (coverage.needsCoverage && !signal.aborted && !this.importing) {
        onCoverageProgress?.('preparing-coverage')
        const file = await this.regional.prepare([waypoints], controller.signal).catch(error => {
          const detail = error instanceof Error ? error.message : ''
          result = { ...result, warning: [result.warning, detail ? `自动补齐路网失败 · ${detail}` : '暂时无法自动补齐路网']
            .filter(Boolean).join('。') }
          return undefined
        })
        if (file && !coverage.attempted.has(file) && !controller.signal.aborted) {
          this.recentMaps.clear()
          onCoverageProgress?.('routing')
          signal = routeSignal()
          result = await this.solve(waypoints, mode, signal, options, false, zones)
        }
      }
      if (controller.signal.aborted) return { ...draft([]), aborted: true }
      if (result.source === 'local-go' && result.distanceM > ROUTE_LEG_LIMIT_M) {
        return { ...draft([], ROUTE_LEG_LIMIT_MESSAGE), limitExceededM: result.distanceM,
          blockedByProhibition: result.accessRerouted === 'prohibition' || undefined }
      }
      return result
    } catch (error) {
      if (controller.signal.aborted) return { ...draft([]), aborted: true }
      const timeout = signal.aborted || (error as Error).name === 'TimeoutError'
      return { ...unresolved(timeout ? 'timeout' : 'unavailable',
        timeout ? '本地算路超时，请缩短本段或增加途经点' : '本地路网载入或算路失败，请检查路网并重试'),
        transientFailure: true }
    } finally {
      if (this.routes.get(key) === controller) this.routes.delete(key)
    }
  }

  private async solve(waypoints: Point[], mode: CyclingMode, signal: AbortSignal, options: RouteComputeOptions | undefined,
    preview: boolean, zones?: PrivacyZone[] | null, coverage?: CoverageProbe): Promise<RouteResult> {
    if (!this.native.available) return unresolved('unavailable', '本地 Go 算路引擎未就绪')
    const profile = PROFILE[mode]
    const points = waypoints.map(([lon, lat]): Point => [lon, lat])
    const regional = await this.regional.forPoints(points)
    const paths = [this.installedMap, ...regional, ...this.bundledMaps].filter(existsSync)
    const eligible = paths.filter(file => {
      const bounds = this.bundleInfo.get(file)?.bounds
      return !bounds || coverageContainsPoints(points, bounds, 0.012)
    })
    const preferred = this.recentMaps.get(mapCell(points[0]))
    const candidates = preferred && eligible.includes(preferred) ? [preferred, ...eligible.filter(file => file !== preferred)] : eligible
    if (!candidates.length) {
      if (coverage) coverage.needsCoverage = true
      if (!paths.length && !(await this.regional.maps()).length) return unresolved('missing-map', '本地尚未安装所需的 OSM 路网')
      return unresolved('outside-coverage', '现有离线路网未覆盖整条路线')
    }
    let nogos: NativeNogo[] = [...allowNearbySnap(officialStructureNogos), ...(options?.nogos ?? [])]
    const attempt = (file: string, avoid: NativeNogo[]) => this.native.localRoute(file, points, profile, avoid,
      preview ? 4200 : 26000, preview, signal, options?.climbPreference)
    let filename: string | undefined
    let reply: LocalRouteReply | undefined
    let failure: LocalRouteReply | undefined
    let error: unknown
    const priority = { 'blocked-stop': 4, 'no-route': 3, disconnected: 2, 'no-snap': 1, outside: 0 }
    let missing: number[] | undefined
    for (const file of candidates) {
      coverage?.attempted.add(file)
      const result = await attempt(file, nogos).catch(reason => { error = reason })
      if (!result) continue
      if (result.baseline) {
        filename = file
        reply = result
        break
      }
      if (result.issue === 'blocked-stop') return routeIssue(result)
      if (!failure || priority[result.issue ?? 'no-route'] > priority[failure.issue ?? 'no-route']) failure = result
      if (result.missingStops?.length) {
        const stops = result.missingStops
        missing = missing ? missing.filter(stop => stops.includes(stop)) : stops
      }
    }
    if (!filename || !reply) {
      if (error) throw error
      if (failure?.issue === 'outside') {
        if (coverage) coverage.needsCoverage = true
        if (missing) return routeIssue(missing.length ? { issue: 'outside', stop: missing[0], missingStops: missing } :
          { issue: 'disconnected' })
      }
      return failure ? routeIssue(failure) : unresolved('unavailable', '本地 Go 算路引擎未就绪')
    }
    const source = filename
    const query = (avoid: NativeNogo[]) => attempt(source, avoid)
    const baselineProfile = profile === 'frontage' ? profile : 'distance'
    const validated = (result?: LocalRouteReply) => {
      const snaps = result?.snapPoints
      if (!result?.baseline || snaps?.length !== points.length) return
      // Every search receives the original pins. Validate the new snaps against
      // those pins and ensure the Go trace actually visits each snap in order.
      const distances = snaps.map((snap, i) => fastHaversineMeters(...snap, ...points[i]))
      if (distances.some((distance) => !(distance <= snapRadiusM + snapGeometryToleranceM))) return
      const baseline = materialize(result.baseline, baselineProfile, preview, snaps, distances)
      if (!baseline) return
      const candidate = result.candidate && materialize(result.candidate, profile, preview, snaps, distances)
      return { baseline, candidate }
    }
    let routed = validated(reply)
    if (!routed) return unresolved('no-route', '本地路线缺少完整的道路几何或未接通全部路线点')
    const prohibited = routed.baseline.risks?.find((risk) => risk.access === 'prohibited')
    if (prohibited) {
      const blocked = (): RouteResult => ({ ...draft([], `${prohibited.label}，未找到可连通的骑行绕行`),
        routingIssue: { code: 'blocked-crossing' }, blockedByProhibition: true, needsManualVerify: true, risks: [prohibited] })
      if (preview) return blocked()
      for (let attempt = 0; attempt < 3 && hasProhibition(routed.baseline); attempt++) {
        const avoid = structureRetryNogos(routed.baseline.risks ?? [])
        if (!avoid.length) return blocked()
        nogos = [...nogos, ...allowNearbySnap(avoid)]
        const retry = validated(await query(nogos).catch(() => undefined))
        if (!retry) {
          // The strategy response can supply a different road trace to the same snaps.
          if (routed.candidate && !hasProhibition(routed.candidate)) {
            routed = { baseline: routed.candidate, candidate: undefined }
            break
          }
          return blocked()
        }
        routed = retry
      }
      if (hasProhibition(routed.baseline) || routed.baseline.distanceM > ROUTE_LEG_LIMIT_M) {
        const fallback = routed.candidate
        if (!fallback || hasProhibition(fallback) || fallback.distanceM > ROUTE_LEG_LIMIT_M) return blocked()
        routed = { baseline: fallback, candidate: undefined }
      }
    }
    let selected = chooseRoute(mode, routed.baseline, routed.candidate)
    if (!preview) {
      const key = options?.amapReviewKey || process.env.AMAP_WEB_SERVICE_KEY
      selected = await reviewLocalCrossings(selected, mode, key, zones, this.native, signal, async (additional, reviewSignal) => {
        const next = validated(await this.native.localRoute(source, points, profile, [...nogos, ...allowNearbySnap(additional)],
          7000, true, reviewSignal, options?.climbPreference))
        if (next && !hasProhibition(next.baseline)) return chooseRoute(mode, next.baseline, next.candidate)
      }).catch(() => selected)
    }
    const { auditRows: _auditRows, snapDistances, ...result } = selected
    if (!preview && !signal.aborted) {
      if (this.recentMaps.size > 512) this.recentMaps.clear()
      for (const point of points) this.recentMaps.set(mapCell(point), source)
    }
    const moved = snapDistances.flatMap((distanceM, index) => distanceM >= 50 ?
      [`第 ${index + 1} 个路线点吸附到约 ${Math.round(distanceM)} 米外的可骑道路`] : [])
    const closureNotice = prohibited && `已绕开${prohibited.label.replace(/禁止骑行$/, '')}`
    return { ...result, accessRerouted: prohibited ? 'prohibition' : result.accessRerouted,
      warning: [result.warning, closureNotice, ...moved].filter(Boolean).join('。') || undefined }
  }
}
