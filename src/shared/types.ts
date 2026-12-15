/**
 * @file src/shared/types.ts
 * @description 跨主进程、Preload 与渲染进程共享的领域类型定义。
 * 涵盖足迹审计台账（Journey / ActivityRecord / FootprintSegment / Visit / Decision / ReleaseSnapshot）、
 * 隐私禁区（PrivacyZone）、路书规划（RouteWaypoint / RouteLeg / CuePoint / RouteRiskSegment / NogoPoint）
 * 以及底图样式、地名检索与 BRouter 状态模型。
 */
export type SegmentKind = 'cycling' | 'road' | 'ferry' | 'survey'

export type RoadRole = 'frontage' | 'main' | 'cycleway' | 'trail' | 'ferry' | 'unknown'

export type SegmentStatus = 'draft' | 'hold' | 'accepted' | 'withdrawn'

export type RecordReviewStatus = 'unstarted' | 'hold_only' | 'partial' | 'verified' | 'excluded'

export type CyclingStrategy = 'cycle-main' | 'cycle-low-climb' | 'cycle-shortest'
export interface PassagePreferences {
  river: 'bridge' | 'balanced' | 'ferry'
  mountain: 'balanced' | 'tunnel' | 'pass'
}
export const DEFAULT_PASSAGE_PREFERENCES: PassagePreferences = { river: 'bridge', mountain: 'balanced' }
export function normalizePassagePreferences(value: unknown): PassagePreferences {
  const { river, mountain } = (value ?? {}) as Partial<PassagePreferences>
  return {
    river: river === 'balanced' || river === 'ferry' ? river : DEFAULT_PASSAGE_PREFERENCES.river,
    mountain: mountain === 'pass' || mountain === 'tunnel' ? mountain : DEFAULT_PASSAGE_PREFERENCES.mountain
  }
}
export type CyclingMode = CyclingStrategy | 'cycle-frontage'
export type RoutingMode = CyclingMode | 'ferry' | 'freehand' | 'transfer'
export type PlannerMode = Exclude<RoutingMode, 'cycle-frontage'>

export function plannerMode(mode: RoutingMode): PlannerMode {
  return mode === 'cycle-frontage' ? 'cycle-main' : mode
}

export type BasemapId = 'osm' | 'cyclosm' | 'strava-heatmap' | 'esri-sat' | 'amap-road' | 'custom'

export type AppMode = 'planner' | 'footprint'

export type ThemeMode = 'dark' | 'light'

/** [lon, lat] or [lon, lat, ele] in WGS-84 */
export type Coord = [number, number] | [number, number, number]

export interface Journey {
  journeyId: string
  name: string
  region: string
  startedAt: string
  endedAt: string
  notes: string
}

export interface ActivityRecord {
  recordId: string
  journeyId: string | null
  sourceId: string
  fileName: string
  fileFormat: 'fit' | 'gpx' | 'tcx' | 'zip' | 'manual'
  fileSha256: string
  sport: string
  startedAt: string | null
  endedAt: string | null
  rawDistanceM: number
  hasTimerEvents: boolean
  reviewStatus: RecordReviewStatus
  windowRange: string
  anomaliesJson: string
}

export interface FootprintSegment {
  fid?: number
  segmentId: string
  coordinates: Coord[]
  kind: SegmentKind
  roadRole: RoadRole
  direction: 'forward' | 'backward' | 'bidirectional'
  layerLevel: number
  status: SegmentStatus
  passes: number
  lengthM: number
  osmWayIds: string[]
  journeyId: string | null
  recordId: string | null
  notes: string
  createdAt: string
  updatedAt: string
}

export interface Visit {
  visitId: string
  segmentId: string
  journeyId: string | null
  recordId: string | null
  visitedAt: string | null
  direction: 'forward' | 'backward'
}

export interface EvidenceSource {
  sourceId: string
  sourceType: 'device_fit' | 'device_gpx' | 'device_tcx' | 'osm_overpass' | 'brouter' | 'user_survey'
  localRef: string
  fileSha256: string
  capturedAt: string | null
  metadataJson: string
}

export interface Decision {
  decisionId: string
  segmentId: string
  status: SegmentStatus
  reason: string
  evidenceRef: string
  geomHash: string
  supersedesId: string | null
  createdAt: string
}

