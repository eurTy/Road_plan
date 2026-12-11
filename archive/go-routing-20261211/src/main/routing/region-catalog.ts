import { bearingRadians, destinationPointMeters, fastHaversineMeters, ROUTE_LEG_LIMIT_M } from '../../shared/geo'
import type { Coord } from '../../shared/types'

export const REGIONAL_EXTRACT_INDEX_URL = 'https://download.geofabrik.de/index-v1.json'
export const MAX_REGIONAL_EXTRACTS = 6

export interface RegionalExtract {
  id: string
  name: string
  url: string
  bounds: [west: number, south: number, east: number, north: number][]
}

export class RegionalCoverageError extends Error {
  constructor(readonly reason: 'unsupported' | 'too-many') {
    super(reason)
  }
}

type Point = [number, number]
interface Ring {
  points: Point[]
  west: number
  east: number
  south: number
  north: number
  area: number
}
interface Region {
  extract: RegionalExtract
  polygons: Ring[][]
  area: number
}

const catalogCache = new WeakMap<object, Region[]>()
const asRecord = (value: unknown) =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
const unwrap = (lon: number, reference: number) => lon + 360 * Math.round((reference - lon) / 360)
const radians = Math.PI / 180

function parseRing(input: unknown): Ring | undefined {
  if (!Array.isArray(input) || input.length < 4) return
  const ring: Ring = { points: [], west: Infinity, east: -Infinity, south: Infinity, north: -Infinity, area: 0 }
  let previous: Point | undefined
  for (const vertex of input) {
    if (!Array.isArray(vertex)) return
    const [lon, lat] = vertex
    if (typeof lon !== 'number' || !(lon >= -180 && lon <= 180) ||
        typeof lat !== 'number' || !(lat >= -90 && lat <= 90)) return
    const x = previous ? unwrap(lon, previous[0]) : lon
    if (previous) {
      ring.area += (x - previous[0]) * (Math.sin(lat * radians) + Math.sin(previous[1] * radians))
    }
    previous = [x, lat]
    ring.points.push(previous)
    ring.west = Math.min(x, ring.west)
    ring.east = Math.max(x, ring.east)
    ring.south = Math.min(lat, ring.south)
    ring.north = Math.max(lat, ring.north)
  }
  const first = ring.points[0]
  if (previous?.[0] !== first[0] || previous?.[1] !== first[1] || ring.east - ring.west >= 360) return
  ring.area = Math.abs(ring.area)
  if (ring.area > 0) return ring
}

function siteExtractUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  try {
    const url = new URL(value)
    // Public Geofabrik PBF files only. The required directory excludes continent/planet downloads.
    if (url.origin !== new URL(REGIONAL_EXTRACT_INDEX_URL).origin || url.username || url.password || url.hash || url.search ||
        !/^\/(?:[a-z\d_-]+\/)+[a-z\d_-]+-latest\.osm\.pbf$/i.test(url.pathname)) return
    return url.href
  } catch {
    return
  }
}

function longitudeBounds({ west, south, east, north }: Ring): RegionalExtract['bounds'] {
  const start = unwrap(west, 0)
  const end = start + east - west
  return end <= 180 ? [[start, south, end, north]] :
    [[start, south, 180, north], [-180, south, end - 360, north]]
}

function parseCatalog(value: unknown): Region[] {
  const index = asRecord(value)
  if (index?.type !== 'FeatureCollection' || !Array.isArray(index.features)) return []
  const cached = catalogCache.get(index)
  if (cached) return cached

  const regions: Region[] = []
  for (const item of index.features) {
    const feature = asRecord(item)
    const props = asRecord(feature?.properties)
    const geometry = asRecord(feature?.geometry)
    const id = props?.id
    const url = siteExtractUrl(asRecord(props?.urls)?.pbf)
    if (typeof id !== 'string' || !/^[a-z\d_-]+(?:\/[a-z\d_-]+)*$/i.test(id) || !url) continue
    if (!geometry || !Array.isArray(geometry.coordinates)) continue
    const { coordinates } = geometry
    const rawPolygons = geometry.type === 'Polygon' ? [coordinates] : geometry.type === 'MultiPolygon' ? coordinates : []
    const polygons = rawPolygons.flatMap((polygon: unknown) => {
      if (!Array.isArray(polygon) || !polygon.length) return []
      const rings = polygon.map(parseRing)
      return rings.every((ring) => ring !== undefined) ? [rings] : []
    })
    const area = polygons.reduce((sum, [outer, ...holes]) => sum + outer.area -
      holes.reduce((total, hole) => total + hole.area, 0), 0)
    if (!(area > 0)) continue
    const name = typeof props?.name === 'string' && props.name.trim() ? props.name : id
    const bounds = polygons.flatMap(([outer]) => longitudeBounds(outer))
    regions.push({ extract: { id, name, url, bounds }, polygons, area })
  }
  regions.sort((a, b) => a.area - b.area || a.extract.id.localeCompare(b.extract.id))
  catalogCache.set(index, regions)
  return regions
}

