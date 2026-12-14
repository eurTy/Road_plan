/**
 * @file src/shared/map-style.ts
 * @description MapLibre GL 多底图样式组装与中英地名规则引擎。
 * 支持 6 种底图（OpenFreeMap Liberty/Bright/Positron、Esri 卫星混合、高德路网、自定义 XYZ），
 * 负责注入 `maplibre-contour` DEM 等高线与山体阴影图层，并重写符号图层保证：
 * 境内优先中文，境外显示中文或英文/拉丁名（屏蔽非拉丁当地小语种）。
 */
import type * as maplibregl from 'maplibre-gl'
import { LAYER_COLORS } from './opacity'
import brightRaw from './styles/bright.json'
import libertyRaw from './styles/liberty.json'
import positronRaw from './styles/positron.json'
import type { BasemapId } from './types'

/**
 * Geographic polygon covering Mainland China, Hainan, Hong Kong, Macao, and Taiwan.
 * Used both in MapLibre GL's `['within', ...]` expression and JS tests to ensure:
 * - Inside China: prefer Chinese (`name:zh-Hans` -> `name:zh` -> `name`)
 * - Outside China: prefer Chinese or English/Latin (`name:zh-Hans` -> `name:zh` -> `name:en` -> `name:latin` -> `name:ja-Latn`),
 *   NEVER raw local non-Latin scripts (Cyrillic, Hangul, Kana, Thai, Arabic, etc.).
 */
export const CHINA_LABEL_POLYGON: GeoJSON.MultiPolygon = {
  type: 'MultiPolygon',
  coordinates: [
    [
      [
        [124.15, 39.75],
        [121.6, 38.75],
        [119.5, 39.8],
        [117.85, 39.0],
        [118.9, 38.0],
        [122.75, 37.4],
        [120.5, 35.0],
        [122.8, 31.3],
        [122.4, 29.8],
        [118.4, 24.4],
        [114.6, 22.15],
        [110.6, 20.15],
        [111.15, 19.95],
        [109.5, 18.1],
        [108.6, 18.8],
        [108.05, 21.55],
        [105.4, 22.9],
        [103.95, 22.48],
        [101.8, 21.12],
        [100.15, 21.45],
        [97.55, 23.95],
        [98.7, 28.2],
        [96.95, 28.2],
        [92.5, 27.75],
        [88.9, 27.3],
        [88.1, 27.85],
        [85.0, 28.3],
        [81.0, 30.2],
        [78.5, 32.5],
        [75.0, 36.8],
        [73.45, 39.4],
        [75.5, 40.5],
        [78.2, 41.9],
        [80.25, 42.3],
        [80.4, 44.3],
        [82.9, 45.2],
        [85.7, 47.0],
        [86.8, 49.15],
        [87.8, 49.15],
        [90.5, 47.7],
        [91.0, 45.1],
        [96.4, 42.75],
        [105.2, 41.55],
        [111.9, 45.0],
        [118.4, 46.8],
        [115.4, 49.85],
        [117.4, 49.65],
        [121.4, 53.56],
        [124.2, 53.4],
        [127.6, 50.25],
        [134.8, 48.42],
        [134.25, 47.5],
        [133.1, 45.1],
        [131.15, 44.8],
        [130.65, 42.45],
        [128.1, 41.4],
        [126.2, 41.4],
        [124.55, 40.28],
        [124.48, 40.08],
        [124.15, 39.75]
      ]
    ],
    [
      [
        [119.9, 21.8],
        [122.15, 21.8],
        [122.15, 25.45],
        [119.9, 25.45],
        [119.9, 21.8]
      ]
    ]
  ]
}

function pointInRing(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0]
    const yi = ring[i][1]
    const xj = ring[j][0]
    const yj = ring[j][1]
    const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-18) + xi
    if (intersect) inside = !inside
  }
  return inside
}

/**
 * Pure JS ray-casting equivalent of MapLibre's `['within', CHINA_LABEL_POLYGON]`.
 */
