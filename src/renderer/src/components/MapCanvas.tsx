/**
 * @file src/renderer/src/components/MapCanvas.tsx
 * @description MapLibre GL 核心地图画布与交互控制器。
 * 职责涵盖：
 * - 底图挂载、内联 Web Worker 初始化、DEM 等高线协议注册与 GCJ-02 实时坐标系对齐
 * - 路书标点、标记拖拽（220ms 防抖与 >60km 橡皮筋降级）、右键路段切分/拉动改道及避让点标定
 * - TerraDraw 手绘折线（Survey）与多边形隐私禁区绘制交互
 * - 足迹正式线（分级透明度）、草线/挂起线、风险段与高程联动高亮渲染
 */
import React, { useEffect, useRef, useState } from 'react'
import * as maplibregl from 'maplibre-gl'
import maplibreWorkerCode from 'maplibre-gl/dist/maplibre-gl-worker.mjs?raw'
import mlcontour from 'maplibre-contour'
import { TerraDraw, TerraDrawLineStringMode, TerraDrawPolygonMode } from 'terra-draw'
import { TerraDrawMapLibreGLAdapter } from 'terra-draw-maplibre-gl-adapter'
import { gcj02ToWgs84Coord, transformGeoJSONForDisplay, wgs84ToGcj02Coord } from '@shared/coords'
import {
  computeDistanceAlongRouteMeters,
  createCirclePolygonFeature,
  fastHaversineMeters
} from '@shared/geo'
import {
  applyHeatmapVisibility,
  buildStyleForBasemap,
  isValidXyzUrl
} from '@shared/map-style'
import {
  CUE_TYPE_META,
  formatCueDisplayText,
  inferCueTypeFromText,
  passesToOpacity,
  SEGMENT_COLORS
} from '@shared/opacity'
import type { BasemapId, Coord, CuePoint, PrivacyZone, RoutingMode } from '@shared/types'
import { useAppStore } from '../store/useAppStore'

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

interface PreviewHitState {
  wpId: string
  lon: number
  lat: number
  prevLocalCoords?: Coord[]
  nextLocalCoords?: Coord[]
}

interface ActiveReshapeState {
  wpId: string
  lastWgs: [number, number]
}

const PREVIEW_MAX_SPAN_M = 60000

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] }

function findClosestIdx(coords: Coord[], pt: [number, number]): number {
  let best = 0
  let bestD = Infinity
  for (let i = 0; i < coords.length; i++) {
    const d = fastHaversineMeters(coords[i][0], coords[i][1], pt[0], pt[1])
    if (d < bestD) {
      bestD = d
      best = i
    }
  }
  return best
}

function findNearestLegIdx(legs: { coordinates: Coord[] }[], lon: number, lat: number): number {
  let bestLeg = 0
  let bestD = Infinity
  for (let li = 0; li < legs.length; li++) {
    const coords = legs[li].coordinates
    for (let i = 0; i < coords.length; i++) {
      const d = fastHaversineMeters(coords[i][0], coords[i][1], lon, lat)
      if (d < bestD) {
        bestD = d
        bestLeg = li
      }
    }
  }
  return bestLeg
}

let workerInitialized = false
let contourTilesUrl: string | undefined
let demTilesUrl: string | undefined

function ensureMapLibreWorker(): void {
  if (workerInitialized) return
  const blob = new Blob([maplibreWorkerCode], { type: 'text/javascript' })
  maplibregl.setWorkerUrl(URL.createObjectURL(blob))
  const demSource = new mlcontour.DemSource({
    url: 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png',
    encoding: 'terrarium',
    maxzoom: 15,
    worker: true,
    cacheSize: 100,
    timeoutMs: 12000
  })
  demSource.setupMaplibre(maplibregl as unknown as Parameters<typeof demSource.setupMaplibre>[0])
  contourTilesUrl = demSource.contourProtocolUrl({
    multiplier: 1,
    thresholds: {
      10: [100, 500],
      11: [50, 200],
      12: [20, 100],
      13: [10, 50],
      14: [10, 50],
      15: [10, 50]
    },
    elevationKey: 'ele',
    levelKey: 'level',
    contourLayer: 'contours'
  })
  demTilesUrl = demSource.sharedDemProtocolUrl
  workerInitialized = true
}

