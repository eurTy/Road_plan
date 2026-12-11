import {
  bearingRadians,
  computeGeodesicLengthMeters,
  fastHaversineMeters,
  interpolateRouteCoordinate,
  pointToSegmentMeters
} from '../../shared/geo'
import type { Coord, NogoPoint, RouteRiskSegment } from '../../shared/types'
import { structureClosures, type StructureClosure } from './structure-restrictions'

export interface StructureAuditRow {
  distM: number
  tags: string
  slice: Coord[]
}

type Access = NonNullable<RouteRiskSegment['access']>

const permitted = /^(yes|designated|permissive|official|public|discouraged)$/
const denied = /^(no|private|permit|customers|delivery|use_sidepath|use_cycleway|dismount|agricultural|forestry|military|psv|hov|emergency)$/
const mainRoad = /^(motorway|trunk|primary|secondary|tertiary)(_link)?$/
const pedestrianWay = /^(footway|pedestrian|steps)$/
const toleranceM = 20
const closeAlignmentM = 4
const matchPadding = 0.0004

export const officialStructureNogos: readonly NogoPoint[] = structureClosures.flatMap(
  ({ isolatedGate }) => isolatedGate ? [isolatedGate] : []
)

interface Bounds {
  west: number
  east: number
  south: number
  north: number
}

function bounds(points: readonly Coord[]): Bounds {
  const box = { west: Infinity, east: -Infinity, south: Infinity, north: -Infinity }
  for (const [lon, lat] of points) {
    box.west = Math.min(box.west, lon)
    box.east = Math.max(box.east, lon)
    box.south = Math.min(box.south, lat)
    box.north = Math.max(box.north, lat)
  }
  return box
}

function boxesOverlap(a: Bounds, b: Bounds): boolean {
  return a.west <= b.east + matchPadding && a.east >= b.west - matchPadding &&
    a.south <= b.north + matchPadding && a.north >= b.south - matchPadding
}

const closures = structureClosures.map((closure) => ({
  closure,
  box: bounds(closure.axes.flat()),
  segments: closure.axes.flatMap((axis) => axis.slice(1).map((b, i) => {
    const a = axis[i]
    return { a, b, heading: bearingRadians(a[0], a[1], b[0], b[1]), box: bounds([a, b]) }
  }))
}))

export function parseTags(value: string): Map<string, string> {
  // Values such as bicycle:conditional contain whitespace and more than one time rule.
  return new Map([...value.matchAll(/(?:^|\s)([\w:]+)=(.*?)(?=\s+[\w:]+=|$)/g)]
    .map(([, key, data]) => [key, data.trim()]))
}

export function structureKind(tags: Map<string, string>): StructureClosure['kind'] | undefined {
  const tunnel = tags.get('tunnel')
  if (tunnel && tunnel !== 'no' && tunnel !== 'culvert') return 'tunnel'
  const bridge = tags.get('bridge')
  if (bridge && bridge !== 'no') return 'bridge'
}

function permission(value: string): boolean | undefined {
  if (denied.test(value)) return false
  if (permitted.test(value)) return true
}

function taggedAccess(tags: Map<string, string>): Access | undefined {
  const highway = tags.get('highway') ?? ''
  if (/^motorway(_link)?$/.test(highway) || tags.get('motorroad') === 'yes') return 'prohibited'
  const direction = tags.get('reversedirection') === 'yes' ? 'backward' : 'forward'
  const keys = ['bicycle', 'vehicle', 'access'].flatMap((key) => [key + ':' + direction, key])
  const baseKey = keys.find((key) => tags.has(key))
  const base = baseKey && tags.get(baseKey)
  const basePermission = base ? permission(base) : pedestrianWay.test(highway) ? undefined : true
  for (const key of keys) {
    const conditional = tags.get(key + ':conditional')
    if (conditional) {
      const clauses = [...conditional.matchAll(/(?:^|;)\s*([\w]+)\s*@/g)]
      if (!clauses.length || clauses.some(([, value]) => permission(value) !== basePermission ||
        permission(value) === undefined)) return 'unverified'
    }
    if (key === baseKey) break
  }
  if (basePermission === false) return 'prohibited'
  if ((base && basePermission === undefined) || (pedestrianWay.test(highway) && !basePermission)) return 'unverified'
}

