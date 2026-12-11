import { computeDistanceAlongRouteMeters, computeGeodesicLengthMeters, fastHaversineMeters, interpolateRouteCoordinate } from '../../shared/geo'
import type { Coord, RoutePart, RouteResult, RouteReviewOption } from '../../shared/types'
import { parseTags, type StructureAuditRow } from './structure-access'

type Ferry = NonNullable<RoutePart['ferry']>
type Point = [number, number]
type WaterProbe = (points: Point[]) => Promise<RouteResult & { deniedSailing?: boolean }>
const xy = ([x, y]: Coord): Point => [x, y]
const gap = (a: Coord, b: Coord) => fastHaversineMeters(a[0], a[1], b[0], b[1])

/** Decode access on the actual ferry edges; a nearby terminal or road name is insufficient. */
export function markFerryParts(coordinates: Coord[], parts: RoutePart[], rows: readonly (StructureAuditRow | null)[]): RoutePart[] | undefined {
  const water = new Map<Coord, Ferry>()
  for (const row of rows) {
    if (!row || !/(?:^|\s)route=ferry(?:\s|$)/.test(row.tags)) continue
    const tags = parseTags(row.tags)
    const direction = tags.get('reversedirection') === 'yes' ? 'backward' : 'forward'
    const keys = ['bicycle', 'vehicle', 'access'].flatMap((key) => [key + ':' + direction, key])
    const key = keys.find((item) => tags.has(item))
    const value = key && tags.get(key)
    const conditional = keys.slice(0, key ? keys.indexOf(key) + 1 : keys.length).some((item) => tags.has(item + ':conditional'))
    if (!conditional && value && /^(no|use_sidepath|private|permit|customers|delivery|emergency|forestry|agricultural|military|psv|hov)$/.test(value)) return
    const bicycle = !conditional && key?.startsWith('bicycle') ? value : undefined
    const ferry: Ferry = {
      name: tags.get('name:zh') || tags.get('name'),
      bicycle: bicycle === 'dismount' ? 'dismount' : /^(yes|designated|permissive|official)$/.test(bicycle ?? '') ? 'allowed' : 'unknown'
    }
    for (const end of row.slice.slice(1)) water.set(end, ferry)
  }
  if (!water.size) return parts
  return parts.flatMap((part) => {
    if (part.source === 'direct') return [part]
    const split: RoutePart[] = []
    for (let i = part.startIndex + 1; i <= part.endIndex; i++) {
      const ferry = water.get(coordinates[i]), previous = split.at(-1)
      if (previous && previous.ferry?.bicycle === ferry?.bicycle && previous.ferry?.name === ferry?.name) previous.endIndex = i
      else split.push({ ...part, startIndex: i - 1, endIndex: i, ...(ferry ? { ferry } : {}) })
    }
    return split
  })
}

/** Try the gangway first, then an actual landside street along the provider trace.
 * A connected road result must reach the same coordinate in WGS84. A dock POI
 * on the opposite side of a wall or an invented shore-to-boat chord cannot join. */