export function isPointInChinaLabelZone(lon: number, lat: number): boolean {
  for (const poly of CHINA_LABEL_POLYGON.coordinates) {
    if (poly[0] && pointInRing(lon, lat, poly[0])) {
      return true
    }
  }
  return false
}

/**
 * Pure JS resolver matching our MapLibre GL `LOCALIZED_NAME_EXPR` policy:
 * - Inside China: Simplified Chinese (`name:zh-Hans` / `name:zh` / `name`)
 * - Outside China: Chinese or English/Latin (`name:zh-Hans` / `name:zh` / `name:en` / `name:latin` / `name:ja-Latn`),
 *   deliberately ignoring legacy `name_en` (which in Planetiler tiles sometimes falls back to raw Cyrillic/Kana)
 *   and raw local `name` so foreign local scripts never appear.
 */
export function resolveLocalizedFeatureName(props: Record<string, unknown>, inChina: boolean): string {
  const getStr = (k: string): string => (typeof props[k] === 'string' ? (props[k] as string).trim() : '')
  if (inChina) {
    return getStr('name:zh-Hans') || getStr('name:zh') || getStr('name')
  }
  return (
    getStr('name:zh-Hans') ||
    getStr('name:zh') ||
    getStr('name:en') ||
    getStr('name:latin') ||
    getStr('name:ja-Latn')
  )
}

export const LOCALIZED_NAME_EXPR: maplibregl.ExpressionSpecification = [
  'case',
  ['within', CHINA_LABEL_POLYGON],
  ['coalesce', ['get', 'name:zh-Hans'], ['get', 'name:zh'], ['get', 'name'], ''],
  ['coalesce', ['get', 'name:zh-Hans'], ['get', 'name:zh'], ['get', 'name:en'], ['get', 'name:latin'], ['get', 'name:ja-Latn'], '']
]

const EMPTY_FC: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] }

export interface UnifiedStyleOptions {
  initialBasemapId: BasemapId
  customTileUrl: string
  heatmapTileUrl: string
  showHeatmapOverlay: boolean
  showContours?: boolean
  contourTilesUrl?: string
  demTilesUrl?: string
}

export function isValidXyzUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!['{z}', '{x}', '{y}'].every((token) => trimmed.includes(token))) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export function customXyzSource(url: string): maplibregl.RasterSourceSpecification {
  const osm = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'
  const tile = isValidXyzUrl(url) ? url.trim() : osm
  return {
    type: 'raster',
    tiles: [tile],
    tileSize: 256,
    maxzoom: 19,
    attribution: tile === osm ? '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' : undefined
  }
}

function buildWorkbenchSources(): Record<string, maplibregl.SourceSpecification> {
  return {
    'cyclist-heatmap-routes': { type: 'geojson', data: EMPTY_FC },
    'privacy-zones': { type: 'geojson', data: EMPTY_FC },
    'raw-tracks': { type: 'geojson', data: EMPTY_FC },
    'raw-pauses': { type: 'geojson', data: EMPTY_FC },
    'official-footprints': { type: 'geojson', data: EMPTY_FC },
    'hold-segments': { type: 'geojson', data: EMPTY_FC },
    'draft-segments': { type: 'geojson', data: EMPTY_FC },
    'road-candidates': { type: 'geojson', data: EMPTY_FC },
    'planner-nogos': { type: 'geojson', data: EMPTY_FC },
    'planner-route': { type: 'geojson', data: EMPTY_FC, promoteId: 'legIndex' },
    'planner-route-review': { type: 'geojson', data: EMPTY_FC },
    'planner-risks': { type: 'geojson', data: EMPTY_FC, promoteId: 'legIndex' },
    'planner-preview-retained': { type: 'geojson', data: EMPTY_FC },
    'planner-preview': { type: 'geojson', data: EMPTY_FC }
  }
}

