import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canSetTransfer, clearLegCacheForTests, useAppStore } from '../renderer/src/store/useAppStore'
import { openPlannerProject } from '../renderer/src/store/planner-draft'
import { computeGeodesicLengthMeters } from '../shared/geo'
import type { ProjectStatePayload, RouteLeg, RouteResult, RoutingMode } from '../shared/types'

const state = useAppStore.getState
type Point = [number, number]
const start: Point = [5, 45], end: Point = [5.1, 45]
const access: [Point, Point] = [[5.04, 45], [5.06, 45]]
const gap: RouteLeg = { id: 'gap', fromIndex: 0, toIndex: 1, fromWaypointId: 'a', toWaypointId: 'b',
  mode: 'cycle-low-climb', distanceM: 0, ascentM: 0, descentM: 0, coordinates: [], isDirectFallback: true,
  routingIssue: { code: 'no-route' } }
const empty = { mode: 'transfer', distanceM: 0, ascentM: 0, descentM: 0, coordinates: [] }
const trace = (coordinates: Point[]): RouteResult => ({
  coordinates, distanceM: computeGeodesicLengthMeters(coordinates), source: 'local-brouter', ascentM: 0, descentM: 0
})
const solve = vi.fn(async (points: Point[], _mode: RoutingMode) => trace(points))
const stop = (id: string, [lon, lat]: Point) => ({ id, lon, lat })

beforeEach(() => {
  clearLegCacheForTests()
  vi.stubGlobal('window', { roadplan: { computeRoute: solve, onRouteReviewUpdate: () => () => {} } })
  useAppStore.setState({ project: null, toasts: [], legs: [gap], waypoints: [stop('a', start), stop('b', end)],
    undoStack: [], redoStack: [], defaultRoutingMode: 'cycle-main' })
})
afterEach(() => {
  state().clearRoute()
  solve.mockReset()
  vi.unstubAllGlobals()
})

