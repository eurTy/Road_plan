import { fastHaversineMeters, interpolateRouteCoordinate } from '../../shared/geo'
import type { Coord, RouteGeometry } from '../../shared/types'
import { parseTags, structureKind, type StructureAuditRow } from './structure-access'

export type AuditedGeometry = RouteGeometry & { auditRows?: readonly (StructureAuditRow | null)[] }
type PathEvidence = Pick<AuditedGeometry, 'coordinates' | 'auditRows' | 'parts' | 'risks'>
type Comparison = { kind: 'same' | 'near' } | { kind: 'different'; point?: Coord }
const same: Comparison = { kind: 'same' }
const nearby: Comparison = { kind: 'near' }
type RoadFacts = {
  structure?: string; layer?: string; protectedCycleway?: boolean; motorCarriageway?: boolean
  restriction?: string; ferry?: boolean
}
interface Profile {
  coords: Coord[]
  along: number[]
  unique: Map<string, number>
  edges: RoadFacts[]
}
// These tolerances apply locally between shared graph nodes. A long shared approach
// never dilutes a different crossing or a turn onto another street.
const SAME_TRACE_M = 4
const MIN_BRANCH_M = 650
export const MIN_MEANINGFUL_SAVING_M = 500
const empty: RoadFacts = {}
const profiles = new WeakMap<PathEvidence, Profile>()
const xyKey = (p: Coord) => p[0] + ',' + p[1]
const gap = (a: Coord, b: Coord) => fastHaversineMeters(a[0], a[1], b[0], b[1])

function facts(tags: Map<string, string>): RoadFacts {
  const highway = tags.get('highway')
  const direction = tags.get('reversedirection') === 'yes' ? 'backward' : 'forward'
  const bicycle = tags.get('bicycle:' + direction) ?? tags.get('bicycle')
  const side = direction === 'forward' ? 'right' : 'left'
  const facility = tags.get('cycleway:' + side) ?? tags.get('cycleway:both') ?? tags.get('cycleway')
  return {
    structure: structureKind(tags), layer: tags.get('layer') ?? tags.get('level'),
    protectedCycleway: highway === 'cycleway' || (highway === 'path' && bicycle === 'designated') || facility === 'track',
    motorCarriageway: /^(?:trunk|primary|secondary|tertiary)(?:_link)?$/.test(highway ?? '')
  }
}

function geometryProfile(path: PathEvidence, knownEdges?: RoadFacts[]): Profile {
  const previous = profiles.get(path)
  if (previous) return previous
  const coords = path.coordinates, along = [0], unique = new Map<string, number>()
  let edges = knownEdges
  if (!edges) {
    const byEnd = new Map<Coord, RoadFacts>()
    const byTags = new Map<string, RoadFacts>()
    for (const row of path.auditRows ?? []) {
      if (!row) continue
      let info = byTags.get(row.tags)
      if (!info) {
        info = facts(parseTags(row.tags))
        byTags.set(row.tags, info)
      }
      // BRouter's audit rows contain the actual vertices of the solved geometry.
      for (const end of row.slice.slice(1)) byEnd.set(end, info)
    }
    edges = coords.map((c) => byEnd.get(c) ?? empty)
    for (const part of path.parts ?? []) {
      if (!part.ferry) continue
      for (let i = part.startIndex + 1; i <= part.endIndex && i < edges.length; i++) {
        edges[i] = { ...edges[i], ferry: true }
      }
    }
    const riskEdges = new Map<string, string>()
    for (const r of path.risks ?? []) {
      if (!r.access && r.kind !== 'contraflow') continue
      for (let i = 1; i < r.coordinates.length; i++) {
        riskEdges.set(xyKey(r.coordinates[i - 1]) + '/' + xyKey(r.coordinates[i]), r.kind + '/' + (r.access ?? 'contraflow'))
      }
    }
    if (riskEdges.size) for (let i = 1; i < coords.length; i++) {
      const restriction = riskEdges.get(xyKey(coords[i - 1]) + '/' + xyKey(coords[i]))
      if (restriction) edges[i] = { ...edges[i], restriction }
    }
  }
  for (let i = 0; i < coords.length; i++) {
    const key = xyKey(coords[i])
    unique.set(key, unique.has(key) ? -1 : i)
    if (i) along.push(along[i - 1] + gap(coords[i - 1], coords[i]))
  }
  const profile = { coords, along, unique, edges }
  profiles.set(path, profile)
  return profile
}

/** Retain graph evidence in the main process after endpoint normalization. */
export function retainRoadEvidence(input: AuditedGeometry, normalized: RouteGeometry): void {
  geometryProfile(normalized, geometryProfile(input).edges)
}

const accessDifference = (a: RoadFacts, b: RoadFacts) => !!a.ferry !== !!b.ferry || a.restriction !== b.restriction
const differentDeck = (a: RoadFacts, b: RoadFacts) => a.structure && b.structure &&
  (a.structure !== b.structure || (a.layer !== undefined && b.layer !== undefined && a.layer !== b.layer))