function buildTerrainSources(
  contourTilesUrl?: string,
  demTilesUrl?: string
): Record<string, maplibregl.SourceSpecification> {
  const sources: Record<string, maplibregl.SourceSpecification> = {}
  if (demTilesUrl) {
    sources['terrain-dem'] = {
      type: 'raster-dem',
      tiles: [demTilesUrl + '?shade'],
      encoding: 'terrarium',
      tileSize: 256,
      maxzoom: 15
    }
  }
  if (contourTilesUrl) {
    sources['contour-source'] = {
      type: 'vector',
      tiles: [contourTilesUrl],
      minzoom: 10,
      maxzoom: 15
    }
  }
  return sources
}

function buildTerrainGroundLayers(hasDem: boolean, hasContours: boolean, showContours = true): maplibregl.LayerSpecification[] {
  const layers: maplibregl.LayerSpecification[] = []

  if (hasDem) {
    layers.push({
      id: 'terrain-hillshade',
      type: 'hillshade',
      source: 'terrain-dem',
      minzoom: 6,
      paint: {
        'hillshade-exaggeration': 0.30,
        'hillshade-shadow-color': '#3f3528',
        'hillshade-highlight-color': '#ffffff',
        'hillshade-accent-color': '#524434'
      }
    })
  }

  if (hasContours) {
    const visibility = showContours ? 'visible' : 'none'
    const weight = (major: number, minor: number): maplibregl.ExpressionSpecification =>
      ['case', ['>', ['get', 'level'], 0], major, minor]
    layers.push({
      id: 'contour-lines',
      type: 'line',
      source: 'contour-source',
      'source-layer': 'contours',
      minzoom: 10,
      layout: { visibility, 'line-join': 'round' },
      paint: {
        'line-color': ['case', ['>', ['get', 'level'], 0], '#78552b', '#9a7b56'],
        'line-width': ['interpolate', ['linear'], ['zoom'],
          10, weight(0.85, 0.48), 14, weight(1.15, 0.8), 16, weight(1.3, 0.9)],
        'line-opacity': ['interpolate', ['linear'], ['zoom'],
          10, weight(0.32, 0.16), 14, weight(0.56, 0.35), 16, weight(0.62, 0.4)]
      }
    })
    // Mask labels and lines together under water, preserving real zero and negative contours on land.
    layers.push({
      id: 'contour-labels',
      type: 'symbol',
      source: 'contour-source',
      'source-layer': 'contours',
      minzoom: 11,
      filter: ['>', ['get', 'level'], 0],
      layout: {
        visibility,
        'symbol-placement': 'line',
        'symbol-spacing': 420,
        'text-size': 10,
        'text-field': ['concat', ['to-string', ['get', 'ele']], ' m'],
        'text-font': ['Noto Sans Regular'],
        'text-padding': 16
      },
      paint: {
        'text-color': '#6b4423',
        'text-halo-color': '#fffdf7',
        'text-halo-width': 1.5
      }
    })
  }
  return layers
}

function buildHeatmapLayers(
  showHeatmap: boolean,
  heatmapTileUrl: string
): maplibregl.LayerSpecification[] {
  const vis = showHeatmap ? 'visible' : 'none'
  const layers: maplibregl.LayerSpecification[] = []

  if (isValidXyzUrl(heatmapTileUrl)) {
    layers.push({
      id: 'custom-heatmap-layer',
      type: 'raster',
      source: 'custom-heatmap-src',
      minzoom: 0,
      maxzoom: 22,
      layout: { visibility: vis },
      paint: { 'raster-opacity': 0.88 }
    })
  }

  layers.push(
    {
      id: 'cyclist-heatmap-glow',
      type: 'line',
      source: 'cyclist-heatmap-routes',
      layout: {
        'line-cap': 'round',
        'line-join': 'round',
        visibility: vis
      },
      paint: {
        'line-color': '#60a5fa',
        'line-width': ['interpolate', ['linear'], ['zoom'], 6, 4, 14, 10],
        'line-blur': 4,
        'line-opacity': 0.34
      }
    },
    {
      id: 'cyclist-heatmap-core',
      type: 'line',
      source: 'cyclist-heatmap-routes',
      layout: {
        'line-cap': 'round',
        'line-join': 'round',
        visibility: vis
      },
      paint: {
        'line-color': [
          'interpolate',
          ['linear'],
          ['coalesce', ['get', 'passes'], 1],
          1,
          '#3b82f6',
          2,
          '#2563eb',
          4,
          '#4338ca'
        ],
        'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1.6, 14, 3.6],
        'line-opacity': 0.88
      }
    }
  )
  return layers
}

