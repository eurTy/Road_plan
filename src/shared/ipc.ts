/**
 * @file src/shared/ipc.ts
 * @description 主进程与渲染进程通信的 IPC 通道常量表（`IPC`）与 `window.roadplan` 接口契约（`RoadPlanAPI`）。
 */
import type {
  AuditReportSummary,
  BRouterProbe,
  BRouterTarget,
  LocalRoutingStatus,
  Coord,
  CorridorRequest,
  CorridorResult,
  FootprintSegment,
  ImportReport,
  NogoPoint,
  PassagePreferences,
  ParsedTrack,
  PrivacyZone,
  ProjectStatePayload,
  RoadCandidate,
  RouteComputeOptions,
  RouteReviewUpdate,
  RoutePlan,
  RouteProgressStage,
  RouteWorkProgress,
  RoutePreview,
  PreviewLegRequest,
  RouteResult,
  RoutingCacheLimitMiB,
  RoutingTileProgress,
  RoutingMode,
  SearchPlaceOptions,
  SearchPlaceResult,
  WaypointPlace,
  SegmentKind
} from './types'

export const IPC = {
  WINDOW_ACTION: 'window:action',
  WINDOW_STATE: 'window:state',
  MAP_FULLSCREEN: 'window:map-fullscreen',
  MAP_FULLSCREEN_EXIT: 'window:map-fullscreen-exit',
  PROJECT_OPEN_DEFAULT: 'project:open-default',
  PROJECT_OPEN_DIALOG: 'project:open-dialog',
  PROJECT_CREATE_DIALOG: 'project:create-dialog',
  PROJECT_SAVE: 'project:save',

  TRACK_IMPORT_DIALOG: 'track:import-dialog',
  TRACK_GENERATE_DRAFTS: 'track:generate-drafts',

  SEGMENT_ACCEPT: 'segment:accept',
  SEGMENT_HOLD: 'segment:hold',
  SEGMENT_WITHDRAW: 'segment:withdraw',
  SEGMENT_UPDATE_GEOM: 'segment:update-geom',
  SEGMENT_ADD_MANUAL: 'segment:add-manual',
  SEGMENT_DELETE_DRAFT: 'segment:delete-draft',

  PRIVACY_SAVE_ZONE: 'privacy:save-zone',
  PRIVACY_DELETE_ZONE: 'privacy:delete-zone',

  SNAPSHOT_CREATE: 'snapshot:create',
  SNAPSHOT_ROLLBACK: 'snapshot:rollback',

  EXPORT_FOOTPRINTS_SANITIZED: 'export:footprints-sanitized',
  EXPORT_ROUTE: 'export:route',

  ROUTE_COMPUTE: 'route:compute',
  ROUTE_PASSENGER_ACCESS: 'route:passenger-access',
  ROUTE_RECONSTRUCT: 'route:reconstruct-corridor',
  ROUTE_REVIEW_UPDATE: 'route:review-update',
  ROUTE_PROGRESS: 'route:progress',
  ROUTE_CANCEL: 'route:cancel',
  ROUTE_PREVIEW: 'route:preview',
  ROUTE_CANCEL_PREVIEW: 'route:cancel-preview',
  ROUTE_ROAD_CANDIDATES: 'route:road-candidates',
  PLACE_SEARCH: 'place:search',
  AMAP_DEFAULT_AVAILABLE: 'amap:default-available',
  PLACE_REVERSE: 'place:reverse',
  STARTUP_LOCATION: 'map:startup-location',
  STRAVA_OPEN_HEATMAP: 'strava:open-heatmap',

  LOCAL_ROUTING_STATUS: 'routing:local-status',
  ROUTING_RECONNECTED: 'routing:reconnected',
  ROUTING_STARTUP_CHECKED: 'routing:startup-checked',
  ROUTING_ONLINE_TEST: 'routing:online-test',
  ROUTING_ONLINE_BACKUP_SET: 'routing:online-backup-set',
  ROUTING_TILE_CACHE_LIMIT_SET: 'routing:tile-cache-limit-set',
  ROUTING_CACHED_TILE_DELETE: 'routing:cached-tile-delete',
  ROUTING_CACHED_TILES_CLEAR: 'routing:cached-tiles-clear'
} as const