export interface ReleaseSnapshot {
  releaseId: string
  filePath: string
  fileSha256: string
  acceptedSegmentsCount: number
  acceptedLengthM: number
  totalVisitsCount: number
  note: string
  createdAt: string
}

export interface PrivacyZone {
  zoneId: string
  name: string
  shapeType: 'circle' | 'polygon'
  /** For circle: [[lon, lat]]; for polygon: closed ring [[lon, lat], ...] */
  coordinates: [number, number][]
  radiusM: number
  /** Authorized public exit gate coordinates */
  exitGates: [number, number][]
  enabled: boolean
  createdAt: string
}

export interface TrackPoint {
  lon: number
  lat: number
  ele?: number
  timeMs?: number
  speedMs?: number
}

export interface TrackAnomaly {
  type: 'timer_pause' | 'stationary_drift' | 'tunnel_candidate' | 'indoor_or_virtual' | 'airport_runway' | 'short_urban'
  startIndex: number
  endIndex: number
  startCoord: [number, number]
  endCoord: [number, number]
  durationSec: number
  gapDistanceM: number
  message: string
}

export interface ParsedTrack {
  fileName: string
  sourcePath?: string
  format: 'fit' | 'gpx' | 'tcx'
  fileSha256: string
  sport: string
  startedAt: string | null
  endedAt: string | null
  rawDistanceM: number
  hasTimerEvents: boolean
  points: TrackPoint[]
  subTracks: TrackPoint[][]
  anomalies: TrackAnomaly[]
}

export interface ImportReport {
  importedRecords: ActivityRecord[]
  duplicateFiles: { fileName: string; reason: string; existingRecordId: string }[]
  parsedTracks: ParsedTrack[]
  errors?: string[]
}

export interface WaypointPlace {
  title: string
  subtitle: string
}

export interface RouteWaypoint {
  place?: WaypointPlace
  id: string
  lon: number
  lat: number
  label?: string
  /** A one-use override for a new leg leaving the current final waypoint. */
  nextMode?: RoutingMode
}

export interface NogoPoint {
  id: string
  lon: number
  lat: number
  radiusM: number
  label?: string
}

export interface RouteRiskSegment {
  kind: 'contraflow' | 'tunnel' | 'bridge' | 'steep' | 'road-access'
  label: string
  distanceM: number
  access?: 'prohibited' | 'unverified'
  /** Missing OSM cycling evidence on a sensitive crossing, with no recorded prohibition. */
  requiresExportReview?: true
  highMotorExposure?: true
  sourceUrl?: string
  maxGradePct?: number
  averageGradePct?: number
  startOffsetM?: number
  elevationChangeM?: number
  coordinates: Coord[]
}

export interface FocusedRiskHighlight {
  focusSeq: number
  legIndex: number
  kind: RouteRiskSegment['kind']
  label: string
  startDistM: number
  endDistM: number
  midLon: number
  midLat: number
  maxGradePct?: number
  elevationChangeM?: number
}

export interface RouteReviewContext {
  projectRevision: number
  legId: string
  legRevision: number
  inputHash: string
}
export interface ReviewIdentity extends RouteReviewContext { requestKey: string }
export type ReviewStatus = 'reviewed' | 'timeout' | 'unavailable'
export interface RouteReviewUpdate extends ReviewIdentity {
  status: ReviewStatus
  result: RouteResult
}

export interface RouteTimings {
  tileCheckMs: number
  baselineSolveMs: number
  strategySolveMs: number
  accessAuditMs: number
  nationalRoadLookupMs: number
  amapQueueWaitMs: number
  amapHttpMs: number
  providerConnectionMs: number
  nogoSolveMs: number
  firstRouteVisibleMs: number
  finalReviewMs: number
  amapRequests: number
  amapReuses: number
  localSolves: number
  localReuses: number
}

export type RoutingPriority = 'smart' | 'online' | 'local'

export interface RouteComputeOptions {
  routingPriority?: RoutingPriority
  passagePreferences?: PassagePreferences
  shapeIndices?: number[]
  reviewContext?: RouteReviewContext
  requestKey?: string
  strategyChange?: true
  refreshGraph?: true
  nogos?: NogoPoint[]
  amapReviewKey?: string
  onlineFallback?: 'never'
  preferLocal?: true
  dragEdit?: true
}

