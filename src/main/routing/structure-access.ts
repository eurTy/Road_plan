import { lineIntersect, lineString, nearestPointOnLine } from '@turf/turf'
import {
  bearingRadians,
  computeGeodesicLengthMeters,
  fastHaversineMeters,
  interpolateRouteCoordinate,
  pointToSegmentMeters
} from '../../shared/geo'
import type { Coord, NogoPoint, RouteRiskSegment } from '../../shared/types'
import { usesReviewedCrossing } from '../../shared/route-alignment'
import { structureClosures, type StructureClosure } from './structure-restrictions'

export interface StructureAuditRow {
  distM: number
  tags: string
  nodeTags?: string
  structureSlope?: number
  gradeUnknown?: true
  slice: Coord[]
}

type Access = NonNullable<RouteRiskSegment['access']>

const permitted = /^(yes|designated|permissive|official|public|discouraged)$/
const denied = /^(no|private|permit|customers|delivery|use_sidepath|use_cycleway|dismount|agricultural|forestry|military|psv|hov|emergency)$/
const mainRoad = /^(motorway|trunk|primary|secondary|tertiary)(_link)?$/
const toleranceM = 20
const closeAlignmentM = 4
// Road-graph coordinates can be rounded to microdegrees; adjoining carriageways can be only a few metres apart.
const sameAxisM = 1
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

export function taggedAccess(tags: Map<string, string>): Access | undefined {
  const highway = tags.get('highway') ?? ''
  if (/^(motorway(_link)?|steps)$/.test(highway) || /^(yes|true|1)$/.test(tags.get('motorroad') ?? '') ||
      tags.get('foot') === 'only') return 'prohibited'
  const pedestrianFacility = highway === 'pedestrian' || tags.get('footway') === 'sidewalk'
  const direction = tags.get('reversedirection') === 'yes' ? 'backward' : 'forward'
  const keys = ['bicycle', 'vehicle', 'access'].flatMap((key) => [key + ':' + direction, key])
  const baseKey = keys.find((key) => tags.has(key))
  const base = baseKey && tags.get(baseKey)
  const basePermission = base ? permission(base) : pedestrianFacility ? undefined : true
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
  if (basePermission === undefined) return 'unverified'
}

export function isTrueContraflowTags(tags: string): boolean {
  const bicycleOneway = /(?:^|\s)oneway:bicycle=(\S+)/.exec(tags)?.[1]
  if (!bicycleOneway && /\bcycleway(?::(?:left|right))?=opposite(?:_lane|_track)?\b/.test(tags)) return false
  const rev = /\breversedirection=yes\b/.test(tags)
  const direction = bicycleOneway ?? /(?:^|\s)oneway=(\S+)/.exec(tags)?.[1]
  if (direction === '-1' || direction === 'reverse') return !rev
  return rev && (direction !== undefined ? /^(yes|true|1)$/.test(direction) :
    /\bjunction=(?:roundabout|circular)\b/.test(tags))
}

type PreparedClosure = typeof closures[number]

function overlappingCarriageway(route: Coord[], prepared: PreparedClosure, distanceM: number, minHeadingCos = Math.SQRT1_2): Coord[] | undefined {
  if (!boxesOverlap(bounds(route), prepared.box)) return
  const coordinates: Coord[] = []
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1]
    const b = route[i]
    const box = bounds([a, b])
    const heading = bearingRadians(a[0], a[1], b[0], b[1])
    const candidates = prepared.segments.filter((line) =>
      boxesOverlap(box, line.box) && Math.abs(Math.cos(heading - line.heading)) >= minHeadingCos)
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

/** A ground street can cross a tunnel's projection at a shallow angle. Distinguish
 * this from an entrance or an untagged length of the restricted carriageway.
 * Keep the ambiguity if either approach remains on the axis, a portal is nearby,
 * a graph node joins the two lines, or the road travels along the structure. */
