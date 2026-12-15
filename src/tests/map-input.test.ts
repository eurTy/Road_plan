import { describe, expect, it, vi } from 'vitest'
import { createStartupLocation } from '../main/routing/startup-location'
import { routedWaypoint, roadMatches } from '../shared/waypoint-snap'
import type { Coord, RouteLeg } from '../shared/types'

const stop = { id: 'test', lon: 120, lat: 30 }
const road: Coord = [120.0002, 30, 32]
const leg = (coordinates: Coord[]): RouteLeg => ({
  id: 'a', mode: 'cycle-main', coordinates, fromIndex: 0, toIndex: 1,
  distanceM: 500, ascentM: 0, descentM: 0
})
const a = leg([[119.99, 30], road])
const b = leg([road, [120.01, 30]])

describe('resolved planner pins', () => {
  it('uses the same road endpoint at a start, via and finish without modifying the requested point', () => {
    const snapped = { ...stop, lon: road[0] }
    expect(routedWaypoint([a], stop, 1)).toEqual(snapped)
    expect(routedWaypoint([b], stop, 0)).toEqual(snapped)
    expect(routedWaypoint([a, b], stop, 1)).toEqual(snapped)
    expect(routedWaypoint([a, leg([[120.00021, 30], [120.01, 30]])], stop, 1)).toEqual(snapped)
    expect(stop.lon).toBe(120)
  })

  it('does not choose a side of a disconnected junction or a distant road', () => {
    const other = leg([[119.9998, 30], [120.01, 30]])
    expect(routedWaypoint([a, other], stop, 1)).toBe(stop)
    expect(roadMatches([a, other], stop, 1)).toHaveLength(2)
    expect(routedWaypoint([leg([[119.99, 30], [120.001, 30]])], stop, 1)).toBe(stop)
    expect(routedWaypoint([], stop, 0)).toBe(stop)
  })

  it('excludes manual transfers, pending, prohibited and direct geometry', () => {
    for (const props of [{ mode: 'freehand' }, { mode: 'transfer' }, { isPending: true }, { isDirectFallback: true },
      { risks: [{ access: 'prohibited', kind: 'road-access', label: 'blocked', coordinates: b.coordinates, distanceM: 10 }] },
      { parts: [{ source: 'direct', startIndex: 0, endIndex: 1 }] }] satisfies Partial<RouteLeg>[]) {
      expect(routedWaypoint([a, { ...b, ...props }], stop, 1)).toBe(stop)
    }
  })
})

describe('GeoIP on an empty project', () => {
  const valid = { success: true, longitude: 118.33456, latitude: 35.064 }
  it('requests no coordinates, coalesces calls and returns only an approximate center', async () => {
    const request = vi.fn(async () => Response.json(valid))
    const locate = createStartupLocation(() => true, () => true, request)
    expect(await Promise.all([locate(), locate()])).toEqual([[118.33, 35.06], [118.33, 35.06]])
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('https://ipwho.is/?fields=success,longitude,latitude',
      expect.objectContaining({ credentials: 'omit', redirect: 'error' }))
  })

  it('never calls a provider offline or with privacy enabled and discards late results', async () => {
    const request = vi.fn(async () => Response.json(valid))
    let allowed = false, online = true
    const locate = createStartupLocation(() => allowed, () => online, request)
    expect(await locate()).toBeNull()
    allowed = true
    online = false
    expect(await locate()).toBeNull()
    expect(request).not.toHaveBeenCalled()
    online = true
    const work = locate()
    allowed = false
    expect(await work).toBeNull()
  })

  it('preserves the fallback for invalid, blocked or timed-out responses', async () => {
    for (const reply of [{}, { ...valid, success: false }, { ...valid, longitude: 181 },
      { ...valid, latitude: 90 }, { ...valid, longitude: '0' }, { ...valid, longitude: 0, latitude: 0 }]) {
      expect(await createStartupLocation(() => true, () => true, async () => Response.json(reply))()).toBeNull()
    }
    const timeout = async () => { throw new Error('timeout') }
    expect(await createStartupLocation(() => true, () => true, timeout)()).toBeNull()
    expect(await createStartupLocation(() => true, () => true, async () => new Response(null, { status: 429 }))()).toBeNull()
  })
})
