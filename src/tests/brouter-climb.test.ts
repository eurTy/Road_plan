import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import * as netFetch from '../main/routing/net-fetch'
import type { Coord } from '../shared/types'

afterEach(() => vi.restoreAllMocks())

describe('BRouter cycling ascent preferences', () => {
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
      const y = shortest ? 49.6 : profile?.endsWith('-flat') ? 49.6011 : profile?.endsWith('-climber') ? 49.60015 : 49.60055
      const height = shortest ? 112 : profile?.endsWith('-flat') ? 80 : profile?.endsWith('-climber') ? 121 : 96
      const coordinates: Coord[] = [[...pins[0], 80], [9.005, y, height], [...pins[1], 80]]
      return Response.json({ type: 'FeatureCollection', features: [{ type: 'Feature',
        geometry: { type: 'LineString', coordinates }, properties: { messages: [[],
          [9010000, 49600000, 80, 720, 1200, 0, 0, 0, 0, 'highway=' + (shortest ? 'tertiary' : 'primary')]] }
      }] })
    })
    const preferences = ['flat', 'balanced', 'climber'] as const
    for (const [i, pref] of preferences.entries()) {
      const route = await engine.route(pins, 'cycle-main', { climbPreference: pref, onlineFallback: 'never' }, undefined, [])
      const suffix = pref === 'balanced' ? '' : `-${pref}`
      expect(route.source).toBe('local-brouter')
      expect(route.parts?.[0].profile).toBe('cycling-main-road' + suffix)
      expect(route.ascentM).toBe([0, 16, 41][i])
      expect(route.strategyEvaluation).toMatchObject({ baseline: 'distance-profile', climbPreference: pref, elevationComparable: true })
    }
    expect(request).toHaveBeenCalledTimes(6)
  })
})
