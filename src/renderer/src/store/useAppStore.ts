/**
 * @file src/renderer/src/store/useAppStore.ts
 * @description Zustand 全局工作台状态管理中心。
 * 核心管理：
 * - 路书规划态：途经点（waypoints）、分段（legs）算路结果缓存（LRU 500 条）、并发中止与版本竞态防护、
 *   拖拽/改道实时预览、原位切分、两段合并、多步撤销/重做栈（undo/redo）、骑行策略与避让点（nogoPoints）
 * - 足迹台账态：GeoPackage 项目快照、待核草线/挂起/采纳/撤回工作流、导入轨迹与过路检索候选
 * - 视图配置态：底图切换、图层显隐、热力图 URL、高程抽屉悬停联动及检索历史持久化
 */
import { create } from 'zustand'
import { routedWaypoint } from '@shared/waypoint-snap'
import {
  canResolvePlace,
  analyzeElevations,
  computeDistanceAlongRouteMeters,
  computeElevationStats,
  computeGeodesicLengthMeters,
  computeRiskKey,
  completedRouteParts,
  detectSteepGradeRisks,
  unknownGradeEdges,
  exceedsSegmentLimit,
  fastHaversineMeters,
  interpolateRouteCoordinate,
  navigationExportIssue,
  resolveRiskDistanceSpan,
  ROUTE_LEG_LIMIT_M,
  ROUTE_LEG_LIMIT_MESSAGE
} from '@shared/geo'
import { appendLog, routeLog, startupLog, type RoutingLog } from './routing-log'
import type { RoadPlanAPI } from '@shared/ipc'
import { BASEMAPS } from '@shared/opacity'
import { canReconstructCorridor, isCyclingMode, routeGeometry } from '@shared/route-choices'
import { usesRestrictedCarriageway } from '@shared/route-alignment'
import { ferryStatus } from '@shared/route-ferry'
import { projectBends } from '@shared/route-bends'
import { checkpoint, LegCache, pushHistory } from './route-memory'
import { reverseCues, syncCueDistances } from '@shared/route-cues'
import { bendSolvePoints, measureCompletedRoutes, normalizeRouteElevations, planLegBend, projectOnCompletedRoute,
  type BendEdit } from '@shared/route-measurements'
import { DEFAULT_PASSAGE_PREFERENCES, normalizePassagePreferences, plannerMode, ROUTE_TASKS, type PassagePreferences, type RoutingPriority } from '@shared/types'
import type {
  AppMode,
  AuditReportSummary,
  BasemapId,
  LocalRoutingStatus,
  Coord,
  CuePoint,
  CyclingStrategy,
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
  RouteProgressStage,
  RouteWorkProgress,
  RouteResult, ReviewIdentity, RouteReviewUpdate,
  RouteRiskSegment,
  RouteWaypoint,
  RoutingMode,
  RoutingTileProgress,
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

function plannerApi() {
  return (globalThis as unknown as { window?: { roadplan?: RoadPlanAPI } }).window?.roadplan
}

function getRoadPlanApi(): RoadPlanAPI {
  const api = plannerApi()
  if (!api) {
    throw new Error('RoadPlan IPC API is not initialized')
  }
  return api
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

const PASSAGE_PREFS_KEY = 'meridian_passage_preferences'

function loadPassagePreferences(): PassagePreferences {
  try {
    return normalizePassagePreferences(JSON.parse(getStorage()?.getItem(PASSAGE_PREFS_KEY) ?? 'null'))
  } catch {
    return DEFAULT_PASSAGE_PREFERENCES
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

export function selectMeasuredLegs(state: Pick<AppState, 'legs' | 'dismissedRiskKeys'>) {
  return normalizeRouteElevations(state.legs, state.dismissedRiskKeys)
}

export function selectTerrainLegs(state: Pick<AppState, 'legs' | 'project' | 'terrainProfile'>) {
  const view = state.terrainProfile
  return view && view.source === state.legs && view.zones === state.project?.privacyZones ? view.legs : undefined
}

interface ToastItem {
  id: string
  message: string
  type: 'info' | 'success' | 'warning' | 'error'
  group?: 'strategy'
}

interface PlannerSnapshot {
  passagePreferences?: PassagePreferences
  waypoints: RouteWaypoint[]
  legs: RouteLeg[]
  cuePoints: CuePoint[]
  routeName: string
}

export interface RouteHit { legId: string; choiceId?: string; active?: boolean }
export interface ChoicePoint { x: number; y: number }

interface AppState {
  terrainProfile?: { source: RouteLeg[]; zones: PrivacyZone[]; legs: RouteLeg[] }
  choicePrompt: { hits: RouteHit[]; at?: ChoicePoint } | null
  corridorJobs: Record<string, { key: string; choiceId: string; leg: RouteLeg; revision: number; pins: string }>
  reconstructCorridor: (legId: string, choiceId: string) => Promise<void>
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
  showContours: boolean
  showRouteAlternatives: boolean

  // Project GeoPackage state
  project: ProjectStatePayload | null
  importedRawTracks: ParsedTrack[]
  selectedSegmentId: string | null
  roadCandidates: RoadCandidate[]

  // Planner state
  routeName: string
  defaultRoutingMode: RoutingMode
  nogoPoints: NogoPoint[]
  waypoints: RouteWaypoint[]
  legs: RouteLeg[]
  cuePoints: CuePoint[]
  isRouting: boolean
  routeProgress: Partial<Record<string, RouteProgressStage>>
  routeWork: Partial<Record<string, RouteWorkProgress>>
  routeTileProgress: Partial<Record<string, RoutingTileProgress>>
  undoStack: PlannerSnapshot[]
  redoStack: PlannerSnapshot[]
  hoverCoord: [number, number] | null
  draggingProfile: boolean
  focusedRisk: FocusedRiskHighlight | null
  dismissedRiskKeys: string[]

  // Search state
  searchResults: SearchPlaceResult[]
  selectedSearchId: string | null
  amapKey: string
  searchHistory: SearchHistoryItem[]
  pendingInsertLegIndex: number | null

  // Modals & Engine
  activeModal: 'none' | 'privacy' | 'snapshots' | 'local-routing' | 'audit'
  coverageLegId?: string
  routingPriority: RoutingPriority
  passagePreferences: PassagePreferences
  setPassagePreferences: (value: PassagePreferences) => Promise<void>
  routingLogs: RoutingLog[]
  clearRoutingLogs: () => void
  localRoutingStatus: LocalRoutingStatus | null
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
  toggleLayer: (key: 'showOfficialFootprints' | 'showDraftLayer' | 'showRawTracks' | 'showPrivacyZones' | 'showLegend' | 'showElevationDrawer' | 'showHeatmapOverlay' | 'showContours' | 'showRouteAlternatives') => void
  setActiveModal: (modal: AppState['activeModal'], coverageLegId?: string) => void
  setProject: (project: ProjectStatePayload) => void
  addImportedTracks: (tracks: ParsedTrack[]) => void
  setSelectedSegmentId: (id: string | null) => void
  setRoadCandidates: (cands: RoadCandidate[]) => void
  setHoverCoord: (coord: [number, number] | null, dragging?: boolean) => void
  focusRiskSegment: (legIndex: number, risk: RouteRiskSegment) => void
  clearFocusedRisk: () => void
  selectRouteAlternative: (legId: string, choiceId?: string, at?: ChoicePoint) => void
  dismissLegRisk: (legIndex: number, risk: RouteRiskSegment) => void
  restoreDismissedRisks: () => Promise<void>
  setLocalRoutingStatus: (status: LocalRoutingStatus) => void
  setLastAuditReport: (report: AuditReportSummary | null) => void
  setDrawingPrivacyPolygon: (v: boolean) => void
  setDrawingFreehand: (v: boolean) => void
  pushToast: (message: string, type?: ToastItem['type'], group?: ToastItem['group']) => void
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
  setCyclingStrategy: (mode: CyclingStrategy) => Promise<void>
  addNogoPoint: (lon: number, lat: number, label?: string, radiusM?: number) => Promise<void>
  removeNogoPoint: (id: string) => Promise<void>
  clearNogoPoints: () => Promise<void>
  addWaypoint: (lon: number, lat: number, label?: string) => Promise<void>
  moveWaypoint: (index: number, lon: number, lat: number) => Promise<void>
  reshapeLeg: (leg: RouteLeg, viaIndex: number, replace: boolean, target: BendPoint, picked?: BendPoint, radiusM?: number) => Promise<void>
  clearLegBends: (leg: RouteLeg, index?: number) => Promise<void>
  updateLegBends: (leg: RouteLeg, via: BendPoint[], clearing?: boolean) => Promise<void>
  activeBendLegId?: string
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
  setTransfer: (index: number, endpoints?: [BendPoint, BendPoint]) => Promise<void>
  rematchTransfer: (index: number) => Promise<void>
  setLegMode: (legIndex: number, mode: RoutingMode) => Promise<void>
  retryLeg: (legId: string) => Promise<void>
  cancelLegDownload: (legId: string) => void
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

type BendPoint = [number, number]
// Remember the drag origin for a return gesture. Stops absorbed by a merge are intentional visits.
const bendOrigins = new WeakMap<BendPoint, BendPoint | 'stop'>()
function copyBend(v: BendPoint): BendPoint {
  const point: BendPoint = [...v]
  const origin = bendOrigins.get(v)
  if (origin) bendOrigins.set(point, origin)
  return point
}
export function mergedStopIndices(leg: Pick<RouteLeg, 'viaCoords'>) {
  return leg.viaCoords?.flatMap((v, i) => bendOrigins.get(v) === 'stop' ? [i] : [])
}

export function hasEditableBends(leg: Pick<RouteLeg, 'viaCoords'>) {
  return !!leg.viaCoords?.some(point => bendOrigins.get(point) !== 'stop')
}

export function canSetTransfer(leg: RouteLeg): boolean {
  return isCyclingMode(leg.mode) && !leg.isPending && !leg.reviewPending && !leg.requestedMode &&
    !leg.viaCoords?.length && !leg.mergedBreaks?.length && !leg.limitExceededM && !exceedsSegmentLimit(leg) &&
    !leg.risks?.some(r => r.access === 'prohibited') && !(leg as ComputedLeg).blockedByProhibition &&
    (leg.routingIssue?.code === 'no-route' || leg.routingIssue?.code === 'disconnected') &&
    !completedRouteParts(leg).length
}

const transferEditWarning = '请先将非骑行接续改回骑行，再调整分段'

export function canRematchTransfer(legs: RouteLeg[], index: number) {
  const middle = legs[index]
  return middle?.mode === 'transfer' && !!middle.fromWaypointId?.startsWith('wp_transfer_') &&
    !!middle.toWaypointId?.startsWith('wp_transfer_') && [legs[index - 1], legs[index + 1]].every(l =>
      l && isCyclingMode(l.mode) && !l.isPending && !l.viaCoords?.length && !l.mergedBreaks?.length &&
      !l.requestedMode && !l.selectedAlternativeId)
}

/** Reindexing other legs copies the wrapper, but leaves this road and its controls intact. */
export function currentBendLeg(legs: RouteLeg[], original: RouteLeg): RouteLeg | undefined {
  const current = legs.find(leg => leg.id === original.id)
  if (current && current.fromWaypointId === original.fromWaypointId && current.toWaypointId === original.toWaypointId &&
      current.mode === original.mode && current.requestedMode === original.requestedMode &&
      current.selectedAlternativeId === original.selectedAlternativeId && !current.isPending &&
      current.viaCoords === original.viaCoords && current.coordinates === original.coordinates) return current
}

export function restoreMergedStops(leg: RouteLeg, indices?: number[]) {
  for (const i of indices ?? []) if (leg.viaCoords?.[i]) bendOrigins.set(leg.viaCoords[i], 'stop')
}

export function planStoreBend(leg: RouteLeg, bend: BendEdit, target: BendPoint, picked?: BendPoint, radiusM = 15) {
  const state = useAppStore.getState()
  const from = state.waypoints[leg.fromIndex], to = state.waypoints[leg.toIndex]
  if (!from || !to) return
  const old = leg.viaCoords ?? []
  const previous = bend.replace ? bendOrigins.get(old[bend.viaIndex]) : undefined
  if (previous === 'stop') return
  let previousRoad: Coord[] | undefined
  if (bend.replace) {
    const rest = old.filter((_, i) => i !== bend.viaIndex)
    for (let i = state.undoStack.length - 1; i >= 0; i--) {
      const before = state.undoStack[i].legs[leg.fromIndex]
      if (before?.id !== leg.id || before.mode !== leg.mode || before.isDirectFallback ||
          (before.viaCoords?.length ?? 0) !== rest.length || !keepsRoadEndpoints(before.coordinates, leg.coordinates) ||
          rest.some(([x, y], j) => x !== before.viaCoords?.[j][0] || y !== before.viaCoords[j][1])) continue
      previousRoad = before.coordinates
      break
    }
  }
  const plan = planLegBend(leg, bend, target, { radiusM, previousRoad, origin: previous,
    endpoints: [[from.lon, from.lat], [to.lon, to.lat]], mergedStops: mergedStopIndices(leg) ?? [] })
  return plan && { ...plan, origin: previous ?? picked }
}

let routingScope = 0
const MAX_BEND_SNAP_M = 250
const legCache = new LegCache()
// Coordinates are weak keys only. Retiring a leg or cancelling a frame needs no
// retained track, timer or observer per request.
export const firstFrameStarts = new WeakMap<Coord[], number>()
let projectRevision = 0
let providerRevision = 0
const activeLegTokens = new Map<string, number>()
const pendingLegReplies = new Map<number, () => void>()
// Allow the engine's long-route deadline and cancellation response to arrive.
const ROUTE_REPLY_TIMEOUT_MS = 30_000
const STRATEGY_REPLY_TIMEOUT_MS = 24_000
const COVERAGE_REPLY_TIMEOUT_MS = 8 * 60_000 + 10_000
const routeReplyTimedOut = '算路服务超时，可单独重算本段'
let legSeqCounter = 0
let legJobTokenSeq = 0
let riskFocusSeqCounter = 0
let currentNogoPoints: NogoPoint[] = loadNogoPoints()
let currentDismissedRiskKeys: string[] = loadDismissedRiskKeys()
let currentDismissedRiskSet: Set<string> = new Set(currentDismissedRiskKeys)

// Keep one listener for the planner, independently of route:compute. A very
// fast local review can arrive before invoke() has installed its first result.
interface ReviewJob {
  id: ReviewIdentity
  pins: string
  cacheKey: string
  handedOff?: boolean
  early?: RouteReviewUpdate
  watchdog?: ReturnType<typeof setTimeout>
}
const reviews = new Map<string, ReviewJob>()
let unsubscribeReviews: (() => void) | undefined

function sameReview(a: ReviewIdentity, b?: ReviewIdentity) {
  return b && a.requestKey === b.requestKey && a.projectRevision === b.projectRevision &&
    a.legId === b.legId && a.legRevision === b.legRevision && a.inputHash === b.inputHash
}

function pinSignature(state: AppState, leg: RouteLeg, mode = leg.mode, via = leg.viaCoords) {
  const pins = [leg.fromWaypointId, leg.toWaypointId].map(id => {
    const point = state.waypoints.find(w => w.id === id)
    return [id, point?.lon, point?.lat]
  })
  return JSON.stringify([pins, via ?? [], mode, state.nogoPoints, state.passagePreferences])
}

function inputHash(value: string) {
  let a = 2166136261, b = 5381
  for (let i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 16777619)
    b = Math.imul(b, 33) ^ value.charCodeAt(i)
  }
  return (a >>> 0).toString(16) + '-' + (b >>> 0).toString(16)
}

function forgetReview(legId: string, cancel = false) {
  const job = reviews.get(legId)
  if (!job) return
  reviews.delete(legId)
  clearTimeout(job.watchdog)
  if (!reviews.size) {
    unsubscribeReviews?.()
    unsubscribeReviews = undefined
  }
  if (cancel) {
    void stopEngineRoute(job.id.requestKey)
    const { routingLogs } = useAppStore.getState()
    const pending = routingLogs.find(item => item.id === job.id.requestKey && item.review)
    if (pending) useAppStore.setState({ routingLogs: routingLogs.map(item =>
      item === pending ? { ...item, review: '后台已取消' } : item) })
  }
}

function currentReview(state: AppState, job: ReviewJob, leg?: RouteLeg) {
  return leg && sameReview(job.id, leg.reviewPending) && job.id.projectRevision === projectRevision &&
    !leg.selectedAlternativeId && !leg.requestedMode && !leg.isPending && job.pins === pinSignature(state, leg)
}

function applyReview(packet: RouteReviewUpdate) {
  const job = reviews.get(packet.legId)
  if (!job || !sameReview(job.id, packet)) return
  if (isLegJobActive(packet.legId, packet.legRevision)) { job.early = packet; return }
  const state = useAppStore.getState()
  const leg = state.legs.find(l => l.id === packet.legId)
  if (!leg || activeLegTokens.has(leg.id) || !currentReview(state, job, leg)) return
  forgetReview(leg.id)
  const r = packet.result
  const risks = filterDismissedRisks(r.risks, currentDismissedRiskSet)
  const updated = checkTransferJoin(state.legs, leg.fromIndex, {
    ...leg, ...routeGeometry(r), risks, review: r.review, reviewPending: undefined, diagnostics: r.diagnostics,
    isDirectFallback: r.source === 'direct' || !!r.parts?.some(p => p.source === 'direct') || undefined,
    blockedByProhibition: r.blockedByProhibition, accessRerouted: r.accessRerouted,
    needsManualVerify: needsVerification(r, leg.mode, risks)
  })
  cacheAcceptedLeg(job.cacheKey, updated, r, r.risks, undefined, packet.status)
  const started = firstFrameStarts.get(leg.coordinates)
  if (started !== undefined && !updated.isDirectFallback) firstFrameStarts.set(updated.coordinates, started)
  const legs = state.legs.map(l => l === leg ? updated : l)
  const routingLogs = appendLog(state.routingLogs, routeLog(packet.requestKey, updated, 0, state.passagePreferences), true)
  useAppStore.setState({ legs, routingLogs, cuePoints: syncCueDistances(state.cuePoints, legs) })
}

// Drag starts invalidate only the touched spans. Return the new reference for
// the map's identity-based drag guard, including when Escape cancels the edit.
export function interruptLegReview(leg: RouteLeg): RouteLeg {
  cancelCorridor(leg.id)
  if (!leg.reviewPending) return leg
  forgetReview(leg.id, true)
  const stopped: RouteLeg = { ...leg, reviewPending: undefined, needsManualVerify: true,
    diagnostics: leg.diagnostics && { ...leg.diagnostics, reviewStatus: 'unavailable' } }
  useAppStore.setState(s => ({ legs: s.legs.map(l => l === leg ? stopped : l) }))
  return stopped
}

function beginLegJob(legId: string): number {
  cancelLegJob(legId)
  const token = ++legJobTokenSeq
  activeLegTokens.set(legId, token)
  return token
}

function isLegJobActive(legId: string, token: number): boolean {
  return activeLegTokens.get(legId) === token
}

function finishLegJob(legId: string, token: number, warning = '本段算路未完成，可单独重算'): void {
  if (!isLegJobActive(legId, token)) return
  activeLegTokens.delete(legId)
  const job = reviews.get(legId)
  if (job) {
    const s = useAppStore.getState()
    if (!currentReview(s, job, s.legs.find(l => l.id === legId))) forgetReview(legId, job.handedOff)
    else if (job.early) applyReview(job.early)
    else job.watchdog = setTimeout(() => {
      const leg = useAppStore.getState().legs.find(l => l.id === legId)
      if (leg && reviews.get(legId) === job) interruptLegReview(leg)
    }, 22_000)
  }
  useAppStore.setState((state) => {
    const isRouting = activeLegTokens.size > 0
    const { [legId]: _completed, ...routeProgress } = state.routeProgress
    const { [legId]: _completedTile, ...routeTileProgress } = state.routeTileProgress
    const { [legId]: _completedWork, ...routeWork } = state.routeWork
    const completed = { isRouting, routeProgress, routeTileProgress, routeWork }
    const index = state.legs.findIndex((leg) => leg.id === legId)
    if (index < 0) return completed
    const current = state.legs[index]
    if (!current.isPending) {
      // A failed refresh may have kept the former geometry. Its review was
      // cancelled when this edit began, so the old hold must not survive it.
      if (!current.reviewPending || reviews.has(legId)) return completed
      const legs = [...state.legs]
      legs[index] = { ...current, reviewPending: undefined, needsManualVerify: true }
      return { ...completed, legs }
    }
    // A rejected or cancelled request must release its still-current placeholder.
    const legs = [...state.legs]
    const leg = legs[index]
    legs[index] = { ...leg, isPending: undefined, isDirectFallback: true, warning, review: undefined,
      originalPath: undefined, selectedAlternativeId: undefined,
      parts: [{ startIndex: 0, endIndex: leg.coordinates.length - 1, source: 'direct', warning }] }
    return { ...completed, legs, cuePoints: syncCueDistances(state.cuePoints, legs) }
  })
}

const routeJobKey = (token: number) => `route-job:${token}`

async function stopEngineRoute(key?: string): Promise<void> {
  try { await getRoadPlanApi().cancelRoute?.(key) } catch {
    // The renderer can still release its own state when IPC has already closed.
  }
}

function cancelCorridor(legId: string): void {
  const { [legId]: job, ...others } = useAppStore.getState().corridorJobs
  if (!job) return
  void stopEngineRoute(job.key)
  useAppStore.setState({ corridorJobs: others })
}

function cancelLegJob(legId: string): void {
  cancelCorridor(legId)
  forgetReview(legId, !activeLegTokens.has(legId))
  const token = activeLegTokens.get(legId)
  if (token === undefined) return
  activeLegTokens.delete(legId)
  pendingLegReplies.get(token)?.()
  useAppStore.setState((state) => {
    if (!state.routeProgress[legId] && !state.routeWork[legId]) return state
    const { [legId]: _cancelled, ...routeProgress } = state.routeProgress
    const { [legId]: _cancelledTile, ...routeTileProgress } = state.routeTileProgress
    const { [legId]: _cancelledWork, ...routeWork } = state.routeWork
    return { routeProgress, routeTileProgress, routeWork }
  })
  void stopEngineRoute(routeJobKey(token))
}

function clearAllLegJobs(): void {
  for (const id of reviews.keys()) forgetReview(id, !activeLegTokens.has(id))
  activeLegTokens.clear()
  for (const stopWaiting of pendingLegReplies.values()) stopWaiting()
  useAppStore.setState({ routeProgress: {}, routeTileProgress: {}, routeWork: {} })
}

type RouteJobOptions = Pick<RouteComputeOptions, 'strategyChange' | 'dragEdit' | 'refreshGraph'> & { mergedPart?: boolean; reuseLocalGraph?: boolean }

function requestLegRoute(points: [number, number][], mode: RoutingMode, legId: string, token: number,
  cacheKey: string, options: RouteJobOptions = {}): Promise<RouteResult | undefined> {
  const api = getRoadPlanApi()
  const key = routeJobKey(token)
  const routeTimeout = options.strategyChange ? STRATEGY_REPLY_TIMEOUT_MS : ROUTE_REPLY_TIMEOUT_MS
  let timer: ReturnType<typeof setTimeout>
  let unsubscribe: (() => void) | undefined
  return new Promise<RouteResult | undefined>((resolve, reject) => {
    pendingLegReplies.set(token, () => resolve(undefined))
    const startTimer = (timeout: number) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        reject(new Error(routeReplyTimedOut))
        void stopEngineRoute(key)
      }, timeout)
    }
    let lastStage: RouteProgressStage | undefined
    let coverageDeadline: number | undefined
    startTimer(routeTimeout)
    useAppStore.setState(state => ({ routeWork: { ...state.routeWork, [legId]: {completed: 0, total: ROUTE_TASKS.length} } }))
    unsubscribe = api.onRouteProgress?.(key, (stage, tile, work) => {
      if (!isLegJobActive(legId, token)) return
      if (work) {
        useAppStore.setState(state => ({ routeWork: { ...state.routeWork, [legId]: work } }))
        return
      }
      // A second graph attempt or strategy comparison can start in the same phase.
      // Repeated tile byte updates must never extend the absolute download deadline.
      if (stage !== lastStage || stage === 'routing-online' || (options.dragEdit && stage !== 'preparing-coverage')) {
        lastStage = stage
        const now = Date.now()
        if (stage === 'preparing-coverage') coverageDeadline ??= now + COVERAGE_REPLY_TIMEOUT_MS
        const phaseTimeout = stage === 'routing-online' ? 36_000 : routeTimeout
        const remaining = coverageDeadline === undefined ? phaseTimeout : coverageDeadline - now
        const timeout = stage === 'preparing-coverage' ? remaining : Math.min(phaseTimeout, remaining + phaseTimeout)
        startTimer(Math.max(0, timeout))
        useAppStore.setState((state) => {
          const { [legId]: _previousTile, ...routeTileProgress } = state.routeTileProgress
          if (tile) routeTileProgress[legId] = tile
          return { routeProgress: { ...state.routeProgress, [legId]: stage }, routeTileProgress }
        })
      } else if (tile) {
        useAppStore.setState((state) => {
          const previous = state.routeTileProgress[legId]
          if (previous?.tile === tile.tile && previous.downloadedBytes === tile.downloadedBytes &&
              previous.totalBytes === tile.totalBytes) return state
          return { routeTileProgress: { ...state.routeTileProgress, [legId]: tile } }
        })
      }
    })
    const arg = buildComputeRouteArg(key, options)
    const s = useAppStore.getState()
    const leg = s.legs.find(l => l.id === legId)
    if (!options.mergedPart && leg && isCyclingMode(mode) && typeof api.onRouteReviewUpdate === 'function') {
      unsubscribeReviews ??= api.onRouteReviewUpdate(applyReview)
      const pins = pinSignature(s, leg, mode, points.slice(1, -1))
      const reviewContext = { projectRevision, legId, legRevision: token, inputHash: inputHash(JSON.stringify([points, pins])) }
      reviews.set(legId, { id: { ...reviewContext, requestKey: key }, pins, cacheKey })
      arg.reviewContext = reviewContext
    }
    if (points.length > 2 && isCyclingMode(mode)) {
      const shapeIndices = points.slice(1, -1).flatMap((p, i) => bendOrigins.get(p) === 'stop' ? [] : [i])
      if (shapeIndices.length) arg.shapeIndices = shapeIndices
    }
    api.computeRoute(points, mode, arg).then(resolve, reject)
  }).finally(() => {
    clearTimeout(timer)
    unsubscribe?.()
    pendingLegReplies.delete(token)
  })
}

function buildComputeRouteArg(requestKey: string, { strategyChange, dragEdit, reuseLocalGraph, refreshGraph }: RouteJobOptions): RouteComputeOptions {
  const { amapKey, routingPriority, passagePreferences } = useAppStore.getState()
  return {
    requestKey,
    strategyChange,
    ...(refreshGraph && { refreshGraph }),
    dragEdit,
    routingPriority,
    preferLocal: reuseLocalGraph || undefined,
    passagePreferences,
    amapReviewKey: amapKey.trim() || undefined,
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
      nogoPoints: [],
      focusedRisk: null,
      dismissedRiskKeys: []
    })
  } catch {
    // store not yet initialized
  }
}

