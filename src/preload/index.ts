/**
 * @file src/preload/index.ts
 * @description Electron Preload 安全桥接脚本。
 * 通过 `contextBridge.exposeInMainWorld('roadplan', api)` 向渲染进程暴露类型安全的
 * IPC 调用方法集，严禁直接暴露 Node.js 或底层 ipcRenderer 对象。
 */
import { contextBridge, ipcRenderer } from 'electron'
import { IPC, type RoadPlanAPI } from '../shared/ipc'
import type { RouteReviewUpdate, RouteProgressStage, RoutingTileProgress, RouteWorkProgress } from '../shared/types'

window.addEventListener('online', () => ipcRenderer.send(IPC.ROUTING_RECONNECTED))

const progressListeners = new Map<string, Parameters<RoadPlanAPI['onRouteProgress']>[1]>()
ipcRenderer.on(IPC.ROUTE_PROGRESS, (_event, payload: { requestKey: string; stage: RouteProgressStage; tile?: RoutingTileProgress; work?: RouteWorkProgress }) => {
  progressListeners.get(payload.requestKey)?.(payload.stage, payload.tile, payload.work)
})

const api: RoadPlanAPI = {
  offlineRouting: process.argv.includes('--offline-routing'),
  ...(process.platform === 'win32' ? {
    windowAction: (action) => ipcRenderer.send(IPC.WINDOW_ACTION, action),
    onWindowState: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, maximized: boolean) => listener(maximized)
      ipcRenderer.on(IPC.WINDOW_STATE, handler)
      ipcRenderer.send(IPC.WINDOW_STATE)
      return () => { ipcRenderer.removeListener(IPC.WINDOW_STATE, handler) }
    }
  } : {}),
  setMapFullscreen: (active) => ipcRenderer.invoke(IPC.MAP_FULLSCREEN, active),
  onMapFullscreenExit: (listener) => {
    const handler = () => listener()
    ipcRenderer.on(IPC.MAP_FULLSCREEN_EXIT, handler)
    return () => { ipcRenderer.removeListener(IPC.MAP_FULLSCREEN_EXIT, handler) }
  },
  openDefaultProject: () => ipcRenderer.invoke(IPC.PROJECT_OPEN_DEFAULT),
  openProjectDialog: () => ipcRenderer.invoke(IPC.PROJECT_OPEN_DIALOG),
  createProjectDialog: () => ipcRenderer.invoke(IPC.PROJECT_CREATE_DIALOG),
  saveProject: () => ipcRenderer.invoke(IPC.PROJECT_SAVE),

  importTracksDialog: () => ipcRenderer.invoke(IPC.TRACK_IMPORT_DIALOG),
  generateDraftsFromTrack: (track) => ipcRenderer.invoke(IPC.TRACK_GENERATE_DRAFTS, track),

  acceptSegments: (segmentIds) => ipcRenderer.invoke(IPC.SEGMENT_ACCEPT, segmentIds),
  holdSegment: (segmentId, reason) => ipcRenderer.invoke(IPC.SEGMENT_HOLD, segmentId, reason),
  withdrawSegment: (segmentId, reason) => ipcRenderer.invoke(IPC.SEGMENT_WITHDRAW, segmentId, reason),
  updateSegmentGeometry: (segmentId, coordinates) =>
    ipcRenderer.invoke(IPC.SEGMENT_UPDATE_GEOM, segmentId, coordinates),
  addManualSegment: (input) => ipcRenderer.invoke(IPC.SEGMENT_ADD_MANUAL, input),
  deleteDraftSegment: (segmentId) => ipcRenderer.invoke(IPC.SEGMENT_DELETE_DRAFT, segmentId),

  savePrivacyZone: (zone) => ipcRenderer.invoke(IPC.PRIVACY_SAVE_ZONE, zone),
  deletePrivacyZone: (zoneId) => ipcRenderer.invoke(IPC.PRIVACY_DELETE_ZONE, zoneId),

  createSnapshot: (note) => ipcRenderer.invoke(IPC.SNAPSHOT_CREATE, note),
  rollbackSnapshot: (releaseId) => ipcRenderer.invoke(IPC.SNAPSHOT_ROLLBACK, releaseId),

  exportSanitizedFootprints: () => ipcRenderer.invoke(IPC.EXPORT_FOOTPRINTS_SANITIZED),
  exportRoute: (plan, format) => ipcRenderer.invoke(IPC.EXPORT_ROUTE, plan, format),

  reconstructCorridor: (request) => ipcRenderer.invoke(IPC.ROUTE_RECONSTRUCT, request),
  computeRoute: (waypoints, mode, requestKeyOrOpts) =>
    ipcRenderer.invoke(IPC.ROUTE_COMPUTE, waypoints, mode, requestKeyOrOpts),
  passengerAccess: (from, to, nogos) => ipcRenderer.invoke(IPC.ROUTE_PASSENGER_ACCESS, from, to, nogos),
  onRouteReviewUpdate: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, update: RouteReviewUpdate) => listener(update)
    ipcRenderer.on(IPC.ROUTE_REVIEW_UPDATE, handler)
    return () => { ipcRenderer.removeListener(IPC.ROUTE_REVIEW_UPDATE, handler) }
  },
  onRouteProgress: (requestKey, listener) => {
    progressListeners.set(requestKey, listener)
    return () => {
      if (progressListeners.get(requestKey) === listener) progressListeners.delete(requestKey)
    }
  },
  cancelRoute: (requestKey) => ipcRenderer.invoke(IPC.ROUTE_CANCEL, requestKey),
  previewRoute: (legs, options) => ipcRenderer.invoke(IPC.ROUTE_PREVIEW, legs, options),
  cancelPreviewRoute: () => ipcRenderer.invoke(IPC.ROUTE_CANCEL_PREVIEW),
  fetchRoadCandidates: (bbox) => ipcRenderer.invoke(IPC.ROUTE_ROAD_CANDIDATES, bbox),
  reversePlace: (point, projectPath, amapKey) => ipcRenderer.invoke(IPC.PLACE_REVERSE, point, projectPath, amapKey),
  startupLocation: () => ipcRenderer.invoke(IPC.STARTUP_LOCATION),
  searchPlace: (query, options) => ipcRenderer.invoke(IPC.PLACE_SEARCH, query, options),
  hasDefaultAmapKey: () => ipcRenderer.invoke(IPC.AMAP_DEFAULT_AVAILABLE),
  openStravaHeatmapWindow: (view) => ipcRenderer.invoke(IPC.STRAVA_OPEN_HEATMAP, view),

  getLocalRoutingStatus: () => ipcRenderer.invoke(IPC.LOCAL_ROUTING_STATUS),
  onRoutingStartupChecked: (listener) => {
    const handler = () => listener()
    ipcRenderer.on(IPC.ROUTING_STARTUP_CHECKED, handler)
    return () => { ipcRenderer.removeListener(IPC.ROUTING_STARTUP_CHECKED, handler) }
  },
  testOnlineRouting: (target) => ipcRenderer.invoke(IPC.ROUTING_ONLINE_TEST, target),
  setOnlineRoutingBackup: (url) => ipcRenderer.invoke(IPC.ROUTING_ONLINE_BACKUP_SET, url),
  setTileCacheLimit: (limitMiB) => ipcRenderer.invoke(IPC.ROUTING_TILE_CACHE_LIMIT_SET, limitMiB),
  deleteCachedTile: (name) => ipcRenderer.invoke(IPC.ROUTING_CACHED_TILE_DELETE, name),
  clearCachedTiles: () => ipcRenderer.invoke(IPC.ROUTING_CACHED_TILES_CLEAR)
}

contextBridge.exposeInMainWorld('roadplan', api)
