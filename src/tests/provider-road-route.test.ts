import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { computeGeodesicLengthMeters } from '../shared/geo'
import type { Coord, RouteResult, RouteReviewOption } from '../shared/types'
import { attachProviderRoadPreview, connectProviderRoad, providerRoadGeometry, resolveEmergencyCyclingRoute, unresolvedCarriageway, verifyProviderRoadCrossings } from '../main/routing/provider-road-route'
import * as netFetch from '../main/routing/net-fetch'
import { auditStructureAccess } from '../main/routing/structure-access'

const call = new AbortController().signal
const pt = (x: number, y = 0): [number, number] => [117 + x / 100000, 24 + y / 100000]
const graph = (coordinates: Coord[], tags = 'highway=residential') => ({
  source: 'online-brouter' as const, coordinates, ascentM: 0, descentM: 0, distanceM: computeGeodesicLengthMeters(coordinates),
  parts: [{ source: 'online-brouter' as const, startIndex: 0, endIndex: coordinates.length - 1 }],
  auditRows: [{ distM: computeGeodesicLengthMeters(coordinates), slice: coordinates, tags }]
})
const provider = (coordinates: Coord[]): RouteResult => providerRoadGeometry({
  mode: 'cycle-main', id: 'amap-1', coordinates, distanceM: Math.round(computeGeodesicLengthMeters(coordinates)),
  parts: [{ source: 'amap-cycling', startIndex: 0, endIndex: coordinates.length - 1 }]
} satisfies RouteReviewOption)!

describe('signed provider roads', () => {
  it('uses the complete signed trace for matching graph endpoints, never a five-point reconstruction', async () => {
    const line = [pt(0), pt(150, 10), pt(210, 210), pt(300, 320), pt(450, 0)]
    const solve = vi.fn(async () => graph(line))
    const result = await connectProviderRoad(provider(line), [line[0], line.at(-1)!], 0, solve, call)
    expect(result?.parts?.map((p) => p.source)).toEqual(['amap-cycling'])
    expect(result?.coordinates).toEqual(line)
    expect(result?.distanceM).toBe(Math.round(computeGeodesicLengthMeters(line)))
    expect(solve).not.toHaveBeenCalled()
  })

  it('requires a co-directed road join and bicycle access on a displaced last stop', async () => {
    const start = pt(0), end = pt(1460, 80), line = [start, pt(100), pt(500), pt(700), pt(800), pt(1000), pt(1300), pt(1500)]
    const road = provider(line)
    const solved = await connectProviderRoad(road, [start, end], 0, async () => graph([pt(900), pt(1000), pt(1300), pt(1350, 34), end]), call)
    expect(solved?.coordinates.at(-1)).toEqual(end)
    expect(solved?.parts?.map((p) => p.source)).toEqual(['amap-cycling', 'online-brouter'])
    expect(await connectProviderRoad(road, [start, end], 0,
      async () => graph([pt(1000, -100), pt(1000), pt(1000, 80), end]), call)).toBeUndefined()
    expect(await connectProviderRoad(road, [start, end], 0,
      async () => graph([pt(900), pt(1000), pt(1300), end], 'highway=footway footway=sidewalk'), call)).toBeUndefined()
  })

  it('retains both original approaches in a local preview and rejects disconnected or fabricated joins', () => {
    const start = pt(0), end = pt(1300), main = graph([start, pt(120), pt(440), pt(660), pt(920), end])
    const choice = provider([pt(440),pt(500, 75),pt(800, 150),pt(920)])
    const complete = attachProviderRoadPreview(choice, main)!
    expect(complete.coordinates).toEqual([start, pt(120), ...choice.coordinates, end])
    expect(complete.parts?.map((p) => p.source)).toEqual(['online-brouter', 'amap-cycling', 'online-brouter'])
    expect(complete.distanceM).toBeGreaterThan(choice.distanceM)
    expect(attachProviderRoadPreview(provider([pt(440,15),pt(550,30),pt(920)]), main)).toBeUndefined()
  })

  it('keeps an unconfirmed parallel deck for review and reuses a separately mapped permitted cycleway', () => {
    const crossing = [pt(20),pt(350),pt(650)], side = [pt(0,17),pt(350,17),pt(680,17)]
    expect(unresolvedCarriageway(crossing, side, [], false)).toBe(true)
    expect(unresolvedCarriageway(crossing, side, [graph(side, 'highway=cycleway bridge=yes')], false)).toBe(false)
    expect(unresolvedCarriageway(crossing, [pt(0,250),pt(680,250)], [], true)).toBe(false)
    expect(unresolvedCarriageway(crossing, crossing, [], false)).toBe(false)
  })

  it('accepts a separately signed ordinary cycle route along both approaches of an unlabeled parallel bridge', () => {
    const crossing = [pt(150),pt(650),pt(900)]
    const full = [pt(0,18),pt(150,18),pt(650,18),pt(900,18),pt(1200,18)]
    const local = (coordinates: Coord[]): RouteReviewOption => ({
      id: 'amap-2', mode: 'cycle-main', distanceM: computeGeodesicLengthMeters(coordinates),
      coordinates, parts: [{ source: 'amap-cycling', startIndex: 0, endIndex: coordinates.length - 1 }]
    })
    const evidence = local([pt(20,18),pt(150,18),pt(650,18),pt(905,18),pt(1100,18)])
    expect(unresolvedCarriageway(crossing, full, [], false, [evidence])).toBe(false)
    expect(unresolvedCarriageway(crossing, full, [], false, [{ ...evidence, requiresWalking: true }])).toBe(true)
    expect(unresolvedCarriageway(crossing, full, [], false, [local([...evidence.coordinates].reverse())])).toBe(true)
    expect(unresolvedCarriageway(crossing, full, [], false, [local([pt(680,18),pt(850,18)])])).toBe(true)
  })

  it('checks the surface street through a turn above a restricted tunnel across adjacent graph rows', async () => {
    const line: Coord[] = [[118.110227,24.523273], [118.110513,24.523069], [118.110469,24.522963],
      [118.110439,24.522851], [118.110487,24.522845], [118.110664,24.522802], [118.110813,24.522729],
      [118.110984,24.522618], [118.111131,24.522480], [118.111413,24.522230]]
    const raw = provider(line)
    const ground = graph(line)
    ground.auditRows = [graph(line.slice(0, 4), 'highway=service').auditRows[0],
      graph(line.slice(3), 'highway=secondary oneway=yes').auditRows[0]]
    expect(auditStructureAccess([],line).some((r) => r.access)).toBe(true)
    expect(auditStructureAccess(ground.auditRows, line)).toEqual([])
    expect(await verifyProviderRoadCrossings(raw, async () => ground, call)).toBe(true)
    expect(await verifyProviderRoadCrossings(raw, async () => graph(line, 'highway=primary bicycle=no'), call)).toBe(false)
  })
})

