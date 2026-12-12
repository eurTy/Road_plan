/**
 * @file src/main/routing/geocoder-service.ts
 * @description 多源地名与坐标检索服务。
 * 支持离线经纬度直解析（自动识别 lat,lon / lon,lat）、高德 POI 检索（GCJ-02 自动转 WGS-84），
 * 以及 OSM Nominatim / Photon 兜底查询，并对近距离同名结果执行空间去重。
 */
import { gcj02ToWgs84Coord } from '../../shared/coords'
import { fastHaversineMeters } from '../../shared/geo'
import type { SearchPlaceOptions, SearchPlaceResult } from '../../shared/types'
import { fetchWithProxy } from './net-fetch'

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search'
const PHOTON_URL = 'https://photon.komoot.io/api/'
const AMAP_TEXT_URL = 'https://restapi.amap.com/v3/place/text'

const lastRequest = new Map<string, number>()

// Coordinate forward searches and reverse lookups to respect each service's request rate.
export async function geocoderFetch(url: string, init: RequestInit, allowed = () => true) {
  const host = new URL(url).hostname
  const interval = host === 'nominatim.openstreetmap.org' ? 1100 : host === 'photon.komoot.io' ? 500 : 300
  while (true) {
    if (init.signal?.aborted || !allowed()) throw new Error('地名查询已取消')
    const wait = (lastRequest.get(host) ?? -Infinity) + interval - performance.now()
    if (wait <= 0) break
    await new Promise(resolve => setTimeout(resolve, Math.ceil(wait)))
  }
  lastRequest.set(host, performance.now())
  return fetchWithProxy(url, { ...init, redirect: 'error' })
}

/**
 * Parses direct coordinate strings such as "24.6397, 118.0686" or "118.0686 24.6397".
 * Returns empty array if the query is not a coordinate pair.
 */
export function parseCoordinateQuery(query: string): SearchPlaceResult[] {
  const trimmed = query.trim()
  const match = trimmed.match(/^(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?)$/)
  if (!match) return []

  const a = Number(match[1])
  const b = Number(match[2])
  if (!Number.isFinite(a) || !Number.isFinite(b)) return []

  const results: SearchPlaceResult[] = []

  // Case 1: first number > 90 => must be [lon, lat]
  if (Math.abs(a) > 90 && Math.abs(a) <= 180 && Math.abs(b) <= 90) {
    results.push({
      id: `coord_lonlat_${a}_${b}`,
      name: `坐标 (${b.toFixed(5)}, ${a.toFixed(5)})`,
      displayName: `WGS-84 经度 ${a.toFixed(6)}, 纬度 ${b.toFixed(6)}`,
      category: '坐标定位',
      lon: a,
      lat: b,
      source: 'coordinate'
    })
    return results
  }

  // Case 2: [lat, lon] standard order (e.g. "24.6397, 118.0686")
  if (Math.abs(a) <= 90 && Math.abs(b) <= 180) {
    results.push({
      id: `coord_latlon_${a}_${b}`,
      name: `坐标 (${a.toFixed(5)}, ${b.toFixed(5)})`,
      displayName: `WGS-84 纬度 ${a.toFixed(6)}, 经度 ${b.toFixed(6)}`,
      category: '坐标定位',
      lon: b,
      lat: a,
      source: 'coordinate'
    })
    // If both are within [-90, 90] and different, also offer swapped [lon, lat]
    if (Math.abs(b) <= 90 && Math.abs(a - b) > 1e-6) {
      results.push({
        id: `coord_swapped_${b}_${a}`,
        name: `坐标 (${b.toFixed(5)}, ${a.toFixed(5)})`,
        displayName: `WGS-84 经度 ${a.toFixed(6)}, 纬度 ${b.toFixed(6)}`,
        category: '坐标定位 (经度在前)',
        lon: a,
        lat: b,
        source: 'coordinate'
      })
    }
  }

  return results
}

async function searchAmap(query: string, amapKey: string, limit: number): Promise<SearchPlaceResult[]> {
  const params = new URLSearchParams({
    keywords: query,
    offset: String(limit),
    page: '1',
    extensions: 'base',
    key: amapKey
  })
  const res = await geocoderFetch(`${AMAP_TEXT_URL}?${params.toString()}`, {
    signal: AbortSignal.timeout(8000)
  })
  if (!res.ok) return []
  const data = (await res.json()) as {
    status?: string
    pois?: Array<{
      id?: string
      name?: string
      address?: string | unknown[]
      pname?: string
      cityname?: string
      adname?: string
      type?: string
      location?: string
    }>
  }
  if (data.status !== '1' || !Array.isArray(data.pois)) return []

  const results: SearchPlaceResult[] = []
  for (const poi of data.pois) {
    if (!poi.location || !poi.location.includes(',')) continue
    const [gLonStr, gLatStr] = poi.location.split(',')
    const gLon = Number(gLonStr)
    const gLat = Number(gLatStr)
    if (!Number.isFinite(gLon) || !Number.isFinite(gLat)) continue

    // Convert Amap GCJ-02 coordinates to pure WGS-84
    const [lon, lat] = gcj02ToWgs84Coord([gLon, gLat])
    const addrStr = typeof poi.address === 'string' && poi.address ? poi.address : ''
    const displayName = [poi.cityname, poi.adname, addrStr].filter(Boolean).join(' · ') || poi.name || query

    results.push({
      id: `amap_${poi.id ?? `${lon}_${lat}`}`,
      name: poi.name || query,
      displayName,
      category: poi.type?.split(';')[0] || 'POI',
      lon,
      lat,
      source: 'amap'
    })
  }
  return results
}

