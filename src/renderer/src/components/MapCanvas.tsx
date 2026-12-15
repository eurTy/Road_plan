/**
 * @file src/renderer/src/components/MapCanvas.tsx
 * @description MapLibre GL 核心地图画布与交互控制器。
 * 职责涵盖：
 * - 底图挂载、内联 Web Worker 初始化、DEM 等高线协议注册与 GCJ-02 实时坐标系对齐
 * - 路书标点、路线与途经点拖动、分段预览、避让点标定
 * - TerraDraw 手绘折线（Survey）与多边形隐私禁区绘制交互
 * - 足迹正式线（分级透明度）、草线/挂起线、风险段与高程联动高亮渲染
 */
import React, { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import * as maplibregl from 'maplibre-gl'
import maplibreWorkerCode from 'maplibre-gl/dist/maplibre-gl-worker.mjs?raw'
import TerrainWorker from './terrain.worker?worker&inline'
import { requestTile, serveTile } from './terrain-channel'
import { TerraDraw, TerraDrawLineStringMode, TerraDrawPolygonMode } from 'terra-draw'
import { TerraDrawMapLibreGLAdapter } from 'terra-draw-maplibre-gl-adapter'
import { gcj02ToWgs84Coord, transformGeoJSONForDisplay, transformLineCoordsForDisplay, wgs84ToGcj02Coord } from '@shared/coords'
import {
  completedRouteParts,
  createCirclePolygonFeature,
  fastHaversineMeters
} from '@shared/geo'
import {
  applyHeatmapVisibility,
  buildStyleForBasemap,
  customXyzSource,
  isValidXyzUrl
} from '@shared/map-style'
import {
  CUE_TYPE_META,
  formatCueDisplayText,
  inferCueTypeFromText,
  passesToOpacity,
  CYCLING_ROUTE_PALETTE,
  SEGMENT_COLORS
} from '@shared/opacity'
import type { BasemapId, Coord, CuePoint, PrivacyZone, RouteLeg } from '@shared/types'
import { isCyclingMode } from '@shared/route-choices'
import { currentBendLeg, firstFrameStarts, hasEditableBends, interruptLegReview, mergedStopIndices, planStoreBend, routingWaypoint, selectMeasuredLegs, useAppStore } from '../store/useAppStore'
import { prepareBendPreview, prepareWaypointPreview, PreviewQueue, previewFeatures, previewRanges, previewHint as formatPreviewHint } from '@shared/route-preview'
import { PreviewContext } from './preview-context'
import { watchDoubleTap } from './map-taps'
import { projectBends } from '@shared/route-bends'
import { roadMatches, matchLabel, routedWaypoint } from '@shared/waypoint-snap'
import { sourceNeedsUpdate, sameDisplayLine } from './map-source-data'
import { prepareLegBend, projectOnCompletedRoute } from '@shared/route-measurements'
import { MapRouteChoices } from './MapRouteChoices'
import { routeChoiceAt, draggedPastThreshold, DRAG_THRESHOLD_PX } from './route-hit'
import { RouteChoicePrompt } from './RouteChoicePrompt'
import { movablePanel } from './movable-panel'
import { steepRiskDetails } from './elevation-profile'
import { mountTerrain, saveCamera, savedCamera, terrainRestriction, terrainTileAllowed } from './terrain-view'
import { cachedTerrainTile } from './terrain-cache'
import { terrainProfile, type ReadHeights } from './route-terrain'
import { attachMapProgress } from './map-tile-progress'

interface CueEditorState {
  x: number
  y: number
  lon: number
  lat: number
  distanceM: number
  existingId?: string
  name: string
  type: CuePoint['type']
  manualType: boolean
}

interface RouteMenuState {
  leg: RouteLeg
  viaIndex?: number
  x: number
  y: number
  legIndex: number
  lon: number
  lat: number
  distanceM: number
}

interface WaypointMarkerEntry {
  marker: maplibregl.Marker
  wrapper: HTMLDivElement
  badge: HTMLDivElement
  isDragging: boolean
}

type LonLat = [number, number]

function bendRadius(map: maplibregl.Map, at: maplibregl.Point) {
  const a = map.unproject(at), b = map.unproject([at.x + 12, at.y])
  return Math.max(3, Math.min(100, a.distanceTo(b)))
}

interface LineDrag {
  radius: number
  picked: LonLat
  leg: RouteLeg
  bend: NonNullable<ReturnType<typeof prepareLegBend>>
  startX: number
  startY: number
  moved: boolean
}

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] }

let workerInitialized = false
let contourTilesUrl: string | undefined
let demTilesUrl: string | undefined
let readHeights: ReadHeights | undefined

function checkTerrainRequest(url: string, neighbours: boolean) {
  if (!terrainTileAllowed(url, useAppStore.getState().project?.privacyZones, neighbours)) {
    throw new DOMException('AbortError', 'AbortError')
  }
}

function ensureMapLibreWorker(): void {
  if (workerInitialized) return
  const blob = new Blob([maplibreWorkerCode], { type: 'text/javascript' })
  maplibregl.setWorkerUrl(URL.createObjectURL(blob))
  workerInitialized = true
  const worker = new TerrainWorker()
  const send = (url: string, port: MessagePort) => worker.postMessage(url, [port])
  worker.onmessage = serveTile(async (url, controller) => {
    const tile = /^dem-shared:\/\/(\d+\/\d+\/\d+)$/.exec(url)
    if (!tile) throw new Error('地形瓦片地址错误')
    const result = await cachedTerrainTile(url, controller.signal, () => checkTerrainRequest(url, false), async signal => {
      if (window.roadplan.offlineRouting || !navigator.onLine) throw new Error('无本地地形数据')
      const response = await fetch('https://s3.amazonaws.com/elevation-tiles-prod/terrarium/' + tile[1] + '.png',
        { signal })
      if (!response.ok) throw new Error('地形数据暂不可用')
      return { data: await response.arrayBuffer(), cacheControl: response.headers.get('cache-control') }
    })
    return result.data
  })
  const load = async (url: string, signal: AbortSignal, neighbours: boolean) => {
    checkTerrainRequest(url, neighbours)
    const data = await requestTile(send, url, signal)
    checkTerrainRequest(url, neighbours)
    return { data }
  }
  demTilesUrl = 'dem-shared://{z}/{x}/{y}'
  readHeights = async (url, signal) => new Float32Array((await load(url + '?heights', signal, false)).data)
  if (window.roadplan.offlineRouting) {
    demTilesUrl = undefined
    return
  }
  maplibregl.addProtocol('dem-shared', (req, controller) => load(req.url, controller.signal, false))
  // Invalidate derived contours only. Reuse previously downloaded source DEMs.
  contourTilesUrl = 'dem-contour://{z}/{x}/{y}?surface=7'
  maplibregl.addProtocol('dem-contour', (req, { signal }) =>
    cachedTerrainTile(req.url, signal, () => checkTerrainRequest(req.url, true), () => load(req.url, signal, true)))
}

interface MapCanvasProps {
  onInitialFrame?: () => void
  terrainContours: boolean
  onTerrainChange: (active: boolean) => void
}

