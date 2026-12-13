import { describe, expect, it } from 'vitest'
import { completedRouteParts, computeElevationStats, computeGeodesicLengthMeters, detectSteepGradeRisks, unknownGradeEdges } from '../shared/geo'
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
      { startIndex: 1, endIndex: 2, kind: 'ferry', roadRole: 'ferry', note: '轮渡 · 携车条件未知' },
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

  it('keeps both portal heights and the traveled mileage when only their connecting slope is unknown', () => {
    const coords: Coord[] = [[0, 0, 100], [0.00091, 0, 103], [0.0011, 0, 145], [0.00291, 0, 149], [0.00381, 0, 146]]
    const distanceM = Math.round(computeGeodesicLengthMeters(coords))
    const route = leg({ coordinates: coords, distanceM, parts: [
      { startIndex: 0, endIndex: 1, source: 'local-brouter' },
      { startIndex: 1, endIndex: 2, source: 'local-brouter', gradeUnknown: true },
      { startIndex: 2, endIndex: 4, source: 'local-brouter' }
    ] })
    const unknown = unknownGradeEdges(route.parts)
    expect(unknown).toEqual(new Set([2]))
    const stats = computeElevationStats(coords, unknown)
    expect(stats).toMatchObject({ ascentM: 7, descentM: 3 })
    expect(stats.samples[2]).toMatchObject({ ele: 145, gradePct: null })
    // A single 21 m portal jump does not constitute a sustained 200 m climb.
    expect(detectSteepGradeRisks(coords)).toEqual([])
    expect(detectSteepGradeRisks(coords, unknown)).toEqual([])

    const metrics = measureCompletedRoutes([route])
    expect(metrics).toMatchObject({ distanceM, ascentM: 7, descentM: 3, partialElevation: true,
      legs: [{ distanceM, ascentM: 7, descentM: 3, complete: true }] })
    expect(metrics.profiles.map((profile) => profile.map((sample) => sample.ele))).toEqual([[100, 103], [145, 149, 146]])
    expect(metrics.profiles[1][0]).toMatchObject({ ele: 145, gradePct: null })
    expect(metrics.profiles[1][0].distanceM).toBeCloseTo(computeGeodesicLengthMeters(coords.slice(0, 3)))
    expect(metrics.profiles[1][1].gradePct).toBeGreaterThan(0)
    expect(metrics.profiles[1][2].gradePct).toBeLessThan(0)
    expect(projectOnCompletedRoute([route], 0.001, 0)?.distanceM).toBeGreaterThan(101)
  })

  it('sums precise known gains across the gap and keeps isolated endpoint samples', () => {
    const coords: Coord[] = [[0, 0, 2], [0.001, 0, 3.6], [0.002, 0, 10], [0.003, 0, 11.6]]
    const metrics = measureCompletedRoutes([leg({ coordinates: coords, parts: [
      { startIndex: 0, endIndex: 1, source: 'local-brouter' },
      { startIndex: 1, endIndex: 2, source: 'local-brouter', gradeUnknown: true },
      { startIndex: 2, endIndex: 3, source: 'local-brouter' }
    ] })])
    expect(metrics.ascentM).toBe(3)
    expect(metrics.legs[0].ascentM).toBe(3)
    const isolated = measureCompletedRoutes([leg({ coordinates: coords.slice(1, 3),
      parts: [{ startIndex: 0, endIndex: 1, source: 'local-brouter', gradeUnknown: true }] })])
    expect(isolated.profiles).toMatchObject([[{ ele: 3.6, gradePct: null }], [{ ele: 10, gradePct: null }]])
    expect(isolated).toMatchObject({ ascentM: 0, descentM: 0, partialElevation: true })
  })
})