function buildWorkbenchOverlayLayers(): maplibregl.LayerSpecification[] {
  const layers: maplibregl.LayerSpecification[] = [
    {
      id: 'privacy-zones-fill',
      type: 'fill',
      source: 'privacy-zones',
      paint: { 'fill-color': '#ef4444', 'fill-opacity': 0.16 }
    },
    {
      id: 'privacy-zones-line',
      type: 'line',
      source: 'privacy-zones',
      paint: { 'line-color': '#ef4444', 'line-width': 1.5, 'line-dasharray': [3, 2] }
    },
    {
      id: 'raw-tracks-line',
      type: 'line',
      source: 'raw-tracks',
      paint: { 'line-color': LAYER_COLORS.rawTrack, 'line-width': 2, 'line-opacity': 0.65 }
    },
    {
      id: 'raw-pauses-circle',
      type: 'circle',
      source: 'raw-pauses',
      paint: {
        'circle-radius': 5,
        'circle-color': LAYER_COLORS.pauseMarker,
        'circle-stroke-width': 1.5,
        'circle-stroke-color': '#ffffff'
      }
    },
    {
      id: 'official-footprints-line',
      type: 'line',
      source: 'official-footprints',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 8, 2.5, 14, 4.5, 18, 7],
        'line-opacity': ['get', 'opacity']
      }
    },
    {
      id: 'hold-segments-line',
      type: 'line',
      source: 'hold-segments',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': LAYER_COLORS.hold,
        'line-width': 4,
        'line-dasharray': [2, 2],
        'line-opacity': 0.9
      }
    },
    {
      id: 'draft-segments-line',
      type: 'line',
      source: 'draft-segments',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['case', ['==', ['get', 'selected'], true], '#f43f5e', LAYER_COLORS.draft],
        'line-width': ['case', ['==', ['get', 'selected'], true], 6, 4],
        'line-dasharray': [3, 2],
        'line-opacity': 0.92
      }
    },
    {
      id: 'road-candidates-line',
      type: 'line',
      source: 'road-candidates',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'color'], 'line-width': 4, 'line-opacity': 0.8 }
    },
    {
      id: 'planner-nogos-fill',
      type: 'fill',
      source: 'planner-nogos',
      paint: { 'fill-color': '#ef4444', 'fill-opacity': 0.22 }
    },
    {
      id: 'planner-nogos-line',
      type: 'line',
      source: 'planner-nogos',
      paint: { 'line-color': '#dc2626', 'line-width': 2, 'line-dasharray': [2, 2], 'line-opacity': 0.9 }
    },
    {
      id: 'planner-route-review-outline',
      type: 'line',
      source: 'planner-route-review',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'outline'], 'line-width': 6, 'line-opacity': 0.95 }
    },
    {
      id: 'planner-route-review-line',
      type: 'line',
      source: 'planner-route-review',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'color'], 'line-width': 4.5 }
    },
    {
      id: 'planner-route-casing',
      type: 'line',
      source: 'planner-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': 8, 'line-opacity': 0.92 }
    },
    {
      id: 'planner-route-line',
      type: 'line',
      source: 'planner-route',
      filter: ['all', ['!=', ['get', 'isDirectFallback'], true], ['!=', ['get', 'isPending'], true]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'color'], 'line-width': 5, 'line-opacity': 0.95 }
    },
    {
      id: 'planner-water-unverified', type: 'line', source: 'planner-route',
      filter: ['in', ['get', 'waterStatus'], ['literal', ['manual', 'unknown']]],
      paint: { 'line-color': '#f1f5f9', 'line-width': 2, 'line-dasharray': [2, 3] }
    },
    {
      id: 'planner-water-label', type: 'symbol', source: 'planner-route',
      filter: ['has', 'waterStatus'],
      layout: {
        'symbol-placement': 'line-center', 'text-offset': [0, -0.9], 'text-size': 11, 'text-font': ['Noto Sans Regular'],
        'text-field': ['match', ['get', 'waterStatus'], 'manual', '手绘水上', '轮渡']
      },
      paint: { 'text-color': '#164e63', 'text-halo-color': '#fff', 'text-halo-width': 1.5 }
    },
    {
      id: 'planner-route-pending-line',
      type: 'line',
      source: 'planner-route',
      filter: ['==', ['get', 'isPending'], true],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#38bdf8',
        'line-width': 4,
        'line-dasharray': [3, 2],
        'line-opacity': 0.78
      }
    },
    {
      id: 'planner-route-fallback-line',
      type: 'line',
      source: 'planner-route',
      filter: ['==', ['get', 'isDirectFallback'], true],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#ef4444',
        'line-width': 4.5,
        'line-dasharray': [2, 2],
        'line-opacity': 0.96
      }
    },
    {
      id: 'planner-risks-line',
      type: 'line',
      source: 'planner-risks',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': [
          'match',
          ['get', 'access'],
          'prohibited', '#ef4444',
          'unverified', '#f97316',
          ['match', ['get', 'kind'], 'contraflow', '#ef4444', 'steep', '#d946ef', '#f59e0b']
        ],
        'line-width': ['match', ['get', 'access'], ['prohibited', 'unverified'], 7, 5.5],
        'line-dasharray': [1.8, 1.4],
        'line-opacity': 0.96
      }
    },
    // Solved previews, review-only crossings and unresolved guides share one source.
    {
      id: 'planner-preview-casing',
      type: 'line',
      source: 'planner-preview',
      filter: ['==', ['get', 'provisional'], false],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': 7, 'line-opacity': 0.55 }
    },
    {
      id: 'planner-preview-line',
      type: 'line',
      source: 'planner-preview',
      filter: ['==', ['get', 'provisional'], false],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['case', ['==', ['get', 'review'], true], '#f97316', '#0ea5e9'], 'line-width': 4.5, 'line-opacity': 0.88 }
    },
    {
      id: 'planner-preview-guide',
      type: 'line',
      source: 'planner-preview',
      filter: ['==', ['get', 'provisional'], true],
      paint: { 'line-color': '#8091a3', 'line-width': 2.5, 'line-opacity': 0.7, 'line-dasharray': [2, 2] }
    },
    {
      id: 'planner-preview-retrace',
      type: 'line',
      source: 'planner-preview',
      filter: ['==', ['get', 'retrace'], true],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#cc933d', 'line-width': 5.5, 'line-opacity': 0.96 }
    }
  ]
  // Dim only the active leg, then paint its untouched portions at normal opacity.
  // Keep the original sources intact for hit testing, cancellation and undo.
  return layers.flatMap((layer): maplibregl.LayerSpecification[] => {
    if (layer.type !== 'line' || !['planner-route-casing', 'planner-route-line', 'planner-risks-line'].includes(layer.id)) return [layer]
    const opacity = layer.paint?.['line-opacity']
    const risk = layer.source === 'planner-risks'
    return [
      { ...layer, paint: { ...layer.paint, 'line-opacity': ['case', ['boolean', ['feature-state', 'bending'], false],
        0.28, typeof opacity === 'number' ? opacity : 1] } },
      { ...layer, id: layer.id + '-retained', source: 'planner-preview-retained',
        filter: ['==', ['get', 'risk'], risk] }
    ]
  })
}

