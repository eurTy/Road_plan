import { describe, expect, it } from 'vitest'
import { addRouteAlternative, anchorReviewCorridor, corridorGuides, followsCorridor } from '../main/routing/route-alternatives'
import { compareRoutePaths, type AuditedGeometry } from '../main/routing/route-equivalence'
import { computeGeodesicLengthMeters, fastHaversineMeters } from '../shared/geo'
import type { Coord, RouteAlternative, RouteGeometry } from '../shared/types'

function position(x: number, y = 0): [number, number] {
  return [118 + x / 100000, 25 + y / 111000]
}
function path(coordinates: Coord[]): RouteGeometry {
  return { coordinates, distanceM: Math.round(computeGeodesicLengthMeters(coordinates)), ascentM: 0, descentM: 0 }
}
function tagged(coordinates: Coord[], tags: string | string[]): AuditedGeometry {
  return { ...path(coordinates), auditRows: coordinates.slice(1).map((_, i) => {
    const slice = coordinates.slice(i, i + 2)
    return { slice, tags: typeof tags === 'string' ? tags : tags[i], distM: computeGeodesicLengthMeters(slice) }
  }) }
}
const meta = { id: '0-alternate', section: 0, source: 'brouter' } as const
const choices = (): RouteAlternative[] => []

describe('complete route alternatives', () => {
  const base = path([position(0), position(100), position(500), position(900), position(1000)])
  const branch = [position(0), position(100), position(500, 140), position(900), position(1000)]

  it('keeps a real sailing distinct from an overlapping road and prefers confirmed boarding for duplicate ferry options', () => {
    const onWater = (bicycle: 'allowed' | 'unknown'): RouteGeometry => ({ ...path(base.coordinates),
      parts: [{ startIndex: 0, endIndex: 4, source: 'local-brouter', ferry: { bicycle } }] })
    const offered = choices()
    addRouteAlternative(offered, base, onWater('unknown'), { ...meta, source: 'amap' })
    addRouteAlternative(offered, base, onWater('allowed'), meta)
    expect(offered).toHaveLength(1)
    expect(offered[0].source).toBe('brouter')
    expect(offered[0].path.parts?.[0].ferry?.bicycle).toBe('allowed')
  })

  it('keeps exact original endpoints through BRouter projection drift on the same graph edges', () => {
    const route = path([position(0.27), ...branch.slice(1, -1), position(999.72)])
    const offered = addRouteAlternative(choices(), base, route, meta)
    expect(offered?.path.coordinates).toEqual(branch)
    expect(offered?.path.distanceM).toBe(Math.round(computeGeodesicLengthMeters(branch)))
    expect(offered?.path.distanceM).toBeGreaterThan(1000)
    expect(base.coordinates[2]).toEqual(position(500))
    expect(route.coordinates[0]).toEqual(position(0.27))
  })

  it('rejects a mismatched carriageway even if its endpoint is less than a metre away', () => {
    const wrong = path([position(0, 0.7), position(100, 7), ...branch.slice(2)])
    expect(addRouteAlternative(choices(), base, wrong, meta)).toBeUndefined()
    expect(addRouteAlternative(choices(), base, path(branch.slice(1, -1)), meta)).toBeUndefined()
  })

  it('merges equivalent providers, ignores extra graph vertices and excludes an artificial return to a guide', () => {
    const items = choices()
    addRouteAlternative(items, base, path(branch), meta)
    addRouteAlternative(items, base, path([branch[0], position(52), ...branch.slice(1)]),
      { id: '2-amap-1', section: 2, source: 'amap' })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ id: meta.id, section: 2, source: 'amap' })
    const outAndBack = path([...branch.slice(0, 2), position(200, 20), branch[1], ...branch.slice(2)])
    expect(addRouteAlternative(items, base, outAndBack, meta)).toBeUndefined()
  })

  it('suppresses a tiny equal-distance deviation on a long leg with different vertex spacing', () => {
    const base = path([position(0), position(17000), position(20500), position(20520, 10), position(20540), position(80000)])
    const alternative = path([position(0), position(14000), position(20500), position(20520, -10), position(20540), position(68200), position(80000)])
    expect(Math.abs(base.distanceM - alternative.distanceM)).toBeLessThan(3)
    const offered = addRouteAlternative(choices(), base, alternative, meta)
    expect(offered).toBeUndefined()
  })

  it('uses the natural departure and rejoin when a local query doubles back to its bridgeheads', () => {
    const original = [0, 200, 400, 600, 800, 1000].map((x) => position(x))
    const upstream = position(200), downstream = position(800)
    const branch = [upstream, position(250, 160), position(750, 160), downstream]
    const reference = [position(400), ...branch, position(600)]
    const span = anchorReviewCorridor(original, [position(400), position(600)])(reference)
    expect(fastHaversineMeters(...upstream, span.coordinates[0][0], span.coordinates[0][1])).toBeLessThan(25)
    const last = span.coordinates.at(-1)!
    expect(fastHaversineMeters(...downstream, last[0], last[1])).toBeLessThan(25)
    const complete = [original[0], ...branch, original.at(-1)!]
    expect(Math.abs(computeGeodesicLengthMeters(complete) - computeGeodesicLengthMeters(original) - span.extraM)).toBeLessThan(50)
    const via = corridorGuides(span.coordinates, original, 12)
    expect(followsCorridor(span.coordinates, complete, via, true)).toBe(true)
  })

  it('distinguishes a parallel carriageway and a single intersecting point from an actual provider corridor', () => {
    const road = [position(100), position(400), position(800)]
    const guides = [position(220), position(450), position(700)]
    expect(followsCorridor(road, road, guides, true)).toBe(true)
    expect(followsCorridor(road, [position(100, 17), position(800, 17)], guides, true)).toBe(false)
    expect(followsCorridor(road, [position(450, -100), position(450, 100)], [position(450)], true)).toBe(false)
    expect(followsCorridor(road, [...road].reverse(), guides, true)).toBe(false)
  })
})