function ringContains([lon, lat]: Point, ring: Ring): boolean {
  const x = unwrap(lon, (ring.west + ring.east) / 2)
  if (x < ring.west || x > ring.east || lat < ring.south || lat > ring.north) return false
  let inside = false
  for (let i = 1; i < ring.points.length; i++) {
    const [ax, ay] = ring.points[i - 1]
    const [bx, by] = ring.points[i]
    if (Math.min(ax, bx) <= x && x <= Math.max(ax, bx) && Math.min(ay, by) <= lat && lat <= Math.max(ay, by) &&
        Math.abs((bx - ax) * (lat - ay) - (by - ay) * (x - ax)) < 1e-10) return true
    if ((ay > lat) !== (by > lat) && x < ax + (lat - ay) * (bx - ax) / (by - ay)) inside = !inside
  }
  return inside
}

function regionContains(point: Point, region: Region): boolean {
  return region.polygons.some(([outer, ...holes]) => ringContains(point, outer) &&
    !holes.some((hole) => ringContains(point, hole)))
}

const corridorStepM = 2000
const corridorRadiusM = 12000
const pinMarginM = 250

/**
 * Resolve the smallest published extract at every pin and along a buffered corridor.
 * Open water between covered pins is permitted, which allows Go to check a ferry
 * connection; extract polygons never establish that the actual graph connects.
 */
export function planRegionalExtracts(index: unknown, points: readonly Coord[]): RegionalExtract[] {
  if (points.length < 2 || points.length > 512 ||
      points.some(([lon, lat]) => !(lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90))) {
    throw new RegionalCoverageError('unsupported')
  }
  const regions = parseCatalog(index)
  const selected = new Map<string, RegionalExtract>()
  const find = (point: Point) => regions.find((region) => regionContains(point, region))
  const add = (point: Point, required = false) => {
    let region = find(point)
    // A coastal pin can sit just outside the published land polygon and still
    // have a nearby routable endpoint. Leave the final decision to the graph.
    if (required && !region) {
      for (let step = 0; step < 8 && !region; step++) {
        region = find(destinationPointMeters(...point, (step * Math.PI) / 4, pinMarginM))
      }
    }
    if (!region) {
      if (required) throw new RegionalCoverageError('unsupported')
      return
    }
    selected.set(region.extract.id, region.extract)
    if (selected.size > MAX_REGIONAL_EXTRACTS) throw new RegionalCoverageError('too-many')
  }
  const lengths = points.slice(1).map(([lon, lat], index) =>
    fastHaversineMeters(points[index][0], points[index][1], lon, lat))
  if (lengths.reduce((sum, length) => sum + length, 0) > ROUTE_LEG_LIMIT_M) {
    throw new RegionalCoverageError('too-many')
  }

  for (const [lon, lat] of points) add([lon, lat], true)
  for (const [i, length] of lengths.entries()) {
    const [lon, lat] = points[i]
    const [endLon, endLat] = points[i + 1]
    const bearing = bearingRadians(lon, lat, endLon, endLat)
    const steps = Math.ceil(length / corridorStepM)
    for (let j = 0; j <= steps; j++) {
      const point = j === 0 ? [lon, lat] as Point :
        j === steps ? [endLon, endLat] as Point : destinationPointMeters(lon, lat, bearing, length * j / steps)
      if (j > 0 && j < steps) add(point)
      const heading = j === steps && j > 0 ? bearingRadians(endLon, endLat, lon, lat) + Math.PI :
        j > 0 ? bearingRadians(...point, endLon, endLat) : bearing
      for (const angle of [heading - Math.PI / 2, heading + Math.PI / 2]) {
        add(destinationPointMeters(...point, angle, corridorRadiusM / 2))
        add(destinationPointMeters(...point, angle, corridorRadiusM))
      }
    }
    add(destinationPointMeters(lon, lat, bearing + Math.PI, corridorRadiusM))
    add(destinationPointMeters(endLon, endLat, bearingRadians(endLon, endLat, lon, lat) + Math.PI, corridorRadiusM))
  }
  return [...selected.values()]
}
