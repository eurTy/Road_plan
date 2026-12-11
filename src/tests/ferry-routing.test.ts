import { describe, expect, it, vi } from 'vitest'
import { computeGeodesicLengthMeters } from '../shared/geo'
import type { Coord, RoutePart, RouteResult, RouteReviewOption } from '../shared/types'
import { buildProviderFerryRoute, markFerryParts } from '../main/routing/ferry-routing'

type Point = [number, number]
const streets: Point[] = [[121, 30.99], [121, 30.992], [121, 31], [121.001, 31.006], [121, 31.012], [121.003, 31.016], [121.003, 31.018]]
const [start, via, north, water, south, exit, end] = streets
const leg = (coordinates: Coord[], parts?: RoutePart[]): RouteResult => ({
  source: 'local-brouter', coordinates, parts, distanceM: computeGeodesicLengthMeters(coordinates), ascentM: 0, descentM: 0
})
const returned: RouteReviewOption = {
  id: 'amap-2', mode: 'cycle-main', hasFerry: true, distanceM: computeGeodesicLengthMeters(streets), coordinates: streets,
  parts: [
    { source: 'amap-cycling', startIndex: 0, endIndex: 2 },
    { source: 'amap-cycling', startIndex: 2, endIndex: 4, ferry: { name: '客渡', bicycle: 'unknown' } },
    { source: 'amap-cycling', startIndex: 4, endIndex: 6 }
  ]
}
const sailing = (geometry: Coord[], access: 'allowed' | 'dismount' = 'allowed') =>
  leg(geometry, [{ source: 'local-brouter', startIndex: 0, endIndex: geometry.length - 1, ferry: { bicycle: access } }])

