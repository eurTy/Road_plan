import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import { BRouterTileCache } from '../main/routing/brouter-tiles'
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
    expect(tile).toHaveBeenCalledWith('E5_N45.rd5')
    expect(download).not.toHaveBeenCalled()
    expect(local).not.toHaveBeenCalled()
  })

  it.each([403, 429])('backs off HTTP %i and routes on warm local tiles without more public requests', async (status) => {
    const check = vi.spyOn(net, 'fetchWithProxy').mockResolvedValue(new Response('denied', {
      status, headers: { 'Retry-After': '120' }
    }))
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValueOnce(false).mockResolvedValue(true)
    const ensure = vi.spyOn(BRouterTileCache.prototype, 'ensure')
    const touch = vi.spyOn(BRouterTileCache.prototype, 'touch')
    const local = vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    const stages: string[] = []
    const result = await service.route(points, 'cycle-frontage', { requestKey: 'deny' }, undefined, [], (stage) => stages.push(stage))
    expect(stages).toEqual(['routing-online', 'routing'])
    expect(result.source).toBe('local-brouter')
    expect(result.diagnostics).toMatchObject({ policy: 'online', cached: true,
      attempts: [{ target: 'public', result: 'upload', httpStatus: status, retryAt: expect.any(Number) }] })
    const statusResult = await service.getStatus()
    expect(statusResult.online?.publicCheck).toMatchObject({ outcome: 'http-error', httpStatus: status })
    expect(statusResult.online!.publicCheck!.retryAt! - Date.now()).toBeGreaterThan(115_000)
    expect((await service.route(points, 'cycle-frontage')).source).toBe('local-brouter')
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
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValueOnce(false).mockResolvedValue(true)
    vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    expect((await service.route(points, 'cycle-frontage')).source).toBe('local-brouter')
    expect(deadline).toHaveBeenCalledWith(7000) // single request timeout
    expect((await service.getStatus()).online?.publicCheck).toMatchObject({ outcome: 'timeout' })
    expect((await service.route(points, 'cycle-frontage')).source).toBe('local-brouter')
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
  })

  it('falls back locally if the main-road script is rejected even when the distance script works', async () => {
    const fetch = vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (init?.method !== 'POST') return road()
      if (!String(init.body).includes('assign roadplan_strategy')) return Response.json({ error: 'main script rejected' })
      return receipt(url, init)
    })
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValueOnce(false).mockResolvedValue(true)
    const local = vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    expect((await service.route(points, 'cycle-main')).source).toBe('local-brouter')
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
    expect(local).toHaveBeenCalled()
  })

  it('switches to local if the distance baseline succeeds but a later public strategy GET is denied', async () => {
    const stages: string[] = []
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValueOnce(false).mockResolvedValue(true)
    let gets = 0
    vi.spyOn(net, 'fetchWithProxy').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return receipt(url, init)
      return ++gets === 1 ? road() : new Response('rate limited', { status: 403 })
    })
    vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    const result = await service.route(points, 'cycle-main', undefined, undefined, [], (stage) => stages.push(stage))
    expect(stages).toEqual(['routing-online', 'routing'])
    expect(result.source).toBe('local-brouter')
    expect(gets).toBe(2)
  })

  it('uses an existing tile before public routing, previews locally and stays local for private waypoints and while offline', async () => {
    const network = vi.spyOn(net, 'onlineNetworkAvailable').mockReturnValue(true)
    const fetch = vi.spyOn(net, 'fetchWithProxy')
    vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
    const download = vi.spyOn(BRouterTileCache.prototype, 'ensure')
    vi.spyOn(localRuntime, 'localHttp').mockImplementation(async () => road())
    expect((await service.route(points, 'cycle-main')).source).toBe('local-brouter')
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