describe('manual non-riding transfer', () => {
  it('continues planning through known passenger approaches after a failed cross-border solve', async () => {
    useAppStore.setState({ legs: [], waypoints: [stop('a', start)] })
    solve.mockResolvedValueOnce({ ...trace([start, end]), source: 'direct',
      routingIssue: { code: 'no-route', port: { name: '旅检', endpoints: access } } })
    await state().addWaypoint(...end)
    expect(state().legs.map(l => l.mode)).toEqual(['cycle-main', 'transfer', 'cycle-main'])
    expect(state().legs[1]).toMatchObject(empty)
    expect(solve.mock.calls.map(([p]) => p)).toEqual([[start, end], [start, access[0]], [access[1], end]])
    expect(state().isRouting).toBe(false)
  })

  it('requires a disconnected ordinary leg and never discards a protected stop, partial route or prohibition', async () => {
    expect(canSetTransfer({ ...gap, routingIssue: { code: 'disconnected' } })).toBe(true)
    const rejected: Partial<RouteLeg>[] = [
      { isPending: true }, { mode: 'freehand' }, { limitExceededM: 260000 }, { viaCoords: [access[0]] },
      { mergedBreaks: [1] }, { routingIssue: { code: 'blocked-ferry' } }, { routingIssue: { code: 'blocked-crossing' } },
      { routingIssue: { code: 'timeout' } }, { routingIssue: { code: 'no-nearby-road' } },
      { risks: [{ access: 'prohibited', kind: 'bridge', label: '禁止通行', distanceM: 1, coordinates: [] }] },
      { coordinates: [start, end], parts: [{ source: 'local-brouter', startIndex: 0, endIndex: 1 }] }
    ]
    for (const patch of rejected) {
      const leg = { ...gap, ...patch }
      useAppStore.setState({ legs: [leg] })
      expect(canSetTransfer(leg)).toBe(false)
      await state().setTransfer(0, access)
      expect(state().legs[0]).toBe(leg)
    }
    expect(state().undoStack).toHaveLength(0)
    expect(solve).not.toHaveBeenCalled()
  })

  it('keeps a manual gap empty until explicitly restored to cycling', async () => {
    await state().setTransfer(0)
    await state().setCyclingStrategy('cycle-shortest')
    await state().retryLeg(state().legs[0].id)
    await state().moveWaypoint(0, 5.01, 45)
    await state().reverseRoute()
    expect(state().legs[0]).toMatchObject({ ...empty, fromWaypointId: 'b', toWaypointId: 'a' })
    expect(solve).not.toHaveBeenCalled()
    await state().setLegMode(0, 'cycle-main')
    expect(solve).toHaveBeenCalledTimes(1)
    expect(state().legs[0].mode).toBe('cycle-main')
  })

  it('solves only the two riding sides, preserves the original stops and leaves no distance across the break', async () => {
    await state().setTransfer(0, access)
    expect(solve.mock.calls.map(([points, mode]) => [points, mode])).toEqual([
      [[start, access[0]], gap.mode], [[access[1], end], gap.mode]
    ])
    expect(state().waypoints.map(w => [w.lon, w.lat])).toEqual([start, ...access, end])
    const plan = state().getRoutePlan()
    expect(plan.legs[1]).toMatchObject(empty)
    expect(plan.totalDistanceM).toBeCloseTo(trace([start, access[0]]).distanceM + trace([access[1], end]).distanceM, -1)
    state().undoPlanner()
    expect(state().legs).toEqual([gap])
    state().redoPlanner()
    expect(state().legs[1]).toMatchObject(empty)
    solve.mockClear()
    await state().moveWaypoint(1, 5.031, 45)
    expect(solve.mock.calls.map(([points]) => points)).toEqual([[start, [5.031, 45]]])
    expect(state().mergeLegs(0, 2)).toBe(false)
    await state().removeWaypoint(1)
    await state().reorderWaypoints(1, 3)
    await state().insertWaypointAtLeg(1, 5.05, 45)
    expect(state().legs[1]).toMatchObject(empty)
    expect(solve).toHaveBeenCalledTimes(1)
    await state().setCyclingStrategy('cycle-main')
    expect(state().legs.map(l => l.mode)).toEqual(['cycle-main', 'transfer', 'cycle-main'])
    expect(solve).toHaveBeenCalledTimes(3)
    await state().reverseRoute()
    expect(state().legs[1]).toMatchObject(empty)
    expect(solve.mock.calls.slice(-2).map(([points]) => points)).toEqual([[end, access[1]], [[5.031, 45], start]])
  })

  it.each([
    { accessPoints: [[5.00001, 45], access[1]], queries: [[access[1], end]], middle: 0 },
    { accessPoints: [access[0], end], queries: [[start, access[0]]], middle: 1 },
    { accessPoints: [start, end], queries: [], middle: 0 }
  ])('reuses matching access points and solves only the remaining rides ($middle)', async ({accessPoints, queries, middle}) => {
    await state().setTransfer(0, accessPoints as [Point, Point])
    expect(state().legs[middle]).toMatchObject(empty)
    expect(state().waypoints).toHaveLength(2 + queries.length)
    expect(state().waypoints[0]).toEqual(stop('a', start))
    expect(state().waypoints.at(-1)).toEqual(stop('b', end))
    expect(solve.mock.calls.map(([points]) => points)).toEqual(queries)
  })

  it('undoes moving an access point across strategy changes without ever routing through the transfer', async () => {
    await state().setTransfer(0, access)
    await state().moveWaypoint(1, 5.031, 45)
    await state().setCyclingStrategy('cycle-shortest')
    solve.mockClear()
    state().undoPlanner()
    await vi.waitFor(() => expect(state().isRouting).toBe(false))
    expect(state().waypoints.map(w => [w.lon, w.lat])).toEqual([start, ...access, end])
    expect(state().legs[1]).toMatchObject(empty)
    expect(state().legs.map(l => l.mode)).toEqual(['cycle-shortest', 'transfer', 'cycle-shortest'])
    expect(solve.mock.calls.map(([points]) => points)).toEqual([[start, access[0]]])
    state().redoPlanner()
    expect(state().waypoints[1].lon).toBe(5.031)
    expect(state().legs[1]).toMatchObject(empty)
    expect(solve).toHaveBeenCalledTimes(1)
  })

  it('keeps both original endpoints and the solved side if the second side fails, with an undoable warning', async () => {
    solve.mockResolvedValueOnce(trace([start, access[0]])).mockResolvedValueOnce({
      ...trace([]), source: 'direct', routingIssue: { code: 'no-route' }
    })
    await state().setTransfer(0, access)
    expect(state().waypoints.map(w => [w.lon, w.lat])).toEqual([start, ...access, end])
    expect(state().legs[0].coordinates).toEqual([start, access[0]])
    expect(state().legs[1]).toMatchObject(empty)
    expect(state().legs[2].routingIssue?.code).toBe('no-route')
    expect(state().toasts.at(-1)?.message).toContain('后段未接通')
    state().undoPlanner()
    expect(state().waypoints.map(w => [w.lon, w.lat])).toEqual([start, end])
  })

  it('rejects an outer connection more than 2 m away instead of bridging the snap with a straight line', async () => {
    const origin: Point = [4.99, 45]
    const first = { ...gap, ...trace([origin, start]), id: 'previous', fromWaypointId: 'origin', toWaypointId: 'a',
      isDirectFallback: false, routingIssue: undefined }
    useAppStore.setState({ waypoints: [stop('origin', origin), ...state().waypoints],
      legs: [first, { ...gap, fromIndex: 1, toIndex: 2 }] })
    solve.mockResolvedValueOnce(trace([[5.001, 45], access[0]]))
    await state().setTransfer(1, access)
    expect(state().legs[1]).toMatchObject({ coordinates: [], routingIssue: { code: 'disconnected' } })
    expect(state().legs[2]).toMatchObject(empty)
    expect(state().legs[3].coordinates).toEqual([access[1], end])
  })

  it('rematches only generated approaches with a single undo, a zero-length break and no repeated lookup of a riding graph', async () => {
    await state().setTransfer(0, access)
    const before = state().waypoints
    const near = [[5.02,45],[5.07,45]]
    vi.stubGlobal('window', { roadplan: { computeRoute: solve, passengerAccess: async () => ({ name:'客运', endpoints: near }) } })
    solve.mockClear()
    await state().rematchTransfer(1)
    expect(state().waypoints.map(w=>[w.lon,w.lat])).toEqual([start,...near,end])
    expect(state().legs[1]).toMatchObject(empty)
    expect(solve.mock.calls.map(([p])=>p)).toEqual([[start,near[0]],[near[1],end]])
    await state().rematchTransfer(1)
    expect(solve).toHaveBeenCalledTimes(2)
    state().undoPlanner()
    expect(state().waypoints).toEqual(before)
  })

  it('maps retired planner inputs to the main-road strategy for the next stop and for individual legs', async () => {
    state().setDefaultRoutingMode('cycle-shortest')
    state().setDefaultRoutingMode('cycle-frontage')
    expect(state().defaultRoutingMode).toBe('cycle-main')
    await state().setWaypointMode(1, 'cycle-frontage')
    expect(state().waypoints[1].nextMode).toBe('cycle-main')
    await state().setLegMode(0, 'cycle-frontage')
    expect(state().legs[0].mode).toBe('cycle-main')
    expect(solve.mock.calls.map(([, mode]) => mode)).toEqual(['cycle-main'])
  })

  const data = new Map<string, unknown>()
  it.each(['current', 'legacy', 'pending'])('restores a transfer and only solves unfinished approaches (%s)', async scenario => {
    const legacy = scenario === 'legacy'
    data.clear()
    const request = (result: unknown) => {
      const req = { result, onsuccess: () => {} }
      queueMicrotask(() => req.onsuccess())
      return req
    }
    const db = { transaction: () => {
      const tx = { oncomplete: () => {}, objectStore: () => ({
        get: (key: string) => request(data.get(key)),
        put: (value: unknown, key: string) => data.set(key, structuredClone(value)),
        delete: (key: string) => data.delete(key)
      }) }
      queueMicrotask(() => tx.oncomplete())
      return tx
    } }
    vi.stubGlobal('indexedDB', { open: () => request(db) })
    const project: ProjectStatePayload = { filePath: 'one.gpkg', fileSha256: '', privacyZones: [], records: [],
      journeys: [], segments: [], visits: [], decisions: [], releases: [] }
    state().setProject(project)
    await state().setTransfer(0, access)
    if (scenario === 'pending') useAppStore.setState({ legs: state().legs.map((l, i) => i === 2 ? { ...l, isPending: true } : l) })
    await openPlannerProject({ ...project, filePath: 'two.gpkg' })
    expect(state().legs).toHaveLength(0)
    if (legacy) {
      const draft = data.get(project.filePath) as Pick<ReturnType<typeof state>, 'legs' | 'waypoints'>
      draft.legs[0].mode = 'cycle-frontage'
      draft.waypoints.at(-1)!.nextMode = 'cycle-frontage'
    }
    await openPlannerProject(project)
    expect(state().waypoints.map(w => [w.lon, w.lat])).toEqual([start, ...access, end])
    expect(state().legs[1]).toMatchObject(empty)
    if (legacy) {
      expect(state().legs[0]).toMatchObject({ mode: 'cycle-main', coordinates: [start, access[0]] })
      expect(state().waypoints.at(-1)?.nextMode).toBe('cycle-main')
    }
    if (scenario === 'pending') {
      await vi.waitFor(() => expect(state().legs[2].isPending).toBeFalsy())
      expect(solve.mock.calls[2][0]).toEqual([access[1], end])
    }
    expect(solve).toHaveBeenCalledTimes(scenario === 'pending' ? 3 : 2)
  })
})
