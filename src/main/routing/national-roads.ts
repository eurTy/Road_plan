import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'
import { geojsonRbush, lineString } from '@turf/turf'
import { bearingRadians, computeDistanceAlongRouteMeters, fastHaversineMeters, interpolateRouteCoordinate, pointToSegmentMeters } from '../../shared/geo'
import type { Coord } from '../../shared/types'
import { fetchWithProxy } from './net-fetch'

const TILEJSON_URL = 'https://tiles.openfreemap.org/planet'
const MAX_TILES = 16
const CACHE_DURATION_MS = 60 * 60 * 1000
const SNAP_RADIUS_M = 250
const SAMPLE_STEP_M = 40
const MAX_ROAD_GAP_M = 120
const MIN_REVIEW_EXTRA_M = 1000
const MIN_REVIEW_DETOUR_RATIO = 1.3
const MAX_REVIEW_ENDPOINT_SPAN_M = 30000

export interface NationalRoadLine {
  ref: string
  coordinates: [number, number][]
  oneway?: 1 | -1
}

export interface NationalRoadData {
  roads: NationalRoadLine[]
  toleranceM: number
}

type TileFetch = (url: string, options: RequestInit) => Promise<Response>

export interface NationalRoadSource {
  find(
    coordinates: Coord[],
    signal: AbortSignal,
    fetchTile: TileFetch
  ): Promise<NationalRoadData>
}

