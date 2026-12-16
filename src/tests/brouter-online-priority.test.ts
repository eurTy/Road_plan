import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import { BRouterTileCache } from '../main/routing/brouter-tiles'
import { amapCyclingReviewUrl } from '../main/routing/local-route-review'
import { computeGeodesicLengthMeters } from '../shared/geo'
import { gcj02ToWgs84Coord, wgs84ToGcj02Coord } from '../shared/coords'
import type { Coord } from '../shared/types'
import * as localRuntime from '../main/routing/brouter-local-runtime'
import * as net from '../main/routing/net-fetch'

const publicUrl = 'http://127.0.0.1:17883/brouter'
const community = 'http://127.0.0.1:17884/brouter'
const points: [number, number][] = [[9, 49.6], [9.01, 49.6]]

function road(height = 50): Response {
  return Response.json({
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: [[...points[0], 50], [9.005, 49.6, height], [...points[1], 50]] },
      properties: { messages: [[], [9010000, 49600000, 50, 720, 720, 0, 0, 0, 0, 'highway=tertiary bicycle=yes']] }
    }]
  })
}

function receipt(url: string, init?: RequestInit): Response {
  expect(init?.method).toBe('POST')
  expect(init?.headers).toEqual({ 'Content-Type': 'text/plain;charset=UTF-8' })
  const hash = createHash('sha256').update(String(init?.body)).digest('hex')
  expect(url).toContain('/brouter/profile/custom_' + hash)
  return Response.json({ profileid: 'custom_server_' + hash })
}

