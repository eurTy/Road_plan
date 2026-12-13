import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import { BRouterTileCache } from '../main/routing/brouter-tiles'
import * as runtime from '../main/routing/brouter-local-runtime'
import * as net from '../main/routing/net-fetch'
import type { Coord, PreviewLegRequest } from '../shared/types'

type Point = [number, number]
const stops: Point[] = [[115.1, 28], [115.18, 28]]

function response(line: Coord[], tags = 'highway=secondary bicycle=yes') {
  const messages = [[], ...line.slice(1).map(([lon, lat]) =>
    [Math.round(lon * 1e6), Math.round(lat * 1e6), 50, 20, 0, 0, 0, 0, 0, tags])]
  return Response.json({ type: 'FeatureCollection', features: [{
    type: 'Feature', geometry: { type: 'LineString', coordinates: line }, properties: { messages }
  }] })
}

const points = (url: string): Point[] => new URL(url).searchParams.get('lonlats')!.split('|')
  .map(pair => pair.split(',').map(Number) as Point)

function local() {
  const nationalRoads = vi.fn()
  const service = new BRouterService('drag-test', 'resources/profiles', { find: nationalRoads }, undefined, 'fixture')
  Object.assign(service, { localRunning: true })
  const has = vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
  vi.spyOn(BRouterTileCache.prototype, 'beginSolve').mockResolvedValue(async () => {})
  const touch = vi.spyOn(BRouterTileCache.prototype, 'touch').mockResolvedValue()
  const ensure = vi.spyOn(BRouterTileCache.prototype, 'ensure').mockRejectedValue(new Error('download'))
  const http = vi.spyOn(runtime, 'localHttp').mockImplementation(async url =>
    response(points(url).map(p => [...p, 50])))
  const external = vi.spyOn(net, 'fetchWithProxy').mockRejectedValue(new Error('network'))
  vi.stubEnv('AMAP_WEB_SERVICE_KEY', 'fixture-only')
  vi.spyOn(net, 'onlineNetworkAvailable').mockReturnValue(true)
  return { service, http, has, touch, external, ensure, nationalRoads }
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers() })

