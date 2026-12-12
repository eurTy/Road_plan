import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BRouterService } from '../main/routing/brouter-service'
import { BRouterTileCache } from '../main/routing/brouter-tiles'
import type { RouteResult } from '../shared/types'

describe('desktop missing routing coverage', () => {
  let profile: string

  beforeEach(async () => { profile = await mkdtemp(join(tmpdir(), 'roadplan-coverage-test-')) })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(profile, { recursive: true, force: true })
  })

  it('fills an uncached third tile on a failed solve and retains the local route source', async () => {
    const service = new BRouterService(profile, join(profile, 'profiles'), undefined, undefined, join(profile, 'resources'))
    Object.assign(service, { localRunning: true })
    const points: [number, number][] = [[4.5, 49.7], [5.35, 50.25]]
    const empty: RouteResult = { source: 'direct', coordinates: [], distanceM: 0, ascentM: 0, descentM: 0 }
    const legs = { ...empty, source: 'local-brouter' as const, coordinates: points, distanceM: 95000 }
    // The first Java solve can report a disconnected graph without naming the interior file.
    const localSolve = vi.spyOn(service as unknown as { routeWithChunking: () => Promise<RouteResult> }, 'routeWithChunking')
      .mockResolvedValueOnce({ ...empty, routingIssue: { code: 'no-route' } }).mockResolvedValueOnce(legs)
    const fetched = new Set<string>()
    vi.spyOn(BRouterTileCache.prototype, 'has').mockImplementation(async (name) => fetched.has(name))
    const ensure = vi.spyOn(BRouterTileCache.prototype, 'ensure').mockImplementation(async (name) => {
      fetched.add(name)
      return name
    })

    const result = await service.route(points, 'cycle-frontage', { requestKey: 'seam', onlineFallback: 'never' }, undefined, [], vi.fn())

    expect(ensure.mock.calls.map(([name]) => name)).toEqual(['E0_N45.rd5', 'E5_N50.rd5', 'E0_N50.rd5'])
    expect(localSolve).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ source: 'local-brouter', coordinates: points })
  })
})