/**
 * Rewrites every name-rendering symbol layer to enforce China=Chinese, Abroad=Chinese/English,
 * zero local non-Latin scripts while keeping highway ref shields & icons intact.
 */
export function localizeStyleLayers(
  rawLayers: maplibregl.LayerSpecification[]
): maplibregl.LayerSpecification[] {
  const cloned = JSON.parse(JSON.stringify(rawLayers)) as maplibregl.LayerSpecification[]
  for (const layer of cloned) {
    if (layer.type !== 'symbol' || !layer.layout) continue
    const tf = (layer.layout as Record<string, unknown>)['text-field']
    if (tf && JSON.stringify(tf).includes('"name')) {
      ;(layer.layout as Record<string, unknown>)['text-field'] = LOCALIZED_NAME_EXPR
    }
  }
  return cloned
}

function insertLayersBeforeWater(
  baseLayers: maplibregl.LayerSpecification[],
  terrainLayers: maplibregl.LayerSpecification[]
): maplibregl.LayerSpecification[] {
  if (terrainLayers.length === 0) return baseLayers
  const waterIdx = baseLayers.findIndex((l) => {
    const sl = (l as { 'source-layer'?: string })['source-layer']
    return sl === 'waterway' || sl === 'water'
  })
  if (waterIdx < 0) {
    return [...baseLayers, ...terrainLayers]
  }
  return [
    ...baseLayers.slice(0, waterIdx),
    ...terrainLayers,
    ...baseLayers.slice(waterIdx)
  ]
}

