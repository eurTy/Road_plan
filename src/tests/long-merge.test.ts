import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLegCacheForTests, mergedStopIndices, useAppStore } from '../renderer/src/store/useAppStore'
import { computeGeodesicLengthMeters, exceedsSegmentLimit, navigationExportIssue, ROUTE_LEG_LIMIT_MESSAGE } from '../shared/geo'
import { measureCompletedRoutes } from '../shared/route-measurements'
import { DEFAULT_PASSAGE_PREFERENCES } from '../shared/types'
import type { Coord, RouteComputeOptions, RouteResult, RoutingMode } from '../shared/types'

const state = useAppStore.getState
type Point = [number, number]
const pins: Point[] = [[5, 45], [7, 45], [9, 45], [11, 45]]
function trace(points: Point[]): RouteResult {
  const coordinates: Coord[] = points.map(([x, y]) => [x, y, 100 + x])
  return { coordinates, distanceM: Math.round(computeGeodesicLengthMeters(coordinates)), source: 'local-brouter',
    ascentM: 2, descentM: 0, parts: [{ startIndex: 0, endIndex: coordinates.length - 1, source: 'local-brouter' }] }
}
const solve = vi.fn(async (points: Point[], _mode: RoutingMode, _opts?: string | RouteComputeOptions) => trace(points))
async function plan(count = 3) {
  for (const p of pins.slice(0, count)) await state().addWaypoint(...p)
  solve.mockClear()
}

beforeEach(() => {
  clearLegCacheForTests()
  state().clearRoute()
  useAppStore.setState({ defaultRoutingMode: 'cycle-main', nogoPoints: [], routingLogs: [], passagePreferences: DEFAULT_PASSAGE_PREFERENCES })
  vi.stubGlobal('window', { roadplan: { computeRoute: solve, onRouteReviewUpdate: () => () => {} } })
})
afterEach(() => {
  state().clearRoute()
  solve.mockReset()
  vi.unstubAllGlobals()
})