export type RouteSource = 'local-go' | 'local-brouter' | 'online-brouter' | 'amap-cycling' | 'direct'

/** Inclusive coordinate indices in the containing route geometry. */
export interface RoutePart {
  startIndex: number
  endIndex: number
  source: RouteSource
  profile?: string
  roadRef?: string
  warning?: string
  /** The points retain their elevations, but slope between them is unknown. */
  gradeUnknown?: true
  gradeCorrected?: true
  /** Mapped boarding-to-landing interval. Bicycle carriage and current sailing times are independent. */
  ferry?: { bicycle: 'allowed' | 'dismount' | 'unknown'; name?: string }
}

export interface RouteReviewOption {
  id: 'current' | 'unverified' | 'alternate' | 'other-mode' | 'bypass' | 'adopted' | 'amap-1' | 'amap-2' | 'amap-3'
  mode: CyclingMode
  coordinates: Coord[]
  distanceM: number
  ascentM?: number
  roadRef?: string
  hasFerry?: boolean
  parts?: RoutePart[]
  passesReviewCrossing?: boolean
  amapMatched?: boolean
  requiresWalking?: boolean
  durationSeconds?: number
}

export interface RouteReviewSection {
  reason: 'structure' | 'carriageway' | 'national-road-detour' | 'ferry' | 'strategy'
  label: string
  amapUrl: string
  options: RouteReviewOption[]
  amapCheck?: { status: 'corroborated' | 'detour' | 'national-road' | 'uncertain' | 'rate-limited' | 'unavailable' | 'missing-key'; detail: string }
}

export type RouteGeometry = Pick<RouteLeg, 'coordinates' | 'distanceM' | 'ascentM' | 'descentM' |
  'parts' | 'risks' | 'warning' | 'routingIssue' | 'auditIncomplete' | 'needsManualVerify'>

export interface RouteAlternative {
  id: string
  /** ID of the provider alternative used for a rider-requested graph solve. */
  reconstructedFrom?: string
  section: number
  source: 'local-go' | 'brouter' | 'amap'
  reviewOnly?: boolean
  /** Whole stop-to-stop AMap query, independent of the local crossing that prompted it. */
  providerTrip?: { amapUrl: string; reportedDistanceM: number; connectedDistanceM?: number }
  bypass?: boolean
  roadRef?: string
  anchor: [number, number]
  path: RouteGeometry
}

export interface CorridorRequest {
  passagePreferences?: PassagePreferences
  requestKey: string
  waypoints: [number, number][]
  nogos: NogoPoint[]
  reference: RouteGeometry
  choice: RouteAlternative
  prohibitions: RouteRiskSegment[]
}

export type CorridorResult = { alternative: RouteAlternative; diagnostics?: RouteDiagnostics } | { error: string }

export interface RouteReview extends RouteReviewSection {
  providerWarning?: string
  otherSections?: RouteReviewSection[]
  alternatives?: RouteAlternative[]
}

export type RouteProgressStage = 'preparing-coverage' | 'routing' | 'routing-online'
export const ROUTE_TASKS = ['engine', 'baseline', 'access', 'selection', 'geometry'] as const
export type RouteTask = typeof ROUTE_TASKS[number]
export interface RouteWorkProgress {
  completed: number
  total: number
}

export interface RoutingTileProgress {
  tile: string
  downloadedBytes: number
  totalBytes?: number
}

export interface RoutingIssue {
  port?: { name: string; endpoints: [[number, number], [number, number]] }
  code: 'missing-map' | 'outside-coverage' | 'no-nearby-road' | 'disconnected' |
    'blocked-stop' | 'blocked-crossing' | 'blocked-ferry' | 'no-route' | 'unavailable' | 'timeout'
  /** The one-based stop index within the leg, including its hidden shaping points. */
  stop?: number
}

export type BRouterTarget = 'public' | 'backup'
export interface BRouterAttempt {
  target: BRouterTarget
  result: 'route' | 'cooldown' | 'upload' | 'timeout' | 'network-error' | 'invalid-response' | 'no-route' | 'http-error' | 'audit' | 'limit'
  httpStatus?: number
  retryAt?: number
}
export interface RouteDiagnostics {
  passagePreferences?: PassagePreferences
  timings?: RouteTimings
  reviewStatus?: ReviewStatus
  policy: 'privacy' | 'offline' | 'local-only' | 'covered' | 'online'
  attempts: BRouterAttempt[]
  bundled?: boolean
  cached?: boolean
  downloaded?: boolean
  reused?: boolean
}

