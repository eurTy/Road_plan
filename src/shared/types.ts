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

export type RoutingMode = 'cycle-frontage' | 'cycle-main' | 'ferry' | 'freehand'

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

export interface RouteWaypoint {
  id: string
  lon: number
  lat: number
  label?: string
  /** A one-use override for a new leg leaving the current final waypoint. */
  nextMode?: RoutingMode
}

export type ClimbPreference = 'flat' | 'balanced' | 'climber'

export interface NogoPoint {
  id: string
  lon: number
  lat: number
  radiusM: number
  label?: string
}

export interface RouteRiskSegment {
  kind: 'contraflow' | 'tunnel' | 'bridge' | 'steep'
  label: string
  distanceM: number
  access?: 'prohibited' | 'unverified'
  sourceUrl?: string
  maxGradePct?: number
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
}

export interface RouteComputeOptions {
  requestKey?: string
  climbPreference?: ClimbPreference
  nogos?: NogoPoint[]
  amapReviewKey?: string
}

export type RouteSource = 'local-brouter' | 'online-brouter' | 'amap-cycling' | 'direct'

/** Inclusive coordinate indices in the containing route geometry. */
export interface RoutePart {
  startIndex: number
  endIndex: number
  source: RouteSource
  profile?: string
  roadRef?: string
  warning?: string
  /** Mapped boarding-to-landing interval. Bicycle carriage and current sailing times are independent. */
  ferry?: { bicycle: 'allowed' | 'dismount' | 'unknown'; name?: string }
}

export interface RouteReviewOption {
  id: 'current' | 'unverified' | 'alternate' | 'other-mode' | 'bypass' | 'adopted' | 'amap-1' | 'amap-2' | 'amap-3'
  mode: 'cycle-main' | 'cycle-frontage'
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
  reason: 'structure' | 'carriageway' | 'national-road-detour' | 'ferry'
  label: string
  amapUrl: string
  options: RouteReviewOption[]
  amapCheck?: { status: 'corroborated' | 'detour' | 'national-road' | 'uncertain' | 'unavailable' | 'missing-key'; detail: string }
}

export type RouteGeometry = Pick<RouteLeg, 'coordinates' | 'distanceM' | 'ascentM' | 'descentM' |
  'parts' | 'risks' | 'warning' | 'auditIncomplete' | 'needsManualVerify'>

export interface RouteAlternative {
  id: string
  section: number
  source: 'brouter' | 'amap'
  bypass?: boolean
  roadRef?: string
  anchor: [number, number]
  path: RouteGeometry
}

export interface RouteReview extends RouteReviewSection {
  otherSections?: RouteReviewSection[]
  alternatives?: RouteAlternative[]
}

export interface RouteResult {
  coordinates: Coord[]
  distanceM: number
  ascentM: number
  descentM: number
  source: RouteSource
  aborted?: boolean
  warning?: string
  needsManualVerify?: boolean
  privacySanitized?: boolean
  auditIncomplete?: boolean
  parts?: RoutePart[]
  risks?: RouteRiskSegment[]
  review?: RouteReview
}

export interface RouteLeg {
  id: string
  fromIndex: number
  toIndex: number
  fromWaypointId?: string
  toWaypointId?: string
  viaCoords?: [number, number][]
  lockedGeometry?: boolean
  mode: RoutingMode
  coordinates: Coord[]
  distanceM: number
  ascentM: number
  descentM: number
  isPending?: boolean
  isDirectFallback?: boolean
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
  gradePct: number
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

export interface BRouterStatus {
  javaAvailable: boolean
  javaVersion: string | null
  jarInstalled: boolean
  localRunning: boolean
  localUrl: string
  installedSegments: string[]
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

