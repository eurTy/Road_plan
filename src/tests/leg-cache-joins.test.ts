import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearLegCacheForTests, useAppStore } from '../renderer/src/store/useAppStore'
import { computeGeodesicLengthMeters } from '../shared/geo'
import type { RouteResult, RoutingMode } from '../shared/types'

type Point = [number, number]
const state = useAppStore.getState
const start: Point = [5, 45], via: Point = [5.05, 45], end: Point = [5.1, 45]
const otherLane: Point = [5.05, 45.0002]
const trace = (coordinates: Point[]): RouteResult => ({
  coordinates, distanceM: computeGeodesicLengthMeters(coordinates), source: 'local-brouter', ascentM: 0, descentM: 0
})
const solve = vi.fn(async (points: Point[], _mode: RoutingMode) => trace(points))

beforeEach(async () => {
  clearLegCacheForTests()
  useAppStore.setState({ defaultRoutingMode: 'cycle-main' })
  vi.stubGlobal('window', { roadplan: { computeRoute: solve } })
  for (const point of [start, via, end]) await state().addWaypoint(...point)
  solve.mockClear()
})
afterEach(() => {
  state().clearRoute()
  solve.mockReset()
  vi.unstubAllGlobals()
})

it('does not reuse a rejected strategy result when removing the next leg releases its fixed endpoint', async () => {
  solve.mockResolvedValueOnce(trace([start, otherLane]))
  await state().setLegMode(0, 'cycle-shortest')
  expect(state().legs[0].strategyIssue).toContain('未接通')
  expect(state().legs[0].coordinates).toEqual([start, via])
  await state().removeWaypoint(2)
  await state().setLegMode(0, 'cycle-shortest')
  expect(solve).toHaveBeenCalledTimes(2)
  expect(state().legs[0]).toMatchObject({ mode: 'cycle-shortest', coordinates: [start, via] })
  await state().setLegMode(0, 'cycle-main')
  await state().setLegMode(0, 'cycle-shortest')
  expect(solve).toHaveBeenCalledTimes(2)
})

it('retains the previous connected cache entry when a different snap fails to join', async () => {
  const changeNeighbour = (point: Point) => useAppStore.setState(({ legs }) =>
    ({ legs: [legs[0], { ...legs[1], coordinates: [point, end] }] }))
  await state().setLegMode(0, 'cycle-low-climb')
  await state().setLegMode(0, 'cycle-main')
  changeNeighbour(otherLane)
  solve.mockResolvedValueOnce(trace([start, [5.05, 45.0004]]))
  await state().setLegMode(0, 'cycle-low-climb')
  expect(state().legs[0].strategyIssue).toContain('未接通')
  changeNeighbour(via)
  await state().setLegMode(0, 'cycle-low-climb')
  expect(solve).toHaveBeenCalledTimes(2)
  expect(state().legs[0]).toMatchObject({ mode: 'cycle-low-climb', coordinates: [start, via] })
})

it('checks the live neighbour after awaiting a strategy solve and does not cache a stale join', async () => {
  let finish!: (result: RouteResult) => void
  solve.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = state().setLegMode(0, 'cycle-shortest')
  await vi.waitFor(() => expect(solve).toHaveBeenCalledTimes(1))
  const [first, second] = state().legs
  useAppStore.setState({ legs: [first, { ...second, coordinates: [otherLane, end] }] })
  finish(trace([start, via]))
  await pending
  expect(state().legs[0].mode).toBe('cycle-main')
  expect(state().legs[0].strategyIssue).toContain('未接通')
  expect(state().legs[1].coordinates[0]).toEqual(otherLane)
  useAppStore.setState({ legs: [state().legs[0], second] })
  await state().setLegMode(0, 'cycle-shortest')
  expect(solve).toHaveBeenCalledTimes(2)
  expect(state().legs[0].mode).toBe('cycle-shortest')
})

it('discards a transfer approach rejected by its outer riding neighbour', async () => {
  const gate: Point = [5.07, 45]
  const [first, second] = state().legs
  useAppStore.setState({ legs: [first, { ...second, isDirectFallback: true, routingIssue: { code: 'no-route' },
    coordinates: [], parts: undefined, distanceM: 0 }] })
  solve.mockResolvedValueOnce(trace([otherLane, gate]))
  await state().setTransfer(1, [gate, end])
  expect(state().legs[1].routingIssue?.code).toBe('disconnected')
  await state().removeWaypoint(0)
  await state().setCyclingStrategy('cycle-main')
  expect(solve).toHaveBeenCalledTimes(2)
  expect(state().legs[0].coordinates).toEqual([via, gate])
  expect(state().legs[1].mode).toBe('transfer')
})

it('reuses a ready leg immediately while the uncached part of a strategy change is still pending', async () => {
  await state().setLegMode(0, 'cycle-shortest')
  await state().setLegMode(0, 'cycle-main')
  let finish!: (result: RouteResult) => void
  solve.mockClear()
  solve.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const transition = state().setCyclingStrategy('cycle-shortest')
  expect(state().legs[0].mode).toBe('cycle-shortest')
  expect(state().legs[0].requestedMode).toBeUndefined()
  await vi.waitFor(() => expect(solve).toHaveBeenCalledTimes(1))
  finish(trace([via, end]))
  await transition
  expect(state().legs.map(l => l.mode)).toEqual(['cycle-shortest', 'cycle-shortest'])
  expect(solve).toHaveBeenCalledTimes(1)
  await state().setCyclingStrategy('cycle-main')
  await state().setCyclingStrategy('cycle-shortest')
  expect(state().toasts.filter(t => t.group === 'strategy')).toHaveLength(1)
  expect(state().toasts.at(-1)?.message).toContain('已复用')
  expect(state().toasts.at(-1)?.message).not.toContain('爬升')
})

it('discards a completed strategy solve cancelled before the store applies it', async () => {
  const stop = useAppStore.subscribe((s, previous) => {
    if (s.routingLogs === previous.routingLogs) return
    stop()
    void s.setLegMode(0, 'cycle-main')
  })
  try {
    await state().setLegMode(0, 'cycle-shortest')
  } finally {
    stop()
  }
  expect(state().legs[0].mode).toBe('cycle-main')
  await state().setLegMode(0, 'cycle-shortest')
  expect(state().legs[0].mode).toBe('cycle-shortest')
  expect(solve).toHaveBeenCalledTimes(2)
})
