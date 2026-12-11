import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import { BRouterTileCache } from '../main/routing/brouter-tiles'
import { untilCancelled } from '../main/routing/net-fetch'
import * as provider from '../main/routing/provider-road-route'
import type { PrivacyZone, RouteComputeOptions, RouteProgressStage, RouteResult } from '../shared/types'

const berlin: [number, number][] = [[13.36924, 52.52508], [13.37770, 52.51627]]
const online: RouteResult = { source: 'online-valhalla', coordinates: berlin, distanceM: 1300, ascentM: 0, descentM: 0,
  auditIncomplete: true, parts: [{ startIndex: 0, endIndex: 1, source: 'online-valhalla' }] }
const empty: RouteResult = { source: 'direct', coordinates: [], distanceM: 0, ascentM: 0, descentM: 0 }

function fixture() {
  const service = new BRouterService('routing-test-profile', 'routing-test-profiles', undefined, undefined, 'routing-test-resources')
  vi.spyOn(service, 'startLocalServer').mockResolvedValue({ javaAvailable: true, javaVersion: '17', jarInstalled: true,
    localRunning: true, localUrl: 'http://127.0.0.1/brouter', installedSegments: [] })
  const has = vi.spyOn(BRouterTileCache.prototype, 'has').mockResolvedValue(false)
  const ensure = vi.spyOn(BRouterTileCache.prototype, 'ensure')
  const ask = vi.spyOn(provider, 'resolveEmergencyCyclingRoute').mockResolvedValue(online)
  return { service, ask, ensure, has }
}

afterEach(() => vi.restoreAllMocks())

describe('desktop missing routing coverage', () => {
  it('keeps the original points and maps the chosen strategy when the tile times out', async () => {
    const { service, ask, ensure } = fixture()
    ensure.mockRejectedValue(new DOMException('tile timeout', 'TimeoutError'))
    const stages: RouteProgressStage[] = []
    const result = await service.route(berlin, 'cycle-main', { requestKey: 'timeout', climbPreference: 'flat' }, undefined, [],
      (stage) => stages.push(stage))
    expect(stages).toEqual(['preparing-coverage', 'routing-online'])
    expect(result).toMatchObject(online)
    expect(ask).toHaveBeenCalledExactlyOnceWith(berlin, 'cycle-main', 'flat', expect.any(AbortSignal))
  })

  it('allows skipping a running tile download while keeping the routing request cancellable', async () => {
    const { service, ask, ensure } = fixture()
    const progress = vi.fn()
    const pending = new Promise<never>(() => undefined)
    ensure.mockImplementation((_name, signal) => untilCancelled(pending, signal))
    ask.mockImplementation((_points, _mode, _preference, signal) => untilCancelled(pending, signal))
    const result = service.route(berlin, 'cycle-frontage', 'skip', undefined, [], progress)
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(1))
    expect(service.useOnlineRouting('skip')).toBe(true)
    expect(ensure.mock.calls[0][1]?.aborted).toBe(true)
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1))
    expect(progress).toHaveBeenCalledWith('routing-online')
    expect(service.useOnlineRouting('skip')).toBe(false)
    service.cancelRoute('skip')
    expect(await result).toMatchObject({ source: 'direct', aborted: true })
  })

  it('cancels a superseded drag and defers the latest public request by at least 500 ms', async () => {
    const { service, ask, ensure } = fixture()
    ensure.mockRejectedValue(new Error('tile offline'))
    const progress = vi.fn()
    const old = service.route(berlin, 'cycle-frontage', { requestKey: 'drag', dragEdit: true }, undefined, [], progress)
    await vi.waitFor(() => expect(progress).toHaveBeenCalledWith('routing-online'))
    const begin = performance.now()
    let start = 0
    ask.mockImplementation(async () => { start = performance.now(); return online })
    const latest = service.route(berlin, 'cycle-frontage', { requestKey: 'drag', dragEdit: true }, undefined, [], vi.fn())
    expect(await old).toMatchObject({ aborted: true })
    expect(await latest).toMatchObject({ source: 'online-valhalla' })
    expect(start - begin).toBeGreaterThanOrEqual(500)
    expect(ask).toHaveBeenCalledTimes(1)
  })

  const privateZone: PrivacyZone = { zoneId: 'private', name: 'Private', shapeType: 'circle', coordinates: [berlin[0]],
    radiusM: 200, exitGates: [], enabled: true, createdAt: '2026-12-11' }
  it.each<{ name: string; options: RouteComputeOptions; zones: PrivacyZone[] | null }>([
    { name: 'privacy data cannot be read', options: {}, zones: null },
    { name: 'a waypoint is private', options: {}, zones: [privateZone] },
    { name: 'the user requested local retry', options: { onlineFallback: 'never' }, zones: [] },
    { name: 'the route has explicit avoidances', options: {
      nogos: [{ id: 'avoid', lon: 13.37, lat: 52.52, radiusM: 20 }]
    }, zones: [] }
  ])('keeps waypoints local when $name', async ({ options, zones }) => {
    const { service, ask, ensure } = fixture()
    const progress = vi.fn()
    ensure.mockRejectedValue(new Error('tile offline'))
    const result = await service.route(berlin, 'cycle-main', { ...options, requestKey: 'local' }, undefined, zones, progress)
    expect(result).toMatchObject({ source: 'direct', routingIssue: { code: 'outside-coverage' } })
    expect(progress).toHaveBeenCalledExactlyOnceWith('preparing-coverage', expect.objectContaining({ canUseOnline: false }))
    expect(ask).not.toHaveBeenCalled()
  })

  it('fills an uncached third tile on a failed solve and retains the local route source', async () => {
    const { service, ask, ensure } = fixture()
    const points: [number, number][] = [[4.5, 49.7], [5.35, 50.25]]
    const legs = { ...empty, source: 'local-brouter' as const, coordinates: points, distanceM: 95000 }
    // The first Java solve can report a disconnected graph without naming the interior file.
    const localSolve = vi.spyOn(service as unknown as { routeWithChunking: () => Promise<RouteResult> }, 'routeWithChunking')
      .mockResolvedValueOnce({ ...empty, routingIssue: { code: 'no-route' } }).mockResolvedValueOnce(legs)
    const fetched = new Set<string>()
    vi.mocked(BRouterTileCache.prototype.has).mockImplementation(async (name) => fetched.has(name))
    ensure.mockImplementation(async (name) => { fetched.add(name); return name })
    const result = await service.route(points, 'cycle-frontage', 'seam', undefined, null, vi.fn())
    expect(ensure.mock.calls.map(([name]) => name)).toEqual(['E0_N45.rd5', 'E5_N50.rd5', 'E0_N50.rd5'])
    expect(localSolve).toHaveBeenCalledTimes(2)
    expect(result.source).toBe('local-brouter')
    expect(ask).not.toHaveBeenCalled()
  })
})