export interface PreviewLegRequest {
  waypoints: [number, number][]
  mode: RoutingMode
  localAnchor?: [number, number]
  localAnchorIndex?: 0 | 1
  precise?: boolean
  shapeIndices?: number[]
}

export interface PreviewSegment {
  status: 'ready' | 'review' | 'blocked' | 'missing' | 'no-route' | 'too-far' | 'timeout'
  coordinates: Coord[]
  local?: boolean
  anchor?: [number, number]
  detour?: boolean
}

export interface RoutePreview {
  aborted: boolean
  segments: PreviewSegment[]
  retrace?: { extraM: number; coordinates: Coord[] }
}

export interface RouteResult {
  graphAccessComplete?: true
  removedShapeIndices?: number[]
  retraceExtraM?: number
  limitKind?: 'mandatory' | 'routed'
  diagnostics?: RouteDiagnostics
  reviewPending?: ReviewIdentity
  coordinates: Coord[]
  distanceM: number
  ascentM: number
  descentM: number
  source: RouteSource
  aborted?: boolean
  transientFailure?: boolean
  accessRerouted?: 'amap' | 'prohibition'
  blockedByProhibition?: boolean
  routingIssue?: RoutingIssue
  limitExceededM?: number
  warning?: string
  needsManualVerify?: boolean
  privacySanitized?: boolean
  auditIncomplete?: boolean
  parts?: RoutePart[]
  risks?: RouteRiskSegment[]
  review?: RouteReview
  strategyEvaluation?: {
    mode: CyclingStrategy
    baseline: 'distance-profile' | 'available-routes'
    baselineDistanceM: number
    baselineAscentM?: number
    weightedDistanceM?: number
    mainRoadRatio?: number
    unclassifiedDistanceM?: number
    /** Metres of measured ascent saved against the distance baseline. */
    climbBenefitM?: number
    elevationComparable?: boolean
    elevationComparison?: 'absolute' | 'common-sections' | 'bounded' | 'unavailable'
  }
}

export interface RouteLeg {
  limitKind?: 'mandatory' | 'routed'
  diagnostics?: RouteDiagnostics
  reviewPending?: ReviewIdentity
  id: string
  fromIndex: number
  toIndex: number
  fromWaypointId?: string
  toWaypointId?: string
  viaCoords?: [number, number][]
  /** Interior geometry vertices where separately routed sections meet. */
  mergedBreaks?: number[]
  lockedGeometry?: boolean
  mode: RoutingMode
  requestedMode?: CyclingStrategy
  strategyIssue?: string
  limitExceededM?: number
  coordinates: Coord[]
  distanceM: number
  ascentM: number
  descentM: number
  isPending?: boolean
  isDirectFallback?: boolean
  routingIssue?: RoutingIssue
  needsManualVerify?: boolean
  auditIncomplete?: boolean
  parts?: RoutePart[]
  warning?: string
  risks?: RouteRiskSegment[]
  review?: RouteReview
  originalPath?: RouteGeometry
  selectedAlternativeId?: string
}

export interface CuePoint {
  anchor?: { legId: string; fraction: number; offsetM: number }
  detached?: true
  id: string
  name: string
  type: 'lodging' | 'water' | 'food' | 'summit' | 'generic'
  lon: number
  lat: number
  distanceM: number
}

export interface ElevationSample {
  distanceM: number
  ele: number
  gradePct: number | null
  lon: number
  lat: number
}

export interface RoutePlan {
  id: string
  name: string
  waypoints: RouteWaypoint[]
  legs: RouteLeg[]
  cuePoints: CuePoint[]
  totalDistanceM: number
  totalAscentM: number
  totalDescentM: number
}

export interface RoadCandidate {
  osmId: string
  name: string
  highway: string
  role: RoadRole
  oneway: string
  layer: number
  bridge: boolean
  tunnel: boolean
  coordinates: [number, number][]
}

