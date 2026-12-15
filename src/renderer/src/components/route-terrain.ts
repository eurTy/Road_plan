import { alongTrack, isValidElevation } from '@shared/elevation-quality'
import { canResolvePlace, completedRouteParts, interpolateRouteCoordinate } from '@shared/geo'
import { isCyclingMode } from '@shared/route-choices'
import type { Coord, PrivacyZone, RouteLeg, RouteWaypoint } from '@shared/types'
import { terrainTileAllowed } from './terrain-view'

type Sample = { leg: number; index: number; x: number; y: number }
export type ReadHeights = (url: string, signal: AbortSignal) => Promise<Float32Array>

// Terrarium pixels are cell centres. Z12 gives ~38 m at the equator.
function height(tile: Float32Array, x: number, y: number) {
  const u = Math.max(0, Math.min(255, x * 256 - .5)), v = Math.max(0, Math.min(255, y * 256 - .5))
  const i = Math.min(254, Math.floor(u)), j = Math.min(254, Math.floor(v)), k = j * 256 + i
  const a = tile[k], b = tile[k + 1], c = tile[k + 256], d = tile[k + 257]
  if (![a, b, c, d].every(isValidElevation)) return
  return (a + (b - a) * (u - i)) * (1 - v + j) + (c + (d - c) * (u - i)) * (v - j)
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
  if (zones.length && (stops.some(p => !canResolvePlace([p.lon, p.lat], zones)) ||
    legs.some(l => l.viaCoords?.some(p => !canResolvePlace(p, zones))))) return
  const requests = new Map<string, Sample[]>()
  let remaining = 32768
  const views = legs.map(l => {
    if (remaining <= 0 || !isCyclingMode(l.mode)) return l
    const view = resample(l, Math.min(8192, remaining))
    remaining -= view.coordinates.length - l.coordinates.length
    return view
  })
  for (const [leg, l] of views.entries()) {
    if (!isCyclingMode(l.mode)) continue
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
      if (!canResolvePlace([lon, lat], zones) || Math.abs(lat) > 85.05112878) return
      const u = (lon + 180) / 360 * 4096, v = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * 2048
      const x = Math.min(4095, Math.floor(u)), y = Math.max(0, Math.min(4095, Math.floor(v)))
      const key = 'dem-shared://12/' + x + '/' + y
      let group = requests.get(key)
      if (!group) {
        if (!terrainTileAllowed(key, zones, false)) return
        requests.set(key, group = [])
      }
      group.push({ leg, index, x: u - x, y: v - y })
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
      for (const { leg, index, x, y } of samples) {
        const z = height(tile, x, y)
        if (z === undefined) continue
        if (legs[leg] === result[leg]) result[leg] = { ...views[leg], coordinates: views[leg].coordinates.slice() }
        const line = result[leg].coordinates
        line[index] = [line[index][0], line[index][1], z]
        estimated.add(line[index])
      }
    }
  }
  await Promise.all([consume(), consume(), consume()])
  if (!signal.aborted && result.some((l, i) => l !== legs[i])) return result
}