type PreparedClosure = typeof closures[number]

function overlappingCarriageway(route: Coord[], prepared: PreparedClosure, distanceM: number): Coord[] | undefined {
  if (!boxesOverlap(bounds(route), prepared.box)) return
  const coordinates: Coord[] = []
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1]
    const b = route[i]
    const box = bounds([a, b])
    const heading = bearingRadians(a[0], a[1], b[0], b[1])
    const candidates = prepared.segments.filter((line) =>
      boxesOverlap(box, line.box) && Math.abs(Math.cos(heading - line.heading)) >= Math.SQRT1_2)
    if (!candidates.length) continue
    const length = fastHaversineMeters(a[0], a[1], b[0], b[1])
    if (length === 0) continue
    const steps = Math.ceil(length / toleranceM)
    for (let j = 0; j < steps; j++) {
      const [lon, lat] = interpolateRouteCoordinate(a, b, (j + 0.5) / steps)
      if (!candidates.some(({ a, b }) => pointToSegmentMeters(lon, lat, a[0], a[1], b[0], b[1]) <= distanceM)) continue
      const start = j === 0 ? a : interpolateRouteCoordinate(a, b, j / steps)
      const end = j + 1 === steps ? b : interpolateRouteCoordinate(a, b, (j + 1) / steps)
      const last = coordinates.at(-1)
      if (last && last[0] === start[0] && last[1] === start[1]) coordinates.push(end)
      else if (!last) coordinates.push(start, end)
      else return coordinates
    }
  }
  return coordinates.length > 1 ? coordinates : undefined
}

function rowRisk(row: StructureAuditRow, relevant: PreparedClosure[]): RouteRiskSegment | undefined {
  const tags = parseTags(row.tags)
  // A surface sailing does not use the tunnel or bridge carriageway below/above it.
  // Its own bicycle/boarding restrictions are checked from the ferry edge.
  if (tags.get('route') === 'ferry') return
  const kind = structureKind(tags)
  const highway = tags.get('highway')
  // A policy for a motor carriageway does not extend to a mapped cycleway beside it.
  if (!highway || mainRoad.test(highway)) {
    for (const candidate of relevant) {
      const { closure } = candidate
      if (kind && kind !== closure.kind) continue
      const sameRoadClass = highway === closure.roadClass
      // A nearby road of a different class can be the ground-level approach or a parallel link.
      const coordinates = overlappingCarriageway(row.slice, candidate, sameRoadClass || !highway ? toleranceM : closeAlignmentM)
      if (!coordinates) continue
      const identified = kind === closure.kind && sameRoadClass
      return {
        kind: closure.kind,
        access: identified ? 'prohibited' : 'unverified',
        label: identified ? closure.name + '机动车主线禁止骑行' : closure.name + '附近的行驶车道待核实',
        sourceUrl: closure.sourceUrl,
        coordinates,
        distanceM: Math.round(computeGeodesicLengthMeters(coordinates))
      }
    }
  }
  if (!kind) return
  const access = taggedAccess(tags)
  if (!access) return
  const label = kind === 'bridge' ? '桥梁' : '隧道'
  return {
    kind,
    access,
    label: label + (access === 'prohibited' ? '禁止骑行' : '骑行条件待核实'),
    coordinates: [...row.slice],
    distanceM: Math.round(row.distM)
  }
}

export function auditStructureAccess(rows: readonly (StructureAuditRow | null)[], route: Coord[]): RouteRiskSegment[] {
  const routeBox = bounds(route)
  const relevant = closures.filter(({ box }) => boxesOverlap(routeBox, box))
  const risks: RouteRiskSegment[] = []
  let previous: RouteRiskSegment | undefined
  for (const row of rows.length > 0 ? rows : [{ distM: 0, tags: '', slice: route }]) {
    const risk = row ? rowRisk(row, relevant) : undefined
    if (risk) {
      const end = previous?.coordinates.at(-1)
      const start = risk.coordinates[0]
      if (previous?.label === risk.label && previous.sourceUrl === risk.sourceUrl && end &&
          end[0] === start[0] && end[1] === start[1]) {
        previous.coordinates.push(...risk.coordinates.slice(1))
        previous.distanceM += risk.distanceM
        continue
      }
      risks.push(risk)
    }
    previous = risk
  }
  return risks
}

