import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import { BRouterTileCache } from '../main/routing/brouter-tiles'
import * as provider from '../main/routing/provider-road-route'
import { auditStructureAccess, auditUnmarkedCrossings, type StructureAuditRow } from '../main/routing/structure-access'
import { structureClosures } from '../main/routing/structure-restrictions'
import type { Coord, RouteResult } from '../shared/types'

const start: Coord = [4.001, 52.1]
const joint: Coord = [4.004, 52.1]
const end: Coord = [4.007, 52.1]
const road = (tags: string, a: Coord = start, b: Coord = end): StructureAuditRow => ({ tags, distM: 70, slice: [a, b] })
const riverBridge = 'highway=secondary bridge=yes estimated_river_class=6'

function localFixture(route: RouteResult & { auditRows: StructureAuditRow[] }) {
  const service = new BRouterService('test-user-data', 'test-profiles', undefined, undefined, 'test-resources')
  vi.spyOn(service, 'startLocalServer').mockResolvedValue({ javaAvailable: true, javaVersion: '17', jarInstalled: true,
    localRunning: true, localUrl: 'http://127.0.0.1/brouter', installedSegments: [] })
  vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(true)
  vi.spyOn(service as unknown as { routeWithChunking: () => Promise<RouteResult> }, 'routeWithChunking').mockResolvedValue(route)
  return service
}

function localRoad(coordinates: Coord[], auditRows: StructureAuditRow[]): RouteResult & { auditRows: StructureAuditRow[] } {
  return { source: 'local-brouter', coordinates, distanceM: 75, ascentM: 0, descentM: 0,
    parts: [{ startIndex: 0, endIndex: coordinates.length - 1, source: 'local-brouter' }],
    risks: auditStructureAccess(auditRows, coordinates), auditRows }
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('offline structure review', () => {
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

  it('marks an unlabelled bridge for per-export review without a provider or Key', async () => {
    vi.stubEnv('AMAP_WEB_SERVICE_KEY', '')
    const emergency = vi.spyOn(provider, 'resolveEmergencyCyclingRoute')
    const result = await localFixture(localRoad([start, end], [road(riverBridge)]))
      .route([[4.001, 52.1], [4.007, 52.1]], 'cycle-frontage', { onlineFallback: 'never' }, undefined, null)
    expect(result).toMatchObject({ source: 'local-brouter', coordinates: [start, end], needsManualVerify: true,
      risks: [{ access: 'unverified', kind: 'bridge', requiresExportReview: true }] })
    expect(emergency).not.toHaveBeenCalled()
  })

  it('clears the riding geometry when the registered East Sea tunnel cannot be bypassed with the original points', async () => {
    vi.stubEnv('AMAP_WEB_SERVICE_KEY', '')
    const tunnel = structureClosures.find(({ id }) => id === 'QZ01')!.axes[0]
    const result = await localFixture(localRoad(tunnel, [{ ...road('highway=primary tunnel=yes'), slice: tunnel }]))
      .route(tunnel.map(([lon, lat]) => [lon, lat]), 'cycle-frontage', { onlineFallback: 'never' }, undefined, null)
    expect(result).toMatchObject({ source: 'direct', coordinates: [], blockedByProhibition: true,
      routingIssue: { code: 'blocked-crossing' }, risks: [{ kind: 'tunnel', access: 'prohibited' }] })
  })

  it('keeps an emergency provider line along a registered bore on an export hold', async () => {
    const tunnel = structureClosures.find(({ id }) => id === 'QZ01')!.axes[0]
    const emergency = { ...localRoad(tunnel, []), source: 'online-valhalla' as const, auditIncomplete: true, risks: undefined }
    const service = localFixture(emergency)
    vi.mocked(BRouterTileCache.prototype.has).mockResolvedValue(false)
    vi.spyOn(BRouterTileCache.prototype, 'ensure').mockRejectedValue(new Error('fixture tile unavailable'))
    vi.spyOn(provider, 'resolveEmergencyCyclingRoute').mockResolvedValue(emergency)
    const result = await service.route(tunnel.map(([lon, lat]) => [lon, lat]), 'cycle-main', 'public-tunnel', undefined, [], vi.fn())
    expect(result).toMatchObject({ source: 'online-valhalla', needsManualVerify: true,
      risks: [{ access: 'unverified', kind: 'tunnel' }] })
  })
})