function crossesStructureAtGroundLevel(road: Coord[], overlap: Coord[], closure: StructureClosure): boolean {
  if (computeGeodesicLengthMeters(overlap) > 80) return false
  const roadLine = lineString(road), centre = overlap[Math.floor(overlap.length / 2)]
  const metres = { units: 'meters' as const }
  let crossed = false
  for (const axis of closure.axes) {
    const line = lineString(axis)
    if (nearestPointOnLine(line, centre, metres).properties.dist > toleranceM) continue
    const ends = [axis[0], axis.at(-1)!]
    if (ends.some((p) => fastHaversineMeters(p[0], p[1], centre[0], centre[1]) < 100) ||
        [road[0], road.at(-1)!].some((p) => nearestPointOnLine(line, p, metres).properties.dist < 12)) return false
    const hits = lineIntersect(roadLine, line).features
    if (hits.length !== 1) return false
    const hit = hits[0].geometry.coordinates as [number, number]
    if (fastHaversineMeters(...hit, centre[0], centre[1]) > 80) return false
    const i = nearestPointOnLine(roadLine, hit, metres).properties.index, j = nearestPointOnLine(line, hit, metres).properties.index
    const roadEdge = road.slice(i, i + 2), axisEdge = axis.slice(j, j + 2)
    if (roadEdge.length !== 2 || axisEdge.length !== 2) return false
    const nearHit = ([x, y]: Coord) => fastHaversineMeters(x, y, ...hit) <= 1
    if (roadEdge.some(nearHit) && axisEdge.some(nearHit)) return false
    const heading = ([a, b]: Coord[]) => bearingRadians(a[0], a[1], b[0], b[1])
    if (Math.abs(Math.sin(heading(roadEdge) - heading(axisEdge))) < Math.sin(Math.PI / 12)) return false
    crossed = true
  }
  return crossed
}

