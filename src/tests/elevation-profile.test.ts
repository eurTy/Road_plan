import { describe, expect, it } from 'vitest'
import { elevationDomain, sampleElevationBuckets, sampleRouteElevation, steepRiskDetails } from '../renderer/src/components/elevation-profile'
import { computeGeodesicLengthMeters } from '../shared/geo'
import { measureCompletedRoutes, normalizeRouteElevations } from '../shared/route-measurements'
import type { Coord, ElevationSample, RouteLeg, RouteRiskSegment } from '../shared/types'

function sample(distanceM: number, ele: number): ElevationSample {
  return { ele, distanceM, gradePct: null, lon: 0, lat: 0 }
}

describe('display-only elevation estimates', () => {
  const at = (m: number, z?: number): Coord => {
    const lon = m * 180 / (6371008.8 * Math.PI)
    return z === undefined ? [lon, 0] : [lon, 0, z]
  }
  const leg = (...coordinates: Coord[]): RouteLeg => ({
    id: 'test', fromIndex: 0, toIndex: 1, mode: 'cycle-main', coordinates,
    distanceM: Math.round(computeGeodesicLengthMeters(coordinates)), ascentM: 0, descentM: 0
  })
  const plot = (legs: RouteLeg[], width = 600) =>
    sampleRouteElevation(legs, width, measureCompletedRoutes(legs).distanceM, [])

  it('smooths by distance, preserving trusted heights, grade and measured gains across a waypoint', () => {
    const legs = [leg(at(0, 18), at(100, 20), at(150)), leg(at(150), at(300, 40), at(400, 42))]
    const measurements = measureCompletedRoutes(legs), before = structuredClone(measurements)
    const out = plot(legs)
    expect(out).not.toContain(null)
    expect(out.find(p => Math.abs(p!.distanceM - 150) < 1e-5)!.ele).toBeCloseTo(23.5)
    expect(out.filter(p => p!.estimated).every(p => p!.gradePct === null && p!.ele >= 20 && p!.ele <= 40)).toBe(true)
    expect(out.filter(p => !p!.estimated)).toEqual(measurements.profiles.flat())
    expect(measurements).toEqual(before)
    expect(measurements.ascentM).toBe(4)
    expect(normalizeRouteElevations(legs).flatMap(l => l.risks)).toEqual([])
    expect(legs[0].coordinates.at(-1)).toHaveLength(2)
  })

  it('follows each road edge around a bend without overshooting at a change of slope', () => {
    const route = leg([0, 0, 40], [.001, 0, 45], [.001, .001], [.003, .001, 10], [.004, .001, 15])
    const gray = plot([route]).filter(p => p?.estimated)
    expect(gray.some(p => p!.lon === .001 && p!.lat === .001)).toBe(true)
    expect(gray.every(p => p!.lon === .001 || p!.lat === .001)).toBe(true)
    expect(gray.every((p, i) => p!.ele >= 10 && p!.ele <= (i ? gray[i - 1]!.ele : 45))).toBe(true)
  })

  it('keeps both portals and a gray interior point even inside one pixel', () => {
    const route = leg(at(0, 10), at(100, 12), at(104, 30), at(200, 33))
    route.parts = [
      { startIndex: 0, endIndex: 1, source: 'local-brouter' },
      { startIndex: 1, endIndex: 2, source: 'local-brouter', gradeUnknown: true },
      { startIndex: 2, endIndex: 3, source: 'local-brouter' }
    ]
    const out = plot([route], 1)
    expect(out.map(p => p?.estimated ? 'gray' : p?.ele)).toEqual([10, 12, 'gray', 30, 33])
    expect(plot([leg(at(0, 0), at(300, 64.8))]).some(p => p?.estimated)).toBe(true)
  })

  it('extends one known height at either end without turning it into zero grade', () => {
    const out = plot([leg(at(0), at(100, -12), at(200))])
    expect(out.every(p => p?.ele === -12 && p.gradePct === null)).toBe(true)
    expect(out[0]).toMatchObject({ estimated: true, distanceM: 0 })
    expect(out.at(-1)!.distanceM).toBeCloseTo(200)
    expect(out.at(-1)!.estimated).toBe(true)
    expect(plot([leg(at(0), at(200))])).toEqual([])
  })

  it('never connects disconnected roads, omitted parts, or the two ends of a transfer', () => {
    const a = leg(at(0, 10), at(100)), b = leg(at(200), at(300, 60))
    const omitted = leg(...a.coordinates, ...b.coordinates)
    omitted.parts = [
      { startIndex: 0, endIndex: 1, source: 'local-brouter' },
      { startIndex: 1, endIndex: 2, source: 'direct' },
      { startIndex: 2, endIndex: 3, source: 'local-brouter' }
    ]
    const transfer: RouteLeg = { ...leg(at(100), at(100)), mode: 'transfer' }
    for (const route of [[a, b], [omitted], [a, transfer, leg(at(100), at(200, 60))]]) {
      const out = plot(route), split = out.indexOf(null)
      expect(split).toBeGreaterThan(0)
      expect(out.slice(0, split).every(p => p?.ele === 10)).toBe(true)
      expect(out.slice(split + 1).every(p => p?.ele === 60)).toBe(true)
    }
  })
})