export const MapCanvas: React.FC = () => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<maplibregl.Map | null>(null)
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
  const [isReshapingSegment, setIsReshapingSegment] = useState(false)

  const activeReshapeRef = useRef<ActiveReshapeState | null>(null)
  const previewGenRef = useRef(0)
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastPreviewReqCoordRef = useRef<{ wpId: string; lon: number; lat: number } | null>(null)
  const lastPreviewHitRef = useRef<PreviewHitState | null>(null)

  const suppressMapClick = (ms = 240) => {
    suppressMapClickUntilRef.current = Math.max(suppressMapClickUntilRef.current, Date.now() + ms)
  }

  const clearPreviewLayer = () => {
    const map = mapRef.current
    const src = map?.getSource('planner-preview') as maplibregl.GeoJSONSource | undefined
    if (src) src.setData(EMPTY_FC)
  }

  const renderPreviewLines = (lines: Coord[][]) => {
    const map = mapRef.current
    const previewSrc = map?.getSource('planner-preview') as maplibregl.GeoJSONSource | undefined
    if (!previewSrc || lines.length === 0) return
    const crsLive = useAppStore.getState().getActiveBasemap().crs
    const fc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: lines.map((coords) => ({
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'LineString',
          coordinates: coords.map((c) => [c[0], c[1]])
        }
      }))
    }
    previewSrc.setData(transformGeoJSONForDisplay(fc, crsLive))
  }

  const computeLocalDragSpans = (wpId: string, target: [number, number]) => {
    const st = useAppStore.getState()
    const idx = st.waypoints.findIndex((w) => w.id === wpId)
    if (idx === -1) return null
    const reqLegs: { waypoints: [number, number][]; mode: RoutingMode }[] = []
    const rubberLines: Coord[][] = []
    let hasPrev = false
    let hasNext = false
    let overPreviewLimit = false

    if (idx > 0 && st.waypoints[idx - 1]) {
      hasPrev = true
      const prevLeg = st.legs[idx - 1]
      const anchor: [number, number] =
        prevLeg?.viaCoords && prevLeg.viaCoords.length > 0
          ? prevLeg.viaCoords[prevLeg.viaCoords.length - 1]
          : [st.waypoints[idx - 1].lon, st.waypoints[idx - 1].lat]
      const spanM = fastHaversineMeters(anchor[0], anchor[1], target[0], target[1])
      if (spanM > PREVIEW_MAX_SPAN_M) overPreviewLimit = true
      rubberLines.push([anchor, target])
      reqLegs.push({ waypoints: [anchor, target], mode: prevLeg?.mode ?? st.defaultRoutingMode })
    }

    if (idx < st.waypoints.length - 1 && st.waypoints[idx + 1]) {
      hasNext = true
      const nextLeg = st.legs[idx]
      const anchor: [number, number] =
        nextLeg?.viaCoords && nextLeg.viaCoords.length > 0
          ? nextLeg.viaCoords[0]
          : [st.waypoints[idx + 1].lon, st.waypoints[idx + 1].lat]
      const spanM = fastHaversineMeters(target[0], target[1], anchor[0], anchor[1])
      if (spanM > PREVIEW_MAX_SPAN_M) overPreviewLimit = true
      rubberLines.push([target, anchor])
      reqLegs.push({ waypoints: [target, anchor], mode: nextLeg?.mode ?? st.defaultRoutingMode })
    }

    return { idx, reqLegs, rubberLines, hasPrev, hasNext, overPreviewLimit }
  }

  const scheduleLocalPreview = (wpId: string, target: [number, number]) => {
    const spans = computeLocalDragSpans(wpId, target)
    if (!spans || spans.reqLegs.length === 0) return

    if (spans.overPreviewLimit) {
      stopPreviewRequests()
      lastPreviewHitRef.current = null
      renderPreviewLines(spans.rubberLines)
      return
    }

    const hit = lastPreviewHitRef.current
    if (!hit || hit.wpId !== wpId || fastHaversineMeters(hit.lon, hit.lat, target[0], target[1]) > 25) {
      lastPreviewHitRef.current = null
      renderPreviewLines(spans.rubberLines)
    }

    const lastReq = lastPreviewReqCoordRef.current
    if (
      !previewTimerRef.current &&
      lastReq &&
      lastReq.wpId === wpId &&
      fastHaversineMeters(lastReq.lon, lastReq.lat, target[0], target[1]) < 15
    ) {
      return
    }

    if (previewTimerRef.current) clearTimeout(previewTimerRef.current)
    previewTimerRef.current = setTimeout(() => {
      previewTimerRef.current = null
      const myGen = ++previewGenRef.current
      const liveSpans = computeLocalDragSpans(wpId, target)
      if (!liveSpans || liveSpans.reqLegs.length === 0 || liveSpans.overPreviewLimit) return

      lastPreviewReqCoordRef.current = { wpId, lon: target[0], lat: target[1] }
      const stNow = useAppStore.getState()
      void window.roadplan
        .previewRoute(liveSpans.reqLegs, {
          climbPreference: stNow.climbPreference,
          nogos: stNow.nogoPoints.length > 0 ? stNow.nogoPoints : undefined
        })
        .then((res) => {
          if (myGen !== previewGenRef.current || res.aborted) return
          const prevRaw = liveSpans.hasPrev ? res.coordinatesList[0] : undefined
          const nextRaw = liveSpans.hasNext
            ? res.coordinatesList[liveSpans.hasPrev ? 1 : 0]
            : undefined
          const prevLocalCoords = prevRaw && prevRaw.length >= 2 ? prevRaw : undefined
          const nextLocalCoords = nextRaw && nextRaw.length >= 2 ? nextRaw : undefined

          const displayLines: Coord[][] = []
          if (liveSpans.hasPrev) {
            displayLines.push(prevLocalCoords ?? liveSpans.rubberLines[0])
          }
          if (liveSpans.hasNext) {
            const nextRubberIdx = liveSpans.hasPrev ? 1 : 0
            displayLines.push(nextLocalCoords ?? liveSpans.rubberLines[nextRubberIdx])
          }

          if (prevLocalCoords || nextLocalCoords) {
            lastPreviewHitRef.current = {
              wpId,
              lon: target[0],
              lat: target[1],
              prevLocalCoords,
              nextLocalCoords
            }
          }
          renderPreviewLines(displayLines)
        })
        .catch(() => {
          // ignore transient drag preview errors
        })
    }, 220)
  }

  const buildCommitPrecomputed = (
    wpId: string,
    targetWgs: [number, number]
  ): { prevCoords?: Coord[]; nextCoords?: Coord[] } | undefined => {
    const hit = lastPreviewHitRef.current
    if (
      !hit ||
      hit.wpId !== wpId ||
      fastHaversineMeters(hit.lon, hit.lat, targetWgs[0], targetWgs[1]) >= 15
    ) {
      return undefined
    }
    const st = useAppStore.getState()
    const idx = st.waypoints.findIndex((w) => w.id === wpId)
    if (idx === -1) return undefined

    let prevCoords = hit.prevLocalCoords
    if (prevCoords && prevCoords.length >= 2 && idx > 0) {
      const prevLeg = st.legs[idx - 1]
      if (prevLeg?.viaCoords && prevLeg.viaCoords.length > 0 && prevLeg.coordinates.length >= 2) {
        const lastVia = prevLeg.viaCoords[prevLeg.viaCoords.length - 1]
        const splitIdx = findClosestIdx(prevLeg.coordinates, lastVia)
        const prefix = prevLeg.coordinates.slice(0, splitIdx + 1)
        prevCoords = [...prefix, ...prevCoords.slice(1)]
      }
    }

    let nextCoords = hit.nextLocalCoords
    if (nextCoords && nextCoords.length >= 2 && idx < st.waypoints.length - 1) {
      const nextLeg = st.legs[idx]
      if (nextLeg?.viaCoords && nextLeg.viaCoords.length > 0 && nextLeg.coordinates.length >= 2) {
        const firstVia = nextLeg.viaCoords[0]
        const splitIdx = findClosestIdx(nextLeg.coordinates, firstVia)
        const suffix = nextLeg.coordinates.slice(splitIdx + 1)
        nextCoords = [...nextCoords, ...suffix]
      }
    }

    if (!prevCoords?.length && !nextCoords?.length) return undefined
    return { prevCoords, nextCoords }
  }

  const stopPreviewRequests = (): number => {
    previewGenRef.current += 1
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current)
      previewTimerRef.current = null
    }
    lastPreviewReqCoordRef.current = null
    void window.roadplan.cancelPreviewRoute()
    return previewGenRef.current
  }

  const cancelActiveReshape = (revertInsertedPoint: boolean) => {
    const reshape = activeReshapeRef.current
    if (!reshape) return
    const entry = waypointMarkersRef.current.get(reshape.wpId)
    if (entry) {
      entry.wrapper.style.pointerEvents = ''
    }
    activeReshapeRef.current = null
    setIsReshapingSegment(false)
    stopPreviewRequests()
    lastPreviewHitRef.current = null
    clearPreviewLayer()
    if (mapRef.current) {
      mapRef.current.getCanvas().style.cursor = ''
    }
    if (revertInsertedPoint) {
      useAppStore.getState().undoPlanner()
    }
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
  const isDrawingFreehand = useAppStore((s) => s.isDrawingFreehand)
  const isDrawingPrivacyPolygon = useAppStore((s) => s.isDrawingPrivacyPolygon)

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
      contourTilesUrl,
      demTilesUrl
    })

    const map = new maplibregl.Map({
      container: containerRef.current,
      style,
      center: [116.397, 39.908],
      zoom: 11,
      attributionControl: false
    })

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

    map.on('style.load', () => {
      styleLoadedRef.current = true
      const stNow = useAppStore.getState()
      applyHeatmapVisibility(
        map,
        stNow.showHeatmapOverlay || stNow.basemapId === 'strava-heatmap'
      )
      setStyleEpoch((n) => n + 1)
    })

    // Register interaction handlers immediately so clicks work at t=0 even on slow tile networks
    map.on('contextmenu', (e: maplibregl.MapMouseEvent) => {
      if (activeReshapeRef.current) {
        e.preventDefault()
        cancelActiveReshape(true)
        return
      }
      const st = useAppStore.getState()
      if (st.mode !== 'planner' || st.legs.length === 0) return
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
      const snapped = computeDistanceAlongRouteMeters(st.legs, wgs[0], wgs[1])
      const propLegIdx = hits[0].properties?.legIndex
      const legIndex =
        typeof propLegIdx === 'number' && propLegIdx >= 0 && propLegIdx < st.legs.length
          ? propLegIdx
          : findNearestLegIdx(st.legs, snapped.snappedLon, snapped.snappedLat)
      setRouteMenu({
        x: e.point.x,
        y: e.point.y,
        legIndex,
        lon: snapped.snappedLon,
        lat: snapped.snappedLat,
        distanceM: snapped.distanceM
      })
    })

    map.on('mousemove', (e: maplibregl.MapMouseEvent) => {
      const reshape = activeReshapeRef.current
      if (reshape) {
        const st = useAppStore.getState()
        const crsNow = st.getActiveBasemap().crs
        const raw: [number, number] = [e.lngLat.lng, e.lngLat.lat]
        const wgsPos = crsNow === 'GCJ02' ? gcj02ToWgs84Coord(raw) : raw
        reshape.lastWgs = [wgsPos[0], wgsPos[1]]
        const entry = waypointMarkersRef.current.get(reshape.wpId)
        if (entry) {
          entry.marker.setLngLat([e.lngLat.lng, e.lngLat.lat])
        }
        map.getCanvas().style.cursor = 'grabbing'
        scheduleLocalPreview(reshape.wpId, [wgsPos[0], wgsPos[1]])
        return
      }
      if (!styleLoadedRef.current) return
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
        map.getCanvas().style.cursor = 'crosshair'
      } else {
        map.getCanvas().style.cursor = ''
      }
    })

    map.on('click', (e: maplibregl.MapMouseEvent) => {
      setCueEditor(null)
      setRouteMenu(null)

      const reshape = activeReshapeRef.current
      if (reshape) {
        const st = useAppStore.getState()
        const crsNow = st.getActiveBasemap().crs
        const rawClick: [number, number] = [e.lngLat.lng, e.lngLat.lat]
        const wgsClick = crsNow === 'GCJ02' ? gcj02ToWgs84Coord(rawClick) : rawClick
        const entry = waypointMarkersRef.current.get(reshape.wpId)
        if (entry) entry.wrapper.style.pointerEvents = ''
        activeReshapeRef.current = null
        setIsReshapingSegment(false)
        map.getCanvas().style.cursor = ''
        suppressMapClick(260)

        stopPreviewRequests()
        const precomputed = buildCommitPrecomputed(reshape.wpId, [wgsClick[0], wgsClick[1]])
        lastPreviewHitRef.current = null
        clearPreviewLayer()

        const curIdx = st.waypoints.findIndex((w) => w.id === reshape.wpId)
        if (curIdx === -1) {
          return
        }
        void st.moveWaypoint(curIdx, wgsClick[0], wgsClick[1], precomputed)
        return
      }

      if (Date.now() < suppressMapClickUntilRef.current) return
      const st = useAppStore.getState()
      if (st.isDrawingFreehand || st.isDrawingPrivacyPolygon) return

      const crsNow = st.getActiveBasemap().crs
      const rawClick: [number, number] = [e.lngLat.lng, e.lngLat.lat]
      const wgsClick = crsNow === 'GCJ02' ? gcj02ToWgs84Coord(rawClick) : rawClick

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

      const routeHitLayers = [
        'planner-route-line',
        'planner-route-pending-line',
        'planner-route-fallback-line'
      ].filter((id) =>
        Boolean(map.getLayer(id))
      )
      if (routeHitLayers.length > 0) {
        const box: [maplibregl.PointLike, maplibregl.PointLike] = [
          [e.point.x - 5, e.point.y - 5],
          [e.point.x + 5, e.point.y + 5]
        ]
        const legHits = map.queryRenderedFeatures(box, { layers: routeHitLayers })
        if (legHits.length > 0 && typeof legHits[0].properties?.legIndex === 'number') {
          void st.insertWaypointAtLeg(legHits[0].properties.legIndex, wgsClick[0], wgsClick[1])
          return
        }
      }

      void st.addWaypoint(wgsClick[0], wgsClick[1])
    })

    mapRef.current = map
    return () => {
      styleLoadedRef.current = false
      appliedBasemapRef.current = null
      if (previewTimerRef.current) clearTimeout(previewTimerRef.current)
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
      appliedBasemapRef.current = basemapId
      styleLoadedRef.current = false
      const st = useAppStore.getState()
      map.setStyle(
        buildStyleForBasemap({
          initialBasemapId: basemapId,
          customTileUrl: st.customTileUrl,
          heatmapTileUrl: st.heatmapTileUrl,
          showHeatmapOverlay: st.showHeatmapOverlay,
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

  // Toggle heatmap overlay layers immediately without resetting style
  useEffect(() => {
    const map = mapRef.current
    if (!map || !styleLoadedRef.current) return
    applyHeatmapVisibility(map, showHeatmapOverlay || basemapId === 'strava-heatmap')
  }, [showHeatmapOverlay, basemapId, styleEpoch])

  // Debounced update for custom XYZ raster basemap URL
  useEffect(() => {
    const map = mapRef.current
    if (!map || !styleLoadedRef.current || basemapId !== 'custom') return
    if (!isValidXyzUrl(customTileUrl)) return

    const timer = setTimeout(() => {
      const src = map.getSource('custom-raster-src') as maplibregl.RasterTileSource | undefined
      if (src && typeof src.setTiles === 'function') {
        src.setTiles([customTileUrl.trim()])
      }
    }, 500)
    return () => clearTimeout(timer)
  }, [basemapId, customTileUrl, styleEpoch])

  // Optional user-configured custom cyclist heatmap tile overlay
  useEffect(() => {
    const map = mapRef.current
    if (!map || !styleLoadedRef.current) return
    const valid = isValidXyzUrl(heatmapTileUrl)
    const shouldShow = showHeatmapOverlay || basemapId === 'strava-heatmap'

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
        st.pushToast('已添加手绘折线段', 'success')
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

    const shouldRender = showHeatmapOverlay || basemapId === 'strava-heatmap'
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

    const modeColorMap: Record<RoutingMode, string> = {
      'cycle-frontage': '#10B981',
      'cycle-main': '#F97316',
      ferry: '#0891B2',
      freehand: '#EC4899'
    }
    const routeFc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: legs
        .filter((l) => l.coordinates.length >= 2)
        .map((l, idx) => ({
          type: 'Feature',
          properties: {
            legIndex: idx,
            mode: l.mode,
            color: modeColorMap[l.mode],
            isDirectFallback: Boolean(l.isDirectFallback),
            isPending: Boolean(l.isPending)
          },
          geometry: {
            type: 'LineString',
            coordinates: l.coordinates.map((c) => [c[0], c[1]])
          }
        }))
    }
    src.setData(transformGeoJSONForDisplay(routeFc, activeCrs))

    const riskSrc = map.getSource('planner-risks') as maplibregl.GeoJSONSource | undefined
    if (riskSrc) {
      const riskFeatures: GeoJSON.Feature[] = []
      legs.forEach((l, legIdx) => {
        for (const r of l.risks ?? []) {
          if (r.coordinates.length < 2) continue
          riskFeatures.push({
            type: 'Feature',
            properties: {
              legIndex: legIdx,
              kind: r.kind,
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
  }, [legs, activeCrs, styleEpoch])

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
        'w-5 h-5 rounded-full bg-rose-600 text-white text-[10px] font-bold flex items-center justify-center shadow-md border border-white cursor-pointer hover:bg-rose-500'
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

  // Cancel segment reshape on Escape key
  useEffect(() => {
    if (!isReshapingSegment) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        cancelActiveReshape(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isReshapingSegment])

  // Persistent in-place Waypoint Marker reconciliation (eliminates DOM destroy/rebuild freeze on drags)
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const mapMarkers = waypointMarkersRef.current

    if (mode !== 'planner') {
      if (activeReshapeRef.current) cancelActiveReshape(false)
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
      const displayCoord = crs === 'GCJ02' ? wgs84ToGcj02Coord([wp.lon, wp.lat]) : [wp.lon, wp.lat]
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
          const curWp = st.waypoints.find((w) => w.id === wp.id)
          if (!curWp) return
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
            const distM = computeDistanceAlongRouteMeters(st.legs, curWp.lon, curWp.lat).distanceM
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

        marker.on('dragstart', () => {
          if (activeReshapeRef.current) cancelActiveReshape(false)
          if (activeBlurHandler) {
            window.removeEventListener('blur', activeBlurHandler)
            activeBlurHandler = null
          }
          newEntry.isDragging = true
          stopPreviewRequests()
          lastPreviewHitRef.current = null
          clearPreviewLayer()
          suppressMapClick(5000)

          activeBlurHandler = () => {
            activeBlurHandler = null
            if (!newEntry.isDragging) return
            newEntry.isDragging = false
            stopPreviewRequests()
            lastPreviewHitRef.current = null
            clearPreviewLayer()
            const cur = useAppStore.getState().waypoints.find((w) => w.id === wp.id)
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
          scheduleLocalPreview(wp.id, [dragWgs[0], dragWgs[1]])
        })

        marker.on('dragend', () => {
          if (activeBlurHandler) {
            window.removeEventListener('blur', activeBlurHandler)
            activeBlurHandler = null
          }
          newEntry.isDragging = false
          suppressMapClick(280)
          stopPreviewRequests()

          const ll = marker.getLngLat()
          const st = useAppStore.getState()
          const wgs =
            st.getActiveBasemap().crs === 'GCJ02'
              ? gcj02ToWgs84Coord([ll.lng, ll.lat])
              : [ll.lng, ll.lat]
          const precomputed = buildCommitPrecomputed(wp.id, [wgs[0], wgs[1]])
          lastPreviewHitRef.current = null
          clearPreviewLayer()

          const liveIdx = st.waypoints.findIndex((w) => w.id === wp.id)
          if (liveIdx === -1) return
          void st.moveWaypoint(liveIdx, wgs[0], wgs[1], precomputed)
        })
      }

      entry.wrapper.setAttribute('data-waypoint-index', String(idx))
      entry.wrapper.style.pointerEvents =
        activeReshapeRef.current?.wpId === wp.id ? 'none' : ''
      entry.badge.style.backgroundColor =
        idx === 0 ? '#10b981' : idx === waypoints.length - 1 ? '#ef4444' : '#3b82f6'
      entry.badge.textContent = idx === 0 ? '起' : idx === waypoints.length - 1 ? '终' : String(idx)

      if (!entry.isDragging && activeReshapeRef.current?.wpId !== wp.id) {
        entry.marker.setLngLat([displayCoord[0], displayCoord[1]])
      }
    })
  }, [waypoints, mode, activeCrs, styleEpoch, isReshapingSegment])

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
      const meta = CUE_TYPE_META[cp.type] ?? CUE_TYPE_META.generic
      const wrapper = document.createElement('div')
      wrapper.setAttribute('data-cue-id', cp.id)
      const badge = document.createElement('div')
      badge.className =
        'px-1.5 py-0.5 rounded text-white text-[10px] font-semibold shadow-md border border-white cursor-pointer'
      badge.style.backgroundColor = meta.color
      badge.textContent = formatCueDisplayText(cp)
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

      const marker = new maplibregl.Marker({ element: wrapper, anchor: 'bottom' })
        .setLngLat([displayCoord[0], displayCoord[1]])
        .addTo(map)
      cueMarkersRef.current.push(marker)
    })
  }, [cuePoints, mode, activeCrs, styleEpoch])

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
      wrapper.style.zIndex = isSelected ? '20' : '10'

      const badge = document.createElement('div')
      badge.className = `rounded-full flex items-center justify-center font-bold shadow-lg border-2 border-white cursor-pointer transition-transform ${
        isSelected
          ? 'w-7 h-7 text-xs bg-amber-500 text-slate-950 scale-110'
          : 'w-6 h-6 text-[11px] bg-sky-600 text-white hover:scale-110'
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
      dot.className = 'w-3.5 h-3.5 rounded-full bg-yellow-400 border-2 border-slate-900 shadow-lg pointer-events-none'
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

    const color =
      focusedRisk.kind === 'contraflow'
        ? '#ef4444'
        : focusedRisk.kind === 'steep'
          ? '#d946ef'
          : '#f59e0b'

    if (riskFocusMarkerRef.current) {
      riskFocusMarkerRef.current.remove()
      riskFocusMarkerRef.current = null
    }

    const wrapper = document.createElement('div')
    wrapper.setAttribute('data-testid', 'risk-focus-marker')
    wrapper.className = 'flex flex-col items-center pointer-events-auto cursor-pointer'
    const tag = document.createElement('div')
    tag.className =
      'mb-1 px-1.5 py-0.5 rounded text-[10px] font-semibold text-white shadow-lg border border-white/80 whitespace-nowrap'
    tag.style.backgroundColor = color
    tag.textContent = focusedRisk.label
    const ring = document.createElement('div')
    ring.className = 'w-5 h-5 rounded-full border-2 border-white shadow-lg flex items-center justify-center animate-pulse'
    ring.style.backgroundColor = color
    const core = document.createElement('div')
    core.className = 'w-2 h-2 rounded-full bg-white'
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

  // Expose map bounds helper via window for inspecting road candidates
  useEffect(() => {
    ;(window as unknown as { __roadplanMap?: maplibregl.Map }).__roadplanMap = mapRef.current ?? undefined
  })

  return (
    <div ref={containerRef} className="w-full h-full relative">
      {isReshapingSegment && (
        <div
          data-testid="reshape-banner"
          onClick={(e) => e.stopPropagation()}
          className="absolute top-3 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 px-3 py-1.5 rounded-full bg-[#262729]/95 border border-sky-500/70 shadow-xl text-xs text-sky-200"
        >
          <span>移动路段中：移动鼠标预览路线，左键点击确认落点，按 Esc 取消</span>
          <button
            type="button"
            onClick={() => cancelActiveReshape(true)}
            className="px-2 py-0.5 rounded bg-neutral-700 hover:bg-neutral-600 text-neutral-200 text-[11px]"
          >
            取消
          </button>
        </div>
      )}

      {routeMenu && (
        <div
          data-testid="route-context-menu"
          style={{
            left: Math.max(12, Math.min(routeMenu.x, (containerRef.current?.clientWidth ?? 600) - 210)),
            top: Math.max(12, Math.min(routeMenu.y, (containerRef.current?.clientHeight ?? 400) - 200))
          }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          className="absolute z-30 w-48 py-1 rounded-lg bg-[#262729]/95 backdrop-blur border border-neutral-700 shadow-2xl text-xs text-neutral-200 overflow-hidden"
        >
          <div className="px-3 py-1 text-[10px] text-neutral-400 border-b border-neutral-700/80 flex items-center justify-between">
            <span>分段 {routeMenu.legIndex + 1} · {(routeMenu.distanceM / 1000).toFixed(1)} km</span>
            <button
              type="button"
              onClick={() => setRouteMenu(null)}
              className="text-slate-500 hover:text-white"
            >
              ✕
            </button>
          </div>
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
            className="w-full text-left px-3 py-2 hover:bg-emerald-600/20 hover:text-emerald-300 flex items-center justify-between transition"
          >
            <span>在此增加途经点</span>
            <span className="text-[10px] text-slate-500">切分分段</span>
          </button>
          <button
            type="button"
            data-action="reshape-leg"
            onClick={async () => {
              const target = routeMenu
              setRouteMenu(null)
              const inserted = await useAppStore
                .getState()
                .insertWaypointAtLeg(target.legIndex, target.lon, target.lat)
              if (!inserted) return
              stopPreviewRequests()
              lastPreviewHitRef.current = null
              activeReshapeRef.current = {
                wpId: inserted.waypointId,
                lastWgs: [target.lon, target.lat]
              }
              setIsReshapingSegment(true)
              if (mapRef.current) {
                mapRef.current.getCanvas().style.cursor = 'grabbing'
              }
            }}
            className="w-full text-left px-3 py-2 hover:bg-sky-600/20 hover:text-sky-300 flex items-center justify-between transition"
          >
            <span>移动/改道该路段</span>
            <span className="text-[10px] text-slate-500">拖拉改线</span>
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
            className="w-full text-left px-3 py-2 hover:bg-rose-600/20 hover:text-rose-300 border-t border-slate-800 flex items-center justify-between transition"
          >
            <span>标记此处禁行绕开</span>
            <span className="text-[10px] text-rose-400/80">自动绕行</span>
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
            className="w-full text-left px-3 py-2 hover:bg-amber-600/20 hover:text-amber-300 border-t border-slate-800 flex items-center justify-between transition"
          >
            <span>添加路点提示</span>
            <span className="text-[10px] text-slate-500">码表标注</span>
          </button>
        </div>
      )}

      {cueEditor && (
        <form
          style={{
            left: Math.max(12, Math.min(cueEditor.x, (containerRef.current?.clientWidth ?? 600) - 240)),
            top: Math.max(12, Math.min(cueEditor.y, (containerRef.current?.clientHeight ?? 400) - 180))
          }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setCueEditor(null)
          }}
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
          className="absolute z-30 w-56 p-2.5 rounded-lg bg-[#262729]/95 backdrop-blur border border-neutral-700 shadow-2xl text-xs space-y-2"
        >
          <div className="flex items-center justify-between font-semibold text-neutral-200">
            <span className="flex items-center gap-1.5">
              <span
                className="w-2.5 h-2.5 rounded-full inline-block"
                style={{ backgroundColor: (CUE_TYPE_META[cueEditor.type] ?? CUE_TYPE_META.generic).color }}
              />
              {cueEditor.existingId ? '编辑路点提示' : '新增路点提示'}
            </span>
            <button
              type="button"
              onClick={() => setCueEditor(null)}
              className="text-neutral-400 hover:text-white text-[11px]"
            >
              ✕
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
            placeholder="选填备注（留空仅显示分类标签）..."
            className="w-full bg-neutral-900 border border-neutral-700 rounded px-2 py-1 text-xs text-neutral-100 focus:outline-none focus:border-sky-500"
          />
          <select
            value={cueEditor.type}
            onChange={(e) =>
              setCueEditor((prev) =>
                prev ? { ...prev, type: e.target.value as CuePoint['type'], manualType: true } : null
              )
            }
            className="w-full bg-neutral-900 border border-neutral-700 rounded px-2 py-1 text-xs text-neutral-200"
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
              className="flex-1 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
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
                className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white font-medium"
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
