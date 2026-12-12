import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import * as net from '../main/routing/net-fetch'
import { prepareWaypointPreview, previewAnchors, previewFeatures, PreviewQueue, type PreviewLeg } from '../shared/route-preview'
import { prepareLegBend } from '../shared/route-measurements'
import type { Coord, PreviewSegment, RouteLeg, RoutePreview } from '../shared/types'

const left: PreviewLeg = { waypoints: [[115.83, 28.68], [115.87, 28.68]], mode: 'cycle-main' }
const right: PreviewLeg = { waypoints: [[115.87, 28.68], [115.89, 28.69]], mode: 'cycle-main' }
const ready: PreviewSegment = { coordinates: left.waypoints, status: 'ready' }

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('road preview', () => {
  it('throttles continuous motion, coalesces into one pending target and rejects responses after release', async () => {
    vi.useFakeTimers()
    const finish: ((result: RoutePreview) => void)[] = []
    const solve = vi.fn(() => new Promise<RoutePreview>((resolve) => finish.push(resolve)))
    const display = vi.fn(), cancel = vi.fn()
    const queue = new PreviewQueue(solve, display, cancel, (a, b) => Math.abs(a[0] - b[0]) < 3)
    const move = (x: number) => queue.move([{ ...left, waypoints: [[0, 0], [x, 0]] }], [x, 0])
    move(0)
    for (let i = 1; i <= 20; i++) { await vi.advanceTimersByTimeAsync(20); move(i) }
    expect(solve).toHaveBeenCalledTimes(1)
    finish[0]({ aborted: false, segments: [ready] })
    await vi.advanceTimersByTimeAsync(0)
    expect(solve).toHaveBeenCalledTimes(2)
    expect(solve).toHaveBeenLastCalledWith([{ ...left, waypoints: [[0, 0], [20, 0]] }])
    expect(display.mock.calls.every(([, lines]) => !lines)).toBe(true)
    move(21)
    finish[1]({ aborted: false, segments: [ready] })
    await vi.advanceTimersByTimeAsync(20)
    expect(display.mock.calls.at(-1)?.[1]).toEqual([ready])
    move(22)
    expect(display.mock.calls.at(-1)?.[1]).toEqual([ready])
    await vi.advanceTimersByTimeAsync(79)
    expect(solve).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(solve).toHaveBeenCalledTimes(3)
    queue.stop()
    expect(cancel).toHaveBeenCalledTimes(1)
    display.mockClear()
    finish[2]({ aborted: false, segments: [ready] })
    await vi.runAllTimersAsync()
    expect(display).not.toHaveBeenCalled()
  })

  it('uses actual road vertices on either side of a long-distance pickup without changing formal anchors', () => {
    const coordinates = Array.from({ length: 161 }, (_, i): Coord => [10 + i * 0.01, 0, 20])
    const leg = { mode: 'cycle-main', coordinates } as RouteLeg
    const bend = prepareLegBend(leg, [10.8, 0])!
    expect(previewAnchors(bend, [10.8, 0.001])).toEqual([coordinates[69].slice(0, 2), coordinates[91].slice(0, 2)])
    expect([bend.from, bend.to]).toEqual([[10, 0], [11.6, 0]])
    leg.viaCoords = [[10.76, 0]]
    expect(previewAnchors(prepareLegBend(leg, [10.8, 0])!, [10.8, 0.001])[0][0]).toBeCloseTo(10.76)
  })

  it('windows long legs on both sides of a dragged stop and respects closer controls', () => {
    const points = Array.from({ length: 181 }, (_, i): Coord => [10 + i * 0.01, 0])
    const stops = [0, 90, 180].map((i) => ({ id: String(i), lon: points[i][0], lat: 0 }))
    const legs = [points.slice(0, 91), points.slice(90)].map((coordinates) => ({ mode: 'cycle-main', coordinates } as RouteLeg))
    const target: [number, number] = [10.9, 0.01]
    const preview = () => prepareWaypointPreview(stops, legs, '90', 'cycle-main')(target)
    expect(preview().map((leg) => leg.waypoints)).toEqual([[points[79], target], [target, points[101]]])
    legs[0].viaCoords = [[10.88, 0]]
    expect(preview()[0].waypoints[0]).toEqual([10.88, 0])
  })

  it('preserves the completed half when only the other solve times out', async () => {
    vi.useFakeTimers()
    const service = new BRouterService('preview-timeout-fixture', 'resources/profiles')
    Object.assign(service, { localRunning: true })
    const [a, b] = left.waypoints
    vi.spyOn(net, 'fetchWithProxy').mockResolvedValueOnce(Response.json({ features: [{
      geometry: { type: 'LineString', coordinates: [a, [115.85, 28.681], b] },
      properties: { messages: [[], [b[0] * 1e6, b[1] * 1e6, 60, 3000, 3000, 0, 0, 0, 0, 'highway=cycleway']] }
    }] })).mockImplementationOnce(() => new Promise<Response>(() => {}))
    const pending = service.previewLegs([left, right])
    await vi.advanceTimersByTimeAsync(4501)
    const result = await pending
    expect(result.aborted).toBe(false)
    expect(result.segments.map((s) => s.status)).toEqual(['ready', 'timeout'])
    expect(result.segments[0].coordinates).toHaveLength(3)
  })

  it('retains a complete side across errors and displays ambiguous bridges separately from forbidden segments', async () => {
    const service = new BRouterService('preview-fixture', 'resources/profiles')
    Object.assign(service, { localRunning: true })
    const fake = vi.spyOn(net, 'fetchWithProxy')
    const route = (leg: PreviewLeg, tags: string) => {
      const [a, b] = leg.waypoints
      return Response.json({ type: 'FeatureCollection', features: [{
        geometry: { type: 'LineString', coordinates: [a, [(a[0] + b[0]) / 2, b[1]], b] },
        properties: { messages: [[], [b[0] * 1e6, b[1] * 1e6, 60, 3000, 3000, 0, 0, 0, 0, tags]] }
      }] })
    }
    const bridge = 'highway=primary oneway=yes lanes=3 bridge=yes'
    fake.mockResolvedValueOnce(route(left, bridge)).mockRejectedValueOnce(new Error('unavailable'))
    const mixed = await service.previewLegs([left, right])
    expect(mixed.segments.map((s) => s.status)).toEqual(['review', 'no-route'])
    expect(previewFeatures([left, right], mixed.segments).features.map((f) => f.properties)).toEqual([
      { side: 0, provisional: false, review: true }, { side: 1, provisional: true, review: false }
    ])
    fake.mockResolvedValueOnce(route(left, bridge + ' bicycle=no')).mockResolvedValueOnce(route(right, 'highway=cycleway'))
    const blocked = await service.previewLegs([left, right])
    expect(blocked.segments.map((s) => s.status)).toEqual(['blocked', 'ready'])
    expect(blocked.segments[0].coordinates).toEqual([])
    const visible = previewFeatures([left, right], blocked.segments)
    expect(visible.features).toHaveLength(1)
    expect(visible.features[0].properties).toEqual({ side: 1, provisional: false, review: false })
    expect(fake.mock.calls.every(([url]) => new URL(url).hostname === '127.0.0.1')).toBe(true)
  })
})
