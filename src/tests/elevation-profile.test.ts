import { describe, expect, it } from 'vitest'
import { elevationDomain, sampleElevationBuckets, steepRiskDetails } from '../renderer/src/components/elevation-profile'
import type { ElevationSample, RouteRiskSegment } from '../shared/types'

function sample(distanceM: number, ele: number): ElevationSample {
  return { ele, distanceM, gradePct: null, lon: 0, lat: 0 }
}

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
