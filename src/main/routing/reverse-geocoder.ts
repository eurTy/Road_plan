import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { wgs84ToGcj02Coord } from '../../shared/coords'
import { canResolvePlace } from '../../shared/geo'
import type { PrivacyZone, WaypointPlace } from '../../shared/types'
import { geocoderFetch } from './geocoder-service'
import { isMainlandPoint } from './local-route-review'
import { onlineNetworkAvailable } from './net-fetch'

type Point = [number, number]
type Address = Record<string, unknown>

function name(...values: unknown[]) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim().replace(/\s+/g, ' ').slice(0, 100)
  }
  return ''
}

const regionNames = new Map([
  ['内蒙古自治区', '内蒙古'], ['广西壮族自治区', '广西'], ['西藏自治区', '西藏'],
  ['宁夏回族自治区', '宁夏'], ['新疆维吾尔自治区', '新疆'],
  ['香港特别行政区', '香港'], ['澳门特别行政区', '澳门']
])

export function administrativePlace(a?: Address): WaypointPlace | null {
  if (!a) return null
  const province = name(a.province, a.state, a.region)
  const municipality = name(a.city, a.municipality, a.town)
  const area = regionNames.get(province) ?? province.replace(/[省市]$/, '')
  const city = regionNames.get(municipality) ?? municipality.replace(/市$/, '')
  const county = name(a.city_district, a.district, a.county)
  const community = name(a.township, a.village, a.suburb, a.neighbourhood, a.hamlet, a.locality,
    (a.neighborhood as Address)?.name, a.neighborhood,
    ['village', 'suburb', 'neighbourhood', 'hamlet', 'town', 'city', 'district', 'locality'].includes(name(a.osm_value)) ? a.name : '')
  if (!area && !city && !county && !community) return null
  const upper = [area || name(a.country), city, county, community].filter(Boolean)
  const levels = [...new Set(upper)]
  const title = levels.pop()
  if (!title) return null
  const subtitle = levels.length < 2 ? levels.join('') : levels[0] + ' · ' + levels.slice(1).join(' ')
  return { title, subtitle }
}

function bucket([lon, lat]: Point) {
  const degrees = 75 / 111320
  const y = Math.round(lat / degrees)
  const x = Math.round(lon * Math.cos(y * degrees * Math.PI / 180) / degrees)
  return createHash('sha256').update(x + ':' + y).digest('hex')
}

async function lookup(point: Point, key: string, allowed: () => boolean, cancel: AbortSignal) {
  const [lon, lat] = point.map(n => n.toFixed(6))
  const request = async (url: string, params: Record<string, string>) => {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(5000)])
    try {
      const res = await geocoderFetch(url + '?' + new URLSearchParams(params), {
        signal, headers: { 'User-Agent': 'Meridian-RoadPlanStudio/1.1 (desktop route planner)' }
      }, allowed)
      if (res.ok) return await res.json()
    } catch { /* Leave the point editable when a provider is unavailable. */ }
  }
  if (key && isMainlandPoint(point)) {
    const location = wgs84ToGcj02Coord(point).slice(0, 2).map(n => n.toFixed(6)).join(',')
    const result = await request('https://restapi.amap.com/v3/geocode/regeo', { key, location, extensions: 'base' })
    return result?.status === '1' ? administrativePlace(result.regeocode?.addressComponent) : null
  }
  const photon = await request('https://photon.komoot.io/reverse', { lon, lat, limit: '1', radius: '1' })
  const place = administrativePlace(photon?.features?.[0]?.properties)
  if (place || !allowed()) return place
  const osm = await request('https://nominatim.openstreetmap.org/reverse',
    { lon, lat, format: 'jsonv2', addressdetails: '1', 'accept-language': 'zh-CN' })
  return administrativePlace(osm?.address)
}

const CACHE_SIZE = 3000

export class ReverseGeocoder {
  private cache = new Map<string, WaypointPlace>()
  private pending = new Map<string, Promise<WaypointPlace | null>>()
  private queue = Promise.resolve()
  private ready?: Promise<void>
  private scope = new AbortController()

  constructor(private file: string, private zones: () => PrivacyZone[] | null,
    private online = () => !process.argv.includes('--offline-routing') && onlineNetworkAvailable()) {}

  reset() {
    this.scope.abort()
    this.scope = new AbortController()
    this.pending.clear()
  }

  private async load() {
    try {
      const data: Record<string, WaypointPlace> = JSON.parse(await readFile(this.file, 'utf8'))
      for (const [id, p] of Object.entries(data).slice(-CACHE_SIZE)) {
        if (/^[0-9a-f]{64}$/.test(id) && name(p?.title)) this.cache.set(id, { title: name(p.title), subtitle: name(p.subtitle) })
      }
    } catch { /* A missing or corrupt cache is a cache miss. */ }
  }

  async resolve(point: Point, amapKey = ''): Promise<WaypointPlace | null> {
    const scope = this.scope.signal
    const permitted = () => {
      try { return !scope.aborted && canResolvePlace(point, this.zones()) } catch { return false }
    }
    if (!permitted()) return null
    await (this.ready ??= this.load())
    if (!permitted()) return null
    const id = bucket(point)
    const cached = this.cache.get(id)
    if (cached) return cached
    if (!this.online()) return null
    const active = this.pending.get(id)
    if (active) return active
    const allowed = () => permitted() && this.online()
    const job = this.queue.then(async () => {
      if (!allowed()) return null
      const result = await lookup(point, amapKey.trim(), allowed, scope)
      if (!result || !permitted()) return null
      this.cache.set(id, result)
      if (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!)
      const tmp = this.file + '.' + process.pid + '.tmp'
      try {
        await writeFile(tmp, JSON.stringify(Object.fromEntries(this.cache)), 'utf8')
        await rename(tmp, this.file)
      } catch { /* Keep the session cache if storage is unavailable. */ }
      return permitted() ? result : null
    }).catch(() => null)
    this.pending.set(id, job)
    this.queue = job.then(() => { if (this.pending.get(id) === job) this.pending.delete(id) })
    return job
  }
}