const protectedFromTraffic = (a: RoadFacts, b: RoadFacts) => a.protectedCycleway && !b.protectedCycleway && b.motorCarriageway

function fractionAbove(a: number, b: number, threshold: number): number {
  const low = Math.min(a, b), high = Math.max(a, b)
  if (low >= threshold) return 1
  if (high <= threshold) return 0
  return (high - threshold) / (high - low)
}

function interval(a: Profile, startA: number, endA: number, b: Profile, startB: number, endB: number): Comparison {
  if (endA === startA + 1 && endB === startB + 1) {
    const p = a.coords[startA], q = b.coords[startB], x = a.coords[endA], y = b.coords[endB]
    if (p[0] === q[0] && p[1] === q[1] && x[0] === y[0] && x[1] === y[1]) {
      const left = a.edges[endA], right = b.edges[endB]
      return accessDifference(left, right) || (differentDeck(left, right) && a.along[endA] - a.along[startA] >= 120)
        ? { kind: 'different', point: interpolateRouteCoordinate(p, x, 0.5) } : same
    }
  }
  const lengthA = a.along[endA] - a.along[startA], lengthB = b.along[endB] - b.along[startB]
  if (lengthA === 0 || lengthB === 0) return same
  const branchM = Math.max(lengthA, lengthB)
  let i = startA + 1, j = startB + 1, from = 0, previousGap = 0
  let outsideM = 0, wideM = 0, deckM = 0, protectedM = 0, maxGap = 0
  let furthest = a.coords[startA]
  while (i <= endA && j <= endB) {
    const nextA = (a.along[i] - a.along[startA]) / lengthA, nextB = (b.along[j] - b.along[startB]) / lengthB
    const to = Math.min(nextA, nextB)
    if (to > from) {
      const p = interpolateRouteCoordinate(a.coords[i - 1], a.coords[i],
        (to * lengthA + a.along[startA] - a.along[i - 1]) / (a.along[i] - a.along[i - 1]))
      const q = interpolateRouteCoordinate(b.coords[j - 1], b.coords[j],
        (to * lengthB + b.along[startB] - b.along[j - 1]) / (b.along[j] - b.along[j - 1]))
      const distance = gap(p, q)
      const left = a.edges[i], right = b.edges[j]
      if (accessDifference(left, right)) {
        const witness = interpolateRouteCoordinate(a.coords[i - 1], a.coords[i],
          ((from + to) * 0.5 * lengthA + a.along[startA] - a.along[i - 1]) / (a.along[i] - a.along[i - 1]))
        return { kind: 'different', point: witness }
      }
      const meters = (to - from) * branchM
      outsideM += meters * fractionAbove(previousGap, distance, 25)
      wideM += meters * fractionAbove(previousGap, distance, 50)
      if (differentDeck(left, right)) deckM += meters
      if (protectedFromTraffic(left, right) || protectedFromTraffic(right, left)) {
        protectedM += meters * fractionAbove(previousGap, distance, 2)
      }
      if (maxGap < distance) { maxGap = distance; furthest = p }
      previousGap = distance
      from = to
    }
    if (nextA <= to) i++
    if (nextB <= to) j++
  }
  // Assess the departure and rejoin, even on a very long leg. Road labels and
  // bicycle=yes versus an unset tag do not make a short approach a new choice.
  if (deckM >= 120 || protectedM >= 350 || (branchM >= MIN_BRANCH_M &&
      ((wideM >= 400 && maxGap >= 70) || (Math.min(lengthA, lengthB) >= 400 &&
        Math.abs(lengthA - lengthB) >= Math.max(MIN_MEANINGFUL_SAVING_M, 0.12 * Math.min(lengthA, lengthB)) && outsideM >= 200)))) {
    return { kind: 'different', point: furthest }
  }
  return maxGap > SAME_TRACE_M ? nearby : same
}

export function compareRoutePaths(left: PathEvidence, right: PathEvidence): Comparison {
  const a = geometryProfile(left), b = geometryProfile(right)
  if (a.coords.length < 2 || b.coords.length < 2) return { kind: 'different' }
  let startA = 0, startB = 0, result: Comparison = same
  for (let i = 1; i < a.coords.length; i++) {
    let j = b.coords.length - 1
    if (i < a.coords.length - 1) {
      const key = xyKey(a.coords[i])
      const match = b.unique.get(key)
      if (a.unique.get(key) !== i || match === undefined || match <= startB || match >= j) continue
      // A common intersection is not a rejoin if the riders immediately continue on different roads.
      if (xyKey(a.coords[i - 1]) !== xyKey(b.coords[match - 1]) && xyKey(a.coords[i + 1]) !== xyKey(b.coords[match + 1])) continue
      j = match
    }
    const match = interval(a, startA, i, b, startB, j)
    if (match.kind === 'different') return match
    if (match.kind === 'near') result = match
    startA = i
    startB = j
  }
  return result
}