export const MapCanvas: React.FC<MapCanvasProps> = ({ onInitialFrame, terrainContours, onTerrainChange }) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<maplibregl.Map | null>(null)
  const terrainRef = useRef<ReturnType<typeof mountTerrain> | null>(null)
  const terrainContoursRef = useRef(terrainContours)
  const leaveTerrainRef = useRef<(() => void) | null>(null)
  const restoreCameraRef = useRef<(() => void) | null>(null)
  const waypointMarkersRef = useRef<Map<string, WaypointMarkerEntry>>(new Map())
  const cueMarkersRef = useRef<maplibregl.Marker[]>([])
  const nogoMarkersRef = useRef<maplibregl.Marker[]>([])
  const searchMarkersRef = useRef<maplibregl.Marker[]>([])
  const suppressMapClickUntilRef = useRef(0)
  const hoverMarkerRef = useRef<maplibregl.Marker | null>(null)
  const riskFocusMarkerRef = useRef<maplibregl.Marker | null>(null)
  const lastRiskFocusSeqRef = useRef<number>(0)
  const drawRef = useRef<TerraDraw | null>(null)
  const styleLoadedRef = useRef(false)
  const appliedBasemapRef = useRef<BasemapId | null>(null)
  const [styleEpoch, setStyleEpoch] = useState(0)
  const [cueEditor, setCueEditor] = useState<CueEditorState | null>(null)
  const [routeMenu, setRouteMenu] = useState<RouteMenuState | null>(null)
  const mapMenuOpen = Boolean(routeMenu || cueEditor)
  useEffect(() => {
    if (!mapMenuOpen) return
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      event.preventDefault()
      setRouteMenu(null)
      setCueEditor(null)
    }
    document.addEventListener('keydown', dismiss)
    return () => document.removeEventListener('keydown', dismiss)
  }, [mapMenuOpen])
  const [isBending, setIsBending] = useState(false)
  const lineDragRef = useRef<LineDrag | null>(null)
  const committingBend = useRef<LineDrag | null>(null)
  const [previewHint, setPreviewHint] = useState('')
  const [previewContext] = useState(() => new PreviewContext())
  const [previews] = useState(() => new PreviewQueue(
    (legs) => {
      const { nogoPoints, passagePreferences } = useAppStore.getState()
      return window.roadplan.previewRoute(legs, { nogos: nogoPoints.length ? nogoPoints : undefined, passagePreferences })
    },
    (frame, segments, retrace) => {
      const map = mapRef.current
      const src = map?.getSource('planner-preview') as maplibregl.GeoJSONSource | undefined
      if (!map || !src) return
      const state = useAppStore.getState()
      const crs = state.getActiveBasemap().crs
      previewContext.update(map, previewRanges(frame, segments), selectMeasuredLegs(state), crs)
      src.setData(transformGeoJSONForDisplay(previewFeatures(frame.legs, segments, retrace, frame.targetIndex), crs))
      setPreviewHint(formatPreviewHint(segments, retrace, frame.legs[0]?.precise))
    },
    () => { void window.roadplan.cancelPreviewRoute().catch(() => {}) },
    (a, b) => {
      const distance = fastHaversineMeters(...a, ...b)
      const map = mapRef.current
      if (distance <= 30) return true
      if (!map || distance > 250) return false
      return map.project(a).dist(map.project(b)) <= 40
    }
  ))

  const suppressMapClick = (ms = 240) => {
    suppressMapClickUntilRef.current = Math.max(suppressMapClickUntilRef.current, Date.now() + ms)
  }

  const clearPreviewLayer = () => {
    committingBend.current = null
    setPreviewHint('')
    const map = mapRef.current
    if (map) previewContext.update(map, [], [], 'WGS84')
    const src = map?.getSource('planner-preview') as maplibregl.GeoJSONSource | undefined
    if (src) src.setData(EMPTY_FC)
  }

  const stopPreviewRequests = () => previews.stop()

  const endLineDrag = () => {
    const drag = lineDragRef.current
    if (!drag) return
    lineDragRef.current = null
    setIsBending(false)
    stopPreviewRequests()
    if (committingBend.current !== drag) clearPreviewLayer()
    if (mapRef.current) mapRef.current.getCanvas().style.cursor = ''
  }

  const basemapId = useAppStore((s) => s.basemapId)
  const customTileUrl = useAppStore((s) => s.customTileUrl)
  const heatmapTileUrl = useAppStore((s) => s.heatmapTileUrl)
  const getActiveBasemap = useAppStore((s) => s.getActiveBasemap)
  const activeCrs = getActiveBasemap().crs
  const prevCrsRef = useRef<'WGS84' | 'GCJ02'>(activeCrs)
  const mode = useAppStore((s) => s.mode)
  const project = useAppStore((s) => s.project)
  const importedRawTracks = useAppStore((s) => s.importedRawTracks)
  const roadCandidates = useAppStore((s) => s.roadCandidates)
  const legs = useAppStore((s) => s.legs)
  const riskLegs = useAppStore(selectMeasuredLegs)
  const activeBendLegId = useAppStore(s => s.activeBendLegId)
  const bendLeg = activeBendLegId ? legs.find(l => l.id === activeBendLegId) : undefined
  const showRouteAlternatives = useAppStore((s) => s.showRouteAlternatives)
  const waypoints = useAppStore((s) => s.waypoints)
  const cuePoints = useAppStore((s) => s.cuePoints)
  const nogoPoints = useAppStore((s) => s.nogoPoints)
  const searchResults = useAppStore((s) => s.searchResults)
  const selectedSearchId = useAppStore((s) => s.selectedSearchId)
  const hoverCoord = useAppStore((s) => s.hoverCoord)
  const focusedRisk = useAppStore((s) => s.focusedRisk)
  const selectedSegmentId = useAppStore((s) => s.selectedSegmentId)

  const showOfficialFootprints = useAppStore((s) => s.showOfficialFootprints)
  const showDraftLayer = useAppStore((s) => s.showDraftLayer)
  const showRawTracks = useAppStore((s) => s.showRawTracks)
  const showPrivacyZones = useAppStore((s) => s.showPrivacyZones)
  const showHeatmapOverlay = useAppStore((s) => s.showHeatmapOverlay)
  const showContours = useAppStore((s) => s.showContours)
  const isDrawingFreehand = useAppStore((s) => s.isDrawingFreehand)
  const isDrawingPrivacyPolygon = useAppStore((s) => s.isDrawingPrivacyPolygon)
  const pendingInsertLegIndex = useAppStore((s) => s.pendingInsertLegIndex)

  useEffect(() => {
    const zones = project?.privacyZones
    if (!zones || !legs.some(l => l.parts?.some(p => p.source === 'amap-cycling'))) return
    const controller = new AbortController()
    const refresh = async () => {
      const current = () => !controller.signal.aborted && useAppStore.getState().legs === legs &&
        useAppStore.getState().project?.privacyZones === zones
      if (!readHeights || !current()) return
      const profile = await terrainProfile(legs, useAppStore.getState().waypoints, zones, readHeights, controller.signal)
      if (profile && current()) useAppStore.setState({ terrainProfile: { source: legs, zones, legs: profile } })
    }
    const timer = window.setTimeout(refresh, 180)
    window.addEventListener('online', refresh)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
      window.removeEventListener('online', refresh)
      if (useAppStore.getState().terrainProfile?.source === legs) useAppStore.setState({ terrainProfile: undefined })
    }
  }, [legs, project?.privacyZones])

  useEffect(() => {
    terrainContoursRef.current = terrainContours
    terrainRef.current?.setContours(terrainContours)
  }, [terrainContours])

  // Initialize MapLibre GL map once with rich localized style and non-blocking event handlers
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return
    ensureMapLibreWorker()
    const initState = useAppStore.getState()
    appliedBasemapRef.current = initState.basemapId
    const style = buildStyleForBasemap({
      initialBasemapId: initState.basemapId,
      customTileUrl: initState.customTileUrl,
      heatmapTileUrl: initState.heatmapTileUrl,
      showHeatmapOverlay: initState.showHeatmapOverlay,
      showContours: initState.showContours,
      contourTilesUrl,
      demTilesUrl
    })

    const displayCenter = (point: LonLat): LonLat => {
      if (useAppStore.getState().getActiveBasemap().crs !== 'GCJ02') return point
      const [x, y] = wgs84ToGcj02Coord(point)
      return [x, y]
    }
    const map = new maplibregl.Map({
      container: containerRef.current,
      clickTolerance: DRAG_THRESHOLD_PX,
      style,
      center: displayCenter([120, 30]),
      doubleClickZoom: false,
      zoom: 11,
      locale: {
        'NavigationControl.ZoomIn': '放大',
        'NavigationControl.ZoomOut': '缩小',
        'NavigationControl.ResetBearing': '北向上（N）'
      },
      attributionControl: { compact: true }
    })

    // MapLibre 6 also treats finger jitter after a tap as one-finger drag zoom.
    map.touchZoomRotate._tapDragZoom?.setZoomRate(0)
    map.getCanvas().addEventListener('webglcontextlost', (e) => {
      e.preventDefault()
      useAppStore.getState().pushToast('地图 WebGL 上下文短暂中断，正在尝试恢复...', 'warning')
    })

    map.on('error', (ev) => {
      const msg = String(ev?.error?.message ?? '')
      if (
        msg.includes('AbortError') ||
        msg.includes('Failed to fetch') ||
        msg.includes('timed out') ||
        msg.includes('Could not load image') ||
        msg.includes('elevation-tiles-prod')
      ) {
        return
      }
      console.warn('[MapLibre error]', ev.error)
    })

    map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'top-right')
    map.addControl(new maplibregl.ScaleControl({ maxWidth: 120, unit: 'metric' }), 'bottom-right')
    const canvas = map.getCanvas()
    const compass = map.getContainer().querySelector<HTMLButtonElement>('.maplibregl-ctrl-compass')
    const terrainButton = document.createElement('button')
    const viewGroup = document.createElement('div')
    viewGroup.className = 'maplibregl-ctrl maplibregl-ctrl-group top-down-control'
    viewGroup.append(terrainButton)
    const progress = attachMapProgress(map, viewGroup)
    let activePath: string | undefined
    let cameraClaimed = false
    let meshReady = false
    const terrainLabel = (active: boolean) => {
      progress.reset()
      terrainButton.textContent = active ? '2D' : '3D'
      terrainButton.title = active ? '俯视（U）' : '开启 3D 地形'
      terrainButton.setAttribute('aria-label', terrainButton.title)
      if (active) terrainButton.setAttribute('aria-description', '载入地形')
      else terrainButton.removeAttribute('aria-description')
      terrainButton.setAttribute('aria-pressed', String(active))
      onTerrainChange(active)
    }
    const returnToPlane = () => {
      if (terrainRef.current) {
        terrainRef.current.destroy()
        terrainRef.current = null
        terrainLabel(false)
      }
      map.setPitch(0)
    }
    leaveTerrainRef.current = returnToPlane
    const unavailable = (reason: string) => {
      returnToPlane()
      useAppStore.getState().pushToast(reason, 'warning')
    }
    const restriction = (center = map.getCenter().wrap().toArray(), basemap = useAppStore.getState().basemapId) => {
      const st = useAppStore.getState()
      return terrainRestriction(basemap, !!window.roadplan.offlineRouting || !navigator.onLine,
        st.project?.privacyZones, center, st.waypoints, st.legs)
    }
    const rememberCamera = () => {
      const st = useAppStore.getState()
      if (!cameraClaimed || !activePath || activePath !== st.project?.filePath || appliedBasemapRef.current !== st.basemapId ||
          !styleLoadedRef.current || (terrainRef.current && !meshReady)) return
      const center = map.getCenter().wrap().toArray()
      if (restriction(center)) return
      saveCamera(activePath, { center, basemap: st.basemapId, zoom: map.getZoom(), bearing: map.getBearing(),
        pitch: map.getPitch(), terrain: !!terrainRef.current })
    }
    const checkTerrain = () => {
      if (!terrainRef.current) return
      const reason = restriction()
      if (reason) unavailable(reason)
    }
    const stopWatching = useAppStore.subscribe((next, prev) => {
      if (next.project?.privacyZones !== prev.project?.privacyZones || next.waypoints !== prev.waypoints || next.legs !== prev.legs) {
        checkTerrain()
      }
    })
    map.on('moveend', checkTerrain)
    map.on('moveend', rememberCamera)
    window.addEventListener('pagehide', rememberCamera)
    window.addEventListener('offline', checkTerrain)
    const enableTerrain = (restorePitch?: number) => {
      const reason = restriction()
      if (reason || !styleLoadedRef.current || !demTilesUrl || !contourTilesUrl) {
        useAppStore.getState().pushToast(reason ?? '底图正在加载，请稍后再试', 'warning')
        return
      }
      try {
        meshReady = false
        terrainRef.current = mountTerrain(map, {
          dem: demTilesUrl, contours: contourTilesUrl, showContours: terrainContoursRef.current,
          basemap: useAppStore.getState().basemapId, onFailure: unavailable, restorePitch,
          onReady: () => { meshReady = true; rememberCamera() },
          onStatus: status => {
            terrainButton.title = '俯视（U） · ' + status
            terrainButton.setAttribute('aria-description', status)
          }
        })
        terrainLabel(true)
      } catch {
        unavailable('3D 地形未能启动，已回到二维地图')
      }
    }
    const claimCamera = () => { cameraClaimed = true }
    map.on('movestart', claimCamera)
    canvas.addEventListener('pointerdown', claimCamera)
    const locateEmptyMap = async (path: string) => {
      if (cameraClaimed || !navigator.onLine || window.roadplan.offlineRouting) return
      const center = await window.roadplan.startupLocation().catch(() => null)
      const state = useAppStore.getState()
      if (!center || cameraClaimed || mapRef.current !== map || activePath !== path ||
          state.project?.filePath !== path || state.waypoints.length || state.project.privacyZones.some(z => z.enabled)) return
      map.jumpTo({ center: displayCenter(center) })
    }
    restoreCameraRef.current = () => {
      const state = useAppStore.getState()
      const path = state.project?.filePath
      if (!styleLoadedRef.current || !path) return
      if (activePath === path) {
        if (state.basemapId === 'amap-road' || state.basemapId === 'custom') saveCamera(path)
        else rememberCamera()
        return
      }
      if (terrainRef.current) returnToPlane()
      const view = savedCamera(path)
      if (view && !terrainRestriction(view.basemap, false, state.project?.privacyZones, view.center, state.waypoints, state.legs)) {
        if (state.basemapId !== view.basemap) return state.setBasemapId(view.basemap)
        map.jumpTo({ center: view.center, zoom: view.zoom, bearing: view.bearing, pitch: view.terrain ? 0 : view.pitch })
        if (view.terrain && !restriction(view.center, view.basemap)) enableTerrain(view.pitch)
      } else if (state.waypoints.length && (!cameraClaimed || activePath)) {
        const bounds = new maplibregl.LngLatBounds()
        for (const wp of state.waypoints) bounds.extend(displayCenter([wp.lon, wp.lat]))
        for (const leg of state.legs) for (const [x, y] of leg.coordinates) bounds.extend(displayCenter([x, y]))
        map.fitBounds(bounds, { padding: Math.min(80, canvas.clientHeight / 5, canvas.clientWidth / 5), duration: 0, maxZoom: 15 })
      } else if (!activePath && !state.waypoints.length && !state.project?.privacyZones.some(z => z.enabled)) {
        void locateEmptyMap(path)
      }
      activePath = path
    }
    if (compass) {
      compass.dataset.testid = 'map-north-up'
      compass.setAttribute('aria-keyshortcuts', 'N')
      terrainButton.type = 'button'
      terrainButton.dataset.testid = 'map-top-down'
      terrainButton.setAttribute('aria-keyshortcuts', 'U')
      terrainButton.style.fontWeight = '600'
      terrainLabel(false)
      terrainButton.addEventListener('click', () => {
        if (terrainRef.current) return returnToPlane()
        enableTerrain()
      })
      compass.parentElement?.after(viewGroup)
    }
    const viewKey = (event: KeyboardEvent) => {
      if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.repeat) return
      if (!(event.target instanceof HTMLElement) ||
          (event.target !== canvas && !event.target.closest('.maplibregl-ctrl-group'))) return
      const key = event.key.toLowerCase()
      if (key !== 'n' && key !== 'u') return
      event.preventDefault()
      if (key === 'n') map.setBearing(0)
      else returnToPlane()
    }
    const mapContainer = map.getContainer()
    mapContainer.addEventListener('keydown', viewKey)
    // The compass already has its own drag-to-rotate gesture.
    const controls = [
      ['camera', '.maplibregl-ctrl-group'],
      ['top-down', '.top-down-control'],
      ['scale', '.maplibregl-ctrl-scale'],
      ['attribution', '.maplibregl-ctrl-attrib']
    ].map(([name, selector]) => {
      const control = mapContainer.querySelector<HTMLElement>(selector)
      if (!control) return
      control.dataset.mapWidget = name
      if (name !== 'camera') control.dataset.moveHandle = ''
      control.querySelectorAll('button:not(.maplibregl-ctrl-compass)').forEach(button => button.setAttribute('data-move-handle', ''))
      return movablePanel(control)
    })

    map.on('style.load', () => {
      styleLoadedRef.current = true
      const stNow = useAppStore.getState()
      applyHeatmapVisibility(
        map,
        stNow.showHeatmapOverlay
      )
      setStyleEpoch((n) => n + 1)
    })

    const toWgs = (lngLat: maplibregl.LngLat): LonLat => {
      const p: LonLat = [lngLat.lng, lngLat.lat]
      const [x, y] = useAppStore.getState().getActiveBasemap().crs === 'GCJ02' ? gcj02ToWgs84Coord(p) : p
      return [x, y]
    }
    const cursorWgs = (event: MouseEvent): LonLat => {
      const rect = canvas.getBoundingClientRect()
      return toWgs(map.unproject([
        (event.clientX - rect.left) * canvas.clientWidth / rect.width,
        (event.clientY - rect.top) * canvas.clientHeight / rect.height
      ]))
    }
    const normalPlanner = (st: ReturnType<typeof useAppStore.getState>) =>
      st.mode === 'planner' && !st.isDrawingFreehand && !st.isDrawingPrivacyPolygon && st.pendingInsertLegIndex === null
    const legAt = (point: maplibregl.Point, layers: string[]) => {
      const available = layers.filter((id) => map.getLayer(id))
      if (!styleLoadedRef.current || !available.length) return undefined
      return map.queryRenderedFeatures([
        [point.x - 4, point.y - 4], [point.x + 4, point.y + 4]
      ], { layers: available })[0]?.properties?.legIndex as number | undefined
    }
    const choiceAt = (point: maplibregl.Point) => {
      const st = useAppStore.getState()
      return st.showRouteAlternatives && st.legs.some((leg) => leg.review?.alternatives?.length)
        ? routeChoiceAt(map, point) : undefined
    }

    let lineHandledClick = false
    let waypointGrab: { id: string; offset: maplibregl.Point } | undefined
    map.on('mousedown', (event) => {
      const mouse = event.originalEvent
      if (mouse.button !== 0) return
      const id = mouse.target instanceof Element ? mouse.target.closest<HTMLElement>('[data-waypoint-id]')?.dataset.waypointId : undefined
      const entry = id && waypointMarkersRef.current.get(id)
      waypointGrab = id && entry ? { id, offset: event.point.sub(map.project(entry.marker.getLngLat())) } : undefined
      lineHandledClick = false
      const st = useAppStore.getState()
      if (!normalPlanner(st) || mouse.target !== canvas || mouse.shiftKey || mouse.ctrlKey || mouse.metaKey || mouse.altKey) return
      const legIndex = legAt(event.point, ['planner-route-line'])
      if (legIndex === undefined) return
      const hits = choiceAt(event.point)
      if (hits && !hits.some((hit) => hit.active)) return
      const leg = st.legs[legIndex]
      if (!leg || st.isLegRouting(leg.id)) return
      const radius = bendRadius(map, event.point)
      const picked = toWgs(event.lngLat)
      const bend = prepareLegBend(leg, picked, radius)
      if (!bend || bend.replace && mergedStopIndices(leg)?.includes(bend.viaIndex)) return
      event.preventDefault()
      canvas.focus({ preventScroll: true })
      lineDragRef.current = { leg, bend, radius, picked, startX: mouse.clientX, startY: mouse.clientY, moved: false }
    })
    // MapLibre commits the last mousemove, which can lag behind mouseup on busy frames.
    // Sample the release before Marker fires dragend, preserving the original grip offset.
    map.on('mouseup', (event) => {
      if (!waypointGrab || event.originalEvent.button !== 0) return
      const { id, offset } = waypointGrab
      waypointGrab = undefined
      const entry = waypointMarkersRef.current.get(id)
      if (entry?.isDragging) entry.marker.setLngLat(map.unproject(event.point.sub(offset)))
    })
    let bendFrame = 0
    const moveLine = (event: MouseEvent) => {
      const drag = lineDragRef.current
      if (!drag) return
      if (!(event.buttons & 1)) { endLineDrag(); return }
      if (!drag.moved) {
        if (!draggedPastThreshold(event.clientX - drag.startX, event.clientY - drag.startY)) return
        lineHandledClick = true
        if (committingBend.current) clearPreviewLayer()
        if (drag.leg.reviewPending || useAppStore.getState().corridorJobs[drag.leg.id]) {
          lineDragRef.current = null
          drag.leg = interruptLegReview(drag.leg)
          lineDragRef.current = drag
        }
        drag.moved = true
        setIsBending(true)
        setRouteMenu(null)
        setCueEditor(null)
        canvas.style.cursor = 'grabbing'
      }
      cancelAnimationFrame(bendFrame)
      bendFrame = requestAnimationFrame(() => {
        if (lineDragRef.current !== drag) return
        const target = cursorWgs(event)
        const plan = planStoreBend(drag.leg, drag.bend, target, drag.picked, drag.radius)
        if (!plan) {
          stopPreviewRequests()
          clearPreviewLayer()
          return
        }
        previews.move(prepareBendPreview(drag.leg, drag.bend, plan, target), target)
      })
    }
    const releaseLine = (event: MouseEvent) => {
      const drag = lineDragRef.current
      if (event.button !== 0 || !drag) return
      if (drag.moved) committingBend.current = drag
      endLineDrag()
      if (drag.moved) {
        const target = cursorWgs(event)
        setPreviewHint(hint => hint ? '改道算路中 · ' + hint : '改道算路中…')
        void useAppStore.getState().reshapeLeg(drag.leg, drag.bend.viaIndex, drag.bend.replace, target, drag.picked, drag.radius)
          .finally(() => { if (committingBend.current === drag) clearPreviewLayer() })
      }
    }
    const escapeLine = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && lineDragRef.current) { event.preventDefault(); endLineDrag() }
    }
    const removeDragWatcher = useAppStore.subscribe((st) => {
      const drag = lineDragRef.current
      if (drag) {
        const current = currentBendLeg(st.legs, drag.leg)
        if (!normalPlanner(st) || !current || st.isLegRouting(drag.leg.id)) endLineDrag()
        else drag.leg = current
      }
      const pending = committingBend.current
      if (pending && (!normalPlanner(st) || st.legs[pending.leg.fromIndex]?.id !== pending.leg.id)) clearPreviewLayer()
    })
    window.addEventListener('mousemove', moveLine, true)
    window.addEventListener('mouseup', releaseLine, true)
    window.addEventListener('keydown', escapeLine)
    window.addEventListener('blur', endLineDrag)

    let touchClick: PointerEvent | undefined
    const stopDoubleTap = watchDoubleTap(canvas, event => {
      const st = useAppStore.getState()
      if (!normalPlanner(st) || Date.now() < suppressMapClickUntilRef.current) return
      touchClick = event
      if (!st.waypoints.length) void st.addWaypoint(...cursorWgs(event))
    })
    map.on('dblclick', (event) => {
      const st = useAppStore.getState()
      if (!normalPlanner(st) || event.originalEvent.target !== canvas) return
      event.preventDefault()
      if (st.waypoints.length === 0 && Date.now() >= suppressMapClickUntilRef.current) {
        void st.addWaypoint(...toWgs(event.lngLat))
      }
    })

    map.on('contextmenu', (e: maplibregl.MapMouseEvent) => {
      if (lineDragRef.current) {
        e.preventDefault()
        endLineDrag()
        return
      }
      const st = useAppStore.getState()
      if (st.mode !== 'planner' || st.legs.length === 0) return
      const choices = normalPlanner(st) && choiceAt(e.point)
      if (choices && !choices.some(hit => hit.active)) {
        e.preventDefault()
        setCueEditor(null)
        setRouteMenu(null)
        useAppStore.setState({ choicePrompt: { hits: choices, at: { x: e.point.x, y: e.point.y } } })
        return
      }
      if (
        !map.getLayer('planner-route-line') &&
        !map.getLayer('planner-route-fallback-line') &&
        !map.getLayer('planner-route-pending-line')
      ) return
      const box: [maplibregl.PointLike, maplibregl.PointLike] = [
        [e.point.x - 8, e.point.y - 8],
        [e.point.x + 8, e.point.y + 8]
      ]
      const hits = map.queryRenderedFeatures(box, {
        layers: [
          'planner-risks-line',
          'planner-route-line',
          'planner-route-pending-line',
          'planner-route-fallback-line',
          'planner-route-casing'
        ].filter((id) => Boolean(map.getLayer(id)))
      })
      if (hits.length === 0) return
      e.preventDefault()
      setCueEditor(null)
      const crsNow = st.getActiveBasemap().crs
      const raw: [number, number] = [e.lngLat.lng, e.lngLat.lat]
      const wgs = crsNow === 'GCJ02' ? gcj02ToWgs84Coord(raw) : raw
      const propLegIdx = hits[0].properties?.legIndex
      const snapped = projectOnCompletedRoute(st.legs, wgs[0], wgs[1], typeof propLegIdx === 'number' ? propLegIdx : undefined)
      if (!snapped) return
      const legIndex = snapped.legIndex
      useAppStore.setState({ activeBendLegId: st.legs[legIndex].id })
      setRouteMenu({
        leg: st.legs[legIndex],
        x: e.point.x,
        y: e.point.y,
        legIndex,
        lon: snapped.snappedLon,
        lat: snapped.snappedLat,
        distanceM: snapped.distanceM
      })
    })

    map.on('mousemove', (e: maplibregl.MapMouseEvent) => {
      if (lineDragRef.current) return
      if (!styleLoadedRef.current) return
      const active = useAppStore.getState()
      if (normalPlanner(active) && choiceAt(e.point)) {
        map.getCanvas().style.cursor = 'pointer'
        return
      }
      const checkLayers = [
        'draft-segments-line',
        'planner-risks-line',
        'planner-route-line',
        'planner-route-pending-line',
        'planner-route-fallback-line'
      ].filter((id) => Boolean(map.getLayer(id)))
      if (checkLayers.length === 0) {
        map.getCanvas().style.cursor = ''
        return
      }
      const hits = map.queryRenderedFeatures(e.point, { layers: checkLayers })
      if (hits.some((h) => h.layer.id === 'draft-segments-line')) {
        map.getCanvas().style.cursor = 'pointer'
      } else if (
        hits.some(
          (h) =>
            h.layer.id === 'planner-route-line' ||
            h.layer.id === 'planner-route-pending-line' ||
            h.layer.id === 'planner-route-fallback-line' ||
            h.layer.id === 'planner-risks-line'
        )
      ) {
        const hit = hits.find((h) => h.layer.id === 'planner-route-line')?.properties
        const hoveredLeg = hit && active.legs[hit.legIndex]
        if (normalPlanner(active) && hoveredLeg && active.activeBendLegId !== hoveredLeg.id) {
          useAppStore.setState({ activeBendLegId: hoveredLeg.id })
        }
        map.getCanvas().style.cursor = normalPlanner(active) && hoveredLeg && !hit.waterStatus &&
          isCyclingMode(hoveredLeg.mode) && !active.isLegRouting(hoveredLeg.id) ? 'grab' : 'crosshair'
      } else {
        map.getCanvas().style.cursor = ''
      }
    })

    map.on('click', (e: maplibregl.MapMouseEvent) => {
      setCueEditor(null)
      setRouteMenu(null)

      if (lineHandledClick) { lineHandledClick = false; return }
      if (touchClick) {
        const { timeStamp, clientX, clientY } = touchClick
        touchClick = undefined
        if (Math.abs(e.originalEvent.timeStamp - timeStamp) < 350 &&
            Math.hypot(e.originalEvent.clientX - clientX, e.originalEvent.clientY - clientY) < 24) return
      }
      if (Date.now() < suppressMapClickUntilRef.current) return
      const st = useAppStore.getState()
      if (st.isDrawingFreehand || st.isDrawingPrivacyPolygon) return

      const wgsClick = toWgs(e.lngLat)

      if (st.mode === 'footprint') {
        const layers = ['draft-segments-line', 'hold-segments-line', 'official-footprints-line'].filter((id) =>
          Boolean(map.getLayer(id))
        )
        if (layers.length > 0) {
          const hit = map.queryRenderedFeatures(e.point, { layers })
          if (hit.length > 0 && hit[0].properties?.segmentId) {
            st.setSelectedSegmentId(String(hit[0].properties.segmentId))
          }
        }
        return
      }

      if (st.pendingInsertLegIndex !== null) {
        void st.insertWaypointAtLeg(st.pendingInsertLegIndex, wgsClick[0], wgsClick[1])
        return
      }

      const choice = choiceAt(e.point)
      if (choice) {
        const at = { x: e.point.x, y: e.point.y }
        if (choice.length === 1) st.selectRouteAlternative(choice[0].legId, choice[0].choiceId, at)
        else useAppStore.setState({ choicePrompt: { hits: choice, at } })
        return
      }

      if (st.choicePrompt) { useAppStore.setState({ choicePrompt: null }); return }
      if (!st.waypoints.length || e.originalEvent.detail > 1 ||
          legAt(e.point, ['planner-route-line', 'planner-route-pending-line', 'planner-route-fallback-line']) !== undefined) return
      if (st.activeBendLegId) useAppStore.setState({ activeBendLegId: undefined })
      void st.addWaypoint(...wgsClick)
    })

    mapRef.current = map
    return () => {
      styleLoadedRef.current = false
      appliedBasemapRef.current = null
      window.removeEventListener('offline', checkTerrain)
      stopWatching()
      progress.destroy()
      map.off('moveend', checkTerrain)
      map.off('moveend', rememberCamera)
      map.off('movestart', claimCamera)
      canvas.removeEventListener('pointerdown', claimCamera)
      window.removeEventListener('pagehide', rememberCamera)
      restoreCameraRef.current = null
      terrainRef.current?.destroy()
      terrainRef.current = null
      leaveTerrainRef.current = null
      removeDragWatcher()
      stopDoubleTap()
      mapContainer.removeEventListener('keydown', viewKey)
      controls.forEach(release => release?.())
      cancelAnimationFrame(bendFrame)
      window.removeEventListener('mousemove', moveLine, true)
      window.removeEventListener('mouseup', releaseLine, true)
      window.removeEventListener('keydown', escapeLine)
      window.removeEventListener('blur', endLineDrag)
      lineDragRef.current = null
      committingBend.current = null
      stopPreviewRequests()
      for (const entry of waypointMarkersRef.current.values()) entry.marker.remove()
      waypointMarkersRef.current.clear()
      for (const m of cueMarkersRef.current) m.remove()
      cueMarkersRef.current = []
      for (const m of nogoMarkersRef.current) m.remove()
      nogoMarkersRef.current = []
      if (riskFocusMarkerRef.current) {
        riskFocusMarkerRef.current.remove()
        riskFocusMarkerRef.current = null
      }
      map.remove()
      mapRef.current = null
    }
  }, [])

  // Switch basemap style cleanly & shift center on WGS84 <-> GCJ02
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (appliedBasemapRef.current !== basemapId) {
      if (terrainRef.current) leaveTerrainRef.current?.()
      appliedBasemapRef.current = basemapId
      styleLoadedRef.current = false
      const st = useAppStore.getState()
      map.setStyle(
        buildStyleForBasemap({
          initialBasemapId: basemapId,
          customTileUrl: st.customTileUrl,
          heatmapTileUrl: st.heatmapTileUrl,
          showHeatmapOverlay: st.showHeatmapOverlay,
          showContours: st.showContours,
          contourTilesUrl,
          demTilesUrl
        })
      )
      if (prevCrsRef.current !== activeCrs) {
        const c = map.getCenter()
        const shifted =
          activeCrs === 'GCJ02'
            ? wgs84ToGcj02Coord([c.lng, c.lat])
            : gcj02ToWgs84Coord([c.lng, c.lat])
        prevCrsRef.current = activeCrs
        map.jumpTo({ center: [shifted[0], shifted[1]] })
      }
    }
  }, [basemapId, activeCrs])

  useEffect(() => { restoreCameraRef.current?.() }, [project?.filePath, styleEpoch])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !styleLoadedRef.current || terrainRef.current || basemapId !== 'cyclosm') return
    const visibility = showContours ? 'visible' : 'none'
    for (const id of ['contour-lines', 'contour-labels']) {
      if (map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== visibility) {
        map.setLayoutProperty(id, 'visibility', visibility)
      }
    }
  }, [showContours, basemapId, styleEpoch])

  // Toggle heatmap overlay layers immediately without resetting style
  useEffect(() => {
    const map = mapRef.current
    if (!map || !styleLoadedRef.current) return
    applyHeatmapVisibility(map, showHeatmapOverlay)
  }, [showHeatmapOverlay, basemapId, styleEpoch])

  // Debounced update for custom XYZ raster basemap URL
  useEffect(() => {
    const map = mapRef.current
    if (!map || !styleLoadedRef.current || basemapId !== 'custom') return
    if (customTileUrl.trim() && !isValidXyzUrl(customTileUrl)) return

    const timer = setTimeout(() => {
      const style = map.getStyle()
      const source = style?.sources['custom-raster-src']
      const next = customXyzSource(customTileUrl)
      if (source?.type !== 'raster' || source.tiles?.[0] === next.tiles?.[0]) return
      map.setStyle({ ...style, sources: { ...style.sources, 'custom-raster-src': next } })
    }, 500)
    return () => clearTimeout(timer)
  }, [basemapId, customTileUrl, styleEpoch])

  // Optional user-configured custom cyclist heatmap tile overlay
  useEffect(() => {
    const map = mapRef.current
    if (!map || !styleLoadedRef.current) return
    const valid = isValidXyzUrl(heatmapTileUrl)
    const shouldShow = showHeatmapOverlay

    if (!valid) {
      if (map.getLayer('custom-heatmap-layer')) map.removeLayer('custom-heatmap-layer')
      if (map.getSource('custom-heatmap-src')) map.removeSource('custom-heatmap-src')
      return
    }

    const timer = setTimeout(() => {
      if (!styleLoadedRef.current) return
      const existingSrc = map.getSource('custom-heatmap-src') as maplibregl.RasterTileSource | undefined
      if (existingSrc && typeof existingSrc.setTiles === 'function') {
        existingSrc.setTiles([heatmapTileUrl.trim()])
      } else {
        map.addSource('custom-heatmap-src', {
          type: 'raster',
          tiles: [heatmapTileUrl.trim()],
          tileSize: 256,
          maxzoom: 19
        })
        const beforeLayer = map.getLayer('cyclist-heatmap-glow') ? 'cyclist-heatmap-glow' : undefined
        map.addLayer(
          {
            id: 'custom-heatmap-layer',
            type: 'raster',
            source: 'custom-heatmap-src',
            minzoom: 0,
            maxzoom: 22,
            layout: {
              visibility: shouldShow ? 'visible' : 'none'
            },
            paint: {
              'raster-opacity': 0.88
            }
          },
          beforeLayer
        )
      }
      if (map.getLayer('custom-heatmap-layer')) {
        map.setLayoutProperty('custom-heatmap-layer', 'visibility', shouldShow ? 'visible' : 'none')
      }
    }, 400)
    return () => clearTimeout(timer)
  }, [heatmapTileUrl, showHeatmapOverlay, basemapId, styleEpoch])

  // Sync TerraDraw when freehand or privacy polygon drawing is active
  useEffect(() => {
    const map = mapRef.current
    if (!map || !styleLoadedRef.current) return

    if (!isDrawingFreehand && !isDrawingPrivacyPolygon) {
      if (drawRef.current) {
        try {
          drawRef.current.stop()
        } catch {
          // ignore
        }
        drawRef.current = null
      }
      return
    }

    const draw = new TerraDraw({
      adapter: new TerraDrawMapLibreGLAdapter({ map }),
      modes: [new TerraDrawLineStringMode(), new TerraDrawPolygonMode()]
    })
    draw.start()
    draw.setMode(isDrawingPrivacyPolygon ? 'polygon' : 'linestring')

    draw.on('finish', (id) => {
      const snapshot = draw.getSnapshot()
      const feat = snapshot.find((f) => f.id === id)
      const st = useAppStore.getState()
      const crs = st.getActiveBasemap().crs

      if (feat?.geometry.type === 'LineString') {
        const coords: Coord[] = feat.geometry.coordinates.map((c) => {
          const p: [number, number] = [c[0], c[1]]
          return crs === 'GCJ02' ? gcj02ToWgs84Coord(p) : p
        })
        st.addFreehandLeg(coords)
        st.setDrawingFreehand(false)
        st.pushToast('手动模式已完成连线', 'success')
      } else if (feat?.geometry.type === 'Polygon') {
        const ring = (feat.geometry.coordinates[0] ?? []).map((c) => {
          const p: [number, number] = [c[0], c[1]]
          const w = crs === 'GCJ02' ? gcj02ToWgs84Coord(p) : p
          return [w[0], w[1]] as [number, number]
        })
        const zone: PrivacyZone = {
          zoneId: `pz_${Date.now()}`,
          name: `多边形隐私区 ${(st.project?.privacyZones.length ?? 0) + 1}`,
          shapeType: 'polygon',
          coordinates: ring,
          radiusM: 0,
          exitGates: [],
          enabled: true,
          createdAt: new Date().toISOString()
        }
        void window.roadplan.savePrivacyZone(zone).then((updated) => {
          st.setProject(updated)
          st.pushToast('已保存多边形隐私区', 'success')
        })
        st.setDrawingPrivacyPolygon(false)
      }
    })

    drawRef.current = draw
    return () => {
      try {
        draw.stop()
      } catch {
        // ignore
      }
      map.doubleClickZoom.disable()
      drawRef.current = null
    }
  }, [isDrawingFreehand, isDrawingPrivacyPolygon])

  // Sync Footprint / Raw / Privacy / Candidate GeoJSON layers
  useEffect(() => {
    const map = mapRef.current
    if (!map || !styleLoadedRef.current) return
    const crs = getActiveBasemap().crs

    const setSourceData = (id: string, fc: GeoJSON.FeatureCollection) => {
      const src = map.getSource(id) as maplibregl.GeoJSONSource | undefined
      if (!src) return
      src.setData(transformGeoJSONForDisplay(fc, crs))
    }

    // 1. Official accepted footprints
    const segments = project?.segments ?? []
    const officialFc: GeoJSON.FeatureCollection = showOfficialFootprints
      ? {
          type: 'FeatureCollection',
          features: segments
            .filter((s) => s.status === 'accepted' && s.coordinates.length >= 2)
            .map((s) => ({
              type: 'Feature',
              properties: {
                segmentId: s.segmentId,
                kind: s.kind,
                passes: s.passes,
                color: SEGMENT_COLORS[s.kind],
                opacity: passesToOpacity(s.passes)
              },
              geometry: {
                type: 'LineString',
                coordinates: s.coordinates.map((c) => [c[0], c[1]])
              }
            }))
        }
      : EMPTY_FC
    setSourceData('official-footprints', officialFc)

    // 2. Hold segments
    const holdFc: GeoJSON.FeatureCollection = showDraftLayer
      ? {
          type: 'FeatureCollection',
          features: segments
            .filter((s) => s.status === 'hold' && s.coordinates.length >= 2)
            .map((s) => ({
              type: 'Feature',
              properties: { segmentId: s.segmentId },
              geometry: {
                type: 'LineString',
                coordinates: s.coordinates.map((c) => [c[0], c[1]])
              }
            }))
        }
      : EMPTY_FC
    setSourceData('hold-segments', holdFc)

    // 3. Draft segments
    const draftFc: GeoJSON.FeatureCollection = showDraftLayer
      ? {
          type: 'FeatureCollection',
          features: segments
            .filter((s) => s.status === 'draft' && s.coordinates.length >= 2)
            .map((s) => ({
              type: 'Feature',
              properties: {
                segmentId: s.segmentId,
                selected: s.segmentId === selectedSegmentId
              },
              geometry: {
                type: 'LineString',
                coordinates: s.coordinates.map((c) => [c[0], c[1]])
              }
            }))
        }
      : EMPTY_FC
    setSourceData('draft-segments', draftFc)

    // 4. Raw GPS reference tracks & pause markers
    if (showRawTracks && importedRawTracks.length > 0) {
      const trackFeats: GeoJSON.Feature[] = []
      const pauseFeats: GeoJSON.Feature[] = []
      for (const tr of importedRawTracks) {
        for (const sub of tr.subTracks) {
          if (sub.length >= 2) {
            trackFeats.push({
              type: 'Feature',
              properties: { fileName: tr.fileName },
              geometry: {
                type: 'LineString',
                coordinates: sub.map((p) => [p.lon, p.lat])
              }
            })
          }
        }
        for (const anom of tr.anomalies) {
          pauseFeats.push({
            type: 'Feature',
            properties: { message: anom.message },
            geometry: {
              type: 'Point',
              coordinates: anom.startCoord
            }
          })
        }
      }
      setSourceData('raw-tracks', { type: 'FeatureCollection', features: trackFeats })
      setSourceData('raw-pauses', { type: 'FeatureCollection', features: pauseFeats })
    } else {
      setSourceData('raw-tracks', EMPTY_FC)
      setSourceData('raw-pauses', EMPTY_FC)
    }

    // 5. Privacy zones
    const zones = project?.privacyZones ?? []
    if (showPrivacyZones && zones.length > 0) {
      const zFeats: GeoJSON.Feature[] = []
      for (const z of zones) {
        if (!z.enabled) continue
        if (z.shapeType === 'circle' && z.coordinates.length > 0) {
          zFeats.push(createCirclePolygonFeature(z.coordinates[0], z.radiusM, 36))
        } else if (z.shapeType === 'polygon' && z.coordinates.length >= 3) {
          const ring = [...z.coordinates]
          if (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1]) {
            ring.push(ring[0])
          }
          zFeats.push({
            type: 'Feature',
            properties: {},
            geometry: { type: 'Polygon', coordinates: [ring] }
          })
        }
      }
      setSourceData('privacy-zones', { type: 'FeatureCollection', features: zFeats })
    } else {
      setSourceData('privacy-zones', EMPTY_FC)
    }

    // 6. Overpass A/B parallel road candidates
    const candFc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: roadCandidates.map((c) => ({
        type: 'Feature',
        properties: {
          osmId: c.osmId,
          name: c.name,
          color: c.role === 'cycleway' || c.role === 'frontage' ? '#22c55e' : '#ef4444'
        },
        geometry: {
          type: 'LineString',
          coordinates: c.coordinates
        }
      }))
    }
    setSourceData('road-candidates', candFc)
  }, [
    project,
    importedRawTracks,
    roadCandidates,
    activeCrs,
    showOfficialFootprints,
    showDraftLayer,
    showRawTracks,
    showPrivacyZones,
    selectedSegmentId,
    styleEpoch
  ])

  // Sync Strava-style cyclist historical passed-route heatmap GeoJSON layer
  useEffect(() => {
    const map = mapRef.current
    if (!map || !styleLoadedRef.current) return
    const src = map.getSource('cyclist-heatmap-routes') as maplibregl.GeoJSONSource | undefined
    if (!src) return

    const shouldRender = showHeatmapOverlay
    if (!shouldRender) {
      src.setData(EMPTY_FC)
      return
    }

    const feats: GeoJSON.Feature[] = []
    for (const seg of project?.segments ?? []) {
      if (seg.status === 'withdrawn' || seg.coordinates.length < 2) continue
      if (seg.kind === 'ferry') continue
      feats.push({
        type: 'Feature',
        properties: { passes: Math.max(1, seg.passes) },
        geometry: {
          type: 'LineString',
          coordinates: seg.coordinates.map((c) => [c[0], c[1]])
        }
      })
    }
    for (const tr of importedRawTracks) {
      for (const sub of tr.subTracks) {
        if (sub.length < 2) continue
        feats.push({
          type: 'Feature',
          properties: { passes: 1 },
          geometry: {
            type: 'LineString',
            coordinates: sub.map((p) => [p.lon, p.lat])
          }
        })
      }
    }
    src.setData(transformGeoJSONForDisplay({ type: 'FeatureCollection', features: feats }, activeCrs))
  }, [project, importedRawTracks, showHeatmapOverlay, basemapId, activeCrs, styleEpoch])

  // Sync Active Planner Route independently from footprint/heatmap layers
  useEffect(() => {
    const map = mapRef.current
    if (!map || !styleLoadedRef.current) return
    const src = map.getSource('planner-route') as maplibregl.GeoJSONSource | undefined
    if (!src) return

    const roadChanged = sourceNeedsUpdate(src, [styleEpoch, activeCrs, ...legs.flatMap(l => [
      l.id, l.mode, l.selectedAlternativeId, l.coordinates, l.isPending, l.isDirectFallback,
      l.parts, l.distanceM, l.limitExceededM, l.mergedBreaks, l.viaCoords?.length
    ])])
    if (roadChanged) {
      const routeFc: GeoJSON.FeatureCollection = {
        type: 'FeatureCollection',
        features: legs.flatMap((leg, legIndex) => {
          const routeColor = isCyclingMode(leg.mode) ? CYCLING_ROUTE_PALETTE[leg.mode].active : leg.mode === 'ferry' ? '#0891B2' : '#EC4899'
          // A recalculation may retain audited parts of the previous road geometry.
          const parts = leg.isPending && leg.parts?.length ? completedRouteParts({ ...leg, isPending: false }) : completedRouteParts(leg)
          // Grade metadata may split a road into parts. Only break the map line at a real gap or style change.
          const runs: typeof parts = []
          for (const part of parts) {
            const last = runs.at(-1)
            if (last && last.endIndex === part.startIndex && last.source === part.source &&
                !last.ferry && !part.ferry && last.profile === part.profile) last.endIndex = part.endIndex
            else runs.push({ ...part })
          }
          return runs.flatMap(({ startIndex, endIndex, ferry, source }): GeoJSON.Feature[] => {
            if (endIndex <= startIndex) return []
            const waterStatus = leg.mode === 'ferry' ? 'manual' : source !== 'direct' ? ferry?.bicycle : undefined
            return [{
              type: 'Feature',
              properties: {
                legIndex, legId: leg.id, startIndex, choiceId: leg.selectedAlternativeId ?? '',
                mode: leg.mode,
                color: waterStatus === 'manual' || waterStatus === 'unknown' ? '#647c8b' : waterStatus ? '#087e9c' : routeColor,
                ...(waterStatus && { waterStatus }),
                isDirectFallback: false,
                isPending: Boolean(leg.isPending)
              },
              geometry: {
                type: 'LineString',
                coordinates: leg.coordinates.slice(startIndex, endIndex + 1).map((c) => [c[0], c[1]])
              }
            }]
          })
        })
      }
      previewContext.roads = routeFc.features
      src.setData(transformGeoJSONForDisplay(routeFc, activeCrs))
    }

    const riskSrc = map.getSource('planner-risks') as maplibregl.GeoJSONSource | undefined
    if (riskSrc && sourceNeedsUpdate(riskSrc, [styleEpoch, activeCrs, ...riskLegs.flatMap((l, i) =>
      l.isPending || !l.risks?.length ? [] : [i, l.isDirectFallback, ...l.risks.flatMap(r => [
        r.kind, r.label, r.access, r.coordinates
      ])])], sameDisplayLine)) {
      const riskFeatures: GeoJSON.Feature[] = []
      riskLegs.forEach((l, legIdx) => {
        if (l.isPending) return
        for (const r of l.risks ?? []) {
          if (r.coordinates.length < 2 || (l.isDirectFallback && !r.access)) continue
          riskFeatures.push({
            type: 'Feature',
            properties: {
              legIndex: legIdx,
              kind: r.kind,
              access: r.access ?? null,
              label: r.label
            },
            geometry: {
              type: 'LineString',
              coordinates: r.coordinates.map((c) => [c[0], c[1]])
            }
          })
        }
      })
      riskSrc.setData(
        transformGeoJSONForDisplay({ type: 'FeatureCollection', features: riskFeatures }, activeCrs)
      )
    }
    // Engine timings end at the IPC boundary. Also measure the first frame
    // with the updated road source, without logging keys, IDs or positions.
    const waiting = legs.filter(leg => !leg.isPending && firstFrameStarts.has(leg.coordinates))
    if (!waiting.length) return
    const onFrame = () => {
      if (map.getSource('planner-route') !== src || !src.loaded()) return
      map.off('render', onFrame)
      const now = performance.now()
      for (const leg of waiting) {
        const start = firstFrameStarts.get(leg.coordinates)
        if (start === undefined) continue
        firstFrameStarts.delete(leg.coordinates)
        console.debug('route:first-frame', JSON.stringify({ firstRouteVisibleMs: Math.round(now - start) }))
      }
    }
    map.on('render', onFrame)
    if (!roadChanged) map.triggerRepaint()
    return () => { map.off('render', onFrame) }
  }, [legs, riskLegs, activeCrs, styleEpoch])

  // Sync Nogo prohibition circles and quick-remove markers
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    for (const m of nogoMarkersRef.current) m.remove()
    nogoMarkersRef.current = []

    if (styleLoadedRef.current) {
      const nogoSrc = map.getSource('planner-nogos') as maplibregl.GeoJSONSource | undefined
      if (nogoSrc) {
        const feats: GeoJSON.Feature[] =
          mode === 'planner'
            ? nogoPoints.map((n) => createCirclePolygonFeature([n.lon, n.lat], n.radiusM || 120, 32))
            : []
        nogoSrc.setData(
          transformGeoJSONForDisplay({ type: 'FeatureCollection', features: feats }, activeCrs)
        )
      }
    }

    if (mode !== 'planner') return
    nogoPoints.forEach((n) => {
      const disp = activeCrs === 'GCJ02' ? wgs84ToGcj02Coord([n.lon, n.lat]) : [n.lon, n.lat]
      const wrapper = document.createElement('div')
      wrapper.setAttribute('data-nogo-id', n.id)
      const badge = document.createElement('div')
      badge.className =
        'size-5 rounded-full bg-[#b34f56]/90 text-white text-[10px] font-bold flex items-center justify-center shadow-md border border-white cursor-pointer hover:brightness-110'
      badge.textContent = '禁'
      badge.title = `${n.label || '禁行绕开'} (${n.radiusM}m) · 点击移除`
      wrapper.appendChild(badge)

      const handleRemove = (ev: MouseEvent) => {
        ev.preventDefault()
        ev.stopPropagation()
        suppressMapClick(240)
        void useAppStore.getState().removeNogoPoint(n.id)
      }
      wrapper.addEventListener('click', handleRemove)
      wrapper.addEventListener('contextmenu', handleRemove)

      const marker = new maplibregl.Marker({ element: wrapper, anchor: 'center' })
        .setLngLat([disp[0], disp[1]])
        .addTo(map)
      nogoMarkersRef.current.push(marker)
    })
  }, [nogoPoints, mode, activeCrs, styleEpoch])

  // Persistent in-place Waypoint Marker reconciliation (eliminates DOM destroy/rebuild freeze on drags)
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const mapMarkers = waypointMarkersRef.current

    if (mode !== 'planner') {
      for (const entry of mapMarkers.values()) entry.marker.remove()
      mapMarkers.clear()
      return
    }

    const crs = getActiveBasemap().crs
    const activeIds = new Set(waypoints.map((w) => w.id))
    for (const [id, entry] of mapMarkers.entries()) {
      if (!activeIds.has(id)) {
        entry.marker.remove()
        mapMarkers.delete(id)
      }
    }

    waypoints.forEach((wp, idx) => {
      const pin = routedWaypoint(legs, wp, idx)
      const displayCoord = crs === 'GCJ02' ? wgs84ToGcj02Coord([pin.lon, pin.lat]) : [pin.lon, pin.lat]
      let entry = mapMarkers.get(wp.id)

      if (!entry) {
        const wrapper = document.createElement('div')
        wrapper.setAttribute('data-waypoint-id', wp.id)
        const badge = document.createElement('div')
        badge.className =
          'w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-bold text-white shadow-md border-2 border-white cursor-grab'
        wrapper.appendChild(badge)

        const marker = new maplibregl.Marker({ element: wrapper, anchor: 'center', draggable: true })
          .setLngLat([displayCoord[0], displayCoord[1]])
          .addTo(map)

        const newEntry: WaypointMarkerEntry = { marker, wrapper, badge, isDragging: false }
        mapMarkers.set(wp.id, newEntry)
        entry = newEntry

        // Isolate clicks directly on waypoint marker so clicking never spawns phantom duplicate points
        wrapper.addEventListener('click', (ev) => {
          ev.stopPropagation()
          suppressMapClick(240)
        })

        // Right-click waypoint to add or edit a CuePoint at this waypoint
        wrapper.addEventListener('contextmenu', (ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          suppressMapClick(240)
          setRouteMenu(null)
          const st = useAppStore.getState()
          const wpIndex = st.waypoints.findIndex((w) => w.id === wp.id)
          if (wpIndex < 0) return
          const curWp = routedWaypoint(st.legs, st.waypoints[wpIndex], wpIndex)
          const rect = containerRef.current?.getBoundingClientRect()
          const x = rect ? ev.clientX - rect.left : 200
          const y = rect ? ev.clientY - rect.top : 200
          const nearby = st.cuePoints.find(
            (c) => fastHaversineMeters(c.lon, c.lat, curWp.lon, curWp.lat) < 25
          )
          if (nearby) {
            setCueEditor({
              x,
              y,
              lon: nearby.lon,
              lat: nearby.lat,
              distanceM: nearby.distanceM,
              existingId: nearby.id,
              name: nearby.name,
              type: nearby.type,
              manualType: true
            })
          } else {
            const distM = projectOnCompletedRoute(st.legs, curWp.lon, curWp.lat, Math.max(0, wpIndex - 1),
              wpIndex > 0 ? Number.MAX_SAFE_INTEGER : 0)?.distanceM ?? 0
            const defaultName = curWp.label || ''
            const inferred = inferCueTypeFromText(defaultName)
            setCueEditor({
              x,
              y,
              lon: curWp.lon,
              lat: curWp.lat,
              distanceM: distM,
              name: defaultName,
              type: inferred ?? 'generic',
              manualType: Boolean(inferred)
            })
          }
        })

        let activeBlurHandler: (() => void) | null = null
        let preview: ReturnType<typeof prepareWaypointPreview> | undefined

        marker.on('dragstart', () => {
          endLineDrag()
          if (activeBlurHandler) {
            window.removeEventListener('blur', activeBlurHandler)
            activeBlurHandler = null
          }
          newEntry.isDragging = true
          stopPreviewRequests()
          clearPreviewLayer()
          const st = useAppStore.getState()
          for (const leg of st.legs) {
            if (leg.fromWaypointId === wp.id || leg.toWaypointId === wp.id) interruptLegReview(leg)
          }
          const stops = st.waypoints.slice()
          const index = stops.findIndex(w => w.id === wp.id)
          for (const i of [index - 1, index + 1]) if (stops[i]) stops[i] = routingWaypoint(st, i)
          preview = prepareWaypointPreview(stops, st.legs, wp.id, st.defaultRoutingMode, mergedStopIndices)
          suppressMapClick(5000)

          activeBlurHandler = () => {
            activeBlurHandler = null
            if (!newEntry.isDragging) return
            newEntry.isDragging = false
            preview = undefined
            stopPreviewRequests()
            clearPreviewLayer()
            const state = useAppStore.getState()
            const i = state.waypoints.findIndex(w => w.id === wp.id)
            const cur = i < 0 ? undefined : routedWaypoint(state.legs, state.waypoints[i], i)
            if (cur) {
              const crsNow = useAppStore.getState().getActiveBasemap().crs
              const pos = crsNow === 'GCJ02' ? wgs84ToGcj02Coord([cur.lon, cur.lat]) : [cur.lon, cur.lat]
              marker.setLngLat([pos[0], pos[1]])
            }
          }
          window.addEventListener('blur', activeBlurHandler, { once: true })
        })

        marker.on('drag', () => {
          newEntry.isDragging = true
          const ll = marker.getLngLat()
          const crsNow = useAppStore.getState().getActiveBasemap().crs
          const dragWgs = crsNow === 'GCJ02' ? gcj02ToWgs84Coord([ll.lng, ll.lat]) : [ll.lng, ll.lat]
          const target: LonLat = [dragWgs[0], dragWgs[1]]
          const sides = preview?.(target)
          if (sides?.legs.length) previews.move(sides, target)
        })

        marker.on('dragend', () => {
          if (activeBlurHandler) {
            window.removeEventListener('blur', activeBlurHandler)
            activeBlurHandler = null
          }
          newEntry.isDragging = false
          preview = undefined
          suppressMapClick(280)
          stopPreviewRequests()

          const ll = marker.getLngLat()
          const st = useAppStore.getState()
          const wgs =
            st.getActiveBasemap().crs === 'GCJ02'
              ? gcj02ToWgs84Coord([ll.lng, ll.lat])
              : [ll.lng, ll.lat]
          clearPreviewLayer()

          const liveIdx = st.waypoints.findIndex((w) => w.id === wp.id)
          if (liveIdx === -1) return
          void st.moveWaypoint(liveIdx, wgs[0], wgs[1])
        })
      }

      entry.wrapper.setAttribute('data-waypoint-index', String(idx))
      entry.badge.style.backgroundColor =
        idx === 0 ? '#087f60e6' : idx === waypoints.length - 1 ? '#b34f56e6' : '#272a30dc'
      entry.badge.textContent = idx === 0 ? '起' : idx === waypoints.length - 1 ? '终' : String(idx)

      if (!entry.isDragging) {
        entry.marker.setLngLat([displayCoord[0], displayCoord[1]])
      }
    })
  }, [waypoints, legs, mode, activeCrs, styleEpoch])

  useEffect(() => {
    const map = mapRef.current
    if (!map || mode !== 'planner') return
    const pins: { pin: maplibregl.Marker; stop: maplibregl.Marker }[] = []
    waypoints.forEach((wp, idx) => {
      const entry = waypointMarkersRef.current.get(wp.id)
      const matches = roadMatches(legs, wp, idx)
      if (!entry) return
      entry.badge.classList.toggle('requested-stop', !!matches.length)
      entry.wrapper.style.zIndex = matches.length ? '1' : ''
      for (const { lon, lat, distanceM } of matches) {
        const el = document.createElement('div')
        el.className = 'matched-stop'
        el.title = '接道点 · 偏移 ' + matchLabel(distanceM)
        const [x, y] = activeCrs === 'GCJ02' ? wgs84ToGcj02Coord([lon, lat]) : [lon, lat]
        const pin = new maplibregl.Marker({ element: el }).setLngLat([x, y]).addTo(map)
        pins.push({ pin, stop: entry.marker })
      }
    })
    if (!pins.length) return
    const syncSpacing = () => {
      for (const { pin, stop } of pins) {
        const gap = map.project(pin.getLngLat()).dist(map.project(stop.getLngLat()))
        pin.getElement().style.visibility = gap < 20 ? 'hidden' : ''
      }
    }
    syncSpacing()
    map.on('moveend', syncSpacing)
    return () => {
      map.off('moveend', syncSpacing)
      for (const { pin } of pins) pin.remove()
    }
  }, [waypoints, legs, mode, activeCrs, styleEpoch])

  // Sync CuePoint markers separately so cue edits never recreate draggable waypoint markers
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    for (const m of cueMarkersRef.current) m.remove()
    cueMarkersRef.current = []

    if (mode !== 'planner') return
    const crs = getActiveBasemap().crs

    cuePoints.forEach((cp) => {
      const displayCoord = crs === 'GCJ02' ? wgs84ToGcj02Coord([cp.lon, cp.lat]) : [cp.lon, cp.lat]
      const wrapper = document.createElement('div')
      wrapper.setAttribute('data-cue-id', cp.id)
      const badge = document.createElement('div')
      badge.className =
        'ui-glass px-1.5 py-0.5 rounded text-[11px] font-medium cursor-pointer hover:bg-workspace'
      // Keep the point legible near the map edge. The full note stays in the timeline and tooltip.
      const label = formatCueDisplayText(cp)
      badge.title = label
      badge.textContent = label.length > 8 ? (CUE_TYPE_META[cp.type] ?? CUE_TYPE_META.generic).label : label
      wrapper.appendChild(badge)

      const openThisCueEditor = (ev: MouseEvent) => {
        ev.preventDefault()
        ev.stopPropagation()
        suppressMapClick(240)
        setRouteMenu(null)
        const rect = containerRef.current?.getBoundingClientRect()
        setCueEditor({
          x: rect ? ev.clientX - rect.left : 200,
          y: rect ? ev.clientY - rect.top : 200,
          lon: cp.lon,
          lat: cp.lat,
          distanceM: cp.distanceM,
          existingId: cp.id,
          name: cp.name,
          type: cp.type,
          manualType: true
        })
      }
      wrapper.addEventListener('click', openThisCueEditor)
      wrapper.addEventListener('contextmenu', openThisCueEditor)

      const marker = new maplibregl.Marker({ element: wrapper, anchor: 'bottom', offset: [0, -15] })
        .setLngLat([displayCoord[0], displayCoord[1]])
        .addTo(map)
      cueMarkersRef.current.push(marker)
    })
  }, [cuePoints, mode, activeCrs, styleEpoch])

  useEffect(() => {
    const map = mapRef.current
    if (!map || mode !== 'planner' || !bendLeg?.viaCoords?.length || bendLeg.isPending || bendLeg.isDirectFallback ||
        isDrawingFreehand || isDrawingPrivacyPolygon || pendingInsertLegIndex !== null || !isCyclingMode(bendLeg.mode)) return
    const controls = projectBends(bendLeg.coordinates, bendLeg.viaCoords)
    const boundaries = mergedStopIndices(bendLeg)
    const markers = controls?.map(({ point }, index) => {
      if (boundaries?.includes(index)) return
      const el = document.createElement('button')
      el.type = 'button'
      el.dataset.testid = 'bend-handle'
      el.title = '拖动调整改道，右键删除'
      el.setAttribute('aria-label', '改道点 ' + (index + 1))
      el.className = 'grid size-5 cursor-grab place-items-center'
      el.innerHTML = '<span class="pointer-events-none size-2.5 rounded-full border-2 border-white bg-slate-600 shadow-md"></span>'
      const [lon, lat] = activeCrs === 'GCJ02' ? wgs84ToGcj02Coord(point) : point
      const display: [number, number] = [lon, lat]
      const marker = new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat(display).addTo(map)
      el.onmousedown = e => {
        e.stopPropagation()
        if (e.button !== 0 || useAppStore.getState().isLegRouting(bendLeg.id)) return
        e.preventDefault()
        const radius = bendRadius(map, map.project(display))
        const bend = prepareLegBend(bendLeg, point, radius, index)
        if (bend) lineDragRef.current = { leg: bendLeg, bend, picked: point, radius, startX: e.clientX, startY: e.clientY, moved: false }
      }
      el.onclick = el.ondblclick = e => e.stopPropagation()
      el.oncontextmenu = e => {
        e.preventDefault()
        e.stopPropagation()
        const { x, y } = map.project(display)
        const all = useAppStore.getState().legs
        const legIndex = all.indexOf(bendLeg)
        if (legIndex < 0) return
        setCueEditor(null)
        setRouteMenu({ x, y, leg: bendLeg, legIndex, viaIndex: index, lon: point[0], lat: point[1],
          distanceM: projectOnCompletedRoute(all, ...point, legIndex)?.distanceM ?? 0 })
      }
      return marker
    })
    return () => markers?.forEach(m => m?.remove())
  }, [bendLeg, mode, activeCrs, styleEpoch, isDrawingFreehand, isDrawingPrivacyPolygon, pendingInsertLegIndex])

  // Sync numbered search result markers on map
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    for (const m of searchMarkersRef.current) m.remove()
    searchMarkersRef.current = []

    const crs = getActiveBasemap().crs
    searchResults.forEach((res, idx) => {
      const disp = crs === 'GCJ02' ? wgs84ToGcj02Coord([res.lon, res.lat]) : [res.lon, res.lat]
      const isSelected = res.id === selectedSearchId

      const wrapper = document.createElement('div')
      wrapper.dataset.searchMarker = ''
      wrapper.style.zIndex = isSelected ? '20' : '10'

      const badge = document.createElement('div')
      badge.className = `rounded-md flex items-center justify-center font-bold shadow-lg border-2 border-white cursor-pointer transition-transform ${
        isSelected
          ? 'size-7 text-xs bg-ink/90 text-workspace ring-2 ring-panel/80 scale-110'
          : 'size-6 text-[11px] bg-workspace text-ink hover:scale-110'
      }`
      badge.textContent = String(idx + 1)
      badge.title = res.name
      wrapper.appendChild(badge)

      wrapper.addEventListener('click', (ev) => {
        ev.stopPropagation()
        suppressMapClick(240)
        useAppStore.getState().setSelectedSearchId(res.id)
      })

      const marker = new maplibregl.Marker({ element: wrapper, anchor: 'center' })
        .setLngLat([disp[0], disp[1]])
        .addTo(map)
      searchMarkersRef.current.push(marker)
    })
  }, [searchResults, selectedSearchId, activeCrs, styleEpoch])

  // Sync Elevation Hover Cursor Marker
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (!hoverCoord) {
      if (hoverMarkerRef.current) {
        hoverMarkerRef.current.remove()
        hoverMarkerRef.current = null
      }
      return
    }
    const crs = getActiveBasemap().crs
    const disp = crs === 'GCJ02' ? wgs84ToGcj02Coord(hoverCoord) : hoverCoord
    if (!hoverMarkerRef.current) {
      const wrapper = document.createElement('div')
      const dot = document.createElement('div')
      dot.className = 'size-3.5 rounded-full bg-ink border-2 border-workspace shadow-lg pointer-events-none'
      wrapper.appendChild(dot)
      hoverMarkerRef.current = new maplibregl.Marker({ element: wrapper, anchor: 'center' })
        .setLngLat([disp[0], disp[1]])
        .addTo(map)
    } else {
      hoverMarkerRef.current.setLngLat([disp[0], disp[1]])
    }
    map.easeTo({ center: [disp[0], disp[1]], duration: 60, essential: true })
  }, [hoverCoord, activeCrs, styleEpoch])

  // Sync Risk / Steep Focus Marker & Fly Camera when clicked in Elevation Chart or Sidebar
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (!focusedRisk || mode !== 'planner') {
      if (riskFocusMarkerRef.current) {
        riskFocusMarkerRef.current.remove()
        riskFocusMarkerRef.current = null
      }
      return
    }

    const disp =
      activeCrs === 'GCJ02'
        ? wgs84ToGcj02Coord([focusedRisk.midLon, focusedRisk.midLat])
        : [focusedRisk.midLon, focusedRisk.midLat]

    if (riskFocusMarkerRef.current) {
      riskFocusMarkerRef.current.remove()
      riskFocusMarkerRef.current = null
    }

    const wrapper = document.createElement('div')
    wrapper.setAttribute('data-testid', 'risk-focus-marker')
    wrapper.className = 'flex flex-col items-center pointer-events-auto cursor-pointer'
    const tag = document.createElement('div')
    tag.className =
      'ui-glass mb-1 max-w-52 px-2 py-1 text-center text-[11px] font-medium text-ink [overflow-wrap:anywhere]'
    tag.textContent = focusedRisk.label
    if (focusedRisk.kind === 'steep') wrapper.title = steepRiskDetails(focusedRisk)
    const ring = document.createElement('div')
    ring.className = 'flex size-5 items-center justify-center rounded-full border-2 border-white bg-workspace shadow-lg'
    const core = document.createElement('div')
    core.className = `ui-dot ${focusedRisk.kind === 'contraflow' ? 'is-danger' : 'is-warning'}`
    ring.appendChild(core)
    wrapper.appendChild(tag)
    wrapper.appendChild(ring)

    wrapper.addEventListener('click', (ev) => {
      ev.stopPropagation()
      suppressMapClick(240)
      useAppStore.getState().clearFocusedRisk()
    })

    riskFocusMarkerRef.current = new maplibregl.Marker({ element: wrapper, anchor: 'bottom' })
      .setLngLat([disp[0], disp[1]])
      .addTo(map)

    if (focusedRisk.focusSeq !== lastRiskFocusSeqRef.current) {
      lastRiskFocusSeqRef.current = focusedRisk.focusSeq
      map.flyTo({ center: [disp[0], disp[1]], zoom: Math.max(15, map.getZoom()), duration: 500 })
    }
  }, [focusedRisk, mode, activeCrs, styleEpoch])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !onInitialFrame) return
    map.once('render', onInitialFrame)
    map.triggerRepaint()
    return () => { map.off('render', onInitialFrame) }
  }, [onInitialFrame])

  // Expose map bounds helper via window for inspecting road candidates
  useEffect(() => {
    ;(window as unknown as { __roadplanMap?: maplibregl.Map }).__roadplanMap = mapRef.current ?? undefined
  })

  return (
    <div ref={containerRef} className="w-full h-full relative" data-testid="route-map" data-bending={isBending || undefined}>
      <MapRouteChoices map={mapRef.current} legs={legs} crs={activeCrs} styleEpoch={styleEpoch}
        enabled={mode === 'planner' && showRouteAlternatives} interactive={!isDrawingFreehand && !isDrawingPrivacyPolygon && !isBending && pendingInsertLegIndex === null} />

      {previewHint && <div data-testid="route-preview-hint" role="status"
        className="ui-glass pointer-events-none absolute top-[calc(var(--tools-start)+8px)] left-[var(--map-left)] right-3 mx-auto z-20 flex w-max max-w-[50%] items-center gap-2 px-3 py-1.5 text-xs text-ink">
        <span className="ui-dot is-warning" aria-hidden="true" />
        {previewHint}
      </div>}
      {mode === 'planner' && <RouteChoicePrompt map={mapRef.current} />}

      {routeMenu && legs[routeMenu.legIndex] === routeMenu.leg && (
        <div
          ref={movablePanel}
          key={routeMenu.x + ',' + routeMenu.y}
          data-testid="route-context-menu"
          style={{
            left: Math.max(12, Math.min(routeMenu.x, (containerRef.current?.clientWidth ?? 600) - 210)),
            top: Math.max(12, Math.min(routeMenu.y, (containerRef.current?.clientHeight ?? 400) - (routeMenu.leg.viaCoords?.length ? 260 : 200)))
          }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          className="ui-glass island-enter absolute z-30 max-h-[calc(100%-12px)] w-48 overflow-auto p-1 text-xs text-ink"
        >
          <div data-move-handle="" className="mb-1 flex items-center justify-between border-b border-line pb-1 pl-2 text-[11px] tabular-nums text-muted">
            <span>分段 {routeMenu.legIndex + 1} · {(routeMenu.distanceM / 1000).toFixed(1)} km</span>
            <button
              type="button"
              onClick={() => setRouteMenu(null)}
              className="ui-icon-btn"
              aria-label="关闭分段菜单"
            >
              <X size={14} />
            </button>
          </div>
          {routeMenu.viaIndex !== undefined && <button type="button" data-action="remove-bend"
            className="flex w-full rounded-md px-2 py-2 hover:bg-hover" onClick={() => {
              setRouteMenu(null)
              void useAppStore.getState().clearLegBends(routeMenu.leg, routeMenu.viaIndex)
            }}>删除此改道点</button>}
          {hasEditableBends(routeMenu.leg) && isCyclingMode(routeMenu.leg.mode) && <button type="button" data-action="clear-bends"
            className="flex w-full rounded-md px-2 py-2 hover:bg-hover" onClick={() => {
              setRouteMenu(null)
              void useAppStore.getState().clearLegBends(routeMenu.leg)
            }}>清除本段拖线改道</button>}
          <button
            type="button"
            data-action="insert-waypoint"
            onClick={() => {
              const target = routeMenu
              setRouteMenu(null)
              void useAppStore
                .getState()
                .insertWaypointAtLeg(target.legIndex, target.lon, target.lat)
            }}
            className="flex w-full items-center justify-between rounded-md px-2 py-2 hover:bg-hover"
          >
            <span>在此增加途经点</span>
            <span className="text-[11px] text-muted">切分分段</span>
          </button>
          <button
            type="button"
            data-action="add-nogo"
            onClick={() => {
              const target = routeMenu
              setRouteMenu(null)
              void useAppStore
                .getState()
                .addNogoPoint(target.lon, target.lat, '禁行绕开', 120)
            }}
            className="flex w-full items-center justify-between rounded-md px-2 py-2 hover:bg-hover"
          >
            <span>标记此处禁行绕开</span>
            <span className="text-[11px] text-muted">自动绕行</span>
          </button>
          <button
            type="button"
            data-action="add-cue"
            onClick={() => {
              const target = routeMenu
              setRouteMenu(null)
              setCueEditor({
                x: target.x,
                y: target.y,
                lon: target.lon,
                lat: target.lat,
                distanceM: target.distanceM,
                name: '',
                type: 'water',
                manualType: false
              })
            }}
            className="flex w-full items-center justify-between rounded-md px-2 py-2 hover:bg-hover"
          >
            <span>添加路点提示</span>
            <span className="text-[11px] text-muted">码表标注</span>
          </button>
        </div>
      )}

      {cueEditor && (
        <form
          ref={movablePanel}
          key={cueEditor.x + ',' + cueEditor.y}
          style={{
            left: Math.max(12, Math.min(cueEditor.x, (containerRef.current?.clientWidth ?? 600) - 240)),
            top: Math.max(12, Math.min(cueEditor.y, (containerRef.current?.clientHeight ?? 400) - 180))
          }}
          onClick={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault()
            const st = useAppStore.getState()
            const finalName = cueEditor.name.trim()
            if (cueEditor.existingId) {
              st.updateCuePoint(cueEditor.existingId, {
                name: finalName,
                type: cueEditor.type
              })
            } else {
              st.addCuePoint({
                name: finalName,
                type: cueEditor.type,
                lon: cueEditor.lon,
                lat: cueEditor.lat,
                distanceM: cueEditor.distanceM
              })
            }
            setCueEditor(null)
          }}
          className="ui-glass island-enter absolute z-30 max-h-[calc(100%-12px)] w-56 space-y-2 overflow-auto p-2.5 text-xs text-ink"
        >
          <div data-move-handle="" className="flex items-center justify-between font-medium">
            <span>{cueEditor.existingId ? '编辑路点提示' : '新增路点提示'}</span>
            <button
              type="button"
              onClick={() => setCueEditor(null)}
              className="ui-icon-btn"
              aria-label="关闭路点提示编辑"
            >
              <X size={14} />
            </button>
          </div>
          <input
            autoFocus
            value={cueEditor.name}
            onChange={(e) => {
              const v = e.target.value
              setCueEditor((prev) => {
                if (!prev) return null
                const inferred = !prev.manualType ? inferCueTypeFromText(v) : null
                return {
                  ...prev,
                  name: v,
                  type: inferred ?? prev.type
                }
              })
            }}
            placeholder="选填备注，留空仅显示分类"
            className="h-7 w-full rounded-md border border-line bg-panel px-2 placeholder:text-muted focus:border-accent focus:outline-none"
          />
          <select
            value={cueEditor.type}
            onChange={(e) =>
              setCueEditor((prev) =>
                prev ? { ...prev, type: e.target.value as CuePoint['type'], manualType: true } : null
              )
            }
            className="h-7 w-full rounded-md border border-line bg-panel px-2 [&>option]:bg-panel"
          >
            {(Object.keys(CUE_TYPE_META) as CuePoint['type'][]).map((t) => (
              <option key={t} value={t}>
                {CUE_TYPE_META[t].label}
              </option>
            ))}
          </select>
          <div className="flex items-center gap-1.5">
            <button
              type="submit"
              className="h-7 flex-1 rounded-md bg-panel font-medium hover:bg-hover"
            >
              保存
            </button>
            {cueEditor.existingId && (
              <button
                type="button"
                onClick={() => {
                  useAppStore.getState().removeCuePoint(cueEditor.existingId!)
                  setCueEditor(null)
                }}
                className="h-7 rounded-md px-2.5 text-muted hover:bg-hover hover:text-ink"
              >
                删除
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  )
}
