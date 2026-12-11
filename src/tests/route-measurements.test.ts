import { describe, expect, it } from 'vitest'
import { completedRouteParts, computeGeodesicLengthMeters } from '../shared/geo'
import { footprintDraftRuns, measureCompletedRoutes, measuredRiskSpan, projectOnCompletedRoute } from '../shared/route-measurements'
import type { Coord, RouteLeg } from '../shared/types'

const points: Coord[] = [[116, 40, 20], [116.01, 40, 30], [117, 40, 800], [117.02, 40, 785]]
const leg = (part: Partial<RouteLeg> = {}): RouteLeg => ({
  id: 'leg', fromIndex: 0, toIndex: 1, mode: 'cycle-main', coordinates: points,
  distanceM: Math.round(computeGeodesicLengthMeters(points)), ascentM: 780, descentM: 15, ...part
})

describe('confirmed route metrics and profiles', () => {
  it.each([{ isPending: true }, { isDirectFallback: true },
    { parts: [{ startIndex: 0, endIndex: 3, source: 'direct' as const }] }])('hides an unresolved cycling leg', (patch) => {
    const draft = leg(patch)
    expect(completedRouteParts(draft)).toEqual([])
    expect(measureCompletedRoutes([draft])).toMatchObject({ distanceM: 0, ascentM: 0, descentM: 0, profiles: [] })
  })

  it('measures the two real pieces without counting the gap or joining their profiles', () => {
    const partial = leg({ isDirectFallback: true, parts: [
      { startIndex: 0, endIndex: 1, source: 'local-brouter' },
      { startIndex: 1, endIndex: 2, source: 'direct' },
      { startIndex: 2, endIndex: 3, source: 'online-brouter' }
    ] })
    const metrics = measureCompletedRoutes([partial])
    const first = computeGeodesicLengthMeters(points.slice(0, 2))
    const last = computeGeodesicLengthMeters(points.slice(2))
    expect(metrics.distanceM).toBe(Math.round(first + last))
    expect(metrics).toMatchObject({ ascentM: 10, descentM: 15, legs: [{ hasPath: true, complete: false }] })
    expect(metrics.profiles.map((p) => p.map((s) => s.ele))).toEqual([[20, 30], [800, 785]])
    expect(metrics.profiles[1][0].distanceM).toBeCloseTo(first)
    const raw = computeGeodesicLengthMeters(points.slice(0, 3))
    const span = measuredRiskSpan({ legIndex: 0, startDistM: raw + 50, endDistM: raw + 150 }, metrics)
    expect(span?.startDistM).toBeCloseTo(first + 50)
    expect(measuredRiskSpan({ legIndex: 0, startDistM: first + 50, endDistM: first + 150 }, metrics)).toBeUndefined()
  })

  it('retains completed legacy paths and explicitly chosen ferry or hand-drawn lines', () => {
    const manual = (mode: RouteLeg['mode']) => leg({ mode, parts: [{ startIndex: 0, endIndex: 3, source: 'direct' }] })
    const metrics = measureCompletedRoutes([leg(), manual('freehand'), manual('ferry')])
    expect(metrics.legs.every((item) => item.complete)).toBe(true)
    expect(metrics.distanceM).toBe(3 * leg().distanceM)
  })

  it('separates land and ferry footprints at the docks and saves a manual water line as a survey', () => {
    const mixed = leg({ parts: [
      { source: 'online-brouter', startIndex: 0, endIndex: 1 },
      { source: 'online-brouter', startIndex: 1, endIndex: 2, ferry: { bicycle: 'unknown' } },
      { source: 'online-brouter', startIndex: 2, endIndex: 3 }
    ] })
    expect(footprintDraftRuns(mixed)).toMatchObject([
      { startIndex: 0, endIndex: 1, kind: 'cycling', roadRole: 'main' },
      { startIndex: 1, endIndex: 2, kind: 'ferry', roadRole: 'ferry', note: '轮渡 · 携车待核' },
      { startIndex: 2, endIndex: 3, kind: 'cycling', roadRole: 'main' }
    ])
    expect(footprintDraftRuns(leg({ mode: 'ferry' }))).toMatchObject([{ kind: 'survey', roadRole: 'unknown' }])
    expect(footprintDraftRuns(leg({ warning: '路线含轮渡，请核对班次和自行车登船条件' }))).toMatchObject([{ kind: 'survey' }])
  })

  it('projects onto completed runs only and starts the next run at the confirmed mileage', () => {
    const partial = leg({ parts: [
      { startIndex: 0, endIndex: 1, source: 'local-brouter' },
      { startIndex: 1, endIndex: 2, source: 'direct' },
      { startIndex: 2, endIndex: 3, source: 'online-brouter' }
    ] })
    const pending = leg({ isPending: true })
    const legs = [pending, partial]
    const first = computeGeodesicLengthMeters(points.slice(0, 2))
    expect(projectOnCompletedRoute(legs, 116.8, 40, 0)).toBeUndefined()
    const hit = projectOnCompletedRoute(legs, 116.8, 40)
    expect(hit).toMatchObject({ legIndex: 1, snappedLon: 117, snappedLat: 40, distanceM: Math.round(first) })
    const finalDistance = measureCompletedRoutes(legs).distanceM
    expect(Math.abs(projectOnCompletedRoute(legs, 117.02, 40)!.distanceM - finalDistance)).toBeLessThanOrEqual(1)

    const separated = [leg({ coordinates: points.slice(0, 2) }), leg({ coordinates: points.slice(2) })]
    expect(projectOnCompletedRoute(separated, 116.8, 40)).toMatchObject({ legIndex: 1, snappedLon: 117, distanceM: Math.round(first) })
  })

  it('does not turn absent heights into zero or bridge them with a calculated slope', () => {
    const coords: Coord[] = [[116, 40, 1], [116.01, 40, 5], [116.02, 40], [116.03, 40, 40], [116.04, 40, 42]]
    const metrics = measureCompletedRoutes([leg({ coordinates: coords, distanceM: Math.round(computeGeodesicLengthMeters(coords)) })])
    expect(metrics.profiles.map((p) => p.map((s) => s.ele))).toEqual([[1, 5], [40, 42]])
    expect(metrics).toMatchObject({ ascentM: 6, descentM: 0, partialElevation: true })
    expect(metrics.profiles[1][0].distanceM).toBeGreaterThan(metrics.profiles[0][1].distanceM)
  })
})
