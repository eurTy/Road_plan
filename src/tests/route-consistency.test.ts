import { checkpoint, LegCache, pushHistory } from '../renderer/src/store/route-memory'
import { sourceNeedsUpdate } from '../renderer/src/components/map-source-data'
import { roadMatches } from '../shared/waypoint-snap'
import { describe, expect, it } from 'vitest'
import { computeElevationGain, fastHaversineMeters, interpolateRouteCoordinate, navigationExportIssue } from '../shared/geo'
import { measureCompletedRoutes, normalizeRouteElevations, projectOnCompletedRoute } from '../shared/route-measurements'
import type { Coord, RouteLeg } from '../shared/types'
import { syncCueDistances, reverseCues } from '../shared/route-cues'
import { mainRoadSelection } from '../main/routing/cycling-strategy'

const at = (m: number, z: number): Coord => [0, m / fastHaversineMeters(0, 0, 0, 1), z]
const leg = (coordinates: Coord[], id = 'a'): RouteLeg => ({
  id, mode: 'cycle-main', coordinates, fromIndex: 0, toIndex: 1, distanceM: 160, ascentM: 0, descentM: 0
})

describe('continuous route measurements', () => {
  it.each([.59, .61, .91, 1.49])('preserves a sustained rise under %s m alternating noise', noise => {
    const line = Array.from({ length: 201 }, (_, i) => at(10 * i, 100 + .6 * i + i % 2 * noise))
    const rise = Math.max(...line.map(p => p[2]!)) - 100
    expect(computeElevationGain(line)).toEqual({ ascentM: rise, descentM: 0 })
    expect(computeElevationGain([...line].reverse())).toEqual({ ascentM: 0, descentM: rise })
    expect(measureCompletedRoutes([leg(line.slice(0, 96)), leg(line.slice(95))])).toMatchObject({ ascentM: Math.round(rise), descentM: 0 })
  })
  it('commits extrema before an unknown edge and never subtracts a small reversal from the previous leg', () => {
    const line = [0, 100, 98.6, 300, 250, 251].map((z, i) => at(i * 1000, z))
    expect(computeElevationGain(line, 0, 5, new Set([3]))).toEqual({ ascentM: 100, descentM: 50 })
    const measured = measureCompletedRoutes([leg(line.slice(0, 2)), leg(line.slice(1, 3), 'b')])
    expect(measured.legs.map(l => l.ascentM)).toEqual([100, 0])
    expect(measured.descentM).toBe(0)
  })
  it('starts a descent at the local high even when the initial rise is below the noise threshold', () => {
    const line = [10, 11.4, 9.8, 11.2].map((z, i) => at(i * 50, z))
    expect(computeElevationGain(line).descentM).toBeCloseTo(1.6)
    expect(computeElevationGain(line).ascentM).toBe(0)
  })
  it.each([[0, .25], [.1, 0], [1.95, 0], [2.01, 0], [0, 5]])('checks both axes of a %s m / %s m seam', (dx, dz) => {
    const line = Array.from({ length: 17 }, (_, i) => at(i * 20, 100 + 2.4 * i))
    const second = [at(160 + dx, 119.2 + dz), ...line.slice(9)]
    const legs = [leg(line.slice(0, 9)), leg(second, 'b')]
    const joined = dx <= 2 && dz <= 1
    const out = normalizeRouteElevations(legs)
    expect(out.flatMap(l => l.risks)).toHaveLength(joined ? 1 : 0)
    expect(measureCompletedRoutes(legs).profiles).toHaveLength(joined ? 1 : 2)
    expect(out[1].coordinates[0]).toEqual(second[0])
    if (dx > 2) expect(navigationExportIssue(legs)).toContain('2.01')
  })
  it('stays near the dateline for interpolation and matching', () => {
    const line: Coord[] = [[179.999, 0], [-179.999, 0]]
    expect(Math.abs(interpolateRouteCoordinate(line[0], line[1], .5)[0])).toBeCloseTo(180, 8)
    expect(projectOnCompletedRoute([leg(line)], 180, 0)?.distanceM).toBe(111)
  })
  it('retains the complete main road ranking when another candidate lacks elevation', () => {
    const road = (distanceM: number, ascentM?: number) => ({ distanceM, ascentM, classifiedM: distanceM,
      mainRoadM: 0, secondaryRoadM: 0, continuityM: 0, elevationSource: 'test' })
    const start = road(10000, 200), climb = road(10400, 100)
    expect(mainRoadSelection(start, [climb, road(10700)])).toEqual(mainRoadSelection(start, [climb]))
  })
})