function transferLeg(id: string, from: RouteWaypoint, to: RouteWaypoint, fromIndex: number): RouteLeg {
  return { id, mode: 'transfer', fromIndex, toIndex: fromIndex + 1, fromWaypointId: from.id,
    toWaypointId: to.id, coordinates: [], distanceM: 0, ascentM: 0, descentM: 0 }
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
  if (mode === 'transfer') return transferLeg(legId, from, to, fromIndex)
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
      ? viaCoords.map((v) => `${v[0]},${v[1]}${bendOrigins.get(v) === 'stop' ? '!' : ''}`).join(';')
      : ''
  const nogoStr =
    currentNogoPoints.length > 0
      ? currentNogoPoints
          .map((n) => `${n.lon},${n.lat},${n.radiusM}`)
          .join(';')
      : ''
  const { localRoutingStatus, routingPriority, passagePreferences: { river, mountain } } = useAppStore.getState()
  return `${routingScope}|${providerRevision}|${from.lon},${from.lat}->${to.lon},${to.lat}|${mode}|${viaStr}|${nogoStr}|${localRoutingStatus?.revision ?? ''}|${routingPriority}|${river}|${mountain}`
}

function logicalStop(stop: RouteWaypoint, original?: RouteWaypoint) {
  if (!original || (stop.lon === original.lon && stop.lat === original.lat)) return stop
  const zones = useAppStore.getState().project?.privacyZones ?? null
  return canResolvePlace([original.lon, original.lat], zones) === canResolvePlace([stop.lon, stop.lat], zones) ? original : stop
}

export function routingWaypoint(s: Pick<AppState, 'waypoints' | 'legs' | 'project'>, index: number) {
  const original = s.waypoints[index]
  const pin = routedWaypoint(s.legs, original, index)
  if (pin === original) return original
  const zones = s.project?.privacyZones ?? null
  return canResolvePlace([original.lon, original.lat], zones) && canResolvePlace([pin.lon, pin.lat], zones)
    ? pin : original
}

function keepsRoadEndpoints(previous: Coord[], proposed: Coord[]): boolean {
  if (previous.length < 2 || proposed.length < 2) return false
  const start = previous[0], end = previous[previous.length - 1]
  const nextStart = proposed[0], nextEnd = proposed[proposed.length - 1]
  return fastHaversineMeters(start[0], start[1], nextStart[0], nextStart[1]) <= 2 &&
    fastHaversineMeters(end[0], end[1], nextEnd[0], nextEnd[1]) <= 2
}