describe('online BRouter and bundled fallback', () => {
  let directory: string
  let service: BRouterService

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'roadplan-online-test-'))
    vi.stubEnv('ROADPLAN_BROUTER_URL', publicUrl)
    vi.stubEnv('AMAP_WEB_SERVICE_KEY', '')
    service = new BRouterService(directory, 'resources/profiles', undefined, undefined, join(directory, 'bundled'))
    Object.assign(service, { localRunning: true })
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  it.each([true, false])('isolates private draft spans even with no private anchor and local coverage=%s', async covered => {
    const anchors: [number, number][] = [[118, 24.45], [118.01, 24.45]]
    const network = vi.spyOn(net, 'fetchWithProxy').mockRejectedValue(new Error('unexpected external request'))
    vi.spyOn(net, 'onlineNetworkAvailable').mockReturnValue(true)
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(covered)
    const download = vi.spyOn(BRouterTileCache.prototype, 'ensure').mockRejectedValue(new Error('unexpected download'))
    const local = vi.spyOn(localRuntime, 'localHttp').mockImplementation(async url => {
      expect(new URL(url).hostname).toBe('127.0.0.1')
      const json = await road().json()
      const feature = json.features[0]
      feature.geometry.coordinates = anchors.map(p => [...p, 50])
      feature.properties.messages[1].splice(0, 2, 118010000, 24450000)
      return Response.json(json)
    })
    const result = await service.route(anchors, 'cycle-shortest', {
      onlineFallback: 'never', privateTrack: true, amapReviewKey: 'test'
    }, undefined, [])
    expect(result.diagnostics).toMatchObject({ policy: 'privacy', attempts: [] })
    expect(network).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    if (covered) {
      expect(local).toHaveBeenCalled()
      expect(result.source).toBe('local-brouter')
    } else {
      expect(local).not.toHaveBeenCalled()
      expect(result.routingIssue?.code).toBe('outside-coverage')
    }
  })

  it('re-solves a verified returning spur only for a drag pin, keeping deliberate stops and the shared online budget', async () => {
    const tip: [number, number] = [9.005, 49.602]
    const visits = [points[0], tip, points[1]]
    const requests: string[] = []
    vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return receipt(url, init)
      const pins = new URL(url).searchParams.get('lonlats')!
      requests.push(pins)
      if (!pins.includes('49.602')) return road()
      const json = await road().json()
      const line = json.features[0].geometry.coordinates
      line.splice(2, 0, [...tip, 56], [...line[1]])
      return Response.json(json)
    })
    const deliberate = await service.route(visits, 'cycle-shortest')
    expect(deliberate.coordinates).toHaveLength(5)
    expect(deliberate.removedShapeIndices).toBeUndefined()
    expect(requests).toHaveLength(3)
    requests.length = 0
    const cleaned = await service.route(visits, 'cycle-shortest', { shapeIndices: [0], dragEdit: true })
    expect(cleaned.removedShapeIndices).toEqual([0])
    expect(cleaned.coordinates).toEqual([[...points[0], 50], [9.005, 49.6, 50], [...points[1], 50]])
    expect(requests).toHaveLength(4)
    expect(requests.slice(0, 3).every(p => p.includes('49.602'))).toBe(true)
    expect(requests[3]).not.toContain('49.602')
  })

  it.each([
    ['cycle-main', 0], ['cycle-low-climb', 0], ['cycle-main', 1]
  ] as const)('keeps %s local and compares the strategy after removing a spur with private pin %i', async (mode, pin) => {
    const stops: [number, number][] = [[118, 24.45], [118.005, 24.452], [118.01, 24.45]]
    const network = vi.spyOn(net, 'fetchWithProxy').mockRejectedValue(new Error('unexpected external call'))
    vi.spyOn(net, 'onlineNetworkAvailable').mockReturnValue(true)
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    const download = vi.spyOn(BRouterTileCache.prototype, 'ensure')
    const retries: URLSearchParams[] = []
    vi.spyOn(localRuntime, 'localHttp').mockImplementation(async url => {
      const params = new URL(url).searchParams
      const pins = params.get('lonlats')!.split('|').map(pair => pair.split(',').map(Number))
      if (!pins.some(([, lat]) => lat === stops[1][1])) retries.push(params)
      const junction = [118.005, 24.45, 50]
      const json = await road().json()
      const feature = json.features[0]
      feature.geometry.coordinates = pins.flatMap((point, i) => i ? [junction, [...point, 50]] : [[...point, 50]])
      feature.properties.messages[1].splice(0, 2, ...pins.at(-1)!.map(n => Math.round(n * 1e6)))
      return Response.json(json)
    })
    const result = await service.route(stops, mode, { shapeIndices: [0], dragEdit: true, amapReviewKey: 'test' },
      undefined, [{ zoneId: 'p', name: 'private', enabled: true, shapeType: 'circle', coordinates: [stops[pin]],
        radiusM: 30, exitGates: [], createdAt: '2026-12-12T00:00:00+08:00' }])
    expect(result.removedShapeIndices).toEqual([0])
    expect(result.source).toBe('local-brouter')
    expect(result.diagnostics).toMatchObject({ policy: 'privacy', attempts: [] })
    expect(retries.some(p => p.get('profile:roadplan_strategy') === '0')).toBe(true)
    expect(retries.some(p => mode === 'cycle-main' ? p.get('profile') === 'cycling-main-road' :
      p.get('profile:roadplan_strategy') === '2')).toBe(true)
    expect(network).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
  })

  it.each(['no route', 'timeout', 'missing E5_N45.rd5'])('memoizes only a definitive offline miss and honors explicit retry (%s)', async reason => {
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    vi.spyOn(net, 'onlineNetworkAvailable').mockReturnValue(false)
    const graph = vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => new Response(reason, { status: 500 }))
    const args = { requestKey: 'seg', reviewContext: { projectRevision: 3, legRevision: 1, legId: 'a', inputHash: 'a' } }
    const run = (refreshGraph?: true) => service.route(points, 'cycle-main', { ...args, strategyChange: true, refreshGraph }, undefined, [], undefined, vi.fn())
    await run()
    const first = graph.mock.calls.length
    expect(first).toBeGreaterThan(0)
    await run()
    if (reason === 'no route') expect(graph).toHaveBeenCalledTimes(first)
    else expect(graph.mock.calls.length).toBeGreaterThan(first)
    const second = graph.mock.calls.length
    await run(true)
    expect(graph.mock.calls.length).toBeGreaterThan(second)
  })

  it.each(['online', 'local'])('reuses only matching %s graph replies between strategies and never repeats the BRF upload', async engine => {
    const queries: URLSearchParams[] = []
    const solve = (url: string) => {
      const p = new URL(url).searchParams
      queries.push(p)
      return road(p.get('profile:roadplan_strategy') === '0' ? 80 : p.has('profile:roadplan_strategy') ? 70 : 60)
    }
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    vi.spyOn(net, 'onlineNetworkAvailable').mockReturnValue(engine === 'online')
    vi.spyOn(localRuntime, 'localHttp').mockImplementation(async url => solve(url))
    const graph = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) =>
      init?.method === 'POST' ? receipt(url, init) : solve(url))
    const args = { routingPriority: 'online' as const, requestKey: 'seg', reviewContext: { projectRevision: 2, legRevision: 1, legId: 'a', inputHash: 'a' } }
    const change = { ...args, strategyChange: true as const }
    const route = (mode: 'cycle-main' | 'cycle-low-climb' | 'cycle-shortest', options: Parameters<typeof service.route>[2]) =>
      service.route(points, mode, options, undefined, [], undefined, vi.fn())
    await route('cycle-main', args)
    expect(queries).toHaveLength(2)
    expect((await route('cycle-low-climb', change)).ascentM).toBe(10)
    expect(queries).toHaveLength(3)
    expect(queries[2].get('profile:roadplan_strategy')).toBe('2')
    await route('cycle-shortest', change)
    await route('cycle-low-climb', change)
    expect(queries).toHaveLength(3)
    await route('cycle-low-climb', { ...change, passagePreferences: { river: 'ferry', mountain: 'tunnel' } })
    expect(queries).toHaveLength(6)
    for (const query of queries.slice(3)) {
      expect(query.get('profile:roadplan_ferry_pref')).toBe('20')
      expect(query.get('profile:roadplan_tunnel_pref')).toBe('100')
    }
    await route('cycle-low-climb', { ...change, reviewContext: { ...args.reviewContext, projectRevision: 3 } })
    expect(queries).toHaveLength(9)
    await route('cycle-main', args)
    expect(queries).toHaveLength(9)
    await route('cycle-main', { ...args, refreshGraph: true })
    expect(queries).toHaveLength(11)
    await route('cycle-main', { ...args, reviewContext: { ...args.reviewContext, legId: 'other-leg' } })
    expect(queries).toHaveLength(13)
    expect(graph.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(engine === 'online' ? 2 : 0)
  })

  it('never reports a cached baseline alone as a successful change when the required strategy fails', async () => {
    const engine = new BRouterService(directory, 'resources/profiles')
    let offline = false
    vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return receipt(url, init)
      return offline ? new Response('overload', { status: 503 }) : road(77)
    })
    const args = { requestKey: 'switch', reviewContext: { projectRevision: 3, legRevision: 1, legId: 'leg', inputHash: 'a' } }
    await engine.route(points, 'cycle-main', args, undefined, [], undefined, vi.fn())
    offline = true
    const result = await engine.route(points, 'cycle-low-climb', { ...args, strategyChange: true }, undefined, [], undefined, vi.fn())
    expect(result.transientFailure).toBe(true)
  })

  it('uses the uploaded custom profile in an uncached region, reuses its SHA-256 and downloads zero tiles', async () => {
    const graph = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return receipt(url, init)
      expect(new URL(url).searchParams.get('profile')).toMatch(/^custom_server_[a-f0-9]{64}$/)
      return road(58)
    })
    const tile = vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(false)
    const download = vi.spyOn(BRouterTileCache.prototype, 'ensure')
    const local = vi.spyOn(localRuntime, 'localHttp')
    const first = await service.route(points, 'cycle-frontage')
    const warm = await service.route(points, 'cycle-frontage')
    const different = await service.route(points, 'cycle-shortest')
    expect(first).toMatchObject({ source: 'online-brouter', ascentM: 8,
      parts: [{ source: 'online-brouter', profile: 'cycling-frontage-first' }] })
    expect(warm).toEqual(first)
    expect(different.parts?.[0].profile).toBe('cycling-distance')
    expect(graph.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
    expect(tile).toHaveBeenCalledWith('E5_N45.rd5', false)
    expect(download).not.toHaveBeenCalled()
    expect(local).not.toHaveBeenCalled()
  })

  it.each([403, 429])('backs off HTTP %i and routes on warm local tiles without more public requests', async (status) => {
    const check = vi.spyOn(net, 'fetchWithProxy').mockResolvedValue(new Response('denied', {
      status, headers: { 'Retry-After': '120' }
    }))
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    const ensure = vi.spyOn(BRouterTileCache.prototype, 'ensure')
    const touch = vi.spyOn(BRouterTileCache.prototype, 'touch')
    const local = vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    const stages: string[] = []
    const progress: number[] = []
    const result = await service.route(points, 'cycle-frontage', { routingPriority: 'online', requestKey: 'deny' }, undefined, [],
      stage => stages.push(stage), undefined, work => progress.push(100 * work.completed / work.total))
    expect(progress).toEqual([20,40,60,80,100])
    expect(stages).toEqual(['routing-online', 'routing'])
    expect(result.source).toBe('local-brouter')
    expect(result.diagnostics).toMatchObject({ policy: 'online', cached: true,
      attempts: [{ target: 'public', result: 'upload', httpStatus: status, retryAt: expect.any(Number) }] })
    const statusResult = await service.getStatus()
    expect(statusResult.online?.publicCheck).toMatchObject({ outcome: 'http-error', httpStatus: status })
    expect(statusResult.online!.publicCheck!.retryAt! - Date.now()).toBeGreaterThan(115_000)
    expect((await service.route(points, 'cycle-frontage', { routingPriority: 'online' })).source).toBe('local-brouter')
    expect(check).toHaveBeenCalledTimes(1)
    expect(local).toHaveBeenCalledTimes(2)
    expect(touch).toHaveBeenCalledWith(['E5_N45.rd5'])
    expect(ensure).not.toHaveBeenCalled()
  })

  it('aborts a hung online graph request at the request deadline and immediately switches to local', async () => {
    const createTimeout = AbortSignal.timeout.bind(AbortSignal)
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation((delay) => createTimeout(delay === 7000 ? 20 : delay))
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => init?.method === 'POST'
      ? receipt(url, init) : new Promise<Response>(() => undefined))
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    expect((await service.route(points, 'cycle-frontage', { routingPriority: 'online' })).source).toBe('local-brouter')
    expect(deadline).toHaveBeenCalledWith(7000) // single request timeout
    expect((await service.getStatus()).online?.publicCheck).toMatchObject({ outcome: 'timeout' })
    expect((await service.route(points, 'cycle-frontage', { routingPriority: 'online' })).source).toBe('local-brouter')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('uses the configured community endpoint when the public service rejects the profile', async () => {
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(false)
    await service.setOnlineBackup(community)
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (url.startsWith(publicUrl)) return Response.json({ profileid: 'custom_invalid', error: 'rejected' })
      expect(url.startsWith(community)).toBe(true)
      return init?.method === 'POST' ? receipt(url, init) : road()
    })
    const download = vi.spyOn(BRouterTileCache.prototype, 'ensure')
    expect((await service.route(points, 'cycle-frontage')).source).toBe('online-brouter')
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(download).not.toHaveBeenCalled()
  })

  it.each(['available', 'exhausted', 'cached'] as const)('prioritizes whole-trip connections with %s public slots', async scenario => {
    type Point = [number, number]
    const pt = (x: number, y = 0): Point => [114 + x / 100000, 30 + y / 100000]
    const stops: [Point, Point] = [pt(0), pt(20000)]
    const line = [pt(0), pt(4900), pt(5500), pt(14500), pt(15100), pt(20000)]
    const base = {
      source: 'online-brouter' as const, coordinates: line, distanceM: Math.round(computeGeodesicLengthMeters(line)),
      parts: [{ source:'online-brouter' as const, startIndex:0, endIndex:line.length-1 }], ascentM:0, descentM:0,
      auditRows: line.slice(1).map((_,i) => ({ slice:line.slice(i,i+2),distM:500,
        tags: i % 2 ? 'highway=secondary bridge=yes estimated_river_class=6' : 'highway=secondary' }))
    }
    const request = new AbortController()
    const spent = scenario === 'available' ? 4 : 6
    const publicGraphs = { remaining:6-spent, signal:request.signal, limited:false, replies:new Map() }
    vi.spyOn(BRouterTileCache.prototype,'has').mockResolvedValue(scenario === 'cached')
    const calls: string[] = []
    const connector = (url: URL) => {
      const [a,b] = url.searchParams.get('lonlats')!.split('|').map(p => p.split(',').map(Number))
      const start = a[0] === stops[0][0]
      calls.push((url.port === '17883' ? 'web' : 'local') + (start ? '-start' : '-end'))
      const join = start ? [a[0]+0.001,b[1]] : [b[0]-0.001,a[1]]
      const coordinates = [a,join,b].map(([x,y])=>[x,y,10])
      const messages = [[], ...coordinates.slice(1).map(([x,y]) => [Math.round(x*1e6), Math.round(y*1e6), 10, 200, 1000, 0,0,0,0,'highway=secondary bicycle=yes'])]
      return Response.json({ features:[{geometry:{type:'LineString',coordinates},properties:{messages}}] })
    }
    vi.spyOn(localRuntime,'localHttp').mockImplementation(async address => connector(new URL(address)))
    vi.spyOn(net,'fetchWithProxy').mockImplementation(async (address, init) => {
      if (init?.method === 'POST') return receipt(address,init)
      const url = new URL(address)
      if (url.hostname !== 'restapi.amap.com') return connector(url)
      const [a,b] = ['origin','destination'].map(k => gcj02ToWgs84Coord(url.searchParams.get(k)!.split(',').map(Number) as Point))
      const full = b[0]-a[0] > 0.1
      calls.push(full ? 'whole' : 'section')
      const coords: Coord[] = full ? [pt(0,40),pt(1000,40),pt(5000,300),pt(15000,300),pt(19000,40),pt(20000,40)]
        : [a, [a[0]+0.005,30.0004], [b[0]-0.005,30.0004], b]
      const polyline = coords.map(p=>wgs84ToGcj02Coord(p).slice(0,2).join(',')).join(';')
      return Response.json({status:'1',route:{paths:[{distance:Math.round(computeGeodesicLengthMeters(coords)),steps:[{polyline}]}]}})
    })
    const result = await service['applyLocalReviews'](stops,'cycle-shortest',base,base,
      {onlineBase:publicUrl,publicGraphs,phase:'review',amapReviewKey:'fixture'},[],request.signal)
    const choice = result.review?.alternatives?.find(a => a.providerTrip)
    expect(calls.slice(0,3)).toEqual(['section','section','whole'])
    expect(spent + calls.filter(c=>c.startsWith('web')).length).toBeLessThanOrEqual(6)
    expect(choice?.providerTrip?.amapUrl).toBe(amapCyclingReviewUrl(stops))
    expect(choice?.providerTrip?.amapUrl).not.toBe(result.review?.amapUrl)
    if (scenario === 'exhausted') {
      expect(choice?.reviewOnly).toBe(true)
      expect(choice?.path.warning).toContain('额度已用完')
    } else {
      const via = scenario === 'cached' ? 'local' : 'web'
      expect(calls.slice(3).sort()).toEqual([via+'-end',via+'-start'])
      expect(choice?.reviewOnly).toBeFalsy()
      expect(choice?.providerTrip?.connectedDistanceM).toBe(choice?.path.distanceM)
      expect(choice?.path.auditIncomplete).toBe(true)
    }
  })

  it('shares six public GETs across chunks and the backup, then completes the whole route locally', async () => {
    const stops: [number, number][] = Array.from({ length: 17 }, (_, i) => [9 + i / 1000, 49.6])
    const reply = (address: string) => {
      const coordinates = new URL(address).searchParams.get('lonlats')!.split('|').map((p) => [...p.split(',').map(Number), 50])
      const messages = [[], ...coordinates.slice(1).map(([lon,lat]) =>
        [Math.round(lon * 1e6), Math.round(lat * 1e6), 50, 75, 1000, 0, 0, 0, 0, 'highway=tertiary bicycle=yes'])]
      return Response.json({ features: [{ properties: { messages }, geometry: { type: 'LineString', coordinates } }] })
    }
    let downloaded = false
    vi.spyOn(BRouterTileCache.prototype, 'has').mockImplementation(async () => downloaded)
    const ensure = vi.spyOn(BRouterTileCache.prototype, 'ensure').mockImplementation(async (name) => {
      downloaded = true
      return name
    })
    const gets: string[] = []
    await service.setOnlineBackup(community)
    vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return receipt(url, init)
      gets.push(url)
      return reply(url)
    })
    vi.spyOn(localRuntime, 'localHttp').mockImplementation(async (url) => reply(url))
    expect((await service.route(stops, 'cycle-frontage')).source).toBe('local-brouter')
    expect(gets).toHaveLength(6)
    expect(ensure).toHaveBeenCalledTimes(1)
    expect((await service.route(stops, 'cycle-frontage')).parts?.every((p) => p.source === 'local-brouter')).toBe(true)
    expect(gets).toHaveLength(6)
    expect((await service.route(stops, 'cycle-frontage', { routingPriority: 'online' })).source).toBe('local-brouter')
    expect(gets).toHaveLength(12)
    expect(ensure).toHaveBeenCalledTimes(1)
  })

  it('falls back locally if the main-road script is rejected even when the distance script works', async () => {
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (init?.method !== 'POST') return road()
      if (!String(init.body).includes('assign roadplan_strategy')) return Response.json({ error: 'main script rejected' })
      return receipt(url, init)
    })
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    const local = vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    expect((await service.route(points, 'cycle-main', { routingPriority: 'online' })).source).toBe('local-brouter')
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
    expect(local).toHaveBeenCalled()
  })

  it('switches to local if the distance baseline succeeds but a later public strategy GET is denied', async () => {
    const stages: string[] = []
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    let gets = 0
    vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return receipt(url, init)
      return ++gets === 1 ? road() : new Response('rate limited', { status: 403 })
    })
    vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    const result = await service.route(points, 'cycle-main', { routingPriority: 'online' }, undefined, [], (stage) => stages.push(stage))
    expect(stages).toEqual(['routing-online', 'routing'])
    expect(result.source).toBe('local-brouter')
    expect(gets).toBe(2)
  })

  it('respects a session preference and keeps previews local, staying local for private waypoints and while offline', async () => {
    const network = vi.spyOn(net, 'onlineNetworkAvailable').mockReturnValue(true)
    const fetch = vi.spyOn(net, 'fetchWithProxy')
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    const download = vi.spyOn(BRouterTileCache.prototype, 'ensure')
    vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    expect((await service.route(points, 'cycle-main', { preferLocal: true })).source).toBe('local-brouter')
    const preview = await service.previewLegs([{ waypoints: points, mode: 'cycle-frontage' }])
    expect(preview.segments[0].coordinates).toHaveLength(3)
    const privateRoute = await service.route(points, 'cycle-frontage', undefined, undefined,
      [{ zoneId: 'p', name: 'private', enabled: true, shapeType: 'circle', coordinates: [points[0]], radiusM: 30,
        exitGates: [], createdAt: '2026-12-12T00:00:00+08:00' }])
    expect(privateRoute.source).toBe('local-brouter')
    expect(privateRoute.diagnostics).toMatchObject({ policy: 'privacy', attempts: [] })
    network.mockReturnValue(false)
    expect((await service.route(points, 'cycle-frontage')).source).toBe('local-brouter')
    expect(fetch).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
  })

  it('omits private avoid points from public requests when the actual stops are public', async () => {
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) =>
      init?.method === 'POST' ? receipt(url, init) : road())
    const result = await service.route(points, 'cycle-frontage',
      { routingPriority: 'online', nogos: [{ id: 'test', lon: 9.02, lat: 49.61, radiusM: 20 }] }, undefined,
      [{ zoneId: 'p', name: 'private', enabled: true, shapeType: 'circle', coordinates: [[9.02,49.61]], radiusM: 30,
        exitGates: [], createdAt: '2026-12-12T00:00:00+08:00' }])
    expect(result.source).toBe('online-brouter')
    const routes = fetch.mock.calls.filter(([, init]) => init?.method !== 'POST')
    expect(routes.length).toBeGreaterThan(0)
    for (const [url] of routes) expect(new URL(url).searchParams.get('nogos') ?? '').not.toContain('9.020000,49.610000')
  })

  it('checks the service once without uploading, then uploads on demand in online mode', async () => {
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    const local = vi.spyOn(localRuntime, 'localHttp')
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return receipt(url, init)
      if (!url.includes('6.363631')) return road()
      return Response.json({ features: [{ geometry: { type: 'LineString',
        coordinates: [[6.363631,43.734857],[6.367347,43.735509]] } }] })
    })
    await service.setOnlineBackup(community)
    const deadline = vi.spyOn(AbortSignal, 'timeout')
    await Promise.all([service.probeOnStartup([]), service.probeOnStartup([])])
    await service.probeOnStartup([])
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][0]).toContain('profile=trekking')
    expect(deadline).toHaveBeenCalledWith(20_000)
    expect((await service.getStatus()).online?.startupChecks).toMatchObject([{ target: 'public', outcome: 'route', httpStatus: 200 }])
    expect((await service.route(points, 'cycle-main', { routingPriority: 'online' })).source).toBe('online-brouter')
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
    expect(local).not.toHaveBeenCalled()
  })

  it('checks the backup only after public denial and reuses it during cooldown', async () => {
    await service.setOnlineBackup(community)
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (url.startsWith(publicUrl)) return new Response('denied', { status: 403 })
      if (init?.method === 'POST') return receipt(url, init)
      if (!url.includes('6.363631')) return road()
      return Response.json({ features: [{ geometry: { type: 'LineString',
        coordinates: [[6.363631,43.734857],[6.367347,43.735509]] } }] })
    })
    await service.probeOnStartup([])
    expect((await service.getStatus()).online?.startupChecks).toMatchObject([
      { target: 'public', httpStatus: 403 }, { target: 'backup', httpStatus: 200, outcome: 'route' }
    ])
    const route = await service.route(points, 'cycle-main', { routingPriority: 'online' })
    expect(route.source).toBe('online-brouter')
    expect(route.diagnostics?.attempts.map(a => a.result)).toEqual(['cooldown', 'route'])
    expect(fetch.mock.calls.filter(([url]) => url.startsWith(publicUrl))).toHaveLength(1)
    expect(fetch.mock.calls.filter(([url, init]) => url.startsWith(community) && init?.method === 'POST')).toHaveLength(2)
  })

  it('probes backup after a startup failure, then skips both failures on the first real route', async () => {
    await service.setOnlineBackup(community)
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    vi.spyOn(localRuntime,'localHttp').mockImplementation(async () => road())
    const fetch = vi.spyOn(net,'fetchWithProxy').mockImplementation(async () => new Response('failure', {status:503}))
    await service.probeOnStartup([])
    expect(fetch.mock.calls.map(([url]) => new URL(url).port)).toEqual(['17883','17884'])
    expect((await service.getStatus()).online?.startupChecks).toHaveLength(2)
    const result = await service.route(points,'cycle-main', { routingPriority: 'online' })
    expect(result.source).toBe('local-brouter')
    expect(result.diagnostics?.attempts.map(a => a.result)).toEqual(['cooldown','cooldown'])
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it.each(['offline','privacy','strict'] as const)('skips startup, planning and downloads on %s', async reason => {
    if (reason === 'strict') Object.assign(service, { offlineOnly: true })
    vi.spyOn(net, 'onlineNetworkAvailable').mockReturnValue(reason !== 'offline')
    const fetch = vi.spyOn(net, 'fetchWithProxy')
    const download = vi.spyOn(BRouterTileCache.prototype, 'ensure')
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(false)
    const zones = reason === 'privacy' ? null : []
    await service.probeOnStartup(zones)
    expect((await service.getStatus()).online?.startupChecks?.[0].outcome).toBe(reason === 'privacy' ? 'privacy' : 'offline')
    await service.route(points, 'cycle-frontage', undefined, undefined, zones)
    expect(fetch).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
  })

  it('runs a real upload and GET against only the chosen endpoint with fixed synthetic input and a cooldown', async () => {
    await service.setOnlineBackup(community)
    vi.stubEnv('AMAP_WEB_SERVICE_KEY', 'never-send-this')
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      expect(url.startsWith(community)).toBe(true)
      if (init?.method === 'POST') return receipt(url, init)
      const points = new URL(url).searchParams.get('lonlats')!
      expect(points).toBe('6.363631,43.734857|6.367347,43.735509')
      return Response.json({ features: [{ geometry: { type: 'LineString',
        coordinates: points.split('|').map(p => p.split(',').map(Number)) } }] })
    })
    const probe = await service.testOnline('backup', [])
    expect(probe).toMatchObject({ address: community, uploadMs: expect.any(Number), routeMs: expect.any(Number) })
    expect(probe.error).toBeUndefined()
    expect((await service.testOnline('backup', [])).error).toContain('冷却')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(fetch.mock.calls)).not.toContain('never-send-this')
  })

  it('prefers a complete local graph by default with no online round trip', async () => {
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockRejectedValue(new Error('unexpected network access'))
    const stages: string[] = []
    const result = await service.route(points, 'cycle-main', {}, undefined, [], stage => stages.push(stage))
    expect(result).toMatchObject({ source: 'local-brouter', diagnostics: { policy: 'covered', attempts: [] } })
    expect(stages).toEqual(['routing'])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('uses local downloads instead of a public query for missing blocks in local mode', async () => {
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(false)
    const ensure = vi.spyOn(BRouterTileCache.prototype, 'ensure').mockImplementation(async name => name)
    vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockRejectedValue(new Error('unexpected public graph'))
    const route = await service.route(points, 'cycle-shortest', { routingPriority: 'local' })
    expect(route.source).toBe('local-brouter')
    expect(ensure.mock.calls.map(([name]) => name)).toEqual(['E5_N45.rd5'])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps the backup online after a transient public upload failure, without downloading tiles', async () => {
    await service.setOnlineBackup(community)
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(false)
    const ensure = vi.spyOn(BRouterTileCache.prototype, 'ensure')
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (url.startsWith(publicUrl)) throw new Error('timeout')
      return init?.method === 'POST' ? receipt(url, init) : road()
    })
    const route = await service.route(points, 'cycle-shortest')
    expect(route.source).toBe('online-brouter')
    expect(route.diagnostics?.attempts.map(a => a.result)).toEqual(['timeout', 'route'])
    expect(timeout).toHaveBeenCalledWith(14_000)
    expect(timeout).toHaveBeenCalledWith(16_000)
    expect(ensure).not.toHaveBeenCalled()
  })

  it('reuses the manual profile after restart, refreshes an expired receipt once and isolates servers', async () => {
    const restart = () => new BRouterService(directory, 'resources/profiles', undefined, undefined, join(directory, 'bundled'))
    let expired = false
    const calls: string[] = []
    vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      calls.push(init?.method ?? 'GET')
      if (init?.method === 'POST') return receipt(url, init)
      if (expired) {
        expired = false
        return new Response('custom profile not found', { status: 404 })
      }
      return Response.json({ features: [{ geometry: { type: 'LineString',
        coordinates: [[6.363631,43.734857],[6.367347,43.735509]] } }] })
    })
    expect((await service.testOnline('public', [])).error).toBeUndefined()
    expect((await restart().testOnline('public', [])).reusedProfile).toBe(true)
    expect(calls.splice(0)).toEqual(['POST', 'GET', 'GET'])
    expired = true
    expect((await restart().testOnline('public', [])).error).toBeUndefined()
    expect(calls.splice(0)).toEqual(['GET', 'POST', 'GET'])
    const next = restart()
    await next.setOnlineBackup(community)
    await next.testOnline('backup', [])
    expect(calls).toEqual(['POST', 'GET'])
  })

  it('repairs an expired route profile without retrying indefinitely', async () => {
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(false)
    let rejected = false
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return receipt(url, init)
      if (rejected) {
        rejected = false
        return Response.json({ error: 'profile expired' })
      }
      return road()
    })
    await service.route(points, 'cycle-frontage')
    rejected = true
    expect((await service.route(points, 'cycle-frontage')).source).toBe('online-brouter')
    expect(fetch.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['POST','GET','GET','POST','GET'])
  })

  it('uses a bounded escalating cooldown on network failure, resetting on success', async () => {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockRejectedValue(new Error('network down'))
    for (const delay of [5000, 15000, 30000, 30000]) {
      expect((await service.testOnline('public', [])).retryAt).toBe(now + delay)
      now += delay + 1
    }
    fetch.mockImplementationOnce(async (url, init) => receipt(url, init)).mockResolvedValueOnce(
      Response.json({ features: [{ geometry: { type: 'LineString', coordinates: [[6.363631,43.734857],[6.367347,43.735509]] } }] }))
    expect((await service.testOnline('public', [])).error).toBeUndefined()
    now += 5001
    expect((await service.testOnline('public', [])).retryAt).toBe(now + 5000)
  })

  it('only probes a restored network once and rechecks the privacy gate', async () => {
    const online = vi.spyOn(net, 'onlineNetworkAvailable').mockReturnValue(false)
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async () =>
      Response.json({ features: [{ geometry: { type: 'LineString', coordinates: [[6.363631,43.734857],[6.367347,43.735509]] } }] }))
    await service.probeOnStartup([])
    online.mockReturnValue(true)
    await service.probeAfterReconnect(null)
    expect(fetch).not.toHaveBeenCalled()
    await Promise.all([service.probeAfterReconnect([]), service.probeAfterReconnect([])])
    await service.probeAfterReconnect([])
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][0]).toContain('profile=trekking')
    expect((await service.getStatus()).online?.publicCheck?.outcome).toBe('route')
  })

  it('never probes when privacy fails and never echoes a rejected profile body', async () => {
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockResolvedValue(new Response('sensitive', { status: 403 }))
    expect((await service.testOnline('public', null)).error).toContain('隐私')
    expect((await service.testOnline('public', [{ zoneId: 'p', name: 'private', enabled: true, shapeType: 'circle',
      coordinates: [[6.363631,43.734857]], radiusM: 30, exitGates: [], createdAt: '' }])).error).toContain('隐私')
    expect(fetch).not.toHaveBeenCalled()
    const result = await service.testOnline('public', [])
    expect(result.error).toContain('HTTP 403')
    expect(JSON.stringify(result)).not.toContain('sensitive')
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
