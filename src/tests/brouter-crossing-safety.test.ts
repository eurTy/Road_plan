import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import { BRouterTileCache } from '../main/routing/brouter-tiles'
import * as netFetch from '../main/routing/net-fetch'
import { auditStructureAccess, auditUnmarkedCrossings, type StructureAuditRow } from '../main/routing/structure-access'
import { structureClosures } from '../main/routing/structure-restrictions'
import type { Coord } from '../shared/types'
import { wgs84ToGcj02Coord } from '../shared/coords'

const start: Coord = [4.001, 52.1]
const joint: Coord = [4.004, 52.1]
const end: Coord = [4.007, 52.1]
const road = (tags: string, a: Coord = start, b: Coord = end): StructureAuditRow => ({ tags, distM: 70, slice: [a, b] })
const riverBridge = 'highway=secondary bridge=yes estimated_river_class=6'

function graphFixture(coordinates: Coord[], tags: string) {
  const service = new BRouterService(os.tmpdir(), path.resolve('resources', 'profiles'))
  Object.assign(service, { localRunning: true })
  const messages = [
    ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags'],
    ...coordinates.slice(1).map(([lon, lat]) =>
      [Math.round(lon * 1e6), Math.round(lat * 1e6), 0, 250, 1000, 0, 0, 0, 0, tags])
  ]
  const fetch = vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url, init) => {
    const request = new URL(url)
    expect(request.hostname).toBe('127.0.0.1')
    if (init?.method === 'POST') {
      expect(request.pathname).toMatch(/^\/brouter\/profile\/custom_/)
      expect(String(init.body)).toContain('assign validForBikes')
      return Response.json({ profileid: 'custom_crossing' })
    }
    expect(request.searchParams.get('profile')).toBe(request.port === '18080' ? 'custom_crossing' : 'cycling-frontage-first')
    return Response.json({ features: [{ properties: { messages }, geometry: { type: 'LineString', coordinates } }] })
  })
  return { service, fetch }
}

