/**
 * @file src/renderer/src/store/useAppStore.ts
 * @description Zustand 全局工作台状态管理中心。
 * 核心管理：
 * - 路书规划态：途经点（waypoints）、分段（legs）算路结果缓存（LRU 500 条）、并发中止与版本竞态防护、
 *   拖拽/改道实时预览、原位切分、两段合并、多步撤销/重做栈（undo/redo）、爬坡偏好与避让点（nogoPoints）
 * - 足迹台账态：GeoPackage 项目快照、待核草线/挂起/采纳/撤回工作流、导入轨迹与过路检索候选
 * - 视图配置态：底图切换、图层显隐、热力图 URL、高程抽屉悬停联动及检索历史持久化
 */
import { create } from 'zustand'
import {
  computeDistanceAlongRouteMeters,
  computeElevationStats,
  computeGeodesicLengthMeters,
  computeRiskKey,
  detectSteepGradeRisks,
  fastHaversineMeters,
  interpolateRouteCoordinate,
  resolveRiskDistanceSpan
} from '@shared/geo'
import type { RoadPlanAPI } from '@shared/ipc'
import { BASEMAPS } from '@shared/opacity'
import { routeGeometry } from '@shared/route-choices'
import { ferryStatus } from '@shared/route-ferry'
import { measureCompletedRoutes, projectOnCompletedRoute } from '@shared/route-measurements'
import type {
  AppMode,
  AuditReportSummary,
  BasemapId,
  BRouterStatus,
  ClimbPreference,
  Coord,
  CuePoint,
  FocusedRiskHighlight,
  FootprintSegment,
  NogoPoint,
  ParsedTrack,
  PrivacyZone,
  ProjectStatePayload,
  RoadCandidate,
  RouteComputeOptions,
  RouteLeg,
  RoutePart,
  RoutePlan,
  RouteRiskSegment,
  RouteWaypoint,
  RoutingMode,
  SearchHistoryItem,
  SearchPlaceResult,
  ThemeMode
} from '@shared/types'

interface MinimalStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

function getStorage(): MinimalStorage | undefined {
  return (globalThis as unknown as { localStorage?: MinimalStorage }).localStorage
}

function getRoadPlanApi(): RoadPlanAPI {
  const g = globalThis as unknown as { window?: { roadplan?: RoadPlanAPI } }
  if (!g.window?.roadplan) {
    throw new Error('RoadPlan IPC API is not initialized')
  }
  return g.window.roadplan
}

