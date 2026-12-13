import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLegCacheForTests, hasEditableBends, mergedStopIndices, planStoreBend, restoreMergedStops,
  useAppStore } from '../renderer/src/store/useAppStore'
import { computeGeodesicLengthMeters } from '../shared/geo'
import { prepareLegBend } from '../shared/route-measurements'
import type { RouteComputeOptions, RouteLeg, RouteResult, RouteReviewUpdate, RoutingMode } from '../shared/types'

type Point = [number, number]
const state = useAppStore.getState
const a: Point = [5, 45], mid: Point = [7, 45], end: Point = [8, 45], target: Point = [7.5, 44.8]
function graph(points: Point[]): RouteResult {
  return { coordinates: points, source: 'local-brouter', distanceM: Math.round(computeGeodesicLengthMeters(points)),
    ascentM: 0, descentM: 0, parts: [{ source: 'local-brouter', startIndex: 0, endIndex: points.length - 1 }] }
}
const solve = vi.fn(async (points: Point[], _mode: RoutingMode, _opts?: RouteComputeOptions) => graph(points))

function fixture(to = end): RouteLeg {
  const leg: RouteLeg = { ...graph([a, mid, to]), id: 'current', fromWaypointId: 'a', toWaypointId: 'b',
    mode: 'cycle-main', distanceM: 232879, fromIndex: 0, toIndex: 1, viaCoords: [[...mid]] }
  useAppStore.setState({ legs: [leg], waypoints: [
    { id: 'a', lon: a[0] - .0001, lat: a[1] }, { id: 'b', lon: to[0] + .0001, lat: to[1] }
  ] })
  return leg
}

beforeEach(() => {
  clearLegCacheForTests()
  state().clearRoute()
  useAppStore.setState({ defaultRoutingMode: 'cycle-main', toasts: [], undoStack: [], redoStack: [] })
  vi.stubGlobal('window', { roadplan: { computeRoute: solve } })
})
afterEach(() => {
  state().clearRoute()
  solve.mockReset()
  vi.unstubAllGlobals()
})