describe('elevation display range', () => {
  it.each([[-1, 350], [-6, 1320], [-430, -120], [1700, 2500]])('fits %d to %d m without expanding to distant ticks', (low, high) => {
    const { min, max, ticks } = elevationDomain([[sample(0, low)], [sample(300, high)]])!
    expect(min).toBeCloseTo(low - (high - low) * 0.05)
    expect(max).toBeCloseTo(high + (high - low) * 0.05)
    expect(ticks.length).toBeGreaterThanOrEqual(2)
    expect(ticks.length).toBeLessThanOrEqual(5)
    expect(ticks.every(value => Number.isInteger(value) && min <= value && value <= max)).toBe(true)
    if (low < 0 && high > 0) expect(ticks[0]).toBe(0)
    if (high < 0) expect(ticks.at(-1)).toBeLessThan(0)
  })

  it('distinguishes a flat known profile from a completely unknown one', () => {
    expect(elevationDomain([])).toBeUndefined()
    expect(elevationDomain([[sample(0, NaN)]])).toBeUndefined()
    expect(elevationDomain([[sample(0, 27), sample(200, 27)]])).toMatchObject({ min: 22, max: 32 })
  })
})

describe('elevation distance buckets', () => {
  it('retains narrow peaks, troughs and intermediate boundaries on a 1545 km route', () => {
    const route = Array.from({ length: 154501 }, (_, i) => sample(i * 10, 52))
    route[35681].ele = 1280
    route[35682].ele = -3
    const edges = [route[1853], route[73571], route[73572]]
    for (const width of [360, 600]) {
      const out = sampleElevationBuckets([route], width, 1545000, edges.map(p => p.distanceM))
      expect(out[0]).toBe(route[0])
      expect(out.at(-1)).toBe(route.at(-1))
      for (const p of [...edges, route[35681], route[35682]]) expect(out).toContain(p)
      expect(out.length).toBeLessThanOrEqual(2 * width + 5)
      expect(out.every((p, i) => !i || p!.distanceM > out[i - 1]!.distanceM)).toBe(true)
    }
  })

  it('bins by distance despite uneven sample density and keeps each gap intact', () => {
    const dense = Array.from({ length: 1000 }, (_, i) => sample(i / 10, 10))
    const sparse = [sample(340, 34), sample(350, 12), sample(400, 36), sample(420, 20)]
    const tail = [sample(560, 50), sample(900, 51)]
    const single = sample(950, 52)
    const out = sampleElevationBuckets([[...dense, ...sparse], [], tail, [single]], 3, 960, [410])
    expect(out).toEqual([dense[0], sparse[1], sparse[2], sparse[3], null, ...tail, null, single])
  })

  it('reserves peak window grade and signed elevation change for details', () => {
    const risk: RouteRiskSegment = { kind: 'steep', label: '陡下坡 15.7% · 258 m', distanceM: 258, coordinates: [] }
    expect(steepRiskDetails(risk)).toBe('')
    expect(steepRiskDetails({ ...risk, maxGradePct: 22.1, elevationChangeM: -40.51 })).toBe('最大窗口坡度 22.1% · 下降 41 m')
  })
})
