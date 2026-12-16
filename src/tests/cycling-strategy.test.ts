import { describe, expect, it } from 'vitest'
import { chooseCyclingStrategy, compareAscent, cyclingRouteMetrics, mainRoadBudgetClipped, mainRoadSelection, weightedRoadDistance } from '../main/routing/cycling-strategy'
import { destinationPointMeters } from '../shared/geo'
import type { Coord } from '../shared/types'

type Metrics = Parameters<typeof chooseCyclingStrategy>[1]

function road(distanceM: number, override: Partial<Metrics> = {}): Metrics {
  return { distanceM, ascentM: 700, elevationSource: 'local-brouter',
    mainRoadM: 0, secondaryRoadM: 0, classifiedM: distanceM, continuityM: 0, ...override }
}

describe('Cycling strategy decisions relative to the shortest legal road', () => {
  it.each(['primary', 'secondary', 'trunk'])('counts %s ramps in the same class as their parent roads', type => {
    const coordinates: Coord[] = [[36, 0, 1], [36, .01, 1]]
    const metrics = (name: string) => cyclingRouteMetrics({ source: 'local-brouter', coordinates, ascentM: 0,
      auditRows: [{ tags: 'highway=' + name, slice: coordinates, distM: 1112 }] })
    const { mainRoadM, secondaryRoadM, roadAdjustmentM } = metrics(type)
    expect(mainRoadM + secondaryRoadM).toBeGreaterThan(1100)
    expect(metrics(type + '_link')).toMatchObject({ mainRoadM, secondaryRoadM, roadAdjustmentM })
  })
  it('can replace an incompletely classified baseline only with a complete legal option inside the budget', () => {
    const baseline = road(10000, { classifiedM: 2000 })
    expect(mainRoadSelection(baseline, [road(10010, { classifiedM: 9000 }), road(10200)]).index).toBe(2)
    expect(mainRoadSelection(baseline, [road(18000)]).index).toBe(0)
  })
  it('only prioritizes a distance-constrained comparison when the absolute leg limit binds', () => {
    for (const distance of [18000, 51000, 140000, 230000, 250000, 260000]) expect(mainRoadBudgetClipped(distance)).toBe(false)
    expect(mainRoadBudgetClipped(240000)).toBe(true)
    const base = road(240000, { mainRoadM: 145000, ascentM: 2450 })
    const flat = road(246500, { mainRoadM: 188000, ascentM: 1870 })
    expect(mainRoadSelection(base, [flat]).index).toBe(1)
    expect(mainRoadSelection(base, [{ ...flat, distanceM: 250001 }]).index).toBe(0)
    expect(mainRoadSelection(base, [{ ...flat, mainRoadM: 100000 }]).index).toBe(0)
  })

  it('keeps the final main-road score consistent with the exposed trunk exception and flat surface penalties', () => {
    const vertices: Coord[] = [[36, 0, 20], [...destinationPointMeters(36, 0, Math.PI / 2, 1000), 20]]
    const adjustment = (tags: string) => cyclingRouteMetrics({ source: 'local-brouter', coordinates: vertices,
      ascentM: 0, auditRows: [{ tags, slice: vertices, distM: 1000 }] }).roadAdjustmentM
    expect(adjustment('highway=trunk lanes=3 cycleway:both=separate')).toBeCloseTo(450, 0)
    expect(adjustment('highway=trunk oneway=yes')).toBe(0)
    expect(adjustment('highway=trunk lanes=2 maxspeed=70')).toBe(0)
    expect(adjustment('highway=trunk oneway=yes route_bicycle_rcn=yes')).toBeCloseTo(-20, 0)
    expect(adjustment('highway=trunk maxspeed=80 route_bicycle_lcn=yes')).toBeCloseTo(450, 0)
    expect(adjustment('highway=trunk oneway=yes bridge=yes')).toBeCloseTo(450, 0)
    expect(adjustment('highway=trunk lanes=2 tunnel=yes route_bicycle_ncn=yes')).toBeCloseTo(450, 0)
    expect(adjustment('highway=trunk lanes=3 bicycle=yes')).toBe(0)
    expect(adjustment('highway=trunk lanes=3 cycleway=track')).toBeCloseTo(-100, 0)
    expect(adjustment('highway=residential surface=dirt')).toBeCloseTo(1000, 0)
    expect(adjustment('highway=tertiary surface=fine_gravel')).toBeCloseTo(300, 0)
  })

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
    [10_000, 800, 1], [10_000, 801, 0], [50_000, 4000, 1], [50_000, 4001, 0],
    [100_000, 8_000, 1], [100_000, 8_001, 0],
    [200_000, 12_000, 1], [200_000, 12_001, 0],
    [242_000, 8_000, 1], [242_000, 8_001, 0]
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

  it('uses eight metres per saved metre in main-road scoring with comparable elevations', () => {
    const shortest = road(10_000, { ascentM: 70 })
    const steeperMain = road(10_300, { mainRoadM: 7000, ascentM: 140 })
    const flatter = road(10_700, { mainRoadM: 4000, ascentM: 45 })
    const beyondCap = road(10_801, { mainRoadM: 10_801, ascentM: 0 })
    const alternatives = [steeperMain, flatter, beyondCap]
    expect(mainRoadSelection(shortest, alternatives)).toEqual({ index: 0, elevationComparable: true })
    expect(mainRoadSelection(shortest, [{ ...flatter, ascentM: 32 }]).index).toBe(1)
    expect(mainRoadSelection(shortest, [{ ...flatter, ascentM: 33 }]).index).toBe(0)
    expect(mainRoadSelection(shortest, [steeperMain, { ...flatter, elevationSource: 'online' }]))
      .toEqual({ index: 0, elevationComparable: true })
    expect(mainRoadSelection(shortest, [{ ...steeperMain, elevationSource: 'online' }]))
      .toEqual({ index: 1, elevationComparable: false })
  })

  it('never discards a comparable ascent saving in a second road-only comparison', () => {
    const base = road(10000, { mainRoadM: 5000, ascentM: 500 })
    const flat = road(10200, { mainRoadM: 6000, ascentM: 100 })
    const missing = road(10150, { mainRoadM: 6000, ascentM: undefined })
    expect([base, flat, missing].map(weightedRoadDistance)).toEqual([9500, 9600, 9550])
    expect(mainRoadSelection(base, [flat])).toEqual({ index: 1, elevationComparable: true })
    expect(mainRoadSelection(base, [missing])).toEqual({ index: 0, elevationComparable: false })
    for (const candidates of [[flat, missing], [missing, flat]]) {
      expect(mainRoadSelection(base, candidates)).toEqual({ index: candidates.indexOf(flat) + 1, elevationComparable: true })
    }
  })

  it('uses road costs only when all eligible alternatives are incomparable, excluding over-budget evidence', () => {
    const base = road(10000, { mainRoadM: 5000 })
    const unknown = road(10100, { mainRoadM: 8000, ascentM: undefined })
    const offGraph = road(10200, { mainRoadM: 8500, elevationSource: 'other' })
    const tooFar = road(10801, { ascentM: 0 })
    const known = road(10300, { mainRoadM: 3000, ascentM: 720 })
    expect(mainRoadSelection(base, [unknown, offGraph, tooFar])).toEqual({ index: 1, elevationComparable: false })
    expect(mainRoadSelection(base, [unknown, offGraph, known])).toEqual({ index: 0, elevationComparable: true })
    expect(mainRoadSelection({ ...base, classifiedM: 10 }, [unknown, known])).toEqual({ index: 2, elevationComparable: true })
  })

  it('keeps earlier physical-road bonuses from overriding the updated on-road quality and signal weights', () => {
    const first: Coord = [36, 0, 10], last: Coord = [...destinationPointMeters(36, 0, Math.PI / 2, 1000), 10]
    const measured = (tags: string, nodeTags?: string) => cyclingRouteMetrics({ coordinates: [first, last], ascentM: 0,
      source: 'local-brouter', auditRows: [{ tags, nodeTags, distM: 1000, slice: [first, last] }] })
    const cost = (tags: string, nodeTags?: string) => weightedRoadDistance(measured(tags, nodeTags))
    expect(cost('highway=trunk lanes=3')).toBeGreaterThan(cost('highway=tertiary'))
    expect(cost('highway=primary cycleway=separate')).toBeCloseTo(cost('highway=primary'), 6)
    expect(cost('highway=primary cycleway=lane')).toBeGreaterThan(cost('highway=cycleway'))
    expect(cost('highway=tertiary surface=gravel') - cost('highway=tertiary surface=asphalt')).toBeCloseTo(1000, 3)
    expect(cost('highway=track surface=concrete:plates')).toBeLessThan(cost('highway=track surface=ground'))
    expect(cost('highway=primary', 'highway=traffic_signals') - cost('highway=primary')).toBeCloseTo(55)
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

  it('ranks comparable ascent first even when the saving is small', () => {
    const d0 = road(100_000)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [road(103_000, { ascentM: 650 })])).toBe(1)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [road(103_000, { ascentM: 500 })])).toBe(1)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [road(100_000, { ascentM: 680 })])).toBe(1)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [road(100_600, { ascentM: 699 })])).toBe(1)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [road(99_000, { ascentM: 701 })])).toBe(0)
  })

  it.each([
    [20_000, 1_600, 1], [20_000, 1_601, 0],
    [10_000, 800, 1], [10_000, 801, 0], [50_000, 4000, 1], [50_000, 4001, 0],
    [100_000, 8_000, 1], [100_000, 8_001, 0],
    [200_000, 12_000, 1], [200_000, 12_001, 0],
    [241_700, 8_300, 1], [241_700, 8_301, 0]
  ])('caps a low-climb detour of %i + %i metres despite high savings', (shortest, extra, selected) => {
    expect(chooseCyclingStrategy('cycle-low-climb', road(shortest),
      [road(shortest + extra, { ascentM: 200 })])).toBe(selected)
  })

  it('breaks equal climb ties by distance regardless of candidate order', () => {
    const d0 = road(100_000)
    const near = road(102_000, { ascentM: 530 })
    const far = road(103_000, { ascentM: 530 })
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [far, near])).toBe(2)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [near, far])).toBe(1)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [near, { ...far, ascentM: 460 }])).toBe(2)
  })

  it('never climbs more than either eligible main-road or distance winner on complete comparable data', () => {
    for (const distance of [1_000, 30_000, 100_000, 180_000, 246_000]) {
      const base = road(distance)
      for (const ratio of [1, 1.02, 1.055, 1.08, 1.10]) {
        for (const ascentM of [500, 699, 700, 735]) {
          const major = road(distance * ratio, { mainRoadM: distance * ratio, ascentM })
          const grades = road(distance * 1.03, { ascentM: 695 })
          for (const pool of [[major, grades], [grades, major]]) {
            const selected = [base, ...pool][chooseCyclingStrategy('cycle-low-climb', base, pool)]
            const main = [base, major][mainRoadSelection(base, [major]).index]
            expect(selected.ascentM).toBeLessThanOrEqual(Math.min(base.ascentM!, main.ascentM!))
          }
        }
      }
    }
  })

  it('falls back to shortest when elevation is missing or comes from a different source', () => {
    const d0 = road(100_000)
    const easier = road(102_000, { ascentM: 150 })
    expect(chooseCyclingStrategy('cycle-low-climb', { ...d0, ascentM: undefined }, [easier])).toBe(0)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [{ ...easier, ascentM: undefined }])).toBe(0)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [{ ...easier, elevationSource: undefined }])).toBe(0)
    expect(chooseCyclingStrategy('cycle-low-climb', d0, [{ ...easier, elevationSource: 'online-brouter' }])).toBe(0)
  })

  it.each([false, true])('compares independently missing edges on audited forks with an unknown common endpoint (reversed=%s)', reversed => {
    const fork = (gain: number, gap: number, offset: number, incomplete = false) => {
      const line: Coord[] = [[5, 40, 20], [5.3, 40 + offset, 20 + gain], [5.8, 40, 20],
        [6 - gap, 40, 20], [6, 40]]
      if (reversed) line.reverse()
      return cyclingRouteMetrics({ coordinates: line, source: 'local-brouter', ascentM: gain, auditIncomplete: true,
        accessDataMissing: incomplete, auditRows: [{ tags: 'highway=primary', slice: line, distM: 90000 }] })
    }
    const distance = fork(1235, .011, 0), main = fork(720, .001, .022), climb = fork(712, .001, .025)
    expect(compareAscent(distance, main)).toMatchObject({ method: 'bounded', saving: 515 })
    expect(chooseCyclingStrategy('cycle-low-climb', distance, [main, climb])).toBe(2)
    expect(chooseCyclingStrategy('cycle-shortest', distance, [climb, main])).toBe(0)
    expect(compareAscent(distance, fork(1220, .001, .002))).toBeUndefined()
    expect(compareAscent(distance, fork(0, .09, .002))).toBeUndefined()
    expect(compareAscent(distance, fork(0, .003, .002, true))).toBeUndefined()
  })

  it('charges only non-shared missing spans when audited profiles take different forks', () => {
    function fork(gain: number, shape: 'base' | 'road' | 'terrain' | 'shifted' | 'repeat' | 'reverse') {
      const line: Coord[] = [[0, 0, 0], [.1, 0, gain], [.2, 0, 0], [.2002, 0, 0], [.3, 0, 0], [.304, 0, 0]]
      const missing = shape === 'base' ? [4] : shape === 'terrain' ? [2] : [2, 4]
      if (shape === 'shifted') line[5][1] += .000001
      if (shape === 'reverse') [line[4], line[5]] = [line[5], line[4]]
      if (shape === 'repeat') {
        line.push(line[4], line[5])
        missing.push(6)
      }
      line.push([.6, 0, 0])
      return cyclingRouteMetrics({ coordinates: line, source: 'local-brouter', ascentM: gain, auditIncomplete: true,
        parts: missing.map(startIndex => ({ source: 'local-brouter', startIndex, endIndex: startIndex + 1, gradeUnknown: true })),
        auditRows: [{ tags: 'highway=primary', slice: line, distM: 66717 }] })
    }
    const base = fork(475, 'base'), main = fork(389, 'road'), terrain = fork(407, 'terrain')
    expect(compareAscent(base, main)).toEqual({ saving: 86, method: 'bounded' })
    expect(compareAscent(main, base)).toEqual({ saving: -86, method: 'bounded' })
    expect(chooseCyclingStrategy('cycle-low-climb', base, [terrain, main])).toBe(2)
    expect(chooseCyclingStrategy('cycle-low-climb', base, [main, terrain])).toBe(1)
    for (const kind of ['shifted', 'repeat', 'reverse'] as const) {
      expect(compareAscent(base, fork(389, kind))).toBeUndefined()
    }
    expect(compareAscent(base, fork(473, 'road'))).toBeUndefined()
  })

  it('compares two known forks around the same directed gap but never different or additional holes', () => {
    const metrics = (coordinates: Coord[]) => cyclingRouteMetrics({
      source: 'local-brouter', coordinates, ascentM: 0, auditIncomplete: true
    })
    const mid: Coord[] = [[36.04, 0, 10], [36.05, 0], [36.06, 0, 10]]
    const a = metrics([[36, 0, 10], [36.02, 0, 300], ...mid, [36.08, 0, 50], [36.1, 0, 10]])
    const candidate = (gap: Coord[]) => metrics([[36, 0, 10], [36.02, .001, 20], ...gap, [36.08, .002, 20], [36.1, 0, 10]])
    expect(chooseCyclingStrategy('cycle-low-climb', a, [candidate(mid)])).toBe(1)
    expect(chooseCyclingStrategy('cycle-low-climb', a, [candidate([mid[0], [36.05, .001], mid[2]])])).toBe(0)
    expect(chooseCyclingStrategy('cycle-low-climb', a, [candidate([...mid, [36.07, 0]])])).toBe(0)
  })

  it('allows sub-metre endpoint rounding without relaxing shared gap or vertical matching', () => {
    const sample = (offset: number, z: number, peak: number, shift = 0) => cyclingRouteMetrics({
      source: 'local-brouter', auditIncomplete: true, ascentM: peak - 20,
      coordinates: [[36 + offset, 0, z], [36.01, 0, peak], [36.02, 0, 20], [36.022 + shift, 0],
        [36.024, 0, 20], [36.05, 0, 20]]
    })
    const select = (route: ReturnType<typeof sample>) => chooseCyclingStrategy('cycle-low-climb', sample(0, 20, 180), [route])
    expect(select(sample(.000002, 20, 40))).toBe(1)
    expect(select(sample(.00003, 20, 40))).toBe(0)
    expect(select(sample(.000002, 23, 40))).toBe(0)
    expect(select(sample(.000002, 20, 40, .000002))).toBe(0)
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
