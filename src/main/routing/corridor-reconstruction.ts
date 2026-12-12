import { geojsonRbush, lineString } from '@turf/turf'
import { computeDistanceAlongRouteMeters, computeGeodesicLengthMeters, fastHaversineMeters,
  interpolateRouteCoordinate, pointToSegmentMeters } from '../../shared/geo'
import type { Coord } from '../../shared/types'
import { distanceSamples } from './local-route-review'
import { isTrueContraflowTags, parseTags, structureKind, taggedAccess, type StructureAuditRow } from './structure-access'

type Point = [number, number]
export type CorridorGuide = { point: Point; along: number }
const xy = (p: Coord): Point => [p[0], p[1]]
const gap = (a: Coord, b: Coord) => fastHaversineMeters(...xy(a), ...xy(b))

/** Samples measure disagreement only. Never send them as via points. */
export function divergentRuns(target: Coord[], reference: Coord[]) {
  const tree = geojsonRbush<GeoJSON.LineString, { i: number }>()
  tree.load(reference.slice(1).map((b, i) => lineString([reference[i], b], { i })))
  const length = computeGeodesicLengthMeters(target)
  const tolerance = Math.min(75, Math.max(18, length / 300))
  const samples = distanceSamples(target, Math.min(5000, Math.ceil(length / (tolerance * 0.7))))
  const step = length / samples.length
  const runs: { first: number; last: number }[] = []
  let missed = 0
  samples.forEach(([x, y], index) => {
    const dy = tolerance / 110000, dx = dy / Math.max(0.001, Math.cos(y * Math.PI / 180))
    const near = tree.search([x - dx, y - dy, x + dx, y + dy]).features.some(({ properties: { i } }) =>
      pointToSegmentMeters(x, y, ...xy(reference[i]), ...xy(reference[i + 1])) <= tolerance)
    if (near) return
    missed++
    const last = runs.at(-1)
    if (last && index - last.last <= 3) last.last = index
    else runs.push({ first: index, last: index })
  })
  return {
    missingM: missed * step,
    windows: runs.filter(r => (r.last - r.first + 1) * step >= 100)
      .sort((a, b) => (b.last - b.first) - (a.last - a.first))
      .map(({ first, last }) => {
        const mid = Math.floor((first + last) / 2), reach = Math.ceil(1500 / step)
        // A bounded, local graph probe centres on the interior of a real split.
        return { start: first * step, end: (last + 1) * step,
          probe: [xy(samples[Math.max(first, mid - reach)]), xy(samples[Math.min(last, mid + reach)])] }
      })
  }
}

/** Use the middle of a straight graph edge with three same-direction matches
 * to the provider line. No road tags, no guide. Stay clear of nodes and ramps. */
export function graphGuide(target: Coord[], window: { start: number; end: number },
  rows: readonly (StructureAuditRow | null)[], excluded: (point: Point) => boolean): CorridorGuide | undefined {
  let best: CorridorGuide | undefined, score = -Infinity
  const center = (window.start + window.end) / 2
  // Only project against this visit to the corridor. Another pass over the
  // same street later on a long trip must not change waypoint ordering.
  let alongM = 0
  const edges = geojsonRbush<GeoJSON.LineString, { index: number; along: number }>()
  for (let i = 1; i < target.length && alongM < window.end + 60; i++) {
    const offsetM = alongM
    alongM += gap(target[i - 1], target[i])
    if (alongM < window.start - 60 || alongM === offsetM) continue
    edges.insert(lineString([target[i - 1], target[i]], { index: i, along: offsetM }))
  }
  const locate = ([x, y]: Point) => {
    const dy = 10 / 110000, dx = dy / Math.max(0.001, Math.cos(y * Math.PI / 180))
    let error = Infinity, along = 0
    for (const { properties } of edges.search([x - dx, y - dy, x + dx, y + dy]).features) {
      const i = properties.index
      const hit = computeDistanceAlongRouteMeters([{ coordinates: [target[i - 1], target[i]] }], x, y)
      const distance = fastHaversineMeters(x, y, hit.snappedLon, hit.snappedLat)
      if (distance < error) { error = distance; along = properties.along + hit.distanceM }
    }
    return { error, along }
  }
  for (const row of rows) {
    if (!row || row.gradeUnknown) continue
    const tags = parseTags(row.tags)
    if (!/^(trunk|primary|secondary|tertiary|cycleway)$/.test(tags.get('highway') ?? '') ||
        taggedAccess(tags) || isTrueContraflowTags(row.tags) || structureKind(tags) ||
        tags.has('junction') || tags.get('route') === 'ferry' || tags.has('covered') ||
        Number(tags.get('layer') ?? 0) !== 0 || Number(tags.get('lanes')) >= 3 ||
        Number(tags.get('maxspeed')) >= 80 || row.nodeTags?.trim()) continue
    for (let i = 1; i < row.slice.length; i++) {
      const a = row.slice[i - 1], b = row.slice[i], length = gap(a, b)
      if (length < 60) continue
      const at = (f: number) => xy(interpolateRouteCoordinate(a, b, f))
      const point = at(0.5)
      if (excluded(point)) continue
      const { along, error } = locate(point)
      if (along < window.start || along > window.end || error > 9) continue
      const offset = Math.min(45, length / 3)
      const left = locate(at(0.5 - offset / length)), right = locate(at(0.5 + offset / length))
      const worst = Math.max(error, left.error, right.error)
      if (worst > 9 || Math.abs(along - left.along - offset) > 5 || Math.abs(right.along - along - offset) > 5) continue
      const quality = Math.min(160, length) - worst * 6 - 80 * Math.abs(along - center) / (window.end - window.start)
      if (quality > score) {
        score = quality
        best = { point, along }
      }
    }
  }
  return best
}
