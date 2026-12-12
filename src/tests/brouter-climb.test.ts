import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import * as netFetch from '../main/routing/net-fetch'
import type { Coord } from '../shared/types'

afterEach(() => vi.restoreAllMocks())

describe('BRouter fixed cycling profiles', () => {
  it('queries the selected local main-road profile with one fixed distance baseline', async () => {
    const engine = new BRouterService('slope-profile-fixture', 'resources/profiles')
    Object.assign(engine, { localRunning: true })
    const pins: [number, number][] = [[9, 49.6], [9.010, 49.6]]
    const request = vi.spyOn(netFetch, 'fetchWithProxy').mockImplementation(async (url) => {
      const params = new URL(url).searchParams
      const profile = params.get('profile')
      expect(params.get('lonlats')).toBe('9.000000,49.600000|9.010000,49.600000')
      expect(params.get('profile:roadplan_strategy')).toBe(profile === 'cycling-distance' ? '0' : null)
      const shortest = profile === 'cycling-distance'
      const y = shortest ? 49.6 : 49.60055
      const height = shortest ? 112 : 96
      const coordinates: Coord[] = [[...pins[0], 80], [9.005, y, height], [...pins[1], 80]]
      return Response.json({ type: 'FeatureCollection', features: [{ type: 'Feature',
        geometry: { type: 'LineString', coordinates }, properties: { messages: [[],
          [9010000, 49600000, 80, 720, 1200, 0, 0, 0, 0, 'highway=' + (shortest ? 'tertiary' : 'primary')]] }
      }] })
    })
    const route = await engine.route(pins, 'cycle-main', { onlineFallback: 'never' }, undefined, [])
    expect(route.source).toBe('local-brouter')
    expect(route.parts?.[0].profile).toBe('cycling-main-road')
    expect(route.ascentM).toBe(16)
    expect(route.strategyEvaluation).toMatchObject({ baseline: 'distance-profile', elevationComparable: true })
    expect(request).toHaveBeenCalledTimes(2)
  })
})
