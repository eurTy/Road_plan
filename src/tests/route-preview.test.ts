import { afterEach, describe, expect, it, vi } from 'vitest'
import { BRouterService } from '../main/routing/brouter-service'
import * as net from '../main/routing/net-fetch'
import { prepareBendPreview, prepareWaypointPreview, previewRanges, previewHint, previewFeatures, PreviewQueue, type PreviewLeg } from '../shared/route-preview'
import { planLegBend, prepareLegBend } from '../shared/route-measurements'
import { retainedPaths } from '../renderer/src/components/preview-context'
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
    const move = (x: number) => queue.move({ legs: [{ ...left, waypoints: [[0, 0], [x, 0]] }], ranges: [] }, [x, 0])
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

  it('cancels a distant stale fast preview while preserving single flight and rejecting its late response', async () => {
    vi.useFakeTimers()
    const jobs: ((result: RoutePreview) => void)[] = []
    const solve = vi.fn(() => new Promise<RoutePreview>(resolve => jobs.push(resolve)))
    const cancel = vi.fn(), display = vi.fn()
    const queue = new PreviewQueue(solve, display, cancel, (a, b) => a[0] === b[0])
    queue.move({ legs: [left], ranges: [] }, [1, 0])
    await vi.advanceTimersByTimeAsync(110)
    queue.move({ legs: [right], ranges: [] }, [2, 0])
    await vi.advanceTimersByTimeAsync(325)
    expect(cancel).toHaveBeenCalledOnce()
    expect(solve).toHaveBeenCalledOnce()
    jobs[0]({ aborted: false, segments: [ready] })
    await vi.advanceTimersByTimeAsync(0)
    expect(solve).toHaveBeenCalledTimes(2)
    expect(display).toHaveBeenCalledTimes(2)
    queue.stop()
    jobs[1]({ aborted: true, segments: [] })
  })

  it('requests a strategy comparison only after settling and drops late results on motion and release', async () => {
    vi.useFakeTimers()
    const finish: ((result: RoutePreview) => void)[] = []
    const solve = vi.fn(() => new Promise<RoutePreview>((resolve) => finish.push(resolve)))
    const display = vi.fn(), cancel = vi.fn()
    const queue = new PreviewQueue(solve, display, cancel, () => true)
    const precise = { legs: [{ ...left, precise: true }], ranges: [] }
    const move = (x: number) => queue.move({ legs: [left], ranges: [], precise }, [x, 0])
    move(0)
    await vi.advanceTimersByTimeAsync(80)
    finish[0]({ aborted: false, segments: [ready] })
    await vi.advanceTimersByTimeAsync(129)
    expect(solve).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(solve).toHaveBeenLastCalledWith(precise.legs)
    display.mockClear()
    move(1)
    expect(cancel).toHaveBeenCalledTimes(1)
    finish[1]({ aborted: false, segments: [ready] })
    await vi.advanceTimersByTimeAsync(80)
    expect(display).not.toHaveBeenCalled()
    expect(solve).toHaveBeenLastCalledWith([left])
    await vi.advanceTimersByTimeAsync(500)
    expect(solve).toHaveBeenCalledTimes(3)
    finish[2]({ aborted: false, segments: [ready] })
    await vi.advanceTimersByTimeAsync(0)
    expect(solve).toHaveBeenLastCalledWith(precise.legs)
    queue.stop()
    expect(cancel).toHaveBeenCalledTimes(2)
    finish[3]({ aborted: false, segments: [ready] })
    await vi.runAllTimersAsync()
    expect(display).toHaveBeenCalledTimes(1)
  })

  it('keeps the road preview if the strategy comparison misses its budget and never keeps a blocked result', async () => {
    vi.useFakeTimers()
    const solve = vi.fn(async (legs: PreviewLeg[]): Promise<RoutePreview> => ({
      aborted: false, segments: legs[0].precise ? [{ status: 'timeout', coordinates: [] }] : [ready]
    }))
    const display = vi.fn()
    const queue = new PreviewQueue(solve, display, vi.fn(), () => true)
    const move = () => queue.move({ legs: [left], ranges: [], precise: { legs: [{ ...left, precise: true }], ranges: [] } }, [0, 0])
    move()
    await vi.advanceTimersByTimeAsync(300)
    expect(solve).toHaveBeenCalledTimes(2)
    expect(display.mock.calls.at(-1)?.[1]).toEqual([ready])
    move()
    await vi.advanceTimersByTimeAsync(100)
    solve.mockResolvedValueOnce({ aborted: false, segments: [{ status: 'blocked', coordinates: [] }] })
    await vi.advanceTimersByTimeAsync(200)
    expect(display.mock.calls.at(-1)?.[1]?.[0]?.status).toBe('blocked')
  })

  it('retains both complete anchors and independently grows a fallback window on each side', () => {
    const coordinates = Array.from({ length: 161 }, (_, i): Coord => [10 + i * 0.01, 0, 20])
    const leg = { mode: 'cycle-main', coordinates, distanceM: 177912, fromIndex: 2 } as RouteLeg
    const prepare = (lat: number) => {
      const target: [number,number] = [10.4, lat]
      const bend = prepareLegBend(leg, [10.4, 0])!
      const plan = planLegBend(leg, bend, target, { endpoints: [[10, 0], [11.6, 0]], mergedStops: [], radiusM: 5 })!
      return prepareBendPreview(leg, bend, plan, target)
    }
    const near = prepare(0.001)
    expect(near.legs.map(l => l.waypoints)).toEqual([[[10, 0], [10.4, .001]], [[10.4, .001], [11.6, 0]]])
    expect(near.legs.map(l => l.localAnchor)).toEqual([coordinates[29].slice(0, 2), coordinates[51].slice(0, 2)])
    expect(previewRanges(near, [ready, { ...ready, local: true }])).toEqual([{ legIndex: 2, startIndex: 0, endIndex: 51 }])
    expect(near.precise?.legs[0]).toEqual({ waypoints: [[10, 0], [10.4, .001], [11.6, 0]], mode: 'cycle-main', precise: true, shapeIndices: [0] })
    const far = prepare(.1)
    expect(far.legs[1].localAnchor![0]).toBeGreaterThanOrEqual(10.65)
    leg.viaCoords = [[10.36, 0]]
    expect(prepare(.1).legs[0].localAnchor).toBeUndefined()
    expect(prepare(.1).legs[0].waypoints[0][0]).toBeCloseTo(10.36)
  })

  it('windows long legs on both sides of a dragged stop and respects closer controls', () => {
    const points = Array.from({ length: 181 }, (_, i): Coord => [10 + i * 0.01, 0])
    const stops = [0, 90, 180].map((i) => ({ id: String(i), lon: points[i][0], lat: 0 }))
    const legs = [points.slice(0, 91), points.slice(90)].map((coordinates) => ({ mode: 'cycle-main', coordinates } as RouteLeg))
    const target: [number, number] = [10.9, 0.01]
    const preview = () => prepareWaypointPreview(stops, legs, '90', 'cycle-main')(target)
    expect(preview().legs.map((leg) => leg.localAnchor)).toEqual([points[79], points[101]])
    legs[0].viaCoords = [[10.88, 0]]
    expect(preview().legs[0].waypoints[0]).toEqual([10.88, 0])
    expect(preview().precise?.legs[0].waypoints).toEqual([points[0], [10.88, 0], target])
  })

  it('keeps a merged boundary out of the precise shaping set and highlights a long retrace separately', () => {
    const coordinates = Array.from({ length: 121 }, (_, i): Coord => [10 + i * .01, 0])
    const leg = { mode: 'cycle-low-climb', coordinates, distanceM: 133434, fromIndex: 0, mergedBreaks: [40],
      viaCoords: [[10.2, 0], [10.4, 0], [10.6, 0]] } as RouteLeg
    const target: [number, number] = [10.8, .04]
    const bend = prepareLegBend(leg, [10.8, 0])!
    const plan = planLegBend(leg, bend, target, { endpoints: [[10, 0], [11.2, 0]], mergedStops: [1], radiusM: 15 })!
    const preview = prepareBendPreview(leg, bend, plan, target)
    expect(preview.precise?.legs[0]).toMatchObject({ waypoints: [[10.4, 0], [10.6, 0], target, [11.2, 0]],
      shapeIndices: [0, 1], mode: 'cycle-low-climb' })
    expect(previewRanges(preview.precise!)).toEqual([{ legIndex: 0, startIndex: 40, endIndex: 120 }])
    const retrace = { extraM: 44037.8, coordinates: coordinates.slice(65, 81) }
    expect(previewFeatures(preview.legs, [ready, ready], retrace).features.at(-1)?.properties?.retrace).toBe(true)
    expect(previewHint([{ ...ready, local: true }, ready], retrace)).toBe('局部预览 · +44.0 km · 疑似折返')
    expect(previewHint([ready])).toBe('')
  })

  it('restores only untouched road and risk edges at full strength without rewriting the original', () => {
    const coordinates = Array.from({ length: 10 }, (_, i): Coord => [10 + i * .01, 0])
    const leg = { coordinates, risks: [{ coordinates, startOffsetM: 0, kind: 'steep' }] } as RouteLeg
    const road: GeoJSON.Feature = { type: 'Feature', geometry: { type: 'LineString', coordinates },
      properties: { legIndex: 0, startIndex: 0, color: 'red' } }
    const result = retainedPaths([leg], [road], [{ legIndex: 0, startIndex: 3, endIndex: 7 }])
    expect(result.features.map(f => f.geometry.type === 'LineString' && f.geometry.coordinates)).toEqual([
      coordinates.slice(0, 4), coordinates.slice(7), coordinates.slice(0, 4), coordinates.slice(7)
    ])
    expect(coordinates).toHaveLength(10)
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