async function reachShore(stops: Point[], shore: Coord[], outbound: boolean,
  solve: (points: Point[]) => Promise<RouteResult>, signal: AbortSignal, providerMatchesStops: boolean) {
  const ordered = outbound ? [...shore].reverse() : shore
  const dock = ordered.at(-1)!
  // A local provider query may already start (or end) at the actual user stop.
  // Its full, continuous street-to-gangway track is also a valid land connection.
  if (stops.length === 1) {
    const point = stops[0]
    // For a query using the identical public stop, the two road graphs can map
    // opposite edges of the same narrow road. Keep the route's original anchor
    // for this one endpoint; distance to any other point still uses the strict match.
    const stopToleranceM = providerMatchesStops && shore.length > 1 ? 4 : 1.5
    if (gap(point, ordered[0]) <= stopToleranceM) return { at: outbound ? shore.length - 1 : 0, coordinate: point }
    if (shore.length > 1) {
      const hit = computeDistanceAlongRouteMeters([{ coordinates: shore }], ...point)
      if (gap(point, [hit.snappedLon, hit.snappedLat]) <= 1.5) {
        return { at: hit.segmentEndIndex - 1 + hit.fraction, coordinate: point }
      }
    }
  }
  const targets = [dock]
  let walked = 0
  for (let i = ordered.length - 1; i > 0 && targets.length < 3; i--) {
    const a = ordered[i], b = ordered[i - 1], length = gap(a, b)
    for (const threshold of [120, 500]) {
      if (walked < threshold && walked + length >= threshold) {
        targets.push(interpolateRouteCoordinate(a, b, (threshold - walked) / length))
      }
    }
    walked += length
  }
  for (const target of targets) {
    if (signal.aborted) return
    const points = outbound ? [xy(target), ...stops] : [...stops, xy(target)]
    const road = await solve(points)
    if (signal.aborted || road.aborted) return
    if (road.source === 'direct' || road.coordinates.length < 2 || road.risks?.some((risk) => risk.access) ||
        road.parts?.some((part) => part.source === 'direct' || part.ferry)) continue
    const reached = outbound ? road.coordinates[0] : road.coordinates.at(-1)!
    if (gap(reached, target) > 25) continue
    if (gap(reached, dock) <= 1.5) return { at: outbound ? 0 : shore.length - 1, coordinate: reached, road }
    if (shore.length < 2) continue
    const hit = computeDistanceAlongRouteMeters([{ coordinates: shore }], ...xy(reached))
    if (gap(reached, [hit.snappedLon, hit.snappedLat]) > 1.5) continue
    return { at: hit.segmentEndIndex - 1 + hit.fraction, coordinate: reached, road }
  }
}

function pointAlong(line: Coord[], fraction: number): Coord {
  const distance = computeGeodesicLengthMeters(line) * fraction
  let current = 0
  for (let i = 1; i < line.length; i++) {
    const edge = gap(line[i - 1], line[i])
    if (edge && current + edge >= distance) return interpolateRouteCoordinate(line[i - 1], line[i], (distance - current) / edge)
    current += edge
  }
  return line.at(-1)!
}

/** Compare a service's two landings and its sailing corridor. Unlike street traces,
 * sailing tracks can curve across open water; neighbouring terminals are not interchangeable. */
async function corroborateFerry(line: Coord[], ferry: Ferry, probe: WaterProbe, signal: AbortSignal): Promise<Ferry | undefined> {
  const length = computeGeodesicLengthMeters(line)
  if (length < 30) return ferry
  // The first snap can hit a quay street. Try further out on the same sailing,
  // still requiring both ends of the returned ferry to be close to the original landings.
  const insets = new Set([Math.min(35 / length, 0.08), Math.min(90 / length, 0.10)])
  for (const inset of insets) {
    if (signal.aborted) return ferry
    const points: Point[] = [xy(pointAlong(line, inset)), xy(pointAlong(line, 1 - inset))]
    const result = await probe(points)
    const mapped = result.coordinates
    if (result.aborted || mapped.length < 2) continue
    const parts = result.parts
    const sailing = !!parts?.length && parts[0].startIndex === 0 && parts.at(-1)!.endIndex === mapped.length - 1 &&
      parts.every((p, i) => p.ferry && p.ferry.bicycle !== 'unknown' && p.endIndex > p.startIndex &&
        (i === 0 || parts[i - 1].endIndex === p.startIndex))
    if (!result.deniedSailing && (result.source === 'direct' || !sailing)) continue
    const berthTolerance = Math.min(100, Math.max(12, length * 0.16))
    if (gap(mapped[0], line[0]) > berthTolerance || gap(mapped.at(-1)!, line.at(-1)!) > berthTolerance) continue
    const lengthRatio = computeGeodesicLengthMeters(mapped) / length
    if (lengthRatio < 0.75 || lengthRatio > 1.25) continue
    const tolerance = Math.min(180, Math.max(20, length * 0.10))
    const aligned = [0.2, 0.4, 0.6, 0.8].every((f) => gap(pointAlong(mapped, f), pointAlong(line, f)) <= tolerance)
    if (!aligned) continue
    if (result.deniedSailing) return
    return { ...ferry, bicycle: ferry.bicycle === 'dismount' || result.parts?.some((p) => p.ferry?.bicycle === 'dismount') ? 'dismount' : 'allowed' }
  }
  return ferry
}

