import type { LayerSpecification, Map as MapLibreMap, MapSourceDataEvent } from 'maplibre-gl'
import { canResolvePlace } from '@shared/geo'
import type { BasemapId, PrivacyZone, RouteLeg, RouteWaypoint } from '@shared/types'

interface Camera {
  basemap: BasemapId
  center: [number, number]
  terrain: boolean
  zoom: number
  pitch: number
  bearing: number
}

const keyFor = (path: string) => 'meridian_map_view_v1:' + path

export function saveCamera(path: string, view?: Camera) {
  try {
    if (view) localStorage.setItem(keyFor(path), JSON.stringify(view))
    else localStorage.removeItem(keyFor(path))
  } catch { /* Ephemeral view when local storage is disabled. */ }
}

export function savedCamera(path: string): Camera | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(keyFor(path)) ?? 'null')
    if (!value || !['osm', 'cyclosm', 'strava-heatmap', 'esri-sat'].includes(value.basemap) ||
        !Array.isArray(value.center) || value.center.length !== 2 || typeof value.terrain !== 'boolean' ||
        ![...value.center, value.zoom, value.pitch, value.bearing].every(Number.isFinite) ||
        Math.abs(value.center[0]) > 180 || Math.abs(value.center[1]) > 85.052 || Math.abs(value.bearing) > 180 ||
        value.pitch < 0 || value.pitch > 60 || value.zoom < 0 || value.zoom > 24) return
    return value
  } catch { return }
}

export function terrainRestriction(
  basemap: BasemapId, offline: boolean, zones: PrivacyZone[] | undefined, center: [number, number],
  stops: RouteWaypoint[], legs: RouteLeg[]
): string | undefined {
  if (basemap === 'amap-road' || basemap === 'custom') return '请切换到 OSM、CyclOSM、热力图或卫星图后查看 3D 地形'
  if (offline) return '当前离线，已保留二维地图'
  if (!zones || !canResolvePlace(center, zones) || (zones.length && (
    stops.some(p => !canResolvePlace([p.lon, p.lat], zones)) ||
    legs.some(leg => leg.viaCoords?.some(point => !canResolvePlace(point, zones)))
  ))) return '当前视野或路线受隐私保护，已保留二维地图'
}

// The contour worker also requests the eight neighbouring DEM tiles.
export function terrainTileAllowed(url: string, zones: PrivacyZone[] | undefined, neighbours: boolean) {
  if (!zones) return false
  if (!zones.length) return true
  const match = /^[^:]+:\/\/(\d+)\/(\d+)\/(\d+)(?:\?|$)/.exec(url)
  if (!match) return false
  const size = 2 ** Number(match[1]), x = Number(match[2]), y = Number(match[3])
  const margin = neighbours ? 1 : 0
  const longitude = (u: number) => u * 360 / size - 180
  const latitude = (v: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * v / size))) * 180 / Math.PI
  const west = longitude(x - margin), east = longitude(x + 1 + margin)
  const north = latitude(y - margin), south = latitude(y + 1 + margin)
  return zones.every(zone => {
    if (zone?.enabled === false) return true
    if (!canResolvePlace([longitude(x + .5), latitude(y + .5)], [zone])) return false
    let left = 180, right = -180, top = -90, bottom = 90
    for (const [lon, lat] of zone.coordinates) {
      left = Math.min(lon, left)
      right = Math.max(lon, right)
      top = Math.max(lat, top)
      bottom = Math.min(lat, bottom)
    }
    if (zone.shapeType === 'circle') {
      const radius = zone.radiusM / 110000
      top += radius
      bottom -= radius
      const phi = Math.max(Math.abs(top), Math.abs(bottom))
      const dx = phi >= 90 ? 360 : radius / Math.cos(phi * Math.PI / 180)
      left -= dx
      right += dx
    }
    return top < south || bottom > north || [-360, 0, 360].every(offset => left + offset > east || right + offset < west)
  })
}

interface TerrainOptions {
  dem: string
  contours: string
  showContours: boolean
  basemap: BasemapId
  onFailure: (reason: string) => void
  onReady?: () => void
  onStatus?: (message: string) => void
  restorePitch?: number
}