async function searchNominatim(query: string, options?: SearchPlaceOptions): Promise<SearchPlaceResult[]> {
  const params = new URLSearchParams({
    q: query,
    format: 'jsonv2',
    limit: '6',
    'accept-language': 'zh-CN'
  })
  if (options?.bbox) {
    const [minLon, minLat, maxLon, maxLat] = options.bbox
    params.set('viewbox', `${minLon},${maxLat},${maxLon},${minLat}`)
  }
  const res = await geocoderFetch(`${NOMINATIM_URL}?${params.toString()}`, {
    headers: {
      'User-Agent': 'RoadPlanStudio/1.0 (desktop-route-planner)'
    },
    signal: AbortSignal.timeout(8000)
  })
  if (!res.ok) return []

  const items = (await res.json()) as Array<{
    place_id: number
    lat: string
    lon: string
    name?: string
    display_name: string
    type?: string
    category?: string
    boundingbox?: [string, string, string, string]
  }>

  return items
    .map((item) => {
      const lon = Number(item.lon)
      const lat = Number(item.lat)
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null
      const shortName = item.name?.trim() || item.display_name.split(',')[0].trim()
      const bbox: [number, number, number, number] | undefined =
        item.boundingbox && item.boundingbox.length === 4
          ? [
              Number(item.boundingbox[2]),
              Number(item.boundingbox[0]),
              Number(item.boundingbox[3]),
              Number(item.boundingbox[1])
            ]
          : undefined
      const result: SearchPlaceResult = {
        id: `nom_${item.place_id}`,
        name: shortName,
        displayName: item.display_name,
        category: item.type || item.category || '地点',
        lon,
        lat,
        source: 'nominatim',
        bbox
      }
      return result
    })
    .filter((r): r is SearchPlaceResult => r !== null)
}

async function searchPhoton(query: string, options?: SearchPlaceOptions): Promise<SearchPlaceResult[]> {
  const params = new URLSearchParams({
    q: query,
    limit: '6'
  })
  if (options?.center) {
    params.set('lon', String(options.center[0]))
    params.set('lat', String(options.center[1]))
  }
  const res = await geocoderFetch(`${PHOTON_URL}?${params.toString()}`, {
    headers: { 'User-Agent': 'RoadPlanStudio/1.0' },
    signal: AbortSignal.timeout(8000)
  })
  if (!res.ok) return []

  const fc = (await res.json()) as {
    features?: Array<{
      geometry?: { coordinates?: [number, number] }
      properties?: {
        osm_id?: number
        name?: string
        city?: string
        county?: string
        state?: string
        country?: string
        street?: string
        osm_value?: string
      }
    }>
  }

  const results: SearchPlaceResult[] = []
  for (const feat of fc.features ?? []) {
    const coords = feat.geometry?.coordinates
    if (!coords || coords.length < 2) continue
    const [lon, lat] = coords
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue

    const p = feat.properties ?? {}
    const name = p.name || p.street || query
    const parts = [p.country, p.state, p.city, p.county, p.street].filter(Boolean)
    const displayName = parts.length > 0 ? `${name} · ${parts.join(', ')}` : name

    results.push({
      id: `pho_${p.osm_id ?? `${lon}_${lat}`}`,
      name,
      displayName,
      category: p.osm_value || '地点',
      lon,
      lat,
      source: 'photon'
    })
  }
  return results
}

function deduplicatePlaces(places: SearchPlaceResult[], thresholdMeters = 35): SearchPlaceResult[] {
  const kept: SearchPlaceResult[] = []
  for (const cand of places) {
    const dup = kept.some((existing) => {
      const distM = fastHaversineMeters(existing.lon, existing.lat, cand.lon, cand.lat)
      return distM < thresholdMeters && existing.name.toLowerCase() === cand.name.toLowerCase()
    })
    if (!dup) kept.push(cand)
  }
  return kept
}

/**
 * 综合多源检索地名或坐标，返回统一 WGS-84 坐标的去重候选列表。
 */
export async function searchPlaces(
  query: string,
  options?: SearchPlaceOptions
): Promise<SearchPlaceResult[]> {
  const q = query.trim()
  if (!q) return []

  // 1. Instant offline coordinate check
  const coordMatches = parseCoordinateQuery(q)
  if (coordMatches.length > 0) return coordMatches

  const limit = options?.limit ?? 8

  // 2. Optional Amap Web Service Key (returns GCJ-02, converted to pure WGS-84)
  if (options?.amapKey?.trim()) {
    try {
      const amapResults = await searchAmap(q, options.amapKey.trim(), limit)
      if (amapResults.length > 0) return deduplicatePlaces(amapResults).slice(0, limit)
    } catch {
      // Fall through to open OSM geocoders
    }
  }

  // 3. Parallel zero-key Nominatim + Photon (WGS-84)
  const [nomRes, phoRes] = await Promise.allSettled([
    searchNominatim(q, options),
    searchPhoton(q, options)
  ])

  const combined: SearchPlaceResult[] = []
  if (nomRes.status === 'fulfilled') combined.push(...nomRes.value)
  if (phoRes.status === 'fulfilled') combined.push(...phoRes.value)

  return deduplicatePlaces(combined).slice(0, limit)
}
