import { geojsonRbush, lineString } from '@turf/turf'
import { bearingRadians, computeDistanceAlongRouteMeters, computeGeodesicLengthMeters,
  fastHaversineMeters, pointToSegmentMeters } from '../../shared/geo'
import type { Coord } from '../../shared/types'
import { alongTrack, pointAtDistance } from '../../shared/elevation-quality'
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

function guideClass(row: StructureAuditRow | null) {
  if (!row || row.gradeUnknown || row.slice.length < 2 || row.nodeTags?.trim()) return
  const tags = parseTags(row.tags)
  const highway = tags.get('highway') ?? ''
  const facility = ['cycleway', 'cycleway:both', 'cycleway:right', 'cycleway:left']
    .some(key => /^(lane|track|protected_lane)$/.test(tags.get(key) ?? ''))
  if (!/^(trunk|primary|secondary|tertiary|cycleway|residential|unclassified)$/.test(highway) ||
      taggedAccess(tags) || isTrueContraflowTags(row.tags) || structureKind(tags) ||
      tags.has('junction') || tags.get('route') === 'ferry' || tags.has('covered') ||
      Number(tags.get('layer') ?? 0) !== 0 || (Number(tags.get('lanes')) >= 3 && !facility) ||
      Number(tags.get('maxspeed')) >= 80) return
  return { highway, ref: tags.get('ref'), name: tags.get('name'), tolerance: facility ? 15 : 9 }
}

function straightJoin(a: Coord[], b: Coord[]) {
  const last = a.at(-1)!, first = b[0]
  if (last[0] !== first[0] || last[1] !== first[1] || last[2] !== first[2]) return false
  const p = a.at(-2)!, q = b[1]
  if (gap(p, last) < 1 || gap(first, q) < 1) return false
  return Math.cos(bearingRadians(...xy(p), ...xy(last)) - bearingRadians(...xy(first), ...xy(q))) >= Math.SQRT1_2
}

function* guideRuns(rows: readonly (StructureAuditRow | null)[]) {
  let run: (NonNullable<ReturnType<typeof guideClass>> & { slice: Coord[] }) | undefined
  for (const row of rows) {
    const kind = guideClass(row)
    if (run && row && kind && run.highway === kind.highway && run.tolerance === kind.tolerance &&
        run.ref === kind.ref && run.name === kind.name && straightJoin(run.slice, row.slice)) {
      for (let i = 1; i < row.slice.length; i++) run.slice.push(row.slice[i])
      continue
    }
    if (run) yield run
    run = kind && row ? { ...kind, slice: row.slice.slice() } : undefined
  }
  if (run) yield run
}

/** Require 60 m of continuous, same-direction evidence on one audited road.
 * A change in vertex density must not turn that road into an unusable guide. */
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
    const dy = 16 / 110000, dx = dy / Math.max(0.001, Math.cos(y * Math.PI / 180))
    let error = Infinity, along = 0
    for (const { properties } of edges.search([x - dx, y - dy, x + dx, y + dy]).features) {
      const i = properties.index
      const hit = computeDistanceAlongRouteMeters([{ coordinates: [target[i - 1], target[i]] }], x, y)
      const distance = fastHaversineMeters(x, y, hit.snappedLon, hit.snappedLat)
      if (distance < error) { error = distance; along = properties.along + hit.distanceM }
    }
    return { error, along }
  }
  for (const { slice, tolerance } of guideRuns(rows)) {
    const d = alongTrack(slice), end = d.length - 1
    if (d[end] < 60) continue
    const at = (m: number) => xy(pointAtDistance(slice, d, 0, end, m))
    let previous = -1
    for (let i = 1; i < slice.length; i++) {
      const length = d[i] - d[i - 1]
      if (length < 1) continue
      const middle = Math.max(30, Math.min(d[end] - 30, (d[i - 1] + d[i]) / 2))
      if (middle === previous) continue
      previous = middle
      const half = Math.min(middle, d[end] - middle)
      const point = at(middle)
      if (excluded(point)) continue
      const { along, error } = locate(point)
      if (along < window.start || along > window.end || error > tolerance) continue
      const offset = Math.min(45, half)
      const left = locate(at(middle - offset)), right = locate(at(middle + offset))
      const worst = Math.max(error, left.error, right.error)
      if (worst > tolerance || Math.abs(along - left.along - offset) > 5 || Math.abs(right.along - along - offset) > 5) continue
      const quality = Math.min(160, 2 * half) - worst * 6 - 80 * Math.abs(along - center) / (window.end - window.start)
      if (quality > score) {
        score = quality
        best = { point, along }
      }
    }
  }
  return best
}
