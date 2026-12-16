import { alongTrack, isValidElevation } from '@shared/elevation-quality'
import { canResolvePlace, completedRouteParts, interpolateRouteCoordinate } from '@shared/geo'
import { isCyclingMode } from '@shared/route-choices'
import type { Coord, PrivacyZone, RouteLeg, RouteWaypoint } from '@shared/types'
import { terrainTileAllowed } from './terrain-view'

type Sample = { leg: number; index: number; base?: number; delta: number; remaining: number }
type Pixel = { sample: Sample; offset: number; weight: number }
export type ReadHeights = (url: string, signal: AbortSignal) => Promise<Float32Array>

// Terrarium pixels are cell centres. Z12 gives ~38 m at the equator.
function samplePixels(lon: number, lat: number) {
  const size = 4096 * 256
  const u = (lon + 180) / 360 * size - .5
  const v = Math.min(size - 1, Math.max(0, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * size / 2 - .5))
  const left = Math.floor(u), top = Math.floor(v)
  const pixels: { key: string; offset: number; weight: number }[] = []
  for (let j = top; j <= top + 1; j++) for (let i = left; i <= left + 1; i++) {
    const weight = (1 - Math.abs(u - i)) * (1 - Math.abs(v - j))
    if (weight <= 0) continue
    const x = (i + size) % size
    pixels.push({ key: 'dem-shared://12/' + (x >> 8) + '/' + (j >> 8), offset: (j % 256) * 256 + x % 256, weight })
  }
  return pixels
}

const estimated = new WeakSet<Coord>()
export const terrainSample = (coord: Coord) => estimated.has(coord)

function resample(leg: RouteLeg, limit: number) {
  const line = leg.coordinates
  const targets = completedRouteParts(leg).filter(p => p.source === 'amap-cycling' &&
    !p.gradeCorrected && !p.gradeUnknown && !p.ferry)
  if (!targets.length) return leg
  const d = alongTrack(line)
  const grid = new Map<number, number[]>()
  for (const p of targets) {
    const from = p.startIndex, to = p.endIndex, span = d[to] - d[from]
    if (span < 2 || !line.slice(from, to + 1).some(c => c[2] === undefined)) continue
    const step = Math.max(12, 40075016.686 / (4096 * 256) * Math.cos(line[from][1] * Math.PI / 180))
    const n = Math.min(limit, Math.max(1, Math.round(span / step)))
    let edge = from + 1
    for (let i = 1; i < n; i++) {
      const at = d[from] + span * i / n
      while (edge < to && d[edge] < at) edge++
      if (d[edge] - at < .25 || at - d[edge - 1] < .25 ||
          (line[edge - 1][2] !== undefined && line[edge][2] !== undefined)) continue
      const times = grid.get(edge) ?? []
      times.push((at - d[edge - 1]) / (d[edge] - d[edge - 1]))
      grid.set(edge, times)
    }
    limit -= n
    if (limit <= 0) break
  }
  if (!grid.size) return leg
  const indices: number[] = []
  const coordinates: Coord[] = []
  for (const [i, point] of line.entries()) {
    for (const t of grid.get(i) ?? []) coordinates.push(interpolateRouteCoordinate(line[i - 1], point, t))
    indices.push(coordinates.length)
    coordinates.push(point)
  }
  return { ...leg, coordinates, parts: leg.parts?.map(p => ({ ...p,
    startIndex: indices[p.startIndex], endIndex: indices[p.endIndex] })),
    mergedBreaks: leg.mergedBreaks?.map(i => indices[i]) }
}

/** A display-only copy. Never put ground samples into a routing candidate, export or draft. */
export async function terrainProfile(
  legs: RouteLeg[], stops: RouteWaypoint[], zones: PrivacyZone[] | undefined,
  read: ReadHeights, signal: AbortSignal
): Promise<RouteLeg[] | undefined> {
  if (!zones || signal.aborted || !legs.some(l => l.parts?.some(p => p.source === 'amap-cycling'))) return
  const requests = new Map<string, Pixel[]>()
  const allowed = new Map<string, boolean>()
  const permitted = (key: string) => {
    if (!allowed.has(key)) allowed.set(key, terrainTileAllowed(key, zones, false))
    return allowed.get(key)
  }
  const protectedLeg = (l: RouteLeg) => zones.length && (
    [stops[l.fromIndex], stops[l.toIndex]].some(p => p && !canResolvePlace([p.lon, p.lat], zones)) ||
    l.viaCoords?.some(p => !canResolvePlace(p, zones)))
  let remaining = 32768
  const views = legs.map(l => {
    if (remaining <= 0 || !isCyclingMode(l.mode) || protectedLeg(l)) return l
    const view = resample(l, Math.min(8192, remaining))
    remaining -= view.coordinates.length - l.coordinates.length
    return view
  })
  for (const [leg, l] of views.entries()) {
    if (!isCyclingMode(l.mode) || protectedLeg(l)) continue
    const parts = completedRouteParts(l)
    const eligible = new Set<number>()
    for (const p of parts) {
      if (p.source !== 'amap-cycling' || p.ferry || p.gradeUnknown || p.gradeCorrected) continue
      for (let i = p.startIndex; i <= p.endIndex; i++) {
        if (l.coordinates[i][2] === undefined) eligible.add(i)
      }
    }
    for (const p of parts) {
      if (p.ferry || p.gradeUnknown || p.gradeCorrected) {
        eligible.delete(p.startIndex)
        eligible.delete(p.endIndex)
      }
    }
    for (const index of eligible) {
      const [lon, lat] = l.coordinates[index]
      if (!canResolvePlace([lon, lat], zones) || Math.abs(lat) > 85.05112878) continue
      const pixels = samplePixels(lon, lat)
      if (!pixels.every(p => permitted(p.key))) continue
      const sample: Sample = { leg, index, remaining: pixels.length, delta: 0 }
      for (const { key, offset, weight } of pixels) {
        let group = requests.get(key)
        if (!group) requests.set(key, group = [])
        group.push({ sample, offset, weight })
      }
    }
  }
  if (!requests.size) return
  const result = legs.slice(), queue = requests.entries()
  const consume = async () => {
    for (const [key, samples] of queue) {
      if (signal.aborted) return
      let tile: Float32Array
      try { tile = await read(key, signal) } catch { continue }
      if (tile.length !== 256 * 256 || signal.aborted) continue
      for (const { sample, offset, weight } of samples) {
        if (!isValidElevation(tile[offset])) continue
        sample.base ??= tile[offset]
        sample.delta += (tile[offset] - sample.base) * weight
        if (--sample.remaining) continue
        const { leg, index } = sample
        if (legs[leg] === result[leg]) result[leg] = { ...views[leg], coordinates: views[leg].coordinates.slice() }
        const line = result[leg].coordinates
        line[index] = [line[index][0], line[index][1], sample.base + sample.delta]
        estimated.add(line[index])
      }
    }
  }
  await Promise.all([consume(), consume(), consume()])
  if (!signal.aborted && result.some((l, i) => l !== legs[i])) return result
}