describe('long merged cycling legs', () => {
  it('merges completed traces without an oversized request, including nested joins, history and on-route splits', async () => {
    await plan(4)
    const original = state().getRoutePlan()
    expect(state().mergeLegs(0, 1)).toBe(true)
    expect(state().legs[0].mergedBreaks).toEqual([1])
    expect(state().mergeLegs(0, 1)).toBe(true)
    const merged = state().getRoutePlan()
    expect(merged.legs).toHaveLength(1)
    expect(merged.waypoints).toEqual([original.waypoints[0], original.waypoints[3]])
    expect(merged.legs[0].mergedBreaks).toEqual([1, 2])
    expect(merged.legs[0].coordinates).toEqual(trace(pins).coordinates)
    expect(merged.totalDistanceM).toBeGreaterThan(450000)
    expect(merged.totalDistanceM).toBe(original.totalDistanceM)
    expect(merged.totalAscentM).toBe(original.totalAscentM)
    expect(merged.totalDescentM).toBe(original.totalDescentM)
    expect(measureCompletedRoutes(merged.legs).legs[0].complete).toBe(true)
    expect(navigationExportIssue(structuredClone(merged.legs))).toBeUndefined()
    state().undoPlanner()
    expect(state().legs).toHaveLength(2)
    state().redoPlanner()
    expect(mergedStopIndices(state().legs[0])).toEqual([0, 1])
    expect(navigationExportIssue(state().legs)).toBeUndefined()
    expect(solve).not.toHaveBeenCalled()
    await state().insertWaypointAtLeg(0, ...pins[1])
    expect(state().legs).toHaveLength(2)
    expect(state().legs[1].distanceM).toBeGreaterThan(250000)
    expect(navigationExportIssue(state().legs)).toBeUndefined()
  })

  it.each(['cycle-main','cycle-shortest','cycle-low-climb'] as const)('recomputes only the original sections for %s', async mode => {
    await plan()
    expect(state().mergeLegs(0, 1)).toBe(true)
    await state().setLegMode(0, mode)
    expect(solve.mock.calls.map(([points, strategy]) => [points, strategy])).toEqual([
      [pins.slice(0, 2), mode], [pins.slice(1, 3), mode]
    ])
    expect(state().legs[0].mode).toBe(mode)
    expect(state().legs[0].coordinates).toEqual(trace(pins.slice(0, 3)).coordinates)
    expect(navigationExportIssue(state().legs)).toBeUndefined()
    await state().reverseRoute()
    expect(state().legs[0].coordinates).toEqual(trace(pins.slice(0, 3)).coordinates.reverse())
    expect(navigationExportIssue(state().legs)).toBeUndefined()
  })

  it('undoes a long merge under the newer strategy and restores its protected boundaries on redo', async () => {
    await plan(4)
    expect(state().mergeLegs(0, 1)).toBe(true)
    await state().setLegMode(0, 'cycle-shortest')
    solve.mockClear()
    state().undoPlanner()
    await vi.waitFor(() => expect(state().isRouting).toBe(false))
    expect(state().legs.map(l => l.mode)).toEqual(['cycle-shortest', 'cycle-shortest', 'cycle-main'])
    expect(state().waypoints.map(w => [w.lon, w.lat])).toEqual(pins)
    state().redoPlanner()
    expect(state().legs.map(l => l.mode)).toEqual(['cycle-shortest', 'cycle-main'])
    expect(mergedStopIndices(state().legs[0])).toEqual([0])
    expect(navigationExportIssue(state().legs)).toBeUndefined()
    expect(solve).not.toHaveBeenCalled()
  })

  it('retains merged stop boundaries and shape pins across a global passage change', async () => {
    await plan()
    expect(state().mergeLegs(0, 1)).toBe(true)
    const bend: Point = [6, 45.01]
    await state().reshapeLeg(state().legs[0], 0, false, bend)
    solve.mockClear()
    const passagePreferences = { river: 'balanced', mountain: 'tunnel' } as const
    await state().setPassagePreferences(passagePreferences)
    expect(solve.mock.calls).toEqual([
      [[pins[0], bend, pins[1]], 'cycle-main', expect.objectContaining({ passagePreferences, shapeIndices: [0] })],
      [[pins[1], pins[2]], 'cycle-main', expect.objectContaining({ passagePreferences })]
    ])
    expect(mergedStopIndices(state().legs[0])).toEqual([1])
    expect(state().legs[0].mergedBreaks).toEqual([2])
    expect(state().legs[0].viaCoords).toEqual([bend, pins[1]])
    expect(state().routingLogs[0].details).toContain('跨河 · 均衡　穿山 · 走隧道优先')
  })

  it('keeps drag bends in their original section and does not treat them as extra distance budgets', async () => {
    await plan()
    expect(state().mergeLegs(0, 1)).toBe(true)
    const bend: Point = [6, 45.01]
    await state().reshapeLeg(state().legs[0], 0, false, bend)
    expect(solve.mock.calls.map(([points]) => points)).toEqual([[pins[0], bend, pins[1]]])
    expect(state().legs[0].coordinates).toEqual(trace([pins[0], bend, pins[1], pins[2]]).coordinates)
    expect(solve.mock.calls[0][2]).toMatchObject({ shapeIndices: [0] })
    expect(state().legs[0].mergedBreaks).toEqual([2])
    expect(mergedStopIndices(state().legs[0])).toEqual([1])
    expect(navigationExportIssue(state().legs)).toBeUndefined()
    const previous = state().legs[0]
    await state().reshapeLeg(previous, 0, true, [6, 48])
    expect(state().legs[0]).toBe(previous)
  })

  it('cancels a multi-section retry without applying a stale section or starting the next one', async () => {
    await plan()
    expect(state().mergeLegs(0, 1)).toBe(true)
    let resolve!: (result: RouteResult) => void
    solve.mockImplementationOnce(() => new Promise<RouteResult>(done => { resolve = done }))
    const retry = state().retryLeg(state().legs[0].id)
    state().clearRoute()
    resolve(trace(pins.slice(0, 2)))
    await retry
    expect(solve).toHaveBeenCalledTimes(1)
    expect(state().isRouting).toBe(false)
    expect(state().legs).toHaveLength(0)
  })

  it('rejects an oversized standalone leg, ordinary bends and invalid or missing section boundaries', async () => {
    await plan()
    const over = { ...state().legs[0], ...trace(pins.slice(0, 3)), viaCoords: [pins[1]] }
    expect(exceedsSegmentLimit(over)).toBe(true)
    for (const cuts of [[], [0], [2], [1,1], [-1], [1.5]]) {
      expect(navigationExportIssue([{ ...over, mergedBreaks: cuts }])).toBe(ROUTE_LEG_LIMIT_MESSAGE)
    }
    const oversized = { ...over, ...trace(pins), mergedBreaks: [1] }
    expect(navigationExportIssue([oversized])).toBe(ROUTE_LEG_LIMIT_MESSAGE)
    useAppStore.setState({ legs: [over, state().legs[1]] })
    expect(state().mergeLegs(0, 1)).toBe(false)
    state().clearRoute()
    await state().addWaypoint(...pins[0])
    await state().addWaypoint(...pins[2])
    expect(solve).not.toHaveBeenCalled()
    expect(exceedsSegmentLimit(state().legs[0])).toBe(true)
  })

  it('keeps a valid long trace on failed refresh or when clearing all pins would exceed the individual limit', async () => {
    await plan()
    expect(state().mergeLegs(0, 1)).toBe(true)
    const leg = state().legs[0]
    await state().clearLegBends(leg)
    expect(state().legs[0].coordinates).toEqual(leg.coordinates)
    solve.mockResolvedValueOnce({ ...trace(pins.slice(0, 2)), source: 'direct', coordinates: [], limitExceededM: 270000 })
    await state().retryLeg(leg.id)
    expect(state().legs[0].coordinates).toEqual(leg.coordinates)
    expect(navigationExportIssue(state().legs)).toBeUndefined()
  })

  it('will not hide a gap, a blocked ferry or a prohibited road in a long merge', async () => {
    await plan()
    const [a, b] = state().legs
    useAppStore.setState({ legs: [a, { ...b, coordinates: [[7.1,45],pins[2]] }] })
    expect(state().mergeLegs(0, 1)).toBe(false)
    for (const code of ['blocked-ferry','blocked-crossing'] as const) {
      useAppStore.setState({ legs: [a, { ...b, routingIssue: { code } }] })
      expect(state().mergeLegs(0, 1)).toBe(false)
    }
    useAppStore.setState({ legs: [a, b] })
    expect(state().mergeLegs(0, 1)).toBe(true)
    solve.mockResolvedValueOnce({ ...trace(pins.slice(0, 2)), source: 'direct', routingIssue: { code: 'blocked-ferry' } })
    await state().retryLeg(state().legs[0].id)
    expect(navigationExportIssue(state().legs)).toContain('轮渡')
  })
})
