import { computeDistanceAlongRouteMeters, fastHaversineMeters } from './geo'
import type { Coord, PreviewLegRequest, PreviewSegment, RouteLeg, RoutePreview, RouteWaypoint, RoutingMode } from './types'
import type { planLegBend, prepareLegBend } from './route-measurements'
import { isCyclingMode } from './route-choices'
import { projectBends } from './route-bends'

export type PreviewPoint = [number, number]
export type PreviewLeg = PreviewLegRequest
export const PREVIEW_MAX_SPAN_M = 60_000

export type PreviewRange = { legIndex: number; startIndex: number; endIndex: number }
interface DynamicRange extends PreviewRange {
  localStart?: { side: number; index: number }
  localEnd?: { side: number; index: number }
}

interface PreviewFrame {
  legs: PreviewLeg[]
  ranges: DynamicRange[]
  targetIndex?: number
  bend?: boolean
  precise?: PreviewFrame
}

interface PendingPreview { frame: PreviewFrame; target: PreviewPoint; due: number }

const solved = (s: PreviewSegment) => (s.status === 'ready' || s.status === 'review') && s.coordinates.length >= 2

// A moving cursor coalesces fast samples. A stationary one permits a single
// strategy comparison, always behind the fast sample and cancellable on motion.
export class PreviewQueue {
  private pending?: PendingPreview
  private timer?: ReturnType<typeof setTimeout>
  private running = false
  private runningTarget?: PreviewPoint
  private precise = false
  private session = 0
  private next = 0
  private refineAt = 0
  private displayed?: PreviewPoint

  constructor(
    private solve: (legs: PreviewLeg[]) => Promise<RoutePreview>,
    private display: (frame: PreviewFrame, segments?: PreviewSegment[], retrace?: RoutePreview['retrace']) => void,
    private cancel: () => void,
    private near: (a: PreviewPoint, b: PreviewPoint) => boolean
  ) {}

  move(frame: PreviewFrame, target: PreviewPoint) {
    if (this.precise) this.invalidate()
    if (!this.displayed || !this.near(this.displayed, target)) {
      this.displayed = undefined
      this.display(frame)
    }
    const now = Date.now()
    if (!this.next) this.next = now + 80
    this.pending = { frame, target, due: Math.min(this.next, now + 80) }
    this.refineAt = now + 210
    this.schedule()
  }

  private invalidate() {
    this.session++
    this.runningTarget = undefined
    this.precise = false
    if (this.running) this.cancel()
  }

  stop() {
    this.invalidate()
    this.next = 0
    this.pending = this.displayed = undefined
    clearTimeout(this.timer)
  }

  private schedule() {
    clearTimeout(this.timer)
    if (!this.pending) return
    if (this.running) {
      if (this.runningTarget && !this.near(this.runningTarget, this.pending.target)) {
        const staleAt = this.next + 180
        if (Date.now() >= staleAt) this.invalidate()
        else this.timer = setTimeout(() => this.schedule(), staleAt - Date.now())
      }
      return
    }
    const wait = this.pending.due - Date.now()
    if (wait > 0) this.timer = setTimeout(() => void this.flush(), wait)
    else void this.flush()
  }

  private async flush() {
    const sample = this.pending, session = this.session
    if (!sample || this.running) return
    const { frame, target } = sample
    this.pending = undefined
    this.running = true
    this.runningTarget = target
    this.precise = !!frame.legs[0]?.precise
    if (!this.precise) this.next = Date.now() + 170
    try {
      const result = await this.solve(frame.legs)
      if (session !== this.session || result.aborted || !this.stillNear(target)) return
      // Keep the last usable fast geometry if refinement misses its soft deadline.
      const blocked = result.segments.some(s => s.status === 'blocked')
      if (this.precise && !blocked && (result.segments.length !== frame.legs.length || !result.segments.every(solved))) return
      this.displayed = result.segments.some(solved) ? target : undefined
      this.display(frame, result.segments, frame.bend ? result.retrace : undefined)
      if (!this.pending && frame.precise && !blocked) {
        this.pending = { frame: frame.precise, target, due: this.refineAt }
      }
    } catch {
      // Keep the previous visual feedback on a cancelled or unavailable service.
    } finally {
      this.runningTarget = undefined
      this.running = this.precise = false
      this.schedule()
    }
  }

  private stillNear(target: PreviewPoint) {
    return !this.pending || this.near(target, this.pending.target)
  }
}