describe('number only distinct rideable choices', () => {
  const trunk = 'highway=trunk oneway=yes bridge=yes'
  const link = 'highway=trunk_link oneway=yes bridge=yes'
  const base: Coord[] = [position(0), position(400), position(900)]
  const parallel: Coord[] = [base[0], position(50, 11), position(850, 11), base[2]]

  it('suppresses the observed Shantou bridge approach with a two-metre full-leg difference', () => {
    const source: Coord[] = [[116.680731,23.301088],[116.676988,23.295851],[116.676307,23.295018],[116.675944,23.294605]]
    const nearby: Coord[] = [source[0],[116.68055,23.300967],[116.680188,23.30046],[116.679221,23.299108],
      [116.679034,23.298846],[116.678738,23.298513],[116.67845,23.29813],[116.678242,23.297855],
      [116.678199,23.297791],[116.678175,23.297753],[116.67803,23.297537],[116.677585,23.296871],
      [116.6774,23.296595],[116.677222,23.296343],[116.676962,23.295977],[116.676617,23.295543],
      [116.676604,23.295528],[116.676223,23.295064],source[3]]
    const alternative = tagged(nearby, nearby.slice(1).map((_, i) => i < 4 || i >= 13 ? link : 'highway=tertiary oneway=yes'))
    const original = tagged(source, trunk)
    expect(Math.abs(original.distanceM - alternative.distanceM)).toBeLessThanOrEqual(3)
    expect(compareRoutePaths(original, alternative).kind).toBe('near')
    expect(addRouteAlternative(choices(), original, alternative, meta)).toBeUndefined()
  })

  it.each([
    [trunk, 'highway=primary tunnel=yes'],
    [trunk + ' layer=1', link + ' layer=2'],
    [trunk, 'highway=cycleway bridge=yes bicycle=designated'],
    [trunk, link + ' cycleway:right=track']
  ])('preserves positively distinguished paths at equal distance: %s / %s', (left, right) => {
    const north = [base[0], position(50, 6), position(850, 6), base[2]]
    const south = [base[0], position(50, -6), position(850, -6), base[2]]
    const a = tagged(north, left), b = tagged(south, right)
    expect(Math.abs(a.distanceM - b.distanceM)).toBeLessThan(1)
    expect(addRouteAlternative(choices(), a, b, meta)).toBeDefined()
  })

  it.each([
    [trunk + ' bridge:name=North Bridge', link + ' bridge:name=Canal Bridge'],
    ['highway=residential name=East Street', 'highway=tertiary name=West Street'],
    ['highway=primary ref=G324', 'highway=primary ref=S210'],
    [trunk, link + ' bicycle=yes']
  ])('treats nearly parallel roads as one choice when only ordinary tags change: %s / %s', (left, right) => {
    expect(addRouteAlternative(choices(), tagged(base, left), tagged(parallel, right), meta)).toBeUndefined()
  })

  it('uses the actual retained road and its evidence when merging two alternatives', () => {
    const items = choices(), reference = tagged([base[0], position(400, -170), base[2]], 'highway=primary')
    addRouteAlternative(items, reference, tagged(base, trunk), { ...meta, roadRef: 'G228' })
    const stronger = tagged(parallel, link)
    addRouteAlternative(items, reference, stronger, { id: 'provider', section: 1, source: 'amap', bypass: true })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ id: meta.id, section: 1, source: 'amap', bypass: true })
    expect(items[0].roadRef).toBeUndefined()
    expect(items[0].path.coordinates).toEqual(stronger.coordinates)
    expect(items[0].path.distanceM).toEqual(stronger.distanceM)
    addRouteAlternative(items, reference, tagged(base, 'highway=cycleway bicycle=designated'), meta)
    expect(items).toHaveLength(2)
  })

  it('retains a documented access difference on an overlapping crossing', () => {
    const restricted = tagged(base, trunk)
    restricted.risks = [{ kind: 'bridge', label: '限行', access: 'prohibited', coordinates: base, distanceM: restricted.distanceM }]
    expect(compareRoutePaths(restricted, tagged(parallel, link)).kind).toBe('different')
  })

  it('omits one-block diversions even after they clear the usual parallel-road tolerance', () => {
    const road = [position(0), position(1000), position(1200), position(5000)]
    const block = [road[0], road[1], position(1000, 95), position(1200, 95), road[2], road[3]]
    const base = tagged(road, 'highway=primary name=Main Street')
    const short = tagged(block, 'highway=tertiary name=Park Street')
    expect(short.distanceM - base.distanceM).toBeGreaterThan(170)
    expect(addRouteAlternative(choices(), base, short, meta)).toBeUndefined()
    const distant = path([road[0], position(2500, -1600), road[3]])
    const alternatives = choices()
    addRouteAlternative(alternatives, distant, base, meta)
    addRouteAlternative(alternatives, distant, short, { ...meta, id: 'second' })
    expect(alternatives).toHaveLength(1)
  })

  it('does not combine two short ramp deviations into a new corridor', () => {
    const road = [0, 2100, 2300, 2500, 4100, 4300, 4500, 7800].map((x) => position(x))
    const ramps = road.map((p, i) => i === 2 || i === 5 ? [p[0], p[1] + 95 / 111000] as Coord : p)
    const original = tagged(road, 'highway=primary ref=G324')
    const changed = tagged(ramps, ramps.slice(1).map((_, i) => i === 1 || i === 4
      ? 'highway=primary_link bridge=yes bicycle=yes cycleway:right=track' : 'highway=primary ref=G324'))
    expect(addRouteAlternative(choices(), original, changed, meta)).toBeUndefined()
  })

  it('retains a short detour which actually bypasses the reviewed crossing', () => {
    const road = [position(0), position(100), position(180), position(260), position(360)]
    const alternate = [road[0], position(100, 130), position(180, 130), position(260, 130), road[4]]
    const crossing = road.slice(1, 4)
    const original = path(road), detour = path(alternate)
    expect(addRouteAlternative(choices(), original, detour, { ...meta, bypass: true })).toBeUndefined()
    expect(addRouteAlternative(choices(), original, detour, { ...meta, bypass: true }, crossing)).toBeDefined()
  })

  it('keeps two long corridors with equal total mileage without needing road names', () => {
    const alt = (y: number) => path([position(0), position(500, y), position(2100, y), position(2600)])
    const a = alt(100), b = alt(-100)
    expect(Math.abs(a.distanceM - b.distanceM)).toBeLessThan(2)
    expect(addRouteAlternative(choices(), a, b, meta)).toBeDefined()
  })

  it('can label an actual grade-separated crossing drawn at the exact same coordinates', () => {
    const items = choices()
    addRouteAlternative(items, tagged(base, trunk + ' layer=1'), tagged(base, 'highway=primary tunnel=yes layer=-1'), meta)
    expect(items).toHaveLength(1)
    expect(items[0].anchor).not.toEqual(base[0])
    expect(items[0].anchor).not.toEqual(base.at(-1))
  })
})