describe('local-only progressive route previews', () => {
  it.each(['cycle-main', 'cycle-low-climb', 'cycle-shortest'] as const)(
    'matches the selected formal route and its snaps for %s', async mode => {
      const { service, http, external, ensure, touch, nationalRoads } = local()
      http.mockImplementation(async url => {
        const query = new URL(url).searchParams
        const baseline = query.get('profile:roadplan_strategy') === '0'
        return response([[...stops[0], 20], baseline ? [115.14, 28, 180] : [115.14, 28.002, 22], [...stops[1], 20]])
      })
      const preview = await service.previewLegs([{ mode, waypoints: stops, precise: true }])
      const queries = http.mock.calls.map(([url]) => new URL(url).searchParams)
      expect(queries.some(q => q.get('profile:roadplan_strategy') === '0' && q.has('profile:use_dynamic_range'))).toBe(true)
      if (mode === 'cycle-main') expect(queries.some(q => q.get('profile') === 'cycling-main-road')).toBe(true)
      if (mode === 'cycle-low-climb') expect(queries.some(q => q.get('profile:roadplan_strategy') === '2')).toBe(true)
      expect(queries.every(q => q.get('lonlats') === queries[0].get('lonlats'))).toBe(true)
      expect(touch).not.toHaveBeenCalled()
      expect(ensure).not.toHaveBeenCalled()
      expect(external).not.toHaveBeenCalled()
      expect(nationalRoads).not.toHaveBeenCalled()
      const formal = await service.route(stops, mode, { onlineFallback: 'never' }, undefined, privateStart())
      expect(preview.segments[0].coordinates).toEqual(formal.coordinates)
      expect(preview.segments[0].coordinates[1][2]).toBe(mode === 'cycle-shortest' ? 180 : 22)
    })

  it('never contacts a provider even when a sensitive unmarked bridge is present', async () => {
    const { service, external, ensure, http, nationalRoads } = local()
    http.mockImplementation(async url => response(points(url).map(p => [...p, 50]), 'highway=primary lanes=4 bridge=yes'))
    for (const privacyZones of [null, [], privateStart()]) {
      for (const precise of [false, true]) {
        await service.previewLegs([{ mode: 'cycle-main', waypoints: stops, precise }], { privacyZones })
      }
    }
    expect(http).toHaveBeenCalled()
    expect(external).not.toHaveBeenCalled()
    expect(nationalRoads).not.toHaveBeenCalled()
    expect(ensure).not.toHaveBeenCalled()
  })

  it('prefers full anchors even over 60 km and cuts only the side lacking coverage', async () => {
    const { service, has, http, ensure } = local()
    const legs: PreviewLegRequest[] = [
      { mode: 'cycle-main', waypoints: [[114.4, 28], stops[0]], localAnchor: [115.01, 28] },
      { mode: 'cycle-main', waypoints: stops, localAnchor: [115.14, 28] }
    ]
    const all = await service.previewLegs(legs)
    expect(all.segments.map(s => s.coordinates[0][0])).toEqual([114.4, 115.1])
    expect(all.segments.every(s => !s.local)).toBe(true)
    has.mockImplementation(async name => name !== 'E110_N25.rd5')
    const some = await service.previewLegs(legs)
    expect(some.segments[0]).toMatchObject({ local: true, anchor: legs[0].localAnchor, status: 'ready' })
    expect(some.segments[1].local).toBeUndefined()
    expect(some.segments[1].coordinates.at(-1)![0]).toBe(115.18)
    const calls = http.mock.calls.length
    const missing = await service.previewLegs([{ ...legs[0], precise: true }])
    expect(missing.segments[0].status).toBe('missing')
    expect(http).toHaveBeenCalledTimes(calls)
    expect(ensure).not.toHaveBeenCalled()
  })

  it('marks both the quick reversal and its audited counterpart, never removing a pin in preview', async () => {
    const { service, http } = local()
    const elbow: Coord = [115.14, 28, 40]
    const tip: Point = [115.14, 28.02]
    http.mockImplementation(async url => {
      const path = points(url).map((p): Coord => [...p, 40])
      return response(path.flatMap((p, i) => i ? [elbow, p] : [p]))
    })
    const fast = await service.previewLegs([
      { mode: 'cycle-main', waypoints: [stops[0], tip] },
      { mode: 'cycle-main', waypoints: [tip, stops[1]] }
    ])
    const precise = await service.previewLegs([{ mode: 'cycle-shortest', waypoints: [stops[0], tip, stops[1]],
      shapeIndices: [0], precise: true }])
    expect(fast.retrace?.extraM).toBeCloseTo(4448, -1)
    expect(precise.retrace?.extraM).toBeCloseTo(fast.retrace!.extraM)
    expect(precise.segments[0].coordinates).toHaveLength(5)
    expect(http).toHaveBeenCalledTimes(3)
  })

  it('cancels speculative work and leaves a slot for a new formal leg while Java finishes reading', async () => {
    const { service, http } = local()
    let finish!: (res: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    http.mockImplementationOnce(() => pending)
    const preview = service.previewLegs([{ mode: 'cycle-main', waypoints: stops, precise: true }])
    await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(1))
    try {
      const formal = await service.route(stops, 'cycle-shortest', { onlineFallback: 'never' }, undefined, privateStart())
      expect(formal.source).toBe('local-brouter')
      expect((await preview).aborted).toBe(true)
      expect(http).toHaveBeenCalledTimes(2)
    } finally { finish(response(stops)) }
  })

  it('bounds the settled solve to less than 900ms, independently of the quick tier', async () => {
    vi.useFakeTimers()
    const { service, http } = local()
    http.mockImplementation(() => new Promise<Response>(() => {}))
    const result = service.previewLegs([{ mode: 'cycle-shortest', waypoints: stops, precise: true }])
    await vi.advanceTimersByTimeAsync(900)
    expect((await result).segments[0].status).toBe('timeout')
  })
})

function privateStart() {
  return [{ zoneId: 'p', name: 'test', enabled: true, shapeType: 'circle' as const, coordinates: [stops[0]], radiusM: 20,
    exitGates: [], createdAt: '2026-12-13' }]
}