it('keeps return cues through resampling, reversal and incomplete reroutes', () => {
  const out = { ...leg([[0, 0], [.02, 0], [0, 0]]), distanceM: 4448 }
  const cues = syncCueDistances([{ id: 'water', name: '', lon: .01, lat: 0, type: 'water', distanceM: 3336 }], [out])
  expect(cues[0].distanceM).toBe(3336)
  expect(syncCueDistances(cues, [{ ...out, isPending: true }])).toEqual(cues)
  const back = { ...out, id: 'return' }
  expect(syncCueDistances(reverseCues(cues, [out], [back]), [back])[0].distanceM).toBe(1112)
  const moved = { ...out, coordinates: [at(1000, 0), at(2000, 0)] }
  expect(syncCueDistances(cues, [moved])[0]).toMatchObject({ detached: true, distanceM: 3336 })
})

it('reports displaced road endpoints without moving a stop or duplicating a shared match', () => {
  const wp = { id: 'via', lon: 118.0598558369, lat: 27.611204 }
  const road: Coord = [118.075629, 27.638895]
  const a = leg([[118, 27], road]), b = leg([road, [118.2, 27.7]])
  const hits = roadMatches([a, b], wp, 1)
  expect(hits).toHaveLength(1)
  expect(Math.round(hits[0].distanceM)).toBe(3449)
  expect(roadMatches([{ ...a, isPending: true }, { ...b, isDirectFallback: true }], wp, 1)).toEqual([])
  expect(wp.lon).toBe(118.0598558369)
})

describe('bounded reuse of accepted route data', () => {
  it('reuses protected coordinates and limits the undo total by distinct geometry', () => {
    const vertices = [at(0, 10), at(100, 20)]
    const copy = checkpoint(vertices)
    expect(copy).not.toBe(vertices)
    expect(copy[0]).not.toBe(vertices[0])
    expect(checkpoint(vertices)).toBe(copy)
    const undo = { legs: [leg(copy)] }
    expect(pushHistory([undo], undo, 1800)).toHaveLength(2)
    expect(pushHistory([undo], { legs: [leg(vertices)] }, 1800)).toHaveLength(1)
    expect(pushHistory(Array(30).fill(undo), undo)).toHaveLength(25)
  })
  it('evicts older results by byte budget and never keeps a stale oversized replacement', () => {
    const cache = new LegCache(2000)
    const l = leg([at(0, 10), at(100, 20)])
    cache.set('a', l)
    cache.set('b', l)
    expect(cache.get('a')).toBe(l)
    cache.set('c', l)
    expect(cache.get('b')).toBeUndefined()
    cache.set('c', leg(Array(50).fill(at(0, 10))))
    expect(cache.get('c')).toBeUndefined()
  })
  it('restores only the same measurement inputs and keeps new warnings and risk metadata', () => {
    const l = leg([at(0, 10), at(160, 22)])
    const copy = checkpoint(l.coordinates)
    const route = [l]
    const measured = measureCompletedRoutes(route)
    const cache = new LegCache()
    cache.rememberMeasurements(route)
    const same = [{ ...l, coordinates: copy, warning: '重新复核' }]
    expect(cache.reuseMeasurements(same)).toBe(true)
    expect(measureCompletedRoutes(same)).toBe(measured)
    expect(normalizeRouteElevations(same)[0].warning).toBe('重新复核')
    expect(cache.reuseMeasurements([{ ...l, parts: [{ source: 'local-brouter', startIndex: 0, endIndex: 1, ferry: { bicycle: 'allowed' } }] }])).toBe(false)
    expect(cache.reuseMeasurements([{ ...l, distanceM: 180 }])).toBe(false)
    expect(cache.reuseMeasurements([{ ...l, isPending: true }])).toBe(false)
    cache.clear()
    expect(cache.reuseMeasurements(same)).toBe(false)
  })
  it('rebinds the source on style, coordinates and CRS changes only', () => {
    const source = {}, geometry = [at(0, 0)]
    expect(sourceNeedsUpdate(source, [1, 'WGS', geometry])).toBe(true)
    expect(sourceNeedsUpdate(source, [1, 'WGS', geometry])).toBe(false)
    expect(sourceNeedsUpdate(source, [1, 'GCJ', geometry])).toBe(true)
    expect(sourceNeedsUpdate(source, [1, 'GCJ', [...geometry]])).toBe(true)
    expect(sourceNeedsUpdate({}, [2, 'GCJ', geometry])).toBe(true)
  })
})