/** Build a full waypoint leg using genuine road approaches and the original ordinary-
 * bicycle provider geometry between them. Every water edge retains its boarding status. */
export async function buildProviderFerryRoute(choice: RouteReviewOption, stops: Point[], span: number,
  solveApproach: (points: Point[]) => Promise<RouteResult>, signal: AbortSignal,
  probeWater?: WaterProbe, providerMatchesStops = false): Promise<RouteResult | undefined> {
  const line = choice.coordinates, steps = choice.parts
  const ferries = steps?.filter((part) => part.ferry)
  if (!steps || !ferries?.length || span < 0 || span + 1 >= stops.length ||
      steps[0].startIndex !== 0 || steps.at(-1)!.endIndex !== line.length - 1 ||
      steps.some((part, i) => part.source !== 'amap-cycling' || !Number.isInteger(part.endIndex) || part.endIndex <= part.startIndex ||
        (i > 0 && steps[i - 1].endIndex !== part.startIndex))) return
  const embark = ferries[0].startIndex, land = ferries.at(-1)!.endIndex
  const [left, right] = await Promise.all([
    reachShore(stops.slice(0, span + 1), line.slice(0, embark + 1), false, solveApproach, signal, providerMatchesStops),
    reachShore(stops.slice(span + 1), line.slice(land), true, solveApproach, signal, providerMatchesStops)
  ])
  if (!left || !right || signal.aborted) return
  const from = left.at, to = land + right.at
  const permissions = new Map<RoutePart, Ferry>()
  if (probeWater) for (const step of ferries) {
    if (signal.aborted) return
    try {
      const checked = await corroborateFerry(line.slice(step.startIndex, step.endIndex + 1), step.ferry!, probeWater, signal)
      if (!checked) return
      permissions.set(step, checked)
    } catch { /* A failed water lookup leaves boarding unconfirmed. */ }
  }
  if (signal.aborted) return
  const coords = left.road ? [...left.road.coordinates] : [left.coordinate]
  const parts: RoutePart[] = [...(left.road?.parts ?? (left.road ? [{ startIndex: 0, endIndex: coords.length - 1, source: left.road.source }] : []))]
  for (const step of steps) {
    const start = Math.max(from, step.startIndex), end = Math.min(to, step.endIndex)
    if (end <= start) continue
    const startIndex = coords.length - 1
    for (let i = Math.floor(start) + 1; i < end; i++) coords.push(line[i])
    coords.push(end === to ? right.coordinate : line[end])
    parts.push({ ...step, ...(step.ferry && { ferry: permissions.get(step) ?? step.ferry }), startIndex, endIndex: coords.length - 1 })
  }
  if (right.road) {
    const offset = coords.length - 1
    for (const point of right.road.coordinates.slice(1)) coords.push(point)
    const roadParts = right.road.parts ?? [{ startIndex: 0, endIndex: right.road.coordinates.length - 1, source: right.road.source }]
    parts.push(...roadParts.map((p) => ({ ...p, startIndex: p.startIndex + offset, endIndex: p.endIndex + offset })))
  }
  const unknown = parts.some((part) => part.ferry?.bicycle === 'unknown')
  return {
    coordinates: coords, parts, source: 'amap-cycling', distanceM: Math.round(computeGeodesicLengthMeters(coords)),
    ascentM: (left.road?.ascentM ?? 0) + (right.road?.ascentM ?? 0),
    descentM: (left.road?.descentM ?? 0) + (right.road?.descentM ?? 0),
    risks: [...(left.road?.risks ?? []), ...(right.road?.risks ?? [])], auditIncomplete: true,
    warning: unknown ? '路线含轮渡，请核实自行车登船条件' : '路线含轮渡，请核对当日班次'
  }
}