describe('public cycling emergency providers', () => {
  const stops: [number, number][] = [[13.376, 52.516], [13.384, 52.522], [13.4, 52.526]]
  const intermediate: [number, number] = [13.38, 52.520]

  function polyline(points: [number, number][]): string {
    let previous = [0, 0]
    return points.map(([lon, lat]) => {
      const position = [Math.round(lat * 1e6), Math.round(lon * 1e6)]
      const encoded = position.map((value, i) => {
        const delta = value - previous[i]
        let current = delta < 0 ? -delta * 2 - 1 : delta * 2
        let output = ''
        while (current >= 32) {
          output += String.fromCharCode(63 + 32 + current % 32)
          current = Math.floor(current / 32)
        }
        return output + String.fromCharCode(63 + current)
      }).join('')
      previous = position
      return encoded
    }).join('')
  }

  const coordinates = [stops[0], intermediate, stops[1], stops[2]]
  const valhalla = () => Response.json({ trip: { status: 0, legs: [
    { shape: polyline(coordinates.slice(0, 3)) }, { shape: polyline(coordinates.slice(2)) }
  ] } })
  const osrm = () => Response.json({ code: 'Ok', waypoints: stops.map(location => ({ location })), routes: [
    { geometry: { type: 'LineString', coordinates } }
  ] })

  beforeAll(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }))
  beforeEach(() => vi.advanceTimersByTime(1100))
  afterEach(() => vi.restoreAllMocks())
  afterAll(() => vi.useRealTimers())

  it('maps road preferences and all three grades, preserves ordered stops, and identifies the app', async () => {
    const transport = vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async () => valhalla())
    for (const [index, mode, climb, bicycleType, roads, hills] of [
      [0, 'cycle-frontage', 'flat', 'Hybrid', 0.25, 0.15],
      [1, 'cycle-main', 'balanced', 'Road', 0.8, 0.5],
      [2, 'cycle-main', 'climber', 'Road', 0.8, 0.85]
    ] as const) {
      const pending = resolveEmergencyCyclingRoute(stops, mode, climb, call)
      await vi.advanceTimersByTimeAsync(1100)
      const [url, init] = transport.mock.calls[index]
      expect(url).toBe('https://valhalla1.openstreetmap.de/route')
      expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', headers: {
        'User-Agent': expect.stringMatching(/^RoadPlanStudio\/\d/), 'X-Client-Id': 'roadplan-studio'
      } })
      expect(JSON.parse(init!.body as string)).toMatchObject({ costing: 'bicycle',
        locations: stops.map(([lon, lat]) => ({ lon, lat, type: 'break' })),
        costing_options: { bicycle: { bicycle_type: bicycleType, use_roads: roads, use_hills: hills,
          use_ferry: 0.15, avoid_bad_surfaces: mode === 'cycle-main' ? 0.85 : 0.6 } }
      })
      expect(await pending).toMatchObject({ coordinates, source: 'online-valhalla', auditIncomplete: true,
        parts: [{ startIndex: 0, endIndex: 3, source: 'online-valhalla' }] })
    }
    expect(transport).toHaveBeenCalledTimes(3)
  })

  it('aborts a Valhalla timeout at seven seconds and uses the dedicated OSRM Bike endpoint once', async () => {
    const transport = vi.spyOn(netFetch, 'fetchWithProxy').mockImplementationOnce(async () => new Promise(() => {}))
      .mockImplementationOnce(async () => osrm())
    const route = resolveEmergencyCyclingRoute(stops, 'cycle-frontage', undefined, call)
    await vi.advanceTimersByTimeAsync(6999)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(transport.mock.calls[1][0]).toMatch(/^https:\/\/routing\.openstreetmap\.de\/routed-bike\/route\/v1\/driving\//)
    expect(await route).toMatchObject({ source: 'online-osrm', coordinates, auditIncomplete: true,
      parts: [{ startIndex: 0, endIndex: 3, source: 'online-osrm' }] })
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it.each([429, 502])('falls back once after HTTP %i and paces the two providers together', async status => {
    const begins: number[] = []
    const transport = vi.spyOn(netFetch, 'fetchWithProxy').mockImplementationOnce(async () => {
      begins.push(performance.now())
      return new Response('unavailable', { status })
    }).mockImplementationOnce(async () => {
      begins.push(performance.now())
      return osrm()
    })
    const result = resolveEmergencyCyclingRoute(stops, 'cycle-main', 'flat', call)
    await vi.advanceTimersByTimeAsync(999)
    expect(transport).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(51)
    expect((await result)?.source).toBe('online-osrm')
    expect(transport).toHaveBeenCalledTimes(2)
    expect(begins[1] - begins[0]).toBeGreaterThanOrEqual(1000)
  })

  it('stops after the backup provider fails', async () => {
    const transport = vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async () => new Response('', { status: 503 }))
    const result = resolveEmergencyCyclingRoute(stops, 'cycle-main', undefined, call)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await result).toBeUndefined()
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('paces concurrent routes and suppresses an aborted route while it waits for a slot', async () => {
    const begins: number[] = []
    const transport = vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async () => {
      begins.push(performance.now())
      return valhalla()
    })
    const cancelled = new AbortController()
    const first = resolveEmergencyCyclingRoute(stops, 'cycle-main', undefined, call)
    const discarded = expect(resolveEmergencyCyclingRoute(stops, 'cycle-main', undefined, cancelled.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
    const final = resolveEmergencyCyclingRoute(stops, 'cycle-main', undefined, call)
    await vi.advanceTimersByTimeAsync(500)
    cancelled.abort()
    await discarded
    await vi.advanceTimersByTimeAsync(499)
    expect(transport).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(51)
    expect((await first)?.source).toBe('online-valhalla')
    expect((await final)?.source).toBe('online-valhalla')
    expect(transport).toHaveBeenCalledTimes(2)
    expect(begins[1] - begins[0]).toBeGreaterThanOrEqual(1000)
  })

  it('keeps cancellation distinct from an upstream timeout', async () => {
    const transport = vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async () => new Promise(() => {}))
    const cancelled = new AbortController()
    const result = expect(resolveEmergencyCyclingRoute(stops, 'cycle-main', undefined, cancelled.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(500)
    cancelled.abort()
    await result
    await vi.advanceTimersByTimeAsync(8000)
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it('does not requery after a no-route answer or accept incomplete provider geometry', async () => {
    const transport = vi.spyOn(netFetch, 'fetchWithProxy').mockResolvedValueOnce(new Response('', { status: 400 }))
      .mockResolvedValueOnce(Response.json({ trip: { status: 0, legs: [{ shape: polyline(stops) }] } }))
    const request = () => resolveEmergencyCyclingRoute(stops, 'cycle-main', undefined, call)
    const noRoute = request()
    await vi.advanceTimersByTimeAsync(1100)
    expect(await noRoute).toBeUndefined()
    expect(transport).toHaveBeenCalledTimes(1)
    const partial = request()
    await vi.advanceTimersByTimeAsync(1100)
    expect(await partial).toBeUndefined()
    expect(transport).toHaveBeenCalledTimes(2)
  })
})