beforeEach(() => {
  vi.stubEnv('AMAP_WEB_SERVICE_KEY', '')
  vi.stubEnv('ROADPLAN_BROUTER_URL', 'http://127.0.0.1:18080/brouter')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('BRouter structure review', () => {
  it('keeps an unchanged bridge on the winning low-climb corridor when both profiles avoid the same tunnel', async () => {
    const service = new BRouterService(os.tmpdir(), path.resolve('resources', 'profiles'))
    const pins: [number,number][] = [[110,30.5],[112.2,30.5]]
    const shapes: string[] = []
    vi.spyOn(netFetch,'fetchWithProxy').mockImplementation(async (address, init) => {
      if (init?.method === 'POST') return Response.json({ profileid:
        String(init.body).includes('assign roadplan_strategy') ? 'custom_distance' : 'custom_main' })
      const params = new URL(address).searchParams
      const low = params.get('profile:roadplan_strategy') === '2'
      const avoid = params.has('nogos')
      shapes.push((params.get('profile') === 'custom_main' ? 'main' : low ? 'low' : 'short') + (avoid ? '-bypass' : ''))
      const h = low ? 50 : 900, y = low ? 30.655 : 30.5
      const coords: Coord[] = [[...pins[0],20],[110.5,y,h],[110.52,y,h],[111.08,30.5,20],
        [111.09,avoid ? 30.503 : 30.5,20],[111.10,avoid ? 30.503 : 30.5,20],[111.11,30.5,20],[...pins[1],20]]
      const messages = [[], ...coords.slice(1).map(([x,y,z],i) => [Math.round(x*1e6),Math.round(y*1e6),z,1000,1000,0,0,0,0,
        i === 1 && low ? 'highway=trunk bridge=yes oneway=yes lanes=3 estimated_river_class=6' :
          i === 4 && !avoid ? 'highway=primary tunnel=yes lanes=2 oneway=yes' : 'highway=secondary'])]
      return Response.json({features:[{geometry:{type:'LineString',coordinates:coords},properties:{messages}}]})
    })
    const result = await service.route(pins,'cycle-low-climb',{},undefined,[])
    expect(shapes.sort()).toEqual(['low','low-bypass','main','main-bypass','short','short-bypass'])
    expect(result.distanceM - result.strategyEvaluation!.baselineDistanceM).toBeGreaterThan(5000)
    expect(result.strategyEvaluation?.climbBenefitM).toBeGreaterThan(0)
    expect(result.ascentM).toBeLessThan(100)
    expect(result.risks?.filter(r => r.access).map(r => r.kind)).toEqual(['bridge'])
    expect(result.needsManualVerify).toBe(true)
  })

  // Two fixed road junctions, a divided tunnel and an independent surface street.
  // A custom profile or a targeted exclusion can produce the surface geometry.
  const stops: [number, number][] = [[111.200, 30.5], [111.221, 30.5]]
  const through: Coord[] = [[...stops[0], 25], [111.205, 30.5, 26], [111.216, 30.5, 27], [...stops[1], 29]]
  const surface: Coord[] = [through[0], [111.205, 30.509, 39], [111.216, 30.509, 45], through[3]]
  function tunnelFixture(alternate: 'profile' | 'nogo' | 'distance-nogo' | 'none' | 'too far' | '2D', missingTile?: string) {
    const service = new BRouterService(os.tmpdir(), path.resolve('resources', 'profiles'))
    Object.assign(service, { localRunning: true })
    const fetch = vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (address) => {
      const url = new URL(address)
      if (url.hostname === 'restapi.amap.com') {
        const polyline = surface.map((p) => wgs84ToGcj02Coord(p).slice(0, 2).join(',')).join(';')
        return Response.json({ status: '1', count: '1', route: { paths: [{ distance: 3400, steps: [{ polyline }] }] } })
      }
      const points = url.searchParams.get('lonlats')!.split('|').map((p) => p.split(',').map(Number) as [number, number])
      const full = points[0][0] === stops[0][0] && points.at(-1)![0] === stops[1][0]
      const excluded = url.searchParams.has('nogos')
      if (missingTile && excluded && url.searchParams.get('profile') === 'cycling-frontage-first') {
        return new Response(`Missing ${missingTile}`, { status: 400 })
      }
      const alternateProfile = !url.searchParams.get('profile')!.startsWith('cycling-distance')
      let line: Coord[] = through
      if (!full) line = points.map(([x,y]) => [x,y,25])
      else if ((alternate === 'profile' && alternateProfile && !excluded) ||
          (alternate !== 'profile' && alternate !== 'none' && excluded &&
            (alternate !== 'distance-nogo' || url.searchParams.get('profile:roadplan_strategy') === '0'))) {
        line = alternate === 'too far' ? [surface[0], [111.21,30.55,35], surface[3]] :
          alternate === '2D' ? surface.map(([x,y]) => [x,y]) : surface
      }
      const messages = [[], ...line.slice(1).map(([x,y,z], i) => [Math.round(x*1e6), Math.round(y*1e6), z, 500,
        1000, 0, 0, 0, 0, line === through && i === 1 ? 'highway=secondary lanes=2 oneway=yes tunnel=yes' : 'highway=tertiary'])]
      return Response.json({ features: [{ properties: { messages }, geometry: { type: 'LineString', coordinates: line } }] })
    })
    return { service, fetch }
  }

  it.each(['cycle-main', 'cycle-low-climb', 'cycle-shortest'] as const)('prefers a complete exposed-tunnel bypass above the ordinary distance cap for %s', async (mode) => {
    const { service } = tunnelFixture('nogo')
    const result = await service.route(stops, mode, { onlineFallback: 'never', passagePreferences: { river: 'ferry', mountain: 'tunnel' } })
    expect(result.coordinates).toEqual(surface)
    expect(result.source).toBe('local-brouter')
    expect(result.distanceM).toBeGreaterThan(result.strategyEvaluation!.baselineDistanceM * 1.08)
    expect(result.auditIncomplete).toBeFalsy()
    expect(result.ascentM).toBeGreaterThan(0)
  })

  it('keeps the baseline tunnel exclusion on its own profile across all three modes', async () => {
    const { service } = tunnelFixture('distance-nogo')
    for (const mode of ['cycle-low-climb', 'cycle-shortest', 'cycle-main'] as const) {
      const result = await service.route(stops, mode, { onlineFallback: 'never' })
      expect(result.coordinates).toEqual(surface)
      expect(result.strategyEvaluation?.mode).toBe(mode)
    }
  })

  it.each(['profile', 'nogo'] as const)('chooses the audited 3D %s detour ahead of the signed 2D provider route', async (alternate) => {
    const { service, fetch } = tunnelFixture(alternate)
    const result = await service.route(stops, 'cycle-main', { onlineFallback: 'never', amapReviewKey: 'fixture' })
    expect(fetch.mock.calls.some(([url]) => new URL(url).hostname === 'restapi.amap.com')).toBe(true)
    expect(result.coordinates).toEqual(surface)
    expect(result.parts?.every((p) => p.source === 'local-brouter')).toBe(true)
    expect(result.ascentM).toBeGreaterThan(0)
    expect(result.auditIncomplete).toBeFalsy()
    expect(result.review?.amapCheck?.status).toBe('detour')
  })

  it.each(['none', 'too far', '2D'] as const)('retains the only usable tunnel with its export review when the graph alternative is %s', async (alternate) => {
    const { service } = tunnelFixture(alternate)
    const result = await service.route(stops, 'cycle-main', { onlineFallback: 'never' })
    expect(result).toMatchObject({ source: 'local-brouter', needsManualVerify: true,
      risks: expect.arrayContaining([expect.objectContaining({ kind: 'tunnel', access: 'unverified', requiresExportReview: true })]) })
    expect(result.coordinates.map(([x,y]) => [x,y])).toEqual(through.map(([x,y]) => [x,y]))
  })

  it('promotes the connected provider bypass only when the graph cannot avoid the tunnel', async () => {
    const { service } = tunnelFixture('none')
    const result = await service.route(stops, 'cycle-main', { onlineFallback: 'never', amapReviewKey: 'fixture' })
    expect(result.review?.amapCheck?.status).toBe('detour')
    expect(result.parts?.some((part) => part.source === 'amap-cycling')).toBe(true)
    expect(result.auditIncomplete).toBe(true)
    expect(result.coordinates.some(([x,y]) => Math.abs(x - surface[1][0]) < 0.00002 && Math.abs(y - surface[1][1]) < 0.00002)).toBe(true)
  })

  it('keeps a legal graph bypass with unknown elevation ahead of a 2D provider bypass following a detour review', async () => {
    const { service } = tunnelFixture('2D')
    const result = await service.route(stops, 'cycle-main', { onlineFallback: 'never', amapReviewKey: 'fixture' })
    expect(result.coordinates).toEqual(surface.map(([x,y]) => [x,y]))
    expect(result.parts?.every((p) => p.source === 'local-brouter')).toBe(true)
    expect(result.auditIncomplete).toBe(true)
  })

  it('still solves the 3D safety bypass when privacy settings are unavailable', async () => {
    const { service, fetch } = tunnelFixture('nogo')
    const result = await service.route(stops, 'cycle-main', { amapReviewKey: 'fixture' }, undefined, null)
    expect(result.coordinates).toEqual(surface)
    expect(fetch.mock.calls.every(([url]) => new URL(url).hostname === '127.0.0.1')).toBe(true)
  })

  it('keeps a tunnel bypass local even when a second solve requests a missing tile and an environment Key is set', async () => {
    vi.stubEnv('AMAP_WEB_SERVICE_KEY', 'environment-fixture')
    vi.spyOn(netFetch, 'onlineNetworkAvailable').mockReturnValue(true)
    const missingTile = 'E115_N30.rd5'
    const { service, fetch } = tunnelFixture('nogo', missingTile)
    const tiles = new BRouterTileCache(os.tmpdir())
    const has = vi.spyOn(tiles, 'has').mockImplementation(async (name) => name !== missingTile)
    vi.spyOn(tiles, 'touch').mockResolvedValue()
    const download = vi.spyOn(tiles, 'ensure').mockResolvedValue(missingTile)
    const find = vi.fn()
    Object.assign(service, { tiles, nationalRoads: { find } })

    const result = await service.route(stops, 'cycle-main', undefined, undefined, null)
    expect(result).toMatchObject({ source: 'local-brouter', coordinates: surface })
    expect(has).toHaveBeenCalledWith(missingTile)
    expect(download).not.toHaveBeenCalled()
    expect(find).not.toHaveBeenCalled()
    expect(fetch.mock.calls.every(([url]) => new URL(url).hostname === '127.0.0.1')).toBe(true)
  })

  it('flags a long unlabelled bridge across contiguous message rows, even when cycleway is separate', () => {
    const tags = `${riverBridge} cycleway=separate`
    expect(auditUnmarkedCrossings([road(tags, start, joint), road(tags, joint, end)])).toEqual([
      expect.objectContaining({ kind: 'bridge', access: 'unverified', requiresExportReview: true, coordinates: [start, joint, end] })
    ])
    expect(auditUnmarkedCrossings([road(tags, start, joint), null, road(tags, joint, end)])).toEqual([])
  })

  it('keeps overpasses, small two-way bridges and incidental river proximity off the export review list', () => {
    const short: Coord = [4.002, 52.1]
    expect(auditUnmarkedCrossings([road('highway=trunk bridge=yes lanes=3 oneway=yes')])).toEqual([])
    expect(auditUnmarkedCrossings([road(`${riverBridge} bridge:structure=viaduct`)])).toEqual([])
    expect(auditUnmarkedCrossings([road(`${riverBridge} lanes=2 oneway=no`, start, short)])).toEqual([])
    expect(auditUnmarkedCrossings([road(riverBridge, start, short), road('highway=secondary bridge=yes', short, end)])).toEqual([])
  })

  it('flags an explicitly water-related short bridge and an unmarked motor tunnel', () => {
    expect(auditUnmarkedCrossings([road('highway=residential bridge=movable', start, joint)])).toMatchObject([
      { kind: 'bridge', access: 'unverified' }
    ])
    expect(auditUnmarkedCrossings([road('highway=secondary tunnel=yes lanes=3 oneway=yes')])).toMatchObject([
      { kind: 'tunnel', access: 'unverified' }
    ])
  })

  it.each(['highway=cycleway', 'highway=primary bicycle_road=yes', 'highway=secondary cycleway=track',
    'highway=primary bicycle:forward=designated', 'highway=primary bicycle:backward=yes reversedirection=yes',
    'highway=secondary cycleway:left=track cycleway:left:oneway=no'])(
    'accepts explicit passable cycling evidence (%s)', (tags) =>
      expect(auditUnmarkedCrossings([road(`${tags} bridge=yes estimated_river_class=6`)])).toEqual([])
  )

  it('does not accept a bicycle direction tag for the opposite direction or override a ban with a lane', () => {
    expect(auditUnmarkedCrossings([road(`${riverBridge} bicycle:forward=yes reversedirection=yes`)])).toMatchObject([
      { access: 'unverified' }
    ])
    const forbidden = road('highway=primary tunnel=yes cycleway=lane bicycle=no')
    expect(auditStructureAccess([forbidden], forbidden.slice)).toMatchObject([{ access: 'prohibited' }])
  })

  it.each(['local-brouter', 'online-brouter'] as const)(
    'marks an unlabelled bridge for per-export review without a provider or Key (%s)', async (source) => {
      const { service, fetch } = graphFixture([start, end], riverBridge)
      const result = await service.route([[4.001, 52.1], [4.007, 52.1]], 'cycle-frontage',
        source === 'local-brouter' ? { onlineFallback: 'never' } : undefined)
      expect(result).toMatchObject({ source, coordinates: [start, end], needsManualVerify: true,
        risks: [{ access: 'unverified', kind: 'bridge', requiresExportReview: true }] })
      expect(fetch.mock.calls.map(([, init]) => init?.method ?? 'GET'))
        .toEqual(source === 'online-brouter' ? ['POST', 'GET'] : ['GET'])
    }
  )

  it('clears the riding geometry when the registered East Sea tunnel cannot be bypassed with the original points', async () => {
    const tunnel = structureClosures.find(({ id }) => id === 'QZ01')!.axes[0]
    const { service } = graphFixture(tunnel, 'highway=primary tunnel=yes')
    const result = await service.route(tunnel.map(([lon, lat]) => [lon, lat]), 'cycle-frontage',
      { onlineFallback: 'never' }, undefined, null)
    expect(result).toMatchObject({ source: 'direct', coordinates: [], blockedByProhibition: true,
      routingIssue: { code: 'blocked-crossing' }, risks: [{ kind: 'tunnel', access: 'prohibited' }] })
  })
})