describe('ferry edges and their two shore connections', () => {
  it('keeps actual water edges, directional boarding terms and the unmodified road approaches', () => {
    const parts: RoutePart[] = [{ source: 'local-brouter', startIndex: 0, endIndex: 6 }]
    const tag = (tags: string) => [{ tags, distM: 1370, slice: streets.slice(2, 5) }]
    const tagged = (value: string) => markFerryParts(streets, parts, tag('route=ferry ' + value))
    expect(tagged('bicycle=yes access=no')).toEqual([
      { ...parts[0], endIndex: 2 }, { ...parts[0], startIndex: 2, endIndex: 4, ferry: { bicycle: 'allowed' } }, { ...parts[0], startIndex: 4 }
    ])
    expect(tagged('bicycle=no bicycle:backward=dismount reversedirection=yes')?.[1].ferry?.bicycle).toBe('dismount')
    expect(tagged('bicycle=yes bicycle:conditional=no @ (winter)')?.[1].ferry?.bicycle).toBe('unknown')
    expect(tagged('foot=yes')?.[1].ferry?.bicycle).toBe('unknown')
    for (const value of ['bicycle=no foot=yes', 'bicycle=yes bicycle:forward=no', 'access:forward=permit']) expect(tagged(value)).toBeUndefined()
    expect(markFerryParts(streets, parts, tag('highway=service name=轮渡路'))).toBe(parts)
  })

  it('retains every via point and provider water vertex while checking a second offshore position if the first snaps to a road', async () => {
    const solve = vi.fn(async (points: Point[]) => leg(points))
    const probe = vi.fn().mockResolvedValueOnce(leg([north, south])).mockResolvedValueOnce(sailing([north, water, south]))
    const result = await buildProviderFerryRoute(returned, [start, via, exit, end], 1, solve, new AbortController().signal, probe)
    expect(result?.coordinates).toEqual(streets)
    expect(result?.distanceM).toBe(Math.round(computeGeodesicLengthMeters(streets)))
    expect(result?.parts?.map((p) => [p.startIndex, p.endIndex, p.ferry?.bicycle])).toEqual([[0, 2, undefined], [2, 4, 'allowed'], [4, 6, undefined]])
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('retains uncertainty for a reversed boat, another landing or a boat mixed with a road', async () => {
    for (const evidence of [sailing([south, water, north]), sailing([north, water, [121.002, 31.012]]),
      sailing([north, [121.01, 31.006], south]), leg([north, water, south], [
        { source: 'local-brouter', startIndex: 0, endIndex: 1, ferry: { bicycle: 'allowed' } },
        { source: 'local-brouter', startIndex: 1, endIndex: 2 }
      ])]) {
      const result = await buildProviderFerryRoute(returned, [start, end], 0, async (points) => leg(points),
        new AbortController().signal, async () => evidence)
      expect(result?.parts?.find((p) => p.ferry)?.ferry?.bicycle).toBe('unknown')
    }
  })

  it('rejects inaccessible or displaced shore connections and an incomplete water geometry', async () => {
    const detached = async (points: Point[]) => leg(points.map(([x, y]): Coord => [x + 0.004, y]))
    const otherBoat = async (points: Point[]) => sailing(points)
    const signal = new AbortController().signal
    const outside: Point[] = [[120.998, 30.985], [121.008, 31.025]]
    for (const solve of [detached, otherBoat]) expect(await buildProviderFerryRoute(returned, outside, 0, solve, signal)).toBeUndefined()
    const broken = { ...returned, parts: returned.parts?.slice(1) }
    expect(await buildProviderFerryRoute(broken, [start, end], 0, async (points) => leg(points), signal)).toBeUndefined()
  })

  it('uses complete street-to-dock provider steps when the query starts and ends at the requested stops', async () => {
    const solve = vi.fn(async () => { throw Error('no routable road on the floating pier') })
    const result = await buildProviderFerryRoute(returned, [start, end], 0, solve, new AbortController().signal)
    expect(solve).not.toHaveBeenCalled()
    expect(result?.coordinates).toEqual(streets)
    expect(result?.parts?.map((p) => [p.startIndex, p.endIndex])).toEqual([[0, 2], [2, 4], [4, 6]])
  })

  it('ends at a nearby waypoint on the provider exit road before a one-way bypass', async () => {
    const first: Point = [121, 30.996]
    const last: Point = [121.0015, 31.014]
    const solve = vi.fn(async () => leg([exit, [121.01, 31.02], last]))
    const route = await buildProviderFerryRoute(returned, [first, last], 0, solve, new AbortController().signal)
    expect(solve).not.toHaveBeenCalled()
    expect(route?.coordinates).toEqual([first, north, water, south, last])
    expect(route?.parts?.map((p) => [p.startIndex, p.endIndex])).toEqual([[0, 1], [1, 3], [3, 4]])
  })

  it('allows the small graph offset only for a provider queried with the exact stop', async () => {
    const last: Point = [end[0], end[1] + 0.00003]
    const solve = async () => ({ ...leg([south, end]), source: 'direct' as const })
    const signal = new AbortController().signal
    expect(await buildProviderFerryRoute(returned, [start, last], 0, solve, signal)).toBeUndefined()
    const aligned = await buildProviderFerryRoute(returned, [start, last], 0, solve, signal, undefined, true)
    expect(aligned?.coordinates).toEqual([...streets.slice(0, -1), last])
    const further: Point = [end[0], end[1] + 0.00005]
    expect(await buildProviderFerryRoute(returned, [start, further], 0, solve, signal, undefined, true)).toBeUndefined()
  })

  it('excludes a prohibited sailing matched to both landings but does not transfer the ban from another boat', async () => {
    const solve = async (points: Point[]) => leg(points)
    const signal = new AbortController().signal
    const blocked = { ...leg([north, water, south]), source: 'direct' as const, deniedSailing: true }
    expect(await buildProviderFerryRoute(returned, [start, end], 0, solve, signal, async () => blocked)).toBeUndefined()
    const nextPier = { ...blocked, coordinates: [north, water, [121.005, 31.012] as Coord] }
    const other = await buildProviderFerryRoute(returned, [start, end], 0, solve, signal, async () => nextPier)
    expect(other?.parts?.find((p) => p.ferry)?.ferry?.bicycle).toBe('unknown')
  })
})