export function previewRanges({ ranges }: PreviewFrame, segments?: PreviewSegment[]): PreviewRange[] {
  return ranges.map(({ legIndex, startIndex, endIndex, localStart, localEnd }) => ({
    legIndex,
    startIndex: localStart && segments?.[localStart.side]?.local ? localStart.index : startIndex,
    endIndex: localEnd && segments?.[localEnd.side]?.local ? localEnd.index : endIndex
  }))
}

export function previewHint(segments: PreviewSegment[] = [], retrace?: RoutePreview['retrace'], precise = false): string {
  const has = (status: PreviewSegment['status']) => segments.some(s => s.status === status)
  const local = segments.some(s => s.local || (!precise && s.detour) || !solved(s) && s.status !== 'blocked')
  return [
    local && '局部预览',
    retrace && (retrace.extraM >= 100 ? `+${(retrace.extraM / 1000).toFixed(1)} km · 疑似折返` : '疑似折返'),
    has('blocked') && '禁骑路段已隐藏', has('review') && '橙色为桥隧预览',
    has('missing') && '本地缺图', has('too-far') && '超出局部预览范围',
    (has('no-route') || has('timeout')) && '部分路段尚未接通'
  ].filter(Boolean).join(' · ')
}

/** Keep side indices even if the opposite side failed or is prohibited. */
export function previewFeatures(legs: PreviewLeg[], segments: PreviewSegment[] = [], retrace?: RoutePreview['retrace'],
  targetIndex?: number): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = []
  const add = (line: Coord[], properties: GeoJSON.GeoJsonProperties) => features.push({
    type: 'Feature', properties, geometry: { type: 'LineString', coordinates: line.map(([lon, lat]) => [lon, lat]) }
  })
  legs.forEach((leg, side) => {
    if (leg.mode === 'transfer') return
    const segment = segments[side]
    if (segment?.status === 'blocked') return
    const drawn = leg.mode === 'freehand' || leg.mode === 'ferry'
    if (!segment || !solved(segment)) {
      if (leg.precise) return
      const line = leg.waypoints.slice()
      if (segment?.anchor && leg.localAnchorIndex !== undefined) line[leg.localAnchorIndex] = segment.anchor
      add(line, { side, provisional: !drawn, review: false })
      return
    }
    const line = segment.coordinates
    const props = { side, provisional: false, review: segment.status === 'review' }
    if (leg.precise && targetIndex && targetIndex > 0) {
      const i = projectBends(line, leg.waypoints.slice(1, -1))?.[targetIndex - 1]?.index
      if (i && i < line.length - 1) {
        add(line.slice(0, i + 1), props)
        add(line.slice(i), { ...props, side: 1 })
        return
      }
    }
    add(line, props)
  })
  if (retrace && retrace.coordinates.length > 1) add(retrace.coordinates, { retrace: true })
  return { type: 'FeatureCollection', features }
}

type Pickup = NonNullable<ReturnType<typeof prepareLegBend>>
type BendPlan = NonNullable<ReturnType<typeof planLegBend>>

/** Derive fallback anchors on each side independently, never beyond a real control. */
function fallback(line: Coord[], origin: PreviewPoint, start: number, direction: -1 | 1, boundary: number, width: number) {
  let [lon, lat] = origin, walked = 0
  for (let i = start; direction * (i - boundary) < 0; i += direction) {
    const [x, y] = line[i]
    walked += fastHaversineMeters(lon, lat, x, y)
    if (walked >= width) return { anchor: [x, y] as PreviewPoint, index: i }
    lon = x
    lat = y
  }
}

function previewWidth(line: Coord[], target: PreviewPoint) {
  const nearest = computeDistanceAlongRouteMeters([{ coordinates: line }], ...target)
  return Math.max(12_000, fastHaversineMeters(...target, nearest.snappedLon, nearest.snappedLat) * 2.5)
}

