/**
 * @file src/shared/opacity.ts
 * @description 足迹分级透明度、图层配色常量、路点提示分类元数据与底图注册表（`BASEMAPS`）。
 */
import type { BasemapConfig, BasemapId, CuePoint, SegmentKind } from './types'

/**
 * Document Section 9 Opacity Tiers:
 * - 1 pass: 62.5% (0.625)
 * - 2 passes: 75.0% (0.75)
 * - 3+ passes: 87.5% (0.875)
 * Real pass counts are preserved in database; only rendering caps at 3+.
 */
export function passesToOpacity(passes: number): number {
  if (passes <= 1) return 0.625
  if (passes === 2) return 0.75
  return 0.875
}

export const SEGMENT_COLORS: Record<SegmentKind, string> = {
  cycling: '#EA580C', // 道路/骑行统一道路色
  road: '#EA580C',
  survey: '#EA580C', // 现场核实手绘公共道路按普通图色渲染 (Section 3 & 9)
  ferry: '#0891B2' // 渡轮独立类型
}

export const LAYER_COLORS = {
  draft: '#A855F7', // 待核验草线层
  hold: '#F59E0B', // 待核 (Hold)
  rawTrack: '#06B6D4', // 原始 GPS 参考线
  pauseMarker: '#F97316', // 停表/断点标记
  plannerFrontage: '#10B981', // 规划辅路优先
  plannerMain: '#F97316', // 规划主路
  plannerFerry: '#0891B2', // 规划渡轮
  plannerFreehand: '#EC4899' // 手绘折线
} as const

export const CYCLING_ROUTE_PALETTE = {
  'cycle-main': { active: LAYER_COLORS.plannerMain, pale: '#F5C299', outline: '#C99670', ink: '#65330D' },
  'cycle-frontage': { active: LAYER_COLORS.plannerFrontage, pale: '#A5D8C5', outline: '#76AD99', ink: '#124B37' },
  'cycle-low-climb': { active: LAYER_COLORS.plannerFrontage, pale: '#A5D8C5', outline: '#76AD99', ink: '#124B37' },
  'cycle-shortest': { active: '#2563EB', pale: '#B9CDF7', outline: '#7D9ACD', ink: '#1E3A67' }
} as const

export const CUE_TYPE_META: Record<CuePoint['type'], { label: string; color: string }> = {
  lodging: { label: '住宿', color: '#8b5cf6' },
  water: { label: '补水', color: '#0ea5e9' },
  food: { label: '补给', color: '#f59e0b' },
  summit: { label: '垭口', color: '#10b981' },
  generic: { label: '提示', color: '#64748b' }
}

/**
 * Formats a cue point label without duplicating the category badge text when remarks are empty.
 */
export function formatCueDisplayText(cp: { name: string; type: CuePoint['type'] }): string {
  const meta = CUE_TYPE_META[cp.type] ?? CUE_TYPE_META.generic
  const trimmed = (cp.name ?? '').trim()
  return !trimmed || trimmed === meta.label ? meta.label : `${meta.label} · ${trimmed}`
}

/**
 * Classifies a cue point type automatically from Chinese/English place/note keywords.
 */
export function inferCueTypeFromText(text: string): CuePoint['type'] | null {
  const s = text.trim()
  if (!s) return null
  if (/酒店|宾馆|民宿|客栈|青旅|旅馆|住宿|营地|露营|汉庭|如家|全季|招待所|hotel|inn|hostel/i.test(s)) {
    return 'lodging'
  }
  if (/补水|买水|饮水|加水|便利店|小卖部|超市|水源|water/i.test(s)) {
    return 'water'
  }
  if (/补给|吃饭|午餐|晚餐|早餐|餐馆|饭店|面馆|咖啡|休息|food|cafe/i.test(s)) {
    return 'food'
  }
  if (/垭口|山顶|坡顶|爬坡|峰|岭|summit|pass/i.test(s)) {
    return 'summit'
  }
  return null
}

export const BASEMAPS: Record<BasemapId, BasemapConfig> = {
  osm: {
    id: 'osm',
    name: 'OSM 全球中英标准图 (WGS-84)',
    crs: 'WGS84',
    tileUrl: 'https://tiles.openfreemap.org/styles/liberty',
    attribution: '© OpenFreeMap & OpenStreetMap contributors',
    maxZoom: 19
  },
  cyclosm: {
    id: 'cyclosm',
    name: 'CyclOSM 骑行中英专图 (WGS-84)',
    crs: 'WGS84',
    tileUrl: 'https://tiles.openfreemap.org/styles/bright',
    attribution: '© OpenFreeMap & OpenStreetMap contributors',
    maxZoom: 20
  },
  'strava-heatmap': {
    id: 'strava-heatmap',
    name: '骑行路线热力图 · Strava风格 (WGS-84)',
    crs: 'WGS84',
    tileUrl: 'https://tiles.openfreemap.org/styles/positron',
    attribution: '© OpenFreeMap, Personal Footprints & Optional Heatmap Layer',
    maxZoom: 19
  },
  'esri-sat': {
    id: 'esri-sat',
    name: '卫星混合图 · 中英省界与路网 (WGS-84)',
    crs: 'WGS84',
    tileUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: '© Esri, Maxar, Earthstar Geographics, OpenFreeMap Labels',
    maxZoom: 18
  },
  'amap-road': {
    id: 'amap-road',
    name: '高德路网底图 (GCJ-02 动态纠偏)',
    crs: 'GCJ02',
    tileUrl: 'https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
    attribution: '© 高德地图 (渲染层动态对齐)',
    maxZoom: 18
  },
  custom: {
    id: 'custom',
    name: '自定义 XYZ 瓦片源',
    crs: 'WGS84',
    tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: 'Custom XYZ Source',
    maxZoom: 19
  }
}