describe('shared preview and commit plan', () => {
  it('retains a slow long-distance bend across a new stop and an unrelated leg reindex', async () => {
    for (const point of [[4.9, 45] as Point, a, end]) await state().addWaypoint(...point)
    const original = state().legs[1]
    let release!: () => void
    solve.mockImplementationOnce(points => new Promise(resolve => { release = () => resolve(graph(points)) }))
    const edit = state().reshapeLeg(original, 0, false, target)
    await state().addWaypoint(8.1, 45)
    await state().removeWaypoint(0)
    expect(state().legs[0].id).toBe(original.id)
    expect(state().legs[0]).not.toBe(original)
    const other = state().legs[1]
    release()
    await edit
    expect(state().legs[0]).toMatchObject({ id: original.id, fromIndex: 0, toIndex: 1,
      viaCoords: [target], coordinates: [a, target, end] })
    expect(state().legs[1]).toBe(other)
    state().undoPlanner()
    expect(state().legs[0].viaCoords).toBeUndefined()
    expect(state().waypoints).toHaveLength(3)
  })

  it('never overwrites a newer explicit waypoint move with an older bend result', async () => {
    const leg = fixture()
    let release!: () => void
    solve.mockImplementationOnce(points => new Promise(resolve => { release = () => resolve(graph(points)) }))
    const edit = state().reshapeLeg(leg, 1, false, target)
    await state().moveWaypoint(1, 7.95, 45)
    const newer = state().legs[0]
    release()
    await edit
    expect(state().legs[0]).toBe(newer)
    expect(state().legs[0].coordinates.at(-1)?.[0]).toBeCloseTo(7.95)
    expect(state().legs[0].viaCoords).toEqual([mid])
  })

  it('does not reuse the old road when a cached non-drag solve snapped far from the new bend', async () => {
    const original = fixture()
    useAppStore.setState({ legs: [{ ...original, viaCoords: [target] }] })
    solve.mockResolvedValueOnce(graph([[a[0] - .0001, 45], mid, [end[0] + .0001, 45]]))
    await state().retryLeg(original.id)
    await state().clearLegBends(state().legs[0])
    await state().reshapeLeg(state().legs[0], 0, false, target)
    expect(solve).toHaveBeenCalledTimes(3)
    expect(state().legs[0].coordinates).toContainEqual(target)
  })

  it('preserves the two-metre endpoint connection rule and explains a failed join', async () => {
    const leg = fixture()
    solve.mockResolvedValueOnce(graph([[5.00004, 45], mid, target, end]))
    await state().reshapeLeg(leg, 1, false, target)
    expect(state().legs[0]).toBe(leg)
    expect(state().toasts.at(-1)?.message).toContain('端点未接通')
    await state().reshapeLeg(leg, 1, false, target)
    expect(solve).toHaveBeenCalledTimes(2)
    expect(state().legs[0].coordinates).toContainEqual(target)
  })

  it('accepts a long drag solve when another same-phase graph attempt starts before the first timeout', async () => {
    vi.useFakeTimers()
    try {
      const leg = fixture()
      let progress!: (stage: string) => void
      vi.stubGlobal('window', { roadplan: { computeRoute: solve, onRouteProgress(_key: string, cb: typeof progress) {
        progress = cb
        return () => {}
      } } })
      solve.mockImplementationOnce(points => new Promise(resolve => setTimeout(() => resolve(graph(points)), 35_000)))
      const edit = state().reshapeLeg(leg, 1, false, target)
      progress('routing-online')
      await vi.advanceTimersByTimeAsync(15_000)
      progress('routing-online')
      await vi.advanceTimersByTimeAsync(20_000)
      await edit
      expect(state().legs[0].viaCoords).toEqual([mid, target])
      expect(state().isRouting).toBe(false)
    } finally { vi.useRealTimers() }
  })

  it('uses the same road endpoints, reordered controls and shape indices on release', async () => {
    const leg = fixture()
    const bend = prepareLegBend(leg, [6, 45])!
    expect(bend.viaIndex).toBe(0)
    const move: Point = [7.5, 45]
    const plan = planStoreBend(leg, bend, move, [6, 45])!
    expect(plan).toMatchObject({ viaIndex: 1, targetIndex: 2, waypoints: [a, mid, move, end],
      shapeIndices: [0, 1], sectionShapeIndices: [0, 1], from: mid, to: end })
    await state().reshapeLeg(leg, bend.viaIndex, bend.replace, move, [6, 45])
    expect(solve.mock.calls[0][0]).toEqual(plan.waypoints)
    expect(solve.mock.calls[0][2]?.shapeIndices).toEqual(plan.sectionShapeIndices)
  })

  it('previews and commits removing a returned pin with the original unsnapped endpoints', async () => {
    const leg = fixture()
    await state().reshapeLeg(leg, 0, true, [6, 45.1], mid)
    const current = state().legs[0]
    const bend = prepareLegBend(current, [6, 45.1], 15, 0)!
    const plan = planStoreBend(current, bend, mid)!
    expect(plan.returning).toBe(true)
    expect(plan.targetIndex).toBe(-1)
    expect(plan.points).toEqual([[a[0] - .0001, 45], [end[0] + .0001, 45]])
    await state().reshapeLeg(current, bend.viaIndex, bend.replace, mid)
    expect(solve.mock.calls.at(-1)![0]).toEqual(plan.waypoints)
  })

  it('restricts previews to the affected section and keeps merged stops through cleanup, clear and history', async () => {
    for (const point of [a, mid, [9, 45] as Point]) await state().addWaypoint(...point)
    expect(state().mergeLegs(0, 1)).toBe(true)
    const leg = state().legs[0]
    expect(hasEditableBends(leg)).toBe(false)
    expect(planStoreBend(leg, { viaIndex: 0, replace: true }, target)).toBeUndefined()
    await state().clearLegBends(leg, 0)
    await state().updateLegBends(leg, [])
    expect(state().legs[0]).toBe(leg)
    const plan = planStoreBend(leg, { viaIndex: 1, replace: false }, target)!
    expect(plan).toMatchObject({ mergedStops: [0], shapeIndices: [1], targetIndex: 1, sectionShapeIndices: [0],
      waypoints: [mid, target, [9, 45]], startIndex: 1, endIndex: 2 })
    await state().reshapeLeg(leg, 1, false, target)
    expect(hasEditableBends(state().legs[0])).toBe(true)
    expect(solve.mock.calls.at(-1)![0]).toEqual(plan.waypoints)
    expect(solve.mock.calls.at(-1)![2]?.shapeIndices).toEqual([0])
    await state().clearLegBends(state().legs[0])
    expect(state().legs[0].viaCoords).toEqual([mid])
    expect(mergedStopIndices(state().legs[0])).toEqual([0])
    state().undoPlanner()
    expect(state().legs[0].viaCoords).toEqual([mid, target])
    expect(mergedStopIndices(state().legs[0])).toEqual([0])
  })

  it('reindexes a retained merged stop after the preceding pin is rejected and splitting is required', async () => {
    const leg = fixture()
    restoreMergedStops(leg, [0])
    const pin: Point = [6, 45.05]
    solve.mockResolvedValueOnce({ ...graph([]), source: 'direct', limitExceededM: 266000,
      removedShapeIndices: [0], retraceExtraM: 250 })
    await state().reshapeLeg(leg, 0, false, pin)
    expect(solve.mock.calls[0][2]?.shapeIndices).toEqual([0])
    expect(solve.mock.calls.map(([points]) => points)).toEqual([[a, pin, mid, end], [a, mid], [mid, end]])
    expect(state().legs[0]).toBe(leg)
    expect(mergedStopIndices(leg)).toEqual([0])
  })
})