function tileExtent(coordinates: Coord[]) {
  let west = 180
  let east = -180
  let south = 90
  let north = -90
  for (const [lon, lat] of coordinates) {
    west = Math.min(lon, west)
    east = Math.max(lon, east)
    south = Math.min(lat, south)
    north = Math.max(lat, north)
  }
  // Include nearby roads at a tile boundary.
  const latPadding = SNAP_RADIUS_M / 111132
  const lonPadding = latPadding / Math.max(0.1, Math.cos((north * Math.PI) / 180))
  const tiles = []
  for (const z of [12, 11, 10, 9, 8]) {
    const size = 2 ** z
    const index = (value: number) => Math.max(0, Math.min(size - 1, Math.floor(value * size)))
    const x = (lon: number) => index((lon + 180) / 360)
    const y = (lat: number) => {
      const rad = (Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180
      return index((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2)
    }
    const minX = x(west - lonPadding)
    const maxX = x(east + lonPadding)
    const minY = y(north + latPadding)
    const maxY = y(south - latPadding)
    if ((maxX - minX + 1) * (maxY - minY + 1) > MAX_TILES) continue
    for (let col = minX; col <= maxX; col++) {
      for (let row = minY; row <= maxY; row++) tiles.push({ z, x: col, y: row })
    }
    break
  }
  return tiles
}

function readNationalRoads(bytes: ArrayBuffer, { x, y, z }: { x: number; y: number; z: number }): NationalRoadLine[] {
  const roads: NationalRoadLine[] = []
  const layers = new VectorTile(new PbfReader(bytes)).layers
  const layer = layers.transportation_name
  if (!layer) return roads
  const directions = new Map<number, 1 | -1>()
  const transport = layers.transportation
  if (transport) {
    for (let i = 0; i < transport.length; i++) {
      const { id, properties } = transport.feature(i)
      if (id !== undefined && (properties.oneway === 1 || properties.oneway === -1)) {
        directions.set(id, properties.oneway)
      }
    }
  }
  for (let i = 0; i < layer.length; i++) {
    const feature = layer.feature(i)
    const properties = feature.properties
    if (properties.class === 'motorway') continue
    const refs = [properties.ref, ...Object.entries(properties).flatMap(([key, ref]) => {
      const prefix = key.match(/^(route_\d+)_ref$/)?.[1]
      return prefix && properties[`${prefix}_network`] === 'CN:national' ? [ref] : []
    })]
    const names = new Set(refs.flatMap((ref) => typeof ref === 'string'
      ? (ref.toUpperCase().match(/\bG\s*\d{3}\b/g) ?? []).map((name) => name.replace(/\s/g, ''))
      : []))
    if (names.size === 0) continue
    const geometry = feature.toGeoJSON(x, y, z).geometry
    const lines = geometry.type === 'LineString' ? [geometry.coordinates]
      : geometry.type === 'MultiLineString' ? geometry.coordinates : []
    for (const line of lines) {
      if (line.length < 2) continue
      const coordinates = line.map(([lon, lat]): [number, number] => [lon, lat])
      const oneway = feature.id === undefined || lines.length !== 1 ? undefined : directions.get(feature.id)
      for (const name of names) roads.push({ ref: name, coordinates, oneway })
    }
  }
  return roads
}

export class NationalRoadTiles implements NationalRoadSource {
  private metadata?: { template: string; expires: number }
  private tiles = new Map<string, NationalRoadLine[]>()

  async find(coordinates: Coord[], signal: AbortSignal, fetchTile: TileFetch = fetchWithProxy): Promise<NationalRoadData> {
    const extent = tileExtent(coordinates)
    if (extent.length === 0) return { roads: [], toleranceM: 0 }
    const options = { signal, headers: { 'User-Agent': 'RoadPlanStudio/1.0 NationalRoads' } }
    if (!this.metadata || this.metadata.expires <= Date.now()) {
      const response = await fetchTile(TILEJSON_URL, options)
      if (!response.ok) return { roads: [], toleranceM: 0 }
      const { tiles } = await response.json() as { tiles?: string[] }
      const template = tiles?.[0]
      if (!template?.startsWith('https://tiles.openfreemap.org/planet/') ||
          !['{z}', '{x}', '{y}'].every((token) => template.includes(token))) {
        return { roads: [], toleranceM: 0 }
      }
      if (template !== this.metadata?.template) this.tiles.clear()
      this.metadata = { template, expires: Date.now() + CACHE_DURATION_MS }
    }
    const { template } = this.metadata
    const output = await Promise.all(extent.map(async (tile) => {
      const url = template.replace('{z}', String(tile.z)).replace('{x}', String(tile.x)).replace('{y}', String(tile.y))
      const cached = this.tiles.get(url)
      if (cached) return cached
      const response = await fetchTile(url, options)
      if (!response.ok) return []
      const roads = readNationalRoads(await response.arrayBuffer(), tile)
      if (this.tiles.size >= 128) {
        const first = this.tiles.keys().next().value
        if (first) this.tiles.delete(first)
      }
      this.tiles.set(url, roads)
      return roads
    }))
    // Country-scale labels are suitable for finding a numbered corridor. They
    // must not widen the carriageway tolerance enough to include another street.
    return { roads: output.flat(), toleranceM: Math.min(64, 16 * (2 ** (12 - extent[0].z))) }
  }
}

function buildRoadIndex(lines: NationalRoadLine[]) {
  const tree = geojsonRbush<GeoJSON.LineString, { line: number; start: number }>()
  const features = []
  for (const [line, { coordinates }] of lines.entries()) {
    for (let start = 0; start < coordinates.length - 1; start += 16) {
      features.push(lineString(coordinates.slice(start, start + 17), { line, start }))
    }
  }
  return tree.load(features)
}

const roadIndexes = new WeakMap<NationalRoadLine[], ReturnType<typeof buildRoadIndex>>()

function isNearRoad(point: Coord, lines: NationalRoadLine[], toleranceM: number, heading?: number): boolean {
  let tree = roadIndexes.get(lines)
  if (!tree) {
    tree = buildRoadIndex(lines)
    roadIndexes.set(lines, tree)
  }
  const [x, y] = point
  const dy = toleranceM / 110000, dx = dy / Math.cos(y * Math.PI / 180)
  for (const { properties: { line, start } } of tree.search([x - dx, y - dy, x + dx, y + dy]).features) {
    const { coordinates } = lines[line]
    for (let i = start + 1; i <= start + 16 && i < coordinates.length; i++) {
      const a = coordinates[i - 1]
      const b = coordinates[i]
      if (pointToSegmentMeters(point[0], point[1], a[0], a[1], b[0], b[1]) > toleranceM) continue
      if (heading === undefined ||
          Math.abs(Math.cos(heading - bearingRadians(a[0], a[1], b[0], b[1]))) >= Math.SQRT1_2) return true
    }
  }
  return false
}

export function nationalRoadsBetweenWaypoints(
  waypoints: [number, number][],
  roads: NationalRoadLine[]
): Map<string, NationalRoadLine[]>[] {
  const grouped = new Map<string, NationalRoadLine[]>()
  for (const road of roads) {
    const matching = grouped.get(road.ref)
    if (matching) matching.push(road)
    else grouped.set(road.ref, [road])
  }
  const nearby = waypoints.map((point) => new Map([...grouped].filter(([, lines]) =>
    isNearRoad(point, lines, SNAP_RADIUS_M)
  )))
  return nearby.slice(1).map((end, i) => new Map([...nearby[i]].filter(([ref]) => end.has(ref))))
}

/** Choose a few numbered-road hints across a long start-to-finish corridor.
 * A city approach can be on a different road number. The tiles only suggest
 * places to try; the directed bicycle graph must connect all of them itself. */
export function longNationalRoadGuides(from: [number, number], to: [number, number], roads: NationalRoadLine[]): [number, number][] {
  const distanceM = fastHaversineMeters(...from, ...to)
  const intervals = Math.min(6, Math.ceil(distanceM / 35000))
  if (intervals < 3 || !roads.length) return []
  const heading = bearingRadians(...from, ...to)
  const reachM = Math.min(25000, distanceM / 6)
  const guides: [number, number][] = []
  let lastRef: string | undefined
  let lastProgress = 0
  for (let i = 0; i <= intervals; i++) {
    const sample = interpolateRouteCoordinate(from, to, i / intervals)
    const endpoint = i === 0 || i === intervals
    let best: { point: [number, number]; ref: string; score: number; progress: number } | undefined
    for (const road of roads) {
      const match = computeDistanceAlongRouteMeters([{ coordinates: road.coordinates }], sample[0], sample[1])
      if (!match.segmentEndIndex) continue
      const a = road.coordinates[match.segmentEndIndex - 1], b = road.coordinates[match.segmentEndIndex]
      if (!endpoint && road.oneway && road.oneway * Math.cos(bearingRadians(...a, ...b) - heading) < 0) continue
      const p: [number, number] = [match.snappedLon, match.snappedLat]
      const gap = fastHaversineMeters(sample[0], sample[1], ...p)
      if (gap > (endpoint ? Math.min(12000, reachM) : reachM)) continue
      const progress = computeDistanceAlongRouteMeters([{ coordinates: [from, to] }], ...p).distanceM
      if (!endpoint && (progress <= lastProgress + 1000 || progress >= distanceM - 1000)) continue
      const score = gap + (lastRef && road.ref !== lastRef ? 1500 : 0)
      if (!best || score < best.score) best = { point: p, ref: road.ref, score, progress }
    }
    if (!best) return []
    lastRef = best.ref
    if (!endpoint) {
      guides.push(best.point)
      lastProgress = best.progress
    }
  }
  return guides
}

function sampleRoute(coordinates: Coord[], structureEnds: ReadonlySet<Coord>) {
  const samples: { point: Coord; distanceM: number; structure: boolean; heading?: number }[] = [
    { point: coordinates[0], distanceM: 0, structure: false }
  ]
  let distanceM = 0
  for (let i = 1; i < coordinates.length; i++) {
    const start = coordinates[i - 1]
    const end = coordinates[i]
    const lengthM = fastHaversineMeters(start[0], start[1], end[0], end[1])
    const steps = Math.ceil(lengthM / SAMPLE_STEP_M)
    const structure = structureEnds.has(end)
    const heading = bearingRadians(start[0], start[1], end[0], end[1])
    for (let j = 1; j <= steps; j++) {
      const fraction = j / steps
      samples.push({
        point: interpolateRouteCoordinate(start, end, fraction), distanceM: distanceM + fraction * lengthM, structure, heading
      })
    }
    distanceM += lengthM
  }
  return samples
}

export function followedNationalRoad(
  coordinates: Coord[],
  roads: Map<string, NationalRoadLine[]>,
  toleranceM: number,
  structureEnds: ReadonlySet<Coord>,
  previousRef?: string
): string | undefined {
  if (coordinates.length < 2 || roads.size === 0) return
  const samples = sampleRoute(coordinates, structureEnds)
  const distanceM = samples[samples.length - 1].distanceM
  if (distanceM === 0) return
  const ordered = [...roads]
  if (previousRef && roads.has(previousRef)) {
    ordered.sort(([a], [b]) => Number(b === previousRef) - Number(a === previousRef))
  }
  for (const [ref, lines] of ordered) {
    let firstMatch = Infinity
    let lastMatch = -Infinity
    let structureM = 0
    for (const [i, sample] of samples.entries()) {
      if (sample.structure && i > 0) structureM += sample.distanceM - samples[i - 1].distanceM
      if (!isNearRoad(sample.point, lines, toleranceM, sample.heading)) continue
      firstMatch = Math.min(firstMatch, sample.distanceM)
      // Connect matching refs on either side of a bridge or tunnel whose road label is missing.
      if (lastMatch >= 0 && sample.distanceM - lastMatch - structureM > MAX_ROAD_GAP_M) break
      lastMatch = sample.distanceM
      structureM = 0
    }
    if (firstMatch <= SNAP_RADIUS_M && distanceM - lastMatch <= SNAP_RADIUS_M &&
        lastMatch - firstMatch >= Math.min(MAX_ROAD_GAP_M, distanceM / 2)) return ref
  }
}

export interface NationalRoadDetour {
  ref: string
  lines: NationalRoadLine[]
  coordinates: Coord[]
  excessOverDirectM: number
  toleranceM: number
}

export function findNationalRoadDetour(
  route: Coord[],
  roads: Map<string, NationalRoadLine[]>,
  toleranceM: number,
  structureEnds: ReadonlySet<Coord>
): NationalRoadDetour | undefined {
  if (route.length < 3 || roads.size === 0) return
  const samples = sampleRoute(route, structureEnds)
  let best: NationalRoadDetour | undefined
  for (const [ref, lines] of roads) {
    let previousMatch: (typeof samples)[number] | undefined
    let gap: Coord[] = []
    let offRoad = false
    for (const sample of samples) {
      if (!isNearRoad(sample.point, lines, toleranceM, sample.heading)) {
        if (previousMatch) gap.push(sample.point)
        offRoad ||= !sample.structure
        continue
      }
      const start = previousMatch
      previousMatch = sample
      const interior = gap
      gap = []
      const hasGroundGap = offRoad
      offRoad = false
      if (!start || interior.length === 0 || !hasGroundGap) continue
      const [from, to] = [start.point.slice(0, 2), sample.point.slice(0, 2)] as [[number, number], [number, number]]
      const directM = fastHaversineMeters(...from, ...to)
      const travelledM = sample.distanceM - start.distanceM
      const excessOverDirectM = travelledM - directM
      if (directM < SNAP_RADIUS_M || directM > MAX_REVIEW_ENDPOINT_SPAN_M ||
          excessOverDirectM < MIN_REVIEW_EXTRA_M || travelledM < directM * MIN_REVIEW_DETOUR_RATIO ||
          (best && best.excessOverDirectM >= excessOverDirectM)) continue
      const coordinates = [start.point, ...interior, sample.point]
      // Require a guide on the referenced road between the departure and rejoin points.
      if (nationalRoadGuides([from, to], lines, coordinates, toleranceM, new Set()).length === 0) continue
      best = { ref, lines, coordinates, toleranceM, excessOverDirectM }
    }
  }
  return best
}

export function nationalRoadGuides(
  [from, to]: [[number, number], [number, number]],
  lines: NationalRoadLine[],
  route: Coord[],
  toleranceM: number,
  structureEnds: ReadonlySet<Coord>
): [number, number][] {
  if (route.length < 2) return []
  const samples = sampleRoute(route, structureEnds)
  const gaps: { start: number; end: number; lengthM: number }[] = []
  let start = -1
  for (let i = 0; i <= samples.length; i++) {
    if (i < samples.length && !samples[i].structure && !isNearRoad(samples[i].point, lines, toleranceM, samples[i].heading)) {
      if (start < 0) start = i
    } else if (start >= 0) {
      const lengthM = samples[i - 1].distanceM - samples[start].distanceM
      if (lengthM >= MAX_ROAD_GAP_M) gaps.push({ start, end: i - 1, lengthM })
      start = -1
    }
  }
  const minimumSpan = Math.min(SNAP_RADIUS_M, fastHaversineMeters(from[0], from[1], to[0], to[1]) / 5)
  const largestGaps = gaps.sort((a, b) => b.lengthM - a.lengthM).slice(0, 3).sort((a, b) => a.start - b.start)
  const guides: [number, number][] = []
  for (const { start, end, lengthM } of largestGaps) {
    const [lon, lat] = samples[Math.floor((start + end) / 2)].point
    const [startLon, startLat] = samples[start].point
    const [endLon, endLat] = samples[end].point
    const heading = bearingRadians(startLon, startLat, endLon, endLat)
    let closest: [number, number] | undefined
    let departure = Infinity
    for (const { coordinates, oneway } of lines) {
      const { snappedLon, snappedLat, segmentEndIndex } = computeDistanceAlongRouteMeters([{ coordinates }], lon, lat)
      if (oneway && segmentEndIndex > 0) {
        const [aLon, aLat] = coordinates[segmentEndIndex - 1]
        const [bLon, bLat] = coordinates[segmentEndIndex]
        if (oneway * Math.cos(bearingRadians(aLon, aLat, bLon, bLat) - heading) < 0) continue
      }
      const distanceM = fastHaversineMeters(lon, lat, snappedLon, snappedLat)
      if (distanceM >= departure) continue
      closest = [snappedLon, snappedLat]
      departure = distanceM
    }
    if (!closest || departure > lengthM ||
        [from, to, ...guides].some(([lon, lat]) => fastHaversineMeters(lon, lat, closest[0], closest[1]) < minimumSpan)) continue
    const { distanceM } = computeDistanceAlongRouteMeters([{ coordinates: route }], closest[0], closest[1])
    if (distanceM < samples[start].distanceM - SAMPLE_STEP_M || distanceM > samples[end].distanceM + SAMPLE_STEP_M) continue
    guides.push(closest)
  }
  return guides
}