function affectsPreviousRoad(leg: RouteLeg, risk: RouteRiskSegment): boolean {
  return Boolean(risk.access) && usesRestrictedCarriageway(risk.coordinates, leg.coordinates)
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
  preserveId?: string,
  key = buildLegCacheKey(from, to, mode, viaCoords)
): RouteLeg | null {
  const hit = legCache.get(key)
  if (!hit || (isCyclingMode(mode) && hit.distanceM > ROUTE_LEG_LIMIT_M)) return null
  const filteredRisks = filterDismissedRisks(hit.risks, currentDismissedRiskSet)
  return {
    ...hit,
    diagnostics: hit.diagnostics && { ...hit.diagnostics, reused: true },
    id: preserveId ?? nextLegId(`leg_${from.id}_${to.id}`),
    fromIndex,
    toIndex,
    fromWaypointId: from.id,
    toWaypointId: to.id,
    viaCoords: viaCoords?.length ? viaCoords.map(copyBend) : undefined,
    needsManualVerify: needsVerification(hit, mode, filteredRisks),
    risks: filteredRisks
  }
}

// A cancelled supplementary review is not a final result. Keep its already
// audited first line only for a strategy round trip on this exact live leg.
const strategySnapshotKey = (key: string, legId: string) => `strategy:${legId}:${key}`

function cacheAcceptedLeg(key: string, leg: ComputedLeg, result: RouteResult, risks = result.risks,
  pendingWrites?: Array<() => void>, status = result.diagnostics?.reviewStatus): void {
  const snapshotKey = strategySnapshotKey(key, leg.id)
  const provisional = !!result.reviewPending || !!status && status !== 'reviewed'
  legCache.delete(snapshotKey)
  // A completed review or a non-blocking notice is part of the result, not a reason to repeat the solve.
  if (result.aborted || result.transientFailure || result.blockedByProhibition ||
      (provisional && !result.graphAccessComplete) ||
      leg.routingIssue || (leg.auditIncomplete && !result.graphAccessComplete) || leg.isDirectFallback || !Number.isFinite(leg.distanceM) ||
      leg.distanceM <= 0 || navigationExportIssue([{ ...leg, risks }])) {
    legCache.delete(key)
    return
  }
  const stored: RouteLeg = {
    ...leg,
    risks,
    reviewPending: undefined,
    diagnostics: provisional && leg.diagnostics
      ? { ...leg.diagnostics, reviewStatus: status ?? 'unavailable' } : leg.diagnostics,
    needsManualVerify: result.needsManualVerify,
    coordinates: checkpoint(leg.coordinates),
    viaCoords: leg.viaCoords?.map(copyBend)
  }
  // A snapped road can still be rejected by the caller's join check. Only
  // publish accepted replacements, including the sublegs of a merged route.
  const publish = () => legCache.set(provisional ? snapshotKey : key, stored)
  if (pendingWrites) pendingWrites.push(publish)
  else publish()
}

function createSnapshot(s: AppState, passageChange = false): PlannerSnapshot {
  return {
    ...(passageChange ? { passagePreferences: s.passagePreferences } : {}),
    waypoints: s.waypoints.map((w) => ({ ...w })),
    legs: s.legs.map((l) => ({
      ...l,
      ...(l.reviewPending || (passageChange && activeLegTokens.has(l.id)) ? { reviewPending: undefined, isPending: true } : {}),
      viaCoords: l.viaCoords ? l.viaCoords.map(copyBend) : undefined,
      coordinates: checkpoint(l.coordinates)
    })),
    cuePoints: s.cuePoints.map((c) => ({ ...c })),
    routeName: s.routeName
  }
}

function updateStrategyHistory(s: AppState, update: (snapshot: PlannerSnapshot) => PlannerSnapshot) {
  return { undoStack: s.undoStack.map(update), redoStack: s.redoStack.map(update) }
}

function nextModeHistory(s: AppState, id: string, nextMode?: RoutingMode) {
  return updateStrategyHistory(s, snapshot => {
    const last = snapshot.waypoints.at(-1)
    if (last?.id !== id || last.nextMode === nextMode) return snapshot
    return { ...snapshot, waypoints: [...snapshot.waypoints.slice(0, -1), { ...last, nextMode }] }
  })
}

// Keep the solved geometry's actual mode. On restoration resumePendingLegs will
// validate the cache and re-solve only the sections that need a different road.
function cyclingHistory(s: AppState, mode: CyclingStrategy, index?: number) {
  const route = new Set(s.waypoints.map(w => w.id))
  return updateStrategyHistory(s, snapshot => {
    if (!snapshot.waypoints.some(w => route.has(w.id))) return snapshot
    let first = 0, end = snapshot.legs.length
    if (index !== undefined) {
      first = snapshot.waypoints.findIndex(w => w.id === s.waypoints[index]?.id)
      if (first < 0) return snapshot
      end = first + 1
      if (s.legs[index].mergedBreaks?.length) {
        const stop = snapshot.waypoints.findIndex(w => w.id === s.waypoints[index + 1]?.id)
        if (stop > end) end = stop
      }
    }
    const legs = snapshot.legs.map((leg, i) => {
      if (i < first || i >= end || !isCyclingMode(leg.mode)) return leg
      if (leg.mode === mode && !leg.requestedMode) return leg
      return { ...leg, requestedMode: leg.mode === mode ? undefined : mode, strategyIssue: undefined }
    })
    return { ...snapshot, legs }
  })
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

type ComputedLeg = RouteLeg & Pick<RouteResult, 'aborted' | 'accessRerouted' | 'blockedByProhibition'>

function bendFailure(leg: ComputedLeg): string {
  const issue = leg.routingIssue?.code
  if (issue === 'blocked-stop') return '目标点位于避让范围内，已保留原路线'
  if (issue === 'blocked-ferry') return '该渡线禁止携车，已保留原路线'
  if (leg.blockedByProhibition || issue === 'blocked-crossing' || leg.risks?.some(r => r.access === 'prohibited')) {
    return '该走向存在明确禁骑路段，已保留原路线'
  }
  if (issue === 'missing-map' || issue === 'outside-coverage') return '附近离线路网不完整，已保留原路线'
  if (issue === 'no-nearby-road') {
    const stop = leg.routingIssue?.stop
    return `${stop ? '第 ' + stop + ' 个算路点' : '目标点'}附近未找到可骑道路，请拖近道路，已保留原路线`
  }
  if (leg.limitExceededM) {
    if (leg.limitKind === 'mandatory') return '正式必经点间距超过 250 km，请增加途经点'
    const km = (leg.limitExceededM / 1000).toFixed(leg.limitExceededM < ROUTE_LEG_LIMIT_M + 5 ? 3 : 2)
    return `本段实际 ${km} km，超过 250 km，请增加途经点`
  }
  if (issue === 'timeout' || issue === 'unavailable') return '算路暂未完成，已保留原路线'
  return '目标道路未找到可骑连接，已保留原路线'
}

async function computeLeg(
  from: RouteWaypoint,
  to: RouteWaypoint,
  fromIndex: number,
  toIndex: number,
  mode: RoutingMode,
  viaCoords: [number, number][] | undefined,
  preserveId: string,
  jobToken: number,
  options?: RouteJobOptions & { bypassCache?: boolean; keepOnTransientFailure?: boolean; onRetrace?: (extraM: number) => void
    originalStops?: [RouteWaypoint, RouteWaypoint]; pendingWrites?: Array<() => void> }
): Promise<ComputedLeg> {
  if (mode === 'transfer') return transferLeg(preserveId, from, to, fromIndex)
  const routePts: [number, number][] = [[from.lon, from.lat], ...(viaCoords ?? []), [to.lon, to.lat]]
  const cycling = isCyclingMode(mode)
  const overLimit = (distanceM: number, limitKind: RouteResult['limitKind'] = 'routed'): RouteLeg => ({
    id: preserveId, fromIndex, toIndex, fromWaypointId: from.id, toWaypointId: to.id, mode,
    coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, viaCoords, lockedGeometry: !!viaCoords?.length,
    isDirectFallback: true, limitExceededM: distanceM, limitKind, warning: ROUTE_LEG_LIMIT_MESSAGE
  })
  const started = performance.now()
  const record = (leg: ComputedLeg) => {
    if (cycling && !options?.mergedPart && isLegJobActive(preserveId, jobToken)) {
      const log = routeLog(routeJobKey(jobToken), leg, performance.now() - started, useAppStore.getState().passagePreferences)
      useAppStore.setState(s => ({ routingLogs: appendLog(s.routingLogs, log) }))
    }
    return leg
  }
  const lowerBoundM = cycling ? computeGeodesicLengthMeters(routePts) : 0
  let stops = cycling ? mergedStopIndices({ viaCoords }) : undefined
  const solveSections = async (boundaries: number[]): Promise<ComputedLeg> => {
    const via = viaCoords ?? []
    const spans: ComputedLeg[] = []
    const kept: BendPoint[] = []
    let start = from, offset = 0
    const failed = (warning: string, part?: ComputedLeg): ComputedLeg => ({
      ...buildPendingLeg(preserveId, from, to, fromIndex, toIndex, mode, via),
      isPending: undefined, isDirectFallback: true, coordinates: [], distanceM: 0, warning,
      routingIssue: part?.routingIssue ?? { code: 'disconnected' }, limitExceededM: part?.limitExceededM, limitKind: part?.limitKind,
      blockedByProhibition: part?.blockedByProhibition || part?.routingIssue?.code === 'blocked-ferry' ||
        part?.routingIssue?.code === 'blocked-crossing' || part?.risks?.some(r => r.access === 'prohibited')
    })
    for (const end of [...boundaries, via.length]) {
      const stop = via[end]
      const target = stop ? { id: preserveId + ':' + end, lon: stop[0], lat: stop[1] } : to
      const part = await computeLeg(start, target, fromIndex, toIndex, mode, via.slice(offset, end),
        preserveId, jobToken, { ...options, mergedPart: true, originalStops: undefined })
      if (part.aborted || !isLegJobActive(preserveId, jobToken)) return { ...part, aborted: true }
      const issue = navigationExportIssue([part])
      if (issue) return record(failed(part.warning || issue, part))
      spans.push(part)
      if (part.viaCoords) kept.push(...part.viaCoords)
      if (stop) kept.push(stop)
      start = target
      offset = end + 1
    }
    const issue = navigationExportIssue(spans)
    if (issue) return record(failed(issue))
    const result = buildMergedLeg(spans, from, to, fromIndex, kept, preserveId)
    if (exceedsSegmentLimit(result)) return record(overLimit(result.distanceM))
    return record(result)
  }
  if (stops?.length && (lowerBoundM > ROUTE_LEG_LIMIT_M ||
      useAppStore.getState().legs.some(l => l.id === preserveId && l.mergedBreaks?.length))) return solveSections(stops)
  if (lowerBoundM > ROUTE_LEG_LIMIT_M) {
    // Shape pins can be rejected as out-and-back spikes. Only the required endpoints bound this section.
    const mandatoryM = computeGeodesicLengthMeters([routePts[0], routePts.at(-1)!])
    if (mandatoryM > ROUTE_LEG_LIMIT_M) return record(overLimit(mandatoryM, 'mandatory'))
  }
  // Strategy changes can submit snapped neighbours instead of the original stops.
  // Reuse only when the cached road actually meets those anchors and privacy scope is unchanged.
  const cacheFrom = logicalStop(from, options?.originalStops?.[0])
  const cacheTo = logicalStop(to, options?.originalStops?.[1])
  let cacheKey = buildLegCacheKey(cacheFrom, cacheTo, mode, viaCoords)
  const snapshotKey = strategySnapshotKey(cacheKey, preserveId)
  if (options?.bypassCache) {
    legCache.delete(cacheKey)
    legCache.delete(snapshotKey)
  } else {
    const read = (key: string) => getCachedLeg(from, to, fromIndex, toIndex, mode, viaCoords, preserveId, key)
    const cached = read(cacheKey) ?? (options?.strategyChange ? read(snapshotKey) : null)
    const matches = (point: RouteWaypoint, anchor: Coord) => fastHaversineMeters(point.lon, point.lat, anchor[0], anchor[1]) <= 2
    const draggingBend = options?.dragEdit && viaCoords?.length
    if (cached && ((!draggingBend && cacheFrom === from) || matches(from, cached.coordinates[0])) &&
        ((!draggingBend && cacheTo === to) || matches(to, cached.coordinates.at(-1)!))) {
      // A previous non-drag solve can have a much larger dynamic snap radius.
      if (!draggingBend || projectBends(cached.coordinates, viaCoords!)?.every((p, i) =>
        stops?.includes(i) || p.distanceM <= MAX_BEND_SNAP_M)) return record(cached)
    }
  }
  const routingProjectRevision = projectRevision

  let res: RouteResult | undefined
  try {
    // After a successful local fallback, keep comparing strategies on that graph.
    // Online and local elevation encoding can differ even on the very same road.
    const reuseLocalGraph = options?.strategyChange && !options.bypassCache &&
      (['cycle-main', 'cycle-low-climb', 'cycle-shortest'] as const).some(previous => {
        if (previous === mode) return false
        const key = buildLegCacheKey(cacheFrom, cacheTo, previous, viaCoords)
        const leg = legCache.get(key) ?? legCache.get(strategySnapshotKey(key, preserveId))
        return leg?.id === preserveId && !!leg.parts?.length && leg.parts.every(part => part.source === 'local-brouter')
      })
    res = await requestLegRoute(routePts, mode, preserveId, jobToken, cacheKey, { ...options, reuseLocalGraph, refreshGraph: options?.bypassCache || undefined })
    const job = reviews.get(preserveId)
    if (viaCoords && res?.removedShapeIndices?.length && isLegJobActive(preserveId, jobToken)) {
      const count = viaCoords.length
      const removed = new Set(res.removedShapeIndices.filter(i => Number.isInteger(i) && i >= 0 && i < count && !stops?.includes(i)))
      if (removed.size) options?.onRetrace?.(res.retraceExtraM ?? 0)
      viaCoords = viaCoords.filter((_, i) => !removed.has(i))
      stops = mergedStopIndices({ viaCoords })
      legCache.delete(cacheKey)
      cacheKey = buildLegCacheKey(cacheFrom, cacheTo, mode, viaCoords)
      const state = useAppStore.getState()
      const current = state.legs.find(l => l.id === preserveId)
      if (job && current) {
        job.cacheKey = cacheKey
        job.pins = pinSignature(state, current, mode, viaCoords)
      }
    }
    if (job && sameReview(job.id, res?.reviewPending)) job.handedOff = true
    else if (res?.reviewPending) void stopEngineRoute(routeJobKey(jobToken))
  } catch (error) {
    if (isLegJobActive(preserveId, jobToken)) {
      const timedOut = error instanceof Error && error.message === routeReplyTimedOut
      const warning = timedOut ? routeReplyTimedOut : '算路服务连接失败，可单独重算本段'
      const draft = buildPendingLeg(preserveId, from, to, fromIndex, toIndex, mode, viaCoords)
      const failed = record({ ...draft, coordinates: [], distanceM: 0, isPending: undefined, isDirectFallback: true, warning,
        routingIssue: { code: timedOut ? 'timeout' : 'unavailable' } })
      if (options?.keepOnTransientFailure || !cycling) throw new Error(warning)
      return failed
    }
  }
  if (!res || res.aborted || !isLegJobActive(preserveId, jobToken)) {
    return {
      ...buildPendingLeg(preserveId, from, to, fromIndex, toIndex, mode, viaCoords),
      aborted: true
    }
  }
  if (cycling && (res.limitExceededM || (res.source !== 'direct' &&
      !res.parts?.some((part) => part.source === 'direct') && res.distanceM > ROUTE_LEG_LIMIT_M))) {
    if (stops?.length) {
      forgetReview(preserveId, true)
      return solveSections(stops)
    }
    return record(overLimit(res.limitExceededM ?? res.distanceM, res.limitKind))
  }
  const rawRisks =
    res.risks !== undefined
      ? res.risks
      : currentDismissedRiskSet.size > 0
        ? detectSteepGradeRisks(res.coordinates, unknownGradeEdges(res.parts))
        : undefined
  const filteredRisks = filterDismissedRisks(rawRisks, currentDismissedRiskSet)
  const isDirectFallback =
    isCyclingMode(mode) &&
    (res.source === 'direct' || !!res.parts?.some((part) => part.source === 'direct'))
  const parts = res.parts ?? (res.coordinates.length >= 2 ?
    [{ startIndex: 0, endIndex: res.coordinates.length - 1, source: res.source }] : undefined)
  const leg: ComputedLeg = {
    diagnostics: res.diagnostics,
    id: preserveId,
    fromIndex,
    toIndex,
    fromWaypointId: from.id,
    toWaypointId: to.id,
    viaCoords: viaCoords && viaCoords.length > 0 ? viaCoords.map(copyBend) : undefined,
    lockedGeometry: Boolean(viaCoords && viaCoords.length > 0),
    mode,
    coordinates: res.coordinates,
    distanceM: res.distanceM,
    ascentM: res.ascentM,
    descentM: res.descentM,
    isDirectFallback: isDirectFallback || undefined,
    parts,
    accessRerouted: res.accessRerouted,
    blockedByProhibition: res.blockedByProhibition,
    routingIssue: res.routingIssue ?? (res.blockedByProhibition ? { code: 'blocked-crossing' } : undefined),
    auditIncomplete: res.auditIncomplete,
    needsManualVerify: needsVerification({ ...res, parts }, mode, filteredRisks),
    warning: res.warning,
    risks: filteredRisks,
    reviewPending: routingProjectRevision === projectRevision && reviews.has(preserveId) ? res.reviewPending : undefined,
    review: routingProjectRevision === projectRevision ? res.review : undefined
  }
  if (options?.keepOnTransientFailure && res.transientFailure && !res.risks?.some((risk) => risk.access)) {
    record(leg)
    throw new Error('本段算路未完成，可重算')
  }
  if (res.diagnostics?.timings && !isDirectFallback) firstFrameStarts.set(leg.coordinates, started)
  if (routingProjectRevision === projectRevision &&
      (!options?.dragEdit || !viaCoords?.length || keepsRoadEndpoints(routePts, leg.coordinates))) {
    cacheAcceptedLeg(cacheKey, leg, res, rawRisks, options?.pendingWrites)
  }
  return record(leg)
}

type LegGeometry = Pick<RouteLeg, 'coordinates' | 'parts' | 'warning' | 'risks' | 'isDirectFallback' | 'auditIncomplete' | 'mergedBreaks'>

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
  const mergedBreaks = leg.mergedBreaks?.filter(i => i > startIndex && i < endIndex).map(i => i - startIndex)
  return { coordinates, risks, parts, warning, auditIncomplete: leg.auditIncomplete, mergedBreaks }
}

