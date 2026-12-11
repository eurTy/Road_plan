import { describe, expect, it } from 'vitest'
import { chooseCyclingStrategy, cyclingRouteMetrics } from '../main/routing/cycling-strategy'
import { destinationPointMeters } from '../shared/geo'
import type { Coord } from '../shared/types'

type Metrics = Parameters<typeof chooseCyclingStrategy>[1]

function road(distanceM: number, override: Partial<Metrics> = {}): Metrics {
  return { distanceM, ascentM: 700, elevationSource: 'local-brouter',
    mainRoadM: 0, secondaryRoadM: 0, classifiedM: distanceM, continuityM: 0, ...override }
}

describe('Cycling strategy decisions relative to the shortest legal road', () => {
  it('uses mapped physical road lengths for class shares, including plain roads in the denominator', () => {
    const vertices: Coord[] = [0, 2000, 5500, 8000, 10_000].map((offset) =>
      [...destinationPointMeters(36, 0, Math.PI / 2, offset), 25])
    const tags = ['highway=primary ref=G228', 'highway=trunk ref=G228 bicycle=yes bridge=yes',
      'highway=secondary', 'highway=residential']
    const metrics = cyclingRouteMetrics({
      source: 'local-brouter', coordinates: vertices, ascentM: 0,
      parts: [{ startIndex: 0, endIndex: 2, source: 'local-brouter', roadRef: 'G228' },
        { startIndex: 2, endIndex: 4, source: 'local-brouter' }],
      // The provider's reported lengths intentionally disagree with the matched geometry.
      auditRows: tags.map((tags, i) => ({ tags, slice: vertices.slice(i, i + 2), distM: 999 }))
    })
    expect(metrics.distanceM).toBeCloseTo(10_000, 0)
    expect(metrics.mainRoadM).toBeCloseTo(5500, 0)
    expect(metrics.secondaryRoadM).toBeCloseTo(2500, 0)
    expect(metrics.mainRoadM / metrics.distanceM).toBeCloseTo(.55)
    expect(metrics.continuityM).toBeCloseTo(5500, 0)
  })

  it('counts a newly joined highway from the start of a co-signed section', () => {
    const vertices = [0, 1000, 4000, 7000, 9000].map((m) => destinationPointMeters(36, 0, Math.PI / 2, m))
    const refs = ['G228', 'G228;G324', 'G324', 'G324']
    const metrics = cyclingRouteMetrics({ coordinates: vertices, source: 'local-brouter', ascentM: 0,
      auditRows: refs.map((ref, i) => ({ tags: 'highway=primary ref=' + ref, slice: vertices.slice(i, i + 2), distM: 0 })) })
    expect(metrics.continuityM).toBeCloseTo(8000, 0)
  })

  it('keeps distance independent of road class, national continuity and ascent', () => {
    const short = road(100_000)
    const highway = road(100_001, { mainRoadM: 100_001, continuityM: 100_001, ascentM: 0 })
    expect(chooseCyclingStrategy('cycle-shortest', short, [highway])).toBe(0)
  })

  it.each([
    [20_000, 1_600, 1], [20_000, 1_601, 0],
    [200_000, 8_000, 1], [200_000, 8_001, 0]
  ])('caps a main-road detour of %i + %i metres', (shortest, extra, selected) => {
    const d = shortest + extra
    expect(chooseCyclingStrategy('cycle-main', road(shortest), [road(d, { mainRoadM: d })])).toBe(selected)
  })

  it('uses the distinct primary, secondary and ordinary-road costs across the whole route', () => {
    const d0 = road(100_000)
    // 102 km of secondary road costs 97.92 km, 105 km costs 100.8 km.
    expect(chooseCyclingStrategy('cycle-main', d0, [road(102_000, { secondaryRoadM: 102_000 })])).toBe(1)
    expect(chooseCyclingStrategy('cycle-main', d0, [road(105_000, { secondaryRoadM: 105_000 })])).toBe(0)
    // A 104 km route with only 25 km of primary road costs 101.5 km.
    expect(chooseCyclingStrategy('cycle-main', d0, [road(104_000, { mainRoadM: 25_000 })])).toBe(0)
  })

  it('breaks equal main-road cost by actual length, then by continuous national-road mileage', () => {
    const d0 = road(100_000)
    // The 40 km primary section saves exactly the four additional kilometres.
    const longerTie = road(104_000, { mainRoadM: 40_000, continuityM: 40_000 })
    expect(chooseCyclingStrategy('cycle-main', d0, [longerTie])).toBe(0)
    const first = road(102_000, { mainRoadM: 60_000, continuityM: 10_000 })
    const continuous = { ...first, continuityM: 42_000 }
    expect(chooseCyclingStrategy('cycle-main', d0, [first, continuous])).toBe(2)
    expect(chooseCyclingStrategy('cycle-main', d0, [continuous, first])).toBe(1)
  })

  it('requires a positive net climbing benefit with a 20 m noise allowance', () => {
    const d0 = road(100_000)
    // 20 × (50 − 20) − 3,000 = −2,400 m. A measurable 50 m saving is insufficient.
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [road(103_000, { ascentM: 650 })])).toBe(0)
    // 20 × (200 − 20) − 3,000 = 600 m.
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [road(103_000, { ascentM: 500 })])).toBe(1)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [road(100_000, { ascentM: 680 })])).toBe(0)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [road(100_600, { ascentM: 650 })])).toBe(0)
  })

  it.each([
    [20_000, 1_000, 1], [20_000, 1_001, 0],
    [200_000, 5_000, 1], [200_000, 5_001, 0]
  ])('caps a low-climb detour of %i + %i metres despite high savings', (shortest, extra, selected) => {
    expect(chooseCyclingStrategy('cycle-low-climb', road(shortest),
      [road(shortest + extra, { ascentM: 200 })])).toBe(selected)
  })

  it('maximizes the net climbing benefit and breaks ties by distance', () => {
    const d0 = road(100_000)
    const near = road(102_000, { ascentM: 530 }) // net 1 km
    const far = road(103_000, { ascentM: 480 }) // net 1 km
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [far, near])).toBe(2)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [near, far])).toBe(1)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [near, { ...far, ascentM: 460 }])).toBe(2)
  })

  it('falls back to shortest when elevation is missing or comes from a different source', () => {
    const d0 = road(100_000)
    const easier = road(102_000, { ascentM: 150 })
    expect(chooseCyclingStrategy('cycle-low-climb', { ...d0, ascentM: undefined }, [easier])).toBe(0)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [{ ...easier, ascentM: undefined }])).toBe(0)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [{ ...easier, elevationSource: undefined }])).toBe(0)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [{ ...easier, elevationSource: 'online-brouter' }])).toBe(0)
  })

  it('compares climbing across a fully known fork when only the identical shared tail lacks heights', () => {
    const origin: Coord = [36, 0, 10], meet: Coord = [36.08, 0, 10]
    const tail: Coord[] = [[36.083, 0], [36.088, 0, 15]]
    const baseline: Coord[] = [origin, [36.04, 0, 210], meet, ...tail]
    const easier: Coord[] = [origin, [36.04, 0.001, 30], meet, ...tail]
    const metrics = (coordinates: Coord[], ascentM: number) => cyclingRouteMetrics({
      source: 'local-brouter', coordinates, ascentM, auditIncomplete: true, elevationSource: 'fuzhou-tiles'
    })
    const shortest = metrics(baseline, 200)
    expect(shortest.ascentM).toBeUndefined()
    expect(chooseCyclingStrategy('cycle-low-climb', shortest, [metrics(easier, 20)])).toBe(1)
    for (const hole of [1, 2]) {
      const unknown = easier.map((p, i): Coord => i === hole ? [p[0], p[1]] : p)
      expect(chooseCyclingStrategy('cycle-low-climb', shortest, [metrics(unknown, 0)])).toBe(0)
    }
  })
})