function rowRisk(row: StructureAuditRow, relevant: PreparedClosure[], neighbouringRoad: (closure: StructureClosure) => Coord[]): RouteRiskSegment | undefined {
  const tags = parseTags(row.tags)
  // A surface sailing does not use the tunnel or bridge carriageway below/above it.
  // Its own bicycle/boarding restrictions are checked from the ferry edge.
  if (tags.get('route') === 'ferry') return
  const kind = structureKind(tags)
  const highway = tags.get('highway')
  const access = taggedAccess(tags)
  let nearby: RouteRiskSegment | undefined
  // A policy for a motor carriageway does not extend to a mapped cycleway beside it.
  if (!highway || mainRoad.test(highway)) {
    for (const candidate of relevant) {
      const { closure } = candidate
      if (kind && kind !== closure.kind) continue
      const sameRoadClass = highway === closure.roadClass
      // A nearby road of a different class can be the ground-level approach or a parallel link.
      const coordinates = overlappingCarriageway(row.slice, candidate, sameRoadClass || !highway ? toleranceM : closeAlignmentM)
      if (!coordinates) continue
      if (!kind && highway && !sameRoadClass && !highway.endsWith('_link') && Number(tags.get('layer') ?? 0) === 0 &&
          !access && (crossesStructureAtGroundLevel(row.slice, coordinates, closure) ||
            crossesStructureAtGroundLevel(neighbouringRoad(closure), coordinates, closure))) continue
      const nearbyM = computeGeodesicLengthMeters(coordinates)
      if (kind === closure.kind && sameRoadClass) {
        const sameAxis = overlappingCarriageway(row.slice, candidate, sameAxisM, Math.cos(Math.PI / 12))
        const sharedM = sameAxis ? computeGeodesicLengthMeters(sameAxis) : 0
        if (sameAxis && sharedM >= nearbyM * 0.8) return {
          kind, access: 'prohibited', label: closure.name + '机动车主线禁止骑行', sourceUrl: closure.sourceUrl,
          coordinates: sameAxis, distanceM: Math.round(sharedM)
        }
      }
      nearby ??= { kind: closure.kind, access: 'unverified', label: closure.name + '附近的行驶车道待核实',
        sourceUrl: closure.sourceUrl, coordinates, distanceM: Math.round(nearbyM) }
    }
  }
  const riskKind = kind ?? nearby?.kind
  if (!riskKind || !access || (nearby && access !== 'prohibited')) return nearby
  const label = !kind ? '该路段' : kind === 'bridge' ? '桥梁' : '隧道'
  return {
    kind: riskKind,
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
  const ways = rows.length > 0 ? rows : [{ distM: 0, tags: '', slice: route }]
  for (const [index, row] of ways.entries()) {
    // The turn from a service street onto a surface arterial can split the
    // crossing into two WayTags rows exactly above the underground carriageway.
    const neighbouringRoad = (closure: StructureClosure) => {
      const line = [...row!.slice]
      for (const step of [-1, 1]) {
        let metres = 0
        for (let j = index + step; j >= 0 && j < ways.length && metres < 130; j += step) {
          const next = ways[j]
          if (!next) break
          const tags = parseTags(next.tags), highway = tags.get('highway') ?? ''
          if (!highway || highway === closure.roadClass || highway.endsWith('_link') || structureKind(tags) ||
              Number(tags.get('layer') ?? 0) !== 0 || taggedAccess(tags)) break
          const a = step < 0 ? next.slice.at(-1)! : line.at(-1)!, b = step < 0 ? line[0] : next.slice[0]
          if (a[0] !== b[0] || a[1] !== b[1]) break
          if (step < 0) line.unshift(...next.slice.slice(0, -1))
          else line.push(...next.slice.slice(1))
          metres += next.distM
        }
      }
      return line
    }
    const risk = row ? rowRisk(row, relevant, neighbouringRoad) : undefined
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

const explicitCycleAccess = /^(yes|designated|permissive|official|public)$/
const cycleFacility = /^(lane|track|shared_lane|share_busway|shoulder)$/
const dividedDirection = /^(yes|1|true|-1)$/

function hasCrossingCycleEvidence(tags: Map<string, string>, rawTags: string): boolean {
  if (taggedAccess(tags) || isTrueContraflowTags(rawTags)) return false
  const reversed = tags.get('reversedirection') === 'yes'
  const direction = reversed ? 'backward' : 'forward'
  if (explicitCycleAccess.test(tags.get('bicycle:' + direction) ?? tags.get('bicycle') ?? '') ||
      tags.get('highway') === 'cycleway' || tags.get('bicycle_road') === 'yes' || tags.get('cyclestreet') === 'yes') return true
  const side = reversed ? 'left' : 'right'
  const directionTag = (value: string | undefined) => value === undefined || value === 'no' ||
    (reversed ? value === '-1' : dividedDirection.test(value) && value !== '-1')
  const signedFacility = (side: 'left' | 'right') =>
    cycleFacility.test(tags.get(`cycleway:${side}`) ?? '') && directionTag(tags.get(`cycleway:${side}:oneway`))
  if (signedFacility(side)) return true
  const oppositeSide = reversed ? 'right' : 'left'
  if (tags.has(`cycleway:${oppositeSide}:oneway`) && signedFacility(oppositeSide)) return true
  if (tags.has(`cycleway:${side}`)) return false
  const facility = tags.get('cycleway:both') ?? tags.get('cycleway') ?? ''
  return cycleFacility.test(facility) || reversed && /^(opposite_lane|opposite_track)$/.test(facility)
}

interface UnmarkedCrossing {
  kind: 'bridge' | 'tunnel'
  coordinates: Coord[]
  waterEvidence: boolean
  metresNearRiver: number
  exposed: boolean
  viaduct: boolean
}

/** Small overpasses and ordinary short two-way bridges have no useful water
 * evidence in RD5. BRouter river class describes proximity, so it is used
 * together with structural span, never as proof that the bridge crosses water.
 * Signed restrictions are handled separately and never get this review option. */
export function auditUnmarkedCrossings(rows: readonly (StructureAuditRow | null)[], reviewed: readonly RouteRiskSegment[] = []): RouteRiskSegment[] {
  const risks: RouteRiskSegment[] = []
  let run: UnmarkedCrossing | undefined
  const flush = () => {
    if (run) {
      const { kind, coordinates, waterEvidence, metresNearRiver, exposed, viaduct } = run
      const distanceM = computeGeodesicLengthMeters(coordinates)
      const sensitive = waterEvidence || (kind === 'bridge'
        ? !viaduct && metresNearRiver >= distanceM * 0.5 && distanceM >= (exposed ? 180 : 250)
        : distanceM >= (exposed ? 80 : 150))
      if (sensitive && !reviewed.some((risk) => risk.kind === kind && risk.access &&
          (usesReviewedCrossing(coordinates, risk.coordinates, 4) || usesReviewedCrossing(risk.coordinates, coordinates, 4)))) {
        const evidence = waterEvidence ? '有跨水设施标记' : kind === 'bridge' ? '长跨且有近水系线索' :
          exposed ? '机动车道暴露较高' : '隧道较长'
        risks.push({ kind, access: 'unverified', requiresExportReview: true, distanceM: Math.round(distanceM), coordinates,
          highMotorExposure: kind === 'tunnel' && exposed || undefined,
          label: `${kind === 'bridge' ? '桥梁' : '隧道'}未标明骑行通道（${evidence}）` })
      }
    }
    run = undefined
  }
  for (const row of rows) {
    if (!row || row.slice.length < 2) { flush(); continue }
    const tags = parseTags(row.tags), kind = structureKind(tags)
    if (!kind || tags.get('route') === 'ferry' || taggedAccess(tags) || hasCrossingCycleEvidence(tags, row.tags) ||
        kind === 'tunnel' && /^(building_passage|passage|avalanche_protector|covered)$/.test(tags.get('tunnel') ?? '')) {
      flush()
      continue
    }
    const end = run?.coordinates.at(-1), start = row.slice[0]
    if (run && (run.kind !== kind || !end || end[0] !== start[0] || end[1] !== start[1])) flush()
    const waterEvidence = tags.get('bridge') === 'movable' || /^(river|canal|riverbank)$/.test(tags.get('waterway') ?? '')
    const metresNearRiver = kind === 'bridge' && tags.get('estimated_river_class') === '6'
      ? computeGeodesicLengthMeters(row.slice) : 0
    const viaduct = tags.get('bridge') === 'viaduct' || tags.get('bridge:structure') === 'viaduct' || tags.get('man_made') === 'viaduct'
    const lanes = Number(tags.get('lanes')), oneway = dividedDirection.test(tags.get('oneway') ?? '')
    const exposed = mainRoad.test(tags.get('highway') ?? '') && (kind === 'tunnel'
      ? oneway || lanes >= 2 || Number(tags.get('maxspeed')) >= 60
      : oneway && lanes >= 2 || lanes >= 4)
    if (run) {
      for (let i = 1; i < row.slice.length; i++) run.coordinates.push(row.slice[i])
      run.waterEvidence ||= waterEvidence
      run.metresNearRiver += metresNearRiver
      run.exposed ||= exposed
      run.viaduct &&= viaduct
    } else run = { kind, waterEvidence, metresNearRiver, exposed, viaduct, coordinates: [...row.slice] }
  }
  flush()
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

export function structureRetryNogos(risks: readonly (Pick<RouteRiskSegment, 'access' | 'coordinates'> &
  Partial<Pick<RouteRiskSegment, 'label' | 'sourceUrl'>>)[]): NogoPoint[] {
  const nogos = risks.filter(({ access }) => access === 'prohibited').slice(0, 12).flatMap((risk, i) => {
    const coordinates = risk.coordinates
    const middle = Math.floor(coordinates.length / 2)
    if (!middle) return []
    const [lon, lat] = interpolateRouteCoordinate(coordinates[middle - 1], coordinates[middle], 0.5)
    return [{ id: 'structure-access-' + i, lon, lat, radiusM: 6 }]
  })
  for (const closure of structureClosures) {
    if (!closure.retryBothDirections || !risks.some((risk) => risk.access === 'prohibited' &&
      risk.label === closure.name + '机动车主线禁止骑行' && risk.sourceUrl === closure.sourceUrl)) continue
    for (const [index, axis] of closure.axes.entries()) {
      // Put the gate on the longest segment, away from the portal and parallel access roads.
      let longest = 0
      let centre = axis[0]
      for (let i = 1; i < axis.length; i++) {
        const a = axis[i - 1], b = axis[i]
        const length = fastHaversineMeters(a[0], a[1], b[0], b[1])
        if (length <= longest) continue
        longest = length
        centre = interpolateRouteCoordinate(a, b, 0.5)
      }
      nogos.push({ id: `${closure.id}-bore-${index}`, lon: centre[0], lat: centre[1], radiusM: 6 })
    }
  }
  return nogos
}