export function prepareBendPreview(leg: RouteLeg, { hit }: Pickup, plan: BendPlan, target: PreviewPoint): PreviewFrame {
  const { from, to, fastStartIndex, fastEndIndex, waypoints, sectionShapeIndices, targetIndex, startIndex, endIndex } = plan
  const mode = leg.requestedMode ?? leg.mode
  const legIndex = leg.fromIndex
  const range: DynamicRange = { legIndex, startIndex: fastStartIndex, endIndex: fastEndIndex }
  const precise: PreviewFrame = {
    legs: [{ waypoints, mode, precise: true, shapeIndices: sectionShapeIndices }],
    ranges: [{ legIndex, startIndex, endIndex }], targetIndex, bend: true
  }
  if (plan.returning) return { legs: [{ waypoints: [from, to], mode }], ranges: [range], precise, bend: true }

  const left: PreviewLeg = { mode, waypoints: [from, target], localAnchorIndex: 0 }
  const right: PreviewLeg = { mode, waypoints: [target, to], localAnchorIndex: 1 }
  if (hit.distanceM >= plan.fromM && hit.distanceM <= plan.toM) {
    const origin: PreviewPoint = [hit.snappedLon, hit.snappedLat]
    const width = previewWidth(leg.coordinates, target)
    const before = fallback(leg.coordinates, origin, hit.segmentEndIndex - 1, -1, fastStartIndex, width)
    const after = fallback(leg.coordinates, origin, hit.segmentEndIndex, 1, fastEndIndex, width)
    if (before) {
      left.localAnchor = before.anchor
      range.localStart = { side: 0, index: before.index }
    }
    if (after) {
      right.localAnchor = after.anchor
      range.localEnd = { side: 1, index: after.index }
    }
  }
  return { legs: [left, right], ranges: [range], precise, bend: true }
}

export function prepareWaypointPreview(stops: RouteWaypoint[], legs: RouteLeg[], id: string, defaultMode: RoutingMode,
  boundaries: (leg: RouteLeg) => number[] | undefined = () => []) {
  const index = stops.findIndex((w) => w.id === id)
  const sides = ([-1, 1] as const).flatMap((direction) => {
    const other = stops[index + direction]
    if (index < 0 || !other) return []
    const before = direction === -1
    const legIndex = before ? index - 1 : index
    const leg = legs[legIndex]
    const mode = leg?.requestedMode ?? leg?.mode ?? defaultMode
    if (mode === 'transfer') return []
    const via = leg?.viaCoords ?? []
    const endpoint: PreviewPoint = [other.lon, other.lat]
    const anchor = via.at(before ? -1 : 0) ?? endpoint
    const line = leg?.coordinates ?? []
    const last = line.length - 1
    const pins = projectBends(line, via)
    const merged = leg && boundaries(leg)
    const boundary = merged?.at(before ? -1 : 0)
    const cut = boundary !== undefined && !!leg.mergedBreaks?.length
    const fixed = cut ? via[boundary] : endpoint
    const hidden = !cut ? via : before ? via.slice(boundary + 1) : via.slice(0, boundary)
    const shapeIndices = hidden.flatMap((_, i) => !cut && merged?.includes(i) ? [] : [i])
    const range = (at?: number): DynamicRange => ({
      legIndex, startIndex: before ? at ?? 0 : 0, endIndex: before ? last : at ?? last
    })
    return [{ before, line, last, mode, anchor, fixed, direction, hidden, shapeIndices,
      fast: range(pins?.at(before ? -1 : 0)?.index), full: range(cut ? pins?.[boundary]?.index : undefined),
      windowed: line.length > 1 && isCyclingMode(mode) && !leg.isPending && !leg.isDirectFallback && !!pins }]
  })
  return (target: PreviewPoint): PreviewFrame => {
    const fast: PreviewFrame = { legs: [], ranges: [] }, precise: PreviewFrame = { legs: [], ranges: [] }
    sides.forEach(({ before, line, last, mode, anchor, fixed, hidden, shapeIndices, direction, fast: span, full, windowed }, side) => {
      const request: PreviewLeg = { mode, waypoints: before ? [anchor, target] : [target, anchor], localAnchorIndex: before ? 0 : 1 }
      const range = { ...span }
      if (windowed) {
        const [x, y] = line[before ? last : 0]
        const local = fallback(line, [x, y], before ? last - 1 : 1, direction,
          before ? span.startIndex : span.endIndex, previewWidth(line, target))
        if (local) {
          request.localAnchor = local.anchor
          range[before ? 'localStart' : 'localEnd'] = { side, index: local.index }
        }
      }
      fast.legs.push(request)
      fast.ranges.push(range)
      precise.legs.push({ mode, waypoints: before ? [fixed, ...hidden, target] : [target, ...hidden, fixed],
        precise: true, shapeIndices })
      precise.ranges.push(full)
    })
    if (sides.length && sides.every(s => isCyclingMode(s.mode))) fast.precise = precise
    return fast
  }
}
