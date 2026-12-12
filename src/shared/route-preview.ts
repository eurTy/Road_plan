import { fastHaversineMeters } from './geo'
import type { Coord, PreviewSegment, RouteLeg, RoutePreview, RouteWaypoint, RoutingMode } from './types'
import { isCyclingMode } from './route-choices'

export type PreviewPoint = [number, number]
export interface PreviewLeg { waypoints: PreviewPoint[]; mode: RoutingMode }
export const PREVIEW_MAX_SPAN_M = 60_000

// One scheduler per map. A move replaces only the waiting sample. End of drag
// invalidates all outstanding work, even if a late response is spatially close.
export class PreviewQueue {
  private pending?: { legs: PreviewLeg[]; target: PreviewPoint; due: number }
  private timer?: ReturnType<typeof setTimeout>
  private running = false
  private session = 0
  private next = 0
  private displayed?: PreviewPoint

  constructor(
    private solve: (legs: PreviewLeg[]) => Promise<RoutePreview>,
    private display: (legs: PreviewLeg[], segments?: PreviewSegment[]) => void,
    private cancel: () => void,
    private near: (a: PreviewPoint, b: PreviewPoint) => boolean
  ) {}

  move(legs: PreviewLeg[], target: PreviewPoint) {
    if (!this.displayed || !this.near(this.displayed, target)) {
      this.displayed = undefined
      this.display(legs)
    }
    const now = Date.now()
    if (!this.next) this.next = now + 80
    this.pending = { legs, target, due: Math.min(this.next, now + 80) }
    this.schedule()
  }

  stop() {
    this.session++
    this.next = 0
    this.pending = this.displayed = undefined
    clearTimeout(this.timer)
    if (this.running) this.cancel()
  }

  private schedule() {
    clearTimeout(this.timer)
    if (!this.pending || this.running) return
    const wait = this.pending.due - Date.now()
    if (wait > 0) this.timer = setTimeout(() => void this.flush(), wait)
    else void this.flush()
  }

  private async flush() {
    const sample = this.pending, session = this.session
    if (!sample || this.running) return
    this.pending = undefined
    this.running = true
    this.next = Date.now() + 170
    try {
      const result = await this.solve(sample.legs)
      if (session !== this.session || result.aborted || !this.stillNear(sample.target)) return
      this.displayed = result.segments.some((s) => s.coordinates.length > 1) ? sample.target : undefined
      this.display(sample.legs, result.segments)
    } catch {
      // The provisional guide remains visible if the preview service is unavailable.
    } finally {
      this.running = false
      this.schedule()
    }
  }

  private stillNear(target: PreviewPoint) {
    return !this.pending || this.near(target, this.pending.target)
  }
}

/** Keep side indices even if the opposite side failed or is prohibited. */
export function previewFeatures(legs: PreviewLeg[], segments: PreviewSegment[] = []): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = []
  legs.forEach((leg, side) => {
    const segment = segments[side]
    if (segment?.status === 'blocked') return
    const drawn = leg.mode === 'freehand' || leg.mode === 'ferry'
    const solved = (segment?.status === 'ready' || segment?.status === 'review') && segment.coordinates.length >= 2
    const line = solved ? segment.coordinates : leg.waypoints
    features.push({
      type: 'Feature', properties: { side, provisional: !solved && !drawn, review: solved && segment.status === 'review' },
      geometry: { type: 'LineString', coordinates: line.map(([lon, lat]) => [lon, lat]) }
    })
  })
  return { type: 'FeatureCollection', features }
}

/** Walk the original road once on pickup. Never jump over an existing via. */
export function previewVertex(line: Coord[], origin: PreviewPoint, start: number, direction: -1 | 1,
  stop: PreviewPoint, limit = Infinity): PreviewPoint {
  let [lon, lat] = origin, walked = 0
  for (let i = start; i >= 0 && i < line.length; i += direction) {
    const [x, y] = line[i]
    walked += fastHaversineMeters(lon, lat, x, y)
    if (walked >= limit) break
    if (walked >= 12_000) return [x, y]
    lon = x
    lat = y
  }
  return stop
}

export function prepareWaypointPreview(stops: RouteWaypoint[], legs: RouteLeg[], id: string, defaultMode: RoutingMode) {
  const index = stops.findIndex((w) => w.id === id)
  const sides = ([-1, 1] as const).flatMap((direction) => {
    const other = stops[index + direction]
    if (index < 0 || !other) return []
    const before = direction === -1
    const leg = legs[before ? index - 1 : index]
    const mode = leg?.mode ?? defaultMode
    const anchor: PreviewPoint = leg?.viaCoords?.at(before ? -1 : 0) ?? [other.lon, other.lat]
    const line = leg?.coordinates
    const endpoint = line?.at(before ? -1 : 0)
    let local = anchor
    if (endpoint && isCyclingMode(mode) && !leg.isPending && !leg.isDirectFallback) {
      const origin: PreviewPoint = [endpoint[0], endpoint[1]]
      local = previewVertex(line, origin, before ? line.length - 2 : 1, direction, anchor, fastHaversineMeters(...origin, ...anchor))
    }
    return [{ before, mode, anchor, local }]
  })
  return (target: PreviewPoint): PreviewLeg[] => sides.map(({ before, mode, anchor, local }) => {
    const end = fastHaversineMeters(...anchor, ...target) > PREVIEW_MAX_SPAN_M ? local : anchor
    return { mode, waypoints: before ? [end, target] : [target, end] }
  })
}

export function previewAnchors(bend: { from: PreviewPoint; to: PreviewPoint; localFrom: PreviewPoint; localTo: PreviewPoint },
  target: PreviewPoint): [PreviewPoint, PreviewPoint] {
  const far = (point: PreviewPoint) => fastHaversineMeters(...point, ...target) > PREVIEW_MAX_SPAN_M
  return far(bend.from) || far(bend.to) ? [bend.localFrom, bend.localTo] : [bend.from, bend.to]
}
