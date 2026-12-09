/**
 * @file src/preload/index.ts
 * @description Electron Preload 安全桥接脚本。
 * 通过 `contextBridge.exposeInMainWorld('roadplan', api)` 向渲染进程暴露类型安全的
 * IPC 调用方法集，严禁直接暴露 Node.js 或底层 ipcRenderer 对象。
 */
import { contextBridge, ipcRenderer } from 'electron'
import { IPC, type RoadPlanAPI } from '../shared/ipc'

const api: RoadPlanAPI = {
  openDefaultProject: () => ipcRenderer.invoke(IPC.PROJECT_OPEN_DEFAULT),
  openProjectDialog: () => ipcRenderer.invoke(IPC.PROJECT_OPEN_DIALOG),
  createProjectDialog: () => ipcRenderer.invoke(IPC.PROJECT_CREATE_DIALOG),
  saveProject: () => ipcRenderer.invoke(IPC.PROJECT_SAVE),

  importTracksDialog: () => ipcRenderer.invoke(IPC.TRACK_IMPORT_DIALOG),
  generateDraftsFromTrack: (track, preferMode) =>
    ipcRenderer.invoke(IPC.TRACK_GENERATE_DRAFTS, track, preferMode),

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

  computeRoute: (waypoints, mode, requestKeyOrOpts) =>
    ipcRenderer.invoke(IPC.ROUTE_COMPUTE, waypoints, mode, requestKeyOrOpts),
  cancelRoute: (requestKey) => ipcRenderer.invoke(IPC.ROUTE_CANCEL, requestKey),
  previewRoute: (legs, options) => ipcRenderer.invoke(IPC.ROUTE_PREVIEW, legs, options),
  cancelPreviewRoute: () => ipcRenderer.invoke(IPC.ROUTE_CANCEL_PREVIEW),
  fetchRoadCandidates: (bbox) => ipcRenderer.invoke(IPC.ROUTE_ROAD_CANDIDATES, bbox),
  searchPlace: (query, options) => ipcRenderer.invoke(IPC.PLACE_SEARCH, query, options),
  openStravaHeatmapWindow: (view) => ipcRenderer.invoke(IPC.STRAVA_OPEN_HEATMAP, view),

  getBRouterStatus: () => ipcRenderer.invoke(IPC.BROUTER_STATUS),
  installBRouterJar: () => ipcRenderer.invoke(IPC.BROUTER_INSTALL_JAR),
  downloadBRouterSegment: (segmentName) => ipcRenderer.invoke(IPC.BROUTER_DOWNLOAD_SEGMENT, segmentName),
  startLocalBRouter: () => ipcRenderer.invoke(IPC.BROUTER_START_LOCAL),
  stopLocalBRouter: () => ipcRenderer.invoke(IPC.BROUTER_STOP_LOCAL)
}

contextBridge.exposeInMainWorld('roadplan', api)