export type ReviewCrossing = Pick<RouteRiskSegment, 'label' | 'coordinates'> & { kind: 'bridge' | 'tunnel'; replacementOnly?: boolean }

// A divided trunk can carry a permitted cycle lane or have a separately mapped frontage.
// Only flag concrete lane ambiguity for comparison. It does not establish an access restriction.
export function carriagewayReviewCrossings(rows: readonly (StructureAuditRow | null)[], checkReplacement = false): ReviewCrossing[] {
  const ways = rows.map((row) => row && parseTags(row.tags))
  const dividedArterial = (tags: Map<string, string> | null | undefined) =>
    /^(trunk|primary)(_link)?$/.test(tags?.get('highway') ?? '') && /^(yes|1|true|-1)$/.test(tags?.get('oneway') ?? '')
  const connected = (a: Coord | undefined, b: Coord | undefined) => a && b && a[0] === b[0] && a[1] === b[1]
  const crossings: ReviewCrossing[] = []
  let run: ReviewCrossing | undefined
  let evidence = ''
  const flush = () => {
    // Joined structure length is a review trigger on a divided motor arterial
    // with no bicycle facility. It never establishes prohibition or even that
    // a river lies below (a long urban viaduct has the same road tags).
    if (run && !evidence) {
      const length = computeGeodesicLengthMeters(run.coordinates)
      if (length >= 900) evidence = '长距离单向干线，路网未标明骑行通道'
      else if (checkReplacement && length >= 120) {
        evidence = '绕行改经单向干线，骑行入口待核对'
        run.replacementOnly = true
      }
    }
    if (run && evidence) {
      const name = run.kind === 'bridge' ? '桥梁' : '隧道'
      run.label = `${name}骑行车道待核对 · ${evidence}`
      crossings.push(run)
    }
    run = undefined
    evidence = ''
  }
  for (const [i, row] of rows.entries()) {
    const tags = ways[i]
    const kind = tags && structureKind(tags)
    if (!row || !tags || !kind || taggedAccess(tags)) { flush(); continue }
    const direction = tags.get('reversedirection') === 'yes' ? 'backward' : 'forward'
    const side = direction === 'forward' ? 'right' : 'left'
    const facility = tags.get('cycleway:' + side) ?? tags.get('cycleway:both') ?? tags.get('cycleway') ?? ''
    if ((!dividedArterial(tags) && facility !== 'separate') ||
        permitted.test(tags.get('bicycle:' + direction) ?? tags.get('bicycle') ?? '') ||
        /^(yes|lane|track|shared_lane|share_busway|shoulder|designated)$/.test(facility)) { flush(); continue }
    if (run?.kind !== kind || !connected(run.coordinates.at(-1), row.slice[0])) flush()
    if (run) run.coordinates.push(...row.slice.slice(1))
    else run = { kind, coordinates: [...row.slice], label: '' }

    const adjacentTags = [
      connected(rows[i - 1]?.slice.at(-1), row.slice[0]) && ways[i - 1],
      tags,
      connected(row.slice.at(-1), rows[i + 1]?.slice[0]) && ways[i + 1]
    ]
    if (facility === 'separate') evidence = '路网标有独立车道，需核对入口'
    else if (!evidence && adjacentTags.some((way) => way && way.get('highway') === tags.get('highway') &&
        dividedArterial(way) && Number(way.get('lanes')) >= 3)) {
      evidence = '单向多车道干线，路网未标明骑行车道'
    }
  }
  flush()
  return crossings
}

export function structureRetryNogos(risks: RouteRiskSegment[]): NogoPoint[] {
  return risks.filter(({ access }) => access === 'prohibited').slice(0, 12).flatMap((risk, i) => {
    const coordinates = risk.coordinates
    const middle = Math.floor(coordinates.length / 2)
    if (!middle) return []
    const [lon, lat] = interpolateRouteCoordinate(coordinates[middle - 1], coordinates[middle], 0.5)
    return [{ id: 'structure-access-' + i, lon, lat, radiusM: 6 }]
  })
}