function loadSearchHistory(): SearchHistoryItem[] {
  try {
    const raw = getStorage()?.getItem('roadplan_search_history')
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function saveSearchHistory(items: SearchHistoryItem[]): void {
  try {
    getStorage()?.setItem('roadplan_search_history', JSON.stringify(items))
  } catch {
    // ignore
  }
}

function loadHeatmapTileUrl(): string {
  try {
    return getStorage()?.getItem('roadplan_heatmap_tile_url') ?? ''
  } catch {
    return ''
  }
}

function loadClimbPreference(): ClimbPreference {
  try {
    const raw = getStorage()?.getItem('roadplan_climb_pref')
    if (raw === 'flat' || raw === 'balanced' || raw === 'climber') return raw
  } catch {
    // ignore
  }
  return 'balanced'
}

function saveClimbPreference(pref: ClimbPreference): void {
  try {
    getStorage()?.setItem('roadplan_climb_pref', pref)
  } catch {
    // ignore
  }
}

function loadNogoPoints(): NogoPoint[] {
  try {
    const raw = getStorage()?.getItem('roadplan_nogo_points')
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function saveNogoPoints(items: NogoPoint[]): void {
  try {
    getStorage()?.setItem('roadplan_nogo_points', JSON.stringify(items))
  } catch {
    // ignore
  }
}

const DISMISSED_RISKS_KEY = 'roadplan_dismissed_risks'
const DISMISSED_RISKS_MAX = 500

function loadDismissedRiskKeys(): string[] {
  try {
    const raw = getStorage()?.getItem(DISMISSED_RISKS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string').slice(-DISMISSED_RISKS_MAX)
      : []
  } catch {
    return []
  }
}

function saveDismissedRiskKeys(keys: string[]): void {
  try {
    const trimmed = keys.slice(-DISMISSED_RISKS_MAX)
    if (trimmed.length === 0) {
      getStorage()?.removeItem?.(DISMISSED_RISKS_KEY)
    } else {
      getStorage()?.setItem(DISMISSED_RISKS_KEY, JSON.stringify(trimmed))
    }
  } catch {
    // ignore
  }
}

function filterDismissedRisks(
  risks: RouteRiskSegment[] | undefined,
  dismissedSet: Set<string>
): RouteRiskSegment[] | undefined {
  if (!risks) return undefined
  if (dismissedSet.size === 0) return risks
  return risks.filter((r) => r.access || !dismissedSet.has(computeRiskKey(r)))
}

interface ToastItem {
  id: string
  message: string
  type: 'info' | 'success' | 'warning' | 'error'
}

interface PlannerSnapshot {
  waypoints: RouteWaypoint[]
  legs: RouteLeg[]
  cuePoints: CuePoint[]
  routeName: string
}

interface AppState {
  mode: AppMode
  theme: ThemeMode
  basemapId: BasemapId
  customTileUrl: string
  heatmapTileUrl: string

  // Visibility toggles
  showOfficialFootprints: boolean
  showDraftLayer: boolean
  showRawTracks: boolean
  showPrivacyZones: boolean
  showLegend: boolean
  showElevationDrawer: boolean
  showHeatmapOverlay: boolean
  showRouteAlternatives: boolean

  // Project GeoPackage state
  project: ProjectStatePayload | null
  importedRawTracks: ParsedTrack[]
  selectedSegmentId: string | null
  roadCandidates: RoadCandidate[]

  // Planner state
  routeName: string
  defaultRoutingMode: RoutingMode
  climbPreference: ClimbPreference
  nogoPoints: NogoPoint[]
  waypoints: RouteWaypoint[]
  legs: RouteLeg[]
  cuePoints: CuePoint[]
  isRouting: boolean
  undoStack: PlannerSnapshot[]
  redoStack: PlannerSnapshot[]
  hoverCoord: [number, number] | null
  focusedRisk: FocusedRiskHighlight | null
  dismissedRiskKeys: string[]

  // Search state
  searchResults: SearchPlaceResult[]
  selectedSearchId: string | null
  amapKey: string
  searchHistory: SearchHistoryItem[]
  pendingInsertLegIndex: number | null

  // Modals & Engine
  activeModal: 'none' | 'privacy' | 'snapshots' | 'brouter' | 'audit'
  brouterStatus: BRouterStatus | null
  lastAuditReport: AuditReportSummary | null
  isDrawingPrivacyPolygon: boolean
  isDrawingFreehand: boolean
  toasts: ToastItem[]

  // Actions
  setMode: (mode: AppMode) => void
  toggleTheme: () => void
  setBasemapId: (id: BasemapId) => void
  setCustomTileUrl: (url: string) => void
  setHeatmapTileUrl: (url: string) => void
  toggleLayer: (key: 'showOfficialFootprints' | 'showDraftLayer' | 'showRawTracks' | 'showPrivacyZones' | 'showLegend' | 'showElevationDrawer' | 'showHeatmapOverlay' | 'showRouteAlternatives') => void
  setActiveModal: (modal: AppState['activeModal']) => void
  setProject: (project: ProjectStatePayload) => void
  addImportedTracks: (tracks: ParsedTrack[]) => void
  setSelectedSegmentId: (id: string | null) => void
  setRoadCandidates: (cands: RoadCandidate[]) => void
  setHoverCoord: (coord: [number, number] | null) => void
  focusRiskSegment: (legIndex: number, risk: RouteRiskSegment) => void
  clearFocusedRisk: () => void
  selectRouteAlternative: (legId: string, choiceId?: string) => void
  dismissLegRisk: (legIndex: number, risk: RouteRiskSegment) => void
  restoreDismissedRisks: () => Promise<void>
  setBRouterStatus: (status: BRouterStatus) => void
  setLastAuditReport: (report: AuditReportSummary | null) => void
  setDrawingPrivacyPolygon: (v: boolean) => void
  setDrawingFreehand: (v: boolean) => void
  pushToast: (message: string, type?: ToastItem['type']) => void
  dismissToast: (id: string) => void

  // Search Actions
  setSearchResults: (results: SearchPlaceResult[]) => void
  setSelectedSearchId: (id: string | null) => void
  clearSearch: () => void
  setAmapKey: (key: string) => void
  addSearchHistory: (query: string, place?: SearchPlaceResult) => void
  removeSearchHistoryItem: (id: string) => void
  clearSearchHistory: () => void
  setPendingInsertLegIndex: (idx: number | null) => void

  // Planner Actions
  setRouteName: (name: string) => void
  setDefaultRoutingMode: (mode: RoutingMode) => void
  setClimbPreference: (pref: ClimbPreference) => Promise<void>
  addNogoPoint: (lon: number, lat: number, label?: string, radiusM?: number) => Promise<void>
  removeNogoPoint: (id: string) => Promise<void>
  clearNogoPoints: () => Promise<void>
  addWaypoint: (lon: number, lat: number, label?: string) => Promise<void>
  moveWaypoint: (index: number, lon: number, lat: number) => Promise<void>
  reorderWaypoints: (fromIndex: number, toIndex: number) => Promise<void>
  insertWaypointAtLeg: (
    legIndex: number,
    lon: number,
    lat: number,
    label?: string
  ) => Promise<{ waypointId: string; index: number } | null>
  setStartWaypoint: (lon: number, lat: number, label?: string) => Promise<void>
  insertViaWaypoint: (lon: number, lat: number, label?: string) => Promise<void>
  setEndWaypoint: (lon: number, lat: number, label?: string) => Promise<void>
  removeWaypoint: (index: number) => Promise<void>
  setLegMode: (legIndex: number, mode: RoutingMode) => Promise<void>
  retryLeg: (legId: string) => Promise<void>
  isLegRouting: (legId: string) => boolean
  setWaypointMode: (index: number, mode?: RoutingMode) => Promise<void>
  mergeLegs: (startLegIndex: number, endLegIndex: number) => boolean
  reverseRoute: () => Promise<void>
  clearRoute: () => void
  addCuePoint: (cp: Omit<CuePoint, 'id' | 'distanceM'> & { distanceM?: number }) => void
  updateCuePoint: (
    id: string,
    patch: Partial<Pick<CuePoint, 'name' | 'type' | 'lon' | 'lat' | 'distanceM'>>
  ) => void
  removeCuePoint: (id: string) => void
  addFreehandLeg: (coords: Coord[]) => void
  undoPlanner: () => void
  redoPlanner: () => void
  getRoutePlan: () => RoutePlan
  getActiveBasemap: () => typeof BASEMAPS[BasemapId]
}

const LEG_CACHE_MAX = 500
const legCache = new Map<string, RouteLeg>()
let projectRevision = 0
const activeLegTokens = new Map<string, number>()
let legSeqCounter = 0
let legJobTokenSeq = 0
let riskFocusSeqCounter = 0
let currentClimbPreference: ClimbPreference = loadClimbPreference()
let currentNogoPoints: NogoPoint[] = loadNogoPoints()
let currentDismissedRiskKeys: string[] = loadDismissedRiskKeys()
let currentDismissedRiskSet: Set<string> = new Set(currentDismissedRiskKeys)

function beginLegJob(legId: string): number {
  const token = ++legJobTokenSeq
  activeLegTokens.set(legId, token)
  return token
}

function isLegJobActive(legId: string, token: number): boolean {
  return activeLegTokens.get(legId) === token
}

function finishLegJob(legId: string, token: number): void {
  if (activeLegTokens.get(legId) === token) {
    activeLegTokens.delete(legId)
  }
}

function cancelLegJob(legId: string): void {
  activeLegTokens.delete(legId)
}

function clearAllLegJobs(): void {
  activeLegTokens.clear()
}

function buildComputeRouteArg(requestKey?: string): string | RouteComputeOptions | undefined {
  const amapReviewKey = useAppStore.getState().amapKey.trim() || undefined
  if (!amapReviewKey && currentClimbPreference === 'balanced' && currentNogoPoints.length === 0) {
    return requestKey
  }
  return {
    requestKey,
    amapReviewKey,
    climbPreference: currentClimbPreference,
    nogos: currentNogoPoints.length > 0 ? currentNogoPoints : undefined
  }
}

function nextLegId(prefix = 'leg'): string {
  legSeqCounter += 1
  return `${prefix}_${Date.now()}_${legSeqCounter}_${Math.random().toString(36).slice(2, 6)}`
}

export function clearLegCacheForTests(): void {
  legCache.clear()
  clearAllLegJobs()
  legSeqCounter = 0
  legJobTokenSeq = 0
  currentClimbPreference = 'balanced'
  currentNogoPoints = []
  currentDismissedRiskKeys = []
  currentDismissedRiskSet = new Set()
  try {
    getStorage()?.removeItem?.(DISMISSED_RISKS_KEY)
  } catch {
    // ignore
  }
  try {
    useAppStore?.setState({
      climbPreference: 'balanced',
      nogoPoints: [],
      focusedRisk: null,
      dismissedRiskKeys: []
    })
  } catch {
    // store not yet initialized
  }
}

function findClosestCoordIndex(coords: Coord[], target: [number, number]): number {
  let bestIdx = 0
  let bestDist = Infinity
  for (let i = 0; i < coords.length; i++) {
    const d = fastHaversineMeters(coords[i][0], coords[i][1], target[0], target[1])
    if (d < bestDist) {
      bestDist = d
      bestIdx = i
    }
  }
  return bestIdx
}

/**
 * 同步更新所有码表路点提示（CuePoint）在整条路线上的累计里程并按里程升序排列。
 */
function syncCueDistances(cuePoints: CuePoint[], legs: RouteLeg[]): CuePoint[] {
  if (cuePoints.length === 0 || legs.length === 0) return cuePoints
  return cuePoints
    .map((cp) => {
      const snapped = projectOnCompletedRoute(legs, cp.lon, cp.lat)
      return {
        ...cp,
        distanceM: snapped?.distanceM ?? 0
      }
    })
    .sort((a, b) => a.distanceM - b.distanceM)
}

function buildPendingLeg(
  legId: string,
  from: RouteWaypoint,
  to: RouteWaypoint,
  fromIndex: number,
  toIndex: number,
  mode: RoutingMode,
  viaCoords?: [number, number][]
): RouteLeg {
  const coords: Coord[] =
    viaCoords && viaCoords.length > 0
      ? [[from.lon, from.lat], ...viaCoords, [to.lon, to.lat]]
      : [
          [from.lon, from.lat],
          [to.lon, to.lat]
        ]
  return {
    id: legId,
    fromIndex,
    toIndex,
    fromWaypointId: from.id,
    toWaypointId: to.id,
    viaCoords: viaCoords && viaCoords.length > 0 ? viaCoords : undefined,
    lockedGeometry: Boolean(viaCoords && viaCoords.length > 0),
    mode,
    coordinates: coords,
    distanceM: Math.round(computeGeodesicLengthMeters(coords)),
    ascentM: 0,
    descentM: 0,
    isPending: true
  }
}

function buildLegCacheKey(
  from: RouteWaypoint,
  to: RouteWaypoint,
  mode: RoutingMode,
  viaCoords?: [number, number][]
): string {
  const viaStr =
    viaCoords && viaCoords.length > 0
      ? viaCoords.map((v) => `${v[0]},${v[1]}`).join(';')
      : ''
  const nogoStr =
    currentNogoPoints.length > 0
      ? currentNogoPoints
          .map((n) => `${n.lon},${n.lat},${n.radiusM}`)
          .join(';')
      : ''
  const climbPreference = mode === 'cycle-frontage' ? currentClimbPreference : 'balanced'
  return `${projectRevision}|${from.lon},${from.lat}->${to.lon},${to.lat}|${mode}|${climbPreference}|${viaStr}|${nogoStr}`
}

function cloneCoords(coords: Coord[]): Coord[] {
  return coords.map((c) => (c.length === 3 ? [c[0], c[1], c[2]] : [c[0], c[1]]))
}

function needsVerification(path: Pick<RouteLeg, 'parts' | 'coordinates' | 'warning' | 'needsManualVerify'>,
  mode: RoutingMode, risks: RouteRiskSegment[] | undefined): boolean | undefined {
  if (mode === 'ferry' || ferryStatus(path) === 'unknown') return true
  return (risks ? risks.some((r) => r.kind === 'tunnel' || r.kind === 'bridge') : path.needsManualVerify) || undefined
}

function getCachedLeg(
  from: RouteWaypoint,
  to: RouteWaypoint,
  fromIndex: number,
  toIndex: number,
  mode: RoutingMode,
  viaCoords?: [number, number][],
  preserveId?: string
): RouteLeg | null {
  const key = buildLegCacheKey(from, to, mode, viaCoords)
  const hit = legCache.get(key)
  if (!hit) return null
  // Refresh LRU order & clone coordinates so downstream edits never mutate cache (D26)
  legCache.delete(key)
  legCache.set(key, hit)
  const filteredRisks = filterDismissedRisks(hit.risks, currentDismissedRiskSet)
  return {
    ...hit,
    id: preserveId ?? nextLegId(`leg_${from.id}_${to.id}`),
    fromIndex,
    toIndex,
    fromWaypointId: from.id,
    toWaypointId: to.id,
    viaCoords: hit.viaCoords ? hit.viaCoords.map((v) => [v[0], v[1]]) : undefined,
    coordinates: cloneCoords(hit.coordinates),
    needsManualVerify: needsVerification(hit, mode, filteredRisks),
    risks: filteredRisks
  }
}

function setCachedLeg(
  key: string,
  leg: RouteLeg,
  viaCoords?: [number, number][]
): void {
  const stored: RouteLeg = {
    ...leg,
    coordinates: cloneCoords(leg.coordinates),
    viaCoords: viaCoords && viaCoords.length > 0 ? viaCoords.map((v) => [v[0], v[1]]) : undefined
  }
  if (legCache.has(key)) legCache.delete(key)
  legCache.set(key, stored)
  if (legCache.size > LEG_CACHE_MAX) {
    const oldest = legCache.keys().next().value
    if (oldest) legCache.delete(oldest)
  }
}

function createSnapshot(
  s: Pick<AppState, 'waypoints' | 'legs' | 'cuePoints' | 'routeName'>
): PlannerSnapshot {
  return {
    waypoints: s.waypoints.map((w) => ({ ...w })),
    legs: s.legs.map((l) => ({
      ...l,
      viaCoords: l.viaCoords ? l.viaCoords.map((v) => [v[0], v[1]]) : undefined,
      coordinates: cloneCoords(l.coordinates)
    })),
    cuePoints: s.cuePoints.map((c) => ({ ...c })),
    routeName: s.routeName
  }
}

function reindexLegs(legs: RouteLeg[], waypoints: RouteWaypoint[]): RouteLeg[] {
  return legs.map((l, i) => ({
    ...l,
    fromIndex: i,
    toIndex: i + 1,
    fromWaypointId: waypoints[i]?.id ?? l.fromWaypointId,
    toWaypointId: waypoints[i + 1]?.id ?? l.toWaypointId
  }))
}

/** Each caller owns the new waypoint array. Never mutate a point held in undo history. */
function consumeWaypointMode(points: RouteWaypoint[], index: number): RoutingMode | undefined {
  const waypoint = points[index]
  if (!waypoint?.nextMode) return
  const { nextMode, ...point } = waypoint
  points[index] = point
  return nextMode
}

async function computeLeg(
  from: RouteWaypoint,
  to: RouteWaypoint,
  fromIndex: number,
  toIndex: number,
  mode: RoutingMode,
  viaCoords?: [number, number][],
  preserveId?: string,
  requestKey?: string,
  options?: { bypassCache?: boolean }
): Promise<RouteLeg & { aborted?: boolean }> {
  if (!options?.bypassCache) {
    const cached = getCachedLeg(from, to, fromIndex, toIndex, mode, viaCoords, preserveId)
    if (cached) return cached
  }
  const cacheKey = buildLegCacheKey(from, to, mode, viaCoords)
  const routingProjectRevision = projectRevision

  const routePts: [number, number][] =
    viaCoords && viaCoords.length > 0
      ? [[from.lon, from.lat], ...viaCoords, [to.lon, to.lat]]
      : [
          [from.lon, from.lat],
          [to.lon, to.lat]
        ]

  const res = await getRoadPlanApi().computeRoute(
    routePts,
    mode,
    buildComputeRouteArg(requestKey)
  )
  if (res.aborted) {
    return {
      ...buildPendingLeg(preserveId ?? nextLegId(`leg_${from.id}_${to.id}`), from, to, fromIndex, toIndex, mode, viaCoords),
      aborted: true
    }
  }
  const rawRisks =
    res.risks !== undefined
      ? res.risks
      : currentDismissedRiskSet.size > 0
        ? detectSteepGradeRisks(res.coordinates)
        : undefined
  const filteredRisks = filterDismissedRisks(rawRisks, currentDismissedRiskSet)
  const isDirectFallback =
    (mode === 'cycle-frontage' || mode === 'cycle-main') &&
    (res.source === 'direct' || !!res.parts?.some((part) => part.source === 'direct'))
  const leg: RouteLeg = {
    id: preserveId ?? nextLegId(`leg_${from.id}_${to.id}`),
    fromIndex,
    toIndex,
    fromWaypointId: from.id,
    toWaypointId: to.id,
    viaCoords: viaCoords && viaCoords.length > 0 ? viaCoords.map((v) => [v[0], v[1]]) : undefined,
    lockedGeometry: Boolean(viaCoords && viaCoords.length > 0),
    mode,
    coordinates: res.coordinates,
    distanceM: res.distanceM,
    ascentM: res.ascentM,
    descentM: res.descentM,
    isDirectFallback: isDirectFallback || undefined,
    parts: res.parts ?? [{ startIndex: 0, endIndex: res.coordinates.length - 1, source: res.source }],
    auditIncomplete: res.auditIncomplete,
    needsManualVerify: needsVerification(res, mode, filteredRisks),
    warning: res.warning,
    risks: filteredRisks,
    review: routingProjectRevision === projectRevision ? res.review : undefined
  }
  if (!isDirectFallback && !leg.review && !leg.warning && !leg.auditIncomplete && routingProjectRevision === projectRevision) {
    // Store unfiltered risks in cache so restoreDismissedRisks or cache hits filter dynamically
    setCachedLeg(cacheKey, { ...leg, risks: rawRisks, needsManualVerify: res.needsManualVerify }, viaCoords)
  }
  return leg
}

type LegGeometry = Pick<RouteLeg, 'coordinates' | 'parts' | 'warning' | 'risks' | 'isDirectFallback' | 'auditIncomplete'>

function sliceLegGeometry(leg: RouteLeg, startIndex: number, endIndex: number): LegGeometry {
  const coordinates = leg.coordinates.slice(startIndex, endIndex + 1)
  const startM = computeGeodesicLengthMeters(leg.coordinates.slice(0, startIndex + 1))
  const endM = startM + computeGeodesicLengthMeters(coordinates)
  const risks = (leg.risks ?? []).flatMap((risk) => {
    const span = resolveRiskDistanceSpan([leg], 0, risk)
    if (span.endDistM <= startM + 1 || span.startDistM >= endM - 1) return []
    const cutStart = span.startDistM < startM - 1
    const cutEnd = span.endDistM > endM + 1
    if (!cutStart && !cutEnd) return [risk]
    const riskPath = [{ ...leg, coordinates: risk.coordinates }]
    const start = cutStart ? computeDistanceAlongRouteMeters(riskPath, coordinates[0][0], coordinates[0][1]) : null
    const last = coordinates[coordinates.length - 1]
    const end = cutEnd ? computeDistanceAlongRouteMeters(riskPath, last[0], last[1]) : null
    const clipped = risk.coordinates.slice(start?.segmentEndIndex ?? 0, end?.segmentEndIndex)
    if (start && start.fraction < 1) clipped.unshift([start.snappedLon, start.snappedLat])
    if (end) clipped.push([end.snappedLon, end.snappedLat])
    if (clipped.length < 2) return []
    const distanceM = Math.round(computeGeodesicLengthMeters(clipped))
    return [{
      ...risk,
      coordinates: clipped,
      distanceM,
      label: risk.label.replace(/\(\d+m\)$/, `(${distanceM}m)`)
    }]
  })
  const parts = leg.parts?.flatMap((part) => {
    const start = Math.max(part.startIndex, startIndex)
    const end = Math.min(part.endIndex, endIndex)
    return end > start
      ? [{ ...part, startIndex: start - startIndex, endIndex: end - startIndex }]
      : []
  })
  const warning = leg.parts?.some((p) => p.ferry) && !parts?.some((p) => p.ferry)
    ? leg.warning?.split(/[。；]/).filter((s) => !s.startsWith('路线含轮渡')).join('。') || undefined : leg.warning
  return { coordinates, risks, parts, warning, auditIncomplete: leg.auditIncomplete }
}

function joinLegGeometry(spans: LegGeometry[], mode: RoutingMode): LegGeometry {
  const coordinates: Coord[] = []
  const parts: RoutePart[] = []
  const risks: RouteRiskSegment[] = []
  const warnings = new Set<string>()
  const cycling = mode === 'cycle-frontage' || mode === 'cycle-main'
  for (const span of spans) {
    if (span.coordinates.length < 2) continue
    const last = coordinates.at(-1)
    const first = span.coordinates[0]
    const hasSharedEndpoint = last?.[0] === first[0] && last?.[1] === first[1]
    const offset = coordinates.length - (hasSharedEndpoint ? 1 : 0)
    if (cycling && last && fastHaversineMeters(last[0], last[1], first[0], first[1]) > 1) {
      const warning = '相邻算路段接入点未接通，请重算完整分段'
      warnings.add(warning)
      parts.push({ startIndex: offset - 1, endIndex: offset, source: 'direct', warning })
    }
    for (const coord of span.coordinates.slice(hasSharedEndpoint ? 1 : 0)) coordinates.push(coord)
    for (const part of span.parts ?? []) {
      parts.push({ ...part, startIndex: part.startIndex + offset, endIndex: part.endIndex + offset })
    }
    if (span.risks) risks.push(...span.risks)
    if (span.warning) warnings.add(span.warning)
  }
  return {
    coordinates,
    parts: parts.length > 0 ? parts : undefined,
    risks,
    warning: [...warnings].join('；') || undefined,
    isDirectFallback: cycling && parts.some((part) => part.source === 'direct') || undefined,
    auditIncomplete: spans.some((span) => span.auditIncomplete) || undefined
  }
}

function buildLegFromPrecomputedCoords(
  from: RouteWaypoint,
  to: RouteWaypoint,
  fromIndex: number,
  toIndex: number,
  mode: RoutingMode,
  geometry: LegGeometry,
  viaCoords?: [number, number][],
  preserveId?: string
): RouteLeg {
  const { coordinates } = geometry
  const distanceM = Math.round(computeGeodesicLengthMeters(coordinates))
  const ele = computeElevationStats(coordinates)
  const risks = filterDismissedRisks(geometry.risks, currentDismissedRiskSet)
  return {
    ...geometry,
    id: preserveId ?? nextLegId(`leg_${from.id}_${to.id}`),
    fromIndex,
    toIndex,
    fromWaypointId: from.id,
    toWaypointId: to.id,
    viaCoords: viaCoords && viaCoords.length > 0 ? viaCoords.map((v) => [v[0], v[1]]) : undefined,
    lockedGeometry: Boolean(viaCoords && viaCoords.length > 0),
    mode,
    coordinates,
    distanceM,
    ascentM: ele.ascentM,
    descentM: ele.descentM,
    needsManualVerify: needsVerification(geometry, mode, risks),
    risks
  }
}

interface RecomputeBatchOptions {
  onlyCycling?: boolean
  skipLockedLongVia?: boolean
  overrideMode?: RoutingMode
  bypassCache?: boolean
  refreshInPlace?: boolean
  surfaceWarningToast?: boolean
  toastOnErrorPrefix?: string
  mapViaCoords?: (leg: RouteLeg) => [number, number][] | undefined
}

async function recomputeLegsBatch(
  get: () => AppState,
  set: (partial: Partial<AppState> | ((curr: AppState) => Partial<AppState> | AppState)) => void,
  targetIndices: number[] | 'all',
  opts: RecomputeBatchOptions = {}
): Promise<void> {
  const s = get()
  if (s.waypoints.length < 2 || s.legs.length === 0) return

  const {
    onlyCycling = true,
    skipLockedLongVia = false,
    overrideMode,
    bypassCache = false,
    surfaceWarningToast = true,
    toastOnErrorPrefix,
    mapViaCoords
  } = opts

  const batchIndices =
    targetIndices === 'all' ? s.legs.map((_, i) => i) : targetIndices

  const jobs: Array<Promise<void>> = []
  const pendingLegIds = new Set<string>()
  let shownWarningToast = false

  for (const i of batchIndices) {
    const leg = s.legs[i]
    if (!leg) continue
    const mode = overrideMode ?? leg.mode
    if (onlyCycling && mode !== 'cycle-frontage' && mode !== 'cycle-main') continue
    if (skipLockedLongVia && leg.lockedGeometry && leg.viaCoords && leg.viaCoords.length > 4) {
      continue
    }
    const fromWp = s.waypoints[i]
    const toWp = s.waypoints[i + 1]
    if (!fromWp || !toWp) continue

    const legId = leg.id
    const fromWpId = fromWp.id
    const toWpId = toWp.id
    const viaCoords = mapViaCoords ? mapViaCoords(leg) : leg.viaCoords
    const reqKey = `leg:${fromWpId}->${toWpId}`

    const token = beginLegJob(legId)
    if (!opts.refreshInPlace) pendingLegIds.add(legId)

    jobs.push(
      (async () => {
        try {
          const resolved = await computeLeg(
            fromWp,
            toWp,
            i,
            i + 1,
            mode,
            viaCoords,
            legId,
            reqKey,
            bypassCache ? { bypassCache: true } : undefined
          )
          if (resolved.aborted || !isLegJobActive(legId, token)) {
            return
          }
          if (surfaceWarningToast && resolved.warning && !shownWarningToast) {
            shownWarningToast = true
            get().pushToast(resolved.warning, 'warning')
          }
          set((curr) => {
            let li = curr.legs.findIndex((l) => l.id === legId)
            if (li === -1 && !opts.refreshInPlace) {
              li = curr.legs.findIndex(
                (l) => l.fromWaypointId === fromWpId && l.toWaypointId === toWpId
              )
            }
            if (li === -1) return curr
            const current = curr.legs[li]
            if (opts.refreshInPlace && (current.mode !== leg.mode || current.fromWaypointId !== fromWpId ||
                current.toWaypointId !== toWpId || current.selectedAlternativeId !== leg.selectedAlternativeId)) return curr
            const updated = [...curr.legs]
            updated[li] = {
              ...resolved,
              isPending: undefined,
              id: curr.legs[li].id,
              fromIndex: li,
              toIndex: li + 1
            }
            return { legs: updated, cuePoints: syncCueDistances(curr.cuePoints, updated) }
          })
        } catch (err) {
          if (toastOnErrorPrefix && isLegJobActive(legId, token)) {
            get().pushToast(`${toastOnErrorPrefix}: ${(err as Error).message}`, 'error')
          }
        } finally {
          finishLegJob(legId, token)
          set({ isRouting: activeLegTokens.size > 0 })
        }
      })()
    )
  }

  if (jobs.length === 0) return
  set((current) => ({
    isRouting: true,
    legs: pendingLegIds.size ? current.legs.map((leg) => pendingLegIds.has(leg.id) ? { ...leg, isPending: true } : leg) : current.legs
  }))
  await Promise.all(jobs)
}

export const useAppStore = create<AppState>((set, get) => ({
  mode: 'planner',
  theme: 'dark',
  basemapId: 'osm',
  customTileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  heatmapTileUrl: loadHeatmapTileUrl(),

  showOfficialFootprints: true,
  showDraftLayer: true,
  showRawTracks: true,
  showPrivacyZones: true,
  showLegend: true,
  showElevationDrawer: true,
  showHeatmapOverlay: false,
  showRouteAlternatives: true,

  project: null,
  importedRawTracks: [],
  selectedSegmentId: null,
  roadCandidates: [],

  routeName: '新建骑行路书',
  defaultRoutingMode: 'cycle-main',
  climbPreference: currentClimbPreference,
  nogoPoints: currentNogoPoints,
  waypoints: [],
  legs: [],
  cuePoints: [],
  isRouting: false,
  undoStack: [],
  redoStack: [],
  hoverCoord: null,
  focusedRisk: null,
  dismissedRiskKeys: currentDismissedRiskKeys,

  searchResults: [],
  selectedSearchId: null,
  amapKey: getStorage()?.getItem('roadplan_amap_key') ?? '',
  searchHistory: loadSearchHistory(),
  pendingInsertLegIndex: null,

  activeModal: 'none',
  brouterStatus: null,
  lastAuditReport: null,
  isDrawingPrivacyPolygon: false,
  isDrawingFreehand: false,
  toasts: [],

  setMode: (mode) => set({ mode }),
  toggleTheme: () => set((s) => ({ theme: s.theme === 'dark' ? 'light' : 'dark' })),
  setBasemapId: (id) => set((state) => {
    const basemapId = (id as string) === 'cycling-heatmap' ? 'strava-heatmap' : id
    return {
      basemapId,
      showHeatmapOverlay: state.showHeatmapOverlay || (basemapId === 'strava-heatmap' && state.basemapId !== basemapId)
    }
  }),
  setCustomTileUrl: (customTileUrl) => set({ customTileUrl }),
  setHeatmapTileUrl: (heatmapTileUrl) => {
    try {
      getStorage()?.setItem('roadplan_heatmap_tile_url', heatmapTileUrl)
    } catch {
      // ignore
    }
    set({ heatmapTileUrl })
  },
  toggleLayer: (key) => set((s) => ({ [key]: !s[key] })),
  setActiveModal: (activeModal) => set({ activeModal }),
  setProject: (project) => {
    const previous = get().project
    const routingScopeChanged = previous?.filePath !== project.filePath ||
      JSON.stringify(previous?.privacyZones) !== JSON.stringify(project.privacyZones)
    projectRevision++
    legCache.clear()
    if (routingScopeChanged) {
      const clearReviews = (legs: RouteLeg[]) => legs.map((leg) => leg.review ?
        { ...leg, review: undefined, originalPath: undefined, selectedAlternativeId: undefined } : leg)
      const clearSnapshotReview = (snapshot: PlannerSnapshot) => ({ ...snapshot, legs: clearReviews(snapshot.legs) })
      set((state) => ({
        project,
        legs: clearReviews(state.legs),
        undoStack: state.undoStack.map(clearSnapshotReview),
        redoStack: state.redoStack.map(clearSnapshotReview)
      }))
      const pending = get().legs.flatMap((leg, index) => leg.isPending ? [index] : [])
      if (pending.length > 0) void recomputeLegsBatch(get, set, pending, { onlyCycling: false })
    } else {
      set({ project })
    }
  },
  addImportedTracks: (tracks) =>
    set((s) => ({ importedRawTracks: [...s.importedRawTracks, ...tracks] })),
  setSelectedSegmentId: (selectedSegmentId) => set({ selectedSegmentId }),
  setRoadCandidates: (roadCandidates) => set({ roadCandidates }),
  setHoverCoord: (hoverCoord) => set({ hoverCoord }),
  selectRouteAlternative: (legId, choiceId) => set((s) => {
    const leg = s.legs.find((item) => item.id === legId)
    if (!leg?.review || leg.isPending || leg.isDirectFallback || leg.selectedAlternativeId === choiceId) return s
    const path = choiceId ? leg.review.alternatives?.find((choice) => choice.id === choiceId)?.path : leg.originalPath
    if (!path) return s
    const risks = filterDismissedRisks(path.risks, currentDismissedRiskSet)
    const updated: RouteLeg = {
      ...leg, ...routeGeometry(path), risks,
      needsManualVerify: needsVerification(path, leg.mode, risks),
      originalPath: choiceId ? leg.originalPath ?? routeGeometry(leg) : undefined,
      selectedAlternativeId: choiceId
    }
    const legs = s.legs.map((item) => item === leg ? updated : item)
    return { legs, cuePoints: syncCueDistances(s.cuePoints, legs), focusedRisk: null,
      undoStack: [...s.undoStack.slice(-24), createSnapshot(s)], redoStack: [] }
  }),
  focusRiskSegment: (legIndex, risk) => {
    const s = get()
    const span = resolveRiskDistanceSpan(s.legs, legIndex, risk)
    riskFocusSeqCounter += 1
    set({
      showElevationDrawer: true,
      focusedRisk: {
        focusSeq: riskFocusSeqCounter,
        legIndex,
        kind: risk.kind,
        label: risk.label,
        startDistM: span.startDistM,
        endDistM: span.endDistM,
        midLon: span.midLon,
        midLat: span.midLat,
        maxGradePct: risk.maxGradePct
      }
    })
  },
  clearFocusedRisk: () => set({ focusedRisk: null }),
  dismissLegRisk: (legIndex, risk) => {
    if (risk.access) return
    const key = computeRiskKey(risk)
    if (!currentDismissedRiskSet.has(key)) {
      currentDismissedRiskKeys = [...currentDismissedRiskKeys, key].slice(-DISMISSED_RISKS_MAX)
      currentDismissedRiskSet = new Set(currentDismissedRiskKeys)
      saveDismissedRiskKeys(currentDismissedRiskKeys)
    }

    set((curr) => {
      const target = curr.legs[legIndex]
      if (!target) {
        return { dismissedRiskKeys: currentDismissedRiskKeys }
      }
      const baseRisks =
        target.risks !== undefined ? target.risks : detectSteepGradeRisks(target.coordinates)
      const targetStart = risk.coordinates[0]
      let removedOnce = false
      const nextRisks = baseRisks.filter((r) => {
        if (removedOnce) return true
        const rStart = r.coordinates[0]
        const same =
          r.kind === risk.kind &&
          r.label === risk.label &&
          r.distanceM === risk.distanceM &&
          (!targetStart ||
            !rStart ||
            (Math.abs(rStart[0] - targetStart[0]) < 1e-6 &&
              Math.abs(rStart[1] - targetStart[1]) < 1e-6))
        if (same) {
          removedOnce = true
          return false
        }
        return true
      })
      const nextLegs = [...curr.legs]
      nextLegs[legIndex] = {
        ...target,
        risks: nextRisks,
        needsManualVerify: needsVerification(target, target.mode, nextRisks)
      }
      const focusedMatches =
        curr.focusedRisk &&
        curr.focusedRisk.legIndex === legIndex &&
        curr.focusedRisk.kind === risk.kind &&
        curr.focusedRisk.label === risk.label
      return {
        legs: nextLegs,
        dismissedRiskKeys: currentDismissedRiskKeys,
        focusedRisk: focusedMatches ? null : curr.focusedRisk
      }
    })
  },
  restoreDismissedRisks: async () => {
    currentDismissedRiskKeys = []
    currentDismissedRiskSet = new Set()
    saveDismissedRiskKeys([])
    legCache.clear()

    set((curr) => {
      const updatedLegs = curr.legs.map((leg) => {
        if (leg.coordinates.length < 2) return leg
        const nonSteep = (leg.risks ?? []).filter((r) => r.kind !== 'steep')
        const steep = detectSteepGradeRisks(leg.coordinates)
        const combined = [...nonSteep, ...steep]
        return {
          ...leg,
          risks: combined.length > 0 ? combined : undefined
        }
      })
      return {
        dismissedRiskKeys: [],
        legs: updatedLegs
      }
    })

    await recomputeLegsBatch(get, set, 'all', {
      onlyCycling: true,
      skipLockedLongVia: true,
      bypassCache: true,
      surfaceWarningToast: false
    })
    get().pushToast('已恢复全部已消除警示', 'info')
  },
  setBRouterStatus: (brouterStatus) => set({ brouterStatus }),
  setLastAuditReport: (lastAuditReport) => set({ lastAuditReport }),
  setDrawingPrivacyPolygon: (isDrawingPrivacyPolygon) => set({ isDrawingPrivacyPolygon }),
  setDrawingFreehand: (isDrawingFreehand) => set({ isDrawingFreehand }),

  pushToast: (message, type = 'info') => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    set((s) => {
      // Deduplicate identical active toast messages and keep at most 4 visible toasts
      const filtered = s.toasts.filter((t) => t.message !== message)
      return { toasts: [...filtered.slice(-3), { id, message, type }] }
    })
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
    }, 4500)
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  setSearchResults: (searchResults) =>
    set({
      searchResults,
      selectedSearchId: searchResults.length > 0 ? searchResults[0].id : null
    }),
  setSelectedSearchId: (selectedSearchId) => set({ selectedSearchId }),
  clearSearch: () => set({ searchResults: [], selectedSearchId: null }),
  setAmapKey: (amapKey) => {
    getStorage()?.setItem('roadplan_amap_key', amapKey)
    legCache.clear()
    set({ amapKey })
  },
  addSearchHistory: (query, place) => {
    const q = query.trim()
    if (!q && !place) return
    const item: SearchHistoryItem = {
      id: `hist_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      query: q || place?.name || '',
      place,
      timestamp: Date.now()
    }
    const prev = get().searchHistory
    const filtered = prev.filter((h) => {
      if (place && h.place && h.place.id === place.id) return false
      return h.query.trim().toLowerCase() !== item.query.trim().toLowerCase()
    })
    const next = [item, ...filtered].slice(0, 15)
    saveSearchHistory(next)
    set({ searchHistory: next })
  },
  removeSearchHistoryItem: (id) => {
    const next = get().searchHistory.filter((h) => h.id !== id)
    saveSearchHistory(next)
    set({ searchHistory: next })
  },
  clearSearchHistory: () => {
    saveSearchHistory([])
    set({ searchHistory: [] })
  },
  setPendingInsertLegIndex: (pendingInsertLegIndex) => set({ pendingInsertLegIndex }),

  setRouteName: (routeName) => set({ routeName }),
  setDefaultRoutingMode: (defaultRoutingMode) => set({ defaultRoutingMode }),

  setClimbPreference: async (pref) => {
    const s = get()
    if (s.climbPreference === pref) return
    currentClimbPreference = pref
    saveClimbPreference(pref)
    set({ climbPreference: pref })

    const frontageLegs = s.legs.flatMap((leg, index) => leg.mode === 'cycle-frontage' ? [index] : [])
    await recomputeLegsBatch(get, set, frontageLegs, {
      onlyCycling: true,
      skipLockedLongVia: true,
      toastOnErrorPrefix: '切换地形偏好重算失败'
    })
  },

  addNogoPoint: async (lon, lat, label = '禁行绕开', radiusM = 120) => {
    const s = get()
    const item: NogoPoint = {
      id: `nogo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      lon,
      lat,
      radiusM,
      label
    }
    const nextNogos = [...s.nogoPoints, item]
    currentNogoPoints = nextNogos
    saveNogoPoints(nextNogos)
    legCache.clear()
    set({ nogoPoints: nextNogos })
    get().pushToast(`已标记禁行绕开区 (${radiusM}m)，正在自动绕行算路`, 'info')

    if (s.waypoints.length < 2 || s.legs.length === 0) return
    const detectRadiusM = Math.max(360, radiusM * 3)
    const targetIndices: number[] = []
    for (let i = 0; i < s.legs.length; i++) {
      const leg = s.legs[i]
      if (leg.mode !== 'cycle-frontage' && leg.mode !== 'cycle-main') continue
      if (leg.coordinates.some((c) => fastHaversineMeters(c[0], c[1], lon, lat) <= detectRadiusM)) {
        targetIndices.push(i)
      }
    }
    await recomputeLegsBatch(get, set, targetIndices, {
      onlyCycling: true,
      toastOnErrorPrefix: '禁行绕行重算失败',
      mapViaCoords: (leg) =>
        leg.viaCoords?.filter((v) => fastHaversineMeters(v[0], v[1], lon, lat) > radiusM * 1.25)
    })
  },

  removeNogoPoint: async (id) => {
    const s = get()
    const target = s.nogoPoints.find((n) => n.id === id)
    if (!target) return
    const nextNogos = s.nogoPoints.filter((n) => n.id !== id)
    currentNogoPoints = nextNogos
    saveNogoPoints(nextNogos)
    legCache.clear()
    set({ nogoPoints: nextNogos })

    if (s.waypoints.length < 2 || s.legs.length === 0) return
    const detectRadiusM = Math.max(2500, target.radiusM * 12)
    const targetIndices: number[] = []
    for (let i = 0; i < s.legs.length; i++) {
      const leg = s.legs[i]
      if (leg.mode !== 'cycle-frontage' && leg.mode !== 'cycle-main') continue
      if (leg.coordinates.some((c) => fastHaversineMeters(c[0], c[1], target.lon, target.lat) <= detectRadiusM)) {
        targetIndices.push(i)
      }
    }
    await recomputeLegsBatch(get, set, targetIndices, {
      onlyCycling: true,
      skipLockedLongVia: true,
      surfaceWarningToast: false
    })
  },

  clearNogoPoints: async () => {
    const s = get()
    if (s.nogoPoints.length === 0) return
    currentNogoPoints = []
    saveNogoPoints([])
    legCache.clear()
    set({ nogoPoints: [] })

    await recomputeLegsBatch(get, set, 'all', {
      onlyCycling: true,
      skipLockedLongVia: true,
      surfaceWarningToast: false
    })
  },

  addWaypoint: async (lon, lat, label) => {
    const s = get()
    const snap = createSnapshot(s)
    const wp: RouteWaypoint = {
      id: `wp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      lon,
      lat,
      label
    }
    const nextWps = [...s.waypoints, wp]

    if (nextWps.length < 2) {
      set({
        waypoints: nextWps,
        legs: [],
        undoStack: [...s.undoStack.slice(-24), snap],
        redoStack: []
      })
      return
    }

    const fromIndex = nextWps.length - 2
    const legMode = consumeWaypointMode(nextWps, fromIndex) ?? s.defaultRoutingMode
    const fromWp = nextWps[fromIndex]
    const cached = getCachedLeg(fromWp, wp, nextWps.length - 2, nextWps.length - 1, legMode)
    if (cached) {
      const nextLegs = reindexLegs([...s.legs, cached], nextWps)
      set({
        waypoints: nextWps,
        legs: nextLegs,
        cuePoints: syncCueDistances(s.cuePoints, nextLegs),
        undoStack: [...s.undoStack.slice(-24), snap],
        redoStack: []
      })
      return
    }

    const legId = nextLegId(`leg_${fromWp.id}_${wp.id}`)
    const pendingLeg = buildPendingLeg(legId, fromWp, wp, nextWps.length - 2, nextWps.length - 1, legMode)
    const token = beginLegJob(legId)

    set({
      waypoints: nextWps,
      legs: reindexLegs([...s.legs, pendingLeg], nextWps),
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: [],
      isRouting: activeLegTokens.size > 0
    })

    try {
      const resolved = await computeLeg(
        fromWp,
        wp,
        nextWps.length - 2,
        nextWps.length - 1,
        legMode,
        undefined,
        legId,
        `leg:${fromWp.id}->${wp.id}`
      )
      if (resolved.aborted || !isLegJobActive(legId, token)) return
      if (resolved.warning) get().pushToast(resolved.warning, 'warning')
      set((curr) => {
        const idx = curr.legs.findIndex((l) => l.id === legId)
        if (idx === -1) return curr
        const nextLegs = [...curr.legs]
        nextLegs[idx] = { ...resolved, isPending: undefined, fromIndex: idx, toIndex: idx + 1 }
        return {
          legs: nextLegs,
          cuePoints: syncCueDistances(curr.cuePoints, nextLegs)
        }
      })
    } catch (err) {
      get().pushToast(`算路失败: ${(err as Error).message}`, 'error')
    } finally {
      finishLegJob(legId, token)
      set({ isRouting: activeLegTokens.size > 0 })
    }
  },

  moveWaypoint: async (index, lon, lat) => {
    const s = get()
    if (index < 0 || index >= s.waypoints.length) return
    const snap = createSnapshot(s)
    const nextWps = s.waypoints.map((w, i) => (i === index ? { ...w, lon, lat } : w))

    const prevExisting = index > 0 ? s.legs[index - 1] : undefined
    const nextExisting = index < nextWps.length - 1 ? s.legs[index] : undefined
    const nextLegs = [...s.legs]
    const lastVia = prevExisting?.viaCoords?.at(-1)
    const firstVia = nextExisting?.viaCoords?.[0]
    const prefix = prevExisting && lastVia && prevExisting.coordinates.length >= 2
      ? sliceLegGeometry(prevExisting, 0, prevExisting.isPending
        ? (prevExisting.parts?.at(-1)?.endIndex ?? 0)
        : findClosestCoordIndex(prevExisting.coordinates, lastVia))
      : undefined
    const suffix = nextExisting && firstVia && nextExisting.coordinates.length >= 2
      ? sliceLegGeometry(nextExisting, nextExisting.isPending
        ? (nextExisting.parts?.[0]?.startIndex ?? nextExisting.coordinates.length - 1)
        : findClosestCoordIndex(nextExisting.coordinates, firstVia), nextExisting.coordinates.length - 1)
      : undefined
    let prevLegId = ''
    let nextLegIdStr = ''
    let prevToken = 0
    let nextToken = 0

    if (index > 0) {
      if (prevExisting) cancelLegJob(prevExisting.id)
      const mode = prevExisting?.mode ?? s.defaultRoutingMode
      prevLegId = nextLegId(`leg_${nextWps[index - 1].id}_${nextWps[index].id}`)
      const pending = buildPendingLeg(prevLegId, nextWps[index - 1], nextWps[index], index - 1, index, mode, prevExisting?.viaCoords)
      if (prefix && prefix.coordinates.length >= 2) {
        Object.assign(pending, prefix, { coordinates: [...prefix.coordinates, [lon, lat]] })
      }
      nextLegs[index - 1] = pending
      prevToken = beginLegJob(prevLegId)
    }

    if (index < nextWps.length - 1) {
      if (nextExisting) cancelLegJob(nextExisting.id)
      const mode = nextExisting?.mode ?? s.defaultRoutingMode
      nextLegIdStr = nextLegId(`leg_${nextWps[index].id}_${nextWps[index + 1].id}`)
      const pending = buildPendingLeg(nextLegIdStr, nextWps[index], nextWps[index + 1], index, index + 1, mode, nextExisting?.viaCoords)
      if (suffix && suffix.coordinates.length >= 2) {
        Object.assign(pending, suffix, {
          coordinates: [[lon, lat], ...suffix.coordinates],
          parts: suffix.parts?.map((part) => ({ ...part, startIndex: part.startIndex + 1, endIndex: part.endIndex + 1 }))
        })
      }
      nextLegs[index] = pending
      nextToken = beginLegJob(nextLegIdStr)
    }

    const reindexedNow = reindexLegs(nextLegs, nextWps)
    set({
      waypoints: nextWps,
      legs: reindexedNow,
      cuePoints: prevLegId || nextLegIdStr ? s.cuePoints : syncCueDistances(s.cuePoints, reindexedNow),
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: [],
      isRouting: activeLegTokens.size > 0
    })

    const tasks: Promise<void>[] = []

    if (prevLegId) {
      const fromWp = nextWps[index - 1]
      const toWp = nextWps[index]
      const prevSlotKey = `leg:${fromWp.id}->${toWp.id}`
      const mode = prevExisting?.mode ?? s.defaultRoutingMode
      tasks.push(
        (async () => {
          try {
            let resolved: RouteLeg & { aborted?: boolean }
            if (lastVia && prefix && prefix.coordinates.length >= 2) {
              // Fast tail splice: only recompute segment after last viaCoord so merged prefix never collapses
              const viaWp = { ...fromWp, lon: lastVia[0], lat: lastVia[1] }
              const tailRes = await computeLeg(viaWp, toWp, index - 1, index, mode, undefined, undefined, prevSlotKey)
              if (tailRes.aborted || !isLegJobActive(prevLegId, prevToken)) return
              resolved = buildLegFromPrecomputedCoords(
                fromWp,
                toWp,
                index - 1,
                index,
                mode,
                joinLegGeometry([prefix, tailRes], mode),
                prevExisting?.viaCoords,
                prevLegId
              )
            } else {
              resolved = await computeLeg(
                fromWp,
                toWp,
                index - 1,
                index,
                mode,
                prevExisting?.viaCoords,
                prevLegId,
                prevSlotKey
              )
              if (resolved.aborted || !isLegJobActive(prevLegId, prevToken)) return
            }
            if (resolved.warning) get().pushToast(resolved.warning, 'warning')
            if (!isLegJobActive(prevLegId, prevToken)) return
            set((curr) => {
              const li = curr.legs.findIndex((l) => l.id === prevLegId)
              if (li === -1) return curr
              const updated = [...curr.legs]
              updated[li] = { ...resolved, isPending: undefined, fromIndex: li, toIndex: li + 1 }
              return { legs: updated, cuePoints: syncCueDistances(curr.cuePoints, updated) }
            })
          } catch (err) {
            get().pushToast(`重算前置路段失败: ${(err as Error).message}`, 'error')
          } finally {
            finishLegJob(prevLegId, prevToken)
            set({ isRouting: activeLegTokens.size > 0 })
          }
        })()
      )
    }

    if (nextLegIdStr) {
      const fromWp = nextWps[index]
      const toWp = nextWps[index + 1]
      const nextSlotKey = `leg:${fromWp.id}->${toWp.id}`
      const mode = nextExisting?.mode ?? s.defaultRoutingMode
      tasks.push(
        (async () => {
          try {
            let resolved: RouteLeg & { aborted?: boolean }
            if (firstVia && suffix && suffix.coordinates.length >= 2) {
              // Fast head splice: only recompute segment before first viaCoord
              const viaWp = { ...toWp, lon: firstVia[0], lat: firstVia[1] }
              const headRes = await computeLeg(fromWp, viaWp, index, index + 1, mode, undefined, undefined, nextSlotKey)
              if (headRes.aborted || !isLegJobActive(nextLegIdStr, nextToken)) return
              resolved = buildLegFromPrecomputedCoords(
                fromWp,
                toWp,
                index,
                index + 1,
                mode,
                joinLegGeometry([headRes, suffix], mode),
                nextExisting?.viaCoords,
                nextLegIdStr
              )
            } else {
              resolved = await computeLeg(
                fromWp,
                toWp,
                index,
                index + 1,
                mode,
                nextExisting?.viaCoords,
                nextLegIdStr,
                nextSlotKey
              )
              if (resolved.aborted || !isLegJobActive(nextLegIdStr, nextToken)) return
            }
            if (resolved.warning) get().pushToast(resolved.warning, 'warning')
            if (!isLegJobActive(nextLegIdStr, nextToken)) return
            set((curr) => {
              const li = curr.legs.findIndex((l) => l.id === nextLegIdStr)
              if (li === -1) return curr
              const updated = [...curr.legs]
              updated[li] = { ...resolved, isPending: undefined, fromIndex: li, toIndex: li + 1 }
              return { legs: updated, cuePoints: syncCueDistances(curr.cuePoints, updated) }
            })
          } catch (err) {
            get().pushToast(`重算后续路段失败: ${(err as Error).message}`, 'error')
          } finally {
            finishLegJob(nextLegIdStr, nextToken)
            set({ isRouting: activeLegTokens.size > 0 })
          }
        })()
      )
    }

    await Promise.all(tasks)
  },

  reorderWaypoints: async (fromIndex, toIndex) => {
    const s = get()
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= s.waypoints.length ||
      toIndex >= s.waypoints.length
    ) {
      return
    }
    const snap = createSnapshot(s)
    const nextWps = [...s.waypoints]
    const [moved] = nextWps.splice(fromIndex, 1)
    nextWps.splice(toIndex, 0, moved)

    if (nextWps.length < 2) {
      set({
        waypoints: nextWps,
        legs: [],
        pendingInsertLegIndex: null,
        undoStack: [...s.undoStack.slice(-24), snap],
        redoStack: [],
        isRouting: activeLegTokens.size > 0
      })
      return
    }

    const existingByPair = new Map<string, RouteLeg>()
    const departureModes = new Map<string, RoutingMode>()
    s.legs.forEach((l, i) => {
      const fId = l.fromWaypointId ?? s.waypoints[i]?.id
      const tId = l.toWaypointId ?? s.waypoints[i + 1]?.id
      if (fId && tId) existingByPair.set(`${fId}->${tId}`, l)
      if (fId) departureModes.set(fId, l.mode)
    })

    const nextLegs: RouteLeg[] = new Array(nextWps.length - 1)
    const pendingJobs: {
      idx: number
      legId: string
      token: number
      from: RouteWaypoint
      to: RouteWaypoint
      mode: RoutingMode
    }[] = []

    for (let i = 0; i < nextWps.length - 1; i++) {
      const pairKey = `${nextWps[i].id}->${nextWps[i + 1].id}`
      const reused = existingByPair.get(pairKey)
      if (reused) {
        nextLegs[i] = { ...reused, fromIndex: i, toIndex: i + 1 }
      } else {
        const mode = consumeWaypointMode(nextWps, i) ?? departureModes.get(nextWps[i].id) ?? s.defaultRoutingMode
        const cached = getCachedLeg(nextWps[i], nextWps[i + 1], i, i + 1, mode)
        if (cached) {
          nextLegs[i] = cached
        } else {
          const lid = nextLegId(`leg_${nextWps[i].id}_${nextWps[i + 1].id}`)
          nextLegs[i] = buildPendingLeg(lid, nextWps[i], nextWps[i + 1], i, i + 1, mode)
          const token = beginLegJob(lid)
          pendingJobs.push({ idx: i, legId: lid, token, from: nextWps[i], to: nextWps[i + 1], mode })
        }
      }
    }

    const reindexed = reindexLegs(nextLegs, nextWps)
    set({
      waypoints: nextWps,
      legs: reindexed,
      cuePoints: pendingJobs.length === 0 ? syncCueDistances(s.cuePoints, reindexed) : s.cuePoints,
      pendingInsertLegIndex: null,
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: [],
      isRouting: activeLegTokens.size > 0
    })

    if (pendingJobs.length === 0) return

    try {
      for (let cursor = 0; cursor < pendingJobs.length; cursor += 2) {
        const batch = pendingJobs.slice(cursor, cursor + 2)
        await Promise.all(
          batch.map(async (job) => {
            try {
              const resolved = await computeLeg(
                job.from,
                job.to,
                job.idx,
                job.idx + 1,
                job.mode,
                undefined,
                job.legId
              )
              if (resolved.aborted || !isLegJobActive(job.legId, job.token)) return
              set((curr) => {
                const li = curr.legs.findIndex((l) => l.id === job.legId)
                if (li === -1) return curr
                const updated = [...curr.legs]
                updated[li] = { ...resolved, isPending: undefined, fromIndex: li, toIndex: li + 1 }
                return { legs: updated, cuePoints: syncCueDistances(curr.cuePoints, updated) }
              })
            } finally {
              finishLegJob(job.legId, job.token)
              set({ isRouting: activeLegTokens.size > 0 })
            }
          })
        )
      }
    } catch (err) {
      get().pushToast(`互换点位重算失败: ${(err as Error).message}`, 'error')
    }
  },

  insertWaypointAtLeg: async (legIndex, lon, lat, label) => {
    const s = get()
    if (legIndex < 0 || legIndex >= s.legs.length) return null
    const snap = createSnapshot(s)
    const existingLeg = s.legs[legIndex]
    const mode = existingLeg.mode
    cancelLegJob(existingLeg.id)

    const origFrom = s.waypoints[legIndex]
    const origTo = s.waypoints[legIndex + 1]
    if (origFrom && origTo) {
      void getRoadPlanApi().cancelRoute?.(`leg:${origFrom.id}->${origTo.id}`)
    }

    const wp: RouteWaypoint = {
      id: `wp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      lon,
      lat,
      label
    }
    const nextWps = [...s.waypoints]
    nextWps.splice(legIndex + 1, 0, wp)
    const fromWp = nextWps[legIndex]
    const toWp = nextWps[legIndex + 2]

    const coords = existingLeg.coordinates
    const projection = computeDistanceAlongRouteMeters([existingLeg], lon, lat)
    const viaA: [number, number][] = []
    const viaB: [number, number][] = []
    for (const v of existingLeg.viaCoords ?? []) {
      const distance = computeDistanceAlongRouteMeters([existingLeg], v[0], v[1]).distanceM
      if (distance < projection.distanceM) viaA.push(v)
      else if (distance > projection.distanceM) viaB.push(v)
    }
    const viaAArg = viaA.length > 0 ? viaA : undefined
    const viaBArg = viaB.length > 0 ? viaB : undefined

    // On-route insertion keeps the surveyed geometry and its audit evidence.
    if (!existingLeg.isPending && !existingLeg.isDirectFallback &&
        projection.distanceM > 1 && projection.distanceM < computeGeodesicLengthMeters(coords) - 1 &&
        fastHaversineMeters(projection.snappedLon, projection.snappedLat, lon, lat) <= 80) {
      const { segmentEndIndex, fraction } = projection
      const splitIdx = fraction === 0 ? segmentEndIndex - 1 : segmentEndIndex
      const splitPt = fraction === 0 || fraction === 1 ? coords[splitIdx]
        : interpolateRouteCoordinate(coords[splitIdx - 1], coords[splitIdx], fraction)
      const sampledLeg = fraction > 0 && fraction < 1 ? {
        ...existingLeg,
        coordinates: [...coords.slice(0, splitIdx), splitPt, ...coords.slice(splitIdx)],
        parts: existingLeg.parts?.map((part) => ({
          ...part,
          startIndex: part.startIndex + Number(part.startIndex >= splitIdx),
          endIndex: part.endIndex + Number(part.endIndex >= splitIdx)
        }))
      } : existingLeg
      wp.lon = splitPt[0]
      wp.lat = splitPt[1]
      const legA = buildLegFromPrecomputedCoords(fromWp, wp, legIndex, legIndex + 1, mode, sliceLegGeometry(sampledLeg, 0, splitIdx), viaAArg)
      const legB = buildLegFromPrecomputedCoords(wp, toWp, legIndex + 1, legIndex + 2, mode, sliceLegGeometry(sampledLeg, splitIdx, sampledLeg.coordinates.length - 1), viaBArg)

      const initLegs = [...s.legs]
      initLegs.splice(legIndex, 1, legA, legB)
      const reindexed = reindexLegs(initLegs, nextWps)
      set({
        waypoints: nextWps,
        legs: reindexed,
        cuePoints: syncCueDistances(s.cuePoints, reindexed),
        pendingInsertLegIndex: null,
        undoStack: [...s.undoStack.slice(-24), snap],
        redoStack: [],
        isRouting: activeLegTokens.size > 0
      })
      return { waypointId: wp.id, index: legIndex + 1 }
    }

    const legIdA = nextLegId(`leg_${fromWp.id}_${wp.id}`)
    const legIdB = nextLegId(`leg_${wp.id}_${toWp.id}`)
    const pendingA = buildPendingLeg(legIdA, fromWp, wp, legIndex, legIndex + 1, mode, viaAArg)
    const pendingB = buildPendingLeg(legIdB, wp, toWp, legIndex + 1, legIndex + 2, mode, viaBArg)
    const tokenA = beginLegJob(legIdA)
    const tokenB = beginLegJob(legIdB)

    const initLegs = [...s.legs]
    initLegs.splice(legIndex, 1, pendingA, pendingB)

    set({
      waypoints: nextWps,
      legs: reindexLegs(initLegs, nextWps),
      pendingInsertLegIndex: null,
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: [],
      isRouting: activeLegTokens.size > 0
    })

    const resolveHalf = async (
      from: RouteWaypoint,
      to: RouteWaypoint,
      iFrom: number,
      targetLegId: string,
      targetToken: number,
      viaArg: [number, number][] | undefined
    ) => {
      try {
        const resolved = await computeLeg(
          from,
          to,
          iFrom,
          iFrom + 1,
          mode,
          viaArg,
          targetLegId,
          `leg:${from.id}->${to.id}`
        )
        if (resolved.aborted || !isLegJobActive(targetLegId, targetToken)) return
        if (resolved.warning) get().pushToast(resolved.warning, 'warning')
        set((curr) => {
          const li = curr.legs.findIndex((l) => l.id === targetLegId)
          if (li === -1) return curr
          const updated = [...curr.legs]
          updated[li] = { ...resolved, isPending: undefined, fromIndex: li, toIndex: li + 1 }
          return { legs: updated, cuePoints: syncCueDistances(curr.cuePoints, updated) }
        })
      } catch (err) {
        get().pushToast(`插入锚点重算失败: ${(err as Error).message}`, 'error')
      } finally {
        finishLegJob(targetLegId, targetToken)
        set({ isRouting: activeLegTokens.size > 0 })
      }
    }

    await Promise.all([
      resolveHalf(fromWp, wp, legIndex, legIdA, tokenA, viaAArg),
      resolveHalf(wp, toWp, legIndex + 1, legIdB, tokenB, viaBArg)
    ])
    return { waypointId: wp.id, index: legIndex + 1 }
  },

  setStartWaypoint: async (lon, lat, label) => {
    const s = get()
    set({ mode: 'planner' })
    if (s.waypoints.length === 0) {
      await get().addWaypoint(lon, lat, label)
      return
    }
    const snap = createSnapshot(s)
    const wp: RouteWaypoint = {
      id: `wp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      lon,
      lat,
      label
    }
    const nextWps = [wp, ...s.waypoints.slice(1)]
    if (nextWps.length < 2) {
      set({
        waypoints: nextWps,
        legs: [],
        undoStack: [...s.undoStack.slice(-24), snap],
        redoStack: []
      })
      return
    }

    const oldFirst = s.legs[0]
    if (oldFirst) cancelLegJob(oldFirst.id)
    const mode = oldFirst?.mode ?? s.defaultRoutingMode
    const firstLegId = nextLegId(`leg_${wp.id}_${nextWps[1].id}`)
    const pendingFirst = buildPendingLeg(firstLegId, wp, nextWps[1], 0, 1, mode, oldFirst?.viaCoords)
    const firstToken = beginLegJob(firstLegId)

    set({
      waypoints: nextWps,
      legs: reindexLegs([pendingFirst, ...s.legs.slice(1)], nextWps),
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: [],
      isRouting: activeLegTokens.size > 0
    })

    try {
      const resolved = await computeLeg(wp, nextWps[1], 0, 1, mode, oldFirst?.viaCoords, firstLegId)
      if (resolved.aborted || !isLegJobActive(firstLegId, firstToken)) return
      set((curr) => {
        const li = curr.legs.findIndex((l) => l.id === firstLegId)
        if (li === -1) return curr
        const updated = [...curr.legs]
        updated[li] = { ...resolved, isPending: undefined, fromIndex: li, toIndex: li + 1 }
        return { legs: updated, cuePoints: syncCueDistances(curr.cuePoints, updated) }
      })
    } catch (err) {
      get().pushToast(`重算起点路段失败: ${(err as Error).message}`, 'error')
    } finally {
      finishLegJob(firstLegId, firstToken)
      set({ isRouting: activeLegTokens.size > 0 })
    }
  },

  insertViaWaypoint: async (lon, lat, label) => {
    const s = get()
    set({ mode: 'planner' })
    if (s.waypoints.length < 2 || s.legs.length === 0) {
      await get().addWaypoint(lon, lat, label)
      return
    }
    await get().insertWaypointAtLeg(s.legs.length - 1, lon, lat, label)
  },

  setEndWaypoint: async (lon, lat, label) => {
    set({ mode: 'planner' })
    await get().addWaypoint(lon, lat, label)
  },

  removeWaypoint: async (index) => {
    const s = get()
    if (index < 0 || index >= s.waypoints.length) return
    const snap = createSnapshot(s)
    const nextWps = s.waypoints.filter((_, i) => i !== index)

    // Case 1: fewer than 2 waypoints left -> 0 routing calls
    if (nextWps.length < 2) {
      clearAllLegJobs()
      void getRoadPlanApi().cancelRoute?.()
      set({
        waypoints: nextWps,
        legs: [],
        pendingInsertLegIndex: null,
        undoStack: [...s.undoStack.slice(-24), snap],
        redoStack: [],
        isRouting: false
      })
      return
    }

    // Case 2: deleted start waypoint -> O(1) drop first leg, 0 routing calls
    if (index === 0) {
      const dropped = s.legs[0]
      if (dropped) {
        cancelLegJob(dropped.id)
        if (s.waypoints[0] && s.waypoints[1]) {
          void getRoadPlanApi().cancelRoute?.(`leg:${s.waypoints[0].id}->${s.waypoints[1].id}`)
        }
      }
      const nextLegs = reindexLegs(s.legs.slice(1), nextWps)
      set({
        waypoints: nextWps,
        legs: nextLegs,
        cuePoints: syncCueDistances(s.cuePoints, nextLegs),
        pendingInsertLegIndex: null,
        undoStack: [...s.undoStack.slice(-24), snap],
        redoStack: [],
        isRouting: activeLegTokens.size > 0
      })
      return
    }

    // Case 3: deleted end waypoint -> O(1) drop last leg, 0 routing calls
    if (index === s.waypoints.length - 1) {
      const dropped = s.legs[s.legs.length - 1]
      if (dropped) {
        cancelLegJob(dropped.id)
        const n = s.waypoints.length
        if (s.waypoints[n - 2] && s.waypoints[n - 1]) {
          void getRoadPlanApi().cancelRoute?.(`leg:${s.waypoints[n - 2].id}->${s.waypoints[n - 1].id}`)
        }
      }
      const nextLegs = reindexLegs(s.legs.slice(0, -1), nextWps)
      set({
        waypoints: nextWps,
        legs: nextLegs,
        cuePoints: syncCueDistances(s.cuePoints, nextLegs),
        pendingInsertLegIndex: null,
        undoStack: [...s.undoStack.slice(-24), snap],
        redoStack: [],
        isRouting: activeLegTokens.size > 0
      })
      return
    }

    // Case 4: deleted middle waypoint -> keep ALL other legs untouched, bridge ONLY (index-1 -> index)
    const beforeLegs = s.legs.slice(0, index - 1)
    const afterLegs = s.legs.slice(index + 1)
    const prevLeg = s.legs[index - 1]
    const nextLeg = s.legs[index]
    if (prevLeg) cancelLegJob(prevLeg.id)
    if (nextLeg) cancelLegJob(nextLeg.id)
    if (s.waypoints[index - 1] && s.waypoints[index]) {
      void getRoadPlanApi().cancelRoute?.(`leg:${s.waypoints[index - 1].id}->${s.waypoints[index].id}`)
    }
    if (s.waypoints[index] && s.waypoints[index + 1]) {
      void getRoadPlanApi().cancelRoute?.(`leg:${s.waypoints[index].id}->${s.waypoints[index + 1].id}`)
    }
    const bridgeMode = prevLeg?.mode ?? nextLeg?.mode ?? s.defaultRoutingMode
    const combinedVia: [number, number][] = [
      ...(prevLeg?.viaCoords ?? []),
      ...(nextLeg?.viaCoords ?? [])
    ]
    const viaArg = combinedVia.length > 0 ? combinedVia : undefined
    const fromWp = nextWps[index - 1]
    const toWp = nextWps[index]

    const cachedBridge = getCachedLeg(fromWp, toWp, index - 1, index, bridgeMode, viaArg)
    if (cachedBridge) {
      const nextLegs = reindexLegs([...beforeLegs, cachedBridge, ...afterLegs], nextWps)
      set({
        waypoints: nextWps,
        legs: nextLegs,
        cuePoints: syncCueDistances(s.cuePoints, nextLegs),
        pendingInsertLegIndex: null,
        undoStack: [...s.undoStack.slice(-24), snap],
        redoStack: [],
        isRouting: activeLegTokens.size > 0
      })
      return
    }

    const bridgeLegId = nextLegId(`leg_bridge_${fromWp.id}_${toWp.id}`)
    const placeholderLeg = buildPendingLeg(bridgeLegId, fromWp, toWp, index - 1, index, bridgeMode, viaArg)
    const bridgeToken = beginLegJob(bridgeLegId)

    set({
      waypoints: nextWps,
      legs: reindexLegs([...beforeLegs, placeholderLeg, ...afterLegs], nextWps),
      pendingInsertLegIndex: null,
      focusedRisk: null,
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: [],
      isRouting: activeLegTokens.size > 0
    })

    try {
      const bridgeLeg = await computeLeg(fromWp, toWp, index - 1, index, bridgeMode, viaArg, bridgeLegId)
      if (bridgeLeg.aborted || !isLegJobActive(bridgeLegId, bridgeToken)) return
      if (bridgeLeg.warning) get().pushToast(bridgeLeg.warning, 'warning')
      set((curr) => {
        const li = curr.legs.findIndex((l) => l.id === bridgeLegId)
        if (li === -1) return curr
        const updated = [...curr.legs]
        updated[li] = { ...bridgeLeg, isPending: undefined, fromIndex: li, toIndex: li + 1 }
        return {
          legs: updated,
          cuePoints: syncCueDistances(curr.cuePoints, updated)
        }
      })
    } catch (err) {
      get().pushToast(`删除点位重算连接段失败: ${(err as Error).message}`, 'error')
    } finally {
      finishLegJob(bridgeLegId, bridgeToken)
      set({ isRouting: activeLegTokens.size > 0 })
    }
  },

  setWaypointMode: async (index, mode) => {
    const s = get()
    const wp = s.waypoints[index]
    if (!wp) return
    if (s.legs[index]) {
      if (mode && s.legs[index].mode !== mode) await get().setLegMode(index, mode)
      return
    }
    if (index !== s.waypoints.length - 1 || wp.nextMode === mode) return
    const waypoints = s.waypoints.map((point, i) => i === index ? { ...point, nextMode: mode } : point)
    set({ waypoints, undoStack: [...s.undoStack.slice(-24), createSnapshot(s)], redoStack: [] })
  },

  isLegRouting: (legId) => activeLegTokens.has(legId),
  retryLeg: async (legId) => {
    const index = get().legs.findIndex((leg) => leg.id === legId)
    if (index < 0 || activeLegTokens.has(legId)) return
    await recomputeLegsBatch(get, set, [index], {
      onlyCycling: false, bypassCache: true, refreshInPlace: true, surfaceWarningToast: false,
      toastOnErrorPrefix: '本段重算失败',
      mapViaCoords: (leg) => leg.viaCoords ?? (leg.mode === 'freehand' || leg.mode === 'ferry'
        ? leg.coordinates.slice(1, -1).map(([x, y]) => [x, y]) : undefined)
    })
  },
  setLegMode: async (legIndex, mode) => {
    const s = get()
    if (legIndex < 0 || legIndex >= s.legs.length) return
    const existing = s.legs[legIndex]
    if (existing.mode === mode) return get().retryLeg(existing.id)
    const fromWp = s.waypoints[legIndex]
    const toWp = s.waypoints[legIndex + 1]
    if (!fromWp || !toWp) return

    cancelLegJob(existing.id)
    const targetLegId = nextLegId(`leg_mode_${fromWp.id}_${toWp.id}`)
    set((curr) => ({
      legs: curr.legs.map((l, i) => (i === legIndex ? { ...l, id: targetLegId, mode, review: undefined,
        originalPath: undefined, selectedAlternativeId: undefined } : l)),
      undoStack: [...curr.undoStack.slice(-24), createSnapshot(curr)], redoStack: [],
      focusedRisk: null
    }))

    await recomputeLegsBatch(get, set, [legIndex], {
      onlyCycling: false,
      overrideMode: mode,
      bypassCache: Boolean(existing.review || existing.isDirectFallback || existing.isPending || existing.auditIncomplete || existing.warning),
      toastOnErrorPrefix: '切换模式重算失败'
    })
  },

  mergeLegs: (startLegIndex, endLegIndex) => {
    const s = get()
    if (
      startLegIndex < 0 ||
      endLegIndex >= s.legs.length ||
      startLegIndex >= endLegIndex
    ) {
      return false
    }
    const slice = s.legs.slice(startLegIndex, endLegIndex + 1)
    if (slice.some((leg) => leg.isPending || activeLegTokens.has(leg.id) || leg.isDirectFallback)) {
      s.pushToast('请先完成所选分段的算路或重试直连段', 'warning')
      return false
    }
    if (slice.some((leg) => leg.mode !== slice[0].mode)) {
      s.pushToast('请选择连续且模式相同的分段进行合并', 'warning')
      return false
    }
    const snap = createSnapshot(s)
    const viaCoords: [number, number][] = []
    for (let k = 0; k < slice.length; k++) {
      const leg = slice[k]
      if (leg.viaCoords && leg.viaCoords.length > 0) {
        for (const v of leg.viaCoords) viaCoords.push(v)
      }
      if (k < slice.length - 1) {
        const absorbedWp = s.waypoints[startLegIndex + k + 1]
        if (absorbedWp) viaCoords.push([absorbedWp.lon, absorbedWp.lat])
      }
    }
    const fromWp = s.waypoints[startLegIndex]
    const toWp = s.waypoints[endLegIndex + 1]
    const mode = slice[0].mode
    const mergedLeg = buildLegFromPrecomputedCoords(
      fromWp, toWp, startLegIndex, startLegIndex + 1, mode, joinLegGeometry(slice, mode),
      viaCoords, nextLegId('leg_merged')
    )

    const nextWps = [...s.waypoints]
    nextWps.splice(startLegIndex + 1, endLegIndex - startLegIndex)

    const nextLegs = [...s.legs]
    nextLegs.splice(startLegIndex, endLegIndex - startLegIndex + 1, mergedLeg)

    const reindexed = reindexLegs(nextLegs, nextWps)
    set({
      waypoints: nextWps,
      legs: reindexed,
      cuePoints: syncCueDistances(s.cuePoints, reindexed),
      pendingInsertLegIndex: null,
      focusedRisk: null,
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: []
    })
    return true
  },

  reverseRoute: async () => {
    const s = get()
    if (s.waypoints.length < 2) return
    const snap = createSnapshot(s)
    const nextWps = [...s.waypoints].reverse()
    // Reversing keeps the chosen modes of the existing physical legs.
    consumeWaypointMode(nextWps, 0)
    const reversedPending: RouteLeg[] = []

    for (let i = 0; i < nextWps.length - 1; i++) {
      const oldLeg = s.legs[s.legs.length - 1 - i]
      const mode = oldLeg?.mode ?? s.defaultRoutingMode
      const revVia = oldLeg?.viaCoords ? [...oldLeg.viaCoords].reverse() : undefined
      const lid = nextLegId(`leg_rev_${nextWps[i].id}_${nextWps[i + 1].id}`)
      reversedPending.push(buildPendingLeg(lid, nextWps[i], nextWps[i + 1], i, i + 1, mode, revVia))
    }

    set({
      waypoints: nextWps,
      legs: reindexLegs(reversedPending, nextWps),
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: []
    })

    await recomputeLegsBatch(get, set, 'all', {
      onlyCycling: false,
      skipLockedLongVia: false,
      surfaceWarningToast: false
    })
  },

  clearRoute: () => {
    const s = get()
    if (s.waypoints.length === 0) return
    clearAllLegJobs()
    void getRoadPlanApi().cancelRoute?.()
    const snap = createSnapshot(s)
    set({
      waypoints: [],
      legs: [],
      cuePoints: [],
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: [],
      focusedRisk: null,
      isRouting: false
    })
  },

  addCuePoint: (cp) => {
    const s = get()
    const snap = createSnapshot(s)
    const computedDist =
      typeof cp.distanceM === 'number'
        ? cp.distanceM
        : projectOnCompletedRoute(s.legs, cp.lon, cp.lat)?.distanceM ?? 0

    const newCp: CuePoint = {
      id: `cue_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      name: cp.name,
      type: cp.type,
      lon: cp.lon,
      lat: cp.lat,
      distanceM: Math.round(computedDist)
    }
    const nextCues = [...s.cuePoints, newCp].sort((a, b) => a.distanceM - b.distanceM)
    set({
      cuePoints: nextCues,
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: []
    })
  },

  updateCuePoint: (id, patch) => {
    const s = get()
    const snap = createSnapshot(s)
    const nextCues = s.cuePoints
      .map((c) => (c.id === id ? { ...c, ...patch } : c))
      .sort((a, b) => a.distanceM - b.distanceM)
    set({
      cuePoints: nextCues,
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: []
    })
  },

  removeCuePoint: (id) =>
    set((s) => ({ cuePoints: s.cuePoints.filter((c) => c.id !== id) })),

  addFreehandLeg: (coords) => {
    if (coords.length < 2) return
    const s = get()
    const snap = createSnapshot(s)
    const start = coords[0]
    const end = coords[coords.length - 1]
    const ts = Date.now()
    const rand = Math.random().toString(36).slice(2, 6)
    const wpEnd: RouteWaypoint = { id: `wp_${ts}_${rand}_b`, lon: end[0], lat: end[1] }

    let nextWps: RouteWaypoint[]
    let nextLegs: RouteLeg[]

    if (s.waypoints.length === 0) {
      const wpStart: RouteWaypoint = { id: `wp_${ts}_${rand}_a`, lon: start[0], lat: start[1] }
      const dist = Math.round(computeGeodesicLengthMeters(coords))
      const ele = computeElevationStats(coords)
      const drawnLeg: RouteLeg = {
        id: nextLegId('leg_free'),
        fromIndex: 0,
        toIndex: 1,
        fromWaypointId: wpStart.id,
        toWaypointId: wpEnd.id,
        mode: 'freehand',
        coordinates: coords,
        distanceM: dist,
        ascentM: ele.ascentM,
        descentM: ele.descentM
      }
      nextWps = [wpStart, wpEnd]
      nextLegs = [drawnLeg]
    } else {
      const lastWp = s.waypoints[s.waypoints.length - 1]
      const gapM = fastHaversineMeters(lastWp.lon, lastWp.lat, start[0], start[1])

      if (gapM <= 300) {
        // Connect seamlessly from existing last waypoint without spawning a duplicate marker
        const mergedCoords: Coord[] =
          gapM > 1
            ? ([[lastWp.lon, lastWp.lat], ...coords] as Coord[])
            : coords
        const dist = Math.round(computeGeodesicLengthMeters(mergedCoords))
        const ele = computeElevationStats(mergedCoords)
        const drawnLeg: RouteLeg = {
          id: nextLegId('leg_free'),
          fromIndex: s.waypoints.length - 1,
          toIndex: s.waypoints.length,
          fromWaypointId: lastWp.id,
          toWaypointId: wpEnd.id,
          mode: 'freehand',
          coordinates: mergedCoords,
          distanceM: dist,
          ascentM: ele.ascentM,
          descentM: ele.descentM
        }
        nextWps = [...s.waypoints, wpEnd]
        nextLegs = [...s.legs, drawnLeg]
      } else {
        // Preserve legs.length === waypoints.length - 1 by inserting connector + drawn leg
        const wpStart: RouteWaypoint = { id: `wp_${ts}_${rand}_a`, lon: start[0], lat: start[1] }
        const connCoords: Coord[] = [
          [lastWp.lon, lastWp.lat],
          [wpStart.lon, wpStart.lat]
        ]
        const connLeg: RouteLeg = {
          id: nextLegId('leg_free_conn'),
          fromIndex: s.waypoints.length - 1,
          toIndex: s.waypoints.length,
          fromWaypointId: lastWp.id,
          toWaypointId: wpStart.id,
          mode: 'freehand',
          coordinates: connCoords,
          distanceM: Math.round(computeGeodesicLengthMeters(connCoords)),
          ascentM: 0,
          descentM: 0
        }
        const drawnLeg: RouteLeg = {
          id: nextLegId('leg_free'),
          fromIndex: s.waypoints.length,
          toIndex: s.waypoints.length + 1,
          fromWaypointId: wpStart.id,
          toWaypointId: wpEnd.id,
          mode: 'freehand',
          coordinates: coords,
          distanceM: Math.round(computeGeodesicLengthMeters(coords)),
          ascentM: computeElevationStats(coords).ascentM,
          descentM: computeElevationStats(coords).descentM
        }
        nextWps = [...s.waypoints, wpStart, wpEnd]
        nextLegs = [...s.legs, connLeg, drawnLeg]
      }
    }

    // Explicit drawing takes precedence over the terminal point's queued mode.
    consumeWaypointMode(nextWps, s.waypoints.length - 1)
    const reindexed = reindexLegs(nextLegs, nextWps)
    set({
      waypoints: nextWps,
      legs: reindexed,
      cuePoints: syncCueDistances(s.cuePoints, reindexed),
      focusedRisk: null,
      undoStack: [...s.undoStack.slice(-24), snap],
      redoStack: []
    })
  },

  undoPlanner: () => {
    const s = get()
    if (s.undoStack.length === 0) return
    clearAllLegJobs()
    void getRoadPlanApi().cancelRoute?.()
    const prev = s.undoStack[s.undoStack.length - 1]
    const currSnap = createSnapshot(s)
    set({
      waypoints: prev.waypoints,
      legs: prev.legs,
      cuePoints: syncCueDistances(prev.cuePoints, prev.legs),
      routeName: prev.routeName,
      undoStack: s.undoStack.slice(0, -1),
      redoStack: [...s.redoStack, currSnap],
      focusedRisk: null,
      isRouting: false
    })
    const pending = prev.legs.flatMap((leg, index) => leg.isPending ? [index] : [])
    if (pending.length > 0) void recomputeLegsBatch(get, set, pending, { onlyCycling: false })
  },

  redoPlanner: () => {
    const s = get()
    if (s.redoStack.length === 0) return
    clearAllLegJobs()
    void getRoadPlanApi().cancelRoute?.()
    const next = s.redoStack[s.redoStack.length - 1]
    const currSnap = createSnapshot(s)
    set({
      waypoints: next.waypoints,
      legs: next.legs,
      cuePoints: syncCueDistances(next.cuePoints, next.legs),
      routeName: next.routeName,
      redoStack: s.redoStack.slice(0, -1),
      undoStack: [...s.undoStack, currSnap],
      focusedRisk: null,
      isRouting: false
    })
    const pending = next.legs.flatMap((leg, index) => leg.isPending ? [index] : [])
    if (pending.length > 0) void recomputeLegsBatch(get, set, pending, { onlyCycling: false })
  },

  getRoutePlan: () => {
    const s = get()
    const measured = measureCompletedRoutes(s.legs)
    const totalDistanceM = measured.distanceM
    const totalAscentM = measured.legs.reduce((acc, l) => acc + l.ascentM, 0)
    const totalDescentM = measured.legs.reduce((acc, l) => acc + l.descentM, 0)
    return {
      id: 'active_plan',
      name: s.routeName,
      waypoints: s.waypoints,
      legs: s.legs,
      cuePoints: measured.legs.some((leg) => !leg.complete) ? syncCueDistances(s.cuePoints, s.legs) : s.cuePoints,
      totalDistanceM,
      totalAscentM,
      totalDescentM
    }
  },

  getActiveBasemap: () => {
    const s = get()
    const base = BASEMAPS[s.basemapId]
    if (s.basemapId === 'custom') {
      return { ...base, tileUrl: s.customTileUrl || base.tileUrl }
    }
    return base
  }
}))