export interface RoutingWorkerStats {
  graphRequests: number
  amapRequests: number
  merged: number
  cacheHits: number
  alignments: number
  graphsDecoded: number
  peakGraph: number
  graphMillis: number
  amapMillis: number
  graphTimeouts: number
}

export interface BRouterProbe {
  target: BRouterTarget
  address: string
  reusedProfile?: boolean
  checkedAt?: number
  uploadMs?: number
  routeMs?: number
  error?: string
  retryAt?: number
}

export interface BRouterOnlineCheck {
  outcome: 'route' | 'no-route' | 'http-error' | 'timeout' | 'network-error' | 'invalid-response'
  checkedAt: number
  elapsedMs: number
  httpStatus?: number
  retryAt?: number
}

export interface StartupRoutingCheck {
  target: BRouterTarget
  checkedAt: number
  elapsedMs: number
  outcome: BRouterOnlineCheck['outcome'] | 'privacy' | 'offline'
  httpStatus?: number
  uploadMs?: number
  routeMs?: number
}

export type RoutingCacheLimitMiB = 512 | 1024 | 2048

export interface BRouterCacheStatus {
  usageBytes: number
  limitMiB: RoutingCacheLimitMiB
  entries: { name: string; sizeBytes: number; downloadedAt: number; lastUsedAt: number; active?: boolean }[]
}

export interface BRouterStatus {
  javaAvailable: boolean
  javaVersion: string | null
  jarInstalled: boolean
  localRunning: boolean
  localUrl: string
  installedSegments: string[]
  bundledSegments?: string[]
  cache?: BRouterCacheStatus
  routingBackend?: 'go' | 'electron'
  workerStats?: RoutingWorkerStats
  online?: {
    startupChecks?: StartupRoutingCheck[]
    publicUrl: string
    publicCheck?: BRouterOnlineCheck
    backupUrl?: string
    backupCheck?: BRouterOnlineCheck
  }
}

export interface LocalRoadMap {
  sources: string[]
  nodes: number
  segments: number
  elevation?: string
}

export interface LocalRoutingStatus {
  state: 'ready' | 'missing' | 'unavailable' | 'invalid'
  revision?: string
  running?: boolean
  segments?: { bundled: string[]; cached: string[] }
  cache?: BRouterCacheStatus
  onlineBackupUrl?: string
  online?: BRouterStatus['online']
  map?: LocalRoadMap
  additionalMaps?: LocalRoadMap[]
}

export interface BasemapOverlayConfig {
  id: string
  tileUrl: string
  maxZoom: number
  paint?: Record<string, number>
}

export interface BasemapConfig {
  id: BasemapId
  name: string
  crs: 'WGS84' | 'GCJ02'
  tileUrl: string
  attribution: string
  maxZoom: number
  overlays?: BasemapOverlayConfig[]
}

export interface AuditReportSummary {
  gpkgPath: string
  gpkgSha256: string
  geojsonPath: string
  geojsonSha256: string
  sanitizedGpkgPath: string
  sanitizedGpkgSha256: string
  reportPath: string
  recordsCount: number
  acceptedSegmentsCount: number
  draftSegmentsCount: number
  holdSegmentsCount: number
  withdrawnSegmentsCount: number
  independentVisitsCount: number
  verifiedLengthM: number
  clippedSegmentsCount: number
}

export interface ProjectStatePayload {
  filePath: string
  fileSha256: string
  journeys: Journey[]
  records: ActivityRecord[]
  segments: FootprintSegment[]
  visits: Visit[]
  decisions: Decision[]
  releases: ReleaseSnapshot[]
  privacyZones: PrivacyZone[]
}

export interface SearchPlaceResult {
  id: string
  name: string
  displayName: string
  category: string
  lon: number // WGS-84
  lat: number // WGS-84
  source: 'coordinate' | 'amap' | 'nominatim' | 'photon'
  bbox?: [number, number, number, number]
}

export interface SearchPlaceOptions {
  center?: [number, number] // WGS-84 [lon, lat] for proximity bias
  bbox?: [number, number, number, number] // [minLon, minLat, maxLon, maxLat]
  limit?: number
  amapKey?: string
}

export interface SearchHistoryItem {
  id: string
  query: string
  place?: SearchPlaceResult
  timestamp: number
}

