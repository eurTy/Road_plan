/**
 * @file src/shared/coords.ts
 * @description WGS-84 与 GCJ-02（火星坐标）纯函数坐标转换模块。
 * 所有存储与导出的轨迹/路书数据恒为标准 WGS-84；仅当用户切换高德等 GCJ-02 底图时，
 * 在地图渲染与鼠标拾取边界上执行实时双向纠偏（WGS-84 地图走零拷贝快速路径）。
 */
import gcoord from 'gcoord'
import type { Coord } from './types'

/**
 * Checks whether a WGS-84 coordinate falls roughly within mainland China bounds.
 * gcoord already handles out-of-China points safely, but this guard also lets us
 * short-circuit large batches cleanly.
 */
export function isInChinaBounds(lon: number, lat: number): boolean {
  return lon >= 72.004 && lon <= 137.8347 && lat >= 0.8293 && lat <= 55.8271
}

export function wgs84ToGcj02Coord(coord: Coord): Coord {
  const [lon, lat] = coord
  if (!isInChinaBounds(lon, lat)) {
    return coord.length === 3 ? [lon, lat, coord[2]] : [lon, lat]
  }
  const [glon, glat] = gcoord.transform([lon, lat], gcoord.WGS84, gcoord.GCJ02)
  return coord.length === 3 ? [glon, glat, coord[2]] : [glon, glat]
}

export function gcj02ToWgs84Coord(coord: Coord): Coord {
  const [lon, lat] = coord
  if (!isInChinaBounds(lon, lat)) {
    return coord.length === 3 ? [lon, lat, coord[2]] : [lon, lat]
  }
  const [wlon, wlat] = gcoord.transform([lon, lat], gcoord.GCJ02, gcoord.WGS84)
  return coord.length === 3 ? [wlon, wlat, coord[2]] : [wlon, wlat]
}

/**
 * Pure, non-mutating coordinate transform for MapLibre display layers when the active
 * basemap uses GCJ-02 (e.g. Amap). Stored data always remains strictly WGS-84.
 */
export function transformLineCoordsForDisplay(coords: Coord[], targetCrs: 'WGS84' | 'GCJ02'): Coord[] {
  if (targetCrs === 'WGS84') {
    return coords.map((c) => (c.length === 3 ? [c[0], c[1], c[2]] : [c[0], c[1]]))
  }
  return coords.map(wgs84ToGcj02Coord)
}

function transformGeometryCoordinates(geom: GeoJSON.Geometry): GeoJSON.Geometry {
  switch (geom.type) {
    case 'Point':
      return {
        type: 'Point',
        coordinates: wgs84ToGcj02Coord(geom.coordinates as Coord)
      }
    case 'MultiPoint':
    case 'LineString':
      return {
        type: geom.type,
        coordinates: (geom.coordinates as Coord[]).map(wgs84ToGcj02Coord)
      }
    case 'MultiLineString':
    case 'Polygon':
      return {
        type: geom.type,
        coordinates: (geom.coordinates as Coord[][]).map((ring) => ring.map(wgs84ToGcj02Coord))
      }
    case 'MultiPolygon':
      return {
        type: 'MultiPolygon',
        coordinates: (geom.coordinates as Coord[][][]).map((poly) =>
          poly.map((ring) => ring.map(wgs84ToGcj02Coord))
        )
      }
    case 'GeometryCollection':
      return {
        type: 'GeometryCollection',
        geometries: geom.geometries.map(transformGeometryCoordinates)
      }
    default:
      return geom
  }
}

export function transformGeoJSONForDisplay<T extends GeoJSON.GeoJSON>(geojson: T, targetCrs: 'WGS84' | 'GCJ02'): T {
  // Zero-copy fast path for WGS-84 maps so huge route/footprint layers render without GC freezes
  if (targetCrs === 'WGS84') {
    return geojson
  }
  if (geojson.type === 'FeatureCollection') {
    if (geojson.features.length === 0) return geojson
    return {
      type: 'FeatureCollection',
      features: geojson.features.map((f) => ({
        ...f,
        geometry: f.geometry ? transformGeometryCoordinates(f.geometry) : f.geometry
      }))
    } as T
  }
  if (geojson.type === 'Feature') {
    return {
      ...geojson,
      geometry: geojson.geometry ? transformGeometryCoordinates(geojson.geometry) : geojson.geometry
    } as T
  }
  return transformGeometryCoordinates(geojson as GeoJSON.Geometry) as unknown as T
}