function joinLegGeometry(spans: LegGeometry[], mode: RoutingMode, merge = false): LegGeometry {
  const coordinates: Coord[] = []
  const mergedBreaks: number[] = []
  const parts: RoutePart[] = []
  const risks: RouteRiskSegment[] = []
  const warnings = new Set<string>()
  const cycling = isCyclingMode(mode)
  for (const span of spans) {
    if (span.coordinates.length < 2) continue
    const last = coordinates.at(-1)
    const first = span.coordinates[0]
    const gap = last ? fastHaversineMeters(last[0], last[1], first[0], first[1]) : Infinity
    const hasSharedEndpoint = gap === 0 || (merge && cycling && gap <= 2)
    const offset = coordinates.length - (hasSharedEndpoint ? 1 : 0)
    if (merge && cycling && last) mergedBreaks.push(offset)
    for (const i of span.mergedBreaks ?? []) mergedBreaks.push(offset + i)
    if (cycling && last && !hasSharedEndpoint && gap > 1) {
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
    mergedBreaks: mergedBreaks.length ? mergedBreaks : undefined,
    parts: parts.length > 0 ? parts : undefined,
    risks,
    warning: [...warnings].join('；') || undefined,
    isDirectFallback: cycling && parts.some((part) => part.source === 'direct') || undefined,
    auditIncomplete: spans.some((span) => span.auditIncomplete) || undefined
  }
}

function buildMergedLeg(spans: RouteLeg[], from: RouteWaypoint, to: RouteWaypoint, index: number,
  via: BendPoint[], id: string): RouteLeg {
  const mode = spans[0].mode
  const geometry = joinLegGeometry(spans, mode, true)
  const leg = buildLegFromPrecomputedCoords(from, to, index, index + 1, mode, geometry, via, id)
  if (!isCyclingMode(mode) || leg.distanceM <= ROUTE_LEG_LIMIT_M) return leg
  const summedM = spans.reduce((m, span) => m + span.distanceM, 0)
  const roundingM = ((leg.mergedBreaks?.length ?? 0) + 2) / 2
  const distanceM = summedM > ROUTE_LEG_LIMIT_M && Math.abs(leg.distanceM - summedM) <= roundingM ? summedM : leg.distanceM
  return { ...leg, distanceM }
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
  const ele = analyzeElevations(geometry.coordinates, unknownGradeEdges(geometry.parts))
  const coordinates = ele.line
  const distanceM = Math.round(computeGeodesicLengthMeters(coordinates))
  const risks = filterDismissedRisks([...(geometry.risks ?? []).filter(r => r.kind !== 'steep'), ...ele.risks], currentDismissedRiskSet)
  return {
    ...geometry,
    mergedBreaks: distanceM > ROUTE_LEG_LIMIT_M ? geometry.mergedBreaks : undefined,
    id: preserveId ?? nextLegId(`leg_${from.id}_${to.id}`),
    fromIndex,
    toIndex,
    fromWaypointId: from.id,
    toWaypointId: to.id,
    viaCoords: viaCoords && viaCoords.length > 0 ? viaCoords.map(copyBend) : undefined,
    lockedGeometry: Boolean(viaCoords && viaCoords.length > 0),
    mode,
    coordinates,
    distanceM,
    ascentM: Math.round(ele.ascentM),
    descentM: Math.round(ele.descentM),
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
  keepSolvedOnFailure?: boolean
  strategyChange?: true
  surfaceWarningToast?: boolean
  toastOnErrorPrefix?: string
  mapViaCoords?: (leg: RouteLeg) => [number, number][] | undefined
}

function routedAnchor(leg: RouteLeg | undefined, end: boolean): Coord | undefined {
  if (!leg || leg.isPending || leg.isDirectFallback || !isCyclingMode(leg.mode)) return
  return end ? leg.coordinates.at(-1) : leg.coordinates[0]
}

function checkTransferJoin(legs: RouteLeg[], i: number, result: ComputedLeg): ComputedLeg {
  if (!isCyclingMode(result.mode) || result.isDirectFallback || result.routingIssue || result.blockedByProhibition) return result
  const before = legs[i - 1], after = legs[i + 1]
  if (before?.mode !== 'transfer' && after?.mode !== 'transfer') return result
  const gap = (a?: Coord, b?: Coord) => a && b && fastHaversineMeters(a[0], a[1], b[0], b[1]) > 2
  if (!gap(routedAnchor(before, true), result.coordinates[0]) &&
      !gap(routedAnchor(after, false), result.coordinates.at(-1))) return result
  if (result.reviewPending) forgetReview(result.id, true)
  return { ...result, coordinates: [], distanceM: 0, ascentM: 0, descentM: 0, parts: undefined,
    isDirectFallback: true, review: undefined, reviewPending: undefined, routingIssue: { code: 'disconnected' },
    warning: '与接续外侧的相邻骑行分段未接通，请调整路点或重算' }
}

type SetAppState = (partial: Partial<AppState> | ((curr: AppState) => Partial<AppState> | AppState)) => void

function reuseStrategy(state: AppState, requested: RouteLeg[], jobs: number[], mode: CyclingStrategy) {
  const legs = requested.slice()
  const reused = new Set<number>()
  const started = performance.now()
  for (const i of jobs) {
    const leg = state.legs[i], from = state.waypoints[i], to = state.waypoints[i + 1]
    if (!from || !to || leg.isPending || leg.isDirectFallback || activeLegTokens.has(leg.id) ||
        leg.mergedBreaks?.length || mergedStopIndices(leg)?.length || reviews.has(leg.id)) continue
    const start = routedAnchor(state.legs[i - 1], true), end = routedAnchor(state.legs[i + 1], false)
    const a = start ? { ...from, lon: start[0], lat: start[1] } : from
    const b = end ? { ...to, lon: end[0], lat: end[1] } : to
    const key = buildLegCacheKey(logicalStop(a, from), logicalStop(b, to), mode, leg.viaCoords)
    const read = (id: string) => getCachedLeg(a, b, i, i + 1, mode, leg.viaCoords, leg.id, id)
    const hit = read(key) ?? read(strategySnapshotKey(key, leg.id))
    if (!hit || hit.mode !== mode || hit.reviewPending || hit.isPending || hit.selectedAlternativeId ||
        !keepsRoadEndpoints(leg.coordinates, hit.coordinates) || checkTransferJoin(legs, i, hit).isDirectFallback) continue
    // Test against neighbours already accepted in this pass as well as the old geometry of pending legs.
    if (!joinsRoadNeighbours(legs, i, hit)) continue
    legs[i] = hit
    reused.add(i)
  }
  if (!reused.size) return
  if (reused.size === jobs.length) legCache.reuseMeasurements(legs)
  let routingLogs = state.routingLogs
  for (const i of reused) routingLogs = appendLog(routingLogs,
    routeLog(routeJobKey(++legJobTokenSeq), legs[i], performance.now() - started, state.passagePreferences))
  return { reused, update: { legs, routingLogs, cuePoints: syncCueDistances(state.cuePoints, legs) } }
}

function joinsRoadNeighbours(legs: RouteLeg[], i: number, hit: RouteLeg) {
  const points = [[routedAnchor(legs[i - 1], true), routedAnchor(hit, false)],
    [routedAnchor(hit, true), routedAnchor(legs[i + 1], false)]]
  return points.every(([a, b]) => !a || !b || fastHaversineMeters(a[0], a[1], b[0], b[1]) <= 2)
}

let strategyRevision = 0
async function changeCyclingStrategy(get: () => AppState, set: SetAppState, mode: CyclingStrategy, legIndex?: number): Promise<void> {
  const s = get()
  const indices = legIndex === undefined ? s.legs.flatMap((leg, i) => isCyclingMode(leg.mode) ? [i] : []) : [legIndex]
  const legs = [...s.legs]
  const jobs: number[] = []
  let changed = false
  for (const index of indices) {
    const leg = legs[index]
    if (leg.requestedMode === mode && activeLegTokens.has(leg.id)) continue
    if (leg.mode === mode && !leg.isDirectFallback) {
      if (!leg.requestedMode && (!leg.isPending || activeLegTokens.has(leg.id))) continue
      cancelLegJob(leg.id)
      if (!leg.isPending) {
        legs[index] = { ...leg, requestedMode: undefined, strategyIssue: undefined }
        changed = true
        continue
      }
    }
    legs[index] = { ...leg, requestedMode: mode, strategyIssue: undefined }
    changed = true
    jobs.push(index)
  }
  if (!changed) return
  legCache.rememberMeasurements(s.legs)
  const revision = ++strategyRevision
  const cache = reuseStrategy(s, legs, jobs, mode)
  const pending = jobs.filter(i => !cache?.reused.has(i))
  set({ legs, isRouting: activeLegTokens.size > 0, ...cyclingHistory(s, mode, legIndex), focusedRisk: null, ...cache?.update })
  if (pending.length) await recomputeLegsBatch(get, set, pending, { strategyChange: true, refreshInPlace: true,
    keepSolvedOnFailure: true, surfaceWarningToast: false })
  const current = get()
  if (revision !== strategyRevision || !jobs.length || current.legs.length !== s.legs.length ||
      current.waypoints.some((p, i) => p.lon !== s.waypoints[i]?.lon || p.lat !== s.waypoints[i]?.lat) ||
      current.legs.some((l, i) => l.id !== s.legs[i].id || l.isPending || l.isDirectFallback || l.requestedMode ||
        s.legs[i].isPending || s.legs[i].isDirectFallback) || jobs.some(i => current.legs[i].mode !== mode)) return
  const before = measureCompletedRoutes(s.legs), after = measureCompletedRoutes(current.legs)
  const delta = (n: number, digits = 0) => (n > 0 ? '+' : '') + n.toFixed(digits)
  const summary = [pending.length ? '较上条路线' : '已复用路线', delta((after.distanceM - before.distanceM) / 1000, 2) + ' km']
  if (!before.partialElevation && !after.partialElevation) summary.push('爬升 ' + delta(after.ascentM - before.ascentM) + ' m')
  current.pushToast(summary.join(' · '), 'info', 'strategy')
}

async function recomputeLegsBatch(
  get: () => AppState,
  set: SetAppState,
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
    strategyChange,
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
    if (!leg || leg.mode === 'transfer') continue
    const mode = overrideMode ?? leg.requestedMode ?? leg.mode
    if (onlyCycling && !isCyclingMode(leg.mode)) continue
    if (skipLockedLongVia && leg.lockedGeometry && leg.viaCoords && leg.viaCoords.length > 4) {
      continue
    }
    const fromWp = s.waypoints[i]
    const toWp = s.waypoints[i + 1]
    if (!fromWp || !toWp) continue

    const keepGeometry = (opts.keepSolvedOnFailure || (opts.refreshInPlace && !!leg.mergedBreaks?.length)) &&
      Boolean(routedAnchor(leg, false))
    const previousEnd = routedAnchor(s.legs[i - 1], true)
    const followingStart = routedAnchor(s.legs[i + 1], false)
    const start = strategyChange ? previousEnd : keepGeometry ? leg.coordinates[0] : undefined
    const end = strategyChange ? followingStart : keepGeometry ? leg.coordinates.at(-1) : undefined
    const routeFrom = start ? { ...fromWp, lon: start[0], lat: start[1] } : fromWp
    const routeTo = end ? { ...toWp, lon: end[0], lat: end[1] } : toWp
    const legId = leg.id
    const fromWpId = fromWp.id
    const toWpId = toWp.id
    const viaCoords = mapViaCoords ? mapViaCoords(leg) : leg.viaCoords
    const token = beginLegJob(legId)
    if (!opts.refreshInPlace) pendingLegIds.add(legId)

    const reportStrategyIssue = (strategyIssue: string) => set((curr) => ({ legs: curr.legs.map((current) =>
      current.id === legId && current.requestedMode === mode ? { ...current, strategyIssue } : current) }))

    jobs.push(
      (async () => {
        try {
          const pendingWrites: Array<() => void> = []
          let resolved = await computeLeg(
            routeFrom,
            routeTo,
            i,
            i + 1,
            mode,
            viaCoords,
            legId,
            token,
            { bypassCache, strategyChange, pendingWrites, originalStops: [fromWp, toWp], keepOnTransientFailure: opts.refreshInPlace && !leg.isPending &&
              (!leg.isDirectFallback || leg.parts?.some((part) => part.source !== 'direct') ||
                leg.risks?.some((risk) => risk.access)) }
          )
          if (resolved.aborted || !isLegJobActive(legId, token)) {
            return
          }
          const currentLegs = get().legs
          const liveIndex = currentLegs.findIndex(l => l.id === legId)
          if (liveIndex < 0) return
          resolved = checkTransferJoin(currentLegs, liveIndex, resolved)
          const matches = (expected: Coord | undefined, actual: Coord | undefined) =>
            !expected || (actual && fastHaversineMeters(expected[0], expected[1], actual[0], actual[1]) <= 2)
          const checkNeighbours = resolved.accessRerouted || strategyChange
          const connected = matches(checkNeighbours ? routedAnchor(currentLegs[liveIndex - 1], true) : start, resolved.coordinates[0]) &&
            matches(checkNeighbours ? routedAnchor(currentLegs[liveIndex + 1], false) : end, resolved.coordinates.at(-1))
          if (!connected && resolved.accessRerouted === 'prohibition' && (strategyChange || keepGeometry)) {
            resolved = { ...resolved, coordinates: [], distanceM: 0, ascentM: 0, descentM: 0,
              isDirectFallback: true, blockedByProhibition: true, parts: undefined, review: undefined,
              routingIssue: { code: 'disconnected' },
              warning: '已避开禁骑路段，绕行与相邻分段未接通，请重算相邻分段' }
          }
          if (keepGeometry && (resolved.isDirectFallback || !connected)) {
            if (resolved.blockedByProhibition || resolved.risks?.some((risk) => affectsPreviousRoad(leg, risk))) {
              const previousKey = buildLegCacheKey(fromWp, toWp, leg.mode, leg.viaCoords)
              legCache.delete(previousKey)
              legCache.delete(strategySnapshotKey(previousKey, legId))
            } else if (strategyChange) {
              reportStrategyIssue(resolved.limitExceededM ? ROUTE_LEG_LIMIT_MESSAGE :
                resolved.isDirectFallback ? '策略未生效，可重算' : '新路线与相邻分段未接通，可重算')
              return
            } else {
              if (!shownWarningToast) {
                shownWarningToast = true
                get().pushToast(leg.mergedBreaks?.length ? '分段重算未接通，已保留合并路线' : '部分路段换用新策略未接通，已保留原路线', 'warning')
              }
              return
            }
          }
          if (strategyChange && !connected && !resolved.isDirectFallback) {
            reportStrategyIssue('新路线与相邻分段未接通，可重算')
            return
          }
          if (surfaceWarningToast && resolved.isDirectFallback && resolved.warning && !shownWarningToast) {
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
            if (connected && !resolved.isDirectFallback) pendingWrites.forEach(write => write())
            const updated = [...curr.legs]
            updated[li] = {
              ...resolved,
              ...(strategyChange && resolved.isDirectFallback && isCyclingMode(mode) && mode !== 'cycle-frontage' ? {
                mode: leg.mode, requestedMode: mode, strategyIssue: resolved.limitExceededM ? ROUTE_LEG_LIMIT_MESSAGE : '策略未生效，可重算'
              } : {}),
              isPending: undefined,
              id: curr.legs[li].id,
              fromIndex: li,
              toIndex: li + 1
            }
            return { legs: updated, cuePoints: syncCueDistances(curr.cuePoints, updated) }
          })
        } catch (err) {
          if (strategyChange && isLegJobActive(legId, token)) {
            reportStrategyIssue('策略未生效，可重算')
          } else if (toastOnErrorPrefix && isLegJobActive(legId, token)) {
            get().pushToast(`${toastOnErrorPrefix}: ${(err as Error).message}`, 'error')
          }
        } finally {
          finishLegJob(legId, token)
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

export function resumeDraftLegs() {
  resumePendingLegs(useAppStore.getState, useAppStore.setState, useAppStore.getState().legs)
}

function resumePendingLegs(get: () => AppState, set: SetAppState, legs: RouteLeg[]): void {
  const cyclingChanges: number[] = []
  const newLegs: number[] = []
  legs.forEach((leg, index) => {
    if (leg.requestedMode && !leg.strategyIssue) cyclingChanges.push(index)
    else if (leg.isPending) newLegs.push(index)
  })
  if (newLegs.length) void recomputeLegsBatch(get, set, newLegs, { onlyCycling: false })
  if (cyclingChanges.length) void recomputeLegsBatch(get, set, cyclingChanges, { strategyChange: true,
    refreshInPlace: true, keepSolvedOnFailure: true, surfaceWarningToast: false })
}

export const useAppStore = create<AppState>((set, get) => ({
  mode: 'planner',
  theme: getStorage()?.getItem('meridian_theme') === 'dark' ? 'dark' : 'light',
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
  showContours: getStorage()?.getItem('meridian_contours') !== '0',
  showRouteAlternatives: true,
  choicePrompt: null,
  corridorJobs: {},

  project: null,
  importedRawTracks: [],
  selectedSegmentId: null,
  roadCandidates: [],

  routeName: '新建骑行路书',
  defaultRoutingMode: 'cycle-main',
  nogoPoints: currentNogoPoints,
  waypoints: [],
  legs: [],
  cuePoints: [],
  isRouting: false,
  routeProgress: {},
  routeWork: {},
  routeTileProgress: {},
  undoStack: [],
  redoStack: [],
  hoverCoord: null,
  draggingProfile: false,
  focusedRisk: null,
  dismissedRiskKeys: currentDismissedRiskKeys,

  searchResults: [],
  selectedSearchId: null,
  amapKey: getStorage()?.getItem('roadplan_amap_key') ?? '',
  searchHistory: loadSearchHistory(),
  pendingInsertLegIndex: null,

  activeModal: 'none',
  routingPriority: 'smart',
  passagePreferences: loadPassagePreferences(),
  routingLogs: [],
  clearRoutingLogs: () => set({ routingLogs: [] }),
  localRoutingStatus: null,
  lastAuditReport: null,
  isDrawingPrivacyPolygon: false,
  isDrawingFreehand: false,
  toasts: [],

  setMode: (mode) => set({ mode }),
  toggleTheme: () => {
    const theme = get().theme === 'dark' ? 'light' : 'dark'
    try { getStorage()?.setItem('meridian_theme', theme) } catch {}
    set({ theme })
  },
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
  toggleLayer: (key) => set((s) => {
    const visible = !s[key]
    if (key === 'showContours') {
      try { getStorage()?.setItem('meridian_contours', visible ? '1' : '0') } catch {}
    }
    return { [key]: visible }
  }),
  setActiveModal: (activeModal, coverageLegId) => set({ activeModal, coverageLegId }),
  setProject: (project) => {
    const previous = get().project
    const routingScopeChanged = previous?.filePath !== project.filePath ||
      JSON.stringify(previous?.privacyZones) !== JSON.stringify(project.privacyZones)
    projectRevision++
    if (routingScopeChanged) {
      routingScope++
      legCache.clear()
      const clearReviews = (legs: RouteLeg[]) => legs.map((leg) => leg.review ?
        { ...leg, review: undefined, originalPath: undefined, selectedAlternativeId: undefined } : leg)
      const clearSnapshotReview = (snapshot: PlannerSnapshot) => ({ ...snapshot, legs: clearReviews(snapshot.legs) })
      set((state) => ({
        project,
        waypoints: state.waypoints.map(w => w.place && !canResolvePlace([w.lon, w.lat], project.privacyZones) ? { ...w, place: undefined } : w),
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
  setHoverCoord: (hoverCoord, draggingProfile = false) => set({ hoverCoord, draggingProfile }),
  reconstructCorridor: async (legId, choiceId) => {
    const s = get()
    const leg = s.legs.find(l => l.id === legId)
    const review = leg?.review
    const choice = review?.alternatives?.find(a => a.id === choiceId)
    if (!leg || !review || !choice || !canReconstructCorridor(choice) || leg.isPending || leg.reviewPending ||
        s.corridorJobs[legId] || activeLegTokens.has(legId) || !isCyclingMode(leg.mode)) return
    const from = s.waypoints[leg.fromIndex], to = s.waypoints[leg.toIndex]
    if (!from || !to) return
    const started = performance.now()
    const logTrial = (path?: RouteLeg['originalPath'], diagnostics?: RouteLeg['diagnostics']) => {
      const route = { ...leg, ...path, distanceM: path?.distanceM ?? 0, parts: path?.parts, risks: path?.risks,
        diagnostics, review: undefined, isDirectFallback: !path }
      const item = routeLog(job.key, route, performance.now() - started, s.passagePreferences, true)
      set(state => ({ routingLogs: appendLog(state.routingLogs, item) }))
    }
    const job = { key: 'corridor:' + ++legJobTokenSeq, choiceId, leg, revision: projectRevision, pins: pinSignature(s, leg) }
    set({ corridorJobs: { ...s.corridorJobs, [legId]: job } })
    try {
      const reference = leg.auditIncomplete && leg.originalPath ? leg.originalPath : routeGeometry(leg)
      const prohibitions = [reference, leg, ...review.alternatives?.map(a => a.path) ?? []]
        .flatMap(path => path.risks ?? []).filter(r => r.access === 'prohibited')
      const result = await getRoadPlanApi().reconstructCorridor({
        requestKey: job.key, reference, choice, prohibitions, nogos: s.nogoPoints,
        passagePreferences: s.passagePreferences,
        waypoints: [[from.lon, from.lat], ...leg.viaCoords ?? [], [to.lon, to.lat]]
      })
      const state = get()
      if (state.corridorJobs[legId] !== job || !state.legs.includes(leg) ||
          projectRevision !== job.revision || job.pins !== pinSignature(state, leg)) return
      if ('error' in result) {
        logTrial()
        return state.pushToast(result.error, 'warning')
      }
      logTrial(result.alternative.path, result.diagnostics)
      const { [legId]: _done, ...others } = state.corridorJobs
      const alternatives = (review.alternatives ?? []).filter(a => a.reconstructedFrom !== choiceId)
      const updated = { ...leg, review: { ...review, alternatives: [...alternatives, result.alternative] } }
      set({ corridorJobs: others, legs: state.legs.map(item => item === leg ? updated : item) })
      state.pushToast('3D 路网备选已生成，可在路线详情中比较和切换')
    } catch {
      if (get().corridorJobs[legId] === job) {
        logTrial()
        get().pushToast('走廊试算失败，请稍后重试', 'warning')
      }
    } finally {
      const { [legId]: current, ...others } = get().corridorJobs
      if (current === job) set({ corridorJobs: others })
    }
  },
  selectRouteAlternative: (legId, choiceId) => {
    const s = get()
    if (s.choicePrompt) set({ choicePrompt: null })
    const leg = s.legs.find((item) => item.id === legId)
    const expired = () => s.pushToast('路线方案已更新，请重新选择', 'warning')
    if (!leg?.review) return expired()
    if (leg.selectedAlternativeId === choiceId) choiceId = undefined
    const option = choiceId ? leg.review.alternatives?.find((choice) => choice.id === choiceId) : undefined
    if (leg.isPending || activeLegTokens.has(legId)) return s.pushToast('该路段正在核对，请稍后再选')
    const path = choiceId ? option?.path : leg.originalPath
    if (!path || path.coordinates.length < 2) return expired()
    if (isCyclingMode(leg.mode) && Math.max(path.distanceM, option?.providerTrip?.reportedDistanceM ?? 0) > ROUTE_LEG_LIMIT_M) return s.pushToast(ROUTE_LEG_LIMIT_MESSAGE, 'warning')
    const risks = filterDismissedRisks(path.risks, currentDismissedRiskSet)
    const updated: RouteLeg = {
      ...leg, ...routeGeometry(path), risks, reviewPending: undefined,
      isDirectFallback: path.parts?.some((part) => part.source === 'direct') || undefined,
      needsManualVerify: needsVerification(path, leg.mode, risks),
      originalPath: choiceId ? leg.originalPath ?? routeGeometry(leg) : undefined,
      selectedAlternativeId: choiceId
    }
    const next = s.legs.map((item) => item === leg ? updated : item)
    const legs = joinSelectedProviderStops(next) ?? next
    if (legs.some((item, index) => item !== next[index] && exceedsSegmentLimit(item))) {
      return s.pushToast(ROUTE_LEG_LIMIT_MESSAGE, 'warning')
    }
    set({ legs, cuePoints: syncCueDistances(s.cuePoints, legs), focusedRisk: null,
      undoStack: pushHistory(s.undoStack, createSnapshot(s)), redoStack: [] })
  },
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
        maxGradePct: risk.maxGradePct,
        elevationChangeM: risk.elevationChangeM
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
        target.risks !== undefined ? target.risks : detectSteepGradeRisks(target.coordinates, unknownGradeEdges(target.parts))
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
        const steep = detectSteepGradeRisks(leg.coordinates, unknownGradeEdges(leg.parts))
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
  setLocalRoutingStatus: (localRoutingStatus) => set(s => {
    const previous = s.localRoutingStatus?.online?.startupChecks
    const current = localRoutingStatus.online?.startupChecks
    if (previous?.length && !current?.length) return {}
    let routingLogs = s.routingLogs
    for (const check of current ?? []) {
      if (!previous?.some(item => item.target === check.target && item.checkedAt === check.checkedAt)) {
        routingLogs = appendLog(routingLogs, startupLog(check))
      }
    }
    return { localRoutingStatus, routingLogs }
  }),
  setLastAuditReport: (lastAuditReport) => set({ lastAuditReport }),
  setDrawingPrivacyPolygon: (isDrawingPrivacyPolygon) => set({ isDrawingPrivacyPolygon }),
  setDrawingFreehand: (isDrawingFreehand) => set({ isDrawingFreehand }),

  pushToast: (message, type = 'info', group) => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    set((s) => {
      // Deduplicate identical active toast messages and keep at most 4 visible toasts
      const filtered = s.toasts.filter((t) => t.message !== message && (!group || t.group !== group))
      return { toasts: [...filtered.slice(-3), { id, message, type, group }] }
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
    if (get().amapKey === amapKey) return
    getStorage()?.setItem('roadplan_amap_key', amapKey)
    providerRevision++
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
  setDefaultRoutingMode: (value) => set((s) => {
    const defaultRoutingMode = plannerMode(value)
    if (defaultRoutingMode === 'transfer') return s
    const terminal = s.waypoints.at(-1)
    if (terminal?.nextMode === undefined) return { defaultRoutingMode }
    const waypoints = [...s.waypoints]
    consumeWaypointMode(waypoints, waypoints.length - 1)
    return { defaultRoutingMode, waypoints, ...nextModeHistory(s, terminal.id) }
  }),
  setCyclingStrategy: async (mode) => {
    const s = get()
    if (!s.legs.length) {
      s.setDefaultRoutingMode(mode)
      return
    }
    await changeCyclingStrategy(get, set, mode)
  },

  setPassagePreferences: async (value) => {
    const s = get()
    const passagePreferences = normalizePassagePreferences(value)
    if (passagePreferences.river === s.passagePreferences.river &&
        passagePreferences.mountain === s.passagePreferences.mountain) return
    if (!s.legs.some(l => isCyclingMode(l.mode))) {
      set({ passagePreferences })
      return
    }
    const before = createSnapshot(s, true)
    set({ passagePreferences, choicePrompt: null, focusedRisk: null,
      undoStack: pushHistory(s.undoStack, before), redoStack: [] })
    await recomputeLegsBatch(get, set, 'all', {
      refreshInPlace: true, keepSolvedOnFailure: true, toastOnErrorPrefix: '通行偏好重算未完成'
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
      if (!isCyclingMode(leg.mode)) continue
      if (leg.coordinates.some((c) => fastHaversineMeters(c[0], c[1], lon, lat) <= detectRadiusM)) {
        targetIndices.push(i)
      }
    }
    await recomputeLegsBatch(get, set, targetIndices, {
      onlyCycling: true,
      bypassCache: true,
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
      if (!isCyclingMode(leg.mode)) continue
      if (leg.coordinates.some((c) => fastHaversineMeters(c[0], c[1], target.lon, target.lat) <= detectRadiusM)) {
        targetIndices.push(i)
      }
    }
    await recomputeLegsBatch(get, set, targetIndices, {
      onlyCycling: true,
      bypassCache: true,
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
      bypassCache: true,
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
        undoStack: pushHistory(s.undoStack, snap),
        redoStack: []
      })
      return
    }

    const fromIndex = nextWps.length - 2
    const legMode = consumeWaypointMode(nextWps, fromIndex) ?? s.defaultRoutingMode
    const original = nextWps[fromIndex]
    const fromWp = isCyclingMode(legMode) ? routingWaypoint(s, fromIndex) : original
    const cached = fromWp === original && getCachedLeg(fromWp, wp, nextWps.length - 2, nextWps.length - 1, legMode)
    if (cached) {
      const nextLegs = reindexLegs([...s.legs, cached], nextWps)
      set({
        waypoints: nextWps,
        legs: nextLegs,
        cuePoints: syncCueDistances(s.cuePoints, nextLegs),
        undoStack: pushHistory(s.undoStack, snap),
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
      undoStack: pushHistory(s.undoStack, snap),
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
        token,
        { originalStops: [original, wp] }
      )
      if (resolved.aborted || !isLegJobActive(legId, token)) return
      const port = canSetTransfer(resolved) && resolved.routingIssue?.port
      if (!port && resolved.isDirectFallback && resolved.warning) get().pushToast(resolved.warning, 'warning')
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
      if (port && isLegJobActive(legId, token)) {
        finishLegJob(legId, token)
        const index = get().legs.findIndex(l => l.id === legId)
        if (index < 0) return
        get().pushToast(`经${port.name}换乘，导航分段导出。请自行确认通关及携车条件`, 'info')
        await get().setTransfer(index, port.endpoints)
      }
    } catch (err) {
      get().pushToast(`算路失败: ${(err as Error).message}`, 'error')
    } finally {
      finishLegJob(legId, token)
    }
  },

  moveWaypoint: async (index, lon, lat) => {
    const s = get()
    if (index < 0 || index >= s.waypoints.length) return
    const snap = createSnapshot(s)
    const nextWps = s.waypoints.map((w, i) => (i === index ? { ...w, lon, lat, place: undefined, label: undefined } : w))
    const nextLegs = [...s.legs]
    const jobs = [index - 1, index].filter((i) => i >= 0 && i + 1 < nextWps.length && s.legs[i]?.mode !== 'transfer').map((i) => {
      const existing = s.legs[i]
      if (existing) cancelLegJob(existing.id)
      const mode = existing?.requestedMode ?? existing?.mode ?? s.defaultRoutingMode
      const from = i !== index && isCyclingMode(mode) ? routingWaypoint(s, i) : nextWps[i]
      const to = i + 1 !== index && isCyclingMode(mode) ? routingWaypoint(s, i + 1) : nextWps[i + 1]
      const via = existing?.viaCoords
      const moveEnd = i < index
      const anchor = moveEnd ? via?.at(-1) : via?.[0]
      const id = nextLegId(`leg_${from.id}_${to.id}`)
      const pending = buildPendingLeg(id, from, to, i, i + 1, mode, via)
      let fixed: LegGeometry | undefined
      // A repeated drag can reuse the audited piece saved by the previous drag.
      // Its route parts stop before the one uncomputed edge of the placeholder.
      if (existing && existing.mode === mode && !existing.isDirectFallback && anchor) {
        const end = existing.coordinates.length - 1
        const boundary = moveEnd ? existing.parts?.at(-1)?.endIndex : existing.parts?.[0]?.startIndex
        const at = existing.isPending
          ? (boundary === (moveEnd ? end - 1 : 1) ? boundary : -1)
          : projectBends(existing.coordinates, via!)?.at(moveEnd ? -1 : 0)?.index ?? -1
        if (at > 0 && at < end) {
          fixed = moveEnd ? sliceLegGeometry(existing, 0, at) : sliceLegGeometry(existing, at, end)
          Object.assign(pending, fixed, moveEnd ? { coordinates: [...fixed.coordinates, [lon, lat]] } : {
            coordinates: [[lon, lat], ...fixed.coordinates],
            parts: fixed.parts?.map((p) => ({ ...p, startIndex: p.startIndex + 1, endIndex: p.endIndex + 1 }))
          })
        }
      }
      nextLegs[i] = pending
      return { i, id, from, to, mode, via, moveEnd, fixed, token: beginLegJob(id) }
    })
    set({
      waypoints: nextWps,
      legs: nextLegs,
      cuePoints: jobs.length ? s.cuePoints : syncCueDistances(s.cuePoints, nextLegs),
      undoStack: pushHistory(s.undoStack, snap),
      redoStack: [],
      isRouting: activeLegTokens.size > 0
    })

    await Promise.all(jobs.map(async ({ i, id, token, from, to, mode, via, moveEnd, fixed }) => {
      const active = () => isLegJobActive(id, token)
      try {
        const pendingWrites: Array<() => void> = []
        let resolved: (RouteLeg & { aborted?: boolean }) | undefined
        if (fixed && typeof plannerApi()?.onRouteReviewUpdate !== 'function') {
          const [x, y] = moveEnd ? fixed.coordinates.at(-1)! : fixed.coordinates[0]
          const viaWp = { ...(moveEnd ? from : to), lon: x, lat: y }
          const changed = await computeLeg(moveEnd ? viaWp : from, moveEnd ? to : viaWp,
            i, i + 1, mode, undefined, id, token, { dragEdit: true, pendingWrites })
          if (changed.aborted || !active()) return
          const joined = joinLegGeometry(moveEnd ? [fixed, changed] : [changed, fixed], mode)
          if (changed.coordinates.length >= 2 && !changed.limitExceededM && !changed.routingIssue &&
              (!joined.isDirectFallback || changed.isDirectFallback)) {
            const combined = buildLegFromPrecomputedCoords(from, to, i, i + 1, mode, joined, via, id)
            if (!isCyclingMode(mode) || combined.distanceM <= ROUTE_LEG_LIMIT_M) resolved = combined
          }
        }
        if (!resolved) pendingWrites.length = 0
        const result = checkTransferJoin(nextLegs, i, resolved ??
          await computeLeg(from, to, i, i + 1, mode, via, id, token, { dragEdit: true, pendingWrites,
            originalStops: [nextWps[i], nextWps[i + 1]] }))
        if (result.aborted || !active()) return
        if (result.isDirectFallback && result.warning) get().pushToast(result.warning, 'warning')
        set((curr) => {
          const li = curr.legs.findIndex((l) => l.id === id)
          if (li === -1) return curr
          if (!result.isDirectFallback) pendingWrites.forEach(write => write())
          const updated = [...curr.legs]
          updated[li] = { ...result, isPending: undefined, fromIndex: li, toIndex: li + 1 }
          return { legs: updated, cuePoints: syncCueDistances(curr.cuePoints, updated) }
        })
      } catch (err) {
        if (active()) get().pushToast(`移动途经点重算失败: ${(err as Error).message}`, 'error')
      } finally {
        finishLegJob(id, token)
      }
    }))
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
    if (s.legs.some(l => l.mode === 'transfer' && !nextWps.some((w, i) =>
      w.id === l.fromWaypointId && nextWps[i + 1]?.id === l.toWaypointId))) {
      s.pushToast(transferEditWarning, 'warning')
      return
    }

    if (nextWps.length < 2) {
      set({
        waypoints: nextWps,
        legs: [],
        pendingInsertLegIndex: null,
        undoStack: pushHistory(s.undoStack, snap),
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
      if (fId) departureModes.set(fId, l.requestedMode ?? l.mode)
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

    const retainedIds = new Set(nextLegs.map((leg) => leg.id))
    for (const leg of s.legs) if (!retainedIds.has(leg.id)) cancelLegJob(leg.id)
    const reindexed = reindexLegs(nextLegs, nextWps)
    set({
      waypoints: nextWps,
      legs: reindexed,
      cuePoints: pendingJobs.length === 0 ? syncCueDistances(s.cuePoints, reindexed) : s.cuePoints,
      pendingInsertLegIndex: null,
      undoStack: pushHistory(s.undoStack, snap),
      redoStack: [],
      isRouting: activeLegTokens.size > 0
    })

    if (pendingJobs.length === 0) return

    for (let cursor = 0; cursor < pendingJobs.length; cursor += 2) {
      const batch = pendingJobs.slice(cursor, cursor + 2)
      await Promise.all(
        batch.map(async (job) => {
            if (!isLegJobActive(job.legId, job.token)) return
            try {
              const resolved = await computeLeg(
                job.from,
                job.to,
                job.idx,
                job.idx + 1,
                job.mode,
                undefined,
                job.legId,
                job.token
              )
              if (resolved.aborted || !isLegJobActive(job.legId, job.token)) return
              set((curr) => {
                const li = curr.legs.findIndex((l) => l.id === job.legId)
                if (li === -1) return curr
                const updated = [...curr.legs]
                updated[li] = { ...resolved, isPending: undefined, fromIndex: li, toIndex: li + 1 }
                return { legs: updated, cuePoints: syncCueDistances(curr.cuePoints, updated) }
              })
            } catch (err) {
              if (isLegJobActive(job.legId, job.token)) get().pushToast(`互换点位重算失败: ${(err as Error).message}`, 'error')
            } finally {
              finishLegJob(job.legId, job.token)
            }
        })
      )
    }
  },

  insertWaypointAtLeg: async (legIndex, lon, lat, label) => {
    const s = get()
    if (legIndex < 0 || legIndex >= s.legs.length) return null
    if (s.legs[legIndex].mode === 'transfer') {
      s.pushToast(transferEditWarning, 'warning')
      return null
    }
    const snap = createSnapshot(s)
    const existingLeg = normalizeRouteElevations(s.legs)[legIndex]
    const mode = existingLeg.requestedMode ?? existingLeg.mode
    cancelLegJob(existingLeg.id)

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
    const controls = projectBends(coords, existingLeg.viaCoords ?? [])
    for (const [i, v] of (existingLeg.viaCoords ?? []).entries()) {
      const distance = Math.round(controls?.[i].alongM ?? computeDistanceAlongRouteMeters([existingLeg], ...v).distanceM)
      if (distance < projection.distanceM) viaA.push(v)
      else if (distance > projection.distanceM) viaB.push(v)
    }
    const viaAArg = viaA.length > 0 ? viaA : undefined
    const viaBArg = viaB.length > 0 ? viaB : undefined

    // On-route insertion keeps the surveyed geometry and its audit evidence.
    if (mode === existingLeg.mode && !existingLeg.isPending && !existingLeg.isDirectFallback &&
        projection.distanceM > 1 && projection.distanceM < computeGeodesicLengthMeters(coords) - 1 &&
        fastHaversineMeters(projection.snappedLon, projection.snappedLat, lon, lat) <= 80) {
      const { segmentEndIndex, fraction } = projection
      const splitIdx = fraction === 0 ? segmentEndIndex - 1 : segmentEndIndex
      const splitPt = fraction === 0 || fraction === 1 ? coords[splitIdx]
        : measureCompletedRoutes(s.legs).legs[legIndex].gradeGaps?.has(splitIdx) ? [projection.snappedLon, projection.snappedLat] as Coord
        : interpolateRouteCoordinate(coords[splitIdx - 1], coords[splitIdx], fraction)
      const sampledLeg = fraction > 0 && fraction < 1 ? {
        ...existingLeg,
        coordinates: [...coords.slice(0, splitIdx), splitPt, ...coords.slice(splitIdx)],
        mergedBreaks: existingLeg.mergedBreaks?.map(i => i + Number(i >= splitIdx)),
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
        undoStack: pushHistory(s.undoStack, snap),
        redoStack: [],
        isRouting: activeLegTokens.size > 0
      })
      if (isCyclingMode(mode) && typeof plannerApi()?.onRouteReviewUpdate === 'function') {
        await recomputeLegsBatch(get, set, [legIndex, legIndex + 1])
      }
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
      undoStack: pushHistory(s.undoStack, snap),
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
          from === fromWp && isCyclingMode(mode) ? routingWaypoint(s, legIndex) : from,
          to === toWp && isCyclingMode(mode) ? routingWaypoint(s, legIndex + 1) : to,
          iFrom,
          iFrom + 1,
          mode,
          viaArg,
          targetLegId,
          targetToken,
          { originalStops: [from, to] }
        )
        if (resolved.aborted || !isLegJobActive(targetLegId, targetToken)) return
        if (resolved.isDirectFallback && resolved.warning) get().pushToast(resolved.warning, 'warning')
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
        undoStack: pushHistory(s.undoStack, snap),
        redoStack: []
      })
      return
    }

    const oldFirst = s.legs[0]
    if (oldFirst) cancelLegJob(oldFirst.id)
    const mode = oldFirst?.requestedMode ?? oldFirst?.mode ?? s.defaultRoutingMode
    const firstLegId = nextLegId(`leg_${wp.id}_${nextWps[1].id}`)
    const pendingFirst = buildPendingLeg(firstLegId, wp, nextWps[1], 0, 1, mode, oldFirst?.viaCoords)
    const firstToken = beginLegJob(firstLegId)

    set({
      waypoints: nextWps,
      legs: reindexLegs([pendingFirst, ...s.legs.slice(1)], nextWps),
      undoStack: pushHistory(s.undoStack, snap),
      redoStack: [],
      isRouting: activeLegTokens.size > 0
    })

    try {
      const resolved = await computeLeg(wp, nextWps[1], 0, 1, mode, oldFirst?.viaCoords, firstLegId, firstToken)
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
    if (index > 0 && index < s.waypoints.length - 1 &&
        (s.legs[index - 1].mode === 'transfer' || s.legs[index].mode === 'transfer')) {
      const mid = s.legs[index]?.mode === 'transfer' ? index : index - 1
      s.pushToast(canRematchTransfer(s.legs, mid) ? '可点「就近接续」更换两端，或改回骑行后删除' : transferEditWarning, 'warning')
      return
    }
    const snap = createSnapshot(s)
    const nextWps = s.waypoints.filter((_, i) => i !== index)

    // Case 1: fewer than 2 waypoints left -> 0 routing calls
    if (nextWps.length < 2) {
      clearAllLegJobs()
      void stopEngineRoute()
      set({
        waypoints: nextWps,
        legs: [],
        pendingInsertLegIndex: null,
        undoStack: pushHistory(s.undoStack, snap),
        redoStack: [],
        isRouting: false
      })
      return
    }

    // Case 2: deleted start waypoint -> O(1) drop first leg, 0 routing calls
    if (index === 0) {
      const dropped = s.legs[0]
      if (dropped) cancelLegJob(dropped.id)
      const nextLegs = reindexLegs(s.legs.slice(1), nextWps)
      set({
        waypoints: nextWps,
        legs: nextLegs,
        cuePoints: syncCueDistances(s.cuePoints, nextLegs),
        pendingInsertLegIndex: null,
        undoStack: pushHistory(s.undoStack, snap),
        redoStack: [],
        isRouting: activeLegTokens.size > 0
      })
      return
    }

    // Case 3: deleted end waypoint -> O(1) drop last leg, 0 routing calls
    if (index === s.waypoints.length - 1) {
      const dropped = s.legs[s.legs.length - 1]
      if (dropped) cancelLegJob(dropped.id)
      const nextLegs = reindexLegs(s.legs.slice(0, -1), nextWps)
      set({
        waypoints: nextWps,
        legs: nextLegs,
        cuePoints: syncCueDistances(s.cuePoints, nextLegs),
        pendingInsertLegIndex: null,
        undoStack: pushHistory(s.undoStack, snap),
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
    const bridgeMode = prevLeg?.requestedMode ?? prevLeg?.mode ?? nextLeg?.requestedMode ?? nextLeg?.mode ?? s.defaultRoutingMode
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
        undoStack: pushHistory(s.undoStack, snap),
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
      undoStack: pushHistory(s.undoStack, snap),
      redoStack: [],
      isRouting: activeLegTokens.size > 0
    })

    try {
      const bridgeLeg = await computeLeg(fromWp, toWp, index - 1, index, bridgeMode, viaArg, bridgeLegId, bridgeToken)
      if (bridgeLeg.aborted || !isLegJobActive(bridgeLegId, bridgeToken)) return
      if (bridgeLeg.isDirectFallback && bridgeLeg.warning) get().pushToast(bridgeLeg.warning, 'warning')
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
    }
  },

  rematchTransfer: async (index) => {
    const initial = get()
    if (!canRematchTransfer(initial.legs, index)) return
    const from = initial.waypoints[index - 1], to = initial.waypoints[index + 2]
    const point = (w: RouteWaypoint): BendPoint => [w.lon, w.lat]
    const port = await getRoadPlanApi().passengerAccess(point(from), point(to), initial.nogoPoints).catch(() => undefined)
    const s = get()
    if (s.project !== initial.project || s.nogoPoints !== initial.nogoPoints ||
        [index - 1, index, index + 1].some(i => s.legs[i] !== initial.legs[i] || activeLegTokens.has(s.legs[i].id))) return
    if (!port) {
      s.pushToast('附近没有可用的客运接续，已保留原路线', 'warning')
      return
    }
    const same = port.endpoints.map((p, i) => fastHaversineMeters(...point(s.waypoints[index + i]), ...p) <= 2)
    const outer = [index - 1, index + 1]
    const changed = outer.filter((i, n) => !same[n] || s.legs[i].isDirectFallback)
    if (changed.length) {
      const waypoints = [...s.waypoints], legs = [...s.legs]
      for (const [n, [lon, lat]] of port.endpoints.entries()) {
        if (!same[n]) waypoints[index + n] = { id: nextLegId('wp_transfer'), lon, lat }
      }
      legs[index] = transferLeg(nextLegId('leg_transfer'), waypoints[index], waypoints[index + 1], index)
      for (const i of changed) {
        cancelLegJob(legs[i].id)
        legs[i] = buildPendingLeg(nextLegId(), waypoints[i], waypoints[i + 1], i, i + 1, legs[i].mode)
      }
      set({ waypoints, legs, cuePoints: syncCueDistances(s.cuePoints, legs), pendingInsertLegIndex: null,
        choicePrompt: null, focusedRisk: null, undoStack: pushHistory(s.undoStack, createSnapshot(s)), redoStack: [] })
      await recomputeLegsBatch(get, set, changed, { surfaceWarningToast: false })
      const current = get().legs
      if (current[index] !== legs[index]) return
      if (changed.some(i => navigationExportIssue([current[i]]))) {
        get().pushToast('接续两侧未完全接通，可调整点位或撤销', 'warning')
        return
      }
    }
    get().pushToast(`就近经${port.name}换乘，请确认通关及携车条件`, 'info')
  },

  setTransfer: async (index, endpoints) => {
    const s = get()
    const leg = s.legs[index], from = s.waypoints[index], to = s.waypoints[index + 1]
    if (!leg || !from || !to) return
    if (leg.viaCoords?.length || leg.mergedBreaks?.length) {
      s.pushToast('请先清除拖线改道或拆分合并路段，保留原有途经点', 'warning')
      return
    }
    if (!canSetTransfer(leg) || activeLegTokens.has(leg.id)) {
      s.pushToast('仅未接通且无明确禁行的骑行分段可设置非骑行接续', 'warning')
      return
    }
    const near = (w: RouteWaypoint, p: BendPoint) => fastHaversineMeters(w.lon, w.lat, ...p) <= 2
    if (endpoints && (endpoints.length !== 2 || endpoints.some(([lon, lat]) =>
      !Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) ||
      near(to, endpoints[0]) || near(from, endpoints[1]) ||
      fastHaversineMeters(...endpoints[0], ...endpoints[1]) <= 2)) {
      s.pushToast('请按行进方向选择两个不同的有效接续位置', 'warning')
      return
    }
    cancelLegJob(leg.id)
    const waypoints = s.waypoints.slice(), legs = s.legs.slice()
    const middleId = nextLegId('leg_transfer')
    const point = ([lon, lat]: BendPoint) => ({ id: nextLegId('wp_transfer'), lon, lat })
    const before = endpoints && !near(from, endpoints[0]) ? point(endpoints[0]) : from
    const after = endpoints && !near(to, endpoints[1]) ? point(endpoints[1]) : to
    const middleIndex = index + Number(before !== from)
    const sides = [
      ...(before === from ? [] : [buildPendingLeg(nextLegId(), from, before, index, index + 1, leg.mode)]),
      transferLeg(middleId, before, after, middleIndex),
      ...(after === to ? [] : [buildPendingLeg(nextLegId(), after, to, middleIndex + 1, middleIndex + 2, leg.mode)])
    ]
    waypoints.splice(index + 1, 0, ...[before, after].filter(w => w !== from && w !== to))
    legs.splice(index, 1, ...sides)
    const updated = reindexLegs(legs, waypoints)
    set({ waypoints, legs: updated, cuePoints: syncCueDistances(s.cuePoints, updated),
      undoStack: pushHistory(s.undoStack, createSnapshot(s)), redoStack: [],
      pendingInsertLegIndex: null, choicePrompt: null, focusedRisk: null, isRouting: activeLegTokens.size > 0 })
    const riding = sides.filter(l => l.mode !== 'transfer')
    if (!riding.length) return
    await recomputeLegsBatch(get, set, riding.map(l => l.fromIndex), { surfaceWarningToast: false })
    const current = get().legs
    const at = current.findIndex(l => l.id === middleId)
    const solved = riding.map(l => current[at + l.fromIndex - middleIndex])
    if (at < 0 || solved.some((l, i) => l?.id !== riding[i].id)) return
    const failed = solved.filter(l => !l.isPending && navigationExportIssue([l]))
    if (failed.length) {
      const side = failed.length === 2 ? '两侧' : failed[0] === current[at - 1] ? '前段' : '后段'
      get().pushToast(`接续${side}未接通，请调整路点、重算或撤销`, 'warning')
    }
  },

  setWaypointMode: async (index, value) => {
    const mode = value && plannerMode(value)
    const s = get()
    if (mode === 'transfer') return
    const wp = s.waypoints[index]
    if (!wp) return
    if (s.legs[index]) {
      if (mode && s.legs[index].mode !== mode) await get().setLegMode(index, mode)
      return
    }
    if (index !== s.waypoints.length - 1 || wp.nextMode === mode) return
    const waypoints = s.waypoints.map((point, i) => i === index ? { ...point, nextMode: mode } : point)
    const preference = mode ?? wp.nextMode
    if (preference && isCyclingMode(preference)) {
      set({ waypoints, ...nextModeHistory(s, wp.id, mode) })
      return
    }
    set({ waypoints, undoStack: pushHistory(s.undoStack, createSnapshot(s)), redoStack: [] })
  },

  isLegRouting: (legId) => activeLegTokens.has(legId),
  reshapeLeg: async (leg, viaIndex, replace, target, picked, radiusM = 15) => {
    const plan = planStoreBend(leg, { viaIndex, replace }, target, picked, radiusM)
    if (!plan) return
    if (!plan.returning && plan.origin) bendOrigins.set(target, plan.origin)
    await get().updateLegBends(leg, plan.via)
  },
  clearLegBends: async (leg, index) => {
    if (!leg.viaCoords?.length) return
    const kept = leg.viaCoords.filter((v, i) => bendOrigins.get(v) === 'stop' || (index !== undefined && i !== index))
    if (kept.length !== leg.viaCoords.length) await get().updateLegBends(leg, kept, true)
  },
  updateLegBends: async (leg, via, clearing = false) => {
    const s = get()
    const index = currentBendLeg(s.legs, leg)?.fromIndex
    if (index === undefined || !isCyclingMode(leg.mode) || activeLegTokens.has(leg.id)) return
    if (leg.viaCoords?.some(point => bendOrigins.get(point) === 'stop' && !via.includes(point))) return
    const from = s.waypoints[index], to = s.waypoints[index + 1]
    if (!from || !to) return
    const points = bendSolvePoints(leg, [[from.lon, from.lat], [to.lon, to.lat]], via)
    const start = points[0], end = points.at(-1)!

    const token = beginLegJob(leg.id)
    const pins = pinSignature(s, leg)
    const revision = projectRevision
    set({ isRouting: true, activeBendLegId: leg.id })
    const preserveRoute = () => get().pushToast('改道未接通，已保留原路线', 'warning')
    try {
      let retraceM: number | undefined
      const pendingWrites: Array<() => void> = []
      const result = await computeLeg({ ...from, lon: start[0], lat: start[1] }, { ...to, lon: end[0], lat: end[1] },
        index, index + 1, leg.requestedMode ?? leg.mode, via, leg.id, token, {
          dragEdit: true, pendingWrites, originalStops: [from, to], onRetrace: meters => { retraceM = (retraceM ?? 0) + meters }
        })
      if (result.aborted || !isLegJobActive(leg.id, token)) return
      const active = get()
      const current = currentBendLeg(active.legs, leg)
      if (!current || revision !== projectRevision || pins !== pinSignature(active, current)) return
      const roadEndsMatch = leg.isDirectFallback || !via.length || keepsRoadEndpoints(leg.coordinates, result.coordinates)
      const removesProhibitedRoad = result.blockedByProhibition &&
        result.risks?.some((risk) => risk.access === 'prohibited' && affectsPreviousRoad(leg, risk))
      if (!removesProhibitedRoad && !result.isDirectFallback && !roadEndsMatch) {
        get().pushToast('改道与原路段端点未接通，已保留原路线', 'warning')
        return
      }
      if (!removesProhibitedRoad && result.isDirectFallback && (!clearing || !!result.limitExceededM)) {
        get().pushToast(bendFailure(result), 'warning')
        return
      }
      const previous = leg.viaCoords ?? [], remaining = result.viaCoords ?? []
      if (retraceM !== undefined && !clearing && !result.isDirectFallback && !result.blockedByProhibition &&
          result.accessRerouted !== 'prohibition' && !result.risks?.some(r => r.access === 'prohibited') &&
          previous.length === remaining.length && previous.every(([x, y], i) =>
            x === remaining[i][0] && y === remaining[i][1])) {
        if (current.reviewPending && result.reviewPending) {
          set(curr => ({ legs: curr.legs.map(item => item === current ? { ...current, reviewPending: result.reviewPending } : item) }))
        }
        get().pushToast(retraceM >= 100
          ? `该改道将额外往返约 ${(retraceM / 1000).toFixed(1)} km，已保留原路线`
          : '目标道路需原路折返，已保留原路线', 'warning')
        return
      }
      if (result.isDirectFallback && result.warning) get().pushToast(result.warning, 'warning')
      set((curr) => {
        const newIndex = curr.legs.indexOf(current)
        if (newIndex < 0) return curr
        if (!result.isDirectFallback) pendingWrites.forEach(write => write())
        const legs = [...curr.legs]
        legs[newIndex] = { ...result, fromIndex: newIndex, toIndex: newIndex + 1 }
        return { legs, cuePoints: syncCueDistances(curr.cuePoints, legs), focusedRisk: null,
          undoStack: pushHistory(curr.undoStack, createSnapshot(curr)), redoStack: [] }
      })
    } catch {
      if (isLegJobActive(leg.id, token)) preserveRoute()
    } finally {
      finishLegJob(leg.id, token)
    }
  },
  retryLeg: async (legId) => {
    const { legs } = get()
    const index = legs.findIndex((leg) => leg.id === legId)
    if (index < 0 || legs[index].mode === 'transfer' || activeLegTokens.has(legId)) return
    const strategyChange = legs[index].requestedMode ? true : undefined
    if (strategyChange) set({ legs: legs.map((leg, i) => i === index ? { ...leg, strategyIssue: undefined } : leg) })
    await recomputeLegsBatch(get, set, [index], {
      onlyCycling: false, bypassCache: true, refreshInPlace: true, surfaceWarningToast: false,
      strategyChange, keepSolvedOnFailure: strategyChange,
      toastOnErrorPrefix: '本段重算失败',
      mapViaCoords: (leg) => leg.viaCoords ?? (leg.mode === 'freehand' || leg.mode === 'ferry'
        ? leg.coordinates.slice(1, -1).map(([x, y]) => [x, y]) : undefined)
    })
  },
  cancelLegDownload: (legId) => {
    const token = activeLegTokens.get(legId)
    if (token === undefined || get().routeProgress[legId] !== 'preparing-coverage') return
    const feedback = '瓦片下载已取消，可重算本段'
    const pending = get().legs.some((leg) => leg.id === legId && leg.isPending)
    pendingLegReplies.get(token)?.()
    finishLegJob(legId, token, feedback)
    if (!pending) get().pushToast(feedback, 'info')
    void stopEngineRoute(routeJobKey(token))
  },
  setLegMode: async (legIndex, value) => {
    const mode = plannerMode(value)
    const s = get()
    if (legIndex < 0 || legIndex >= s.legs.length) return
    const existing = s.legs[legIndex]
    if (mode === 'transfer') return get().setTransfer(legIndex)
    if (existing.mode === 'transfer' && !isCyclingMode(mode)) return
    if (isCyclingMode(existing.mode) && isCyclingMode(mode)) {
      if (existing.mode === mode && !existing.requestedMode) return get().retryLeg(existing.id)
      await changeCyclingStrategy(get, set, mode, legIndex)
      return
    }
    if (existing.mode === mode) return get().retryLeg(existing.id)
    const fromWp = s.waypoints[legIndex]
    const toWp = s.waypoints[legIndex + 1]
    if (!fromWp || !toWp) return

    cancelLegJob(existing.id)
    const targetLegId = nextLegId(`leg_mode_${fromWp.id}_${toWp.id}`)
    set((curr) => ({
      legs: curr.legs.map((l, i) => (i === legIndex ? { ...l, id: targetLegId, mode, review: undefined,
        requestedMode: undefined, strategyIssue: undefined, limitExceededM: undefined,
        originalPath: undefined, selectedAlternativeId: undefined } : l)),
      undoStack: pushHistory(curr.undoStack, createSnapshot(curr)), redoStack: [],
      focusedRisk: null
    }))

    await recomputeLegsBatch(get, set, [legIndex], {
      onlyCycling: false,
      overrideMode: mode,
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
    if (slice.some(leg => leg.mode === 'transfer')) {
      s.pushToast('非骑行接续不能合并为连续道路', 'warning')
      return false
    }
    if (slice.some((leg) => leg.isPending || activeLegTokens.has(leg.id) || leg.isDirectFallback || leg.requestedMode)) {
      s.pushToast('请先完成所选分段的算路或重试直连段', 'warning')
      return false
    }
    if (slice.some((leg) => leg.mode !== slice[0].mode)) {
      s.pushToast('请选择连续且模式相同的分段进行合并', 'warning')
      return false
    }
    const issue = isCyclingMode(slice[0].mode) && navigationExportIssue(slice)
    if (issue) {
      s.pushToast(issue, 'warning')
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
        if (absorbedWp) {
          const stop: BendPoint = [absorbedWp.lon, absorbedWp.lat]
          bendOrigins.set(stop, 'stop')
          viaCoords.push(stop)
        }
      }
    }
    const fromWp = s.waypoints[startLegIndex]
    const toWp = s.waypoints[endLegIndex + 1]
    const mode = slice[0].mode
    const mergedLeg = buildMergedLeg(slice, fromWp, toWp, startLegIndex, viaCoords, nextLegId('leg_merged'))
    if (exceedsSegmentLimit(mergedLeg)) {
      s.pushToast(ROUTE_LEG_LIMIT_MESSAGE, 'warning')
      return false
    }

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
      undoStack: pushHistory(s.undoStack, snap),
      redoStack: []
    })
    if (isCyclingMode(mode) && !mergedLeg.mergedBreaks && typeof plannerApi()?.onRouteReviewUpdate === 'function') {
      void recomputeLegsBatch(get, set, [startLegIndex])
    }
    return true
  },

  reverseRoute: async () => {
    const s = get()
    if (s.waypoints.length < 2) return
    for (const leg of s.legs) cancelLegJob(leg.id)
    const snap = createSnapshot(s)
    const nextWps = [...s.waypoints].reverse()
    // Reversing keeps the chosen modes of the existing physical legs.
    consumeWaypointMode(nextWps, 0)
    const reversedPending: RouteLeg[] = []

    for (let i = 0; i < nextWps.length - 1; i++) {
      const oldLeg = s.legs[s.legs.length - 1 - i]
      const mode = oldLeg?.requestedMode ?? oldLeg?.mode ?? s.defaultRoutingMode
      const revVia = oldLeg?.viaCoords ? [...oldLeg.viaCoords].reverse() : undefined
      const lid = nextLegId(`leg_rev_${nextWps[i].id}_${nextWps[i + 1].id}`)
      reversedPending.push(buildPendingLeg(lid, nextWps[i], nextWps[i + 1], i, i + 1, mode, revVia))
    }

    set({
      waypoints: nextWps,
      legs: reindexLegs(reversedPending, nextWps),
      cuePoints: reverseCues(s.cuePoints, s.legs, reversedPending),
      undoStack: pushHistory(s.undoStack, snap),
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
    void stopEngineRoute()
    const snap = createSnapshot(s)
    set({
      waypoints: [],
      legs: [],
      cuePoints: [],
      undoStack: pushHistory(s.undoStack, snap),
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
    const nextCues = [...s.cuePoints, ...syncCueDistances([newCp], s.legs)].sort((a, b) => a.distanceM - b.distanceM)
    set({
      cuePoints: nextCues,
      undoStack: pushHistory(s.undoStack, snap),
      redoStack: []
    })
  },

  updateCuePoint: (id, patch) => {
    const s = get()
    const snap = createSnapshot(s)
    const nextCues = s.cuePoints
      .map((c) => (c.id !== id ? c : patch.lat !== undefined || patch.lon !== undefined || patch.distanceM !== undefined
        ? syncCueDistances([{ ...c, ...patch, anchor: undefined }], s.legs)[0] : { ...c, ...patch }))
      .sort((a, b) => a.distanceM - b.distanceM)
    set({
      cuePoints: nextCues,
      undoStack: pushHistory(s.undoStack, snap),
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
      undoStack: pushHistory(s.undoStack, snap),
      redoStack: []
    })
  },

  undoPlanner: () => {
    const s = get()
    if (s.undoStack.length === 0) return
    const prev = s.undoStack[s.undoStack.length - 1]
    const currSnap = createSnapshot(s, !!prev.passagePreferences)
    clearAllLegJobs()
    void stopEngineRoute()
    set({
      passagePreferences: prev.passagePreferences ?? s.passagePreferences,
      waypoints: prev.waypoints,
      legs: prev.legs,
      cuePoints: syncCueDistances(prev.cuePoints, prev.legs),
      routeName: prev.routeName,
      undoStack: s.undoStack.slice(0, -1),
      redoStack: pushHistory(s.redoStack, currSnap),
      focusedRisk: null,
      isRouting: false
    })
    resumePendingLegs(get, set, prev.legs)
  },

  redoPlanner: () => {
    const s = get()
    if (s.redoStack.length === 0) return
    const next = s.redoStack[s.redoStack.length - 1]
    const currSnap = createSnapshot(s, !!next.passagePreferences)
    clearAllLegJobs()
    void stopEngineRoute()
    set({
      passagePreferences: next.passagePreferences ?? s.passagePreferences,
      waypoints: next.waypoints,
      legs: next.legs,
      cuePoints: syncCueDistances(next.cuePoints, next.legs),
      routeName: next.routeName,
      redoStack: s.redoStack.slice(0, -1),
      undoStack: pushHistory(s.undoStack, currSnap),
      focusedRisk: null,
      isRouting: false
    })
    resumePendingLegs(get, set, next.legs)
  },

  getRoutePlan: () => {
    const s = get()
    const current = Object.keys(s.routeProgress).length ? s.legs.map((leg) => s.routeProgress[leg.id] ?
      { ...leg, isPending: true } : leg) : s.legs
    const legs = normalizeRouteElevations(current, s.dismissedRiskKeys)
    const measured = measureCompletedRoutes(legs)
    const { distanceM: totalDistanceM, ascentM: totalAscentM, descentM: totalDescentM } = measured
    return {
      id: 'active_plan',
      name: s.routeName,
      waypoints: s.waypoints.map((w, i) => {
        const pin = routedWaypoint(legs, w, i)
        const zones = s.project?.privacyZones ?? null
        return w.place && (!canResolvePlace([w.lon, w.lat], zones) || !canResolvePlace([pin.lon, pin.lat], zones))
          ? { ...pin, place: undefined } : pin
      }),
      legs,
      cuePoints: measured.ranges.length ? syncCueDistances(s.cuePoints, legs) :
        s.cuePoints.map(cp => ({ ...cp, distanceM: 0, detached: true })),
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

// Keep the original provider trace immutable. Only join nearby snaps of the
// same shared waypoint. A missing height must also break the grade profile.
const PROVIDER_SNAP_GAP_M = 250
function joinSelectedProviderStops(legs: RouteLeg[]) {
  let changed: RouteLeg[] | undefined
  for (const [i, leg] of legs.entries()) {
    if (!leg.selectedAlternativeId || leg.isPending || leg.isDirectFallback) continue
    const choice = leg.review?.alternatives?.find(c => c.id === leg.selectedAlternativeId)
    if (choice?.source !== 'amap' || !(choice.reviewOnly || choice.path.auditIncomplete)) continue
    const raw = choice.path
    const points = raw.coordinates
    const join = (other: RouteLeg | undefined, start: boolean) => {
      if (!other || other.isPending || other.isDirectFallback ||
          (start ? other.toIndex !== leg.fromIndex : other.fromIndex !== leg.toIndex)) return
      const p = points.at(start ? 0 : -1), q = other.coordinates.at(start ? -1 : 0)
      if (!p || !q) return
      const gap = fastHaversineMeters(p[0], p[1], q[0], q[1])
      if (gap > 2 && gap <= PROVIDER_SNAP_GAP_M) return { point: [q[0], q[1]] as Coord, gap }
    }
    const before = join((changed ?? legs)[i - 1], true)
    const after = join(legs[i + 1], false)
    const offset = before ? 1 : 0
    const end = points.length - 1 + offset
    const same = (a?: Coord, b?: Coord) => a?.[0] === b?.[0] && a?.[1] === b?.[1]
    if (leg.coordinates.length === end + 1 + Number(!!after) &&
        same(leg.coordinates[0], before?.point ?? points[0]) && same(leg.coordinates.at(-1), after?.point ?? points.at(-1))) continue
    const parts: RoutePart[] = raw.parts?.map(p => ({ ...p, startIndex: p.startIndex + offset, endIndex: p.endIndex + offset })) ??
      [{ source: 'amap-cycling', startIndex: offset, endIndex: end }]
    const coordinates = points.slice()
    if (before) {
      coordinates.unshift(before.point)
      parts.unshift({ source: 'amap-cycling', gradeUnknown: true, startIndex: 0, endIndex: 1 })
    }
    if (after) {
      coordinates.push(after.point)
      parts.push({ source: 'amap-cycling', gradeUnknown: true, startIndex: end, endIndex: end + 1 })
    }
    changed ??= legs.slice()
    changed[i] = { ...leg, coordinates, parts, distanceM: raw.distanceM + (before?.gap ?? 0) + (after?.gap ?? 0) }
  }
  return changed
}

// A single structural guard also covers undo/redo, reindex, project or privacy
// changes, an alternative chosen by the rider and future editor entry points.
useAppStore.subscribe((state, prev) => {
  const preferencesChanged = state.passagePreferences !== prev.passagePreferences
  if (preferencesChanged) {
    try {
      getStorage()?.setItem(PASSAGE_PREFS_KEY, JSON.stringify(state.passagePreferences))
    } catch {
      state.pushToast('通行偏好仅本次生效，未能写入本机设置', 'warning')
    }
  }
  if (state.legs === prev.legs && state.waypoints === prev.waypoints && state.nogoPoints === prev.nogoPoints &&
      state.amapKey === prev.amapKey && state.project === prev.project && !preferencesChanged) return
  if (state.legs !== prev.legs) {
    const joined = joinSelectedProviderStops(state.legs)
    if (joined) useAppStore.setState({ legs: joined, cuePoints: syncCueDistances(state.cuePoints, joined) })
  }
  for (const [id, job] of Object.entries(state.corridorJobs)) {
    if (job.revision !== projectRevision || state.project !== prev.project || !state.legs.includes(job.leg) ||
        pinSignature(state, job.leg) !== job.pins) cancelCorridor(id)
  }
  for (const [id, job] of reviews) {
    if (isLegJobActive(id, job.id.legRevision)) {
      const inputChanged = preferencesChanged || state.amapKey !== prev.amapKey || state.nogoPoints !== prev.nogoPoints
      if (job.id.projectRevision !== projectRevision || inputChanged) {
        // A footprint edit can advance the project revision while an unrelated
        // foreground solve is running. Drop its review, not its primary route.
        // Opening a project or changing privacy already cancels both in main.
        forgetReview(id, inputChanged || job.handedOff)
      }
      continue
    }
    if (state.amapKey !== prev.amapKey || !currentReview(state, job, state.legs.find(l => l.id === id))) forgetReview(id, true)
  }
  if (!state.legs.some(l => l.reviewPending && !sameReview(l.reviewPending, reviews.get(l.id)?.id))) return
  const legs = state.legs.map(l => !l.reviewPending || sameReview(l.reviewPending, reviews.get(l.id)?.id) ? l :
    { ...l, reviewPending: undefined, needsManualVerify: true })
  useAppStore.setState({ legs })
})