export function mountTerrain(map: MapLibreMap, options: TerrainOptions) {
  const dem = { type: 'raster-dem', encoding: 'terrarium', tileSize: 256, maxzoom: 15 } as const
  const satellite = options.basemap === 'esri-sat'
  const before = map.getStyle().layers.find(layer =>
    ('source-layer' in layer && ['water', 'waterway', 'transportation'].includes(layer['source-layer'] ?? '')) ||
    layer.id === 'cyclist-heatmap-glow' || layer.id === 'privacy-zones-fill'
  )?.id
  const overridden = ['terrain-hillshade', 'contour-lines', 'contour-labels']
    .filter(id => map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== 'none')
  const layers: LayerSpecification[] = [
    ...(!satellite ? [{
      id: 'terrain-tint', type: 'color-relief', source: 'terrain-shade',
      paint: {
        'color-relief-opacity': .56,
        'color-relief-color': ['interpolate', ['linear'], ['elevation'], 0, '#b7c797', 310, '#a3bf8e',
          620, '#8aaa8b', 870, '#a6b592', 1080, '#c4bc98', 1250, '#c7b28b', 1500, '#ded9c6']
      }
    } as LayerSpecification] : []),
    {
      id: 'terrain-relief', type: 'hillshade', source: 'terrain-shade',
      paint: {
        'hillshade-exaggeration': satellite ? .25 : .62, 'hillshade-illumination-anchor': 'map',
        'hillshade-illumination-direction': 45, 'hillshade-illumination-altitude': 35,
        'hillshade-highlight-color': '#fffae6', 'hillshade-shadow-color': '#425558', 'hillshade-accent-color': '#75816d'
      }
    },
    {
      id: 'terrain-isolines', type: 'line', source: 'terrain-contours', 'source-layer': 'contours',
      minzoom: 10, layout: { visibility: options.showContours ? 'visible' : 'none', 'line-join': 'round' },
      paint: {
        'line-color': satellite ? '#fff1c5' : ['case', ['>', ['get', 'level'], 0], '#5d4024', '#755731'],
        'line-width': ['case', ['>', ['get', 'level'], 0], 1.48, .96],
        'line-opacity': ['case', ['>', ['get', 'level'], 0], .78, .53]
      }
    },
    {
      id: 'terrain-elevations', type: 'symbol', source: 'terrain-contours', 'source-layer': 'contours',
      minzoom: 11, filter: ['>', ['get', 'level'], 0],
      layout: {
        visibility: options.showContours ? 'visible' : 'none', 'symbol-placement': 'line', 'symbol-spacing': 420,
        'text-rotation-alignment': 'map', 'text-pitch-alignment': 'viewport', 'text-size': 12,
        'text-field': ['concat', ['to-string', ['get', 'ele']], ' m'], 'text-font': ['Noto Sans Regular'],
        'text-max-angle': 30, 'text-padding': 20
      },
      paint: { 'text-color': '#573916', 'text-halo-color': '#fff9ea', 'text-halo-width': 1.6 }
    }
  ]
  let removed = false
  let initialTimeout: ReturnType<typeof setTimeout> | undefined
  let enabled = options.showContours, ready = false, reported = false, failed = false
  const resetStatus = () => {
    reported = false
    failed = false
    options.onStatus?.(!ready ? '载入地形' : !enabled ? '地形已加载，等高线已关' :
      map.getZoom() < 10 ? '放大地图可查看等高线' : '已显示地形，等高线载入中')
  }
  const onError = (event: object) => {
    if ('sourceId' in event && event.sourceId === 'terrain-contours' && enabled) {
      failed = true
      options.onStatus?.('部分等高线未载入，可关闭后重试')
    }
  }
  const onIdle = () => {
    if (removed || !enabled || !ready || reported || failed || map.getZoom() < 10 ||
        !map.getLayer('terrain-isolines') || !map.isSourceLoaded('terrain-contours')) return
    reported = true
    const visible = map.queryRenderedFeatures({ layers: ['terrain-isolines'] }).length > 0
    options.onStatus?.(visible ? '地形与等高线已显示' : '当前视野无可显示的连续等高线')
  }
  const onData = (event: MapSourceDataEvent) => {
    if (event.sourceId === 'terrain-mesh' && event.tile?.dem) {
      clearTimeout(initialTimeout)
      map.off('sourcedata', onData)
      ready = true
      if (!failed) resetStatus()
      options.onReady?.()
    }
  }
  const destroy = () => {
    if (removed) return
    removed = true
    if (options.onStatus) {
      map.off('moveend', resetStatus)
      map.off('idle', onIdle)
      map.off('error', onError)
    }
    clearTimeout(initialTimeout)
    map.off('sourcedata', onData)
    if (map.getTerrain()?.source === 'terrain-mesh') map.setTerrain(null)
    for (const { id } of layers) if (map.getLayer(id)) map.removeLayer(id)
    for (const id of ['terrain-contours', 'terrain-shade', 'terrain-mesh']) {
      if (map.getSource(id)) map.removeSource(id)
    }
    for (const id of overridden) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'visible')
  }
  try {
    for (const id of overridden) map.setLayoutProperty(id, 'visibility', 'none')
    map.addSource('terrain-mesh', { ...dem, tiles: [options.dem], attribution: '© Mapzen Terrain Tiles · USGS' })
    map.addSource('terrain-shade', { ...dem, tiles: [options.dem + '?shade'] })
    map.addSource('terrain-contours', { type: 'vector', tiles: [options.contours], minzoom: 10, maxzoom: 15 })
    for (const layer of layers) map.addLayer(layer, before)
    map.on('sourcedata', onData)
    if (options.onStatus) {
      map.on('moveend', resetStatus)
      map.on('idle', onIdle)
      map.on('error', onError)
    }
    initialTimeout = setTimeout(() => options.onFailure('地形数据暂不可用，已回到二维地图'), 14000)
    map.setTerrain({ source: 'terrain-mesh', exaggeration: 1 })
    if (options.restorePitch == null) map.easeTo({ pitch: 41, duration: 350 })
    else map.setPitch(options.restorePitch)
  } catch (error) {
    destroy()
    throw error
  }
  return {
    destroy,
    setContours(value: boolean) {
      if (removed || enabled === value) return
      enabled = value
      resetStatus()
      for (const id of ['terrain-isolines', 'terrain-elevations']) {
        map.setLayoutProperty(id, 'visibility', value ? 'visible' : 'none')
      }
    }
  }
}