export interface RoadPlanAPI {
  readonly offlineRouting?: boolean
  windowAction?: (action: 'minimize' | 'toggle-maximize' | 'close') => void
  onWindowState?: (listener: (maximized: boolean) => void) => () => void
  setMapFullscreen: (active: boolean) => Promise<boolean>
  onMapFullscreenExit: (listener: () => void) => () => void
  openDefaultProject: () => Promise<ProjectStatePayload>
  openProjectDialog: () => Promise<ProjectStatePayload | null>
  createProjectDialog: () => Promise<ProjectStatePayload | null>
  saveProject: () => Promise<{ fileSha256: string }>

  importTracksDialog: () => Promise<ImportReport | null>
  generateDraftsFromTrack: (track: ParsedTrack) => Promise<{
    state: ProjectStatePayload
    createdDrafts: FootprintSegment[]
    skippedWithdrawnCount: number
  }>

  acceptSegments: (segmentIds: string[]) => Promise<ProjectStatePayload>
  holdSegment: (segmentId: string, reason: string) => Promise<ProjectStatePayload>
  withdrawSegment: (segmentId: string, reason: string) => Promise<ProjectStatePayload>
  updateSegmentGeometry: (segmentId: string, coordinates: Coord[]) => Promise<ProjectStatePayload>
  addManualSegment: (input: {
    coordinates: Coord[]
    kind: SegmentKind
    roadRole?: FootprintSegment['roadRole']
    notes?: string
  }) => Promise<ProjectStatePayload>
  deleteDraftSegment: (segmentId: string) => Promise<ProjectStatePayload>

  savePrivacyZone: (zone: PrivacyZone) => Promise<ProjectStatePayload>
  deletePrivacyZone: (zoneId: string) => Promise<ProjectStatePayload>

  createSnapshot: (note: string) => Promise<ProjectStatePayload>
  rollbackSnapshot: (releaseId: string) => Promise<ProjectStatePayload>

  exportSanitizedFootprints: () => Promise<AuditReportSummary | null>
  exportRoute: (plan: RoutePlan, format: 'gpx' | 'fit' | 'geojson') => Promise<{ savedPath: string; savedPaths?: string[] } | null>

  computeRoute: (
    waypoints: [number, number][],
    mode: RoutingMode,
    requestKeyOrOpts?: string | RouteComputeOptions
  ) => Promise<RouteResult>
  passengerAccess: (from: [number, number], to: [number, number], nogos: NogoPoint[]) => Promise<NonNullable<RouteResult['routingIssue']>['port']>
  onRouteReviewUpdate: (listener: (update: RouteReviewUpdate) => void) => () => void
  onRouteProgress: (requestKey: string, listener: (stage: RouteProgressStage, tile?: RoutingTileProgress, work?: RouteWorkProgress) => void) => () => void
  cancelRoute: (requestKey?: string) => Promise<void>
  reconstructCorridor: (request: CorridorRequest) => Promise<CorridorResult>
  previewRoute: (
    legs: PreviewLegRequest[],
    options?: { nogos?: NogoPoint[]; passagePreferences?: PassagePreferences }
  ) => Promise<RoutePreview>
  cancelPreviewRoute: () => Promise<void>
  fetchRoadCandidates: (bbox: [number, number, number, number]) => Promise<RoadCandidate[]>
  reversePlace: (point: [number, number], projectPath: string, amapKey?: string) => Promise<WaypointPlace | null>
  startupLocation: () => Promise<[number, number] | null>
  searchPlace: (query: string, options?: SearchPlaceOptions) => Promise<SearchPlaceResult[]>
  hasDefaultAmapKey: () => Promise<boolean>
  openStravaHeatmapWindow: (view: { lon: number; lat: number; zoom: number }) => Promise<void>

  getLocalRoutingStatus: () => Promise<LocalRoutingStatus>
  testOnlineRouting: (target: BRouterTarget) => Promise<BRouterProbe>
  onRoutingStartupChecked: (listener: () => void) => () => void
  setOnlineRoutingBackup: (url: string) => Promise<LocalRoutingStatus>
  setTileCacheLimit: (limitMiB: RoutingCacheLimitMiB) => Promise<LocalRoutingStatus>
  deleteCachedTile: (name: string) => Promise<LocalRoutingStatus>
  clearCachedTiles: () => Promise<LocalRoutingStatus>
}