function insertLayersBeforeFirstSymbol(
  baseLayers: maplibregl.LayerSpecification[],
  extraLayers: maplibregl.LayerSpecification[]
): maplibregl.LayerSpecification[] {
  const firstSymIdx = baseLayers.findIndex((l) => l.type === 'symbol')
  if (firstSymIdx < 0) {
    return [...baseLayers, ...extraLayers]
  }
  return [
    ...baseLayers.slice(0, firstSymIdx),
    ...extraLayers,
    ...baseLayers.slice(firstSymIdx)
  ]
}

/**
 * 根据选中的 `initialBasemapId` 构建完整的 MapLibre GL StyleSpecification（含底图、热力图、等高线及工作台业务图层）。
 */
export function buildStyleForBasemap(opts: UnifiedStyleOptions): maplibregl.StyleSpecification {
  const {
    initialBasemapId,
    customTileUrl,
    heatmapTileUrl,
    showHeatmapOverlay,
    contourTilesUrl,
    demTilesUrl
  } = opts
  const showHeatmap = showHeatmapOverlay
  const wbSources = buildWorkbenchSources()
  const terrainSources = buildTerrainSources(contourTilesUrl, demTilesUrl)
  const hasDem = Boolean(terrainSources['terrain-dem'])
  const hasContours = Boolean(terrainSources['contour-source'])
  if (isValidXyzUrl(heatmapTileUrl)) {
    wbSources['custom-heatmap-src'] = {
      type: 'raster',
      tiles: [heatmapTileUrl.trim()],
      tileSize: 256,
      maxzoom: 19
    }
  }
  const heatmapLayers = buildHeatmapLayers(showHeatmap, heatmapTileUrl)
  const overlayLayers = buildWorkbenchOverlayLayers()

  // Fast standalone GCJ-02 Amap raster style (no external vector dependency)
  if (initialBasemapId === 'amap-road') {
    return {
      version: 8,
      sources: {
        'amap-road-src': {
          type: 'raster',
          tiles: [
            'https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}'
          ],
          tileSize: 256,
          maxzoom: 18,
          attribution: '© 高德地图'
        },
        ...wbSources
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': '#f1f5f9' } },
        { id: 'raster-amap-road', type: 'raster', source: 'amap-road-src' },
        ...heatmapLayers,
        ...overlayLayers
      ]
    }
  }

  // User-supplied custom XYZ raster basemap
  if (initialBasemapId === 'custom') {
    return {
      version: 8,
      sources: {
        'custom-raster-src': customXyzSource(customTileUrl),
        ...wbSources
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': '#1e293b' } },
        { id: 'raster-custom', type: 'raster', source: 'custom-raster-src' },
        ...heatmapLayers,
        ...overlayLayers
      ]
    }
  }

  // Esri World Imagery + localized Bright vector roads, provincial/national boundaries & white-on-dark-halo labels
  if (initialBasemapId === 'esri-sat') {
    const bright = brightRaw as unknown as maplibregl.StyleSpecification
    const localizedBright = localizeStyleLayers(bright.layers)
    const satOverlays: maplibregl.LayerSpecification[] = []

    for (const layer of localizedBright) {
      const sl = (layer as { 'source-layer'?: string })['source-layer']
      if (layer.type === 'line' && sl === 'transportation') {
        const clone = { ...layer, paint: { ...(layer.paint ?? {}) } } as maplibregl.LineLayerSpecification
        const idLower = clone.id.toLowerCase()
        if (idLower.includes('casing') || idLower.includes('rail')) continue
        if (idLower.includes('motorway') || idLower.includes('trunk')) {
          clone.paint = { ...clone.paint, 'line-color': '#f97316', 'line-opacity': 0.82 }
        } else if (idLower.includes('primary')) {
          clone.paint = { ...clone.paint, 'line-color': '#fb923c', 'line-opacity': 0.78 }
        } else if (idLower.includes('secondary') || idLower.includes('tertiary')) {
          clone.paint = { ...clone.paint, 'line-color': '#fde047', 'line-opacity': 0.65 }
        } else {
          clone.paint = { ...clone.paint, 'line-color': '#f8fafc', 'line-opacity': 0.42 }
        }
        satOverlays.push(clone)
      } else if (layer.type === 'line' && sl === 'boundary') {
        const clone = { ...layer, paint: { ...(layer.paint ?? {}) } } as maplibregl.LineLayerSpecification
        clone.paint = {
          ...clone.paint,
          'line-color': '#fde047',
          'line-opacity': 0.85
        }
        satOverlays.push(clone)
      } else if (layer.type === 'symbol') {
        const clone = { ...layer, paint: { ...(layer.paint ?? {}) } } as maplibregl.SymbolLayerSpecification
        const p = { ...(clone.paint as Record<string, unknown>) }
        if (p['text-color'] !== undefined || (clone.layout as Record<string, unknown> | undefined)?.['text-field']) {
          p['text-color'] = sl === 'water_name' || sl === 'waterway' ? '#93c5fd' : '#f8fafc'
          p['text-halo-color'] = '#0f172a'
          p['text-halo-width'] = 1.8
          clone.paint = p as maplibregl.SymbolLayerSpecification['paint']
        }
        satOverlays.push(clone)
      }
    }

    return {
      version: 8,
      sprite: bright.sprite,
      glyphs: bright.glyphs,
      sources: {
        'esri-imagery-src': {
          type: 'raster',
          tiles: [
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
          ],
          tileSize: 256,
          maxzoom: 18,
          attribution: '© Esri World Imagery'
        },
        openmaptiles: bright.sources.openmaptiles,
        ...wbSources
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': '#0f172a' } },
        { id: 'raster-esri-sat', type: 'raster', source: 'esri-imagery-src' },
        ...insertLayersBeforeFirstSymbol(satOverlays, heatmapLayers),
        ...overlayLayers
      ]
    }
  }

  // Strava-style clean light vector map (Positron base + Strava water/park palette + cyclist heatmap below labels)
  if (initialBasemapId === 'strava-heatmap') {
    const positron = positronRaw as unknown as maplibregl.StyleSpecification
    const localizedPositron = localizeStyleLayers(positron.layers).map((layer) => {
      if (layer.id === 'water' && layer.type === 'fill') {
        return { ...layer, paint: { ...layer.paint, 'fill-color': '#7ec0ee' } }
      }
      if (layer.id === 'park' && layer.type === 'fill') {
        return { ...layer, paint: { ...layer.paint, 'fill-color': '#cdebb0', 'fill-opacity': 0.8 } }
      }
      return layer
    })

    const extraCycleways: maplibregl.LayerSpecification[] = [
      {
        id: 'strava-cycleway-highlight',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'transportation',
        minzoom: 11,
        filter: ['any', ['==', ['get', 'subclass'], 'cycleway'], ['==', ['get', 'bicycle'], 'designated']],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#16a34a',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1.2, 16, 3.2],
          'line-opacity': 0.82
        }
      },
      ...heatmapLayers
    ]

    return {
      version: 8,
      sprite: positron.sprite,
      glyphs: positron.glyphs,
      sources: {
        ...positron.sources,
        ...wbSources
      },
      layers: [...insertLayersBeforeFirstSymbol(localizedPositron, extraCycleways), ...overlayLayers]
    }
  }

  // CyclOSM mode: Full 119-layer localized Bright + baked-in terrain hillshade/contours + cycleway network
  if (initialBasemapId === 'cyclosm') {
    const bright = brightRaw as unknown as maplibregl.StyleSpecification
    const localizedBright = localizeStyleLayers(bright.layers)
    const cyclosmLayers: maplibregl.LayerSpecification[] = [
      {
        id: 'cyclosm-dedicated-cycleway',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'transportation',
        minzoom: 10,
        filter: [
          'any',
          ['==', ['get', 'subclass'], 'cycleway'],
          ['==', ['get', 'bicycle'], 'designated'],
          ['==', ['get', 'class'], 'track']
        ],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': [
            'case',
            ['any', ['==', ['get', 'subclass'], 'cycleway'], ['==', ['get', 'bicycle'], 'designated']],
            '#0284c7',
            '#16a34a'
          ],
          'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.4, 16, 4.2],
          'line-dasharray': [2, 1]
        }
      },
      ...heatmapLayers
    ]
    const withCycleways = insertLayersBeforeFirstSymbol(localizedBright, cyclosmLayers)
    const withTerrain = insertLayersBeforeWater(withCycleways, buildTerrainGroundLayers(hasDem, hasContours, opts.showContours))
    return {
      version: 8,
      sprite: bright.sprite,
      glyphs: bright.glyphs,
      sources: {
        ...bright.sources,
        ...terrainSources,
        ...wbSources
      },
      layers: [...withTerrain, ...overlayLayers]
    }
  }

  // Default 'osm': Full 111-layer localized Liberty vector cartography (buildings, forests, campuses, roads, bridges, POIs)
  const liberty = libertyRaw as unknown as maplibregl.StyleSpecification
  const localizedLiberty = localizeStyleLayers(liberty.layers)
  return {
    version: 8,
    sprite: liberty.sprite,
    glyphs: liberty.glyphs,
    sources: {
      ...liberty.sources,
      ...wbSources
    },
    layers: [...insertLayersBeforeFirstSymbol(localizedLiberty, heatmapLayers), ...overlayLayers]
  }
}

export function buildUnifiedMapStyle(opts: UnifiedStyleOptions): maplibregl.StyleSpecification {
  return buildStyleForBasemap(opts)
}

export function applyHeatmapVisibility(map: maplibregl.Map, showHeatmap: boolean): void {
  const vis = showHeatmap ? 'visible' : 'none'
  for (const id of ['cyclist-heatmap-glow', 'cyclist-heatmap-core', 'custom-heatmap-layer']) {
    if (map.getLayer(id)) {
      map.setLayoutProperty(id, 'visibility', vis)
    }
  }
}