describe('preserving a route on unsuccessful edits', () => {
  it.each([[44037.79, '额外往返约 44.0 km'], [undefined, '目标道路需原路折返']] as const)(
    'preserves 232.879 km after the new pin is rejected (%s m retrace) without a phantom undo', async (extra, hint) => {
      const leg = fixture()
      const before = state()
      solve.mockResolvedValueOnce({ ...graph([a, mid, end]), distanceM: 232879,
        removedShapeIndices: [1], retraceExtraM: extra })
      await state().reshapeLeg(leg, 1, false, target)
      expect(solve.mock.calls[0][2]?.shapeIndices).toEqual([0, 1])
      expect(state().legs[0]).toBe(leg)
      expect(state().legs[0].distanceM).toBe(232879)
      expect(state().undoStack).toBe(before.undoStack)
      expect(state().redoStack).toBe(before.redoStack)
      expect(state().toasts.at(-1)?.message).toContain(hint)
      expect(state().isRouting).toBe(false)
    })

  it('does not pre-empt cleanup when only an optional pin pushes the geodesic estimate over the cap', async () => {
    const leg = fixture()
    solve.mockResolvedValueOnce({ ...graph([a, mid, end]), removedShapeIndices: [1] })
    await state().reshapeLeg(leg, 1, false, [7.5, 47])
    expect(solve).toHaveBeenCalledOnce()
    expect(state().legs[0]).toBe(leg)
  })

  it('cancels a new review when reverting to a stable leg and discards late packets', async () => {
    const leg = fixture()
    let deliver!: (packet: RouteReviewUpdate) => void, packet!: RouteReviewUpdate
    const cancelRoute = vi.fn(async () => {})
    vi.stubGlobal('window', { roadplan: { computeRoute: solve, cancelRoute,
      onRouteReviewUpdate(listener: typeof deliver) { deliver = listener; return () => {} } } })
    solve.mockImplementationOnce(async (_p, _mode, opts) => {
      const reviewPending = { ...opts!.reviewContext!, requestKey: opts!.requestKey! }
      packet = { ...reviewPending, status: 'reviewed', result: graph([a, mid, target, end]) }
      return { ...graph([a, mid, end]), reviewPending, removedShapeIndices: [1] }
    })
    await state().reshapeLeg(leg, 1, false, target)
    expect(cancelRoute).toHaveBeenCalledWith(packet.requestKey)
    deliver(packet)
    expect(state().legs[0]).toBe(leg)
    expect(state().undoStack).toHaveLength(0)
  })

  it('does not discard a mandatory safety reroute even if the new hidden point was rejected', async () => {
    const leg = fixture()
    const bypass: Point = [6, 45.01]
    solve.mockResolvedValueOnce({ ...graph([a, bypass, mid, end]), removedShapeIndices: [1], accessRerouted: 'prohibition' })
    await state().reshapeLeg(leg, 1, false, target)
    expect(state().legs[0].coordinates).toEqual([a, bypass, mid, end])
    expect(state().toasts).toHaveLength(0)
  })

  it('rejects a mandatory gap before calling the solver', async () => {
    const leg = fixture([9, 45])
    await state().reshapeLeg(leg, 1, false, target)
    expect(solve).not.toHaveBeenCalled()
    expect(state().toasts.at(-1)?.message).toContain('正式必经点间距')
  })

  it.each([
    [{ limitExceededM: 276916, limitKind: 'routed' }, '276.92 km'],
    [{ routingIssue: { code: 'blocked-crossing' } }, '禁骑'],
    [{ routingIssue: { code: 'blocked-ferry' } }, '禁止携车'],
    [{ routingIssue: { code: 'outside-coverage' } }, '离线路网不完整'],
    [{ routingIssue: { code: 'no-route' } }, '未找到可骑连接'],
    [{ routingIssue: { code: 'no-nearby-road', stop: 3 } }, '第 3 个算路点附近未找到可骑道路'],
    [{ routingIssue: { code: 'timeout' } }, '算路暂未完成']
  ] as const)('reports the actual failed solve %o', async (reason, hint) => {
    const leg = fixture()
    solve.mockResolvedValueOnce({ ...graph([]), source: 'direct', ...reason })
    await state().reshapeLeg(leg, 1, false, target)
    expect(state().legs[0]).toBe(leg)
    expect(state().toasts.at(-1)?.message).toContain(hint)
  })
})
